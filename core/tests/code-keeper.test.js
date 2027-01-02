const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createKeeperDataStore, createKeeperWxStore } = require('../dist/code-keeper/store');
const { createKeeperService } = require('../dist/code-keeper/service');
const { createKeeperHttpServer } = require('../dist/code-keeper/server');
const { createAccountStartupService } = require('../dist/runtime/account-startup');
const { fetchCodeFromKeeper } = require('../dist/services/code-keeper-client');
const { TARGET_APP_ID } = require('../dist/services/wx-login/constants');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-keeper-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function wxCredential(overrides = {}) {
    const now = Date.now();
    return {
        openid: 'openid-1234567890',
        loginBuffer: 'login-buffer-secret',
        refreshToken: 'refresh-token-secret',
        accessToken: 'access-token-secret',
        loginType: 'WX',
        expiresAt: now + 2 * 60 * 60_000,
        expiresIn: 7200,
        observedAt: now,
        provider: 'appstore2',
        hostAppId: 'app-host',
        lastSuccessAt: now,
        ...overrides,
    };
}

function createHarness(t, options = {}) {
    const dir = tempDir(t);
    const dataDir = path.join(dir, 'keeper');
    const dataStore = createKeeperDataStore(dataDir);
    const wxStore = createKeeperWxStore(dataDir);
    const calls = { issue: [], refreshOAuth: [], refreshLogin: [], post: [], get: [] };
    let currentNow = options.now || Date.now();
    const wxLogin = options.wxLogin || {
        async issueCode(record, appId) {
            calls.issue.push({ record: { ...record }, appId });
            return `WX-CODE-${calls.issue.length}`;
        },
        async refreshOAuthToken(record, refreshOptions) {
            calls.refreshOAuth.push({ record: { ...record } });
            const next = {
                ...record,
                refreshToken: 'refresh-token-new',
                accessToken: 'access-token-new',
                expiresAt: currentNow + 7200_000,
                observedAt: currentNow + 1,
                rotated: true,
            };
            await refreshOptions?.onCredentialsRefreshed?.({ ...next, rotated: true });
            return next;
        },
        async refreshLoginBuffer(record, refreshOptions) {
            calls.refreshLogin.push({ record: { ...record } });
            const checkpoint = {
                ...record,
                refreshToken: 'refresh-token-new',
                accessToken: 'access-token-new',
                expiresAt: currentNow + 7200_000,
                observedAt: currentNow + 1,
            };
            await refreshOptions?.onCredentialsRefreshed?.({ ...checkpoint, rotated: true });
            return { ...checkpoint, loginBuffer: 'login-buffer-new', rotated: true };
        },
    };
    const service = createKeeperService({
        dataStore,
        wxStore,
        wxLogin,
        now: () => currentNow,
        post: async (url, body, config) => {
            calls.post.push({ url, body, config });
            if (typeof options.post === 'function') return options.post(url, body, config);
            return { status: 200, data: { ok: true, code: 'QQ-CODE-1', uin: '123456789' } };
        },
        get: async (url, config) => {
            calls.get.push({ url, config });
            return { status: 200, data: { ok: true, ready: true, uin: '123456789' } };
        },
    });
    return {
        dir, dataDir, dataStore, wxStore, service, calls,
        setNow: value => { currentNow = value; },
        now: () => currentNow,
    };
}

