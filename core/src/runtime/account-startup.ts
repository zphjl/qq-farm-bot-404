export {};

const { isWxPlatform } = require('../services/wx-login/constants');
const { fetchCodeFromKeeper } = require('../services/code-keeper-client');
const { isSessionActiveOnHost } = require('../services/session-host-client');

interface AccountStartupDeps {
    store: any;
    credentialStore: any;
    refreshCodeForStartup: (accountId: string) => Promise<any | null>;
    startWorker: (account: any) => boolean;
    log?: (tag: string, msg: string, extra?: any) => void;
    addAccountLog?: (action: string, msg: string, accountId?: string, accountName?: string, extra?: any) => void;
    /** 可选：测试注入；默认读取 FARM_CODE_KEEPER_URL 请求独立 code-keeper 取新 Code。 */
    fetchKeeperCode?: (account: any) => Promise<any>;
    /** 可选：测试注入；默认检查 FARM_SESSION_HOST_URL 上是否已有该账号的在线 worker。 */
    isHostSessionActive?: (account: any) => Promise<boolean>;
    /** 启动恢复的并发数；默认 2，避免串行等待多个微信换码。 */
    concurrency?: number;
}

interface PrepareOptions {
    /** 账号刚通过扫码/手工输入获得全新 Code，无需再换一次。 */
    freshCode?: boolean;
    /** 显式重启（如手动点重启）需要重新取 Code 并重启 worker，不复用宿主会话。 */
    forceReconnect?: boolean;
}

