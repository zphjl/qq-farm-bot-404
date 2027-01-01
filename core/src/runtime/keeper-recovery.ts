export {};

/**
 * code-keeper 自动重新登录：
 * 配置 FARM_CODE_KEEPER_URL 后，core 不再本地滚动微信 refresh token，也不再走本地自动连回；
 * 但账号因 Code 失效、被踢、登录态被拒或心跳超时断线时，仍需要立即向 keeper 取新 Code 重连。
 * 本模块负责这条恢复链路：QQ / 微信共用，一条 Code 只启动一次 Worker，失败按退避重试，
 * 明确需要重新扫码/未绑定/账号不一致等终止错误直接停止并给出可操作日志。
 */

const { createScheduler } = require('../services/scheduler');
const { fetchCodeFromKeeper } = require('../services/code-keeper-client');

const DEFAULT_INITIAL_DELAY_MS = 1200;
const RUNNING_WAIT_MS = 500;
const MAX_RUNNING_WAIT = 12;
const DEFAULT_RETRY_BASE_MS = 3000;
const DEFAULT_RETRY_MAX_MS = 60000;
const DEFAULT_MAX_FAILURES = 8;

const TERMINAL_KINDS = new Set(['login_rejected', 'ws_400', 'kickout']);
const DEFINITIVE_ERROR_CODES = new Set([
    'ACCOUNT_NOT_FOUND',
    'AMBIGUOUS_ACCOUNT',
    'NEEDS_RESCAN',
    'WX_NOT_BOUND',
    'QQ_NOT_BOUND',
    'QQ_UIN_MISMATCH',
    'QQ_UIN_MISSING',
    'UNSUPPORTED_PLATFORM',
]);

function isKeeperConfigured(): boolean {
    return !!String(process.env.FARM_CODE_KEEPER_URL || '').trim();
}

function reasonLabel(kind: string): string {
    switch (kind) {
        case 'login_rejected': return '登录 Code 被拒绝';
        case 'ws_400': return '登录态被拒绝';
        case 'kickout': return '被踢下线';
        case 'heartbeat_timeout': return '心跳超时断线';
        default: return '连接失效';
    }
}

function isDefinitiveKeeperError(result: any): boolean {
    if (!result) return true;
    if (result.skipped === true) return true;
    const code = String(result.errorCode || '').trim();
    if (code && DEFINITIVE_ERROR_CODES.has(code)) return true;
    const message = String(result.error || '');
    return /尚未绑定|未绑定|重新扫码|账号不一致|与绑定账号|不匹配/.test(message);
}

