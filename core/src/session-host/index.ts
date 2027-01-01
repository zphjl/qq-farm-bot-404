export {};

/**
 * session-host 独立进程入口。
 *
 * 环境变量：
 *   SESSION_HOST_PORT       默认 6002
 *   SESSION_HOST_HOST       默认 127.0.0.1（监听非本机必须设置 SESSION_HOST_TOKEN）
 *   SESSION_HOST_TOKEN      可选管理令牌
 *   SESSION_HOST_WORKER_SCRIPT  可选自定义 worker 入口脚本
 *   FARM_DATA_DIR / FARM_RUNTIME_MODE 等会原样传给 fork 出来的 worker
 */

const path = require('node:path');
const { createSessionHostServer } = require('./server');

const DEFAULT_PORT = 6002;

function log(message: string): void {
    process.stdout.write(`[session-host] ${message}\n`);
}

function warn(message: string): void {
    process.stderr.write(`[session-host] ${message}\n`);
}

function start(): void {
    const host = String(process.env.SESSION_HOST_HOST || '127.0.0.1').trim();
    const port = Number(process.env.SESSION_HOST_PORT || DEFAULT_PORT);
    const token = String(process.env.SESSION_HOST_TOKEN || '').trim();
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`无效端口：${process.env.SESSION_HOST_PORT}`);
    }
    const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    if (!loopback && !token) {
        throw new Error('监听非本机地址时必须设置 SESSION_HOST_TOKEN，否则任何能访问该端口的人都能控制账号进程');
    }
    let hostServer: any = null;
    let server: any = null;
    hostServer = createSessionHostServer({
        token,
        log: (message: string) => log(message),
        onShutdown: () => {
            log('收到关闭请求，正在停止全部会话...');
            hostServer.shutdownAll();
            server.close(() => process.exit(0));
            setTimeout(() => process.exit(0), 1500).unref?.();
        },
    });
    server = hostServer.server;
    server.on('error', (error: any) => {
        warn(`服务启动失败：${error?.message || error}`);
        process.exitCode = 1;
    });
    server.listen(port, host, () => {
        log(`已启动：http://${host}:${port}（worker 入口 ${path.basename(process.env.SESSION_HOST_WORKER_SCRIPT || 'core/dist/core/worker.js')}）`);
        if (!token) log('未设置 SESSION_HOST_TOKEN（仅建议本机监听）');
        log(`主进程接入：设置 FARM_SESSION_HOST_URL=http://${host}:${port}${token ? ' 并设置相同 FARM_SESSION_HOST_TOKEN' : ''}`);
    });
    const shutdown = () => {
        hostServer.shutdownAll();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500).unref?.();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('SIGBREAK', shutdown);
}

try {
    start();
} catch (error: any) {
    warn(String(error?.message || error));
    process.exitCode = 1;
}
