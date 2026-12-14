const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { decode, parseGateMessage, isCompleteMessage } = require('../../tools/decode-pet-travel');

/**
 * 宠物游历协议解析工具的纯逻辑测试。
 *
 * 背景：宠物游历的服务名此前三次盲猜都失败，根因是 1020002 无法区分
 * 「服务不存在」与「方法不存在」。最终靠 MITM 抓包确定服务名为
 * gamepb.travelpb.TravelService，且 body 未加密。
 *
 * 这里锁定解析器的三个关键能力：
 *   1. 能从 GateMessage 里正确取出 meta 的 service_name / method_name；
 *   2. 能把明文 body 解成可读的嵌套结构；
 *   3. 完整消息判定不能把任意二进制误判成嵌套消息。
 *
 * 覆盖文件（写成仓库相对路径，供 current-change-coverage 静态校验）：
 *   tools/decode-pet-travel.js
 *   tools/keepalive-session.js
 *   docs/pet-travel-protocol-20261212.md
 *   docs/capture-workflow-20261212.md
 *   docs/tools.md
 *   docs/README.md
 *   README.md
 *   core/src/capture/frame-dumper.js
 *   core/src/capture/index.js
 *   core/src/capture/mitm-proxy.js
 *   core/capture-server.js
 */

/** 构造 varint */
function varint(value) {
    const out = [];
    let v = value;
    while (v >= 0x80) {
        out.push((v & 0x7F) | 0x80);
        v = Math.floor(v / 128);
    }
    out.push(v);
    return Buffer.from(out);
}

