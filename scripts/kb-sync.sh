#!/usr/bin/env bash
# Sync the server-side kb-tree checkout back to its main branch.
# Intended for a systemd user timer: commit remote-learning write-backs, merge
# any upstream changes, rebuild the local search index, then push. Conflicts
# stop the sync and are left in the working tree for manual resolution.
set -euo pipefail

REPO="${KB_TREE_REPO:-/home/agent/Projects/kb-tree}"
BRANCH="${KB_TREE_BRANCH:-main}"
AUTHOR_NAME="codebuddy-service"
AUTHOR_EMAIL="codebuddy-service@localhost"

cd "$REPO"
if ! git remote get-url origin >/dev/null 2>&1; then
  echo "kb-sync: no origin remote in $REPO" >&2
  exit 1
fi

changed=0

if [ -n "$(git status --porcelain)" ]; then
  git add -A
  git -c user.name="$AUTHOR_NAME" -c user.email="$AUTHOR_EMAIL" \
    commit -m "kb: remote learning update $(date '+%Y-%m-%d %H:%M')"
  changed=1
fi

if git fetch -q origin "$BRANCH" 2>/dev/null; then
  behind="$(git rev-list --count "HEAD..origin/$BRANCH" 2>/dev/null || echo 0)"
  if [ "$behind" -gt 0 ]; then
    if ! git -c user.name="$AUTHOR_NAME" -c user.email="$AUTHOR_EMAIL" \
      merge --no-edit "origin/$BRANCH"; then
      echo "kb-sync: merge conflict with origin/$BRANCH; resolve manually in $REPO" >&2
      exit 1
    fi
    changed=1
  fi
fi

if [ "$changed" = 1 ]; then
  python3 tools/kb-index/build_index.py >/dev/null
fi

ahead="$(git rev-list --count "origin/$BRANCH..HEAD" 2>/dev/null || echo 1)"
if [ "$ahead" -gt 0 ]; then
  git push -q origin "HEAD:$BRANCH"
fi
