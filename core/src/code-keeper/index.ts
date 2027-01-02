export {};

/**
 * code-keeper 独立进程入口。
 *
 * 命令：
 *   serve（默认）                  启动本地 HTTP 取码/续期服务
 *   bind-wx --id <账号id> [...]    微信扫码绑定一次，保存长凭据
 *   import-wx --id <账号id> [...]  从 core 已有 wx-credentials.json 导入凭据（不重新扫码）
 *   bind-qq --id <账号id> ...      绑定 QQ 账号与 NapCat 小程序授权地址
 *   list                           查看已绑定账号状态（不含凭据）
 *   remove --id <账号id>           移除绑定
 *
 * 环境变量：CODE_KEEPER_PORT（默认 6001）、CODE_KEEPER_HOST（默认 127.0.0.1）、
 *           CODE_KEEPER_DATA_DIR（默认 core/data/code-keeper）、CODE_KEEPER_TOKEN（可选管理令牌）、
 *           CODE_KEEPER_TICK_MS（微信自动续期巡检周期，默认 60000）
 */

const path = require('node:path');
const fs = require('node:fs');
const {
    createKeeperDataStore,
    createKeeperWxStore,
    readCoreWxCredential,
    normalizeKeeperPlatform,
} = require('./store');
const { createKeeperService, maskUin, QQ_MINIAPP_APP_ID } = require('./service');
const { createKeeperHttpServer } = require('./server');
const { WxLoginService, getWxCredentialSnapshot } = require('../services/wx-login/service');
const { listChannels, isChannelAvailable } = require('../services/wx-login/channels/registry');

const CORE_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_DATA_DIR = path.join(CORE_ROOT, 'data', 'code-keeper');
const DEFAULT_PORT = 6001;

function log(message: string): void {
    process.stdout.write(`[code-keeper] ${message}\n`);
}

function warn(message: string): void {
    process.stderr.write(`[code-keeper] ${message}\n`);
}

function parseArgs(argv: string[]): { command: string, flags: Record<string, any> } {
    const args = argv.slice();
    let command = 'serve';
    if (args[0] && !args[0].startsWith('-')) command = String(args.shift());
    const flags: Record<string, any> = {};
    for (let i = 0; i < args.length; i++) {
        const token = args[i];
        if (!token.startsWith('--')) throw new Error(`无法识别的参数：${token}`);
        const key = token.slice(2);
        const eq = key.indexOf('=');
        if (eq >= 0) {
            flags[key.slice(0, eq)] = key.slice(eq + 1);
            continue;
        }
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) {
            flags[key] = true;
        } else {
            flags[key] = next;
            i++;
        }
    }
    return { command, flags };
}

function resolveDataDir(flags: Record<string, any>): string {
    return path.resolve(String(flags['data-dir'] || process.env.CODE_KEEPER_DATA_DIR || DEFAULT_DATA_DIR));
}

function createStores(flags: Record<string, any>) {
    const dataDir = resolveDataDir(flags);
    return {
        dataDir,
        dataStore: createKeeperDataStore(dataDir),
        wxStore: createKeeperWxStore(dataDir),
    };
}

function maskOpenid(openid: unknown): string {
    const text = String(openid || '');
    return text.length <= 8 ? text : `${text.slice(0, 4)}***${text.slice(-4)}`;
}

