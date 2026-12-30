export {};

/**
 * 主进程侧的 session-host 客户端。
 *
 * 通过本地 HTTP POST 向 session-host 发送 worker 控制消息（start/config_sync/api_call/stop），
 * 通过 SSE 接收 worker 上报的消息（status_sync/log/api_response/断开/退出）。
 * 对外伪装成 worker-manager 需要的 child 对象（send/on/once/kill/exitCode/signalCode），
 * 因此 worker-manager 其余逻辑无需感知连接实际由独立宿主进程持有。
 */

const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const CONNECT_TIMEOUT_MS = 3000;
const POST_TIMEOUT_MS = 15000;

function revivePayload(value: any): any {
    if (Array.isArray(value)) return value.map(revivePayload);
    if (value && typeof value === 'object') {
        if (value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
        for (const key of Object.keys(value)) value[key] = revivePayload(value[key]);
    }
    return value;
}

function getSessionHostBaseUrl(): string {
    return String(process.env.FARM_SESSION_HOST_URL || '').trim().replace(/\/+$/, '');
}

function getSessionHostToken(): string {
    return String(process.env.FARM_SESSION_HOST_TOKEN || '').trim();
}

function isSessionHostConfigured(): boolean {
    return !!getSessionHostBaseUrl();
}

function parseBaseUrl(baseUrl: string): any {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('FARM_SESSION_HOST_URL 只支持 http/https');
    return parsed;
}

function requestJson(baseUrl: string, method: string, pathname: string, body: any, token: string, timeoutMs = POST_TIMEOUT_MS): Promise<{ status: number, data: any }> {
    return new Promise((resolve, reject) => {
        let parsed: any;
        try { parsed = parseBaseUrl(baseUrl); } catch (error) { reject(error); return; }
        const lib = parsed.protocol === 'https:' ? https : http;
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const headers: Record<string, string | number> = {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
        const req = lib.request({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            method,
            path: pathname,
            headers,
        }, (res: any) => {
            const chunks: any[] = [];
            res.on('data', (chunk: any) => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let data: any = null;
                try { data = text ? revivePayload(JSON.parse(text)) : null; } catch { data = null; }
                resolve({ status: Number(res.statusCode) || 0, data });
            });
        });
        req.setTimeout(Math.max(500, timeoutMs), () => {
            req.destroy(new Error(`session-host 请求超时（${method} ${pathname}）`));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function isSessionActiveOnHost(accountRef: any): Promise<boolean> {
    const base = getSessionHostBaseUrl();
    if (!base) return false;
    const accountId = String(typeof accountRef === 'object' && accountRef !== null ? accountRef.id : accountRef || '').trim();
    if (!accountId) return false;
    try {
        const response = await requestJson(base, 'GET', '/sessions', undefined, getSessionHostToken(), 2500);
        if (response.status !== 200 || !response.data?.ok) return false;
        const sessions = response.data?.data?.sessions;
        return Array.isArray(sessions) && sessions.some((item: any) => String(item?.accountId) === accountId && item?.alive !== false);
    } catch {
        return false;
    }
}

function createSessionHostClient(options: any = {}) {
    const baseUrl = String(options.url || getSessionHostBaseUrl()).trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('未配置 session-host 地址（FARM_SESSION_HOST_URL）');
    const token = String(options.token ?? getSessionHostToken()).trim();
    const log = typeof options.log === 'function' ? options.log : () => {};
    const adapters = new Map<string, any>();
    let connected = false;
    let closed = false;
    let streamReq: any = null;
    let retryTimer: any = null;
    let retryCount = 0;
    let lastSeq = 0;
    const connectWaiters: Array<{ resolve: () => void, reject: (error: Error) => void, timer: any }> = [];

    function resolveConnectWaiters(): void {
        while (connectWaiters.length) {
            const waiter = connectWaiters.shift()!;
            clearTimeout(waiter.timer);
            waiter.resolve();
        }
    }

    function rejectConnectWaiters(error: Error): void {
        while (connectWaiters.length) {
            const waiter = connectWaiters.shift()!;
            clearTimeout(waiter.timer);
            waiter.reject(error);
        }
    }

    function waitConnected(timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
        if (connected) return Promise.resolve();
        if (closed) return Promise.reject(new Error('session-host 客户端已关闭'));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const index = connectWaiters.findIndex(item => item.timer === timer);
                if (index >= 0) connectWaiters.splice(index, 1);
                reject(new Error(`无法连接 session-host（${baseUrl}）`));
            }, Math.max(300, timeoutMs));
            if (typeof timer.unref === 'function') timer.unref();
            connectWaiters.push({ resolve, reject, timer });
        });
    }

    function handleEvent(event: any): void {
        if (!event || typeof event !== 'object') return;
        if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq;
        if (event.type === 'ready') {
            connected = true;
            retryCount = 0;
            resolveConnectWaiters();
            return;
        }
        const accountId = String(event.accountId || '');
        const adapter = adapters.get(accountId);
        if (!adapter) return;
        if (event.type === 'message') {
            adapter.emit('message', revivePayload(event.msg));
        } else if (event.type === 'worker_error') {
            const error = new Error(String(event.message || 'session-host worker error'));
            if (adapter.listenerCount('error') > 0) adapter.emit('error', error);
        } else if (event.type === 'exit') {
            const code = Number(event.code) || 0;
            const signal = event.signal || null;
            adapter.exitCode = code;
            adapter.signalCode = signal;
            adapter.emit('exit', code, signal);
        }
    }

    function scheduleReconnect(): void {
        if (closed || retryTimer) return;
        const delay = Math.min(5000, 300 * (2 ** Math.min(4, retryCount)));
        retryCount += 1;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            connectStream();
        }, delay);
        if (typeof retryTimer.unref === 'function') retryTimer.unref();
    }

    function connectStream(): void {
        if (closed) return;
        let parsed: any;
        try { parsed = parseBaseUrl(baseUrl); } catch { scheduleReconnect(); return; }
        const lib = parsed.protocol === 'https:' ? https : http;
        const query = lastSeq > 0 ? `?since=${encodeURIComponent(String(lastSeq))}` : '';
        const headers: Record<string, string> = { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' };
        if (token) headers.Authorization = `Bearer ${token}`;
        let settled = false;
        const req = lib.request({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            method: 'GET',
            path: `/events${query}`,
            headers,
        }, (res: any) => {
            if (res.statusCode !== 200) {
                res.resume();
                scheduleReconnect();
                return;
            }
            connected = true;
            streamReq = req;
            try { (res.socket || req.socket)?.unref?.(); } catch {}
            res.setEncoding('utf8');
            let pending = '';
            res.on('data', (chunk: string) => {
                pending += chunk;
                const blocks = pending.split(/\r?\n\r?\n/);
                pending = blocks.pop() || '';
                for (const block of blocks) {
                    const dataLines = block.split(/\r?\n/)
                        .filter((line: string) => line.startsWith('data:'))
                        .map((line: string) => line.slice(5).trimStart());
                    if (!dataLines.length) continue;
                    try { handleEvent(JSON.parse(dataLines.join('\n'))); } catch (error: any) {
                        log(`解析 session-host 事件失败：${error?.message || error}`);
                    }
                }
            });
            const drop = () => {
                if (streamReq === req) streamReq = null;
                connected = false;
                scheduleReconnect();
            };
            res.on('end', drop);
            res.on('close', drop);
            res.on('error', drop);
        });
        req.setTimeout(0);
        req.on('error', () => {
            if (!settled && !connected) { settled = true; }
            scheduleReconnect();
        });
        req.end();
    }

    function createAdapter(account: any): any {
        const accountId = String(account?.id || '').trim();
        const adapter: any = new EventEmitter();
        adapter.accountId = accountId;
        adapter.exitCode = null;
        adapter.signalCode = null;
        adapter.killed = false;
        let chain: Promise<any> = Promise.resolve();
        const enqueue = (task: () => Promise<any>) => {
            chain = chain.then(task, task);
            return chain;
        };
        const emitWorkerError = (error: Error) => {
            if (adapter.listenerCount('error') > 0) adapter.emit('error', error);
        };
        const emitExit = (code: number, signal: string | null) => {
            if (adapter._exitEmitted) return;
            adapter._exitEmitted = true;
            adapter.exitCode = code;
            adapter.signalCode = signal;
            if (adapters.get(accountId) === adapter) adapters.delete(accountId);
            adapter.emit('exit', code, signal);
        };
        adapter.send = (payload: any): void => {
            const outbound = payload && payload.type === 'start'
                ? { ...payload, meta: { ...(payload.meta || {}), name: String(account.name || ''), platform: String(account.platform || '') } }
                : payload;
            enqueue(async () => {
                try {
                    await waitConnected(CONNECT_TIMEOUT_MS);
                    const response = await requestJson(baseUrl, 'POST', `/sessions/${encodeURIComponent(accountId)}/message`, outbound, token);
                    if (response.status !== 200 || !response.data?.ok) {
                        throw new Error(String(response.data?.error || `session-host 返回 HTTP ${response.status}`));
                    }
                } catch (error: any) {
                    const normalized = error instanceof Error ? error : new Error(String(error));
                    emitWorkerError(normalized);
                    if (outbound?.type === 'start') {
                        emitExit(1, null);
                    } else if (outbound?.type === 'api_call' && outbound.id !== undefined) {
                        adapter.emit('message', {
                            type: 'api_response',
                            id: outbound.id,
                            error: { message: normalized.message, code: (normalized as any).code },
                        });
                    }
                }
            });
        };
        adapter.kill = (): void => {
            adapter.killed = true;
            enqueue(async () => {
                try {
                    await waitConnected(1000);
                    await requestJson(baseUrl, 'POST', `/sessions/${encodeURIComponent(accountId)}/kill`, {}, token, 4000);
                } catch {}
            });
        };
        adapters.set(accountId, adapter);
        return adapter;
    }

    function close(): void {
        closed = true;
        connected = false;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        try { streamReq?.destroy(); } catch {}
        rejectConnectWaiters(new Error('session-host 客户端已关闭'));
        for (const adapter of adapters.values()) adapter._exitEmitted = true;
        adapters.clear();
    }

    connectStream();

    return {
        baseUrl,
        createAdapter,
        waitConnected,
        close,
        get connected() { return connected; },
    };
}

module.exports = {
    getSessionHostBaseUrl,
    getSessionHostToken,
    isSessionHostConfigured,
    isSessionActiveOnHost,
    createSessionHostClient,
};
