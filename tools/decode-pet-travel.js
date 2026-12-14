#!/usr/bin/env node
/**
 * 宠物游历协议解析（正式工具）
 *
 * 数据来源：手机 MITM 抓包得到的 WebSocket 帧目录（core/data/capture/frames/<会话>/）。
 * 每帧是一个 GateMessage：meta（明文 protobuf，含 service_name/method_name）+ body。
 * 实测 body 未加密，直接就是业务 protobuf。
 *
 * 用法：
 *   node tools/decode-pet-travel.js <帧目录> [方法名]
 *   node tools/decode-pet-travel.js core/data/capture/frames/pet-travel-01
 *   node tools/decode-pet-travel.js core/data/capture/frames/pet-travel-01 GetTravelInfo
 *
 * 只读；不修改帧文件，不联网。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** protobuf wire type */
const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LEN = 2;
const WIRE_32BIT = 5;

function readVarint(buf, pos) {
    let result = 0;
    let shift = 0;
    while (pos < buf.length) {
        const byte = buf[pos++];
        result += (byte & 0x7f) * 2 ** shift;
        if ((byte & 0x80) === 0) return { value: result, pos };
        shift += 7;
        if (shift > 63) return null;
    }
    return null;
}

/** 扫描一层字段；遇到未知 wire 立即停止并记录 */
function scanFields(buf) {
    const out = [];
    let pos = 0;
    while (pos < buf.length) {
        const tag = readVarint(buf, pos);
        if (!tag) break;
        pos = tag.pos;
        const field = Math.floor(tag.value / 8);
        const wire = tag.value % 8;
        if (wire === WIRE_VARINT) {
            const v = readVarint(buf, pos);
            if (!v) break;
            out.push({ field, wire, value: v.value });
            pos = v.pos;
        } else if (wire === WIRE_LEN) {
            const len = readVarint(buf, pos);
            if (!len) break;
            pos = len.pos;
            const end = pos + len.value;
            if (end > buf.length) break;
            out.push({ field, wire, bytes: buf.subarray(pos, end) });
            pos = end;
        } else if (wire === WIRE_32BIT) {
            if (pos + 4 > buf.length) break;
            out.push({ field, wire, raw: buf.subarray(pos, pos + 4) });
            pos += 4;
        } else if (wire === WIRE_64BIT) {
            if (pos + 8 > buf.length) break;
            out.push({ field, wire, raw: buf.subarray(pos, pos + 8) });
            pos += 8;
        } else {
            break;
        }
    }
    return out;
}

/** 判断字节是否完整覆盖（解析后正好用完），用于区分「嵌套消息」与「任意二进制」 */
function isCompleteMessage(buf) {
    if (!buf.length) return false;
    let pos = 0;
    while (pos < buf.length) {
        const tag = readVarint(buf, pos);
        if (!tag) return false;
        pos = tag.pos;
        const wire = tag.value % 8;
        if (wire === WIRE_VARINT) {
            const v = readVarint(buf, pos);
            if (!v) return false;
            pos = v.pos;
        } else if (wire === WIRE_LEN) {
            const len = readVarint(buf, pos);
            if (!len) return false;
            pos = len.pos;
            if (pos + len.value > buf.length) return false;
            pos += len.value;
        } else if (wire === WIRE_32BIT) {
            pos += 4;
        } else if (wire === WIRE_64BIT) {
            pos += 8;
        } else {
            return false;
        }
    }
    return pos === buf.length;
}

/** 是否可读文本（UTF-8 且无控制字符） */
function asText(buf) {
    if (!buf.length || buf.length > 512) return null;
    const text = buf.toString('utf8');
    // 含替换字符说明不是合法 UTF-8
    if (text.includes('\uFFFD')) return null;
    if (!/^[\x20-\x7e\u4e00-\u9fff\s、，。！？（）【】《》：；·×]+$/.test(text)) return null;
    return text;
}