test('store persists account metadata and reloads without losing qq binding', t => {
    const dir = tempDir(t);
    const store = createKeeperDataStore(path.join(dir, 'keeper'));
    store.upsert({ id: 'qq1', name: 'QQ 大号', platform: 'qq', uin: '123456789', qq: { endpoint: 'http://127.0.0.1:3000/plugin/api/', token: 'tok', path: 'miniapp' } });
    store.upsert({ id: 'wx1', name: '微信小号', platform: 'wechat', uin: 0 });
    assert.equal(store.list().length, 2);
    assert.equal(store.get('qq1').platform, 'qq');
    assert.equal(store.get('qq1').qq.endpoint, 'http://127.0.0.1:3000/plugin/api');
    assert.equal(store.get('qq1').qq.path, '/miniapp');
    assert.equal(store.get('wx1').platform, 'wx');
    store.update('qq1', { lastCodeError: 'temporary' });
    store.remove('wx1');
    const reloaded = createKeeperDataStore(path.join(dir, 'keeper'));
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.get('qq1').lastCodeError, 'temporary');
    assert.equal(reloaded.get('qq1').qq.token, 'tok');
});

test('wx issueCode returns fresh code via appstore2 without rolling token when credential is fresh', async t => {
    const h = createHarness(t);
    h.dataStore.upsert({ id: 'wx1', name: '微信大号', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore2' }));
    const result = await h.service.issueCode({ accountId: 'wx1' });
    assert.equal(result.code, 'WX-CODE-1');
    assert.equal(result.platform, 'wx');
    assert.equal(result.provider, 'appstore2');
    assert.equal(result.accountId, 'wx1');
    assert.equal(h.calls.issue.length, 1);
    assert.equal(h.calls.issue[0].appId, TARGET_APP_ID);
    assert.equal(h.calls.issue[0].record.loginBuffer, 'login-buffer-secret');
    assert.equal(h.calls.refreshOAuth.length, 0);
    assert.equal(h.calls.refreshLogin.length, 0);
});

test('wx appstore2 near expiry rolls token only, persists rotation and keeps refreshed credential', async t => {
    const baseNow = 1_800_000_000_000;
    const h = createHarness(t, { now: baseNow });
    h.dataStore.upsert({ id: 'wx1', name: '微信大号', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore2', expiresAt: baseNow + 4 * 60_000, observedAt: baseNow }));
    const result = await h.service.issueCode({ accountId: 'wx1' });
    assert.equal(result.code, 'WX-CODE-1');
    assert.equal(h.calls.refreshOAuth.length, 1);
    assert.equal(h.calls.refreshLogin.length, 0);
    const saved = h.wxStore.get('wx1');
    assert.equal(saved.refreshToken, 'refresh-token-new');
    assert.equal(saved.accessToken, 'access-token-new');
    assert.equal(saved.expiresAt, baseNow + 7200_000);
    assert.equal(h.calls.issue.at(-1).record.loginBuffer, 'login-buffer-secret');
});

test('wx non-appstore channel refreshes full credential and persists rotated checkpoint on login_buffer failure', async t => {
    const baseNow = 1_800_000_000_000;
    const h = createHarness(t, {
        now: baseNow,
        wxLogin: {
            async issueCode() { return 'WX-CODE-2'; },
            async refreshOAuthToken() { throw new Error('should not use refreshOAuthToken'); },
            async refreshLoginBuffer(record, refreshOptions) {
                h.calls.refreshLogin.push({ record: { ...record } });
                const checkpoint = { ...record, refreshToken: 'rotated-rt', accessToken: 'rotated-at', observedAt: baseNow + 1 };
                await refreshOptions?.onCredentialsRefreshed?.({ ...checkpoint, rotated: true });
                const error = Object.assign(new Error('login_buffer stage failed'), { rotatedCredential: { ...checkpoint, rotated: true } });
                throw error;
            },
        },
    });
    h.dataStore.upsert({ id: 'wx1', name: '微信小号', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore', expiresAt: baseNow + 60_000, observedAt: baseNow }));
    const result = await h.service.issueCode({ accountId: 'wx1' });
    assert.equal(result.code, 'WX-CODE-2');
    assert.equal(h.calls.refreshLogin.length, 1);
    // 续期只失败在 login_buffer 阶段时，仍保留已滚动的 refresh token，并继续用旧 loginBuffer 换码。
    const saved = h.wxStore.get('wx1');
    assert.equal(saved.refreshToken, 'rotated-rt');
    assert.equal(saved.accessToken, 'rotated-at');
    assert.equal(saved.loginBuffer, 'login-buffer-secret');
});

test('wx definitive refresh failure blocks account and later issueCode requires rescan', async t => {
    const baseNow = 1_800_000_000_000;
    const h = createHarness(t, {
        now: baseNow,
        wxLogin: {
            async issueCode() { return 'unused'; },
            async refreshOAuthToken() {
                throw Object.assign(new Error('微信凭据授权已失效，需要重新扫码'), { wxCode: 40030 });
            },
            async refreshLoginBuffer() { throw new Error('unused'); },
        },
    });
    h.dataStore.upsert({ id: 'wx1', name: '微信', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore2', expiresAt: baseNow + 1000, observedAt: baseNow }));
    await assert.rejects(h.service.issueCode({ accountId: 'wx1' }), /授权已失效|续期失败/);
    assert.equal(h.wxStore.isBlocked('wx1'), true);
    const status = h.service.listStatus().accounts[0];
    assert.equal(status.blocked, true);
    await assert.rejects(h.service.issueCode({ accountId: 'wx1' }), /需要重新扫码/);
});

test('background refresh only touches due wx accounts and backs off after failures', async t => {
    const baseNow = 1_800_000_000_000;
    const h = createHarness(t, { now: baseNow });
    h.dataStore.upsert({ id: 'wx1', name: 'A', platform: 'wx' });
    h.dataStore.upsert({ id: 'wx2', name: 'B', platform: 'wx' });
    h.dataStore.upsert({ id: 'qq1', name: 'Q', platform: 'qq', uin: '123456789', qq: { endpoint: 'http://127.0.0.1:3000/plugin/api' } });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore2', expiresAt: baseNow + 4 * 60_000, observedAt: baseNow }));
    h.wxStore.set('wx2', wxCredential({ provider: 'appstore2', expiresAt: baseNow + 2 * 60 * 60_000, observedAt: baseNow }));
    const results = await h.service.tickRefresh(baseNow);
    assert.deepEqual(results.map(item => item.accountId), ['wx1']);
    assert.equal(h.calls.refreshOAuth.length, 1);
    // 未到期的 wx2 不应续期。
    assert.equal(h.calls.refreshOAuth.length, 1);
});

test('wx failure backoff prevents hammering during overdue tick', async t => {
    const baseNow = 1_800_000_000_000;
    let attempts = 0;
    const h = createHarness(t, {
        now: baseNow,
        wxLogin: {
            async issueCode() { return 'x'; },
            async refreshOAuthToken() { attempts += 1; throw new Error('network down'); },
            async refreshLoginBuffer() { throw new Error('unused'); },
        },
    });
    h.dataStore.upsert({ id: 'wx1', name: 'A', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential({ provider: 'appstore2', expiresAt: baseNow - 1000, observedAt: baseNow - 1000 }));
    const first = await h.service.tickRefresh(baseNow);
    assert.equal(first[0].ok, false);
    const second = await h.service.tickRefresh(baseNow + 1000);
    assert.deepEqual(second, []);
    assert.equal(attempts, 1);
});

test('qq issueCode calls NapCat plugin with bearer/signature headers and rejects uid mismatch', async t => {
    const h = createHarness(t);
    h.dataStore.upsert({
        id: 'qq1', name: 'QQ大号', platform: 'qq', uin: '123456789',
        qq: { endpoint: 'http://127.0.0.1:3000/plugin/qq-miniapp-openauth/api', token: 'plugin-token', signature: 'sig', path: '/miniapp' },
    });
    const result = await h.service.issueCode({ accountId: 'qq1' });
    assert.equal(result.code, 'QQ-CODE-1');
    assert.equal(result.platform, 'qq');
    assert.equal(result.provider, 'napcat');
    assert.equal(h.calls.post.length, 1);
    const call = h.calls.post[0];
    assert.equal(call.url, 'http://127.0.0.1:3000/plugin/qq-miniapp-openauth/api/miniapp');
    assert.deepEqual(call.body, { appId: '1112386029', taskId: '', uin: '123456789' });
    assert.equal(call.config.headers.Authorization, 'Bearer plugin-token');
    assert.equal(call.config.headers['X-API-Signature'], 'sig');

    const mismatch = createHarness(t, {
        post: async () => ({ status: 200, data: { ok: true, code: 'WRONG', uin: '987654321' } }),
    });
    mismatch.dataStore.upsert({ id: 'qq1', name: 'QQ', platform: 'qq', uin: '123456789', qq: { endpoint: 'http://127.0.0.1:3000/api' } });
    await assert.rejects(mismatch.service.issueCode({ accountId: 'qq1' }), error => error.code === 'QQ_UIN_MISMATCH');

    const failed = createHarness(t, {
        post: async () => ({ status: 200, data: { ok: false, error: 'NodeMiscService not ready' } }),
    });
    failed.dataStore.upsert({ id: 'qq1', name: 'QQ', platform: 'qq', uin: '123456789', qq: { endpoint: 'http://127.0.0.1:3000/api' } });
    await assert.rejects(failed.service.issueCode({ accountId: 'qq1' }), error => error.code === 'QQ_CODE_FAILED');
});

test('account resolution supports id, platform/name/uin fallback and reports ambiguity without leaking secrets', async t => {
    const h = createHarness(t);
    h.dataStore.upsert({ id: 'wx1', name: '微信A', platform: 'wx' });
    h.dataStore.upsert({ id: 'wx2', name: '微信A', platform: 'wx' });
    h.dataStore.upsert({ id: 'qq1', name: 'QQ', platform: 'qq', uin: '123456789', qq: { endpoint: 'http://127.0.0.1:3000/api', token: 'qq-secret' } });
    h.wxStore.set('wx1', wxCredential());
    assert.equal(h.service.resolveAccount({ accountId: 'wx1' }).id, 'wx1');
    assert.equal(h.service.resolveAccount({ platform: 'qq', uin: '123456789' }).id, 'qq1');
    assert.equal(h.service.resolveAccount({ platform: 'wx', name: '微信A', uin: 'nomatch' }), null);
    await assert.rejects(h.service.issueCode({ platform: 'wx', name: '微信A' }), error => error.code === 'AMBIGUOUS_ACCOUNT');
    await assert.rejects(h.service.issueCode({ accountId: 'missing' }), error => error.code === 'ACCOUNT_NOT_FOUND');
    const statusText = JSON.stringify(h.service.listStatus());
    for (const secret of ['login-buffer-secret', 'refresh-token-secret', 'access-token-secret', 'qq-secret', 'plugin-token', 'openid-1234567890']) {
        assert.equal(statusText.includes(secret), false, `status 不应泄露 ${secret}`);
    }
    assert.equal(statusText.includes('123456789'), false, 'QQ 号在状态中应脱敏');
    assert.match(statusText, /openid-1\*\*\*|openid\*\*\*|oid-1\*\*\*|oid\*\*\*/);
});

test('http server enforces optional bearer token, returns code and never exposes credentials', async t => {
    const h = createHarness(t);
    h.dataStore.upsert({ id: 'wx1', name: '微信', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential());
    const server = createKeeperHttpServer(h.service, { token: 'keeper-token' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const auth = { Authorization: 'Bearer keeper-token' };

    const health = await fetch(`${base}/health`).then(res => res.json());
    assert.equal(health.ok, true);
    const unauthorized = await fetch(`${base}/status`);
    assert.equal(unauthorized.status, 401);
    const status = await fetch(`${base}/status`, { headers: auth }).then(res => res.json());
    assert.equal(status.ok, true);
    assert.equal(status.data.accounts.length, 1);
    assert.equal(JSON.stringify(status).includes('login-buffer-secret'), false);

    const codeResponse = await fetch(`${base}/code`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'wx1' }),
    });
    const codePayload = await codeResponse.json();
    assert.equal(codePayload.ok, true);
    assert.equal(codePayload.data.code, 'WX-CODE-1');

    const notFound = await fetch(`${base}/code`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'missing' }),
    });
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.json()).code, 'ACCOUNT_NOT_FOUND');
});

test('account startup prefers keeper code for qq and wx, bypasses on freshCode, and falls back on not bound', async t => {
    const accounts = [
        { id: 'wx1', name: '微信', code: 'old-wx-code', platform: 'wx' },
        { id: 'qq1', name: 'QQ', code: 'old-qq-code', platform: 'qq', uin: '123456789' },
        { id: 'wx-unbound', name: '微信未绑定', code: 'old-unbound', platform: 'wx' },
    ];
    const refreshed = [];
    const started = [];
    const logs = [];
    const startup = createAccountStartupService({
        store: { getAccounts: () => ({ accounts: accounts.map(item => ({ ...item })) }) },
        credentialStore: {
            describe: () => ({ bound: true, blocked: false, credentialReady: true }),
        },
        refreshCodeForStartup: async id => {
            refreshed.push(id);
            return { ...accounts.find(item => item.id === id), code: `local-refresh-${id}` };
        },
        fetchKeeperCode: async account => {
            if (account.id === 'qq1') return { ok: true, code: 'keeper-qq-code', platform: 'qq' };
            if (account.id === 'wx1') return { ok: true, code: 'keeper-wx-code', platform: 'wx' };
            return { ok: false, skipped: true, error: '未绑定' };
        },
        startWorker: account => { started.push(account); return true; },
        log: (tag, msg) => logs.push({ tag, msg }),
        addAccountLog: (action, msg) => logs.push({ action, msg }),
        concurrency: 1,
    });

    const wxPrepared = await startup.prepareAccountForStart('wx1');
    assert.equal(wxPrepared.code, 'keeper-wx-code');
    const qqPrepared = await startup.prepareAccountForStart('qq1');
    assert.equal(qqPrepared.code, 'keeper-qq-code');
    assert.deepEqual(refreshed, []);

    const fresh = await startup.prepareAccountForStart('wx1', { freshCode: true });
    assert.equal(fresh.code, 'old-wx-code');
    assert.deepEqual(refreshed, []);

    const fallback = await startup.prepareAccountForStart('wx-unbound');
    assert.equal(fallback.code, 'local-refresh-wx-unbound');
    assert.deepEqual(refreshed, ['wx-unbound']);
    assert.equal(logs.some(entry => entry.action === 'keeper_code_fetch'), true);
});

test('account startup throws keeper failure instead of silently using stale code', async t => {
    const startup = createAccountStartupService({
        store: { getAccounts: () => ({ accounts: [{ id: 'qq1', name: 'QQ', code: 'stale', platform: 'qq', uin: '123456789' }] }) },
        credentialStore: { describe: () => ({ bound: false }) },
        refreshCodeForStartup: async () => null,
        fetchKeeperCode: async () => ({ ok: false, error: 'QQ 取码失败：NodeMiscService not ready' }),
        startWorker: () => true,
    });
    await assert.rejects(startup.prepareAccountForStart('qq1'), /code-keeper.*QQ 取码失败/);
});

test('core client fetches keeper code over http and treats unbound account as skipped', async t => {
    const h = createHarness(t);
    h.dataStore.upsert({ id: 'wx1', name: '微信', platform: 'wx' });
    h.wxStore.set('wx1', wxCredential());
    const server = createKeeperHttpServer(h.service, { token: 'client-token' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const oldUrl = process.env.FARM_CODE_KEEPER_URL;
    const oldToken = process.env.FARM_CODE_KEEPER_TOKEN;
    t.after(() => {
        if (oldUrl === undefined) delete process.env.FARM_CODE_KEEPER_URL; else process.env.FARM_CODE_KEEPER_URL = oldUrl;
        if (oldToken === undefined) delete process.env.FARM_CODE_KEEPER_TOKEN; else process.env.FARM_CODE_KEEPER_TOKEN = oldToken;
    });
    process.env.FARM_CODE_KEEPER_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.FARM_CODE_KEEPER_TOKEN = 'client-token';
    const result = await fetchCodeFromKeeper({ id: 'wx1', name: '微信', platform: 'wechat', uin: '' });
    assert.equal(result.ok, true);
    assert.equal(result.code, 'WX-CODE-1');
    const missing = await fetchCodeFromKeeper({ id: 'missing', platform: 'wx' });
    assert.equal(missing.skipped, true);
});

test('createKeeperService rejects missing data store and invalid bind data', () => {
    assert.throws(() => createKeeperService({}), /dataStore/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-keeper-store-'));
    try {
        const store = createKeeperDataStore(dir);
        assert.throws(() => store.upsert({ name: 'no-id' }), /id/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('code-keeper 相关文件与脚本契约存在', () => {
    const root = path.resolve(__dirname, '../..');
    const files = [
        'core/src/code-keeper/index.ts',
        'core/src/code-keeper/store.ts',
        'core/src/code-keeper/service.ts',
        'core/src/code-keeper/server.ts',
        'core/src/services/code-keeper-client.ts',
        'core/src/runtime/account-startup.ts',
        'core/src/runtime/wx-kickout-recovery.ts',
        'core/package.json',
        'package.json',
        'docs/code-keeper.md',
        'docs/README.md',
        'README.md',
        'keeper.ps1',
        'napcat-accounts.example.json',
        'docs/login-runbook.md',
    ];
    for (const file of files) assert.equal(fs.existsSync(path.join(root, file)), true, `缺少 ${file}`);
    const keeperBat = fs.readFileSync(path.join(root, 'keeper.bat'), 'utf8');
    assert.match(keeperBat, /keeper\.ps1/);
    assert.match(keeperBat, /menu/);
    assert.match(keeperBat, /%~1/);
    assert.equal(fs.existsSync(path.join(root, 'start.sh')), false, 'start.sh 已合并进 keeper.ps1');
    assert.equal(fs.existsSync(path.join(root, 'stop.sh')), false, 'stop.sh 已合并进 keeper.ps1');
    assert.equal(fs.existsSync(path.join(root, 'start.bat')), false, 'start.bat 已合并进 keeper.ps1');
    assert.equal(fs.existsSync(path.join(root, 'stop.bat')), false, 'stop.bat 已合并进 keeper.ps1');
    const startup = fs.readFileSync(path.join(root, 'core/src/runtime/account-startup.ts'), 'utf8');
    assert.match(startup, /fetchKeeperCode/);
    const recovery = fs.readFileSync(path.join(root, 'core/src/runtime/wx-kickout-recovery.ts'), 'utf8');
    assert.match(recovery, /externallyManagedByKeeper/);
    assert.match(recovery, /FARM_CODE_KEEPER_URL/);
    const corePackage = JSON.parse(fs.readFileSync(path.join(root, 'core/package.json'), 'utf8'));
    assert.ok(corePackage.scripts['code-keeper']);
    assert.ok(corePackage.scripts['dev:code-keeper']);
    const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(rootPackage.scripts['code-keeper']);
    const doc = fs.readFileSync(path.join(root, 'docs/code-keeper.md'), 'utf8');
    assert.match(doc, /FARM_CODE_KEEPER_URL/);
    assert.match(doc, /qq-miniapp-openauth/);
    assert.match(fs.readFileSync(path.join(root, 'docs/README.md'), 'utf8'), /code-keeper\.md/);
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /docs\/code-keeper\.md/);
    const keeperPs1 = fs.readFileSync(path.join(root, 'keeper.ps1'), 'utf8');
    assert.match(keeperPs1, /function Start-KeeperService/);
    assert.match(keeperPs1, /function Start-BotService/);
    assert.match(keeperPs1, /function Stop-ManagedService/);
    assert.match(keeperPs1, /api\/game-version/);
    assert.match(keeperPs1, /function Show-Menu/);
    assert.match(keeperPs1, /function Invoke-ForcedBuild/);
    assert.match(keeperPs1, /function Invoke-NapCatAction/);
    assert.match(keeperPs1, /napcat-accounts\.json/);
    // 统一端口：面板 6060 / code-keeper 6001 / session-host 6002
    assert.match(keeperPs1, /\$KeeperPort = 6001/);
    assert.match(keeperPs1, /\$HostPort = 6002/);
    assert.match(keeperPs1, /\$BotPort = 6060/);
    assert.match(fs.readFileSync(path.join(root, 'core/src/controllers/admin/index.ts'), 'utf8'), /adminPort \|\| 6060/);
    assert.match(fs.readFileSync(path.join(root, 'core/src/code-keeper/index.ts'), 'utf8'), /DEFAULT_PORT = 6001/);
    assert.match(fs.readFileSync(path.join(root, 'core/src/session-host/index.ts'), 'utf8'), /DEFAULT_PORT = 6002/);
    assert.match(fs.readFileSync(path.join(root, 'web/vite.config.ts'), 'utf8'), /localhost:6060/);
    const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
    assert.match(compose, /PORT:-6060/);
    assert.match(compose, /ADMIN_PORT=6060/);
    const napcatExample = JSON.parse(fs.readFileSync(path.join(root, 'napcat-accounts.example.json'), 'utf8'));
    assert.ok(Array.isArray(napcatExample.accounts) && napcatExample.accounts.length >= 1);
    assert.match(doc, /keeper\.ps1 start all/);
    const runbook = fs.readFileSync(path.join(root, 'docs/login-runbook.md'), 'utf8');
    assert.match(runbook, /napcat-accounts\.json/);
    assert.match(runbook, /bind-wx/);
    assert.match(runbook, /6060/);
    assert.match(fs.readFileSync(path.join(root, 'docs/README.md'), 'utf8'), /login-runbook\.md/);
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /docs\/login-runbook\.md/);
    assert.match(keeperPs1, /function Invoke-WatchLoop/);
    assert.match(keeperPs1, /'watchloop'/);
    assert.match(keeperPs1, /QQFarmKeeperAutostart/);
    assert.match(keeperPs1, /function Invoke-AutostartAction/);
    assert.match(keeperPs1, /\$SubAction -eq 'init'/);
    assert.match(keeperPs1, /fanstudio2077\/napcat-docker/);
    assert.match(keeperPs1, /NAPCAT_BASE_IMAGE/);
    assert.match(keeperPs1, /qqfarm-napcat-base/);
    const probe = fs.readFileSync(path.join(root, 'tools/napcat-mirror-probe.sh'), 'utf8');
    assert.equal(fs.existsSync(path.join(root, 'tools/napcat-oci-pull.sh')), true);
    assert.match(fs.readFileSync(path.join(root, 'tools/napcat-oci-pull.sh'), 'utf8'), /manifest\.json/);
    assert.match(keeperPs1, /napcat-oci-pull\.sh/);
    assert.match(keeperPs1, /dockerproxy\.net\/fanstudio2077/);
    const entry = fs.readFileSync(path.join(root, 'napcat/docker-entrypoint.sh'), 'utf8');
    assert.match(entry, /qq-miniapp-openauth/);
    assert.match(entry, /plugins\.json/);
    assert.match(probe, /fanstudio2077\/napcat-docker/);
    assert.match(probe, /registry-1\.docker\.io/);
    const napcatExample2 = JSON.parse(fs.readFileSync(path.join(root, 'napcat-accounts.example.json'), 'utf8'));
    assert.equal(napcatExample2.baseImage, 'fanstudio2077/napcat-docker:latest');
    assert.match(runbook, /keeper\.ps1 watch start/);
    assert.match(runbook, /autostart install/);
    const cleanScript = fs.readFileSync(path.join(root, 'clean.sh'), 'utf8');
    assert.match(cleanScript, /qq-farm-bot-ui/);
    assert.doesNotMatch(cleanScript, /stop\.sh/, 'clean.sh 不应再依赖已移除的 stop.sh');
    assert.match(cleanScript, /app_dev\.pid/);
});

test('设置 FARM_CODE_KEEPER_URL 后 core 停用本地微信续期与掉线自动连回', async () => {
    const { createWxKickoutRecoveryService } = require('../dist/runtime/wx-kickout-recovery');
    const previous = process.env.FARM_CODE_KEEPER_URL;
    process.env.FARM_CODE_KEEPER_URL = 'http://127.0.0.1:6001';
    let service = null;
    try {
        service = createWxKickoutRecoveryService({
            store: {
                getAccounts: () => ({ accounts: [{ id: 'wx1', name: '微信', platform: 'wx', autoStart: true }] }),
                getLoginSettings: () => ({ wxKickoutRelogin: { enabled: true } }),
            },
            credentialStore: {
                listAccountIds: () => ['wx1'],
                get: () => ({ loginBuffer: 'buffer', refreshToken: 'refresh', provider: 'appstore2', expiresAt: Date.now() + 3600_000 }),
                describe: () => ({ bound: true, blocked: false, credentialReady: true }),
            },
            startWorker: () => true,
            isAccountRunning: () => true,
            issueCode: async () => 'never',
            refreshLoginBuffer: async () => { throw new Error('本地不应续期'); },
            refreshOAuthToken: async () => { throw new Error('本地不应续期'); },
            log: () => {},
            addAccountLog: () => {},
        });
        assert.equal(service.rescheduleAll(), 0);
        assert.equal(service.onTerminalEvent('wx1', 'kickout', {}), false);
        assert.equal(await service.refreshAccountCode('wx1'), false);
        assert.equal(service.getStatus('wx1').nextRunAt, 0);
    } finally {
        service?.shutdown?.();
        if (previous === undefined) delete process.env.FARM_CODE_KEEPER_URL;
        else process.env.FARM_CODE_KEEPER_URL = previous;
    }
});

test('code-keeper 不可达时按 networkError 回退本地启动，不阻断 QQ 手动 Code 登录', async t => {
    process.env.FARM_CODE_KEEPER_URL = 'http://127.0.0.1:1';
    t.after(() => { delete process.env.FARM_CODE_KEEPER_URL; });
    const direct = await fetchCodeFromKeeper({ id: 'qq1', name: 'QQ', platform: 'qq' });
    assert.equal(direct.ok, false);
    assert.equal(direct.networkError, true);
    const logs = [];
    const startup = createAccountStartupService({
        store: { getAccounts: () => ({ accounts: [{ id: 'qq1', name: 'QQ', code: 'manual-fresh-code', platform: 'qq', uin: '123456789' }] }) },
        credentialStore: { describe: () => ({ bound: false }) },
        refreshCodeForStartup: async () => null,
        fetchKeeperCode: fetchCodeFromKeeper,
        startWorker: () => true,
        log: (tag, msg) => logs.push({ tag, msg }),
        addAccountLog: (action, msg) => logs.push({ action, msg }),
    });
    const prepared = await startup.prepareAccountForStart('qq1');
    assert.equal(prepared.code, 'manual-fresh-code');
    assert.equal(logs.some(entry => entry.action === 'keeper_code_fetch_unavailable'), true);
});
