/**
 * 本机代理模式（PAC 自动代理）
 *
 * 用途：让本机 QQ / 微信客户端把农场网关流量交给抓包代理，
 * 免去手机 Wi-Fi 手动填代理的步骤。
 *
 * 组成：
 * - PAC 服务：本机 HTTP，返回只匹配农场域名的 PAC 脚本；
 * - 系统代理：把 AutoConfigURL 指向该 PAC，退出时按备份恢复；
 * - 代理监听：复用 capture 的 MITM 代理，只绑 127.0.0.1。
 *
 * 与手机模式的区别只在「谁把流量指过来」：
 * 手机模式靠用户手填 Wi-Fi 代理，本机模式靠系统 PAC。
 * MITM 代理本身、证书、Code 提取、好友提取完全复用同一套代码。
 */

const http = require('node:http');
const {
  buildPacScript,
  applyPacProxy,
  restoreSystemProxy,
  restoreSystemProxySync,
  isSupported,
} = require('./system-proxy');

/** 本机模式下 PAC 只转发这些域名，其余全部 DIRECT */
const DEFAULT_PAC_PATTERNS = Object.freeze([
  '*.nqf.qq.com',
  'nqf.qq.com',
  'q.qq.com',
  '*.qzone.qq.com',
]);

const PAC_PATH = '/proxy.pac';
const LOOPBACK = '127.0.0.1';

/**
 * 创建本机代理管理器。
 *
 * @param {object} deps
 * @param {object} deps.config 抓包配置
 * @param {string} deps.dataDir 数据目录（系统代理备份落点）
 * @param {Function} [deps.log]
 */
function createLocalProxyManager(deps = {}) {
  const { config, dataDir, log = () => {} } = deps;

  /** 当前生效状态；null 表示未启用 */
  let state = null;
  /** enable() 的并发互斥：避免连点两次起两个 PAC server 抢端口 */
  let inflight = null;
  /** 进程退出钩子是否已注册；只注册一次，避免重复监听 */
  let exitHookBound = false;

  /**
   * 注册进程退出兜底恢复。
   *
   * 为什么必须有：系统代理被改成指向本地 PAC 端口后，如果进程被 Ctrl+C、
   * 被 kill 或异常崩溃而没有恢复，PAC 端口一关整机就断网，用户很难定位。
   * 这里用同步恢复保证在退出前真正写完注册表。
   */
  function bindExitHook() {
    if (exitHookBound) return;
    exitHookBound = true;
    const restoreOnce = (signal) => {
      if (!state) return;
      const applied = state.pacUrl;
      const result = restoreSystemProxySync({ dataDir, appliedValue: applied });
      log('warn', `进程退出前恢复系统代理（${signal}）`, { restored: result.restored, reason: result.reason });
      state = null;
    };
    process.once('exit', () => restoreOnce('exit'));
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      // 不阻止默认退出行为：恢复完就交给 Node 继续处理原信号
      process.once(signal, () => restoreOnce(signal));
    }
  }

  function pacPort() {
    // PAC 与 MITM 代理分端口，避免同一端口既说 HTTP 又说 CONNECT
    return Number(config.pacPort) || 18001;
  }

  function pacUrl() {
    return `http://${LOOPBACK}:${pacPort()}${PAC_PATH}`;
  }

  function startPacServer() {
    const script = buildPacScript({
      proxyHost: LOOPBACK,
      proxyPort: Number(config.proxyPortFrom) || 18000,
      patterns: Array.isArray(config.pacPatterns) && config.pacPatterns.length
        ? config.pacPatterns
        : DEFAULT_PAC_PATTERNS,
    });

    const server = http.createServer((req, res) => {
      if (req.method !== 'GET' || !String(req.url || '').startsWith(PAC_PATH)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-ns-proxy-autoconfig; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(script);
    });

    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening);
        reject(new Error(`PAC 端口 ${pacPort()} 不可用: ${error.message}`));
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve({ server, script });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(pacPort(), LOOPBACK);
    });
  }

  /**
   * 启用本机代理：起 PAC 服务 + 写系统代理。
   *
   * 用 inflight 互斥：并发调用（例如用户连点两次按钮）会各起一个 PAC server，
   * 第二个必然端口冲突，而且可能把系统代理备份覆盖成中间态。
   *
   * @returns {Promise<{ pacUrl: string, previous: string, supported: boolean }>}
   */
  function enable() {
    if (state) return Promise.resolve({ pacUrl: state.pacUrl, previous: state.previous, supported: true });
    if (!isSupported()) return Promise.reject(new Error('本机代理模式仅支持 Windows；其他系统请使用手机 Wi-Fi 代理'));
    if (inflight) return inflight;

    inflight = (async () => {
      const { server, script } = await startPacServer();
      let applied;
      try {
        applied = await applyPacProxy({ dataDir, pacUrl: pacUrl() });
      } catch (error) {
        // 系统代理写失败时立刻关掉 PAC 服务，不留半开状态
        await new Promise((resolve) => server.close(() => resolve()));
        throw error;
      }

      state = {
        server,
        pacUrl: pacUrl(),
        pacPort: pacPort(),
        proxyPort: Number(config.proxyPortFrom) || 18000,
        patterns: Array.isArray(config.pacPatterns) && config.pacPatterns.length
          ? config.pacPatterns
          : [...DEFAULT_PAC_PATTERNS],
        script,
        previous: applied.previous,
        appliedAt: new Date().toISOString(),
      };
      bindExitHook();
      log('info', '本机代理模式已启用', { pacUrl: state.pacUrl, proxyPort: state.proxyPort });
      return { pacUrl: state.pacUrl, previous: state.previous, supported: true };
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /**
   * 关闭本机代理：恢复系统代理 + 关 PAC 服务。
   * @returns {Promise<{ restored: boolean, reason: string }>}
   */
  async function disable() {
    if (!state) {
      // 即使没有内存状态，也要尝试清理可能残留的注册表值
      const result = await restoreSystemProxy({ dataDir }).catch(() => ({ restored: false, reason: 'error' }));
      return { restored: result.restored === true, reason: result.reason || 'noop' };
    }
    const current = state;
    state = null;

    const result = await restoreSystemProxy({ dataDir, appliedValue: current.pacUrl })
      .catch(() => ({ restored: false, reason: 'error' }));
    await new Promise((resolve) => current.server.close(() => resolve()));
    log('info', '本机代理模式已关闭', { restored: result.restored, reason: result.reason });
    return { restored: result.restored === true, reason: result.reason || 'ok' };
  }

  /** 当前状态快照，供面板展示 */
  function snapshot() {
    if (!state) return { enabled: false, supported: isSupported() };
    return {
      enabled: true,
      supported: true,
      pacUrl: state.pacUrl,
      pacPort: state.pacPort,
      proxyPort: state.proxyPort,
      patterns: [...state.patterns],
      previous: state.previous,
      appliedAt: state.appliedAt,
    };
  }

  return { enable, disable, snapshot, isSupported: () => isSupported() };
}

module.exports = {
  DEFAULT_PAC_PATTERNS,
  PAC_PATH,
  createLocalProxyManager,
};
