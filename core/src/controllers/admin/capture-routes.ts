import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

/**
 * 抓包登录路由
 *
 * 把 core/src/capture 已有的 MITM 能力接到管理面板，消除「改 Wi-Fi 代理 → curl 建会话
 * → 手动拷帧目录」这几个手工步骤。
 *
 * 接口：
 * - GET    /api/capture/session            当前抓包会话快照（不存在则自动建）
 * - POST   /api/capture/session/reset      重建会话（丢弃已抓到的 Code）
 * - POST   /api/capture/session/start      启动 MITM 代理
 * - POST   /api/capture/session/stop       停止 MITM 代理
 * - GET    /api/capture/cert               下载根 CA（DER/.cer）
 * - POST   /api/capture/commit             用抓到的 Code 建号并启动
 * - GET    /api/capture/local-proxy        本机代理（PAC）状态
 * - POST   /api/capture/local-proxy/enable 启用本机代理
 * - POST   /api/capture/local-proxy/disable 关闭本机代理并恢复系统代理
 *
 * 会话 ID 由后端生成，前端不传，避免出现多个并发会话互相覆盖代理端口。
 */

const { createAuthRequired, handleApiError } = require('./middleware');

/** 管理面板固定使用这一个会话 ID：MITM 代理端口是单例资源 */
const PANEL_SESSION_ID = 'panel-capture';

/** 抓包核心懒加载：未安装 node-forge 等依赖时不至于整个面板起不来 */
let captureCore: any = null;
let captureError = '';

function getCaptureCore(): any {
    if (captureCore) return captureCore;
    if (captureError) throw new Error(captureError);
    try {
        const { createCaptureCore } = require('../../capture');
        const { getDataDir } = require('../../config/runtime-paths');
        captureCore = createCaptureCore({ dataDir: getDataDir() });
        return captureCore;
    } catch (error: any) {
        captureError = String(error?.message || error || '抓包模块加载失败');
        throw new Error(captureError);
    }
}

/** 统一走抓包核心的进程内 API，与独立模式共用同一套 handler */
async function callCapture(method: string, path: string, body: any = {}, sessionId = PANEL_SESSION_ID) {
    const core = getCaptureCore();
    const result = await core.handleApiRequest(method, path, body, { sessionId });
    if (result.status >= 400 || (result.body && result.body.ok === false)) {
        const message = String(result.body?.error || `抓包服务返回 ${result.status}`);
        throw Object.assign(new Error(message), { statusCode: result.status });
    }
    return result.body?.data ?? {};
}

/** 保证会话存在；面板每次进入都复用同一个会话 */
async function ensureSession(platform = 'qq') {
    const core = getCaptureCore();
    await core.ready;
    const existing = core.sessionStore.getSession(PANEL_SESSION_ID);
    // 平台是会话属性，首次创建后不会自动跟随。用户切换 QQ / 微信时必须重建，
    // 否则会把 QQ 抓到的 Code 按微信平台建号（或反之）。
    if (existing && existing.platform !== platform) {
        await callCapture('DELETE', `/api/sessions/${PANEL_SESSION_ID}`);
    } else if (existing) {
        return existing;
    }
    await callCapture('POST', '/api/sessions', { platform });
    return core.sessionStore.getSession(PANEL_SESSION_ID);
}

function buildSessionView(session: any) {
    const core = getCaptureCore();
    const snapshot = core.sessionStore.buildSnapshot(session);
    return {
        sessionId: session.id,
        platform: session.platform,
        captured: snapshot.captured === true,
        // Code 只回给管理员面板，用于显示「已抓到」和提交建号；不回显全文，只给前后各 4 位
        codePreview: session.code ? `${session.code.slice(0, 4)}…${session.code.slice(-4)}` : '',
        codeLength: session.code ? String(session.code).length : 0,
        openId: session.openId || '',
        clientVersion: session.clientVersion || '',
        friends: snapshot.friends,
        proxy: {
            ...snapshot.proxy,
            host: snapshot.publicInfo?.host || '',
            addresses: snapshot.publicInfo?.addresses || [],
            port: snapshot.publicInfo?.mitmPort || 0,
            autoStopSec: snapshot.publicInfo?.mitmProxyAutoStopSec || 0,
            // 面板走自己的鉴权路由，不能用独立模式的 /cert/mitmproxy-ca-cert.cer
            certUrl: '/api/capture/cert',
        },
        localProxy: core.localProxy ? core.localProxy.snapshot() : { enabled: false, supported: false },
    };
}

