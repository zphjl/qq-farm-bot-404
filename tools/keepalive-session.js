#!/usr/bin/env node
/**
 * QQ 农场登录会话保活守护进程
 *
 * 背景：农场 Code 是一次性的，登录成功后立即作废，无法靠存 Code 复用。
 * 因此保活的正确做法是：用一次 Code 建立长连接，靠 25 秒心跳一直维持，
 * 后续所有协议探测 / 任务复用这条连接，不必反复抓包。
 *
 * 用法：
 *   node tools/keepalive-session.js --code <Code> [--ver <版本>] [--port 8790] [--account <名>]
 *
 * 工作方式：
 *   - 启动后登录，成功后监听本地 HTTP 端口，供其它脚本发请求；
 *   - 内置 25 秒心跳、断线自动重连（Code 已作废，重连只对瞬时断网有效）；
 *   - 会话状态写入 protocol-captures/session-<account>.json，包含登录信息与存活时间。
 *
 * HTTP 接口（供其它工具调用）：
 *   GET  /status                     会话状态
 *   POST /rpc   {service,method,hex} 发送任意 RPC，返回回包 hex
 *   POST /shutdown                   结束会话
 */

'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const WebSocket = require(path.join(__dirname, '..', 'core', 'node_modules', 'ws'));

const dist = path.resolve(__dirname, '..', 'core', 'dist');
const DEFAULT_VER = '1.18.1.20_20261210';
const HEARTBEAT_MS = 25000;      // 与官方一致：25 秒一条业务心跳
const RECONNECT_MAX = 3;         // Code 一次性，重连成功概率低，限制次数避免空转

function parseArgs(argv) {
  const args = { code: '', ver: DEFAULT_VER, port: 8790, account: 'default', out: 'protocol-captures' };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--code') args.code = String(argv[++i] || '');
    else if (v === '--ver') args.ver = String(argv[++i] || '');
    else if (v === '--port') args.port = Number(argv[++i]) || 8790;
    else if (v === '--account') args.account = String(argv[++i] || '');
    else if (v === '--out') args.out = String(argv[++i] || '');
    else if (v === '--help' || v === '-h') args.help = true;
    else throw new Error(`未知参数：${v}`);
  }
  return args;
}

