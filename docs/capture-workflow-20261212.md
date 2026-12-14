# 抓包工作全流程记录（2026-12-11 ~ 2026-12-12）

本文记录一轮完整的「未知协议破解 + 客户端换包 + 抓包能力接入面板」工作：
从搭抓包环境、改抓包服务、手机侧操作、帧落盘、协议解码，到新版本包分析、
TSDK 升级，最后把抓包接进管理面板并补上本机代理（PAC）模式。

目的是让后来的人（或 agent）不必重复踩坑：哪些路走不通、为什么走不通、
真正有效的命令是什么，都写在下面。

## 结论速览

| 项目 | 结果 |
| --- | --- |
| 抓包方式 | 项目自带选择性 MITM 代理 + 手机 Wi-Fi 手动代理 |
| 是否需要装第三方工具 | 不需要。`core/capture-server.js` 已内置 CA、代理、REST API |
| 抓到的帧数 | 232 帧（会话 `pet-travel-01`） |
| 破解出的服务 | `gamepb.travelpb.TravelService`，8 个方法 |
| 关键发现 | GateMessage 的 `body` **未加密**，就是业务 protobuf 明文 |
| 期间新增代码 | 帧落盘 `frame-dumper.js`、解码工具 `tools/decode-pet-travel.js`、保活会话 `tools/keepalive-session.js` |
| 期间完成的适配 | 川蜀纪行活动（见 [川蜀纪行](sichuan-journey-20261211.md)） |
| 期间完成的升级 | 客户端 `1.18.1.19_20261210` + TSDK `v3.9.0.1796996939` |
| 期间完成的集成 | 抓包接进管理面板（`添加账号 → 抓包登录`）+ 本机代理（PAC）模式 |

## 一、抓包原理

### 链路结构

```text
手机（农场小程序）
  → Wi-Fi 代理指向 PC:18000
  → core/capture-server.js 选择性 MITM
      ├─ CONNECT *.nqf.qq.com  → TLS 中间人 → 解析 HTTP 头取登录 Code
      │                        → 升级 WebSocket 后解析二进制帧
      └─ CONNECT 其他域名      → 原始 TCP 隧道（不解密）
```

中间人是 `clientTLS <-> upstreamTLS` 双向透明转发，服务器→客户端方向的字节额外复制
一份给 `WsFrameParser`。因此：

- 只抓 `captureHosts` 里配的域名（默认 `*.nqf.qq.com`、`q.qq.com` 等），不碰其他流量；
- 服务器→客户端帧完整可见，客户端→服务器请求默认不落盘（业务请求在
  `meta` 里能读出来，body 需要 TSDK 才能解，日常排查用不到）。

### 帧的形态

每条 WebSocket 二进制消息是一个 `GateMessage`：

```protobuf
message GateMessage {
  Meta  meta = 1;   // 明文 protobuf
  bytes body = 2;   // 实测：业务 protobuf 明文（未加密）
  string token = 3; // 首次请求是 TSDK 初始化凭据
}

message Meta {
  string service_name  = 1;  // 例：gamepb.travelpb.TravelService
  string method_name   = 2;  // 例：GetTravelInfo
  int32  message_type  = 3;  // 1=请求 2=回包 3=通知
  int64  client_seq    = 4;
  int64  server_seq    = 5;
  int32  error_code    = 6;
  string error_message = 7;
}
```

**`meta` 一定明文**，这就是抓包能直接拿到服务名和方法名的原因。
服务名盲猜之所以失败，不是因为加密，而是因为错误码骗人（见第四节）。

## 二、抓包步骤（可复现）

### 1. 启动抓包服务

```powershell
cd core
# 手机要能访问 API（下载证书），必须监听 0.0.0.0
$env:CAPTURE_API_HOST = '0.0.0.0'
node capture-server.js
```

启动日志会打印三样东西，都要记下来：

```text
API: http://0.0.0.0:8450
对外代理地址（手机 Wi-Fi 代理填写）: 192.168.x.x:18000 (lan)
帧落盘目录: <dataDir>\capture\frames\<会话ID>\
```

