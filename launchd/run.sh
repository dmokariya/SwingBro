#!/bin/sh
# Portable launcher for the SwingBro server.
#
# The old plist hardcoded /opt/homebrew/opt/node@22/bin/node and the absolute
# repo path, so it broke on any machine without that exact Node install. This
# resolves both at runtime: the repo root is wherever this script lives, and
# node is taken from PATH (optionally overridden by SWINGBRO_NODE).

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# Resolve the checkout: an explicit first argument wins (this is how the
# launchd copy, installed outside ~/Documents, learns where the repo lives),
# otherwise assume this script sits in <repo>/launchd.
if [ -n "${1:-}" ] && [ -d "${1}" ]; then
  REPO_DIR=$(CDPATH= cd -- "${1}" && pwd)
else
  REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
fi

NODE_BIN=${SWINGBRO_NODE:-node}

# launchd starts with a minimal PATH that omits Homebrew, so resolve a node
# binary explicitly before falling back to PATH.
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$candidate" ]; then
      NODE_BIN=$candidate
      break
    fi
  done
fi

if ! command -v "$NODE_BIN" >/dev/null 2>&1 && [ ! -x "$NODE_BIN" ]; then
  echo "swingbro: no node binary found; set SWINGBRO_NODE" >&2
  exit 1
fi

cd "$REPO_DIR"

if [ ! -d node_modules ]; then
  echo "swingbro: node_modules missing in $REPO_DIR; run 'npm install'" >&2
  exit 1
fi

# Logs live under ~/Library/Logs, not in the checkout: launchd is denied
# read/write access to ~/Documents by macOS TCC (even though node can read the
# repo, the shell's redirections are rejected with "Operation not permitted").
LOG_DIR=${SWINGBRO_LOG_DIR:-$HOME/Library/Logs/SwingBro}
mkdir -p "$LOG_DIR"

# Rotate at 5 MB so a KeepAlive process cannot grow its logs without bound.
# Keep one previous generation.
rotate() {
  log=$1
  if [ -f "$log" ] && [ "$(wc -c <"$log" | tr -d ' ')" -ge 5242880 ]; then
    mv -f "$log" "$log.1"
  fi
}
rotate "$LOG_DIR/swingbro.log"
rotate "$LOG_DIR/swingbro.error.log"

exec >>"$LOG_DIR/swingbro.log" 2>>"$LOG_DIR/swingbro.error.log"

echo "swingbro: starting $(date -u +%Y-%m-%dT%H:%M:%SZ) from $REPO_DIR"
exec "$NODE_BIN" "$REPO_DIR/node_modules/.bin/tsx" "$REPO_DIR/src/index.ts"
