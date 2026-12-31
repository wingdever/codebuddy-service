# 部署与运维

把 `codebuddy-service` 跑在服务器（或任意 Linux 宿主）上：安装 CodeBuddy CLI、完成 OAuth 登录、配置实例、安装 systemd user unit 并验证。云主机示例：运行用户 `agent`，`codebuddy-service` 与 `agent` 仓库并排放在 `/home/agent/Projects/` 下（`agent` 通过同级目录发现服务）。

## 前提

- 运行用户有 Node.js 22+，`~/.local/bin` 在登录 PATH 中。
- 已为该用户开启 linger（`loginctl enable-linger agent`），`host.js` 与 `codebuddy-service` 都作为 user systemd unit 运行。host 进程环境自带 `XDG_RUNTIME_DIR` 与 `DBUS_SESSION_BUS_ADDRESS`。
- 在非登录 shell（如 `su - agent`）里执行 `systemctl --user` 会报 `Failed to connect to bus: No medium found`，先补：

  ```bash
  export XDG_RUNTIME_DIR=/run/user/$(id -u)
  export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus
  ```

- 服务只监听 `127.0.0.1:18870`，不对外放行。

## 代码同步与发布

服务器上的 `agent` 与 `codebuddy-service` 都是 Gitee 仓库的 git 克隆（`origin` = `git@gitee.com:wingdever/<repo>.git`，SSH 公钥为 `agent` 用户的 `~/.ssh/id_ed25519_gitee`）。发布流程是「桌面改 → 测试 → commit/push → 服务器 pull → 重启」：

```bash
# 桌面端
cd ~/Projects/agent && pnpm test && git add -A && git commit -m "..." && git push
cd ~/Projects/codebuddy-service && npm test && git add -A && git commit -m "..." && git push

# 服务器端（agent 用户）
git -C /home/agent/Projects/agent pull --ff-only
git -C /home/agent/Projects/codebuddy-service pull --ff-only
systemctl --user restart agent-host.service codebuddy-service.service
```

也可以直接用发布脚本一次完成「本地 commit → push → 服务器 pull → 按需安装依赖 → 重启受影响的服务 → 健康检查」：

```bash
bash ~/Projects/codebuddy-service/scripts/release.sh "feat: xxx"   # 省略消息则用默认提交信息
```

本地两个仓库有未提交改动时脚本会 `git add -A && git commit` 后再 push（要求都在 `main`；落后 `origin/main` 会先 `pull --rebase`）；服务器侧有未提交改动会拒绝，不会覆盖服务器文件。

运行时文件不进 git、pull 不会覆盖：`codebuddy-service` 的 `codebuddy.json`、`data/`、`log/`、`node_modules/`；`agent` 的 `user/`、`data/`、`log/`、`node_modules/`。依赖变化时在服务器上执行对应仓库的 `npm install`（或 `pnpm install`）；kb-tree 的同步走单独的 `kb-tree-sync.timer`。

## 安装依赖

```bash
cd /home/agent/Projects/codebuddy-service
npm install --no-audit --no-fund
```

## 安装并登录 CodeBuddy CLI

```bash
npm install -g --prefix ~/.local @tencent-ai/codebuddy-code
~/.local/bin/codebuddy --version
```

OAuth 回调打到本机回环端口，服务器没有浏览器，需要 SSH 隧道把回调端口转过来：

1. 以运行用户进入一个普通项目目录启动 `codebuddy`（不要用家目录或 `/`，TUI 会提示目录风险）：

   ```bash
   ssh -t root@<server>
   su - agent
   cd ~/Projects && codebuddy
   ```

   首次启动询问是否信任当前目录，回车确认。

2. 在 TUI 输入 `/login`。终端打印登录链接（形如 `https://copilot.tencent.com/login?platform=CLI&state=...&version=...`）和本地回调地址 `http://127.0.0.1:<port>`，端口每次随机。
3. 在本地另开终端建立端口转发，`<port>` 取自上一步打印的回调地址：

   ```bash
   ssh -N -L 127.0.0.1:<port>:127.0.0.1:<port> root@<server>
   ```

4. 在本地浏览器打开登录链接完成登录，页面跳回 `127.0.0.1:<port>` 经隧道到达服务器上的 CLI，TUI 显示登录成功。
5. 退出 TUI，关闭本地 SSH 隧道。

