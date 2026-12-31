#!/usr/bin/env bash
# Publish local commits to Gitee and deploy them on the server.
#
#   1. local (desktop): commit any dirty main worktree for agent and
#      codebuddy-service (optional first argument = commit message), then
#      push commits that are ahead of origin/main;
#   2. server (agent user): fast-forward pull both repos, install
#      codebuddy-service dependencies when package*.json changed, restart the
#      affected systemd user services, then check both services are healthy.
#
# Run it after finishing a change; it is the normal commit + push + deploy
# step. Environment overrides: RELEASE_SERVER (root@host), RELEASE_USER (agent),
# RELEASE_LOCAL_BASE (~/Projects), RELEASE_REMOTE_BASE (/home/agent/Projects).
set -euo pipefail

RELEASE_SERVER="${RELEASE_SERVER:-root@182.61.14.89}"
RELEASE_USER="${RELEASE_USER:-agent}"
RELEASE_LOCAL_BASE="${RELEASE_LOCAL_BASE:-$HOME/Projects}"
RELEASE_REMOTE_BASE="${RELEASE_REMOTE_BASE:-/home/agent/Projects}"
REPOS=(agent codebuddy-service)
COMMIT_MESSAGE="${1:-}"

die() { echo "release: $*" >&2; exit 1; }

echo "== local commit and push =="
for repo in "${REPOS[@]}"; do
  dir="$RELEASE_LOCAL_BASE/$repo"
  [ -d "$dir/.git" ] || die "missing git checkout: $dir"
  branch="$(git -C "$dir" rev-parse --abbrev-ref HEAD)"
  [ "$branch" = "main" ] || die "$repo is on '$branch', expected main"
  dirty="$(git -C "$dir" status --porcelain)"
  if [ -n "$dirty" ]; then
    msg="${COMMIT_MESSAGE:-chore: release sync $(date '+%Y-%m-%d %H:%M')}"
    git -C "$dir" add -A
    git -C "$dir" commit -q -m "$msg"
    echo "[$repo] committed: $msg"
  fi
  git -C "$dir" fetch -q origin
  behind="$(git -C "$dir" rev-list --count HEAD..origin/main)"
  if [ "$behind" -gt 0 ]; then
    git -C "$dir" pull --rebase -q origin main
    echo "[$repo] rebased onto origin/main ($behind commit(s))"
  fi
  ahead="$(git -C "$dir" rev-list --count origin/main..HEAD)"
  if [ "$ahead" -gt 0 ]; then
    git -C "$dir" push -q origin main
    echo "[$repo] pushed $ahead commit(s) ($(git -C "$dir" rev-parse --short HEAD))"
  else
    echo "[$repo] already up to date with origin/main"
  fi
done

echo "== server pull and restart =="
ssh -o BatchMode=yes "$RELEASE_SERVER" "su - $RELEASE_USER -c 'bash -s'" <<REMOTE
set -euo pipefail
export XDG_RUNTIME_DIR="/run/user/\$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/\$(id -u)/bus"
BASE="$RELEASE_REMOTE_BASE"

sync_repo() {
  local repo="\$1" service="\$2" kind="\$3"
  cd "\$BASE/\$repo"
  local dirty
  dirty="\$(git status --porcelain)"
  if [ -n "\$dirty" ]; then
    echo "\$dirty" | sed -n '1,20p' >&2
    echo "release: \$repo on server has uncommitted changes" >&2
    exit 1
  fi
  local old new changed
  old="\$(git rev-parse HEAD)"
  git fetch -q origin
  git merge --ff-only -q origin/main
  new="\$(git rev-parse HEAD)"
  if [ "\$old" = "\$new" ]; then
    echo "[\$repo] already up to date (\$(git rev-parse --short HEAD))"
    return 0
  fi
  changed="\$(git diff --name-only "\$old" "\$new")"
  echo "[\$repo] updated \$(git rev-parse --short "\$old")..\$(git rev-parse --short "\$new")"
  if printf '%s\n' "\$changed" | grep -qE '^package(-lock)?\.json$'; then
    if [ "\$kind" = "service" ]; then
      npm install --no-audit --no-fund >/dev/null
      echo "[\$repo] dependencies installed"
    else
      echo "[\$repo] WARNING: package.json changed in \$repo; install its dependencies manually"
    fi
  fi
  systemctl --user restart "\$service"
  echo "[\$repo] restarted \$service"
}

sync_repo agent agent-host.service agent
sync_repo codebuddy-service codebuddy-service.service service

sleep 2
systemctl --user is-active --quiet agent-host.service codebuddy-service.service \\
  && echo "services: active (agent-host, codebuddy-service)" \\
  || { echo "release: a service is not active" >&2; systemctl --user --failed --no-pager; exit 1; }
printf 'agent health: %s\n' "\$(curl -s -m 3 http://127.0.0.1:18765/healthz)"
printf 'codebuddy-service health: %s\n' "\$(curl -s -m 3 -H "Authorization: Bearer \$(cat "\$BASE/codebuddy-service/data/service-token")" http://127.0.0.1:18870/health)"
REMOTE
echo "== done =="
