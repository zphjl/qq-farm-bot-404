export {};

const http = require('node:http');

const MAX_BODY_BYTES = 64 * 1024;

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
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
                reject(Object.assign(new Error('请求体不是有效 JSON'), { status: 400 }));
            }
        });
        req.on('error', error => reject(error));
    });
}

function errorStatus(error: any): number {
    const code = String(error?.code || '');
    if (code === 'ACCOUNT_NOT_FOUND') return 404;
    if (code === 'AMBIGUOUS_ACCOUNT' || code === 'NEEDS_RESCAN') return 409;
    if (code === 'WX_NOT_BOUND' || code === 'QQ_NOT_BOUND' || code === 'QQ_UIN_MISSING') return 412;
    if (code === 'UNSUPPORTED_PLATFORM') return 400;
    return 502;
}

/**
 * 本地 HTTP API（默认仅监听 127.0.0.1）：
 *   GET  /health   -> 存活检查（无需令牌）
 *   GET  /status   -> 账号状态（不含任何凭据/Token）
 *   POST /code     -> { accountId?, name?, platform?, uin? } 取新的一次性 Code
 *   POST /refresh  -> { accountId } 手动触发微信凭据续期
 */
function createKeeperHttpServer(service: any, options: any = {}) {
    const token = String(options.token ?? process.env.CODE_KEEPER_TOKEN ?? '').trim();

    function authorized(req: any): boolean {
        if (!token) return true;
        return req.headers?.authorization === `Bearer ${token}`;
    }

    const server = http.createServer(async (req: any, res: any) => {
        try {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const pathname = url.pathname.replace(/\/+$/, '') || '/';
            if (req.method === 'GET' && pathname === '/health') {
                return sendJson(res, 200, { ok: true, service: 'code-keeper' });
            }
            if (!authorized(req)) {
                return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '缺少或错误的管理令牌' });
            }
            if (req.method === 'GET' && pathname === '/status') {
                return sendJson(res, 200, { ok: true, data: service.listStatus() });
            }
            if (req.method === 'POST' && pathname === '/code') {
                const body = await readJsonBody(req);
                const data = await service.issueCode(body || {});
                return sendJson(res, 200, { ok: true, data });
            }
            if (req.method === 'POST' && pathname === '/refresh') {
                const body = await readJsonBody(req);
                const account = await service.refreshAccount(body || {});
                return sendJson(res, 200, { ok: true, data: { accountId: account.id, refreshedAt: Date.now() } });
            }
            return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '接口不存在' });
        } catch (error: any) {
            const status = Number(error?.status) || errorStatus(error);
            const message = String(error?.message || '请求失败').slice(0, 300);
            return sendJson(res, status, { ok: false, code: String(error?.code || 'KEEPER_ERROR'), error: message });
        }
    });
    return server;
}

module.exports = { createKeeperHttpServer };
