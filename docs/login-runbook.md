# 登录与运行手册（code-keeper / 官方 Windows QQ / 微信长凭据）

> 读者：首次部署或接手维护的用户、agent。读完这一篇即可完成「扫码一次 → 长期自动挂机 → 更新不重登」的完整闭环。
> 细节协议与实现见 [code-keeper.md](code-keeper.md) 与 [session-host.md](session-host.md)；本文只讲怎么用。

## 1. 链路总览

```
微信扫码(1次) ─┐
              ├─> code-keeper :6001 ──POST /code──> core 主进程 :6060 <──> Web 面板 :6060
官方 Windows QQ ─┘   （存长凭据/Helper 重签Code）           │
                                              start(code)
                                                           v
                                              session-host :6002
                                                           │  托管 Worker 子进程
                                                           v
                                                    QQ 农场游戏服务器（WS+心跳）
```

- 登录 Code 是**一次性**的：core 每次启动/重连都向 keeper 要一个全新 Code。
- **微信**：keeper 保存 loginBuffer + refreshToken，每 60 秒巡检、到期前 5 分钟自动滚动令牌，随时可换新 Code。
- **QQ**：官方 Windows QQ 客户端 + CodeHelper 本机捕获签到码（NapCat 路线已随上游停止维护而下线，见第 4 章）。
- core 配置 `FARM_CODE_KEEPER_URL` 后，Code 失效 / 被踢 / 登录被拒 / 心跳超时会**自动**向 keeper 取新 Code 重登（QQ、微信通用），无需人工点启动。

## 2. 端口约定

| 服务 | 默认端口 | 说明 |
| --- | --- | --- |
| 主服务 / Web 面板 | `6060` | 唯一需要对用户暴露的端口（`ADMIN_PORT` 可覆盖） |
| code-keeper | `6001` | 仅本机（`CODE_KEEPER_PORT` 可覆盖） |
| session-host | `6002` | 仅本机（`SESSION_HOST_PORT` 可覆盖） |

## 3. 首次部署（Windows）

1. 安装 Node 20+、pnpm（或 corepack）。
2. 克隆仓库后 `pnpm install`。
3. 构建并启动三个服务（也可以随时**双击 `keeper.bat`** 打开中文菜单，选序号操作，无需记命令）：
   ```powershell
   .\keeper.ps1 build        # 首次或更新代码后构建 core + web
   .\keeper.ps1 start all    # keeper -> session-host -> 主挂机
   ```
4. 打开面板 `http://127.0.0.1:6060`，默认 `admin` / `admin`，立即改密码。
5. 按下面的章节绑定 QQ / 微信账号。

启动顺序永远是 **keeper → host → bot**；`keeper.ps1 start all` 已按此顺序并做健康检查。

## 4. QQ 多号：官方 Windows QQ + CodeHelper（当前可用路线）

> 背景：NapCat 于 2026-11 被官方停止维护并清场，其 Linux 会话签码接口（getOpenAuth）也被服务端关闭（实测 110201 未登录），容器路线已下线。改用官方 Windows QQ 客户端 + QQFarmCodeHelper 捕获同步。

### 4.1 准备

1. 安装官方 Windows QQ（https://im.qq.com/pcqq/index.shtml）。
2. 下载 CodeHelper v0.3.3：https://github.com/ccpopy/qq-farm-code-helper/releases（`QQFarmCodeHelper-v0.3.3-setup.exe` 或 portable 版；下载慢可在 Helper 自身的「应用更新」里配 GitHub 加速前缀）。
3. 保持 core 三服务在线：`keeper.ps1 start all`。

### 4.2 添加账号（每个 QQ 号重复一次）

1. Windows QQ 登录要挂的 QQ 号（切换账号在 QQ 主界面左上角头像处，已登录过的号切回不重扫）。
2. 打开 CodeHelper →「服务器设置」填上游地址 `http://127.0.0.1:6060`，再从面板左侧边栏底部复制当前登录 Token 填入，「测试连接」通过后保存。
3. 点「启动代理」→ 在 QQ 里打开「QQ经典农场」小程序 → Helper 自动捕获本次登录 Code 并同步到服务器：首次同步会**自动在面板创建账号**并调用启动接口；重复同步则按平台+身份复用原账号，只更新 Code。
4. 面板账号列表里确认该 QQ 已在运行。

### 4.3 Code 失效后的日常续签

- 保持 CodeHelper 与官方 QQ 在线；农场登录态失效时，在官方 QQ 里点一次「重新登录」（或重开农场小程序），Helper 捕获新 Code 自动同步并重启账号。
- 也可以关闭 Helper 的「自动同步」，在账号行点「获取 Code」后复制，到面板手动更新 Code。

### 4.4 QQ 常见问题

| 现象 | 处理 |
| --- | --- |
| Helper 同步后账号被踢 | NapCat 容器还在挂同一号会互踢：`keeper.ps1 napcat stop` 停掉容器（本路线已下线 NapCat） |
| Helper「测试连接」失败 | 面板未启动或 Token 过期：重新从面板侧边栏复制 Token |
| QQ 里打不开农场小程序 | 检查 Helper 代理是否已「启动代理」，且 QQ 为官方最新版 |
## 5. 微信长凭据绑定（也只扫一次码）

```powershell
pnpm code-keeper bind-wx --id <账号id> --name <备注> --channel appstore2
```

