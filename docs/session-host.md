# Session Host：独立保活账号 Worker 与游戏连接

`session-host` 是一个独立常驻的 Node 服务，用来解决“重启/更新主进程就要重新登录 QQ 账号”的问题。

它本身不解析游戏协议，而是把每个账号的挂机 Worker（`core/dist/core/worker.js`）作为独立子进程托管起来：

```text
QQ / 微信游戏服务器
        ▲  WebSocket + 心跳 + TSDK/ACE（由 worker 自己持有）
        │
┌───────┴─────────────────────────────┐
│ session-host（独立常驻进程）          │
│  ├── fork worker: 账号 1（在线）      │
│  ├── fork worker: 账号 2（在线）      │
│  └── 本地 HTTP + SSE 接口             │
└───────▲─────────────────────────────┘
        │ 发送 start / config_sync / api_call；接收 status / log / api_response
┌───────┴─────────────────────────────┐
│ core/client.js 主进程（可随时重启）    │
│  管理面板、账号库、调度与自动任务入口   │
└─────────────────────────────────────┘
```

- 主进程重启时，`session-host` 和它的 worker 子进程不会退出，游戏 WebSocket 与 25 秒心跳保持不断；
- 新主进程启动后会重新连上 `session-host`，对已存在的账号会话只同步配置并接回事件流/API，**不再重新取 Code，也不重启 worker**；
- 只有显式“重启账号”或 worker 自身掉线/被踢时才会结束旧 worker，此时才需要新的 Code（微信走 keeper/本地凭据，QQ 走 NapCat 重签或手动更新 Code）。

## 1. 启动

```bash
pnpm -C core build:ts
pnpm session-host           # 等价于 node core/dist/session-host/index.js
```

或使用根目录的一键脚本（同时管理 code-keeper、session-host、主挂机）：

```powershell
.\keeper.ps1 start host     # 只启动 session-host
.\keeper.ps1 start all      # 依次启动 code-keeper -> session-host -> 主挂机
.\keeper.ps1 stop host      # 只停止 session-host（会同时结束其托管的 worker）
.\keeper.ps1 status         # 查看三者 PID、端口、健康检查
```

默认监听 `127.0.0.1:8791`。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SESSION_HOST_PORT` | `8791` | 监听端口 |
| `SESSION_HOST_HOST` | `127.0.0.1` | 监听地址；非本机监听必须同时设置 `SESSION_HOST_TOKEN` |
| `SESSION_HOST_TOKEN` | 空 | 可选管理令牌；设置后接口需要 `Authorization: Bearer <token>` |
| `SESSION_HOST_WORKER_SCRIPT` | `core/dist/core/worker.js` | 可选，自定义 worker 入口脚本 |
| `FARM_DATA_DIR` | `core/data` | **必须与主进程一致**，worker 子进程会继承该环境变量读取账号配置与账本 |

## 2. 让主进程接入

启动主进程时设置：

```bash
export FARM_SESSION_HOST_URL=http://127.0.0.1:8791
# 如果 session-host 设置了 SESSION_HOST_TOKEN
export FARM_SESSION_HOST_TOKEN=<同一令牌>
pnpm dev:core
```

使用 `keeper.ps1` / `keeper.bat` 启动主挂机时会自动设置这两个变量（未显式提供时默认指向本机 8791）。
主进程仍可同时配置 `FARM_CODE_KEEPER_URL` 用于需要取新 Code 的场景（首次启动、显式重启 worker、微信掉线重签等）。

启动时如果 `session-host` 没有运行，主进程仍会启动，但 worker 无法创建；请先 `.\keeper.ps1 start host` 或直接用 `start all`。

## 3. 行为说明

- **主进程重启/升级**：只要 `session-host` 没停，已有 worker 继续在线，重启主进程后几秒内自动接回，不消耗新 Code；
- **自动启动账号**：主进程启动恢复 `autoStart` 账号时会先查询 `session-host`，账号已有在线会话就直接复用，跳过 keeper/本地凭据换 Code；
- **手动重启账号**：在面板点“重启”会带 `forceReconnect`，会停止旧 worker 并按正常流程取新 Code 后重新启动；
- **面板 API**：`callWorkerApi` 通过 HTTP + SSE 透传到宿主 worker，与原来的本地 IPC 协议一致（包括 Buffer 序列化）；
- **配置同步**：主进程修改账号/全局配置后会发送 `config_sync`，宿主转发给在线 worker 立即生效；
- **掉线/被踢**：worker 仍会照常上报 `ws_400`、`account_kicked`、`account_disconnected` 并退出，主进程收到后清理状态并按原逻辑触发自动连回/keeper/NapCat；
- **停止 session-host**：会结束全部托管 worker，所有在线游戏连接断开；下次启动 session-host 后账号需要重新登录 Code。

## 4. 重要边界

- **首次迁移需要重新登录一次**：之前主进程是 thread 模式，在线连接都在旧 `core/client.js` 进程里，无法热迁移到 session-host。请先用旧实例保持在线，准备好新 Code/NapCat 后停止旧实例，启动 `session-host` 再启动主进程并用新 Code 启动账号；之后主进程重启就不再需要新 Code。
- **session-host 自己重启（或机器重启）仍会丢失连接**：此时 worker 退出，需要重新提供 Code。
- **游戏协议 / TSDK / 客户端版本升级**：正在运行的 worker 仍使用旧代码；要应用新版本必须重启对应 worker（或重启 session-host），这同样需要新 Code。主进程业务逻辑、面板、自动化策略代码的更新不受影响，重启主进程即可。
- **不要同时运行两套会接管同一账号的实例**：同一账号在游戏侧只允许一条有效连接；迁移前先停旧主进程。
- 本服务只在本机/可信内网使用，不要直接暴露到公网；`session-host` 不返回任何登录 Code 或凭据。

## 5. 本地接口

- `GET /health`：存活检查
- `GET /sessions`：当前托管的账号会话列表（accountId、pid、name、platform、startedAt、alive，不含 Code）
- `GET /events`：SSE 事件流（`ready`、`message`、`exit`、`worker_error`），支持 `?since=<seq>` 重连补发最近事件
- `POST /sessions/:accountId/message`：向 worker 转发 `start` / `stop` / `config_sync` / `api_call` / `reload_config` 等消息
- `POST /sessions/:accountId/kill`：强制结束指定 worker
- `POST /shutdown`：立即停止全部 worker 并退出宿主
