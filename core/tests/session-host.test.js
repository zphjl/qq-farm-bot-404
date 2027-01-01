const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createSessionHostServer } = require('../dist/session-host/server');
const {
    createSessionHostClient,
    isSessionActiveOnHost,
    isSessionHostConfigured,
} = require('../dist/services/session-host-client');
const { createWorkerManager } = require('../dist/runtime/worker-manager');
const { createAccountStartupService } = require('../dist/runtime/account-startup');

const FAKE_WORKER_SOURCE = `
process.on('message', (msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'start') {
        process.send({ type: 'status_sync', data: { marker: 'started', platform: msg.config && msg.config.platform } });
    } else if (msg.type === 'config_sync') {
        process.send({ type: 'status_sync', data: { marker: 'config_sync', revision: (msg.config && msg.config.revision) || 0, connection: { connected: true } } });
        process.send({ type: 'log', data: { tag: '测试', msg: 'fake worker alive' } });
    } else if (msg.type === 'api_call') {
        if (msg.method === 'echo') process.send({ type: 'api_response', id: msg.id, result: { args: msg.args } });
        else if (msg.method === 'buffer') process.send({ type: 'api_response', id: msg.id, result: Buffer.from('buffer-ok') });
        else if (msg.method === 'exit') process.exit(0);
        else process.send({ type: 'api_response', id: msg.id, error: { message: 'unknown method' } });
    } else if (msg.type === 'stop') {
        setTimeout(() => process.exit(0), 20);
    } else if (msg.type === 'ping') {
        process.send({ type: 'log', data: { tag: '测试', msg: 'pong:' + msg.value } });
    }
});
process.on('disconnect', () => process.exit(0));
setInterval(() => {}, 1000);
`;

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-host-test-'));
    const workerScript = path.join(dir, 'fake-worker.js');
    fs.writeFileSync(workerScript, FAKE_WORKER_SOURCE, 'utf8');
    const hostServer = createSessionHostServer({ workerScript, token: 'host-token', log: () => {} });
    t.after(async () => {
        hostServer.shutdownAll();
        await new Promise((resolve) => hostServer.server.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { dir, workerScript, hostServer };
}

async function listen(t, hostServer) {
    await new Promise((resolve) => hostServer.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${hostServer.server.address().port}`;
}

async function waitFor(check, ms = 4000) {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error('waitFor timeout');
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

test('session-host keeps the worker and its session alive across main client restarts', async (t) => {
    const h = fixture(t);
    const base = await listen(t, h.hostServer);
    const client1 = createSessionHostClient({ url: base, token: 'host-token' });
    t.after(() => client1.close());
    await client1.waitConnected();
    const adapter1 = client1.createAdapter({ id: 'acc-1', name: '账号一', platform: 'qq' });
    const messages1 = [];
    adapter1.on('message', msg => messages1.push(msg));
    adapter1.send({ type: 'start', config: { code: 'one-time-code-1', platform: 'qq' } });
    adapter1.send({ type: 'config_sync', config: { revision: 1 } });
    await waitFor(() => messages1.some(msg => msg.type === 'status_sync' && msg.data?.marker === 'config_sync'));
    assert.equal(messages1.some(msg => msg.type === 'log' && msg.data?.msg === 'fake worker alive'), true);
    const firstSessions = h.hostServer.listSessions();
    assert.equal(firstSessions.length, 1);
    const firstPid = firstSessions[0].pid;
    assert.ok(firstPid > 0);
    assert.equal(firstSessions[0].name, '账号一');

    // API 调用与 Buffer 往返
    adapter1.send({ type: 'api_call', id: 7, method: 'echo', args: [1, 'two'] });
    const echo = await waitFor(() => messages1.find(msg => msg.type === 'api_response' && msg.id === 7));
    assert.deepEqual(echo.result, { args: [1, 'two'] });
    adapter1.send({ type: 'api_call', id: 8, method: 'buffer', args: [] });
    const buffered = await waitFor(() => messages1.find(msg => msg.type === 'api_response' && msg.id === 8));
    assert.equal(Buffer.isBuffer(buffered.result), true);
    assert.equal(buffered.result.toString(), 'buffer-ok');

    // 模拟主进程退出：只断开客户端，不发送 stop；worker 必须继续存活
    client1.close();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(h.hostServer.listSessions().length, 1);
    assert.equal(h.hostServer.listSessions()[0].pid, firstPid);

    // 新主进程重新接入：start 被忽略（不产生第二个 worker），config_sync 让运行中的 worker 回传状态
    const client2 = createSessionHostClient({ url: base, token: 'host-token' });
    t.after(() => client2.close());
    await client2.waitConnected();
    const adapter2 = client2.createAdapter({ id: 'acc-1', name: '账号一', platform: 'qq' });
    const messages2 = [];
    adapter2.on('message', msg => messages2.push(msg));
    adapter2.send({ type: 'start', config: { code: 'old-code-must-not-be-used', platform: 'qq' } });
    adapter2.send({ type: 'config_sync', config: { revision: 2 } });
    const status2 = await waitFor(() => messages2.find(msg => msg.type === 'status_sync' && msg.data?.marker === 'config_sync'));
    assert.equal(status2.data.revision, 2);
    assert.equal(h.hostServer.listSessions().length, 1);
    assert.equal(h.hostServer.listSessions()[0].pid, firstPid, '重新接入不能重启已有 worker');
    assert.deepEqual((await waitFor(() => messages2.find(msg => msg.type === 'log')))?.data?.msg, 'fake worker alive');

    adapter2.send({ type: 'api_call', id: 9, method: 'echo', args: ['after-restart'] });
    const echo2 = await waitFor(() => messages2.find(msg => msg.type === 'api_response' && msg.id === 9));
    assert.deepEqual(echo2.result, { args: ['after-restart'] });

    let exitEvent = null;
    adapter2.once('exit', (code, signal) => { exitEvent = { code, signal }; });
    adapter2.send({ type: 'stop' });
    await waitFor(() => exitEvent !== null);
    assert.equal(exitEvent.code, 0);
    await waitFor(() => h.hostServer.listSessions().length === 0);
});

test('session-host enforces auth and lists no secret session data', async (t) => {
    const h = fixture(t);
    const base = await listen(t, h.hostServer);
    const health = await fetch(`${base}/health`).then(res => res.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'session-host');
    const denied = await fetch(`${base}/sessions`);
    assert.equal(denied.status, 401);
    const client = createSessionHostClient({ url: base, token: 'host-token' });
    t.after(() => client.close());
    await client.waitConnected();
    const adapter = client.createAdapter({ id: 'acc-auth', name: '私密账号', platform: 'wx' });
    adapter.send({ type: 'start', config: { code: 'super-secret-code', platform: 'wx' } });
    await waitFor(() => h.hostServer.listSessions().length === 1);
    const listed = await fetch(`${base}/sessions`, { headers: { Authorization: 'Bearer host-token' } }).then(res => res.json());
    assert.equal(listed.ok, true);
    assert.equal(listed.data.sessions.length, 1);
    assert.equal(JSON.stringify(listed).includes('super-secret-code'), false);
    assert.equal(JSON.stringify(listed).includes('host-token'), false);
});

test('worker-manager can run workers through session-host and reconnect after manager recreation', async (t) => {
    const h = fixture(t);
    const base = await listen(t, h.hostServer);
    const oldUrl = process.env.FARM_SESSION_HOST_URL;
    const oldToken = process.env.FARM_SESSION_HOST_TOKEN;
    t.after(() => {
        if (oldUrl === undefined) delete process.env.FARM_SESSION_HOST_URL; else process.env.FARM_SESSION_HOST_URL = oldUrl;
        if (oldToken === undefined) delete process.env.FARM_SESSION_HOST_TOKEN; else process.env.FARM_SESSION_HOST_TOKEN = oldToken;
    });
    process.env.FARM_SESSION_HOST_URL = base;
    process.env.FARM_SESSION_HOST_TOKEN = 'host-token';

    function makeManager(accountId) {
        const workers = {};
        const logs = [];
        const statuses = [];
        const manager = createWorkerManager({
            fork: () => { throw new Error('fork should not be used in session-host mode'); },
            WorkerThread: null,
            runtimeMode: 'thread',
            processRef: process,
            mainEntryPath: '',
            workerScriptPath: '',
            workers,
            globalLogs: logs,
            log: () => {},
            addAccountLog: () => {},
            normalizeStatusForPanel: data => data,
            buildConfigSnapshotForAccount: () => ({ revision: 3, systemTimeZone: 'Asia/Shanghai' }),
            getOfflineAutoDeleteMs: () => 60_000_000,
            triggerOfflineReminder: () => {},
            addOrUpdateAccount: () => {},
            deleteAccount: () => {},
            onStatusSync: (_id, status) => statuses.push(status),
            onWorkerLog: entry => logs.push(entry),
            onTerminalEvent: () => {},
        });
        return { manager, workers, logs, statuses, accountId };
    }

    const account = { id: 'acc-mgr', name: '托管账号', platform: 'qq', code: 'code-mgr' };
    const first = makeManager(account.id);
    let startResult;
    try {
        startResult = first.manager.startWorker(account);
        assert.equal(startResult, true);
        await waitFor(() => first.workers[account.id] && first.statuses.some(status => status.marker === 'config_sync'));
        assert.equal(first.statuses.at(-1).connection.connected, true);
        assert.equal(first.logs.some(entry => entry.msg === 'fake worker alive'), true);
        const echoed = await first.manager.callWorkerApi(account.id, 'echo', 'abc', 2);
        assert.deepEqual(echoed, { args: ['abc', 2] });
        assert.equal(h.hostServer.listSessions().length, 1);
        const pid = h.hostServer.listSessions()[0].pid;

        // 模拟主进程重启：销毁旧 manager 的内存引用，但绝不调用 stopWorker
        const second = makeManager(account.id);
        t.after(() => second.manager.stopWorker(account.id));
        second.manager.startWorker(account);
        await waitFor(() => second.workers[account.id] && second.statuses.some(status => status.marker === 'config_sync'));
        assert.equal(h.hostServer.listSessions()[0].pid, pid, '新主进程必须接回原 worker，而不是重启');
        const echoed2 = await second.manager.callWorkerApi(account.id, 'echo', 'reconnected');
        assert.deepEqual(echoed2, { args: ['reconnected'] });
        second.manager.stopWorker(account.id);
        await waitFor(() => h.hostServer.listSessions().length === 0);
        // 会话在 host 侧移除后，exit 事件经 SSE 异步回传，manager 再清理 worker 引用。
        await waitFor(() => second.workers[account.id] === undefined);
        assert.equal(second.workers[account.id], undefined);
    } finally {
        if (first.workers[account.id]) first.manager.stopWorker(account.id);
    }
});

test('account startup reuses active session-host worker without fetching a new code, unless forcing reconnect', async (t) => {
    const h = fixture(t);
    const base = await listen(t, h.hostServer);
    const oldUrl = process.env.FARM_SESSION_HOST_URL;
    const oldToken = process.env.FARM_SESSION_HOST_TOKEN;
    t.after(() => {
        if (oldUrl === undefined) delete process.env.FARM_SESSION_HOST_URL; else process.env.FARM_SESSION_HOST_URL = oldUrl;
        if (oldToken === undefined) delete process.env.FARM_SESSION_HOST_TOKEN; else process.env.FARM_SESSION_HOST_TOKEN = oldToken;
    });
    process.env.FARM_SESSION_HOST_URL = base;
    process.env.FARM_SESSION_HOST_TOKEN = 'host-token';
    assert.equal(isSessionHostConfigured(), true);

    const client = createSessionHostClient({ url: base, token: 'host-token' });
    t.after(() => client.close());
    await client.waitConnected();
    const adapter = client.createAdapter({ id: 'wx-host', name: '微信宿主账号', platform: 'wx' });
    adapter.send({ type: 'start', config: { code: 'code-host', platform: 'wx' } });
    await waitFor(() => h.hostServer.listSessions().length === 1);
    assert.equal(await isSessionActiveOnHost({ id: 'wx-host' }), true);
    assert.equal(await isSessionActiveOnHost('not-there'), false);

    const accounts = [{ id: 'wx-host', name: '微信宿主账号', platform: 'wx', code: 'old-code', autoStart: true }];
    const keeperCalls = [];
    const refreshed = [];
    const logs = [];
    const startup = createAccountStartupService({
        store: { getAccounts: () => ({ accounts: accounts.map(item => ({ ...item })) }) },
        credentialStore: { describe: () => ({ bound: true, blocked: false, credentialReady: true }) },
        refreshCodeForStartup: async id => { refreshed.push(id); return { ...accounts[0], code: 'fresh-code' }; },
        fetchKeeperCode: async account => { keeperCalls.push(account.id); return { ok: false, skipped: true }; },
        startWorker: () => true,
        log: (tag, msg) => logs.push({ tag, msg }),
        addAccountLog: (action, msg) => logs.push({ action, msg }),
    });

    const attached = await startup.prepareAccountForStart('wx-host');
    assert.equal(attached.code, 'old-code');
    assert.deepEqual(keeperCalls, []);
    assert.deepEqual(refreshed, []);
    assert.equal(logs.some(entry => entry.action === 'session_host_attach'), true);

    // 手动重启（forceReconnect）不能复用宿主旧会话，需要走正常取新 Code 流程。
    const restarted = await startup.prepareAccountForStart('wx-host', { forceReconnect: true });
    assert.equal(restarted.code, 'fresh-code');
    assert.deepEqual(refreshed, ['wx-host']);
    adapter.send({ type: 'stop' });
    await waitFor(() => h.hostServer.listSessions().length === 0);
});

test('session-host 相关源码与脚本契约存在', () => {
    const root = path.resolve(__dirname, '../..');
    const files = [
        'core/src/session-host/index.ts',
        'core/src/session-host/server.ts',
        'core/src/services/session-host-client.ts',
        'core/src/runtime/worker-manager.ts',
        'core/src/runtime/account-startup.ts',
        'core/src/runtime/data-provider.ts',
        'core/package.json',
        'package.json',
        'docs/session-host.md',
        'docs/README.md',
        'README.md',
        'keeper.ps1',
        'keeper.bat',
    ];
    for (const file of files) assert.equal(fs.existsSync(path.join(root, file)), true, `缺少 ${file}`);
    const server = fs.readFileSync(path.join(root, 'core/src/session-host/server.ts'), 'utf8');
    assert.match(server, /createSessionHostServer/);
    assert.equal(server.includes('/message'), true);
    assert.match(server, /text\/event-stream/);
    const manager = fs.readFileSync(path.join(root, 'core/src/runtime/worker-manager.ts'), 'utf8');
    assert.match(manager, /createSessionHostClient/);
    assert.match(manager, /FARM_SESSION_HOST_URL/);
    const corePackage = JSON.parse(fs.readFileSync(path.join(root, 'core/package.json'), 'utf8'));
    assert.ok(corePackage.scripts['session-host']);
    assert.ok(corePackage.scripts['dev:session-host']);
    const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(rootPackage.scripts['session-host']);
    const doc = fs.readFileSync(path.join(root, 'docs/session-host.md'), 'utf8');
    assert.match(doc, /FARM_SESSION_HOST_URL/);
    assert.match(doc, /首次迁移/);
    assert.match(fs.readFileSync(path.join(root, 'docs/README.md'), 'utf8'), /session-host\.md/);
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /docs\/session-host\.md/);
    const script = fs.readFileSync(path.join(root, 'keeper.ps1'), 'utf8');
    assert.match(script, /function Start-HostService/);
    assert.match(script, /SESSION_HOST_PORT/);
    assert.match(script, /\$HostPort = 6002/);
    assert.match(fs.readFileSync(path.join(root, 'core/src/session-host/index.ts'), 'utf8'), /DEFAULT_PORT = 6002/);
    assert.match(doc, /6002/);
    assert.match(script, /FARM_SESSION_HOST_URL/);
});
