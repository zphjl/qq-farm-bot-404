/**
 * 抓包帧落盘
 *
 * 抓包服务原本只把 WebSocket 消息喂给好友 GID 提取器，不保留原始帧。
 * 排查未知协议（例如宠物游历的服务名）需要原始消息，因此这里补一份落盘：
 * 每条服务器→客户端消息写成一个 <序号>.bin，目录结构与
 * tools/decode-latest-protocols.js、scripts/inspect-protocol-capture.js 读取的
 * 「帧目录」一致，可直接对接现有解码工具。
 *
 * 目录：<dataDir>/capture/frames/<sessionId>/
 *
 * 只写不读，且不解析内容；解析仍由既有工具负责，避免这里出现第二套协议逻辑。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 单会话最多保留的帧数，防止长时间挂机把磁盘写满。 */
const MAX_FRAMES_PER_SESSION = 20000;

function createFrameDumper({ dataDir, log = () => {} } = {}) {
  if (!dataDir) return null;
  /** sessionId -> { dir, count, disabled } */
  const sessions = new Map();

  function ensureSession(sessionId) {
    const id = String(sessionId || '').trim() || 'default';
    let entry = sessions.get(id);
    if (entry) return entry;

    // 会话 ID 只允许字母数字下划线横线；点号一律替换掉，
    // 这样 `..`、`.`、`a..b` 都不可能拼出相对路径片段。
    const safe = id.replace(/[^\w-]/g, '_').replace(/_+/g, '_') || 'default';
    const dir = path.join(dataDir, 'capture', 'frames', safe);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      log('warn', `帧目录创建失败，本次抓包不落盘: ${error.message}`, { sessionId: id });
      entry = { dir, count: 0, disabled: true };
      sessions.set(id, entry);
      return entry;
    }
    entry = { dir, count: 0, disabled: false };
    sessions.set(id, entry);
    log('info', `帧将落盘到: ${dir}`, { sessionId: id });
    return entry;
  }

  /**
   * 保存一条服务器→客户端消息。
   * @param {string} sessionId 会话 ID
   * @param {Buffer} message 完整 WebSocket 消息（已去掩码、已合并分片）
   */
  function save(sessionId, message) {
    if (!Buffer.isBuffer(message) || message.length === 0) return;
    const entry = ensureSession(sessionId);
    if (entry.disabled) return;
    if (entry.count >= MAX_FRAMES_PER_SESSION) {
      if (entry.count === MAX_FRAMES_PER_SESSION) {
        entry.count += 1;
        log('warn', `帧数已达上限 ${MAX_FRAMES_PER_SESSION}，后续帧不再落盘`, { sessionId });
      }
      return;
    }
    entry.count += 1;
    // 序号补零，保证按文件名排序即为时间顺序
    const name = `${String(entry.count).padStart(6, '0')}.bin`;
    try {
      fs.writeFileSync(path.join(entry.dir, name), message);
    } catch (error) {
      log('warn', `帧写入失败: ${error.message}`, { sessionId, name });
    }
  }

  /** 返回会话的帧目录与已写数量，供 API 展示 */
  function stat(sessionId) {
    const entry = sessions.get(String(sessionId || '').trim());
    if (!entry) return { dir: '', count: 0 };
    return { dir: entry.dir, count: entry.count };
  }

  return { save, stat };
}

module.exports = {
  MAX_FRAMES_PER_SESSION,
  createFrameDumper,
};