凭据落在 `~/.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`（0600，含 refresh token），属于服务器自己的登录态。同一账号可与桌面端同时登录；凭据文件不要拷贝到其他机器。

验证单轮无头请求：

```bash
cd ~/Projects && codebuddy -p "Reply with the single word: ok"
```

输出 `ok` 即账号与免费额度可用。

## 配置与实例

```bash
cd /home/agent/Projects/codebuddy-service
cp codebuddy.example.json codebuddy.json
node src/cli.js status      # 配置、token、CLI 版本、登录态
```

实例（每个绑定一个工作区目录，序号在 `workspace_id` 内递增）可以在服务启动后通过 HTTP 或 agent 路由页创建：

```bash
# 需要服务已启动，token 在 data/service-token（首次 serve 时生成）
curl -s -X POST -H "Authorization: Bearer $(cat data/service-token)" \
  -H "Content-Type: application/json" \
  -d '{"workspace_id":1,"workspace":"/home/agent/work","name":"work #1"}' \
  http://127.0.0.1:18870/instances
```

也可以直接编辑 `codebuddy.json` 的 `instances` 数组后重启服务。agent 路由页「从工作区新建实例」会经 `router.instance_create` 调同一个 `POST /instances`。

## 安装 systemd user unit

```bash
cd /home/agent/Projects/codebuddy-service
node scripts/render-service.js deploy/codebuddy-service.service.tpl \
  --var REPO_ROOT=/home/agent/Projects/codebuddy-service \
  --var NODE_BIN=/usr/bin/node \
  --var NODE_DIR=/usr/bin \
  --var USER_PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  > ~/.config/systemd/user/codebuddy-service.service
systemctl --user daemon-reload
systemctl --user enable --now codebuddy-service.service
systemctl --user status codebuddy-service.service --no-pager
```

- `USER_PATH` 必须包含 `codebuddy` 所在目录（`~/.local/bin`），否则服务启动 ACP 时找不到命令。
- unit 是 `Type=notify`；经 `systemctl --user start` 启动时等到 READY。手动 `node src/cli.js serve` 时只打印 `sd_notify READY was not delivered`，不影响使用。
- 首次启动会生成 `data/service-token`（0600）。

验证：

```bash
curl -s -H "Authorization: Bearer $(cat data/service-token)" http://127.0.0.1:18870/health
curl -s -H "Authorization: Bearer $(cat data/service-token)" http://127.0.0.1:18870/instances
```

`/health` 返回 `ok: true`、`features` 含 `instances/assignments/reports/chat/sessions` 即服务就绪。

从 `agent` 仓库内的旧版集成迁移时，停用并删除旧的 `agent-bridge.service`（它属于 `agent` 仓库，已移除），改由本服务接管同一 `127.0.0.1:18870` 端点；`agent` 侧无需配置端口，按同级目录自动发现。

## Web 控制台与公网入口

服务自带控制台（`GET /`），入口收敛到 nginx 上；控制台与 agent 的 Web UI 是两个不同服务、不同令牌，公网用不同端口区分。

```nginx
server {
  listen 8443 ssl http2;
  server_name 182.61.14.89;
  ssl_certificate /etc/nginx/ssl/agent.crt;
  ssl_certificate_key /etc/nginx/ssl/agent.key;
  location / {
    proxy_pass http://127.0.0.1:18870;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}
```

- 8443 → `127.0.0.1:18870`（codebuddy-service 控制台）：用 `data/service-token` 登录。
- 8444 → `127.0.0.1:18765`（agent Web UI，路由治理页等）：用 `AGENT_AUTH_TOKEN` 登录，`AGENT_PUBLIC_ORIGIN=https://<host>:8444`。`AGENT_PUBLIC_ORIGIN` 用于 cookie 的 `Secure` 标记与同源校验，端口要与浏览器访问的地址一致。
- 两个端口都要在云安全组放行；没有域名时用 IP 自签证书，浏览器需手动继续访问。

## 与 kb-tree 结合

### 服务器工作区

