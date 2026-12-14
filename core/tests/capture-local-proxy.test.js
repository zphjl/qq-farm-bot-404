const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
    buildPacScript,
    getBackupPath,
    isSupported,
} = require('../dist/capture/system-proxy');
const {
    DEFAULT_PAC_PATTERNS,
    PAC_PATH,
    createLocalProxyManager,
} = require('../dist/capture/local-proxy');

/**
 * 本机代理（PAC）模式的行为约束。
 *
 * 背景：抓包原本只能靠手机 Wi-Fi 手动填代理。本机模式把系统 PAC 指向本地脚本，
 * 只转发农场域名。这块代码会改系统设置，所以不变量必须锁死：
 *   1. PAC 只对农场域名返回 PROXY，其余一律 DIRECT；
 *   2. 非法端口/域名直接报错，不能把坏脚本写进系统；
 *   3. 未启用时 disable 也必须能清理残留注册表值；
 *   4. 非 Windows 平台必须明确拒绝，不能静默失败。
 *
 * 覆盖文件（写成仓库相对路径，供 current-change-coverage 静态校验）：
 *   core/src/capture/system-proxy.js
 *   core/src/capture/local-proxy.js
 *   core/src/capture/config.js
 *   core/src/capture/index.js
 *   core/src/capture/api-server.js
 */
function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-pac-'));
}

test('PAC 只对农场域名返回 PROXY，其余走 DIRECT', () => {
    const script = buildPacScript({
        proxyHost: '127.0.0.1',
        proxyPort: 18000,
        patterns: ['*.nqf.qq.com', 'q.qq.com'],
    });
    assert.match(script, /var PROXY = "PROXY 127\.0\.0\.1:18000; DIRECT";/);
    // 通配域名必须同时匹配裸域与子域
    assert.match(script, /host === "nqf\.qq\.com"/);
    assert.match(script, /dnsDomainIs\(host, "\.nqf\.qq\.com"\)/);
    assert.match(script, /host === "q\.qq\.com"/);
    // 默认分支必须直连，不能兜底走代理
    assert.match(script, /return DIRECT;/);
    assert.equal((script.match(/return PROXY;/g) || []).length, 2);
});

test('PAC 端口非法或域名含非法字符时直接报错', () => {
    assert.throws(() => buildPacScript({ proxyPort: 0 }), /PAC 代理端口无效/);
    assert.throws(() => buildPacScript({ proxyPort: 70000 }), /PAC 代理端口无效/);
    assert.throws(() => buildPacScript({ proxyPort: 'abc' }), /PAC 代理端口无效/);

    // 注入尝试：含引号、分号、括号的域名必须被过滤掉，不能进入脚本
    const script = buildPacScript({
        proxyPort: 18000,
        patterns: ['evil";alert(1);//', 'ok.example.com'],
    });
    assert.doesNotMatch(script, /alert/);
    assert.match(script, /host === "ok\.example\.com"/);
});

test('默认 PAC 域名覆盖农场网关与登录页', () => {
    assert.ok(DEFAULT_PAC_PATTERNS.includes('*.nqf.qq.com'));
    assert.ok(DEFAULT_PAC_PATTERNS.includes('q.qq.com'));
    assert.equal(PAC_PATH, '/proxy.pac');
});

