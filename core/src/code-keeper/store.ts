export {};

/**
 * code-keeper 本地存储：
 * - accounts.json：账号索引与平台配置（微信不存明文凭据，只存元数据；QQ 存 NapCat 地址与鉴权）。
 * - wx-credentials.json：复用 core 的微信长凭据存储格式，由 keeper 单独持有，避免与 core 双写。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function normalizeKeeperPlatform(value: unknown): 'wx' | 'qq' {
    const text = String(value || '').trim().toLowerCase();
    if (text === 'wx' || text === 'wechat') return 'wx';
    return 'qq';
}

function asString(value: unknown, max = 4096): string {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanQqConfig(raw: any): any {
    if (!raw || typeof raw !== 'object') return undefined;
    const endpoint = asString(raw.endpoint, 2048).replace(/\/+$/, '');
    if (!endpoint) return undefined;
    const token = asString(raw.token, 2048);
    const signature = asString(raw.signature, 2048);
    const qqPath = asString(raw.path, 512) || '/miniapp';
    return {
        endpoint,
        ...(token ? { token } : {}),
        ...(signature ? { signature } : {}),
        path: qqPath.startsWith('/') ? qqPath : `/${qqPath}`,
    };
}

function cleanAccount(raw: any, previous: any = null): any {
    const merged = { ...(previous || {}), ...(raw || {}) };
    const id = asString(merged.id, 256);
    if (!id) throw new Error('账号 id 不能为空');
    const platform = normalizeKeeperPlatform(merged.platform || previous?.platform);
    const now = Date.now();
    const account: any = {
        id,
        name: asString(merged.name, 256) || id,
        platform,
        uin: asString(merged.uin ?? merged.qq, 64) || '',
        createdAt: Number(previous?.createdAt) || Number(merged.createdAt) || now,
        updatedAt: now,
        lastCodeAt: Number(merged.lastCodeAt) || 0,
        lastCodeError: asString(merged.lastCodeError, 512),
        lastRefreshAt: Number(merged.lastRefreshAt) || 0,
        lastRefreshError: asString(merged.lastRefreshError, 512),
    };
    if (platform === 'qq') {
        const qq = cleanQqConfig(merged.qq);
        if (qq) account.qq = qq;
    }
    return account;
}

function createKeeperDataStore(dataDir: string) {
    const dir = path.resolve(String(dataDir || ''));
    const filePath = path.join(dir, 'accounts.json');
    let loaded = false;
    let state: any = { version: 1, accounts: [] };

    function ensureDir(): void {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    function load(): any {
        if (loaded) return state;
        loaded = true;
        if (!fs.existsSync(filePath)) return state;
        let parsed: any;
        try {
            parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch (error: any) {
            throw new Error(`读取 code-keeper 账号文件失败（${filePath}）：${error?.message || error}`);
        }
        const rows = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
        const accounts: any[] = [];
        const seen = new Set<string>();
        for (const row of rows) {
            try {
                const account = cleanAccount(row);
                if (seen.has(account.id)) continue;
                seen.add(account.id);
                accounts.push(account);
            } catch {
                // 忽略损坏条目，保留其它账号可用。
            }
        }
        state = { version: 1, accounts };
        return state;
    }

    function persist(): void {
        ensureDir();
        const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmpPath, filePath);
            try { fs.chmodSync(filePath, 0o600); } catch {}
        } finally {
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
        }
    }

    function list(): any[] {
        return load().accounts.map((account: any) => structuredClone(account));
    }

    function get(id: unknown): any | null {
        const key = asString(id, 256);
        if (!key) return null;
        const account = load().accounts.find((item: any) => item.id === key);
        return account ? structuredClone(account) : null;
    }

    function upsert(raw: any): any {
        const data = load();
        const id = asString(raw?.id, 256);
        if (!id) throw new Error('账号 id 不能为空');
        const index = data.accounts.findIndex((item: any) => item.id === id);
        const previous = index >= 0 ? data.accounts[index] : null;
        const account = cleanAccount(raw, previous);
        if (index >= 0) data.accounts[index] = account;
        else data.accounts.push(account);
        persist();
        return structuredClone(account);
    }

    function update(id: unknown, patch: any): any | null {
        const data = load();
        const key = asString(id, 256);
        const index = data.accounts.findIndex((item: any) => item.id === key);
        if (index < 0) return null;
        const account = cleanAccount({ ...data.accounts[index], ...(patch || {}), id: key }, data.accounts[index]);
        data.accounts[index] = account;
        persist();
        return structuredClone(account);
    }

    function remove(id: unknown): boolean {
        const data = load();
        const key = asString(id, 256);
        const next = data.accounts.filter((item: any) => item.id !== key);
        if (next.length === data.accounts.length) return false;
        data.accounts = next;
        persist();
        return true;
    }

    return { dir, filePath, list, get, upsert, update, remove };
}

function createKeeperWxStore(dataDir: string) {
    const { createWxCredentialStore } = require('../services/wx-login/credential-store');
    return createWxCredentialStore({ filePath: path.join(path.resolve(String(dataDir || '')), 'wx-credentials.json') });
}

/** 读取 core 已有凭据/账号数据，给 import-wx 使用；只读不改 core 数据。 */
function readCoreWxCredential(coreDataDir: string, accountId: string): { credential: any, account: any | null } {
    const dir = path.resolve(String(coreDataDir || ''));
    const credFile = path.join(dir, 'wx-credentials.json');
    if (!fs.existsSync(credFile)) throw new Error(`未找到 core 微信凭据文件：${credFile}`);
    let parsed: any;
    try {
        parsed = JSON.parse(fs.readFileSync(credFile, 'utf8'));
    } catch (error: any) {
        throw new Error(`读取 core 微信凭据文件失败：${error?.message || error}`);
    }
    const credential = parsed?.accounts?.[accountId];
    if (!credential || typeof credential !== 'object') throw new Error(`core 数据里没有账号 ${accountId} 的微信凭据`);
    let account: any = null;
    try {
        const accountsFile = path.join(dir, 'accounts.json');
        if (fs.existsSync(accountsFile)) {
            const data = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
            account = (Array.isArray(data?.accounts) ? data.accounts : []).find((item: any) => String(item?.id) === String(accountId)) || null;
        }
    } catch {}
    return { credential: structuredClone(credential), account };
}

module.exports = {
    normalizeKeeperPlatform,
    createKeeperDataStore,
    createKeeperWxStore,
    readCoreWxCredential,
};
