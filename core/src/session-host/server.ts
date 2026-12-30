export {};

/**
 * session-host 独立会话宿主。
 *
 * 每个挂机账号运行在一个独立 fork 出来的 worker 进程里；worker 自己持有游戏 WebSocket、
 * TSDK/ACE 与心跳。主进程（core/client.js）只通过本服务的本地 HTTP/SSE 接口收发 worker
 * 消息，因此主进程重启时 worker 进程与游戏连接保持不变，重新连上即可继续使用原会话，
 * 不需要新的登录 Code。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const EVENT_RING_SIZE = 300;
const SSE_PING_MS = 15_000;
const STOP_GRACE_MS = 800;

function revivePayload(value: any): any {
    if (Array.isArray(value)) return value.map(revivePayload);
    if (value && typeof value === 'object') {
        if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
        for (const key of Object.keys(value)) value[key] = revivePayload(value[key]);
    }
    return value;
}

function parseJson(text: string): any {
    return revivePayload(JSON.parse(text));
}

function sendJson(res: any, status: number, payload: any): void {
    const body = Buffer.from(JSON.stringify(payload));
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function readJsonBody(req: any): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: any[] = [];
        let size = 0;
        req.on('data', (chunk: any) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('请求体过大'), { status: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!chunks.length) return resolve({});
            try {
                resolve(parseJson(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(Object.assign(new Error('请求体不是有效 JSON'), { status: 400 }));
            }
        });
        req.on('error', (error: any) => reject(error));
    });
}

function defaultCoreRoot(): string {
    return path.resolve(__dirname, '../..');
}

function resolveWorkerScript(override?: string): { script: string, execArgv: string[] } {
    const coreRoot = defaultCoreRoot();
    const configured = String(override || process.env.SESSION_HOST_WORKER_SCRIPT || '').trim();
    const candidates = [
        configured,
        path.join(coreRoot, 'dist', 'core', 'worker.js'),
        path.join(coreRoot, 'src', 'core', 'worker.ts'),
    ].filter(Boolean);
    for (const file of candidates) {
        if (!fs.existsSync(file)) continue;
        const isTs = file.endsWith('.ts');
        return { script: file, execArgv: isTs ? ['--require', 'tsx/cjs'] : [] };
    }
    throw new Error('找不到 worker 入口脚本，请先执行 pnpm -C core build:ts');
}

function createSessionHostServer(options: any = {}) {
    const log = typeof options.log === 'function' ? options.log : (message: string) => {
        process.stdout.write(`[session-host] ${message}\n`);
    };
    const token = String(options.token ?? process.env.SESSION_HOST_TOKEN ?? '').trim();
    const sessions = new Map<string, any>();
    const clients = new Set<any>();
    const eventRing: any[] = [];
    let eventSeq = 0;

    function listSessions(): any[] {
        return Array.from(sessions.values()).map(session => ({
            accountId: session.accountId,
            pid: session.pid || 0,
            name: session.name || '',
            platform: session.platform || '',
            startedAt: session.startedAt,
            alive: !!session.alive,
        }));
    }

    function rememberAndSend(res: any, event: any): void {
        if (typeof event.seq !== 'number') {
            eventSeq += 1;
            event.seq = eventSeq;
            eventRing.push(event);
            while (eventRing.length > EVENT_RING_SIZE) eventRing.shift();
        }
        try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch {}
    }

    function broadcast(event: any): void {
        eventSeq += 1;
        event.seq = eventSeq;
        eventRing.push(event);
        while (eventRing.length > EVENT_RING_SIZE) eventRing.shift();
        for (const res of clients) rememberAndSend(res, event);
    }

    function spawnSession(accountId: string, startPayload: any): any {
        const { script, execArgv } = resolveWorkerScript(options.workerScript);
        const env = {
            ...process.env,
            FARM_ACCOUNT_ID: accountId,
            FARM_RUNTIME_MODE: 'fork',
        };
        const child = fork(script, [], {
            cwd: options.workerCwd || path.resolve(__dirname, '../..'),
            env,
            execArgv,
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        const session: any = {
            accountId,
            child,
            pid: child.pid || 0,
            alive: true,
            startedAt: Date.now(),
            name: String(startPayload?.meta?.name || ''),
            platform: String(startPayload?.meta?.platform || startPayload?.config?.platform || ''),
            stopTimer: null,
            send: null,
        };
        sessions.set(accountId, session);
        let online = false;
        const pending: any[] = [];
        session.send = (msg: any): boolean => {
            if (!session.alive || !session.child) return false;
            if (!online) {
                pending.push(msg);
                return true;
            }
            try {
                session.child.send(msg, (error: any) => {
                    if (error) broadcast({ type: 'worker_error', accountId, message: String(error?.message || error) });
                });
                return true;
            } catch (error: any) {
                broadcast({ type: 'worker_error', accountId, message: String(error?.message || error) });
                return false;
            }
        };
        child.once('spawn', () => {
            online = true;
            log(`账号 ${accountId} 的 worker 已启动，PID=${child.pid || 0}`);
            for (const msg of pending.splice(0)) session.send(msg);
        });
        child.on('message', (msg: any) => {
            broadcast({ type: 'message', accountId, msg });
        });
        child.on('error', (error: any) => {
            broadcast({ type: 'worker_error', accountId, message: String(error?.message || error) });
        });
        child.on('exit', (code: number | null, signal: string | null) => {
            if (session.stopTimer) {
                clearTimeout(session.stopTimer);
                session.stopTimer = null;
            }
            session.alive = false;
            if (sessions.get(accountId) === session) sessions.delete(accountId);
            log(`账号 ${accountId} 的 worker 已退出（code=${code ?? 0}，signal=${signal || 'none'}）`);
            broadcast({ type: 'exit', accountId, code: Number(code ?? 0) || 0, signal: signal || null });
        });
        session.send(startPayload);
        return session;
    }

    function stopSession(accountId: string, force = false): boolean {
        const session = sessions.get(accountId);
        if (!session || !session.alive) return false;
        if (force) {
            try { session.child.kill(); } catch {}
            return true;
        }
        session.send({ type: 'stop' });
        if (!session.stopTimer) {
            session.stopTimer = setTimeout(() => {
                session.stopTimer = null;
                if (session.alive) {
                    log(`账号 ${accountId} 的 worker 未在 ${STOP_GRACE_MS}ms 内退出，强制结束`);
                    try { session.child.kill(); } catch {}
                }
            }, STOP_GRACE_MS);
            if (typeof session.stopTimer.unref === 'function') session.stopTimer.unref();
        }
        return true;
    }

    function shutdownAll(): void {
        for (const accountId of Array.from(sessions.keys())) stopSession(accountId, true);
        for (const res of clients) {
            try { res.end(); } catch {}
        }
        clients.clear();
    }

    function authorized(req: any): boolean {
        if (!token) return true;
        return req.headers?.authorization === `Bearer ${token}`;
    }

    async function handle(req: any, res: any): Promise<void> {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = url.pathname.replace(/\/+$/, '') || '/';
        if (req.method === 'GET' && pathname === '/health') {
            return sendJson(res, 200, { ok: true, service: 'session-host', sessions: sessions.size });
        }
        if (!authorized(req)) {
            return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '缺少或错误的管理令牌' });
        }
        if (req.method === 'GET' && pathname === '/sessions') {
            return sendJson(res, 200, { ok: true, data: { sessions: listSessions() } });
        }
        if (req.method === 'GET' && pathname === '/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            });
            res.write(': connected\n\n');
            const sinceRaw = Number(url.searchParams.get('since'));
            if (Number.isFinite(sinceRaw) && sinceRaw > 0) {
                for (const event of eventRing) {
                    if (event.seq > sinceRaw) {
                        try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch {}
                    }
                }
            }
            try {
                res.write(`data: ${JSON.stringify({ type: 'ready', seq: eventSeq, sessions: listSessions() })}\n\n`);
            } catch {}
            clients.add(res);
            const ping = setInterval(() => {
                try { res.write(': ping\n\n'); } catch {}
            }, SSE_PING_MS);
            if (typeof ping.unref === 'function') ping.unref();
            const cleanup = () => {
                clearInterval(ping);
                clients.delete(res);
            };
            req.on('close', cleanup);
            res.on('error', cleanup);
            return;
        }
        if (req.method === 'POST' && pathname === '/shutdown') {
            sendJson(res, 200, { ok: true, data: { shuttingDown: true } });
            if (typeof options.onShutdown === 'function') options.onShutdown();
            else shutdownAll();
            return;
        }
        const messageMatch = /^\/sessions\/([^/]+)\/message$/.exec(pathname);
        if (req.method === 'POST' && messageMatch) {
            const accountId = decodeURIComponent(messageMatch[1]);
            const payload = await readJsonBody(req);
            if (!payload || typeof payload !== 'object') {
                return sendJson(res, 400, { ok: false, code: 'BAD_MESSAGE', error: '消息必须是对象' });
            }
            if (payload.type === 'start') {
                let session = sessions.get(accountId);
                if (session && session.alive) {
                    if (payload?.meta?.name) session.name = String(payload.meta.name);
                    if (payload?.meta?.platform) session.platform = String(payload.meta.platform);
                    return sendJson(res, 200, { ok: true, data: { accountId, existing: true, pid: session.pid || 0 } });
                }
                try {
                    session = spawnSession(accountId, payload);
                } catch (error: any) {
                    return sendJson(res, 500, { ok: false, code: 'WORKER_START_FAILED', error: String(error?.message || error) });
                }
                return sendJson(res, 200, { ok: true, data: { accountId, started: true, pid: session.pid || 0 } });
            }
            const session = sessions.get(accountId);
            if (!session || !session.alive) {
                if (payload.type === 'config_sync' || payload.type === 'reload_config' || payload.type === 'stop') {
                    return sendJson(res, 200, { ok: true, data: { accountId, ignored: true } });
                }
                return sendJson(res, 404, { ok: false, code: 'SESSION_NOT_FOUND', error: `账号 ${accountId} 没有在 session-host 运行` });
            }
            if (payload.type === 'stop') stopSession(accountId, false);
            else session.send(payload);
            return sendJson(res, 200, { ok: true, data: { accountId } });
        }
        const killMatch = /^\/sessions\/([^/]+)\/kill$/.exec(pathname);
        if (req.method === 'POST' && killMatch) {
            const accountId = decodeURIComponent(killMatch[1]);
            const killed = stopSession(accountId, true);
            return sendJson(res, 200, { ok: true, data: { accountId, killed } });
        }
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '接口不存在' });
    }

    const server = http.createServer((req: any, res: any) => {
        handle(req, res).catch((error: any) => {
            const status = Number(error?.status) || 500;
            if (!res.headersSent) sendJson(res, status, { ok: false, code: String(error?.code || 'HOST_ERROR'), error: String(error?.message || error) });
            else { try { res.end(); } catch {} }
        });
    });

    return { server, sessions, listSessions, stopSession, shutdownAll, eventRing, getEventSeq: () => eventSeq };
}

module.exports = { createSessionHostServer };