/** 解析 GateMessage：meta(1) + body(2) */
function parseGateMessage(buf) {
    const top = scanFields(buf);
    const metaField = top.find(f => f.field === 1 && f.wire === WIRE_LEN);
    const bodyField = top.find(f => f.field === 2 && f.wire === WIRE_LEN);
    if (!metaField) return null;
    const meta = scanFields(metaField.bytes);
    const pickString = n => {
        const f = meta.find(x => x.field === n && x.wire === WIRE_LEN);
        return f ? f.bytes.toString('utf8') : '';
    };
    const pickVarint = n => {
        const f = meta.find(x => x.field === n && x.wire === WIRE_VARINT);
        return f ? f.value : 0;
    };
    return {
        service: pickString(1),
        method: pickString(2),
        messageType: pickVarint(3),
        clientSeq: pickVarint(4),
        serverSeq: pickVarint(5),
        errorCode: pickVarint(6),
        errorMessage: pickString(7),
        body: bodyField ? bodyField.bytes : Buffer.alloc(0),
    };
}

/** 递归展开为可读结构 */
function decode(buf, depth = 0, maxDepth = 8) {
    const fields = scanFields(buf);
    return fields.map((f) => {
        if (f.wire === WIRE_VARINT) return { field: f.field, type: 'varint', value: f.value };
        if (f.wire === WIRE_32BIT || f.wire === WIRE_64BIT) {
            return { field: f.field, type: `fixed${f.wire === WIRE_32BIT ? 32 : 64}`, hex: f.raw.toString('hex') };
        }
        const text = asText(f.bytes);
        if (text !== null) return { field: f.field, type: 'string', value: text };
        if (depth < maxDepth && isCompleteMessage(f.bytes) && f.bytes.length) {
            return { field: f.field, type: 'message', value: decode(f.bytes, depth + 1, maxDepth) };
        }
        return { field: f.field, type: 'bytes', length: f.bytes.length, hex: f.bytes.subarray(0, 24).toString('hex') };
    });
}

function loadFrames(dir) {
    if (!fs.existsSync(dir)) throw new Error(`帧目录不存在: ${dir}`);
    return fs.readdirSync(dir)
        .filter(name => name.endsWith('.bin'))
        .sort()
        .map(name => {
            const raw = fs.readFileSync(path.join(dir, name));
            const msg = parseGateMessage(raw);
            return msg ? { name, ...msg } : null;
        })
        .filter(Boolean);
}

function main() {
    const dirArg = process.argv[2];
    const methodFilter = process.argv[3] || '';
    if (!dirArg) {
        console.error('用法: node tools/decode-pet-travel.js <帧目录> [方法名]');
        process.exit(1);
    }
    const dir = path.resolve(dirArg);
    const frames = loadFrames(dir);
    console.log(`帧目录: ${dir}`);
    console.log(`解析到 ${frames.length} 条 GateMessage\n`);

    const byService = new Map();
    for (const f of frames) {
        const key = `${f.service}.${f.method}`;
        byService.set(key, (byService.get(key) || 0) + 1);
    }
    console.log('=== 全部服务.方法 ===');
    for (const [key, count] of [...byService].sort((a, b) => b[1] - a[1])) {
        console.log(`  ${String(count).padStart(3)}x  ${key}`);
    }

    const travel = frames.filter(f => f.service.includes('travelpb'));
    if (!travel.length) {
        console.log('\n没有 travelpb 帧');
        return;
    }
    console.log(`\n=== travelpb 明细（${travel.length} 帧）===`);
    for (const f of travel) {
        const status = f.errorCode ? `错误 ${f.errorCode} ${f.errorMessage}` : 'ok';
        console.log(`  ${f.name}  ${f.method}  body=${f.body.length}  ${status}`);
    }

    const targets = methodFilter
        ? travel.filter(f => f.method === methodFilter)
        : travel.filter(f => f.body.length > 0);
    for (const f of targets.slice(0, 4)) {
        console.log(`\n===== ${f.name} ${f.method} (${f.body.length} 字节) =====`);
        console.log(JSON.stringify(decode(f.body), null, 2));
    }
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(`失败: ${error.message}`);
        process.exit(1);
    }
}

module.exports = { decode, parseGateMessage, scanFields, isCompleteMessage };