默认参数（可用 `CAPTURE_*` 环境变量或 `<dataDir>/capture/config.json` 覆盖）：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `apiHost` / `apiPort` | `127.0.0.1` / `8450` | REST API。手机下载证书必须改 `0.0.0.0` |
| `proxyPortFrom` | `18000` | MITM 代理端口（只用一个端口） |
| `proxyBind` | `0.0.0.0` | 代理监听网卡 |
| `autoStopSec` | `900` | 代理 15 分钟后自动停止 |
| `captureHosts` | `*.nqf.qq.com` 等 | 需要中间人的域名 |

### 2. 创建抓包会话

会话 ID **不能放 query 参数**，只能放 body 或请求头：

```powershell
# 正确
curl.exe -X POST http://127.0.0.1:8450/api/sessions `
  -H "Content-Type: application/json" `
  -d "{\"sessionId\":\"pet-travel-01\",\"platform\":\"qq\"}"

# 或者用请求头
curl.exe -X POST http://127.0.0.1:8450/api/capture/start `
  -H "x-capture-session-id: pet-travel-01" `
  -H "Content-Type: application/json" -d "{}"
```

完整接口表：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/sessions` | 创建会话（body: `sessionId` / `platform`） |
| POST | `/api/capture/start` | 启动该会话的 MITM 代理 |
| POST | `/api/capture/stop` | 停止代理 |
| GET | `/api/sessions/:id/state` | 查状态（Code / 好友 / 代理信息） |
| DELETE | `/api/sessions/:id` | 停止并删除会话 |
| GET | `/cert/mitmproxy-ca-cert.cer` | 下载根 CA（DER） |
| GET | `/api/health` | 健康检查 |

### 3. 手机装证书

1. 手机浏览器打开 `http://<PC局域网IP>:8450/cert/mitmproxy-ca-cert.cer` 下载；
2. iOS：设置 → 通用 → VPN与设备管理 → 安装描述文件，再到
   「关于本机 → 证书信任设置」里手动打开完全信任；
3. Android：设置 → 安全 → 安装证书 → CA 证书。

### 4. 手机配代理并操作游戏

1. Wi-Fi 设置里把 HTTP 代理改成「手动」，主机填 PC 的局域网 IP，端口 `18000`；
2. 打开 QQ → 农场小程序，走一遍要抓的流程（本次是进入宠物游历界面，
   点了一遍「领取初始道具」「放置道具」等按钮）；
3. 抓包服务日志出现 `已抓到登录 Code` 就说明链路通了。

### 5. 取帧

```powershell
# 目录结构：<dataDir>/capture/frames/<会话ID>/000001.bin 000002.bin ...
Get-ChildItem core\data\capture\frames\pet-travel-01 | Measure-Object
```

文件名 6 位补零，**按文件名排序就是时间顺序**。单会话上限
`MAX_FRAMES_PER_SESSION = 20000`，超限只告警一次后停写，防止挂机把磁盘写满。

## 三、为抓包补的代码

### `core/src/capture/frame-dumper.js`（新增）

原抓包服务只把 WebSocket 消息喂给好友 GID 提取器，**不保留原始帧**，
导致第一次想排查未知协议时根本没有数据可用。补的落盘模块只有三个不变量：

1. 每条消息写一个 `<序号>.bin`，序号补零；
2. 会话 ID 里的路径字符全部替换成 `_`（点号也替换），彻底杜绝 `..` 穿越；
3. 超过上限停止写盘，只告警一次。

```js
const { createFrameDumper } = require('./frame-dumper');
const dumper = createFrameDumper({ dataDir, log });
dumper.save(sessionId, message);   // 只写不读，不解析
dumper.stat(sessionId);            // { dir, count }
```

设计上刻意**不做任何解析**：解析统一交给 `tools/` 下的解码工具，
避免出现第二套协议逻辑。

### 接线改动

| 文件 | 改动 |
| --- | --- |
| `core/src/capture/index.js` | 创建 `frameDumper`，注入代理管理器，并在 `createCaptureCore` / `startCaptureServer` 返回值暴露 |
| `core/src/capture/mitm-proxy.js` | `onMessage` 里先 `frameDumper.save(...)` 再解析；WS 解析器挂载条件改为 `parsed.isUpgrade && (friendExtractor \|\| frameDumper)` |
| `core/capture-server.js` | 启动时打印帧落盘目录，否则用户抓完不知道去哪取文件 |

