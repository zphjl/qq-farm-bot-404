/**
 * 系统代理（PAC 自动代理）读写
 *
 * 目的：让本机 QQ / 微信客户端把农场网关流量交给本项目抓包代理，
 * 不再依赖手机 Wi-Fi 手动代理。只转发农场域名，其他流量直连。
 *
 * 设计约束（照 qq-farm-code-helper 的经验）：
 * - 只改 AutoConfigURL，不动 ProxyEnable / ProxyServer，影响面最小；
 * - 修改前把原值备份到 <dataDir>/capture/system-proxy-backup.json；
 * - 恢复时先确认当前值仍是我们写入的那个，避免覆盖用户后来手动改的设置；
 * - 只支持 Windows（注册表）；其他平台返回不支持，由调用方降级到手机代理。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

/** Internet Settings 注册表键（当前用户） */
const REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const VALUE_NAME = 'AutoConfigURL';

/** 备份文件放在数据目录，避免写进程序目录 */
function getBackupPath(dataDir) {
  return path.join(dataDir, 'capture', 'system-proxy-backup.json');
}

function isSupported(platform = process.platform) {
  return platform === 'win32';
}

/**
 * 读取当前 AutoConfigURL。
 *
 * 必须区分两种「空」：
 * - 值确实不存在（正常状态，ok=true, value=''）
 * - 读取失败（权限不足 / reg 不可用，ok=false）
 *
 * 若把读取失败当成「用户没设代理」，恢复时就会删掉用户真实存在的代理配置，
 * 属于数据破坏，因此这里用 ok 标记区分。
 *
 * @returns {Promise<{ ok: boolean, value: string }>}
 */
function readAutoConfigUrl() {
  return new Promise((resolve) => {
    execFile('reg', ['query', REG_PATH, '/v', VALUE_NAME], { windowsHide: true }, (error, stdout) => {
      if (error) {
        const text = String(error.message || '');
        // 值不存在是正常状态，不是错误
        if (/unable to find|找不到|not find/i.test(text)) {
          resolve({ ok: true, value: '' });
          return;
        }
        resolve({ ok: false, value: '' });
        return;
      }
      // 输出形如：    AutoConfigURL    REG_SZ    http://127.0.0.1:18001/proxy.pac
      const line = String(stdout || '').split(/\r?\n/).find(item => item.includes(VALUE_NAME));
      if (!line) {
        resolve({ ok: true, value: '' });
        return;
      }
      const match = line.trim().match(/^AutoConfigURL\s+REG_\w+\s+(\S.*)$/i);
      resolve({ ok: true, value: match ? match[1].trim() : '' });
    });
  });
}