```bash
# 服务器上以 agent 用户准备 kb-tree 克隆（含 .git），然后建索引
cd /home/agent/Projects/kb-tree
python3 tools/kb-index/build_index.py
# 让 CodeBuddy 以 kb-answer 角色加载提示词（项目记忆导入，CODEBUDDY.local.md 被本地 exclude）
printf '@%s/prompts/kb-answer.md\n' /home/agent/Projects/codebuddy-service > CODEBUDDY.local.md
grep -qx CODEBUDDY.local.md .git/info/exclude || echo CODEBUDDY.local.md >> .git/info/exclude
```

在 `codebuddy.json` 加一个实例：`workspace` 指向 `/home/agent/Projects/kb-tree`，`args` 用默认的 `--acp --permission-mode bypassPermissions`。CodeBuddy 2.192.0 不支持 `--append-system-prompt-file`；提示词靠项目记忆 `CODEBUDDY.local.md` 的 `@绝对路径` 导入 `prompts/kb-answer.md` 生效，会话级 resume/chat 都会重新加载。该实例在 8443 控制台、agent 路由页都可见。

### 写回回流（定时同步）

Gitee 的部署公钥（DeployKey）只读、不能 push，所以服务器推送 kb-tree 用的是 `agent` 用户的 Gitee 账号级 SSH 公钥 `~/.ssh/id_ed25519_gitee`（加到 Gitee 个人设置 → SSH 公钥；`~/.ssh/config` 的 `Host gitee.com` 指向它）。`id_ed25519_kbtree` 只读 deploy key 可留作 fetch 或删除。然后安装定时器：

```bash
cd /home/agent/Projects/codebuddy-service
node scripts/render-service.js deploy/kb-tree-sync.service.tpl \
  --var REPO_ROOT=/home/agent/Projects/codebuddy-service \
  --var KB_TREE_REPO=/home/agent/Projects/kb-tree \
  > ~/.config/systemd/user/kb-tree-sync.service
cp deploy/kb-tree-sync.timer.tpl ~/.config/systemd/user/kb-tree-sync.timer
systemctl --user daemon-reload
systemctl --user enable --now kb-tree-sync.timer
systemctl --user list-timers kb-tree-sync.timer --no-pager
```

`scripts/kb-sync.sh` 每 5 分钟运行一次：工作区有改动就 `git add -A` 并提交（作者 `codebuddy-service`），`git fetch` 后若落后上游则 merge，有改动就重建 `index/`，最后 push 到 `origin main`；合并冲突会退出并保留工作区，需要手工解决。桌面侧 `git pull` 即可拿到远程学习沉淀的知识。也可以 `systemctl --user start kb-tree-sync.service` 立即同步一次。

## 服务器只读审查

独立的 `server-audit` 实例（workspace 指向 `/home/agent`）只做只读检查：监听与暴露面、SSH 配置与 authorized_keys、密钥/token 文件权限、nginx/TLS、systemd 与核心服务健康、进程资源、近期敏感变更、未安装更新。提示词 `prompts/server-audit.md` 要求只读、不提权、不打印凭据值；实例参数用 `--disallowedTools` 去掉 Write/Edit/NotebookEdit/WebFetch/WebSearch/ImageGen/VideoGen，Bash 仍靠提示词约束只读。

在 `codebuddy.json` 的 `instances` 加：

```json
{
  "workspace_id": 3,
  "instance": 1,
  "workspace": "/home/agent",
  "name": "server-audit",
  "description": "read-only server security audit",
  "args": ["--acp", "--permission-mode", "bypassPermissions", "--disallowedTools", "Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "ImageGen", "VideoGen"]
}
```

安装每天 04:00 的定时派发：

```bash
cd /home/agent/Projects/codebuddy-service
node scripts/render-service.js deploy/server-audit.service.tpl \
  --var REPO_ROOT=/home/agent/Projects/codebuddy-service \
  --var NODE_BIN=/usr/bin/node \
  --var AUDIT_WORKSPACE_ID=3 \
  --var AUDIT_INSTANCE=1 \
  > ~/.config/systemd/user/server-audit.service
cp deploy/server-audit.timer.tpl ~/.config/systemd/user/server-audit.timer
systemctl --user daemon-reload
systemctl --user enable --now server-audit.timer
```

手动立即审查：`systemctl --user start server-audit.service`（只派工，不等结果）；报告出现在 8443 控制台「报告历史」或 `GET /api/reports`。定时任务只负责派发，审查报告不会自动通知到手机，也不会自动执行修复。