function helpText(): string {
    return [
        'code-keeper：微信 / QQ 游戏登录 Code 独立保活与签发服务（仅运行在本机或可信内网）',
        '',
        '用法：',
        '  node core/dist/code-keeper/index.js [serve] [--port 6001] [--host 127.0.0.1] [--token <令牌>] [--data-dir <目录>]',
        '  node core/dist/code-keeper/index.js bind-wx --id <账号id> [--name <名称>] [--channel appstore2]',
        '  node core/dist/code-keeper/index.js import-wx --id <账号id> [--source-id <core账号id>] [--core-data core/data] [--name <名称>]',
        '  node core/dist/code-keeper/index.js bind-qq --id <账号id> --uin <QQ号> --endpoint <插件地址> [--token <插件令牌>] [--signature <签名>] [--name <名称>] [--skip-check]',
        '  node core/dist/code-keeper/index.js code --id <账号id> [--name <名称>] [--platform qq|wx] [--uin <QQ号>]   打印一个新的一次性登录 Code（供面板手动填码用）',
        '  node core/dist/code-keeper/index.js list [--data-dir <目录>]',
        '  node core/dist/code-keeper/index.js remove --id <账号id>',
        '',
        'HTTP 接口（默认 http://127.0.0.1:6001）：',
        '  GET  /health   存活检查',
        '  GET  /status   已绑定账号与凭据状态（不返回凭据）',
        '  POST /code     { accountId?, name?, platform?, uin? } -> 返回一次性 Code',
        '  POST /refresh  { accountId } -> 手动触发微信凭据续期',
        '',
        '常用环境变量：CODE_KEEPER_PORT、CODE_KEEPER_HOST、CODE_KEEPER_DATA_DIR、CODE_KEEPER_TOKEN',
    ].join('\n');
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function commandBindWx(flags: Record<string, any>): Promise<void> {
    const id = String(flags.id || '').trim();
    if (!id) throw new Error('bind-wx 需要 --id <账号id>（建议与 core 里的账号 id 一致）');
    const channel = String(flags.channel || 'appstore').trim();
    if (!isChannelAvailable(channel)) {
        const available = listChannels().filter((item: any) => item.available).map((item: any) => item.id).join('、');
        throw new Error(`扫码渠道 ${channel} 当前不可用；可选：${available}`);
    }
    const { dataDir, dataStore, wxStore } = createStores(flags);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const wxLogin = new WxLoginService();
    log(`正在通过渠道「${channel}」创建微信二维码...`);
    const { session, qr } = await wxLogin.createQrSession(channel);
    const qrPath = path.join(dataDir, `qr-${id}.jpg`);
    fs.writeFileSync(qrPath, qr, { mode: 0o600 });
    log(`二维码已保存：${qrPath}`);
    log('请用微信扫码并在手机上确认授权；本进程会等待授权结果（Ctrl+C 可取消）...');
    let lastStatus = '';
    try {
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
            await sleep(2000);
            const status = await wxLogin.poll(session);
            if (status !== lastStatus) {
                lastStatus = status;
                if (status === 'scanned') log('已扫码，等待手机确认...');
                else if (status === 'waiting') log('等待扫码...');
            }
            if (status === 'cancelled' || status === 'expired') {
                throw new Error(status === 'expired' ? '二维码已过期，请重新运行 bind-wx' : '已取消授权');
            }
            if (status !== 'authorized') continue;
            await wxLogin.confirm(session);
            const snapshot = getWxCredentialSnapshot(session);
            const saved = wxStore.set(id, snapshot);
            if (!saved) throw new Error('保存微信长凭据失败');
            const existing = dataStore.get(id);
            dataStore.upsert({
                id,
                name: String(flags.name || existing?.name || id),
                platform: 'wx',
            });
            log(`绑定成功：id=${id}，provider=${snapshot.provider || 'appstore'}，openid=${maskOpenid(snapshot.openid)}，凭据到期时间 ${snapshot.expiresAt ? new Date(snapshot.expiresAt).toLocaleString() : '未知'}`);
            log('提示：之后 core 启动前可从 keeper 取新 Code；请不要再让 core 本地同时续期同一账号。');
            try { fs.unlinkSync(qrPath); } catch {}
            return;
        }
        throw new Error('等待扫码超时（180 秒），请重新运行 bind-wx');
    } finally {
        wxLogin.destroy?.(session);
    }
}

async function commandImportWx(flags: Record<string, any>): Promise<void> {
    const id = String(flags.id || '').trim();
    if (!id) throw new Error('import-wx 需要 --id <keeper 账号id>');
    const sourceId = String(flags['source-id'] || flags['account-id'] || id).trim();
    const coreDataDir = path.resolve(String(flags['core-data'] || process.env.FARM_DATA_DIR || path.join(CORE_ROOT, 'data')));
    const { dataStore, wxStore } = createStores(flags);
    const { credential, account: coreAccount } = readCoreWxCredential(coreDataDir, sourceId);
    if (coreAccount?.platform && normalizeKeeperPlatform(coreAccount.platform) !== 'wx') {
        throw new Error(`core 账号 ${sourceId} 的平台是 ${coreAccount.platform}，不是微信账号`);
    }
    const saved = wxStore.set(id, credential);
    if (!saved) throw new Error('导入微信凭据失败（缺少 openid 或 loginBuffer）');
    const existing = dataStore.get(id);
    dataStore.upsert({
        id,
        name: String(flags.name || existing?.name || coreAccount?.name || sourceId),
        platform: 'wx',
        uin: coreAccount?.uin || '',
    });
    log(`已从 ${coreDataDir} 导入账号 ${sourceId} 的微信凭据到 keeper 账号 ${id}（provider=${credential.provider || 'appstore'}，openid=${maskOpenid(credential.openid)}）`);
    log('注意：keeper 与 core 不应同时对同一账号滚动 refresh token；建议 core 只通过 keeper 取 Code。');
}

