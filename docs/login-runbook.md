# 登录与运行手册（code-keeper / NapCat / 微信长凭据）

> 读者：首次部署或接手维护的用户、agent。读完这一篇即可完成「扫码一次 → 长期自动挂机 → 更新不重登」的完整闭环。
> 细节协议与实现见 [code-keeper.md](code-keeper.md) 与 [session-host.md](session-host.md)；本文只讲怎么用。

## 1. 链路总览

```
微信扫码(1次) ─┐
              ├─> code-keeper :6001 ──POST /code──> core 主进程 :6000 <──> Web 面板 :6000
NapCat QQ(1次)─┘   （存长凭据/重签Code）                    │
                                              start(code)
                                                           v
                                              session-host :6002
                                                           │  托管 Worker 子进程
                                                           v
                                                    QQ 农场游戏服务器（WS+心跳）
```

- 登录 Code 是**一次性**的：core 每次启动/重连都向 keeper 要一个全新 Code。
- **微信**：keeper 保存 loginBuffer + refreshToken，每 60 秒巡检、到期前 5 分钟自动滚动令牌，随时可换新 Code。
- **QQ**：keeper 调 NapCat 插件 `/miniapp` 用当前 QQ 登录态重签 Code；QQ 登录态保存在 NapCat 容器里。
- core 配置 `FARM_CODE_KEEPER_URL` 后，Code 失效 / 被踢 / 登录被拒 / 心跳超时会**自动**向 keeper 取新 Code 重登（QQ、微信通用），无需人工点启动。

## 2. 端口约定

| 服务 | 默认端口 | 说明 |
| --- | --- | --- |
| 主服务 / Web 面板 | `6000` | 唯一需要对用户暴露的端口（`ADMIN_PORT` 可覆盖） |
| code-keeper | `6001` | 仅本机（`CODE_KEEPER_PORT` 可覆盖） |
| session-host | `6002` | 仅本机（`SESSION_HOST_PORT` 可覆盖） |
| NapCat WebUI | `6101` 起 | 每个 QQ 号一个端口，在 `napcat-accounts.json` 里配置（容器内固定 6099） |

## 3. 首次部署（Windows）

1. 安装 Node 20+、pnpm（或 corepack）、Docker Desktop（跑 NapCat 用）。
2. 克隆仓库后 `pnpm install`。
3. 构建并启动三个服务（也可以随时**双击 `keeper.bat`** 打开中文菜单，选序号操作，无需记命令）：
   ```powershell
   .\keeper.ps1 build        # 首次或更新代码后构建 core + web
   .\keeper.ps1 start all    # keeper -> session-host -> 主挂机
   ```
4. 打开面板 `http://127.0.0.1:6000`，默认 `admin` / `admin`，立即改密码。
5. 按下面的章节绑定 QQ / 微信账号。

启动顺序永远是 **keeper → host → bot**；`keeper.ps1 start all` 已按此顺序并做健康检查。

## 4. QQ 多号一键（推荐，挂 N 个 QQ 就填 N 行）

### 4.1 配置账号清单

复制模板并填入真实 QQ 号（uin）：

```powershell
.\keeper.ps1 napcat init      # 从模板生成 napcat-accounts.json
notepad napcat-accounts.json  # 把 4 个 uin 改成真实 QQ 号
```

```json
{
  "image": "qqfarm-napcat:latest",
  "accounts": [
    { "id": "qq1", "name": "QQ一号", "uin": "1234500001", "port": 6101 },
    { "id": "qq2", "name": "QQ二号", "uin": "1234500002", "port": 6102 },
    { "id": "qq3", "name": "QQ三号", "uin": "1234500003", "port": 6103 },
    { "id": "qq4", "name": "QQ四号", "uin": "1234500004", "port": 6104 }
  ]
}
```

字段说明：`id` 是 keeper/面板里的账号 id（字母数字_-）；`uin` 是 QQ 号（5-20 位数字）；`port` 是该号 NapCat WebUI 的宿主机端口，互不重复即可；`image` 缺省 `qqfarm-napcat:latest`（由仓库 `napcat/Dockerfile` 构建，已内置 `qq-miniapp-openauth` 插件）；`baseImage` 是底包来源，缺省 `fanstudio2077/napcat-docker:latest`（社区维护的官方副本，见下）。

真实清单与登录态目录（`napcat/data/`）已加入 `.gitignore`，不会提交。

### 4.2 一键启动 + 扫码 + 自动绑定

```powershell
.\keeper.ps1 napcat all
```

脚本会依次：
1. 拉取 NapCat 底包并构建镜像（官方 Hub 源已下架；keeper 自动多源尝试，daemon 全部失败时自动回退 `tools/napcat-oci-pull.sh` 手动组装器——curl 分块断点续传 + docker load，实测可用）；
2. 为每个账号启动一个容器 `qqfarm-napcat-<id>`，端口 `610x -> 6099`，登录态持久化在 `napcat/data/<id>/`（重启容器不用重扫）；
3. 轮询每个号的插件状态；**未登录的号会在控制台打印 WebUI 地址和 token**：
   - 浏览器打开 `http://127.0.0.1:610x`，用打印的 token 登录 WebUI，用对应 QQ 扫码；
   - 或 `docker logs -f qqfarm-napcat-<id>` 直接扫终端里的二维码；
4. 某个号就绪（ready 且 uin 匹配）后**自动执行 bind-qq**，把 endpoint/token 写进 keeper。