function writeAutoConfigUrl(value) {
  return new Promise((resolve, reject) => {
    const args = ['add', REG_PATH, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', String(value || ''), '/f'];
    execFile('reg', args, { windowsHide: true }, (error) => {
      if (error) reject(new Error(`写入系统代理失败: ${error.message}`));
      else resolve();
    });
  });
}

function writeAutoConfigUrlSync(value) {
  execFileSync('reg', ['add', REG_PATH, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', String(value || ''), '/f'],
    { windowsHide: true, stdio: 'ignore' });
}

function deleteAutoConfigUrl() {
  return new Promise((resolve) => {
    execFile('reg', ['delete', REG_PATH, '/v', VALUE_NAME, '/f'], { windowsHide: true }, () => resolve());
  });
}

function deleteAutoConfigUrlSync() {
  try {
    execFileSync('reg', ['delete', REG_PATH, '/v', VALUE_NAME, '/f'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    // 值本来就不存在，忽略
  }
}

/** 通知系统代理设置已变更，否则部分客户端不会立即生效 */
function notifyProxyChange() {
  return new Promise((resolve) => {
    // rundll32 无参数时会弹出设置窗口，必须走 PowerShell 调 WinINet
    const script = [
      '$signature = @"',
      '[DllImport("wininet.dll", SetLastError = true, CharSet = CharSet.Auto)]',
      'public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);',
      '"@',
      '$type = Add-Type -MemberDefinition $signature -Name WinInet -Namespace Interop -PassThru',
      '$type::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null',
      '$type::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null',
    ].join('\n');
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, () => resolve());
  });
}

/**
 * 应用 PAC 地址。
 * @param {object} options
 * @param {string} options.dataDir 数据目录（备份落点）
 * @param {string} options.pacUrl PAC 地址，如 http://127.0.0.1:18001/proxy.pac
 * @returns {Promise<{ previous: string, applied: string }>}
 */
async function applyPacProxy({ dataDir, pacUrl }) {
  if (!isSupported()) throw new Error('系统代理自动配置仅支持 Windows');
  if (!pacUrl) throw new Error('缺少 PAC 地址');

  const read = await readAutoConfigUrl();
  // 读不到当前值就拒绝写入：否则备份会记成「原本没有代理」，
  // 恢复时把用户真实存在的配置删掉。
  if (!read.ok) throw new Error('读取当前系统代理设置失败，已中止；请检查注册表访问权限');

  // 已有备份说明上次没正常恢复，保留最早的原始值，不要被中间态覆盖
  const backupPath = getBackupPath(dataDir);
  if (!fs.existsSync(backupPath)) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, `${JSON.stringify({
      autoConfigUrl: read.value,
      appliedAt: Date.now(),
      appliedValue: pacUrl,
    }, null, 2)}\n`, 'utf8');
  }

  await writeAutoConfigUrl(pacUrl);
  await notifyProxyChange();
  return { previous: read.value, applied: pacUrl };
}

/**
 * 恢复系统代理。
 * 只有当前值仍等于我们写入的值时才恢复，避免覆盖用户后来的手动修改。
 * @returns {Promise<{ restored: boolean, reason: string, value: string }>}
 */
async function restoreSystemProxy({ dataDir, appliedValue = '' }) {
  if (!isSupported()) return { restored: false, reason: 'unsupported', value: '' };

  const backupPath = getBackupPath(dataDir);
  let backup = null;
  try {
    if (fs.existsSync(backupPath)) backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch {
    backup = null;
  }

  const expected = String(appliedValue || backup?.appliedValue || '').trim();
  const read = await readAutoConfigUrl();
  // 读不到就什么都不改，留着备份等下次能读时再恢复
  if (!read.ok) return { restored: false, reason: 'read-failed', value: '' };
  const current = read.value;

  // 只有当前值仍是我们写入的才恢复，避免覆盖用户后来的手动修改。
  // current 为空说明用户已手动清空代理，同样属于「被改过」，不要回写旧值。
  if (expected && current !== expected) {
    // 用户中途改过代理，不覆盖，只清备份避免下次误判
    try { fs.rmSync(backupPath, { force: true }); } catch { /* 忽略 */ }
    return { restored: false, reason: 'changed-by-user', value: current };
  }

  const original = String(backup?.autoConfigUrl || '').trim();
  if (original) await writeAutoConfigUrl(original);
  else await deleteAutoConfigUrl();
  await notifyProxyChange();

  try { fs.rmSync(backupPath, { force: true }); } catch { /* 忽略 */ }
  return { restored: true, reason: 'ok', value: original };
}

/**
 * 同步版恢复，供 process 退出钩子使用。
 *
 * 进程收到 SIGINT/SIGTERM 或异常退出时，异步链已来不及执行完，
 * 系统代理会残留成指向已关闭的 PAC 端口，导致整机断网。
 * 这里用 execFileSync 保证同步完成。
 *
 * @returns {{ restored: boolean, reason: string }}
 */
function restoreSystemProxySync({ dataDir, appliedValue = '' } = {}) {
  if (!isSupported()) return { restored: false, reason: 'unsupported' };

  const backupPath = getBackupPath(dataDir);
  let backup = null;
  try {
    if (fs.existsSync(backupPath)) backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch {
    backup = null;
  }
  // 没有备份说明我们从未改过系统代理，不需要动
  if (!backup) return { restored: false, reason: 'no-backup' };

  const expected = String(appliedValue || backup.appliedValue || '').trim();
  const original = String(backup.autoConfigUrl || '').trim();

  try {
    // 只有当前值仍是我们写入的才恢复，避免覆盖用户后来的手动修改
    let current = '';
    try {
      current = execFileSync('reg', ['query', REG_PATH, '/v', VALUE_NAME],
        { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '';
      const line = String(current).split(/\r?\n/).find(item => item.includes(VALUE_NAME));
      const match = line ? line.trim().match(/^AutoConfigURL\s+REG_\w+\s+(\S.*)$/i) : null;
      current = match ? match[1].trim() : '';
    } catch {
      // 查询失败时按「无法确认」处理，不冒险改动
      return { restored: false, reason: 'read-failed' };
    }
    // 只有当前值仍是我们写入的才恢复，避免覆盖用户后来的手动修改。
    // current 为空说明用户已手动清空代理，同样属于「被改过」，不要回写旧值。
    if (expected && current !== expected) {
      return { restored: false, reason: 'changed-by-user' };
    }
    if (original) writeAutoConfigUrlSync(original);
    else deleteAutoConfigUrlSync();
    fs.rmSync(backupPath, { force: true });
    return { restored: true, reason: 'ok' };
  } catch {
    return { restored: false, reason: 'error' };
  }
}

/**
 * 生成 PAC 脚本。
 *
 * 只把农场相关域名交给代理，其余全部 DIRECT：
 * - 避免把本机其他流量卷进抓包链路；
 * - 农场网关是 *.nqf.qq.com，登录页在 q.qq.com / *.qzone.qq.com。
 *
 * @param {object} options
 * @param {string} options.proxyHost 代理主机（本机模式固定 127.0.0.1）
 * @param {number} options.proxyPort 代理端口
 * @param {string[]} options.patterns 需要走代理的域名通配
 */
function buildPacScript({ proxyHost = '127.0.0.1', proxyPort, patterns = [] }) {
  const port = Number(proxyPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`PAC 代理端口无效: ${proxyPort}`);

  const host = String(proxyHost || '127.0.0.1').trim();
  const list = (Array.isArray(patterns) ? patterns : [])
    .map(item => String(item || '').trim().toLowerCase())
    .filter(Boolean)
    // 只接受 *.domain / domain 两种形式，防止把任意文本拼进 PAC 造成语法错误
    .filter(item => /^(?:\*\.)?[a-z0-9.-]+$/.test(item));

  const rules = list.map((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      return `  if (host === ${JSON.stringify(suffix)} || dnsDomainIs(host, ${JSON.stringify(`.${suffix}`)})) return PROXY;`;
    }
    return `  if (host === ${JSON.stringify(pattern)}) return PROXY;`;
  }).join('\n');

  return [
    '// 由 QQ 农场机器人本机抓包模式生成，退出时会自动恢复原系统代理设置。',
    `var PROXY = "PROXY ${host}:${port}; DIRECT";`,
    'var DIRECT = "DIRECT";',
    'function FindProxyForURL(url, host) {',
    '  host = String(host || "").toLowerCase();',
    rules || '  return DIRECT;',
    '  return DIRECT;',
    '}',
    '',
  ].join('\n');
}

module.exports = {
  REG_PATH,
  VALUE_NAME,
  applyPacProxy,
  buildPacScript,
  getBackupPath,
  isSupported,
  readAutoConfigUrl,
  restoreSystemProxy,
  restoreSystemProxySync,
};
