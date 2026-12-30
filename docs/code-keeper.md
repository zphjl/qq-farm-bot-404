# Code Keeper：独立微信 / QQ 登录 Code 保活服务

`code-keeper` 是一个与 core 主服务分离的独立 Node 进程，只做两件事：

- **微信**：持有扫码得到的长凭据（`loginBuffer` + `refreshToken`），到期前只滚动令牌，按需签发新的一次性游戏 Code；
- **QQ**：通过 NapCat 的 `qq-miniapp-openauth` 插件 `/miniapp` 接口，用 NapCat 当前登录的 QQ 会话重签 Code。

它不持有游戏 WebSocket，也不跑农场任务。这样开发时重启 core 不会消耗掉登录现场：core 启动前向 keeper 要一个新 Code 即可。

> 登录 Code 仍是一次性的：keeper 每次 `/code` 都会换一个新 Code。开发服务重启后需要重新登录（通常 1～3 秒），不需要重新扫码。
> 同一账号不要同时跑正式实例和开发实例，后登录的会把先登录的踢下线；建议开发使用独立测试账号或独立 `FARM_DATA_DIR`。

## 1. 构建并启动

```bash
pnpm -C core build:ts
pnpm code-keeper            # 等价于 node core/dist/code-keeper/index.js serve
```

默认监听 `127.0.0.1:8788`，数据目录 `core/data/code-keeper/`（已被 `.gitignore` 忽略，含凭据，不要提交或外传）。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CODE_KEEPER_PORT` | `8788` | 监听端口 |
| `CODE_KEEPER_HOST` | `127.0.0.1` | 监听地址；非本机监听必须同时设置 `CODE_KEEPER_TOKEN` |
| `CODE_KEEPER_DATA_DIR` | `core/data/code-keeper` | 账号索引与凭据存放目录 |
| `CODE_KEEPER_TOKEN` | 空 | 可选管理令牌；设置后 `/status`、`/code`、`/refresh` 需带 `Authorization: Bearer <token>` |
| `CODE_KEEPER_TICK_MS` | `60000` | 微信凭据到期前巡检周期（到期前 5 分钟滚动令牌） |

HTTP 接口：

- `GET /health`：存活检查（无需令牌）
- `GET /status`：已绑定账号与状态（不返回任何凭据、Token、完整 openid/QQ 号）
- `POST /code`：`{ accountId?, name?, platform?, uin? }` → `{ ok, data: { code, platform, provider, accountId, issuedAt } }`
- `POST /refresh`：`{ accountId }` → 手动触发一次微信凭据续期

## 2. 绑定微信账号

首次扫码绑定一次即可，之后 keeper 自动管理凭据：

```bash
pnpm code-keeper bind-wx --id <账号id> --name <备注名> --channel appstore2
```

- 命令会把二维码保存到 `core/data/code-keeper/qr-<账号id>.jpg`，用微信扫码并在手机确认；
- `--channel` 可选支持自动续期的渠道：`appstore`（默认）、`appstore2`、`gameassist`；
- 如果报设备身份 `-107`，按日志提示先用 `node tools/wx-import-identity.cjs` 导入本机官方客户端抓包或换 `appstore2` 渠道重试；
- `--id` 建议与 core 里该账号的 `id` 一致；不一致时 core 会再按 `name`、`uin` 回退匹配。

如果 core 里已经扫码并保存过微信凭据，可以直接导入、不用重新扫码：

```bash
pnpm code-keeper import-wx --id <账号id> --core-data core/data --source-id <core账号id>
```

导入后请确保 core 不再自行滚动同一账号的 refresh token（推荐 core 使用独立 `FARM_DATA_DIR`，只从 keeper 取 Code）。

## 3. 绑定 QQ 账号

QQ 侧需要 NapCat 已运行并装有仓库内置插件 `qq-miniapp-openauth`（见 `napcat/`），且 NapCat 当前登录的就是要挂的 QQ 号：

```bash
pnpm code-keeper bind-qq \
  --id <账号id> \
  --name <备注名> \
  --uin <QQ号> \
  --endpoint http://127.0.0.1:6099/plugin/qq-miniapp-openauth/api \
  --token <插件令牌>
```

- 插件令牌位于 NapCat 容器 `/app/napcat-auth/token`（`docker exec <napcat容器> cat /app/napcat-auth/token`）；
- `bind-qq` 会先请求插件的 `/status` 校验 `uin` 与 `ready`，不匹配会拒绝绑定；离线/只支持外部服务时可用 `--skip-check`；
- `/code` 调用 `/miniapp` 重签 Code，并校验返回的 `uin` 必须与绑定账号一致，防止 NapCat 换了号后把 A 的 Code 发给 B；
- 一个 NapCat 实例同一时间只能签当前登录的 QQ；挂多个 QQ 需要多个 NapCat 实例（各自绑定不同 endpoint）或手动切换后重新绑定。

外部 `qq-miniapp-auth` 服务如不支持 `/status`，可传 `--skip-check` 并直接用 `--endpoint` 指向其地址（可用 `--path` 指定取码路径，默认 `/miniapp`）。

## 4. 常用命令

```bash
pnpm code-keeper list                 # 查看绑定状态（隐藏凭据）
pnpm code-keeper remove --id <账号id>  # 移除绑定（含微信凭据）
pnpm code-keeper bind-wx --help
```

## 5. 让 core 使用 code-keeper

启动 core 时设置：

```bash
# Linux / macOS
export FARM_CODE_KEEPER_URL=http://127.0.0.1:8788
# 若 keeper 设置了 CODE_KEEPER_TOKEN
export FARM_CODE_KEEPER_TOKEN=<同一令牌>
pnpm dev:core

