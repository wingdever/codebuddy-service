# codebuddy-service

CodeBuddy 在服务器 / 桌面宿主上的独立执行服务：独占 CodeBuddy CLI 的登录态与凭据、worker 实例配置、ACP 会话和报告历史，对外只暴露 HTTP/SSE。`agent` core 的路由层是它的消费者，只持有治理事实（Task / Assignment / Report、`router_holder`、治理会话）。

## 职责

- CodeBuddy CLI 的安装、版本与 OAuth 登录态（`status` 查看登录与 CLI 状态）
- worker 实例：每个实例绑定一个工作区目录，可覆盖 args/env，实例序号在 `workspace_id` 内递增，id 形如 `codebuddy:<workspace_id>:<instance>`
- ACP 会话：同一 `sessionKey` 复用同一个 CodeBuddy 会话，支持 resume；直接对话的 chat 会话按需开关
- 报告历史（`data/reports-codebuddy.db`，SQLite WAL）与 SSE 重放
- 进程单实例锁（`data/run-codebuddy.lock`）与 bearer token（`data/service-token`，0600）
- systemd user unit 模板（`deploy/codebuddy-service.service.tpl`）

## 不负责

- Task / Assignment / Report 治理、`router_holder`、治理会话回灌：留在 `agent`
- 决定派哪个实例、何时取消 Task：由 `agent` 的 RouterRuntime 调用本服务的 HTTP 面
- 沙箱：worker 以 CodeBuddy 自身的权限模式运行，权限边界由 CodeBuddy 侧配置决定

## 配置

`codebuddy.json` 位于仓库根（不随 git 提交；从 `codebuddy.example.json` 复制）：

```json
{
  "host": "127.0.0.1",
  "port": 18870,
  "worker": {
    "name": "CodeBuddy",
    "description": "External CodeBuddy agent over ACP with full host permissions",
    "command": "codebuddy",
    "args": ["--acp", "--permission-mode", "bypassPermissions"],
    "env": {}
  },
  "instances": []
}
```

可用 `CODEBUDDY_SERVICE_CONFIG` 指向别的配置文件，`CODEBUDDY_SERVICE_TOKEN` 覆盖 bearer token。

## CLI

```bash
node src/cli.js serve [--host 127.0.0.1] [--port 18870] [--config codebuddy.json] [--quiet]
node src/cli.js instances [--config codebuddy.json]
node src/cli.js status [--config codebuddy.json]
```

`serve` 启动常驻服务（systemd unit 的入口）；`instances` 列出当前实例；`status` 显示配置、token、CodeBuddy CLI 版本与登录态。

## 每日签到与免费额度

`src/checkin.js` 复用服务端 CodeBuddy CLI 的 OAuth 凭据（`~/.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`，可用 `CODEBUDDY_AUTH_FILE` 覆盖），完成 WorkBuddy「Buddy 加油站」每日签到领积分：先查 `checkin-activity-status`，未签再领 `daily-checkin`，结果与最近状态缓存在 `data/checkin.json`。

- CLI：`node src/cli.js checkin [--json]`（默认查后领）；`node src/cli.js checkin status --json`（只查不领）；`node src/cli.js quota [--json]` 查账户剩余积分。
- HTTP：`GET /api/checkin` 实时查状态；`POST /api/checkin` 签到；`GET /api/quota` 查剩余积分（`/billing/meter/get-user-resource-summary` 的 `TotalCredits` 与 `CreditGroups` 明细，缓存 `data/quota.json`）；`/api/status` 附带上次签到与积分结果。
- 控制台：顶栏显示剩余积分（含套餐名）、连续签到天数、今日是否已签，并提供「签到」按钮。
- 定时：`deploy/codebuddy-checkin.service.tpl` + `.timer.tpl` 默认每天 08:05 自动签到（`Persistent=true` 补跑）。

## Web 控制台

服务自带一个零依赖的控制台（`web/`）：`GET /` 返回页面，用 `data/service-token` 经 `POST /api/login` 登录（`codebuddy_session` 签名 cookie，HttpOnly、SameSite=Strict，7 天）。页面包含：

- 服务状态：在线、CodeBuddy CLI 版本、登录态（凭据文件是否存在）、实例/运行中/会话数
- 实例：列表、新建（workspace_id + 工作区路径）、删除（有运行中会话时拒绝）
- 直接对话：选实例开 chat、流式显示文本/推理/工具调用、关闭对话；会话与事件历史落在 `data/reports-codebuddy.db`（`chat_sessions` / `chat_events`），工具载荷在 `data/chat-payloads/`，重启后可列出并恢复
- 派工：选实例派一条 Assignment，实时看进度与 Report
- 报告历史：`GET /api/reports` 的最近 100 条

## HTTP / SSE

除 `/health`、静态页面、`/api/login`、`/api/auth`、`/api/logout` 外均需 `Authorization: Bearer <data/service-token>` 或登录 cookie；带 cookie 的写请求校验同源 `Origin`。