function mountCaptureRoutes(app: Application, ctx: AdminContext): void {
    const authRequired = createAuthRequired(ctx);
    // 证书下载单独放行：手机浏览器装信任时没有管理员 Token。
    // 根 CA 是公钥证书（私钥留在服务端磁盘），公开下载不构成中间人风险。
    app.get('/api/capture/cert', (_req: Request, res: Response) => {
        try {
            const der = getCaptureCore().getCaCertDer();
            res.setHeader('Content-Type', 'application/x-x509-ca-cert');
            res.setHeader('Content-Disposition', 'inline; filename="qq-farm-capture-ca.cer"');
            res.setHeader('Cache-Control', 'no-store');
            res.send(der);
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // 其余抓包接口都要管理员 Token
    app.use('/api/capture', authRequired);

    // 会话状态：前端轮询这里拿 Code / 好友 / 代理地址
    app.get('/api/capture/session', async (req: Request, res: Response) => {
        try {
            const platform = String(req.query.platform || 'qq') === 'wx' ? 'wx' : 'qq';
            const session = await ensureSession(platform);
            res.json({ ok: true, data: buildSessionView(session) });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // 重建会话：用户点了「重新抓」时清掉旧 Code，避免误提交过期凭据
    app.post('/api/capture/session/reset', async (req: Request, res: Response) => {
        try {
            const platform = String(req.body?.platform || 'qq') === 'wx' ? 'wx' : 'qq';
            const core = getCaptureCore();
            await core.ready;
            await callCapture('DELETE', `/api/sessions/${PANEL_SESSION_ID}`);
            await callCapture('POST', '/api/sessions', { platform });
            const session = core.sessionStore.getSession(PANEL_SESSION_ID);
            res.json({ ok: true, data: buildSessionView(session) });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/capture/session/start', async (req: Request, res: Response) => {
        try {
            const platform = String(req.body?.platform || 'qq') === 'wx' ? 'wx' : 'qq';
            await ensureSession(platform);
            // advertiseHost 让前端能把面板当前访问的地址作为手机填代理的提示
            const advertiseHost = String(req.body?.advertiseHost || '').trim();
            await callCapture('POST', '/api/capture/start', { advertiseHost });
            const core = getCaptureCore();
            res.json({ ok: true, data: buildSessionView(core.sessionStore.getSession(PANEL_SESSION_ID)) });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/capture/session/stop', async (_req: Request, res: Response) => {
        try {
            await callCapture('POST', '/api/capture/stop');
            const core = getCaptureCore();
            const session = core.sessionStore.getSession(PANEL_SESSION_ID);
            res.json({ ok: true, data: session ? buildSessionView(session) : { captured: false } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // 用抓到的 Code 建号：复用 /api/accounts 的判重、凭据绑定与自动启动逻辑
    app.post('/api/capture/commit', async (req: Request, res: Response) => {
        try {
            // 显式传 platform：切换平台后会话会被重建，这里以请求为准而不是读旧会话
            const platform = String(req.body?.platform || 'qq') === 'wx' ? 'wx' : 'qq';
            const session = await ensureSession(platform);
            if (!session.code) {
                return res.status(400).json({ ok: false, error: '尚未抓到 Code，请先启动代理并在游戏内登录' });
            }
            const name = String(req.body?.name || '').trim();
            const friendGids = [...session.friendGids];
            const payload = {
                // Code 单独回给前端，由前端走已有的 /api/accounts 提交流程，
                // 避免这里再实现一套建号逻辑（判重、凭据绑定、自动启动都已在那边）。
                code: session.code,
                openId: session.openId || '',
                platform,
                name,
                clientVersion: session.clientVersion || '',
                friendGids,
            };
            // Code 是一次性的：这里已交给调用方，必须立刻从会话里清掉，
            // 否则前端重复点提交会拿同一个已消费的 Code 再建一次账号。
            // 保留好友 GID 与代理状态，只清凭据字段。
            session.code = '';
            session.openId = '';
            session.clientVersion = '';
            res.json({ ok: true, data: payload });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // ---------- 本机代理（PAC） ----------

    app.get('/api/capture/local-proxy', (_req: Request, res: Response) => {
        try {
            const core = getCaptureCore();
            res.json({ ok: true, data: core.localProxy ? core.localProxy.snapshot() : { enabled: false, supported: false } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/capture/local-proxy/enable', async (_req: Request, res: Response) => {
        try {
            const core = getCaptureCore();
            await core.ready;
            if (!core.localProxy) return res.status(400).json({ ok: false, error: '本机代理不可用' });
            // 本机模式要求 MITM 代理只绑回环，否则系统 PAC 指过来会绕一圈局域网
            const started = await core.localProxy.enable();
            res.json({ ok: true, data: { ...started, state: core.localProxy.snapshot() } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/capture/local-proxy/disable', async (_req: Request, res: Response) => {
        try {
            const core = getCaptureCore();
            await core.ready;
            if (!core.localProxy) return res.status(400).json({ ok: false, error: '本机代理不可用' });
            const result = await core.localProxy.disable();
            res.json({ ok: true, data: { ...result, state: core.localProxy.snapshot() } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });
}

module.exports = {
    PANEL_SESSION_ID,
    mountCaptureRoutes,
};