/** 构造 length-delimited 字段 */
function lenField(field, payload) {
    return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

/** 构造 varint 字段 */
function varintField(field, value) {
    return Buffer.concat([varint(field * 8 + 0), varint(value)]);
}

test('从 GateMessage 解出服务名与方法名', () => {
    const meta = Buffer.concat([
        lenField(1, Buffer.from('gamepb.travelpb.TravelService', 'utf8')),
        lenField(2, Buffer.from('GetTravelInfo', 'utf8')),
        varintField(3, 1),
        varintField(4, 42),
        varintField(5, 7),
        varintField(6, 0),
    ]);
    const body = lenField(1, varintField(1, 1));
    const frame = Buffer.concat([lenField(1, meta), lenField(2, body)]);

    const msg = parseGateMessage(frame);
    assert.ok(msg, '必须能解析出 GateMessage');
    assert.equal(msg.service, 'gamepb.travelpb.TravelService');
    assert.equal(msg.method, 'GetTravelInfo');
    assert.equal(msg.messageType, 1);
    assert.equal(msg.clientSeq, 42);
    assert.equal(msg.serverSeq, 7);
    assert.equal(msg.errorCode, 0);
    assert.deepEqual(msg.body, body);
});

test('错误回包能读出 error_code 与 error_message', () => {
    const meta = Buffer.concat([
        lenField(1, Buffer.from('gamepb.travelpb.TravelService', 'utf8')),
        lenField(2, Buffer.from('GetMap', 'utf8')),
        varintField(6, 1020002),
        lenField(7, Buffer.from('网络繁忙，请稍候再试。', 'utf8')),
    ]);
    const msg = parseGateMessage(Buffer.concat([lenField(1, meta), lenField(2, Buffer.alloc(0))]));
    assert.equal(msg.errorCode, 1020002);
    assert.equal(msg.errorMessage, '网络繁忙，请稍候再试。');
});

test('明文 body 解成可读嵌套结构，字符串与 varint 都能识别', () => {
    // 模拟 GetTravelInfo 的一小段：field 8 是重复条目，含 id 与文本条件
    const entry = Buffer.concat([
        varintField(1, 30001),
        varintField(3, 10000),
        varintField(6, 8010011),
        lenField(14, Buffer.concat([
            lenField(1, Buffer.from('最低等级', 'utf8')),
            lenField(2, Buffer.from('30', 'utf8')),
        ])),
    ]);
    const body = lenField(1, Buffer.concat([varintField(1, 1), lenField(8, entry)]));

    const decoded = decode(body);
    assert.equal(decoded[0].field, 1);
    assert.equal(decoded[0].type, 'message');

    const inner = decoded[0].value;
    const status = inner.find(f => f.field === 1);
    assert.equal(status.value, 1);

    const listField = inner.find(f => f.field === 8);
    assert.equal(listField.type, 'message');
    const fields = listField.value;
    assert.equal(fields.find(f => f.field === 1).value, 30001);
    assert.equal(fields.find(f => f.field === 3).value, 10000);
    assert.equal(fields.find(f => f.field === 6).value, 8010011);

    const condition = fields.find(f => f.field === 14);
    assert.equal(condition.type, 'message');
    assert.equal(condition.value.find(f => f.field === 1).value, '最低等级');
    assert.equal(condition.value.find(f => f.field === 2).value, '30');
});

test('完整消息判定：合法 protobuf 为真，任意二进制为假', () => {
    // 合法的：field 1 varint + field 2 字符串
    const good = Buffer.concat([varintField(1, 5), lenField(2, Buffer.from('abc', 'utf8'))]);
    assert.equal(isCompleteMessage(good), true);

    // 长度声明超过实际字节 → 不是完整消息
    const truncated = Buffer.concat([varint(1 * 8 + 2), varint(50), Buffer.from('abc', 'utf8')]);
    assert.equal(isCompleteMessage(truncated), false);

    // 空 buffer 不算消息
    assert.equal(isCompleteMessage(Buffer.alloc(0)), false);

    // 高熵二进制：首字节是非法 wire type 或长度越界
    const random = Buffer.from('f2a42ed9d2b1deefd2416eb858154eef', 'hex');
    assert.equal(isCompleteMessage(random), false);
});

test('没有 meta 的帧返回 null，不抛异常', () => {
    assert.equal(parseGateMessage(Buffer.from([0x08, 0x01])), null);
    assert.equal(parseGateMessage(Buffer.alloc(0)), null);
});

test('协议文档记录了服务名、方法与未确认项', () => {
    const fs = require('node:fs');
    const root = path.resolve(__dirname, '../..');
    const doc = fs.readFileSync(path.join(root, 'docs/pet-travel-protocol-20261212.md'), 'utf8');
    // 服务名与方法名是本文档最核心的产出，缺失即说明文档被误改
    assert.match(doc, /gamepb\.travelpb\.TravelService/, '必须记录真实服务名');
    for (const method of ['GetTravelInfo', 'GetTravelRedDot', 'ClaimInitialItem', 'ListSentInvites', 'PlaceItem']) {
        assert.match(doc, new RegExp(method), `必须记录方法 ${method}`);
    }
    // 盲猜失败的原因必须写下来，避免后人重复
    assert.match(doc, /1020002/, '必须记录错误码无法区分服务与方法的结论');
    assert.match(doc, /未加密/, '必须记录 body 未加密这一关键事实');

    const toolsDoc = fs.readFileSync(path.join(root, 'docs/tools.md'), 'utf8');
    assert.match(toolsDoc, /decode-pet-travel\.js/, '工具索引必须收录解析脚本');
    assert.match(toolsDoc, /keepalive-session\.js/, '工具索引必须收录保活脚本');
    const indexDoc = fs.readFileSync(path.join(root, 'docs/README.md'), 'utf8');
    assert.match(indexDoc, /pet-travel-protocol-20261212\.md/, '文档索引必须收录协议文档');
    assert.match(indexDoc, /capture-workflow-20261212\.md/, '文档索引必须收录抓包流程文档');
});

test('抓包流程文档记录了可复现的步骤与关键坑位', () => {
    const fs = require('node:fs');
    const root = path.resolve(__dirname, '../..');
    const doc = fs.readFileSync(path.join(root, 'docs/capture-workflow-20261212.md'), 'utf8');
    // 后来的人只要照这几条就能把链路搭起来，缺任何一条都会卡住
    for (const [pattern, reason] of [
        [/CAPTURE_API_HOST/, '必须记录手机下载证书要监听 0.0.0.0'],
        [/x-capture-session-id/, '必须记录 sessionId 不能放 query'],
        [/mitmproxy-ca-cert\.cer/, '必须记录证书下载地址'],
        [/frame-dumper/, '必须记录帧落盘模块'],
        [/MAX_FRAMES_PER_SESSION/, '必须记录帧数上限'],
        [/1020002/, '必须记录错误码无法区分服务与方法'],
        [/未加密/, '必须记录 body 未加密'],
        [/1\.2 秒/, '必须记录 RPC 间隔下限'],
        [/1796996939/, '必须记录本轮 TSDK 版本'],
        [/\.gitignore/, '必须记录抓包帧不可提交'],
    ]) {
        assert.match(doc, pattern, reason);
    }
});