test('未启用时 disable 也能清理残留，且不抛异常', async () => {
    const dataDir = makeTempDir();
    try {
        const manager = createLocalProxyManager({ config: { proxyPortFrom: 18000, pacPort: 18099 }, dataDir });
        // 从未 enable 过，disable 必须安全返回而不是崩
        const result = await manager.disable();
        assert.equal(typeof result.restored, 'boolean');
        assert.equal(manager.snapshot().enabled, false);
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('非 Windows 平台启用时报错，快照标记 supported=false', async () => {
    const dataDir = makeTempDir();
    try {
        const manager = createLocalProxyManager({ config: { proxyPortFrom: 18000, pacPort: 18099 }, dataDir });
        if (!isSupported()) {
            await assert.rejects(() => manager.enable(), /仅支持 Windows/);
            assert.equal(manager.snapshot().supported, false);
        } else {
            // Windows 上不实际改系统代理，只验证快照形状
            assert.equal(manager.snapshot().supported, true);
        }
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('备份文件固定在数据目录的 capture 子目录', () => {
    const dataDir = path.join('C:', 'tmp', 'farm-data');
    assert.equal(getBackupPath(dataDir), path.join(dataDir, 'capture', 'system-proxy-backup.json'));
});

test('抓包配置带默认 PAC 端口与域名，且可被环境变量覆盖', () => {
    const { DEFAULT_CONFIG, applyEnvOverrides, normalizeConfig } = require('../dist/capture/config');
    assert.equal(DEFAULT_CONFIG.pacPort, 18001);
    assert.ok(Array.isArray(DEFAULT_CONFIG.pacPatterns) && DEFAULT_CONFIG.pacPatterns.length > 0);

    const normalized = normalizeConfig({});
    assert.equal(normalized.pacPort, 18001);
    assert.deepEqual(normalized.pacPatterns, [...DEFAULT_CONFIG.pacPatterns]);

    const original = { ...process.env };
    try {
        process.env.CAPTURE_PAC_PORT = '18123';
        process.env.CAPTURE_PAC_PATTERNS = '*.nqf.qq.com,extra.example.com';
        const overridden = applyEnvOverrides(normalized);
        assert.equal(overridden.pacPort, 18123);
        assert.deepEqual(overridden.pacPatterns, ['*.nqf.qq.com', 'extra.example.com']);
    } finally {
        for (const key of ['CAPTURE_PAC_PORT', 'CAPTURE_PAC_PATTERNS']) delete process.env[key];
        Object.assign(process.env, original);
    }
});

test('抓包核心与 API 都把 localProxy 接了出来', () => {
    const root = path.resolve(__dirname, '..');
    const indexSource = fs.readFileSync(path.join(root, 'src/capture/index.js'), 'utf8');
    assert.match(indexSource, /createLocalProxyManager/, '核心必须创建 localProxy');
    assert.match(indexSource, /localProxy,/, '核心返回值必须暴露 localProxy');
    // stop() 必须恢复系统代理，否则用户断网找不到原因
    assert.match(indexSource, /localProxy\.disable\(\)/, 'stop 必须恢复系统代理');

    const apiSource = fs.readFileSync(path.join(root, 'src/capture/api-server.js'), 'utf8');
    assert.match(apiSource, /'GET \/api\/local-proxy'/, 'API 必须有状态接口');
    assert.match(apiSource, /'POST \/api\/local-proxy\/enable'/, 'API 必须有启用接口');
    assert.match(apiSource, /'POST \/api\/local-proxy\/disable'/, 'API 必须有关闭接口');
});

test('进程退出时必须同步恢复系统代理', () => {
    const root = path.resolve(__dirname, '..');
    const sysSource = fs.readFileSync(path.join(root, 'src/capture/system-proxy.js'), 'utf8');
    // 异步链在 SIGINT/exit 时来不及跑完，必须提供同步版本
    assert.match(sysSource, /function restoreSystemProxySync/, '必须提供同步恢复函数');
    assert.match(sysSource, /execFileSync/, '同步恢复必须用 execFileSync');
    assert.match(sysSource, /restoreSystemProxySync,/, '同步恢复必须导出');

    const localSource = fs.readFileSync(path.join(root, 'src/capture/local-proxy.js'), 'utf8');
    assert.match(localSource, /bindExitHook/, '必须注册退出钩子');
    assert.match(localSource, /process\.once\('exit'/, 'exit 事件必须兜底恢复');
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        assert.ok(localSource.includes(signal), `必须处理 ${signal}`);
    }
});

test('读不到当前系统代理时拒绝写入，避免把用户配置备份成空', () => {
    const root = path.resolve(__dirname, '..');
    const sysSource = fs.readFileSync(path.join(root, 'src/capture/system-proxy.js'), 'utf8');
    // readAutoConfigUrl 必须区分「值不存在」与「读取失败」
    assert.match(sysSource, /ok:\s*true,\s*value:\s*''/, '值不存在应返回 ok:true');
    assert.match(sysSource, /ok:\s*false,\s*value:\s*''/, '读取失败应返回 ok:false');
    assert.match(sysSource, /if \(!read\.ok\) throw new Error/, '读失败时必须中止 apply');
    assert.match(sysSource, /if \(!read\.ok\) return \{ restored: false, reason: 'read-failed'/, '读失败时恢复必须放弃');
});

test('enable 有并发互斥，连点不会起两个 PAC 服务', () => {
    const root = path.resolve(__dirname, '..');
    const localSource = fs.readFileSync(path.join(root, 'src/capture/local-proxy.js'), 'utf8');
    assert.match(localSource, /let inflight = null/, '必须有 inflight 互斥变量');
    assert.match(localSource, /if \(inflight\) return inflight/, '并发调用必须复用同一个 Promise');
});