function usage() {
  console.log([
    'QQ 农场登录会话保活守护进程',
    '',
    '用法：',
    '  node tools/keepalive-session.js --code <Code> [选项]',
    '',
    '选项：',
    '  --code <code>    必填，一次性登录 Code',
    `  --ver <ver>      客户端版本，默认 ${DEFAULT_VER}`,
    '  --port <port>    本地 HTTP 端口，默认 8790',
    '  --account <名>   会话标识，默认 default',
    '  --out <dir>      状态输出目录，默认 protocol-captures',
  ].join('\n'));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 长整型与 bytes 转成可序列化值 */
function normalize(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return `<bytes ${v.length}>`;
  if (Array.isArray(v)) return v.map(normalize);
  if (typeof v === 'object') {
    if (v.constructor && v.constructor.name === 'Long') return v.toString();
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = normalize(val);
    return out;
  }
  return v;
}

/**
 * 创建一个保活会话
 * @param {object} opts
 * @param {string} opts.code - 一次性登录 Code
 * @param {string} opts.ver - 客户端版本
 * @param {object} opts.proto - core 的 proto 模块
 * @param {object} opts.crypto - core 的 crypto-wasm 模块
 */
function createSession({ code, ver, proto, crypto }) {
  const t = proto.types;
  const state = {
    phase: 'idle',            // idle | connecting | login | online | closed
    loginInfo: null,
    connectedAt: 0,
    onlineSince: 0,
    heartbeat: { attempts: 0, replies: 0, failures: 0, lastAt: 0 },
    lastError: '',
    reconnects: 0,
    requests: 0,
  };

  let ws = null;
  let seq = 1;
  let serverSeq = 0;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let destroyed = false;
  const pending = new Map();
  /** 首次请求使用的 TSDK 初始化凭据，只消费一次 */
  let pendingInitToken = '';

  function nextToken() {
    if (!pendingInitToken) {
      // 普通请求：64~127 位随机字母数字 + '='
      const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const len = 64 + Math.floor(Math.random() * 64);
      let s = '';
      for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
      return `${s}=`;
    }
    const token = pendingInitToken;
    pendingInitToken = '';
    return token;
  }

  /** 发送一条 RPC 并等待同 client_seq 的回包 */
  function request(service, method, bodyBytes, timeoutMs = 15000) {
    return new Promise(async (resolve, reject) => {
      if (state.phase !== 'online') {
        reject(new Error(`会话未在线（phase=${state.phase}）`));
        return;
      }
      let enc;
      try {
        enc = bodyBytes && bodyBytes.length ? await crypto.encryptBuffer(bodyBytes) : Buffer.alloc(0);
      } catch (e) { reject(e); return; }

      const mySeq = seq++;
      const msg = t.GateMessage.create({
        meta: { service_name: service, method_name: method, message_type: 1, client_seq: mySeq, server_seq: serverSeq },
        body: enc,
        token: nextToken(),
      });
      const timer = setTimeout(() => {
        pending.delete(mySeq);
        reject(Object.assign(new Error(`响应超时: ${method}`), { code: 0 }));
      }, timeoutMs);
      pending.set(mySeq, { resolve, reject, timer });
      state.requests += 1;
      try { ws.send(t.GateMessage.encode(msg).finish()); }
      catch (e) { clearTimeout(timer); pending.delete(mySeq); reject(e); }
    });
  }

  /** 业务心跳：官方为 25 秒一条 */
  function sendHeartbeat() {
    if (state.phase !== 'online') return;
    const gid = state.loginInfo && state.loginInfo.gid;
    if (!gid) return;
    state.heartbeat.attempts += 1;
    state.heartbeat.lastAt = Date.now();
    try {
      const body = Buffer.from(t.HeartbeatRequest.encode(t.HeartbeatRequest.create({
        gid, client_version: ver, field_3: 0,
      })).finish());
      request('gamepb.userpb.UserService', 'Heartbeat', body, 20000)
        .then(() => { state.heartbeat.replies += 1; })
        .catch((e) => { state.heartbeat.failures += 1; state.lastError = `心跳失败: ${e.message}`; });
    } catch (e) {
      state.heartbeat.failures += 1;
      state.lastError = `心跳构造失败: ${e.message}`;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  }

  function stopHeartbeat() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function rejectAllPending(reason) {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(reason), { code: -1 }));
    }
    pending.clear();
  }

  async function connect() {
    if (destroyed) return;
    state.phase = 'connecting';

    // 登录体
    const loginReq = t.PlayerLoginRequest;
    const loginBody = Buffer.from(loginReq.encode(loginReq.create({
      sharer_id: 0, sharer_open_id: '',
      device_info: { client_version: ver, sys_software: 'Windows', device_id: 'DESKTOP-PC<WPC>' },
      scene_id: '1234567',
    })).finish());
    const encLogin = await crypto.encryptBuffer(loginBody);

    const url = `wss://gate-obt.nqf.qq.com/prod/ws?platform=qq&os=windows&ver=${encodeURIComponent(ver)}&code=${encodeURIComponent(code)}`;
    ws = new WebSocket(url, {
      handshakeTimeout: 20000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
        Origin: 'https://gate-obt.nqf.qq.com',
      },
    });

    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      let gate;
      try { gate = t.GateMessage.decode(buf); } catch { return; }
      const meta = gate.meta || {};
      const bb = Buffer.from(gate.body || []);
      if (meta.server_seq) serverSeq = Number(meta.server_seq);

      // 通知
      if (Number(meta.message_type) === 3) {
        let name = '';
        let text = '';
        try {
          const ev = t.EventMessage.decode(bb);
          name = String(ev.message_type || '');
          text = Buffer.from(ev.body || []).toString('utf8').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 80);
        } catch {}
        if (/Kickout/i.test(name)) {
          state.lastError = `被服务端踢下线: ${text}`;
          state.phase = 'closed';
          rejectAllPending(state.lastError);
          stopHeartbeat();
          try { ws.terminate(); } catch {}
        }
        return;
      }

      // 登录回包
      if (!state.loginInfo && /PlayerLogin|Login/.test(String(meta.method_name || ''))) {
        try {
          const reply = t.PlayerLoginReply.decode(bb);
          const o = t.PlayerLoginReply.toObject(reply, { longs: String, defaults: false });
          if (o.basic) {
            state.loginInfo = {
              name: String(o.basic.name || ''),
              level: String(o.basic.level || ''),
              gid: String(o.basic.gid || ''),
              openId: String(o.basic.open_id || ''),
            };
            state.onlineSince = Date.now();
            state.phase = 'online';
            // 首次请求用 TSDK 初始化凭据；登录后绑定 openId 再取
            if (state.loginInfo.openId) {
              try {
                crypto.bindUser(state.loginInfo.openId);
                const init = crypto.getEncryptedInitInfo();
                if (init) pendingInitToken = String(init);
              } catch (e) { state.lastError = `TSDK 绑定失败: ${e.message}`; }
            }
            startHeartbeat();
          }
        } catch {}
      }

      const key = Number(meta.client_seq);
      const p = pending.get(key);
      if (!p) return;
      pending.delete(key);
      clearTimeout(p.timer);
      p.resolve({ body: bb, meta });
    });

    ws.on('close', () => {
      if (destroyed) return;
      stopHeartbeat();
      rejectAllPending('连接已关闭');
      if (state.phase === 'online') {
        state.phase = 'closed';
        // Code 一次性，重连大概率失败；仅对瞬时断网做有限尝试
        if (state.reconnects < RECONNECT_MAX) {
          state.reconnects += 1;
          state.lastError = `连接断开，尝试第 ${state.reconnects} 次重连`;
          reconnectTimer = setTimeout(() => { connect().catch(() => {}); }, 3000);
          if (reconnectTimer.unref) reconnectTimer.unref();
        }
      }
    });

    ws.on('error', (e) => {
      state.lastError = `连接错误: ${e.message}`;
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('握手超时')), 20000);
      ws.once('open', () => { clearTimeout(timer); state.phase = 'login'; resolve(); });
      ws.once('unexpected-response', (_q, res) => { clearTimeout(timer); reject(new Error(`握手被拒 HTTP ${res.statusCode}（Code 已失效）`)); });
      ws.once('error', (e) => { clearTimeout(timer); reject(e); });
    });

    // 发送登录
    const loginSeq = seq++;
    const loginMsg = t.GateMessage.create({
      meta: { service_name: 'gamepb.userpb.UserService', method_name: 'PlayerLogin', message_type: 1, client_seq: loginSeq, server_seq: 0 },
      body: encLogin,
      token: crypto.getEncryptedInitInfo(),
    });
    ws.send(t.GateMessage.encode(loginMsg).finish());

    // 等待登录完成
    await new Promise((resolve, reject) => {
      const started = Date.now();
      const iv = setInterval(() => {
        if (state.phase === 'online') { clearInterval(iv); resolve(); }
        else if (state.phase === 'closed' || Date.now() - started > 20000) {
          clearInterval(iv);
          reject(new Error(state.lastError || '登录超时'));
        }
      }, 100);
    });
  }

  function snapshot() {
    const now = Date.now();
    return {
      phase: state.phase,
      account: state.loginInfo ? state.loginInfo.name : '',
      gid: state.loginInfo ? state.loginInfo.gid : '',
      level: state.loginInfo ? state.loginInfo.level : '',
      connectedAt: state.connectedAt ? new Date(state.connectedAt).toISOString() : '',
      onlineSince: state.onlineSince ? new Date(state.onlineSince).toISOString() : '',
      onlineSeconds: state.onlineSince ? Math.floor((now - state.onlineSince) / 1000) : 0,
      heartbeat: state.heartbeat,
      requests: state.requests,
      reconnects: state.reconnects,
      lastError: state.lastError,
    };
  }

  function destroy() {
    destroyed = true;
    stopHeartbeat();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    rejectAllPending('会话已关闭');
    try { if (ws) ws.terminate(); } catch {}
    state.phase = 'closed';
  }

  return {
    connect: async () => { state.connectedAt = Date.now(); await connect(); },
    request,
    snapshot,
    destroy,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); return; }
  if (!args.code) { usage(); throw new Error('缺少 --code'); }

  const config = require(path.join(dist, 'config', 'config.js'));
  config.CONFIG.clientVersion = args.ver;
  const proto = require(path.join(dist, 'utils', 'proto.js'));
  const crypto = require(path.join(dist, 'utils', 'crypto-wasm.js'));

  const outDir = path.resolve(args.out);
  ensureDir(outDir);
  const stateFile = path.join(outDir, `session-${args.account}.json`);

  console.log('[保活] 加载 proto 与 TSDK...');
  await proto.loadProto();
  await crypto.initWasm();

  console.log(`[保活] 登录中（ver=${args.ver}）...`);
  const session = createSession({ code: args.code, ver: args.ver, proto, crypto });
  await session.connect();
  const snap = session.snapshot();
  console.log(`[保活] 登录成功: ${snap.account} Lv${snap.level} gid=${snap.gid}`);
  console.log(`[保活] 心跳间隔 ${HEARTBEAT_MS / 1000}s，会话将持续保活`);

  // 状态文件定时落盘，供其它脚本读取
  const writeState = () => {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({
        ...session.snapshot(),
        port: args.port,
        ver: args.ver,
        updatedAt: new Date().toISOString(),
      }, null, 2), 'utf8');
    } catch {}
  };
  writeState();
  const stateTimer = setInterval(writeState, 10000);
  if (stateTimer.unref) stateTimer.unref();

  // 本地 HTTP 接口
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && req.url === '/status') {
      return send(200, { ok: true, data: session.snapshot() });
    }

    if (req.method === 'POST' && req.url === '/rpc') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', async () => {
        try {
          const body = JSON.parse(raw || '{}');
          const service = String(body.service || '');
          const method = String(body.method || '');
          if (!service || !method) return send(400, { ok: false, error: '缺少 service 或 method' });
          const hex = String(body.hex || '').replace(/[^0-9a-f]/gi, '');
          const payload = hex ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
          const r = await session.request(service, method, payload);
          return send(200, {
            ok: true,
            data: {
              errorCode: Number((r.meta && r.meta.error_code) || 0),
              errorMessage: String((r.meta && r.meta.error_message) || ''),
              replyHex: r.body.toString('hex'),
              replyLen: r.body.length,
            },
          });
        } catch (e) {
          return send(500, { ok: false, error: String(e.message || e) });
        }
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/shutdown') {
      send(200, { ok: true });
      setTimeout(() => { session.destroy(); server.close(); process.exit(0); }, 100);
      return;
    }

    send(404, { ok: false, error: '未知路径' });
  });

  server.listen(args.port, '127.0.0.1', () => {
    console.log(`[保活] HTTP 接口已监听 http://127.0.0.1:${args.port}`);
    console.log(`[保活] 状态文件：${stateFile}`);
    console.log('[保活] 接口：GET /status、POST /rpc、POST /shutdown');
  });

  const shutdown = () => {
    console.log('\n[保活] 收到退出信号，关闭会话');
    try { session.destroy(); } catch {}
    try { server.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => { console.error('[保活] 启动失败:', e.message || e); process.exit(1); });
