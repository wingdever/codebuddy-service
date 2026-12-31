[Unit]
Description=Sync kb-tree remote learning write-backs

[Service]
Type=oneshot
WorkingDirectory=@KB_TREE_REPO@
ExecStart=/bin/bash @REPO_ROOT@/scripts/kb-sync.sh
