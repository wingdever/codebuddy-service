[Unit]
Description=CodeBuddy worker service
After=network.target
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=notify
NotifyAccess=all
TimeoutStartSec=25s
WorkingDirectory=@REPO_ROOT@
Environment=PATH=@NODE_DIR@:@USER_PATH@
ExecStart=@NODE_BIN@ @REPO_ROOT@/src/cli.js serve
Restart=on-failure

[Install]
WantedBy=default.target
