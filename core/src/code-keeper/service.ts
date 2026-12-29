export {};

/**
 * code-keeper 核心服务：
 * - 微信账号：持有扫码得到的长凭据（loginBuffer / refresh token），到期前只滚动令牌，按需换新 Code；
 * - QQ 账号：通过 NapCat / qq-miniapp-openauth 的 /miniapp 接口，用当前 QQ 登录态重签 Code；
 * - 对外只暴露状态与一次性 Code，不返回任何长期凭据。
 */

const axios = require('axios').default;
const { WxLoginService } = require('../services/wx-login/service');
const { TARGET_APP_ID, isWxPlatform } = require('../services/wx-login/constants');
const {
    isDefinitiveWxCredentialError,
    shouldRefreshForCodeError,
    sanitizeWxCredentialError,
} = require('../services/wx-login/credential-errors');
const { normalizeKeeperPlatform } = require('./store');

const QQ_MINIAPP_APP_ID = '1112386029';
const RENEW_AHEAD_MS = 5 * 60_000;
const DEFAULT_TICK_MS = 60_000;
const MIN_FAILURE_BACKOFF_MS = 30_000;
const MAX_FAILURE_BACKOFF_MS = 15 * 60_000;
const QQ_TIMEOUT_MS = 15_000;

function keeperError(code: string, message: string, extra: any = {}): any {
    return Object.assign(new Error(message), { code, ...extra });
}

function normalizeUin(raw: unknown): string {
    const text = String(raw === null || raw === undefined ? '' : raw).trim();
    if (!text) return '';
    const digits = text.replace(/\D/g, '');
    if (!digits) return '';
    return digits.replace(/^0+/, '') || '0';
}

function maskUin(raw: unknown): string {
    const text = normalizeUin(raw) || String(raw || '');
    return text.length <= 4 ? text : `***${text.slice(-4)}`;
}

function sanitizeErrorMessage(error: any): string {
    try {
        const message = sanitizeWxCredentialError(error);
        if (message) return String(message).slice(0, 300);
    } catch {}
    return String(error?.message || error || '未知错误').slice(0, 300);
}

function remainingMsOf(record: any, now: number): number {
    if (!record) return 0;
    const expiresAt = Number(record.expiresAt) || 0;
    if (expiresAt > 0) return expiresAt - now;
    const observedAt = Number(record.observedAt) || 0;
    const expiresIn = Number(record.expiresIn) || 0;
    if (observedAt > 0 && expiresIn > 0) return observedAt + expiresIn * 1000 - now;
    return 0;
}

function pickCheckpoint(checkpoint: any, current: any = null): any {
    if (!checkpoint) return {};
    const patch: any = {
        openid: checkpoint.openid,
        refreshToken: checkpoint.refreshToken,
        accessToken: checkpoint.accessToken,
        loginType: checkpoint.loginType,
        expiresAt: checkpoint.expiresAt,
        expiresIn: checkpoint.expiresIn,
        observedAt: checkpoint.observedAt,
    };
    if (checkpoint.provider) patch.provider = checkpoint.provider;
    if (checkpoint.hostAppId) patch.hostAppId = checkpoint.hostAppId;
    if (checkpoint.providerData && typeof checkpoint.providerData === 'object') patch.providerData = checkpoint.providerData;
    if (checkpoint.loginBuffer && (!current || checkpoint.loginBuffer !== current.loginBuffer)) {
        patch.loginBuffer = checkpoint.loginBuffer;
    }
    return patch;
}