也可以分步执行：`napcat start`（只起容器）→ 各号扫码 → `napcat bind`（等待并绑定）。
辅助命令：`napcat status`（容器/插件状态表）、`napcat logs`、`napcat stop`、`napcat restart`（停止后登录态保留）。

### 4.3 面板添加 QQ 账号

绑定完成后，在面板「设置 → 系统设置 → 登录设置」开启 QQ 扫码登录（NapCat 地址填任一实例的插件地址，例如 `http://127.0.0.1:6101/plugin/qq-miniapp-openauth/api`，签名留空即可用插件 token 模式），然后面板加号 → QQ → 扫码一次即可建号启动。之后该账号的启动/重登全部走 keeper。

> 说明：面板 QQ 扫码走的是「NapCat 接口地址 + 接口签名」的登录设置；keeper 一键绑定走的是插件 token。两条路都通向同一个 NapCat 登录态，日常挂机只依赖 keeper 绑定。

### 4.4 QQ 常见问题

| 现象 | 处理 |
| --- | --- |
| `QQ_UIN_MISMATCH` | 容器里登录的不是配置的号：在 WebUI 退出并用正确 QQ 登录 |
| `QQ_NOT_READY` / 一直等不到就绪 | 插件未加载或 QQ 未登录：`napcat logs` 看报错，确认插件白名单已注入 |
| 扫码后马上又掉 | QQ 风控/异地：换固定设备常驻，不要频繁 logout；容器数据目录要持久化 |
| 一个号想换绑 | 改 `napcat-accounts.json` 后 `napcat restart` + `napcat bind` |
| NapCat 镜像构建/拉取 403 | 官方 `mlikiowa/napcat-docker` 已于 2026-11 从 Hub 下架且 NapCat 官方停止维护；脚本按社区副本与加速源自动尝试，仍失败时用 `NAPCAT_BASE_IMAGE` 或清单里的 `baseImage` 指向可用副本。可用 `bash tools/napcat-mirror-probe.sh` 探测社区副本是否恢复（输出 FOUND 即可用） |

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
- 仍需人工的情况只有三类：微信授权被吊销（重新 bind-wx）、NapCat 掉线/换号（重新登录对应容器）、keeper 进程没起（先 `start keeper`）。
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
- NapCat 容器自带 `--restart unless-stopped`，Docker 运行时掉线会自行重启，不归守护管；`napcat stop` 停掉的容器守护也不会去动。
- 卸载自启：`.\keeper.ps1 autostart uninstall`。
## 7. 更新流程（重要）

按改动范围选重启对象，**更新代码后必须先构建再重启**——`keeper.ps1` 只在产物缺失时自动构建，产物已存在时直接复用旧产物：

| 改动范围 | 操作 | 是否断线 |
| --- | --- | --- |
| 面板 / 主进程 / 自动化逻辑 | `.\keeper.ps1 build` → `restart bot` | 不断线，不换 Code |
| Worker 协议 / TSDK / 客户端版本 | `.\keeper.ps1 build` → `restart host`（或 `restart all`） | Worker 重启，keeper 自动换新 Code 登录 |
| 依赖锁文件变化 | `pnpm install` 后再按上面两类处理 | — |

- 游戏版本升级不等于要重新扫码：keeper 的微信凭据与 NapCat 登录态都和游戏版本无关，Worker 重启后自动用新版本登录。
- 只 `restart bot` 时 session-host 里的旧 Worker 仍在跑旧代码，新版本不会生效——这是“更新后没生效”的最常见原因。
- keeper 自身重启不需要新 Code；停机期间取码会失败，所以 `start all` 先起 keeper。

## 8. 备份与迁移

- 运行数据都在本地目录：`core/data/`（账号/配置/账本）、`core/data/code-keeper/`（微信长凭据）、`napcat/data/`（QQ 登录态）。
- 升级或迁移前先 `keeper.ps1 stop all`，把上述三个目录整体拷走即可；换机器后原样放回再启动，**全部账号无需重新扫码**。
- 这些目录含凭据，不要提交仓库或外传。

## 9. 排障速查

| 现象 | 看哪里 / 处理 |
| --- | --- |
| 账号起不来 | 账号日志搜 `keeper_code_fetch` / `keeper_auto_relogin_failed` / `keeper_auto_relogin_blocked`，按日志里的原因处理 |
| 面板打不开 | `keeper.ps1 status`；端口 6000 被占用会有明确提示（`ADMIN_PORT` 可改） |
| 微信报 `-107` | `node tools/wx-import-identity.cjs` 导入设备身份 |
| 全部号同时掉线 | 先 `keeper.ps1 status` 看三个服务健康；再 `napcat status` 看 QQ 容器 |
| 疑似跑旧代码 | 确认 `keeper.ps1 build` 的执行时间晚于代码更新，然后 `restart host` |

## 10. 给维护 agent 的阅读指引

- 取码/续期/绑定实现：`core/src/code-keeper/`、`core/src/services/wx-login/`、`napcat/plugins/qq-miniapp-openauth/`。
- 启动/自动重登：`core/src/runtime/account-startup.ts`、`core/src/runtime/keeper-recovery.ts`、`core/src/runtime/wx-kickout-recovery.ts`。
- 契约测试（改动后必须保持通过）：`core/tests/code-keeper.test.js`、`core/tests/keeper-recovery.test.js`、`core/tests/session-host.test.js`。
- 端口/脚本的静态契约集中在 `core/tests/code-keeper.test.js` 的「相关文件与脚本契约存在」用例，改端口或脚本入口时同步更新它。
