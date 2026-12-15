#!/usr/bin/env bash
# Remove the daily menu-sync LaunchAgent. Your ~/.chillville data (snapshot,
# logs, key) is left in place.
#
# Usage:   bash scripts/local-sync/uninstall-macos.sh
set -euo pipefail

LABEL="com.chillville.menusync"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
echo "✓ Removed the daily schedule ($LABEL)."
echo "  Your ~/.chillville data and logs were left untouched."