- 二维码保存在 keeper 数据目录并打印路径，用微信扫码确认即可；之后续期/换 Code 全自动。
- 报 `-107` 设备身份错误：先 `node tools/wx-import-identity.cjs` 导入本机官方客户端抓包的设备身份再重试。
- 旧账号已在 core 本地存过凭据：`pnpm code-keeper import-wx --id <账号id> --core-data core/data --source-id <core账号id>` 免扫码导入。
- **唯一需要人工的场景**：微信授权被服务端吊销（keeper 标记 `NEEDS_RESCAN`/blocked，账号日志会写明）→ 重新 `bind-wx` 扫一次。

## 6. 日常运行与自动重登

- 账号开启后 `autoStart` 落盘；主进程/机器重启后 `keeper.ps1 start all` 会自动恢复全部账号。
- 运行中出现 **Code 失效（登录被拒）、`ws_400`、被踢下线、心跳超时断线**：主进程约 1.2 秒后自动向 keeper 取新 Code 重启 Worker（QQ/微信通用）；临时失败按 3s→60s 退避重试，最多 8 次。
- 仍需人工的情况只有三类：微信授权被吊销（重新 bind-wx）、官方 QQ 在 Helper 捕获时未登录（重新登录 QQ）、keeper 进程没起（先 `start keeper`）。
- 节奏可用环境变量调：`FARM_KEEPER_RELOGIN_DELAY_MS`（默认 1200）、`FARM_KEEPER_RELOGIN_RETRY_MS`（默认 3000）。


### 保持启动：守护与开机自启

三服务是隐藏窗口的后台进程，关掉终端不会带走它们；但进程崩溃、电脑重启后没人拉起。两个开关解决：

```powershell
.\keeper.ps1 watch start      # 守护：每 20 秒巡检，连续 2 次异常自动拉起，失败按 60s→600s 退避（start all 会自动开启）
.\keeper.ps1 autostart install  # 开机自启：登录 Windows 后自动 start all + 守护（计划任务 QQFarmKeeperAutostart）
.\keeper.ps1 watch status     # 查看守护与三服务状态
.\keeper.ps1 watch stop       # 停止守护
```

- `stop` / `restart` 任意服务时会**先停守护**，保证“想停就停得住”；`restart all` / `start all` 会再把守护开起来。单独 `restart bot` 后守护处于关闭状态，脚本会提示需要时再 `watch start`。
- 守护日志：`keeper-watch.out.log`；巡检间隔可用 `WATCH_INTERVAL_SEC` 调整（最小 5 秒）。
- 卸载自启：`.\keeper.ps1 autostart uninstall`。
## 7. 更新流程（重要）

按改动范围选重启对象，**更新代码后必须先构建再重启**——`keeper.ps1` 只在产物缺失时自动构建，产物已存在时直接复用旧产物：

| 改动范围 | 操作 | 是否断线 |
| --- | --- | --- |
| 面板 / 主进程 / 自动化逻辑 | `.\keeper.ps1 build` → `restart bot` | 不断线，不换 Code |
| Worker 协议 / TSDK / 客户端版本 | `.\keeper.ps1 build` → `restart host`（或 `restart all`） | Worker 重启，keeper 自动换新 Code 登录 |
| 依赖锁文件变化 | `pnpm install` 后再按上面两类处理 | — |

- 游戏版本升级不等于要重新扫码：keeper 的微信凭据与官方 QQ 登录态都和游戏版本无关，Worker 重启后自动用新版本登录。
- 只 `restart bot` 时 session-host 里的旧 Worker 仍在跑旧代码，新版本不会生效——这是“更新后没生效”的最常见原因。
- keeper 自身重启不需要新 Code；停机期间取码会失败，所以 `start all` 先起 keeper。

## 8. 备份与迁移

- 运行数据都在本地目录：`core/data/`（账号/配置/账本）、`core/data/code-keeper/`（微信长凭据）。QQ 侧登录态在官方 Windows QQ 客户端里，由 CodeHelper 负责捕获签到码。
- 升级或迁移前先 `keeper.ps1 stop all`，把上述三个目录整体拷走即可；换机器后原样放回再启动，**全部账号无需重新扫码**。
- 这些目录含凭据，不要提交仓库或外传。

## 9. 排障速查

| 现象 | 看哪里 / 处理 |
| --- | --- |
| 账号起不来 | 账号日志搜 `keeper_code_fetch` / `keeper_auto_relogin_failed` / `keeper_auto_relogin_blocked`，按日志里的原因处理 |
| 面板打不开 | `keeper.ps1 status`；端口 6060 被占用会有明确提示（`ADMIN_PORT` 可改） |
| 微信报 `-107` | `node tools/wx-import-identity.cjs` 导入设备身份 |
| 全部号同时掉线 | 先 `keeper.ps1 status` 看三个服务健康；再看 CodeHelper 与官方 QQ 是否在线 |
| 疑似跑旧代码 | 确认 `keeper.ps1 build` 的执行时间晚于代码更新，然后 `restart host` |

## 10. 给维护 agent 的阅读指引

- 取码/续期/绑定实现：`core/src/code-keeper/`、`core/src/services/wx-login/`。
- 启动/自动重登：`core/src/runtime/account-startup.ts`、`core/src/runtime/keeper-recovery.ts`、`core/src/runtime/wx-kickout-recovery.ts`。
- 契约测试（改动后必须保持通过）：`core/tests/code-keeper.test.js`、`core/tests/keeper-recovery.test.js`、`core/tests/session-host.test.js`。
- 端口/脚本的静态契约集中在 `core/tests/code-keeper.test.js` 的「相关文件与脚本契约存在」用例，改端口或脚本入口时同步更新它。
