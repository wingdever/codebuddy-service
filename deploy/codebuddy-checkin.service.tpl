[Unit]
Description=CodeBuddy daily check-in
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=@REPO_ROOT@
ExecStart=@NODE_BIN@ @REPO_ROOT@/src/cli.js checkin --json
