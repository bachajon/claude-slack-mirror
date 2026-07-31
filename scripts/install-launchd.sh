#!/bin/bash
# Install agentline as a macOS LaunchAgent — the host-mode deployment.
#
# Host mode exists because tool calls run wherever the SDK spawns `claude`.
# In Docker that's the container: a sandbox (deliberately), but not your
# actual machine — Linux tools, mounted paths only. To drive the real system
# from Slack, the service has to run on it. launchd supplies what Docker was
# providing operationally: restart on crash, start at login.
#
#   ./scripts/install-launchd.sh            # install + start
#   ./scripts/install-launchd.sh uninstall
set -euo pipefail

LABEL="com.agentline"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(command -v node)"
LOG_DIR="$HOME/.agentline"

if [[ "${1:-}" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "uninstalled $LABEL"
  exit 0
fi

if [[ ! -f "$REPO/dist/index.js" ]]; then
  echo "dist/index.js not found — run 'npm run build' first" >&2
  exit 1
fi
if [[ ! -f "$REPO/.env" ]]; then
  echo "$REPO/.env not found — the service reads config from it" >&2
  exit 1
fi

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$REPO/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <!-- launchd's default PATH lacks Homebrew; Bash tool calls need it. -->
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/agentline.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/agentline.log</string>
</dict>
</plist>
PLIST

# Reinstall cleanly if already present.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed and started $LABEL"
echo "  logs:      tail -f $LOG_DIR/agentline.log"
echo "  uninstall: $0 uninstall"
