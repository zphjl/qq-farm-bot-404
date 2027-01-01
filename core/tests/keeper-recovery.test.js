const assert = require('node:assert/strict');
const test = require('node:test');
const { createKeeperRecoveryService, isDefinitiveKeeperError } = require('../dist/runtime/keeper-recovery');

function fakeScheduler() {
    const tasks = new Map();
    return {
        tasks,
        setTimeoutTask(name, delay, fn) {
            tasks.set(name, { delay, fn });
            return { unref() {} };
        },
        clear(name) { tasks.delete(name); },
        clearAll() { tasks.clear(); },
        async run(name) {
            const task = tasks.get(name);
            assert.ok(task, `任务 ${name} 不存在`);
            tasks.delete(name);
            await task.fn();
        },
    };
}

function harness(options = {}) {
    const accounts = new Map();
    accounts.set('qq1', { id: 'qq1', name: 'QQ号', platform: 'qq', code: 'OLD-QQ', autoStart: true, uin: '123456' });
    accounts.set('wx1', { id: 'wx1', name: '微信号', platform: 'wx', code: 'OLD-WX', autoStart: true });
    for (const account of options.accounts || []) accounts.set(account.id, account);
    const store = {
        getAccounts: () => ({ accounts: Array.from(accounts.values()).map(item => ({ ...item })) }),
        addOrUpdateAccount: patch => {
            const current = accounts.get(patch.id);
            if (!current) return;
            Object.assign(current, patch);
        },
    };
    const started = [];
    const logs = [];
    const accountLogs = [];
    const scheduler = fakeScheduler();
    const service = createKeeperRecoveryService({
        store,
        scheduler,
        fetchKeeperCode: options.fetchKeeperCode || (async () => ({ ok: true, code: 'NEW-CODE', provider: 'napcat' })),
        startWorker: account => { started.push(account); return true; },
        isAccountRunning: options.isAccountRunning || (() => false),
        log: (tag, msg, extra) => logs.push({ tag, msg, extra }),
        addAccountLog: (action, msg, accountId, accountName, extra) => accountLogs.push({ action, msg, accountId, accountName, extra }),
        initialDelayMs: 1200,
        retryBaseMs: 3000,
        retryMaxMs: 60000,
        maxFailures: options.maxFailures || 3,
    });
    return { service, scheduler, started, logs, accountLogs, accounts, store };
}

function withKeeper(fn) {
    const previous = process.env.FARM_CODE_KEEPER_URL;
    process.env.FARM_CODE_KEEPER_URL = 'http://127.0.0.1:6001';
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            if (previous === undefined) delete process.env.FARM_CODE_KEEPER_URL;
            else process.env.FARM_CODE_KEEPER_URL = previous;
        });
}

test('Code 被拒后从 code-keeper 取新 Code 并自动启动 Worker（QQ 与微信通用）', () => withKeeper(async () => {
    const h = harness({
        fetchKeeperCode: async account => ({ ok: true, code: `NEW-${account.id}`, provider: account.platform === 'wx' ? 'appstore2' : 'napcat' }),
    });
    assert.equal(h.service.onTerminalEvent('qq1', 'login_rejected', { code: 1001 }), true);
    assert.equal(h.service.onTerminalEvent('wx1', 'login_rejected', { code: 1001 }), true);
    assert.equal(h.scheduler.tasks.get('keeper_relogin_qq1').delay, 1200);
    assert.equal(h.started.length, 0, '应先按最短延迟等待后再取码，不阻塞事件处理');
    await h.scheduler.run('keeper_relogin_qq1');
    await h.scheduler.run('keeper_relogin_wx1');
    assert.equal(h.accounts.get('qq1').code, 'NEW-qq1');
    assert.equal(h.accounts.get('wx1').code, 'NEW-wx1');
    assert.deepEqual(h.started.map(account => [account.id, account.code]), [
        ['qq1', 'NEW-qq1'],
        ['wx1', 'NEW-wx1'],
    ]);
    assert.ok(h.accountLogs.some(entry => entry.action === 'keeper_auto_relogin' && /自动重新登录/.test(entry.msg)));
    assert.equal(h.service.getStatus('qq1').pending, false);
}));

test('踢下线、ws_400 与心跳超时断线都会触发 keeper 自动重登', () => withKeeper(async () => {
    const h = harness({ fetchKeeperCode: async account => ({ ok: true, code: `RE-${account.id}` }) });
    assert.equal(h.service.onTerminalEvent('qq1', 'kickout', {}), true);
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(h.accounts.get('qq1').code, 'RE-qq1');
    assert.equal(h.service.onTerminalEvent('qq1', 'ws_400', { code: 400 }), true);
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(h.service.onTerminalEvent('qq1', 'disconnect', { source: 'heartbeat_timeout' }), true);
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(h.started.length, 3);
    assert.equal(h.service.onTerminalEvent('qq1', 'disconnect', { source: 'ws_close' }), false, '普通断线保持停止策略');
}));

test('未配置 keeper 时不处理任何终端事件', async () => {
    const previous = process.env.FARM_CODE_KEEPER_URL;
    delete process.env.FARM_CODE_KEEPER_URL;
    try {
        const h = harness();
        assert.equal(h.service.isManagedByKeeper(), false);
        assert.equal(h.service.onTerminalEvent('qq1', 'login_rejected', { code: 1001 }), false);
        assert.equal(h.scheduler.tasks.size, 0);
        assert.equal(h.service.canAutoRelogin('qq1'), false);
    } finally {
        if (previous !== undefined) process.env.FARM_CODE_KEEPER_URL = previous;
    }
});

