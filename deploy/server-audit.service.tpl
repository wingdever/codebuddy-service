[Unit]
Description=Dispatch read-only server audit assignment

[Service]
Type=oneshot
WorkingDirectory=@REPO_ROOT@
ExecStart=@NODE_BIN@ @REPO_ROOT@/scripts/server-audit.js --workspace-id @AUDIT_WORKSPACE_ID@ --instance @AUDIT_INSTANCE@
