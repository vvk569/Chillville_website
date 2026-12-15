#!/usr/bin/env bash
# Wrapper that launchd (or you, by hand) invokes to run the menu sync with a
# known Node + repo path. All output is appended to the LaunchAgent log.
set -euo pipefail

NODE_BIN="${CHILLVILLE_NODE:-$(command -v node || true)}"
REPO_DIR="${CHILLVILLE_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "ERROR: Node.js not found. Set CHILLVILLE_NODE or install Node 18+." >&2
  exit 1
fi

cd "$REPO_DIR"
echo "===== $(date '+%Y-%m-%d %H:%M:%S %z') starting menu sync (node: $NODE_BIN) ====="
status=0
"$NODE_BIN" scripts/sync-toast-menu.mjs || status=$?
echo "===== $(date '+%Y-%m-%d %H:%M:%S %z') finished (exit $status) ====="
exit $status