# Windows PowerShell
$env:FARM_CODE_KEEPER_URL="http://127.0.0.1:8788"
pnpm dev:core
```

行为：

1. `startAccount` / `restartAccount` / 服务启动自动恢复账号时，core 先向 keeper `POST /code`；
2. keeper 成功返回新 Code：worker 用新 Code 登录，core 不读取也不修改本地微信凭据；
3. keeper 未配置、或明确返回 `ACCOUNT_NOT_FOUND`（未绑定该账号）：回退原有逻辑（微信走本地凭据启动前换 Code，QQ 沿用旧 Code）；
4. keeper 在线但取码失败（凭据过期/被吊销、NapCat 未登录、送回 QQ 号不一致等）：启动失败并在日志/账号日志给出原因，不静默使用已作废的旧 Code；
5. 新增账号时刚扫码得到的新 Code（`freshCode: true`）不经过 keeper，直接用本次新 Code 启动。

开发前端只需 `pnpm -C web dev`（Vite HMR，代理到 3007），本来就不会重启 core；后端改代码后重启 core 时由 keeper 重新签发 Code。

> 设置 `FARM_CODE_KEEPER_URL` 后，core 会停用本地微信后台续期与被踢自动连回，避免 core 与 keeper 同时滚动同一份 refresh token；此时微信凭据的续期和重新取 Code 完全由 keeper 负责（掉线后重新点击启动即可向 keeper 取新 Code）。去掉该环境变量即恢复 core 本地模式。

## 6. Windows 一键启停（PowerShell / CMD）

仓库根目录提供 `keeper.ps1`（PowerShell）和 `keeper.bat`（CMD 封装），可分别或一起管理 `code-keeper`、`session-host`（见 [session-host.md](session-host.md)）与主挂机进程（`node core/client.js`）：

```powershell
# PowerShell（可只写参数组合，也可省略 --）
.\keeper.ps1 start all       # 启动全部：code-keeper -> session-host -> 主挂机
.\keeper.ps1 start keeper    # 只启动 code-keeper
.\keeper.ps1 start host      # 只启动 session-host
.\keeper.ps1 start bot       # 只启动主挂机进程
.\keeper.ps1 stop all        # 停止全部：主挂机 -> session-host -> code-keeper
.\keeper.ps1 stop keeper     # 只停止 code-keeper
.\keeper.ps1 stop host       # 只停止 session-host
.\keeper.ps1 stop bot        # 只停止主挂机进程
.\keeper.ps1 restart all
.\keeper.ps1 status          # 查看 PID、端口、健康检查、数据目录
.\keeper.ps1 logs keeper -Tail 40
```

```bat
:: CMD / 双击运行（无参数会打开中文菜单）
keeper.bat start all
keeper.bat stop keeper
keeper.bat status
```

脚本行为：

- 后台运行时使用 `node core/dist/code-keeper/index.js serve`、`node core/dist/session-host/index.js` 与 `node core/client.js`，日志写入仓库根目录 `keeper.*` / `host.*` / `bot.*`，PID 记录在 `keeper.pid` / `host.pid` / `bot.pid`；
- 缺少 `core` / `web` 构建产物时会自动执行 `pnpm -C core build:ts`、`pnpm -C web build`；
- 启动主挂机时自动把 `FARM_CODE_KEEPER_URL` / `FARM_SESSION_HOST_URL` 指向本机 keeper / session-host（若环境里已显式设置则保留），并把 `CODE_KEEPER_TOKEN` / `SESSION_HOST_TOKEN` 同步为 `FARM_CODE_KEEPER_TOKEN` / `FARM_SESSION_HOST_TOKEN`；
- 单独启动主挂机时若 keeper 未运行会给出警告，仍可启动但不影响独立管理；启动全部会先等 keeper 健康通过再拉起主挂机；
- 启动前检查端口占用与已在运行实例，重复启动会直接提示已运行；停止时用 `taskkill /T /F` 清理整个进程树；
- 支持用环境变量覆盖：`ADMIN_PORT`、`CODE_KEEPER_PORT`、`CODE_KEEPER_HOST`、`CODE_KEEPER_TOKEN`、`FARM_DATA_DIR`、`CODE_KEEPER_DATA_DIR`、`FARM_CODE_KEEPER_URL`。

## 7. 安全与边界

- keeper 默认只监听 `127.0.0.1`；对外暴露必须设置 `CODE_KEEPER_TOKEN`，并优先放在可信内网 / 反代之后；
- keeper 不提供任何返回长期凭据的接口，`/status` 只给脱敏信息；
- 微信 refresh token / `loginBuffer` 被微信服务端吊销（如 `42007` / 授权范围失效）后会被标记 `blocked`，必须重新运行 `bind-wx` 或 `import-wx`；
- QQ 本地登录态被 QQ 移除或 NapCat 掉线时 `/miniapp` 会失败，需要重新登录 NapCat；
- keeper 自身重启不需要新 Code（它只保存凭据/配置），但重启期间 core 启动请求会失败，请先启动 keeper；
- 本服务只解决“不用重新扫码拿 Code”，不代理游戏连接；若需要重启 core 时连 1 秒都不掉线，需要另做 WS Host（见方案 B，不在本最小版范围内）。
