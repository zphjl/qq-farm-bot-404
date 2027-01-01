export {};

/**
 * core 侧的 code-keeper 客户端。
 * 仅当设置 FARM_CODE_KEEPER_URL 时启用；可选 FARM_CODE_KEEPER_TOKEN 与 keeper 的令牌一致。
 * 每次取到的都是一次性新 Code，不把 keeper 的长期凭据带到 core。
 */

const axios = require('axios').default;

const REQUEST_TIMEOUT_MS = 60_000;

function getCodeKeeperBaseUrl(): string {
    return String(process.env.FARM_CODE_KEEPER_URL || '').trim().replace(/\/+$/, '');
}

function isCodeKeeperConfigured(): boolean {
    return !!getCodeKeeperBaseUrl();
}

function normalizePlatformForKeeper(value: unknown): string {
    const text = String(value || '').trim().toLowerCase();
    if (text === 'wx' || text === 'wechat') return 'wx';
    if (text === 'qq') return 'qq';
    return text;
}

async function fetchCodeFromKeeper(account: any): Promise<any> {
    const base = getCodeKeeperBaseUrl();
    if (!base) return { ok: false, skipped: true, error: '未配置 FARM_CODE_KEEPER_URL' };
    const token = String(process.env.FARM_CODE_KEEPER_TOKEN || '').trim();
    const body: any = {
        accountId: String(account?.id || '').trim(),
        name: String(account?.name || '').trim(),
        platform: normalizePlatformForKeeper(account?.platform),
        uin: String(account?.uin || account?.qq || '').trim(),
    };
    let response: any;
    try {
        response = await axios.post(`${base}/code`, body, {
            timeout: REQUEST_TIMEOUT_MS,
            validateStatus: () => true,
            headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
    } catch (error: any) {
        const reason = String(error?.message || error || '网络错误').slice(0, 200);
        // keeper 未启动/网络错误属于基础设施不可用：调用方应降级到本地逻辑
        // （例如 QQ 手动填写的 Code），不要让它阻断账号登录。
        return { ok: false, networkError: true, error: `无法连接 code-keeper（${base}）：${reason}` };
    }
    const payload = response?.data || {};
    const data = payload?.data;
    if (response.status === 200 && payload.ok === true && data && typeof data.code === 'string' && data.code.trim()) {
        return {
            ok: true,
            code: data.code.trim(),
            platform: String(data.platform || body.platform || ''),
            provider: String(data.provider || ''),
            issuedAt: Number(data.issuedAt) || Date.now(),
        };
    }
    if (response.status === 404 || payload.code === 'ACCOUNT_NOT_FOUND') {
        return {
            ok: false,
            skipped: true,
            errorCode: 'ACCOUNT_NOT_FOUND',
            error: String(payload.error || 'code-keeper 未绑定该账号'),
        };
    }
    return {
        ok: false,
        errorCode: String(payload.code || '').slice(0, 100),
        error: String(payload.error || `code-keeper 返回 HTTP ${response.status}`).slice(0, 300),
    };
}

module.exports = {
    getCodeKeeperBaseUrl,
    isCodeKeeperConfigured,
    fetchCodeFromKeeper,
};