function createKeeperRecoveryService(deps: any = {}) {
    const { store, startWorker } = deps;
    if (!store) throw new Error('createKeeperRecoveryService 需要 store');
    if (typeof startWorker !== 'function') throw new Error('createKeeperRecoveryService 需要 startWorker');
    const fetchKeeperCode = typeof deps.fetchKeeperCode === 'function' ? deps.fetchKeeperCode : fetchCodeFromKeeper;
    const isAccountRunning = typeof deps.isAccountRunning === 'function' ? deps.isAccountRunning : () => false;
    const scheduler = deps.scheduler || createScheduler('keeper_recovery');
    const log = typeof deps.log === 'function' ? deps.log : () => {};
    const addAccountLog = typeof deps.addAccountLog === 'function' ? deps.addAccountLog : () => {};
    const initialDelayMs = Math.max(0, exactNumber(deps.initialDelayMs, parseEnvMs('FARM_KEEPER_RELOGIN_DELAY_MS', DEFAULT_INITIAL_DELAY_MS)));
    const retryBaseMs = Math.max(100, exactNumber(deps.retryBaseMs, parseEnvMs('FARM_KEEPER_RELOGIN_RETRY_MS', DEFAULT_RETRY_BASE_MS)));
    const retryMaxMs = Math.max(retryBaseMs, exactNumber(deps.retryMaxMs, DEFAULT_RETRY_MAX_MS));
    const maxFailures = Math.max(1, Math.floor(exactNumber(deps.maxFailures, DEFAULT_MAX_FAILURES)));

    const states = new Map<string, { failures: number; reason: string; runningWait: number }>();
    const generations = new Map<string, number>();
    const inFlight = new Set<string>();
    let shutdownRequested = false;

    function exactNumber(value: unknown, fallback: number): number {
        if (value === undefined || value === null || value === '') return fallback;
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    }

    function parseEnvMs(name: string, fallback: number): number {
        const raw = process.env[name];
        if (raw === undefined || raw === '') return fallback;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return fallback;
        return n;
    }

    function keyOf(accountId: unknown): string {
        return String(accountId || '').trim();
    }

    function generationOrZero(accountId: string): number {
        return generations.get(keyOf(accountId)) || 0;
    }

    function bumpGeneration(accountId: string): number {
        const key = keyOf(accountId);
        const next = generationOrZero(key) + 1;
        generations.set(key, next);
        return next;
    }

    function taskName(accountId: string): string {
        return `keeper_relogin_${accountId}`;
    }

    function findAccount(accountId: string): any {
        try {
            const data = store.getAccounts();
            const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
            return accounts.find((item: any) => String(item?.id || '') === accountId) || null;
        } catch {
            return null;
        }
    }

    function safeLog(tag: string, message: string, extra: any = {}): void {
        try { log(tag, message, extra); } catch {}
    }

    function safeAccountLog(action: string, message: string, accountId: string, accountName: string, extra: any = {}): void {
        try { addAccountLog(action, message, accountId, accountName, extra); } catch {}
    }

    function clearAccount(accountId: string, bump = true): void {
        const key = keyOf(accountId);
        scheduler.clear(taskName(key));
        states.delete(key);
        inFlight.delete(key);
        if (bump) bumpGeneration(key);
    }

    function scheduleAttempt(accountId: string, delayMs: number): void {
        const key = keyOf(accountId);
        const state = states.get(key);
        if (!state || shutdownRequested) return;
        const capturedGeneration = generationOrZero(key);
        scheduler.clear(taskName(key));
        scheduler.setTimeoutTask(taskName(key), Math.max(0, Math.floor(delayMs)), () => {
            void attempt(key, state, capturedGeneration);
        });
    }

    function failAttempt(
        account: any,
        state: { failures: number; reason: string; runningWait: number },
        generation: number,
        reasonText: string,
        definitive: boolean,
        extra: any = {},
    ): void {
        const key = keyOf(account.id);
        if (shutdownRequested || generationOrZero(key) !== generation) return;
        state.failures += 1;
        const name = String(account.name || key);
        const action = definitive || state.failures >= maxFailures ? 'keeper_auto_relogin_blocked' : 'keeper_auto_relogin_failed';
        const message = definitive || state.failures >= maxFailures
            ? `账号 ${name} 自动重新登录已停止：${reasonText}`
            : `账号 ${name} 自动重新登录失败（第 ${state.failures} 次）：${reasonText}`;
        safeAccountLog(action, message, key, name, { reason: state.reason, failures: state.failures, ...extra });
        safeLog(definitive || state.failures >= maxFailures ? '错误' : '警告', message, {
            accountId: key, accountName: name, reason: state.reason, failures: state.failures, ...extra,
        });
        if (definitive || state.failures >= maxFailures) {
            clearAccount(key);
            return;
        }
        const delay = Math.min(retryMaxMs, retryBaseMs * (2 ** Math.min(5, state.failures - 1)));
        scheduleAttempt(key, delay);
    }

    async function attempt(
        accountId: string,
        state: { failures: number; reason: string; runningWait: number },
        capturedGeneration: number,
    ): Promise<void> {
        if (shutdownRequested || generationOrZero(accountId) !== capturedGeneration) return;
        if (inFlight.has(accountId)) return;
        const account = findAccount(accountId);
        if (!account || account.autoStart === false) {
            clearAccount(accountId, false);
            return;
        }
        if (isAccountRunning(accountId)) {
            state.runningWait += 1;
            if (state.runningWait <= MAX_RUNNING_WAIT) {
                scheduleAttempt(accountId, RUNNING_WAIT_MS);
                return;
            }
            failAttempt(account, state, capturedGeneration, '旧 Worker 长时间未退出，无法启动新登录', false);
            return;
        }
        state.runningWait = 0;
        inFlight.add(accountId);
        let result: any;
        try {
            result = await fetchKeeperCode(account);
        } catch (error: any) {
            result = {
                ok: false,
                networkError: true,
                error: String(error?.message || error || '请求失败'),
            };
        } finally {
            inFlight.delete(accountId);
        }
        if (shutdownRequested || generationOrZero(accountId) !== capturedGeneration) return;
        if (!result || result.ok !== true || !String(result.code || '').trim()) {
            const reasonText = String(result?.error || 'code-keeper 未返回有效 Code').slice(0, 300);
            failAttempt(account, state, capturedGeneration, reasonText, isDefinitiveKeeperError(result), {
                errorCode: String(result?.errorCode || ''),
                networkError: !!result?.networkError,
                skipped: !!result?.skipped,
            });
            return;
        }
        const code = String(result.code).trim();
        try {
            if (typeof store.addOrUpdateAccount === 'function') {
                store.addOrUpdateAccount({ id: accountId, code, autoStart: true });
            }
            const persisted = findAccount(accountId);
            if (!persisted || String(persisted.code || '') !== code) {
                throw Object.assign(new Error('账号 Code 保存失败'), { code: 'CODE_SAVE_FAILED' });
            }
            const started = startWorker(persisted);
            if (started === false) {
                throw Object.assign(new Error('账号启动被拒绝（Worker 未退出或创建失败）'), { code: 'START_REJECTED' });
            }
            const name = String(account.name || accountId);
            safeAccountLog('keeper_auto_relogin', `账号 ${name} 已从 code-keeper 取得新 Code 并自动重新登录（${reasonLabel(state.reason)}）`, accountId, name, {
                reason: state.reason, provider: result.provider || '', platform: account.platform || '',
            });
            safeLog('系统', `账号 ${name} 已自动重新登录`, {
                accountId, accountName: name, reason: state.reason, source: 'code-keeper', provider: result.provider || '',
            });
            clearAccount(accountId, false);
        } catch (error: any) {
            failAttempt(account, state, capturedGeneration, String(error?.message || error || '启动失败'), false, {
                errorCode: String(error?.code || ''),
            });
        }
    }

    function isManagedByKeeper(): boolean {
        return isKeeperConfigured();
    }

    function canAutoRelogin(accountId: string): boolean {
        if (!isManagedByKeeper()) return false;
        const account = findAccount(keyOf(accountId));
        return !!account && account.autoStart !== false;
    }

    function onTerminalEvent(accountId: string, kind: string, payload: any = {}): boolean {
        if (!isManagedByKeeper()) return false;
        const key = keyOf(accountId);
        if (!key) return false;
        const kindText = String(kind || '');
        let reason = kindText;
        if (kindText === 'disconnect') {
            if (String(payload?.source || '') !== 'heartbeat_timeout') return false;
            reason = 'heartbeat_timeout';
        } else if (!TERMINAL_KINDS.has(kindText)) {
            return false;
        }
        const account = findAccount(key);
        if (!account || account.autoStart === false) return false;
        if (inFlight.has(key) || states.has(key)) return true;
        const state = { failures: 0, reason, runningWait: 0 };
        states.set(key, state);
        const name = String(account.name || key);
        const label = reasonLabel(reason);
        safeAccountLog('keeper_auto_relogin_scheduled', `账号 ${name} ${label}，将自动从 code-keeper 换新 Code 重新登录`, key, name, {
            reason, source: String(payload?.source || ''), code: Number(payload?.code) || 0,
        });
        safeLog('系统', `账号 ${name} ${label}，准备自动重新登录`, {
            accountId: key, accountName: name, reason, source: 'code-keeper', code: Number(payload?.code) || 0,
        });
        scheduleAttempt(key, initialDelayMs);
        return true;
    }

    function cancel(accountId: string): void {
        const key = keyOf(accountId);
        if (!key) return;
        scheduler.clear(taskName(key));
        states.delete(key);
        inFlight.delete(key);
        bumpGeneration(key);
    }

    function shutdown(): void {
        shutdownRequested = true;
        for (const accountId of Array.from(states.keys())) {
            scheduler.clear(taskName(accountId));
            bumpGeneration(accountId);
        }
        states.clear();
        inFlight.clear();
    }

    function getStatus(accountId: string): any {
        const key = keyOf(accountId);
        const state = states.get(key);
        return {
            managed: isManagedByKeeper(),
            pending: !!state,
            inFlight: inFlight.has(key),
            attempts: state?.failures || 0,
            reason: state?.reason || '',
        };
    }

    return {
        isManagedByKeeper,
        canAutoRelogin,
        onTerminalEvent,
        cancel,
        shutdown,
        getStatus,
    };
}

module.exports = { createKeeperRecoveryService, isKeeperConfigured, isDefinitiveKeeperError };
