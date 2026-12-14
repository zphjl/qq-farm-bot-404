const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createFrameDumper, MAX_FRAMES_PER_SESSION } = require('../dist/capture/frame-dumper');

/**
 * 抓包帧落盘的行为约束。
 *
 * 背景：抓包服务原本只把 WebSocket 消息喂给好友 GID 提取器，不保留原始帧，
 * 导致排查未知协议（宠物游历服务名）时没有原始数据可用。这里锁定三个不变量：
 *   1. 每条消息写成一个 <序号>.bin，序号补零保证文件名排序即时间顺序；
 *   2. 会话 ID 里的路径分隔符被替换，不能穿越出帧目录；
 *   3. 超过上限后停止写盘，但只告警一次，不刷日志。
 *
 * 覆盖文件（写成仓库相对路径，供 current-change-coverage 静态校验）：
 *   core/src/capture/frame-dumper.js
 *   core/src/capture/index.js
 *   core/src/capture/mitm-proxy.js
 *   core/capture-server.js
 */
function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-frame-dumper-'));
}

test('每条消息按序号落盘，文件名排序即时间顺序', () => {
    const dataDir = makeTempDir();
    try {
        const dumper = createFrameDumper({ dataDir });
        dumper.save('s1', Buffer.from([1, 2, 3]));
        dumper.save('s1', Buffer.from([4, 5]));

        const dir = path.join(dataDir, 'capture', 'frames', 's1');
        const names = fs.readdirSync(dir).sort();
        assert.deepEqual(names, ['000001.bin', '000002.bin']);
        assert.deepEqual([...fs.readFileSync(path.join(dir, '000001.bin'))], [1, 2, 3]);
        assert.deepEqual([...fs.readFileSync(path.join(dir, '000002.bin'))], [4, 5]);
        assert.deepEqual(dumper.stat('s1'), { dir, count: 2 });
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('会话 ID 中的路径分隔符被替换，不能写出帧目录', () => {
    const dataDir = makeTempDir();
    try {
        const dumper = createFrameDumper({ dataDir });
        dumper.save('../../evil', Buffer.from([9]));
        const framesRoot = path.join(dataDir, 'capture', 'frames');
        // 只应在 frames 下生成一个被清洗过的目录，不能跑到 dataDir 之外
        const entries = fs.readdirSync(framesRoot);
        assert.equal(entries.length, 1);
        assert.ok(!entries[0].includes('..'), `目录名不能含 ..，实际: ${entries[0]}`);
        assert.ok(!entries[0].includes('/') && !entries[0].includes('\\'), `目录名不能含路径分隔符，实际: ${entries[0]}`);
        assert.ok(fs.existsSync(path.join(framesRoot, entries[0], '000001.bin')));
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('超过帧数上限后停止写盘，且只告警一次', () => {
    const dataDir = makeTempDir();
    try {
        const warns = [];
        const dumper = createFrameDumper({ dataDir, log: (level, message) => { if (level === 'warn') warns.push(message); } });
        // 直接写到上限 + 2，验证边界；用空 Buffer 之外的极小负载控制耗时
        for (let i = 0; i < MAX_FRAMES_PER_SESSION + 2; i += 1) {
            dumper.save('big', Buffer.from([1]));
        }
        const dir = path.join(dataDir, 'capture', 'frames', 'big');
        assert.equal(fs.readdirSync(dir).length, MAX_FRAMES_PER_SESSION);
        assert.equal(warns.filter(m => m.includes('已达上限')).length, 1, '上限告警必须只出现一次');
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('空消息与非 Buffer 输入被忽略，不产生文件', () => {
    const dataDir = makeTempDir();
    try {
        const dumper = createFrameDumper({ dataDir });
        dumper.save('s1', Buffer.alloc(0));
        dumper.save('s1', null);
        dumper.save('s1', 'not-a-buffer');
        // 没有有效消息时连目录都不应创建
        assert.equal(fs.existsSync(path.join(dataDir, 'capture', 'frames', 's1')), false);
        assert.deepEqual(dumper.stat('s1'), { dir: '', count: 0 });
    } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('缺少 dataDir 时不创建 dumper，避免误写到进程工作目录', () => {
    assert.equal(createFrameDumper({}), null);
    assert.equal(createFrameDumper({ dataDir: '' }), null);
});

test('抓包服务把 frameDumper 接入 mitm 代理与启动返回值', () => {
    const root = path.resolve(__dirname, '..');
    const indexSource = fs.readFileSync(path.join(root, 'src/capture/index.js'), 'utf8');
    assert.match(indexSource, /createFrameDumper\(\{ dataDir, log \}\)/, '核心必须创建 frameDumper');
    assert.match(indexSource, /createMitmProxyManager\(\{[^}]*frameDumper/, '代理管理器必须收到 frameDumper');
    assert.match(indexSource, /frameDumper: core\.frameDumper/, '启动返回值必须暴露 frameDumper');

    const proxySource = fs.readFileSync(path.join(root, 'src/capture/mitm-proxy.js'), 'utf8');
    assert.match(proxySource, /frameDumper\.save\(session\.id, message\)/, '收到 WebSocket 消息时必须落盘');
    // 帧落盘不能依赖好友提取器：提取器缺失时仍要挂解析器
    assert.match(proxySource, /parsed\.isUpgrade && \(friendExtractor \|\| frameDumper\)/, '仅需落盘时也要挂 WS 解析器');
    assert.match(proxySource, /if \(!friendExtractor\) return;/, '提取器缺失时不能调用它');

    // CLI 入口必须在启动时把帧目录打印出来，否则用户抓完不知道去哪取文件
    const cliSource = fs.readFileSync(path.join(root, 'capture-server.js'), 'utf8');
    assert.match(cliSource, /dataDir/, 'CLI 必须从启动结果取 dataDir');
    assert.match(cliSource, /帧落盘目录/, 'CLI 必须提示帧落盘目录');
    assert.match(cliSource, /capture', 'frames'/, 'CLI 打印的路径必须指向 frames 目录');
});
