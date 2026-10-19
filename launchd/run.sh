#!/bin/sh
# Portable launcher for the SwingBro server.
#
# The old plist hardcoded /opt/homebrew/opt/node@22/bin/node and the absolute
# repo path, so it broke on any machine without that exact Node install. This
# resolves both at runtime: the repo root is wherever this script lives, and
# node is taken from PATH (optionally overridden by SWINGBRO_NODE).

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
NODE_BIN=${SWINGBRO_NODE:-node}

cd "$REPO_DIR"

if [ ! -d node_modules ]; then
  echo "swingbro: node_modules missing in $REPO_DIR; run 'npm install'" >&2
  exit 1
fi

# Keep logs next to the repo without hardcoding the path into the plist.
mkdir -p "$REPO_DIR/logs"

# Rotate at 5 MB so a KeepAlive process cannot grow its logs without bound.
# Keep one previous generation.
rotate() {
  log=$1
  if [ -f "$log" ] && [ "$(wc -c <"$log" | tr -d ' ')" -ge 5242880 ]; then
    mv -f "$log" "$log.1"
  fi
}
rotate "$REPO_DIR/logs/swingbro.log"
rotate "$REPO_DIR/logs/swingbro.error.log"

exec >>"$REPO_DIR/logs/swingbro.log" 2>>"$REPO_DIR/logs/swingbro.error.log"

echo "swingbro: starting $(date -u +%Y-%m-%dT%H:%M:%SZ) from $REPO_DIR"
exec "$NODE_BIN" "$REPO_DIR/node_modules/.bin/tsx" "$REPO_DIR/src/index.ts"