服务器上的 `sysmgr`（`/home/agent/Projects/sysmgr`，用户级 systemd 服务，只监听 `127.0.0.1:5180`，root 助手 `sysmgr-agent.socket` 负责只读取证与受控执行）提供结构化安全事实与提议接口。`server-audit` 用 `node /home/agent/Projects/sysmgr/src/cli.ts facts security|network` 取事实，对属于动作清单 `approval` 级的修复建议用 `sysmgr-ctl proposals submit` 提交提议（只提交与追加意见，不决定、不执行）；高危动作需用户设备对提议签名后由 sysmgr 助手验签执行。设计见 `sysmgr/docs/server-security.md`，签名规范见 `agent-specs/docs/v2/identity/approval.md`。

## 每日签到

服务自身就能签到，无需桌面脚本：它读取本机 CodeBuddy CLI 的 OAuth 凭据并调用签到接口。

```bash
cd /home/agent/Projects/codebuddy-service
node src/cli.js checkin --json            # 查状态，未签则领取
node src/cli.js checkin status --json     # 只查不领
node src/cli.js quota --json              # 查账户剩余积分（余额，不是累计签到积分）
```

安装每天 08:05 的定时签到：

```bash
node scripts/render-service.js deploy/codebuddy-checkin.service.tpl \
  --var REPO_ROOT=/home/agent/Projects/codebuddy-service \
  --var NODE_BIN=/usr/bin/node \
  > ~/.config/systemd/user/codebuddy-checkin.service
cp deploy/codebuddy-checkin.timer.tpl ~/.config/systemd/user/codebuddy-checkin.timer
systemctl --user daemon-reload
systemctl --user enable --now codebuddy-checkin.timer
systemctl --user list-timers codebuddy-checkin.timer --no-pager
```

令牌过期或接口失败时 `checkin` 退出码为 1 并写入 `data/checkin.json` 与 journal；8443 控制台顶栏也会显示最近一次结果，可直接点「签到」。结果摘要（积分、连签天数、今日是否已签）同时出现在 `GET /api/status` 的 `checkin` 字段。

## 自管理实例 codebuddy-manager

在 `codebuddy-service` 仓库根目录放本地提示词导入（gitignore，不随仓库分发）：

```bash
cd /home/agent/Projects/codebuddy-service
printf '@%s/prompts/codebuddy-manager.md\n' /home/agent/Projects/codebuddy-service > CODEBUDDY.local.md
```

然后通过 HTTP 建实例（workspace 指向 codebuddy-service 仓库根；服务运行中即生效，无需重启）：

```bash
TOKEN=$(cat data/service-token)
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"workspace_id":4,"workspace":"/home/agent/Projects/codebuddy-service","name":"codebuddy-manager","description":"CodeBuddy 服务自管理：状态、实例、签到、报告、日志"}' \
  http://127.0.0.1:18870/instances
```

它会出现在 agent 路由页 worker 列表、8443 控制台实例下拉，以及手机 CodeBuddy 设备的 agent 选择里。它只能通过本机 HTTP API 与只读日志/文档操作服务；不能重启 `codebuddy-service`（会中断自身会话）。

## agent 侧对接

`agent` core 读取同级 `../codebuddy-service/codebuddy.json` 的 `host`/`port` 与 `data/service-token`，经 HTTP/SSE 拉实例、派工、订阅 Report。路由页只显示服务在线/离线状态，不提供启停按钮；启停由本服务的 systemd unit 负责。环境变量 `CODEBUDDY_SERVICE_REPO`、`CODEBUDDY_SERVICE_URL`、`CODEBUDDY_SERVICE_TOKEN` 可覆盖发现结果。

## 安全边界

- worker 以 `--permission-mode bypassPermissions` 在真实系统执行工具；与宿主同用户时能读宿主用户的 `user/providers.json`、`user/remote/host_key`、`authorized_keys`。派工 prompt 必须限定任务目录并禁止外发、破坏性操作；需要更强隔离时改用独立 OS 用户或在 CodeBuddy 侧收紧权限档。
- 服务 endpoint 保持 `127.0.0.1`，不要改 `0.0.0.0`，也不要对外放行 18870。
- 免费额度只覆盖 worker 的 CodeBuddy 会话；agent 治理会话仍消耗它自己的主模型额度。
