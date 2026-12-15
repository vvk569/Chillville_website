#!/usr/bin/env bash
# Install a daily LaunchAgent (≈4:17 AM) that runs the Toast → Firestore menu
# sync from THIS Mac. A home/shop machine is a residential IP Cloudflare trusts,
# so the scrape works here even though it is blocked on GitHub's datacenter IPs.
#
# Safe to re-run: it reinstalls dependencies and reloads the schedule.
#
# Usage:   bash scripts/local-sync/install-macos.sh
set -euo pipefail

LABEL="com.chillville.menusync"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR="${CHILLVILLE_STATE_DIR:-$HOME/.chillville}"
AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENTS_DIR/$LABEL.plist"
WRAPPER="$REPO_DIR/scripts/local-sync/run-sync.sh"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Node.js not found. Install Node 18+ first (e.g. 'brew install node') and re-run." >&2
  exit 1
fi

echo "Repo:   $REPO_DIR"
echo "Node:   $NODE_BIN"
echo "State:  $STATE_DIR"
echo

mkdir -p "$STATE_DIR" "$AGENTS_DIR"

echo "Installing dependencies (first time can take a few minutes)…"
( cd "$REPO_DIR" && npm install --no-audit --no-fund )
# Playwright, without editing the repo's package.json / lockfile…
( cd "$REPO_DIR" && npm install --no-save --no-audit --no-fund playwright@1.56.1 )
# …then explicitly download its Chromium. The npm postinstall that normally does
# this is unreliable (it can be skipped), so we always run it here.
echo "Downloading the Playwright Chromium browser (~150 MB, first time only)…"
( cd "$REPO_DIR" && npx --yes playwright@1.56.1 install chromium )
echo

if [ ! -f "$STATE_DIR/service-account.json" ] && [ -z "${FIREBASE_SERVICE_ACCOUNT_FILE:-}" ]; then
  echo "⚠  Firebase key not found at: $STATE_DIR/service-account.json"
  echo "   Copy your Firebase service-account JSON there before the first real run:"
  echo "       cp /path/to/your-key.json \"$STATE_DIR/service-account.json\""
  echo "   (Until then, runs are a safe DRY RUN — no database writes.)"
  echo
fi

cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$WRAPPER</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CHILLVILLE_NODE</key><string>$NODE_BIN</string>
    <key>CHILLVILLE_REPO</key><string>$REPO_DIR</string>
    <key>CHILLVILLE_STATE_DIR</key><string>$STATE_DIR</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>4</integer>
    <key>Minute</key><integer>17</integer>
  </dict>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$STATE_DIR/sync.log</string>
  <key>StandardErrorPath</key><string>$STATE_DIR/sync.log</string>
</dict>
</plist>
PLISTEOF

# Reload (modern launchctl bootstrap, with a fallback to the classic load).
UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
if ! launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null; then
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load "$PLIST"
fi

echo "✓ Installed. The sync runs daily at ~4:17 AM."
echo "  If the Mac is asleep at that time, macOS runs it on the next wake."
echo "  Logs:          $STATE_DIR/sync.log"
echo "  Change log:    $STATE_DIR/menu-changes.log"
echo
echo "Test it right now:"
echo "    bash \"$WRAPPER\""