function createKeeperService(options: any = {}) {
    const dataStore = options.dataStore;
    if (!dataStore) throw new Error('createKeeperService 需要 dataStore');
    const wxStore = options.wxStore || null;
    const wxLogin = options.wxLogin || new WxLoginService();
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const post = typeof options.post === 'function'
        ? options.post
        : (url: string, body: any, config: any) => axios.post(url, body, config);
    const get = typeof options.get === 'function'
        ? options.get
        : (url: string, config?: any) => axios.get(url, config);
    const log = typeof options.log === 'function' ? options.log : () => {};

    const accountLocks = new Map<string, Promise<any>>();
    const refreshRetry = new Map<string, { failures: number, retryAt: number }>();

    function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = accountLocks.get(key) || Promise.resolve();
        const next = previous.catch(() => {}).then(task);
        const tail = next.catch(() => {}).finally(() => {
            if (accountLocks.get(key) === tail) accountLocks.delete(key);
        });
        accountLocks.set(key, tail);
        return next;
    }

    function resolveAccount(ref: any = {}): any | null {
        const accounts = dataStore.list();
        const id = String(ref?.accountId ?? ref?.id ?? '').trim();
        if (id) {
            const exact = accounts.find((item: any) => item.id === id);
            if (exact) return exact;
        }
        const platform = String(ref?.platform || '').trim();
        const rawUin = String(ref?.uin ?? ref?.qq ?? '').trim();
        const uin = normalizeUin(rawUin);
        const name = String(ref?.name || '').trim();
        // 显式传了 accountId 却没命中时，只有同时带 name 或 uin 才允许按身份回退匹配，
        // 避免开发环境账号 id 变化时仅凭 platform 误取到同平台其它账号。
        if (id && !name && !rawUin) return null;
        if (!id && !platform && !name && !rawUin) return null;
        let candidates = accounts;
        if (platform) candidates = candidates.filter((item: any) => item.platform === normalizeKeeperPlatform(platform));
        if (rawUin) candidates = candidates.filter((item: any) => !!uin && normalizeUin(item.uin || item.qq) === uin);
        if (name) candidates = candidates.filter((item: any) => item.name === name);
        if (candidates.length === 1) return candidates[0];
        if (candidates.length === 0) return null;
        throw keeperError(
            'AMBIGUOUS_ACCOUNT',
            `匹配到多个账号（${candidates.map((item: any) => item.id).join('、')}），请用 accountId 指定`,
        );
    }

    function publicAccountStatus(account: any, at = now()): any {
        const base: any = {
            id: account.id,
            name: account.name,
            platform: account.platform,
            ready: false,
            lastCodeAt: Number(account.lastCodeAt) || 0,
            lastCodeError: String(account.lastCodeError || ''),
            lastRefreshAt: Number(account.lastRefreshAt) || 0,
            lastRefreshError: String(account.lastRefreshError || ''),
        };
        if (account.platform === 'wx') {
            const record = wxStore ? wxStore.get(account.id) : null;
            const blocked = !!(record && wxStore.isBlocked(account.id));
            const remainingMs = record ? Math.max(0, remainingMsOf(record, at)) : 0;
            base.provider = record?.provider || '';
            base.openid = record?.openid ? `${record.openid.slice(0, 6)}***` : '';
            base.bound = !!(record && record.loginBuffer && record.refreshToken);
            base.blocked = blocked;
            base.expiresAt = Number(record?.expiresAt) || 0;
            base.remainingMs = remainingMs;
            base.lastSuccessAt = Number(record?.lastSuccessAt) || 0;
            base.needsRefresh = !!record && !blocked && remainingMs <= RENEW_AHEAD_MS;
            base.ready = !!record && !!record.loginBuffer && !blocked;
        } else {
            const cfg = account.qq || {};
            base.uin = account.uin ? maskUin(account.uin) : '';
            base.qqConfigured = !!cfg.endpoint;
            base.qqPath = cfg.path || '/miniapp';
            base.ready = !!cfg.endpoint && !!normalizeUin(account.uin);
        }
        return base;
    }

    function listStatus(): any {
        return {
            service: 'code-keeper',
            generatedAt: now(),
            accounts: dataStore.list().map((account: any) => publicAccountStatus(account)),
        };
    }

    async function refreshWxAccount(account: any, current: any, reason: string): Promise<any> {
        if (!wxStore) throw keeperError('WX_STORE_MISSING', 'code-keeper 未初始化微信凭据存储');
        const id = account.id;
        let lastFingerprint = String(current.fingerprint || '');
        const persistCheckpoint = (checkpoint: any): any => {
            if (!checkpoint) return null;
            const latest = wxStore.get(id);
            if (!latest || String(latest.fingerprint || '') !== lastFingerprint) {
                throw new Error('微信续期凭据在刷新期间已变化，已放弃写入');
            }
            const updated = wxStore.update(id, pickCheckpoint(checkpoint, latest));
            if (!updated) throw new Error('微信续期凭据保存失败');
            lastFingerprint = String(updated.fingerprint || '');
            return updated;
        };
        let refreshed: any;
        try {
            if (String(current.provider || 'appstore') === 'appstore2') {
                if (typeof wxLogin.refreshOAuthToken !== 'function') {
                    throw new Error('当前渠道缺少只滚动令牌能力');
                }
                refreshed = await wxLogin.refreshOAuthToken(current, {
                    now,
                    onCredentialsRefreshed: (checkpoint: any) => persistCheckpoint(checkpoint),
                });
            } else {
                refreshed = await wxLogin.refreshLoginBuffer(current, {
                    now,
                    onCredentialsRefreshed: (checkpoint: any) => persistCheckpoint(checkpoint),
                });
            }
        } catch (error: any) {
            if (error?.rotatedCredential) {
                try { persistCheckpoint(error.rotatedCredential); } catch {}
            }
            const message = sanitizeErrorMessage(error);
            const code = Number(error?.wxCode);
            const definitive = code === 40030 || code === 42007 || isDefinitiveWxCredentialError(error)
                || /授权已失效|需要重新扫码/.test(message);
            if (definitive) wxStore.markBlocked(id);
            dataStore.update(id, { lastRefreshAt: now(), lastRefreshError: message });
            log('code-keeper', `账号 ${account.name}（${id}）微信凭据续期失败（${reason}）：${message}`);
            throw keeperError('WX_REFRESH_FAILED', `微信凭据续期失败：${message}`, { definitive });
        }
        const saved = persistCheckpoint(refreshed) || wxStore.get(id);
        if (!saved) throw keeperError('WX_REFRESH_FAILED', '微信续期凭据保存失败');
        const updated = wxStore.update(id, { lastSuccessAt: now(), blocked: false });
        dataStore.update(id, { lastRefreshAt: now(), lastRefreshError: '' });
        return updated || saved;
    }

    async function issueWx(account: any): Promise<any> {
        if (!wxStore) throw keeperError('WX_STORE_MISSING', 'code-keeper 未初始化微信凭据存储');
        let record = wxStore.get(account.id);
        if (!record || !record.loginBuffer) {
            throw keeperError('WX_NOT_BOUND', `账号 ${account.name} 尚未绑定微信长凭据，请先运行 bind-wx 或 import-wx`);
        }
        if (wxStore.isBlocked(account.id)) {
            throw keeperError('NEEDS_RESCAN', `账号 ${account.name} 的微信授权已失效，需要重新扫码绑定`);
        }
        if (remainingMsOf(record, now()) <= RENEW_AHEAD_MS && record.refreshToken) {
            try {
                record = await refreshWxAccount(account, record, 'code');
            } catch (error: any) {
                // 明确失效（需要重新扫码）或已过期时直接返回失败；
                // 仅续期临时失败且尚未过期时，才沿用现有 loginBuffer 试一次。
                if (error?.definitive || remainingMsOf(record, now()) <= 0) throw error;
                log('code-keeper', `账号 ${account.name} 换码前续期失败，沿用当前 loginBuffer 尝试：${error?.message || error}`);
            }
        }
        let code = '';
        try {
            code = String(await wxLogin.issueCode(record, TARGET_APP_ID) || '').trim();
        } catch (error: any) {
            const codeError = Number(error?.wxCode);
            const shouldRetry = !!record.refreshToken && (
                shouldRefreshForCodeError(error) || isDefinitiveWxCredentialError(error) || codeError === 40030
            );
            if (!shouldRetry) throw keeperError('WX_CODE_FAILED', `微信换 Code 失败：${sanitizeErrorMessage(error)}`);
            record = await refreshWxAccount(account, record, 'code_retry');
            code = String(await wxLogin.issueCode(record, TARGET_APP_ID) || '').trim();
        }
        if (!code) throw keeperError('WX_CODE_EMPTY', '微信换码接口未返回 Code');
        return { code, provider: record.provider || 'appstore' };
    }

    function qqEndpointPath(account: any): { endpoint: string, path: string } {
        const cfg = account.qq || {};
        const endpoint = String(cfg.endpoint || '').trim().replace(/\/+$/, '');
        if (!endpoint) throw keeperError('QQ_NOT_BOUND', `账号 ${account.name} 尚未配置 QQ 授权服务地址，请先运行 bind-qq`);
        const rawPath = String(cfg.path || '/miniapp').trim() || '/miniapp';
        return { endpoint, path: rawPath.startsWith('/') ? rawPath : `/${rawPath}` };
    }

    function qqHeaders(account: any): Record<string, string> {
        const cfg = account.qq || {};
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
        if (cfg.signature) headers['X-API-Signature'] = cfg.signature;
        return headers;
    }

    async function checkQqStatus(account: any): Promise<any> {
        const { endpoint, path } = qqEndpointPath(account);
        const base = path.replace(/\/miniapp\/?$/, '');
        const url = `${endpoint}${base || ''}/status`;
        let response: any;
        try {
            response = await get(url, {
                timeout: QQ_TIMEOUT_MS,
                validateStatus: () => true,
                headers: qqHeaders(account),
            });
        } catch (error: any) {
            throw keeperError('QQ_REQUEST_FAILED', `无法连接 QQ 授权服务：${String(error?.message || error).slice(0, 200)}`);
        }
        const data = response?.data;
        if (!data || typeof data !== 'object' || data.ok !== true) {
            throw keeperError('QQ_STATUS_FAILED', `无法确认 QQ 授权服务状态：${data?.error || data?.code || `HTTP ${response?.status || '?'}`}`);
        }
        const current = normalizeUin(data.uin ?? data.data?.uin);
        const expected = normalizeUin(account.uin || account.qq);
        if (expected && current && current !== expected) {
            throw keeperError('QQ_UIN_MISMATCH', `NapCat 当前登录的是 ${maskUin(current)}，与绑定账号 ${maskUin(expected)} 不一致`);
        }
        if (data.ready === false) {
            throw keeperError('QQ_NOT_READY', 'NapCat 已连接但小程序授权上下文尚未就绪（ready=false）');
        }
        return { endpoint, ready: data.ready !== false, uin: current || expected };
    }

    async function issueQq(account: any): Promise<any> {
        const { endpoint, path } = qqEndpointPath(account);
        const expected = normalizeUin(account.uin || account.qq);
        if (!expected) throw keeperError('QQ_UIN_MISSING', `账号 ${account.name} 缺少 QQ 号，无法校验 Code 归属`);
        let response: any;
        try {
            response = await post(`${endpoint}${path}`, {
                appId: QQ_MINIAPP_APP_ID,
                taskId: '',
                uin: String(account.uin || ''),
            }, {
                timeout: QQ_TIMEOUT_MS,
                validateStatus: () => true,
                headers: qqHeaders(account),
            });
        } catch (error: any) {
            throw keeperError('QQ_REQUEST_FAILED', `无法连接 QQ 授权服务：${String(error?.message || error).slice(0, 200)}`);
        }
        const data = response?.data;
        if (!data || typeof data !== 'object' || data.ok !== true) {
            const reason = String(data?.error || data?.code || `HTTP ${response?.status || '?'}`).slice(0, 200);
            throw keeperError('QQ_CODE_FAILED', `QQ 取码失败：${reason}`);
        }
        const code = String(data.code || data.data?.code || '').trim();
        if (!code) throw keeperError('QQ_CODE_EMPTY', 'QQ 授权服务未返回 Code');
        const issued = normalizeUin(data.uin ?? data.data?.uin);
        if (issued && issued !== expected) {
            throw keeperError(
                'QQ_UIN_MISMATCH',
                `QQ 授权服务返回的账号（${maskUin(issued)}）与绑定账号（${maskUin(expected)}）不一致，已拒绝返回该 Code`,
            );
        }
        return { code, uin: issued || expected, provider: 'napcat' };
    }

    async function issueCode(ref: any): Promise<any> {
        const account = resolveAccount(ref);
        if (!account) {
            const id = String(ref?.accountId ?? ref?.id ?? ref?.name ?? '').trim();
            throw keeperError('ACCOUNT_NOT_FOUND', `code-keeper 未绑定该账号${id ? `（${id}）` : ''}`);
        }
        return withLock(account.id, async () => {
            try {
                const result = account.platform === 'wx' ? await issueWx(account) : await issueQq(account);
                const issuedAt = now();
                dataStore.update(account.id, { lastCodeAt: issuedAt, lastCodeError: '' });
                return {
                    ...result,
                    code: String(result.code),
                    accountId: account.id,
                    name: account.name,
                    platform: account.platform,
                    issuedAt,
                };
            } catch (error: any) {
                const message = String(error?.message || error || '取 Code 失败').slice(0, 300);
                dataStore.update(account.id, { lastCodeError: message });
                throw error.code ? error : keeperError('CODE_FAILED', message);
            }
        });
    }

    async function tickRefresh(at?: number): Promise<any[]> {
        const currentNow = typeof at === 'number' ? at : now();
        const results: any[] = [];
        for (const account of dataStore.list()) {
            if (account.platform !== 'wx' || !wxStore) continue;
            const record = wxStore.get(account.id);
            if (!record || !record.refreshToken || wxStore.isBlocked(account.id)) continue;
            if (remainingMsOf(record, currentNow) > RENEW_AHEAD_MS) continue;
            const retry = refreshRetry.get(account.id);
            if (retry && currentNow < retry.retryAt) continue;
            try {
                await withLock(account.id, async () => {
                    const latest = wxStore.get(account.id);
                    if (!latest || !latest.refreshToken || wxStore.isBlocked(account.id)) return;
                    if (remainingMsOf(latest, now()) > RENEW_AHEAD_MS) return;
                    await refreshWxAccount(account, latest, 'tick');
                });
                refreshRetry.delete(account.id);
                results.push({ accountId: account.id, ok: true });
            } catch (error: any) {
                const failures = (retry?.failures || 0) + 1;
                const delay = Math.min(MAX_FAILURE_BACKOFF_MS, MIN_FAILURE_BACKOFF_MS * 2 ** Math.min(5, failures - 1));
                refreshRetry.set(account.id, { failures, retryAt: now() + delay });
                results.push({ accountId: account.id, ok: false, error: String(error?.message || error) });
            }
        }
        return results;
    }

    function startBackgroundRefresh(intervalMs = DEFAULT_TICK_MS): { stop: () => void } {
        let running = false;
        const run = async (): Promise<void> => {
            if (running) return;
            running = true;
            try {
                await tickRefresh();
            } catch (error: any) {
                log('code-keeper', `后台续期巡检失败：${String(error?.message || error)}`);
            } finally {
                running = false;
            }
        };
        const timer = setInterval(run, Math.max(1000, Number(intervalMs) || DEFAULT_TICK_MS));
        if (typeof timer.unref === 'function') timer.unref();
        run().catch(() => {});
        return { stop: () => clearInterval(timer) };
    }

    return {
        resolveAccount,
        listStatus,
        publicAccountStatus,
        issueCode,
        tickRefresh,
        refreshAccount(ref: any) {
            const account = resolveAccount(ref);
            if (!account) throw keeperError('ACCOUNT_NOT_FOUND', 'code-keeper 未绑定该账号');
            if (account.platform !== 'wx' || !wxStore) throw keeperError('UNSUPPORTED_PLATFORM', '仅微信账号支持强制续期');
            return withLock(account.id, async () => {
                const record = wxStore.get(account.id);
                if (!record) throw keeperError('WX_NOT_BOUND', '该账号尚未绑定微信长凭据');
                return refreshWxAccount(account, record, 'manual');
            });
        },
        checkQqStatus,
        startBackgroundRefresh,
    };
}

module.exports = {
    QQ_MINIAPP_APP_ID,
    RENEW_AHEAD_MS,
    createKeeperService,
    normalizeUin,
    maskUin,
    remainingMsOf,
};