test('重复终端事件只排一次队，Worker 未退出时短暂等待后再取码', () => withKeeper(async () => {
    let running = true;
    let calls = 0;
    const h = harness({
        isAccountRunning: () => running,
        fetchKeeperCode: async () => { calls += 1; return { ok: true, code: 'NEW-CODE' }; },
    });
    assert.equal(h.service.onTerminalEvent('qq1', 'login_rejected', {}), true);
    assert.equal(h.service.onTerminalEvent('qq1', 'login_rejected', {}), true);
    assert.equal(h.scheduler.tasks.get('keeper_relogin_qq1').delay, 1200);
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(calls, 0, '旧 Worker 仍在运行时不能抢跑取码');
    assert.equal(h.scheduler.tasks.get('keeper_relogin_qq1').delay, 500);
    running = false;
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(calls, 1);
    assert.equal(h.started.length, 1);
}));

test('需要重新扫码、未绑定等终止错误立即停止重试并记录可操作日志', () => withKeeper(async () => {
    for (const response of [
        { ok: false, skipped: true, errorCode: 'ACCOUNT_NOT_FOUND', error: 'code-keeper 未绑定该账号' },
        { ok: false, errorCode: 'NEEDS_RESCAN', error: '账号 微信号 的微信授权已失效，需要重新扫码绑定' },
    ]) {
        const h = harness({ fetchKeeperCode: async () => response });
        h.service.onTerminalEvent('wx1', 'ws_400', {});
        await h.scheduler.run('keeper_relogin_wx1');
        assert.equal(h.scheduler.tasks.size, 0, '终止错误不能再排重试');
        assert.equal(h.started.length, 0);
        assert.ok(h.accountLogs.some(entry => entry.action === 'keeper_auto_relogin_blocked'));
        assert.equal(h.service.getStatus('wx1').pending, false);
    }
    assert.equal(isDefinitiveKeeperError({ ok: false, errorCode: 'NEEDS_RESCAN' }), true);
    assert.equal(isDefinitiveKeeperError({ ok: false, errorCode: 'QQ_NOT_READY', error: '未就绪' }), false);
}));

test('临时失败按退避重试，达到上限后停止', () => withKeeper(async () => {
    let calls = 0;
    const h = harness({
        maxFailures: 2,
        fetchKeeperCode: async () => {
            calls += 1;
            if (calls === 1) return { ok: false, networkError: true, error: '无法连接 code-keeper' };
            return { ok: true, code: 'OK-CODE' };
        },
    });
    h.service.onTerminalEvent('qq1', 'login_rejected', {});
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(calls, 1);
    assert.equal(h.scheduler.tasks.get('keeper_relogin_qq1').delay, 3000);
    await h.scheduler.run('keeper_relogin_qq1');
    assert.equal(calls, 2);
    assert.equal(h.accounts.get('qq1').code, 'OK-CODE');
    assert.equal(h.started.length, 1);

    const failing = harness({
        maxFailures: 2,
        fetchKeeperCode: async () => ({ ok: false, errorCode: 'QQ_NOT_READY', error: 'NapCat 尚未就绪' }),
    });
    failing.service.onTerminalEvent('qq1', 'login_rejected', {});
    await failing.scheduler.run('keeper_relogin_qq1');
    assert.equal(failing.scheduler.tasks.get('keeper_relogin_qq1').delay, 3000);
    await failing.scheduler.run('keeper_relogin_qq1');
    assert.equal(failing.scheduler.tasks.size, 0, '连续失败达到上限后不再无限重试');
    assert.ok(failing.accountLogs.some(entry => entry.action === 'keeper_auto_relogin_blocked'));
}));

test('手动停止/删除账号或关停服务会取消已排程的自动重登', () => withKeeper(async () => {
    let calls = 0;
    const h = harness({ fetchKeeperCode: async () => { calls += 1; return { ok: true, code: 'NEW' }; } });
    assert.equal(h.service.canAutoRelogin('qq1'), true);
    h.service.onTerminalEvent('qq1', 'kickout', {});
    h.service.cancel('qq1');
    assert.equal(h.scheduler.tasks.size, 0);
    await h.scheduler.run('keeper_relogin_qq1').catch(() => {});
    assert.equal(calls, 0);

    h.accounts.get('qq1').autoStart = false;
    assert.equal(h.service.canAutoRelogin('qq1'), false);
    assert.equal(h.service.onTerminalEvent('qq1', 'kickout', {}), false);

    h.accounts.get('qq1').autoStart = true;
    h.service.onTerminalEvent('qq1', 'kickout', {});
    h.service.shutdown();
    assert.equal(h.scheduler.tasks.size, 0);
    assert.equal(calls, 0);
}));

test('worker 登录拒绝事件经主进程路由到 keeper 自动重登', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '../..');
    const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
    const network = read('core/src/utils/network.ts');
    assert.match(network, /source: 'login_rejected'/);
    assert.match(network, /finalizeConnection\(context, \{ source: 'login_rejected'/);
    const manager = read('core/src/runtime/worker-manager.ts');
    assert.match(manager, /source === 'login_rejected' \? 'login_rejected'/);
    const engine = read('core/src/runtime/runtime-engine.ts');
    assert.match(engine, /createKeeperRecoveryService/);
    assert.match(engine, /keeperRecovery\.onTerminalEvent/);
    assert.match(read('docs/code-keeper.md'), /自动重新启动该账号 Worker/);
});

test('keeper 自动重登模块文件与入口存在', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '../..');
    assert.equal(fs.existsSync(path.join(root, 'core/src/runtime/keeper-recovery.ts')), true);
    assert.equal(fs.existsSync(path.join(root, 'core/src/runtime/runtime-engine.ts')), true);
    assert.equal(fs.existsSync(path.join(root, 'core/src/services/code-keeper-client.ts')), true);
});
