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

## agent 侧对接

`agent` core 读取同级 `../codebuddy-service/codebuddy.json` 的 `host`/`port` 与 `data/service-token`，经 HTTP/SSE 拉实例、派工、订阅 Report。路由页只显示服务在线/离线状态，不提供启停按钮；启停由本服务的 systemd unit 负责。环境变量 `CODEBUDDY_SERVICE_REPO`、`CODEBUDDY_SERVICE_URL`、`CODEBUDDY_SERVICE_TOKEN` 可覆盖发现结果。

## 安全边界

- worker 以 `--permission-mode bypassPermissions` 在真实系统执行工具；与宿主同用户时能读宿主用户的 `user/providers.json`、`user/remote/host_key`、`authorized_keys`。派工 prompt 必须限定任务目录并禁止外发、破坏性操作；需要更强隔离时改用独立 OS 用户或在 CodeBuddy 侧收紧权限档。
- 服务 endpoint 保持 `127.0.0.1`，不要改 `0.0.0.0`，也不要对外放行 18870。
- 免费额度只覆盖 worker 的 CodeBuddy 会话；agent 治理会话仍消耗它自己的主模型额度。