async function commandBindQq(flags: Record<string, any>): Promise<void> {
    const id = String(flags.id || '').trim();
    const uin = String(flags.uin || '').trim();
    const endpoint = String(flags.endpoint || '').trim().replace(/\/+$/, '');
    if (!id) throw new Error('bind-qq 需要 --id <账号id>');
    if (!/^\d{5,20}$/.test(uin)) throw new Error('bind-qq 需要 --uin <QQ号>（5-20 位数字）');
    if (!endpoint) throw new Error('bind-qq 需要 --endpoint <NapCat 插件地址，例如 http://127.0.0.1:6099/plugin/qq-miniapp-openauth/api>');
    const { dataStore, wxStore } = createStores(flags);
    const existing = dataStore.get(id);
    const qq: any = {
        endpoint,
        path: String(flags.path || '/miniapp'),
    };
    if (flags.token) qq.token = String(flags.token);
    if (flags.signature) qq.signature = String(flags.signature);
    const candidate = {
        id,
        name: String(flags.name || existing?.name || id),
        platform: 'qq',
        uin,
        qq,
    };
    const service = createKeeperService({ dataStore, wxStore });
    if (!flags['skip-check']) {
        try {
            const status = await service.checkQqStatus(candidate);
            log(`已校验 QQ 授权服务：当前登录 QQ ${maskUin(status.uin)}，ready=${status.ready}`);
        } catch (error: any) {
            if (error?.code === 'QQ_UIN_MISMATCH') throw error;
            if (error?.code === 'QQ_STATUS_FAILED' || error?.code === 'QQ_REQUEST_FAILED') {
                warn(`未能校验授权服务状态（${error.message}），继续保存；可稍后用 /code 验证或附加参数调整。`);
            } else {
                throw error;
            }
        }
    }
    dataStore.upsert(candidate);
    log(`QQ 账号已绑定：id=${id}，QQ=${maskUin(uin)}，endpoint=${endpoint}，path=${qq.path}`);
    log(`提示：/code 会调用 ${endpoint}${qq.path} 重签 Code；NapCat 需保持登录这个 QQ 号（开通 qq-miniapp-openauth 插件），切换登录其它 QQ 会被 uin 校验拒绝。`);
}

async function commandCode(flags: Record<string, any>): Promise<void> {
    const { dataStore, wxStore } = createStores(flags);
    const service = createKeeperService({ dataStore, wxStore });
    const account = service.resolveAccount(flags) || service.resolveAccount({
        id: String(flags.id || '').trim(),
        name: String(flags.name || '').trim(),
        platform: String(flags.platform || '').trim(),
        uin: String(flags.uin || '').trim(),
    });
    if (!account) throw new Error('code-keeper 未绑定该账号；可用 list 查看已绑定账号');
    const result = await service.issueCode({ accountId: account.id });
    if (!account.platform) {
        dataStore.update(account.id, { platform: result.platform });
    }
    log(`账号 ${account.name}（${account.id}，${result.platform}）新 Code：`);
    log(String(result.code));
}

function commandList(flags: Record<string, any>): void {
    const { dataStore, wxStore } = createStores(flags);
    const service = createKeeperService({ dataStore, wxStore });
    const status = service.listStatus();
    if (!status.accounts.length) {
        log(`data-dir=${resolveDataDir(flags)} 尚未绑定任何账号`);
        return;
    }
    log(`data-dir=${resolveDataDir(flags)}，共 ${status.accounts.length} 个账号：`);
    for (const account of status.accounts) {
        const parts = [
            `id=${account.id}`,
            `name=${account.name}`,
            `platform=${account.platform}`,
            `ready=${account.ready ? 'yes' : 'no'}`,
        ];
        if (account.platform === 'wx') {
            parts.push(`provider=${account.provider || '?'}`, `bound=${account.bound ? 'yes' : 'no'}`);
            if (account.blocked) parts.push('blocked=yes(需重新扫码)');
            if (account.expiresAt) parts.push(`expires=${new Date(account.expiresAt).toLocaleString()}`);
        } else {
            parts.push(`uin=${account.uin || '?'}`, `endpoint=${account.qqConfigured ? 'configured' : 'missing'}`);
        }
        if (account.lastCodeAt) parts.push(`lastCode=${new Date(account.lastCodeAt).toLocaleString()}`);
        if (account.lastCodeError) parts.push(`lastCodeError=${account.lastCodeError}`);
        if (account.lastRefreshError) parts.push(`lastRefreshError=${account.lastRefreshError}`);
        process.stdout.write(`  - ${parts.join(' | ')}\n`);
    }
}