function createAccountStartupService(deps: AccountStartupDeps) {
    const { store, credentialStore, refreshCodeForStartup, startWorker } = deps;
    const log = typeof deps.log === 'function' ? deps.log : () => {};
    const addAccountLog = typeof deps.addAccountLog === 'function' ? deps.addAccountLog : () => {};
    const fetchKeeperCode = typeof deps.fetchKeeperCode === 'function' ? deps.fetchKeeperCode : fetchCodeFromKeeper;
    const isHostSessionActive = typeof deps.isHostSessionActive === 'function' ? deps.isHostSessionActive : isSessionActiveOnHost;
    const concurrency = Math.max(1, Math.min(4, Math.floor(Number(deps.concurrency) || 2)));

    function safeLog(tag: string, msg: string, extra: any = {}): void {
        try { log(tag, msg, extra); } catch {}
    }

    function safeAccountLog(action: string, msg: string, accountId: string, accountName: string): void {
        try { addAccountLog(action, msg, accountId, accountName); } catch {}
    }

    function findAccount(accountId: unknown): any {
        const id = String(accountId || '').trim();
        try {
            const data = store.getAccounts();
            const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
            return accounts.find((item: any) => String(item?.id || '') === id) || null;
        } catch {
            return null;
        }
    }

    /**
     * 启动前准备账号：优先从独立 code-keeper 取新 Code（QQ / 微信均可）；
     * 未配置或未绑定时回退原有逻辑：微信账号用持久化的长凭据换全新 Code，
     * 非微信账号沿用现有 Code。未绑定长凭据的微信账号回退为沿用现有 Code，
     * 避免升级后旧账号或手工输入 Code 的账号既无法自动恢复、也无法手动启动。
     * 不受被踢自动连回开关或每日预算影响，也不自己启动 Worker。
     */
    async function prepareAccountForStart(accountId: unknown, options: PrepareOptions = {}): Promise<any | null> {
        const id = String(accountId || '').trim();
        const account = findAccount(id);
        if (!account) return null;

        // 主进程重启或重复启动时，若 session-host 已持有该账号的在线 worker，
        // 直接复用原会话，不再取新 Code（新 Code 会让宿主里的原连接失去意义）。
        if (options.freshCode !== true && options.forceReconnect !== true) {
            let hostActive = false;
            try { hostActive = !!(await isHostSessionActive(account)); } catch { hostActive = false; }
            if (hostActive) {
                const message = `账号 ${account.name || id} 已在 session-host 运行，直接复用现有会话`;
                safeLog('系统', message, { accountId: id, accountName: account.name || '', source: 'session-host' });
                safeAccountLog('session_host_attach', message, id, account.name || '');
                return { ...account };
            }
        }

        if (options.freshCode !== true) {
            let kept: any = null;
            try {
                kept = await fetchKeeperCode(account);
            } catch (error: any) {
                kept = { ok: false, error: String(error?.message || error || '请求失败') };
            }
            if (kept?.ok && kept.code) {
                const code = String(kept.code).trim();
                if (code) {
                    const message = `账号 ${account.name || id} 已从 code-keeper 获取新 Code`;
                    safeLog('系统', message, { accountId: id, accountName: account.name || '', source: 'code-keeper' });
                    safeAccountLog('keeper_code_fetch', message, id, account.name || '');
                    return { ...account, code };
                }
            } else if (kept && !kept.skipped && !kept.networkError) {
                const reason = String(kept.error || '未知错误');
                safeAccountLog(
                    'keeper_code_fetch_failed',
                    `账号 ${account.name || id} 从 code-keeper 取 Code 失败：${reason}`,
                    id,
                    account.name || '',
                );
                throw new Error(`从 code-keeper 获取 Code 失败：${reason}`);
            } else if (kept?.networkError) {
                // keeper 只是没启动/临时不可达：回退本地旧逻辑（微信本地凭据 / QQ 已保存 Code），
                // 不因为可选服务离线阻断登录。
                const reason = String(kept.error || '无法连接 code-keeper');
                safeAccountLog(
                    'keeper_code_fetch_unavailable',
                    `账号 ${account.name || id} 无法使用 code-keeper，已回退本地启动逻辑：${reason}`,
                    id,
                    account.name || '',
                );
                safeLog('警告', `账号 ${account.name || id} 无法连接 code-keeper，已回退本地启动逻辑`, {
                    accountId: id,
                    accountName: account.name || '',
                });
            }
        }

        if (options.freshCode === true || !isWxPlatform(account?.platform)) return account;

        let status: any;
        try {
            status = credentialStore.describe(id);
        } catch {
            status = null;
        }
        // 「没有长凭据」只代表自动连回不可用，不代表账号不能启动。
        if (!status?.bound || status.blocked || !status.credentialReady) {
            safeAccountLog(
                'startup_code_refresh_unavailable',
                '微信账号暂无可复用凭据，已沿用现有 Code 启动；自动连回需重新扫码一次',
                id,
                account.name || '',
            );
            safeLog('警告', `账号 ${account.name || id} 未绑定可复用微信凭据，已沿用现有 Code 启动，自动连回暂不可用`, {
                accountId: id,
                accountName: account.name || '',
            });
            return account;
        }

        const prepared = await refreshCodeForStartup(id);
        if (!prepared) {
            safeLog('警告', `账号 ${account.name || id} 启动前未能换取新 Code，已跳过本次启动，请检查网络或重新扫码`, {
                accountId: id,
                accountName: account.name || '',
            });
        }
        return prepared;
    }

    /** 进程重启后只恢复持久化标记为 autoStart 的账号。 */
    async function startPersistedAccounts(): Promise<number> {
        let accounts: any[] = [];
        try {
            const data = store.getAccounts();
            accounts = Array.isArray(data?.accounts) ? data.accounts : [];
        } catch {
            return 0;
        }
        const targets = accounts.filter(account => account?.autoStart === true);
        if (targets.length === 0) {
            safeLog('系统', '未发现需要自动恢复的账号');
            return 0;
        }
        safeLog('系统', `发现 ${targets.length} 个需自动恢复的账号，正在启动...`);

        let started = 0;
        let cursor = 0;

        async function startOne(account: any): Promise<void> {
            const id = String(account?.id || '').trim();
            if (!id) return;
            try {
                const prepared = await prepareAccountForStart(id);
                if (!prepared) return;
                const ok = startWorker(prepared);
                if (!ok) return;
                started += 1;
                if (typeof store.addOrUpdateAccount === 'function') {
                    store.addOrUpdateAccount({ id, autoStart: true });
                }
            } catch (error: any) {
                safeLog('错误', `账号 ${account.name || id} 自动恢复失败: ${error?.message || error}`, {
                    accountId: id,
                    accountName: account.name || '',
                });
            }
        }

        async function worker(): Promise<void> {
            for (;;) {
                const index = cursor++;
                if (index >= targets.length) return;
                await startOne(targets[index]);
            }
        }

        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
        return started;
    }

    return {
        prepareAccountForStart,
        startPersistedAccounts,
    };
}

module.exports = { createAccountStartupService };