| 路由 | 作用 |
|---|---|
| `GET /health` | 存活与运行中会话数，公开 |
| `GET /api/auth` | 是否已登录（cookie 有效），公开 |
| `POST /api/login` | `{ token }` 换取 `codebuddy_session` cookie，公开 |
| `POST /api/logout` | 清除 cookie，公开 |
| `GET /api/status` | 服务状态、CodeBuddy CLI 版本、登录态与计数 |
| `GET /api/reports?limit=100` | 最近报告历史（按 seq 倒序） |
| `/api/sysmgr/*` | 受控代理到本机 `sysmgr`（`http://127.0.0.1:5180/api/*`，复用控制台登录态/bearer 鉴权）；供手机查看安全事实、提议并转交设备签名决定 |
| `GET /instances` | 列出 worker 实例 |
| `POST /instances` | 新建实例：`{ workspace_id, workspace, name?, description? }`，序号在 `workspace_id` 内递增 |
| `DELETE /instances/:workspace_id/:instance` | 删除实例；有运行中 Assignment 或会话时返回 409 |
| `POST /assignments` | 派工：`{ assignmentId, prompt, cwd?, workspace_id?, instance?, sessionKey?, resumeSessionId? }` |
| `GET /assignments/subscribe?since=<seq>` | SSE 订阅 `report` / `progress` / `chat` / `chat_end` 帧，支持报告重放 |
| `POST /assignments/:id/cancel` | 取消在跑 Assignment |
| `GET /assignments/:id/progress` | 查询某次 Assignment 的进度快照（运行中文本尾段、最近工具调用、ACP 会话 id；含最近报告） |
| `DELETE /task-sessions/:sessionKey` | 关闭并移除某个 Task 会话 |
| `GET /sessions` | 最近 50 条直接对话会话：`sessionId`、实例名/ID、标题、创建/更新时间、是否 active |
| `POST /sessions` | 打开直接对话（`{ cwd?, workspace_id?, instance? }`） |
| `POST /sessions/:id/resume` | 恢复历史对话（内存无会话时按记录的 ACP session id 尝试 resume） |
| `GET /sessions/:id/events?since=<seq>` | 该对话的事件流（`seq > since`）：`user`、`text`、`reasoning`、`tool_call`、`turn_end`；用于历史回看与断线补发 |
| `GET /sessions/:id/events/:seq/payload` | 按需取某个工具调用事件的输入 / 结果正文 |
| `GET /sessions/:id/messages` | 该对话的文本消息视图（user / assistant） |
| `POST /sessions/:id/prompt` | 对话发一轮输入；内存无活跃句柄时按已存 ACP session id 自动恢复会话；写入事件与文本历史并在首轮自动生成标题 |
| `POST /sessions/:id/cancel` | 中断正在进行的 prompt（结果按 cancelled 收尾） |
| `DELETE /sessions/:id` | 关闭直接对话并结束 CodeBuddy 进程；会话与历史仍保留在列表里；`?forget=1` 同时删除会话与消息历史 |

直接对话的事件流、工具载荷与断线补发见 [`docs/chat-history.md`](docs/chat-history.md)。

agent 侧通过同级仓库 `../codebuddy-service` 的 `codebuddy.json` 与 `data/service-token` 发现服务，可用 `CODEBUDDY_SERVICE_REPO`、`CODEBUDDY_SERVICE_URL`、`CODEBUDDY_SERVICE_TOKEN` 覆盖。

## 与 kb-tree 结合（kb-answer 实例）

`prompts/kb-answer.md` 把原 `agent` 的 kb-answer 角色与 kb-tree 写作规范合并成 CodeBuddy 可加载的提示词。服务器上的 kb-tree 工作区通过根目录 `CODEBUDDY.local.md` 的 `@import` 自动加载它；实例工作区指向 kb-tree 即可在控制台做远程学习问答与写回。

`scripts/kb-sync.sh` 配合 `deploy/kb-tree-sync.service.tpl` / `kb-tree-sync.timer.tpl` 定时把服务器 kb-tree 的写回 commit、合并上游、重建索引并 push 回主库，详见 [`docs/ops.md`](docs/ops.md)。

## 自管理实例 codebuddy-manager

`prompts/codebuddy-manager.md` 定义一个自管理 worker：在工作区根放 `CODEBUDDY.local.md`（内容 `@/绝对路径/prompts/codebuddy-manager.md`，已 gitignore）并以两个仓库同级目录的 codebuddy-service 为 workspace 建实例即可。它通过本机 HTTP API 查状态、签到、增删实例、看报告与日志、派工，并管理同机 channel-service（经 `127.0.0.1:18770` admin API 改推送过滤与启停实例，经 agent `127.0.0.1:18765` 的 `channel.setResponse` 设置语义响应条件）；禁止重启自身或 agent-host 服务、打印令牌。详见 [`docs/ops.md`](docs/ops.md)。

## 服务器只读审查

`prompts/server-audit.md` 是只读安全审查提示词；`scripts/server-audit.js` 向 `server-audit` 实例派发一次审查 Assignment，结果进入服务的报告历史（控制台「报告历史」可看）。`deploy/server-audit.service.tpl` / `server-audit.timer.tpl` 默认每天 04:00 触发。详见 [`docs/ops.md`](docs/ops.md)。

## 部署与测试

- 服务器部署（安装 CLI、SSH 隧道登录、unit 安装、验证）：[`docs/ops.md`](docs/ops.md)
- 测试：`npm test`