关键点：**帧落盘不能依赖好友提取器**。原来没有提取器就不挂 WS 解析器，
等于只要提取器加载失败就一帧都拿不到。

### 回归测试

`core/tests/capture-frame-dumper.test.js`（6 条）锁定：序号顺序、路径穿越、
上限告警只出现一次、空消息忽略、缺 `dataDir` 不创建、接线静态契约。

## 四、服务名探测与错误码陷阱

### 错误码表（实测）

| 错误码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1000020` | 参数不对 |
| `1020001` | 参数缺失 |
| `1020002` | **服务或方法不存在（两种情况同码，无法区分）** |
| `1034004` | 命令不存在（ActivityService.Operate 的 operate_type 无效） |
| `1007009` | 未找到狗狗配置 |

`1020002` 是最大的坑：它对「服务不存在」和「方法不存在」返回同一个码，
所以「返回 1020002」**不能排除任何候选**。唯一可靠判据是：

> 返回码 **不是** 1020002 → 这个服务名 + 方法名组合存在。

本次 232 帧抓包直接读 `meta.service_name`，绕过了整个探测问题。

### 之前三轮盲猜为什么失败

1. **盲猜服务名无效** —— 错误码不区分，等于没有反馈信号；
2. **静态提取不可能** —— 主包 `game.js`（12 MB / 50 个 define 模块）里
   `gamepb` 出现 **0 次**；分包 `mcboot`（2.6 MB）为 0；7959 个缓存文本文件
   全量扫描也为 0。协议模块由 `tsdk.wasm` 通过
   `globalThis._Аce_7716(base64密文)` 在运行时解密执行，明文文件里不存在；
3. **配置表不含服务名** —— CDN 有 17 张 `Travel*` 配置表，但只描述玩法数据。

## 五、保活会话工具

`tools/keepalive-session.js`（新增）。动机：**Code 是一次性的**，登录成功立即作废，
不能靠存 Code 复用。正确做法是用一次 Code 建立长连接，靠 25 秒心跳一直维持，
后续所有 RPC 探测都复用这条连接。

```powershell
node tools/keepalive-session.js --code <Code> --ver 1.18.1.19_20261210
```

| 能力 | 说明 |
| --- | --- |
| 心跳 | 25 秒一条 `UserService.Heartbeat`，与官方一致 |
| 重连 | 最多 3 次。Code 已作废，重连只对瞬时断网有效 |
| 状态文件 | `protocol-captures/session-<account>.json`，含登录信息与存活时长 |
| `GET /status` | 会话快照 |
| `POST /rpc` | `{service, method, hex}` → 返回 `errorCode` / `replyHex` |
| `POST /shutdown` | 结束会话 |

### 高负载会让保活失效（重要）

连发 60+ 条 RPC 后，`GetDogInfo` 也开始超时，心跳回复率掉到 `8/44`。
原因是请求挤占了同一条 WebSocket 的心跳通道。

必须遵守：

- 单条 RPC 间隔 **≥ 1.2 秒**；
- 每批探测 **≤ 40 条**；
- 探测前先验 `GetDogInfo` 返回 `0`，确认会话还活着；
- 一旦失效，**只能重新抓 Code 登录**，不要指望重连。

## 六、协议解码工具

```powershell
# 全部服务.方法一览 + travelpb 明细
node tools/decode-pet-travel.js core/data/capture/frames/pet-travel-01