function commandRemove(flags: Record<string, any>): void {
    const id = String(flags.id || '').trim();
    if (!id) throw new Error('remove 需要 --id <账号id>');
    const { dataStore, wxStore } = createStores(flags);
    const removedMeta = dataStore.remove(id);
    const removedWx = wxStore.delete(id);
    if (!removedMeta && !removedWx) {
        warn(`未找到账号 ${id}`);
        return;
    }
    log(`已移除账号 ${id}${removedWx ? '（含微信凭据）' : ''}`);
}

function commandServe(flags: Record<string, any>): void {
    const dataDir = resolveDataDir(flags);
    const dataStore = createKeeperDataStore(dataDir);
    const wxStore = createKeeperWxStore(dataDir);
    const host = String(flags.host || process.env.CODE_KEEPER_HOST || '127.0.0.1').trim();
    const port = Number(flags.port || process.env.CODE_KEEPER_PORT || DEFAULT_PORT);
    const token = String(flags.token || process.env.CODE_KEEPER_TOKEN || '').trim();
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error(`无效端口：${flags.port || process.env.CODE_KEEPER_PORT}`);
    const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    if (!loopback && !token) {
        throw new Error('监听非本机地址时必须设置 CODE_KEEPER_TOKEN（或 --token），否则任何能访问该端口的人都能取到登录 Code');
    }
    const service = createKeeperService({
        dataStore,
        wxStore,
        wxLogin: new WxLoginService(),
        log: (tag: string, msg: string) => log(`${tag}: ${msg}`),
    });
    const refresh = service.startBackgroundRefresh(Number(process.env.CODE_KEEPER_TICK_MS) || 60_000);
    const server = createKeeperHttpServer(service, { token });
    server.listen(port, host, () => {
        log(`已启动：http://${host}:${port}（data-dir=${dataDir}，账号 ${dataStore.list().length} 个，微信自动续期巡检 ${Math.round((Number(process.env.CODE_KEEPER_TICK_MS) || 60_000) / 1000)} 秒）`);
        if (!token) log('未设置 CODE_KEEPER_TOKEN（仅建议本机监听）');
        log(`core 接入：设置 FARM_CODE_KEEPER_URL=http://${host}:${port}${token ? ' 并设置相同 FARM_CODE_KEEPER_TOKEN' : ''}`);
    });
    server.on('error', (error: any) => {
        warn(`服务启动失败：${error?.message || error}`);
        refresh.stop();
        process.exitCode = 1;
    });
    const shutdown = () => {
        refresh.stop();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 2000).unref?.();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

async function main(): Promise<void> {
    const { command, flags } = parseArgs(process.argv.slice(2));
    if (flags.help || command === 'help' || command === '--help' || command === '-h') {
        process.stdout.write(`${helpText()}\n`);
        return;
    }
    switch (command) {
        case 'serve': return commandServe(flags);
        case 'bind-wx': return commandBindWx(flags);
        case 'import-wx': return commandImportWx(flags);
        case 'bind-qq': return commandBindQq(flags);
        case 'code': return commandCode(flags);
        case 'list': return commandList(flags);
        case 'remove': return commandRemove(flags);
        default:
            if (command === 'code') {
                const { dataStore, wxStore } = createStores(flags);
                const service = createKeeperService({ dataStore, wxStore });
                const data = await service.issueCode({
                    accountId: flags.id || flags.accountId,
                    name: flags.name,
                    platform: flags.platform,
                    uin: flags.uin,
                });
                process.stdout.write(`${JSON.stringify(data)}\n`);
                return;
            }
            throw new Error(`未知命令：${command}\n\n${helpText()}`);
    }
}

main().catch((error: any) => {
    warn(String(error?.message || error));
    process.exitCode = 1;
});

module.exports = { QQ_MINIAPP_APP_ID };
