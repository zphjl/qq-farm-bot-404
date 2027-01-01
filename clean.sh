#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

# This command is intentionally destructive. Verify the project marker so an
# accidental invocation cannot remove an arbitrary directory.
if [[ "$SCRIPT_DIR" == "/" || ! -f "$SCRIPT_DIR/package.json" ]] \
    || ! grep -Eq '"name"[[:space:]]*:[[:space:]]*"qq-farm-bot-ui"' "$SCRIPT_DIR/package.json"; then
    echo "Refusing to clean: $SCRIPT_DIR is not the qq-farm-bot project root." >&2
    exit 1
fi

if [[ -f "$SCRIPT_DIR/app_dev.pid" ]]; then
    app_pid="$(tr -d '[:space:]' < "$SCRIPT_DIR/app_dev.pid" 2>/dev/null || true)"
    if [[ "$app_pid" =~ ^[0-9]+$ ]] && kill -0 "$app_pid" 2>/dev/null; then
        echo "Stopping qq-farm-bot (pid $app_pid) before cleaning..."
        kill "$app_pid" 2>/dev/null || true
        sleep 1
        if kill -0 "$app_pid" 2>/dev/null; then
            kill -9 "$app_pid" 2>/dev/null || true
        fi
    fi
    rm -f -- "$SCRIPT_DIR/app_dev.pid"
fi

echo "Removing everything in $SCRIPT_DIR except .git ..."

# Only direct children are selected. .git is explicitly excluded and the
# worktree directory itself is never passed to rm.
find "$SCRIPT_DIR" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf -- {} +

echo "Clean complete. The .git entry was preserved when present."