# 只看某个方法的结构
node tools/decode-pet-travel.js core/data/capture/frames/pet-travel-01 GetTravelInfo
```

工具只读、不联网，导出 `{ decode, parseGateMessage, scanFields, isCompleteMessage }`，
回归测试在 `core/tests/pet-travel-decoder.test.js`。

三个关键判定：

- `parseGateMessage` 从 `GateMessage` 取 `meta` 的 `service_name` / `method_name`；
- `isCompleteMessage` 判断一段字节是否「解析后正好用完」，用来区分
  「嵌套消息」和「任意二进制」，避免把随机字节当成结构；
- `asText` 用「含替换字符即非法 UTF-8」+ 字符白名单双重过滤，防止乱码误判为字符串。

### 曾经的误判：以为 body 加密

第一次用 `runtime.transform(body, true)` 解 `GetTravelInfo`，得到 678 字节随机数据，
误以为需要 TSDK 解密。实际原密文首字节 `0a a3 05 0a 02 08 01 12 00 ...`
本身就是合法 protobuf。

验证方法：`transform(cipher, false)` 再 `transform(..., true)` 能往返，但
`transform(d1, false) === cipher` 为真、`transform(cipher, false) === cipher` 为假，
说明 `d1` 才是原文、`cipher` 已是明文。**结论：该帧 body 未加密。**

## 七、客户端换包分析流程

本次赶上客户端从 `1.18.1.14` 更新到 `1.18.1.19`，固化下来的分析步骤：

### 1. 找最新源码目录

```powershell
Get-ChildItem "$env:APPDATA\QQEX\miniapp\temps\miniapp_src" |
  Sort-Object LastWriteTime -Descending
```

目录名形如 `1112386029_3_<hash>`，**尾部 hash 每次都变**，不要写死。

### 2. 读版本号

| 要读的东西 | 位置 |
| --- | --- |
| 客户端版本 | `project.config.json` 的 `projectname`（`client_1.18.1.19`） |
| 客户端版本（运行时） | `out_page-frame.html` 的 `__qqConfig.miniapp_version` |
| 协议日期后缀 | `assets/resources/import/27/*.cca73.json` 的 `config.proto`（`20261210`） |
| 游戏版本 | 同一文件的 `config.version` |
| **TSDK 版本** | `game.js` 里的明文串 `Ye("v3.9.0.1796996939")` |
| 资源 bundle 版本 | `src/settings.<hash>.json` 的 `assets.bundleVers` |

**教训**：一开始以为 TSDK 版本号被加密搜不到，实际上 `game.js` 里就是明文。
搜不到只是搜索方式的问题（PowerShell `Select-String` 对超大单行文件会假阴性，
要用 Node 的 `String.includes` 逐文件扫）。

### 3. 比对 TSDK wasm

```powershell
node -e "const c=require('crypto'),f=require('fs');console.log(f.statSync('core/src/utils/tsdk.wasm').size, c.createHash('sha256').update(f.readFileSync('core/src/utils/tsdk.wasm')).digest('hex'))"
```

本次结果：imports 22 个、exports 61 个、data 段 17 条（16377 字节）**全部一致**，
只有代码段体积变化 → 属同 ABI 换包，只需换二进制 + 版本号 + 哈希。

### 4. 落地改动

| 文件 | 改动 |
| --- | --- |
| `core/src/utils/tsdk.wasm` | 覆盖为新包 |
| `core/src/utils/tsdk-v<版本>.wasm` | 新增版本化副本，保留旧版便于回退 |
| `core/src/utils/tsdk-runtime.ts` | `TSDK_VERSION` / `TSDK_SHA256` |
| `core/src/config/config.ts` | `DEFAULT_CLIENT_VERSION` / `DEFAULT_WX_CLIENT_VERSION` 及时间戳 |
| `web/src/composables/useAdminSystemConfig.ts` | 前端默认值 |
| `web/src/components/admin/AdminSystemPanel.vue` | 占位符 |
| `core/tests/tsdk-runtime.test.js` | 重算 `EXPECTED_QQ_CREDENTIAL_BYTES` |
| `core/tests/new-content-89.test.js` 等 | 版本常量与 wasm 文件基线 |

版本号与二进制**必须成对换**：`version` 会被写进 wasm 内部再上报，
只改其一会让 ACE 初始化直接失败。

### 5. 重算凭据向量

```js
// 连续跑两次，结果必须一致
const runtime = new TsdkRuntime({ accountId: 'credential-vector', dataDir, platform: 'qq' });
await runtime.init();
runtime.bindUser('tsdk-regression-openid');
Buffer.from(runtime.getEncryptedInitInfo(), 'base64').toString('hex');
```

## 八、环境与工具坑位清单

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| `Cannot find module 'node-forge'` | MITM 生成 CA 需要 | `pnpm -C core add node-forge` |
| 手机浏览器「无法加载」证书 | API 只监听 `127.0.0.1` | `$env:CAPTURE_API_HOST='0.0.0.0'` 重启 |
| 创建会话返回 400 | sessionId 放进了 query | 改放 body 或 `x-capture-session-id` |
| 扫缓存时 `gamepb` 命中 0 | PowerShell `Select-String` 对超大单行假阴性 | 用 Node 逐文件 `includes` 复扫 |
| `node -e` 里 `${}` / 正则被 PowerShell 吃掉 | PS 解析转义 | 写成临时 `.js` 文件执行 |
| `npm run inspect:tsdk` 不存在 | runbook 引用了已删除的脚本 | 自写 wasm 段解析脚本；`inspect:cdn` 仍可用 |
| `inspect:cdn` 报「未找到最新完整源码」 | 默认只认 macOS 路径 | 显式 `--source <已解包目录>` |

## 九、命令速查

```powershell
# 启动抓包服务（手机要下载证书就必须监听 0.0.0.0）
cd core; $env:CAPTURE_API_HOST='0.0.0.0'; node capture-server.js

# 创建会话 / 启动代理
curl.exe -X POST http://127.0.0.1:8450/api/sessions -H "Content-Type: application/json" -d "{\"sessionId\":\"probe-01\",\"platform\":\"qq\"}"
curl.exe -X POST http://127.0.0.1:8450/api/capture/start -H "x-capture-session-id: probe-01" -H "Content-Type: application/json" -d "{}"

# 解码帧
node tools/decode-pet-travel.js core/data/capture/frames/probe-01
node tools/decode-pet-travel.js core/data/capture/frames/probe-01 GetTravelInfo

# 保活会话（复用一条连接做 RPC 探测）
node tools/keepalive-session.js --code <Code> --ver 1.18.1.19_20261210
curl.exe -X POST http://127.0.0.1:8790/rpc -H "Content-Type: application/json" -d "{\"service\":\"gamepb.travelpb.TravelService\",\"method\":\"GetTravelInfo\",\"hex\":\"\"}"

# 官方配置表查询（不抓包也能查物品、植物、活动配置）
cd core
npm run inspect:cdn -- --source "<已解包目录>" --list-tables
npm run inspect:cdn -- --source "<已解包目录>" --table ItemInfo --id 8010011
npm run inspect:cdn -- --source "<已解包目录>" --name 绣花

# 抓包协议静态检查（HAR 或 .bin 帧目录）
cd core
npm run inspect:protocol -- <抓包目录> --shape --pretty
npm run inspect:protocol -- <抓包目录> --method Operate --audit --pretty
```

## 十、面板集成与本机代理模式

前面几节讲的是「命令行 + 手机」的抓包方式。为了让日常取 Code 不必改 Wi-Fi 代理，
抓包能力已经接进管理面板，并补了本机代理模式。

### 10.1 面板入口

`添加账号 → 抓包登录` 页签（`web/src/components/account/CaptureLoginPanel.vue`）。

后端路由在 `core/src/controllers/admin/capture-routes.ts`：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/capture/session` | 会话快照（是否抓到 Code、代理地址、好友数） |
| POST | `/api/capture/session/reset` | 重建会话，丢弃旧 Code |
| POST | `/api/capture/session/start` | 启动 MITM 代理 |
| POST | `/api/capture/session/stop` | 停止代理 |
| GET | `/api/capture/cert` | 下载根 CA（**免鉴权**，手机装信任要用） |
| POST | `/api/capture/commit` | 取回 Code + 好友 GID，交给前端建号 |
| GET | `/api/capture/local-proxy` | 本机代理状态 |
| POST | `/api/capture/local-proxy/enable` | 启用本机代理（写系统 PAC） |
| POST | `/api/capture/local-proxy/disable` | 关闭并恢复系统代理 |

三个设计约束：

1. **会话 ID 固定为 `panel-capture`**。MITM 代理端口是单例资源，如果让前端传 ID，
   多个并发会话会抢同一个端口。`/api/capture/session` 不存在时会自动建。
2. **证书下载放在鉴权中间件之前**。手机浏览器装信任时没有管理员 Token；
   根 CA 是公钥证书，私钥留在服务端磁盘，公开下载不构成中间人风险。
3. **提交接口只回传 Code，不自己建号**。判重、微信凭据绑定、自动启动全在
   `/api/accounts` 里，抓包路由重写一遍就会出现两套校验，容易漏掉付费资源保护。

前端拿到 Code 后走的是和「手动填码」完全相同的接口，只多一个 `loginType: 'capture'` 标记；
好友 GID 通过已有的 `/api/friend-known-gids/batch-add` 写入，失败只提示不影响账号已建成。

### 10.2 本机代理模式（PAC）

动机：如果用户在 PC 上玩农场，手机模式就没用了。本机模式让系统 PAC 把农场流量
导到本地代理，退出时恢复原设置。

相关文件：

| 文件 | 职责 |
| --- | --- |
| `core/src/capture/system-proxy.js` | PAC 脚本生成；Windows 注册表 `AutoConfigURL` 读写；备份/恢复 |
| `core/src/capture/local-proxy.js` | PAC HTTP 服务 + 系统代理编排 |

PAC 只对农场域名返回 `PROXY`，其余全部 `DIRECT`：

```text
默认 patterns：*.nqf.qq.com / nqf.qq.com / q.qq.com / *.qzone.qq.com
PAC 端口：18001（config.pacPort，可用 CAPTURE_PAC_PORT 覆盖）
MITM 端口：18000（复用原有代理，只绑 127.0.0.1）
```

三个必须守住的安全点：

1. **只改 `AutoConfigURL`**，不动 `ProxyEnable` / `ProxyServer`，影响面最小；
2. **改之前备份到 `<dataDir>/capture/system-proxy-backup.json`**，
   已有备份时不覆盖，保留最早的原始值；
3. **恢复前先比对当前值**：只有当前值仍等于我们写入的那个才恢复，
   用户中途手动改过代理就不覆盖，只清备份。

`capture.stop()` 会调用 `localProxy.disable()`，因为系统代理是全局副作用，
不恢复会让用户断网后找不到原因。

### 10.3 平台限制

本机代理只支持 Windows（依赖 `reg` 命令）。其他平台 `enable()` 会直接抛
「仅支持 Windows；其他系统请使用手机 Wi-Fi 代理」，面板上按钮置灰。
手机模式在任何平台都可用。

### 10.4 自审发现并修掉的缺陷

首次提交后做了一轮自审，发现 6 个真实缺陷，全部已修并补了回归测试：

| 缺陷 | 后果 | 修法 |
| --- | --- | --- |
| 进程退出不恢复系统代理 | **Ctrl+C 后整机断网**，PAC 端口已关但系统仍指向它 | 加 `restoreSystemProxySync()` + `process.once('exit'/'SIGINT'/'SIGTERM'/'SIGHUP')` 同步兜底 |
| 读不到当前代理时按「空值」处理 | 备份会记成「原本没代理」，恢复时**删掉用户真实配置** | `readAutoConfigUrl()` 返回 `{ok, value}` 区分「不存在」与「读失败」；读失败时拒绝写入、拒绝恢复 |
| `commit` 交出 Code 后不清空会话 | 同一 Code 可被重复提交，第二次必然失败并留下脏账号 | 交出后立刻清 `code`/`openId`/`clientVersion`，保留好友 GID 与代理状态 |
| 会话平台首次创建后固定 | 抓到 QQ Code 却按微信建号（或反之） | `ensureSession()` 比对平台并重建会话；`commit` 显式接收 platform |
| 建号失败仍提示「好友已同步」 | 用户以为账号建好了 | `addAccount()` 返回 `{accountId}` 或 `null`，失败提前 return |
| 好友 GID 写到当前选中账号 | GID 落到另一个账号上 | 显式带 `x-account-id: saved.accountId`；后端 `/api/accounts` 新增回传 `accountId` |

另外修掉两处较小问题：`enable()` 缺并发互斥（连点会起两个 PAC server 抢端口），
以及文档章节编号重复（两个「九」）。

**教训**：凡是改系统级设置（注册表、代理、证书）的功能，异步清理链在
`SIGINT`/异常退出时都来不及跑完，必须额外准备同步兜底路径。

## 十一、安全边界

- 抓包帧含账号 `openId`、`GID` 与完整业务数据；
  `protocol-captures/` 和 `core/data/capture/frames/` 已在 `.gitignore` 中，
  **不得提交公开仓库**；
- 登录 Code 一次性且有时效，任何日志、文档、截图都不要贴真实 Code；
- `inspect:protocol` 默认对 token / code / cookie / session / metadata 脱敏，
  但未知数字字段里仍可能有 GID，分享输出前必须人工复核；
- 真实账号操作必须由用户在当前任务中明确授权。视觉与交互验收由用户人工完成，
  agent 不代替用户登录或操作真实账号。

## 十二、本次未完成事项

- `GetMap`：请求无参数、回包为空，需要进入地图界面操作后再抓一次；
- 旅行纪念（`DogHouse index=3`）：本次抓包未出现，需单独进入该页面再抓；
- `PlaceItem` 的 718 字节回包尚未逐字段标注；
- `GetTravelInfoReply` 的 `field 10`（20 字节）语义未定；
- 宠物游历只破解了协议，尚未落地到 service / 页面；
- 新 TSDK 只做了离线自洽校验（哈希、导入导出、加解密往返、凭据漂移向量），
  未重跑官方抓包逐字节对拍，长期在线稳定性需真机观测；
- 面板抓包目前只落 recv 方向帧，没有 `manifest.jsonl`；
  如果需要精确定位「重连后哪条消息属于哪次登录」，还要补连接号清单。

## 十三、与 qq-farm-code-helper 的关系

`ccpopy/qq-farm-code-helper`（README 里写的 `QQFarmCodeHelper`）是同一件事的另一种实现：
Tauri 桌面 App / Android / iOS，在本机起定向代理取 Code 并同步到上游服务器。

两边底层能力高度重合，本项目已有 `ca.js` / `mitm-proxy.js` / `code-extractor.js` /
`friend-extractor.js` / `ws-parser.js`，本轮又补了 `frame-dumper.js` 与
`system-proxy.js` + `local-proxy.js`。因此**没有合并它的代码**（Rust 与 Node 技术栈不同），
只借鉴了三个思路：

| 借鉴点 | 落地位置 |
| --- | --- |
| PAC 只转发农场域名，不动全局代理 | `system-proxy.js` `buildPacScript()` |
| 改系统代理前备份、恢复前比对当前值 | `system-proxy.js` `applyPacProxy` / `restoreSystemProxy` |
| 退出时清理临时证书与系统代理 | `capture/index.js` `stop()` |

未采纳的部分：

- `handshakes/*.txt` 存明文握手 URL（含 Code）—— 安全负担，本项目 Code 只进内存；
- UI Automation 读 QQ 昵称 —— 需要 Win32 FFI，成本高收益小；
- Android `VpnService` / iOS 原生实现 —— 本项目用 Node CLI + 网页即可覆盖。

格式兼容性：它落盘的 `000001-recv.bin` 同样是去掉 WebSocket 封装的 GateMessage，
所以 `tools/decode-pet-travel.js` 可以直接读它的会话目录；
但 `-send` 方向的 body 是 TSDK 加密的，需要
`npm run inspect:protocol -- <目录> --decrypt-requests` 才能看请求体。

## 相关文档

- [宠物游历协议](pet-travel-protocol-20261212.md) —— 8 个方法与字段结构
- [川蜀纪行活动协议](sichuan-journey-20261211.md) —— 本轮抓包期间完成的活动适配
- [TSDK Node.js 运行约定](tsdk-runtime.md) —— WASM 来源、宿主映射、ABI
- [工具脚本](tools.md) —— 脚本索引与参数说明
- [协议抓包检查工具](protocol-inspector.md) —— `inspect:protocol` 用法
- `core/docs/tsdk-update-runbook.md` —— TSDK 换包的完整流程
