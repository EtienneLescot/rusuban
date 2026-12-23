#!/usr/bin/env bash
# Zero-friction idempotent root bootstrap for Cloud macOS QA runners.
# Usage:
#   sudo APPLE_DEVELOPER_ID="Developer ID Application: Your Name (TEAMID)" \
#     bash bootstrap-macos-qa.sh --token "<enroll-or-runner-token>" --cloud-url "wss://your-cloud.example.com/ws/runner" [--dev-adhoc]
set -euo pipefail

QA_USER="${RUSUBAN_QA_USER:-rusuban}"
CLOUD_URL="${RUSUBAN_CLOUD_WSS_URL:-}"
RUNNER_NAME="${RUSUBAN_RUNNER_NAME:-$(scutil --get LocalHostName 2>/dev/null || hostname -s)}"
RUNNER_TOKEN="${RUSUBAN_RUNNER_TOKEN:-}"
TRUST_MODE="${RUSUBAN_TRUST_MODE:-dedicated-qa}"
DEVELOPER_ID="${APPLE_DEVELOPER_ID:-}"
DEV_ADHOC=0
ENABLE_VNC=0
CLOUDFLARED_TOKEN="${RUSUBAN_CLOUDFLARED_TOKEN:-}"
TART_BASE_IMAGE="${RUSUBAN_TART_BASE_IMAGE:-}"

while [ "$#" -gt 0 ]; do
	case "$1" in
		--token) RUNNER_TOKEN="$2"; shift 2 ;;
		--cloud-url) CLOUD_URL="$2"; shift 2 ;;
		--name) RUNNER_NAME="$2"; shift 2 ;;
		--trust) TRUST_MODE="$2"; shift 2 ;;
		--developer-id) DEVELOPER_ID="$2"; shift 2 ;;
		--dev-adhoc) DEV_ADHOC=1; shift ;;
		--vnc) ENABLE_VNC=1; shift ;;
		--cloudflared-token) CLOUDFLARED_TOKEN="$2"; ENABLE_VNC=1; shift 2 ;;
		--tart-base-image) TART_BASE_IMAGE="$2"; shift 2 ;;
		*) echo "Unknown flag: $1" >&2; exit 2 ;;
	esac
done

if [ "$(id -u)" -ne 0 ]; then
	echo "Run as root: sudo bash $0 ..." >&2
	exit 1
fi

if [ -z "$CLOUD_URL" ]; then
	echo "Missing cloud WSS URL (--cloud-url or RUSUBAN_CLOUD_WSS_URL)." >&2
	exit 1
fi

if [ -z "$RUNNER_TOKEN" ]; then
	echo "Missing runner token (--token or RUSUBAN_RUNNER_TOKEN)." >&2
	exit 1
fi

if [ -z "$DEVELOPER_ID" ] && [ "$DEV_ADHOC" -ne 1 ]; then
	echo "ERROR: APPLE_DEVELOPER_ID (or --developer-id) is required to sign RusubanRunnerGUI.app." >&2
	echo "Ad-hoc signing (--sign -) revokes macOS TCC permissions on every update." >&2
	echo "Pass --dev-adhoc ONLY for local non-persistent dev testing." >&2
	exit 1
fi

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
RUNNER_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
INSTALL_DIR="/opt/rusuban/runner"
LOG_DIR="/var/log/rusuban"
RUN_DIR="/var/run/rusuban"
CONFIG_DIR="/etc/rusuban"
GUI_APP="/Applications/RusubanRunnerGUI.app"
GUI_BINARY="$GUI_APP/Contents/MacOS/DesktopQA"
DESKTOP_QA_SOCK="$RUN_DIR/desktop-qa.sock"
SUPERVISOR_PLIST="/Library/LaunchDaemons/org.rusuban.supervisor.plist"
DESKTOP_QA_PLIST="/Library/LaunchAgents/org.rusuban.desktop-qa.plist"
GUI_AGENT_PLIST="/Library/LaunchAgents/org.rusuban.gui-agent.plist"

# 1. Ensure dedicated QA user + autologin Aqua session
if ! id "$QA_USER" >/dev/null 2>&1; then
	QA_PASS="$(openssl rand -base64 24)"
	sysadminctl -addUser "$QA_USER" -fullName "Rusuban QA Runner" -password "$QA_PASS" -home "/Users/$QA_USER"
	createhomedir -c -u "$QA_USER" >/dev/null
	# Configure macOS autologin password obfuscation (/etc/kcpassword) if kcpassword helper or python3 is present
	python3 - "$QA_PASS" <<'PY'
import sys, pathlib
pw = sys.argv[1].encode("utf-8") + b"\x00"
key = [0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F]
pad = (-len(pw)) % 12
buf = bytearray(pw + b"\x00" * pad)
for i in range(len(buf)):
    buf[i] ^= key[i % len(key)]
p = pathlib.Path("/etc/kcpassword")
p.write_bytes(bytes(buf))
p.chmod(0o600)
PY
fi

defaults write /Library/Preferences/com.apple.loginwindow autoLoginUser -string "$QA_USER"

# 2. Disable sleep, hibernation, and screensaver (idempotent)
pmset -a sleep 0 displaysleep 0 disksleep 0 powernap 0 autopoweroff 0 standby 0 2>/dev/null || true
sudo -u "$QA_USER" defaults -currentHost write com.apple.screensaver idleTime -int 0 2>/dev/null || true

# 3. Scoped QA sudoers (least-privilege: supervisor LaunchDaemon already runs as root)
SUDOERS_FILE="/etc/sudoers.d/rusuban-qa"
cat > "$SUDOERS_FILE.tmp" <<EOF
Defaults:$QA_USER !requiretty
$QA_USER ALL=(root) NOPASSWD: /bin/launchctl kickstart -k system/org.rusuban.supervisor
EOF
chmod 0440 "$SUDOERS_FILE.tmp"
visudo -cf "$SUDOERS_FILE.tmp"
mv "$SUDOERS_FILE.tmp" "$SUDOERS_FILE"

# 4. Install runner runtime & environment config (POSIX single-quoted values)
quote_env() {
	printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

mkdir -p "$INSTALL_DIR" "$LOG_DIR" "$RUN_DIR" "$CONFIG_DIR" "/Users/$QA_USER/rusuban"
chown -R "$QA_USER:staff" "/Users/$QA_USER/rusuban"
chown root:staff "$RUN_DIR" "$LOG_DIR"
chmod 0775 "$RUN_DIR" "$LOG_DIR"

cp -R "$RUNNER_ROOT/dist" "$INSTALL_DIR/" 2>/dev/null || true
cp "$RUNNER_ROOT/package.json" "$INSTALL_DIR/package.json"
rm -f "$INSTALL_DIR/node_modules"
if [ -d "$RUNNER_ROOT/../../node_modules/@rusuban" ]; then
	ln -s "$(CDPATH='' cd -- "$RUNNER_ROOT/../.." && pwd)/node_modules" "$INSTALL_DIR/node_modules"
elif [ -d "$RUNNER_ROOT/node_modules" ]; then
	ln -s "$RUNNER_ROOT/node_modules" "$INSTALL_DIR/node_modules"
elif [ -d "$RUNNER_ROOT/../../node_modules" ]; then
	ln -s "$(CDPATH='' cd -- "$RUNNER_ROOT/../.." && pwd)/node_modules" "$INSTALL_DIR/node_modules"
fi

{
	printf 'RUSUBAN_CLOUD_WSS_URL=%s\n' "$(quote_env "$CLOUD_URL")"
	printf 'RUSUBAN_RUNNER_NAME=%s\n' "$(quote_env "$RUNNER_NAME")"
	printf 'RUSUBAN_RUNNER_TOKEN=%s\n' "$(quote_env "$RUNNER_TOKEN")"
	printf 'RUSUBAN_TRUST_MODE=%s\n' "$(quote_env "$TRUST_MODE")"
	printf 'RUSUBAN_OS_CONTROL=%s\n' "'root-daemon'"
	printf 'RUSUBAN_IPC_ENDPOINT=%s\n' "$(quote_env "$RUN_DIR/gui-agent.sock")"
	printf 'PATH=%s\n' "$(quote_env "/Users/$QA_USER/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")"
} > "$CONFIG_DIR/runner.env"
chmod 0600 "$CONFIG_DIR/runner.env"

# 5. Compile & Sign RusubanRunnerGUI.app (Developer ID required unless --dev-adhoc!)
SWIFT_SRC="$RUNNER_ROOT/src/drivers/DesktopQA.swift"
if [ -f "$SWIFT_SRC" ]; then
	BUILD_TMP="$(mktemp -d)"
	trap 'rm -rf "$BUILD_TMP"' EXIT
	xcrun swiftc -parse-as-library "$SWIFT_SRC" -o "$BUILD_TMP/DesktopQA"

	mkdir -p "$GUI_APP/Contents/MacOS"
	install -m 0755 "$BUILD_TMP/DesktopQA" "$GUI_BINARY"
	cat > "$GUI_APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>org.rusuban.runner.gui</string>
  <key>CFBundleName</key><string>RusubanRunnerGUI</string>
  <key>CFBundleExecutable</key><string>DesktopQA</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
  <key>RusubanQAConsoleAccount</key><string>$QA_USER</string>
  <key>NSScreenCaptureUsageDescription</key><string>Rusuban QA requires Screen Recording to capture visual parity evidence.</string>
  <key>NSAppleEventsUsageDescription</key><string>Rusuban QA requires Accessibility/Automation to drive apps under test.</string>
</dict>
</plist>
PLIST
	/usr/bin/plutil -lint "$GUI_APP/Contents/Info.plist"

	if [ -n "$DEVELOPER_ID" ]; then
		/usr/bin/codesign --force --deep --options runtime --timestamp --sign "$DEVELOPER_ID" "$GUI_APP"
	else
		echo "WARNING: Using --dev-adhoc (--sign -); macOS TCC permissions will reset on rebuilds." >&2
		/usr/bin/codesign --force --deep --sign - --timestamp=none "$GUI_APP"
	fi
	/usr/bin/codesign --verify --strict --deep "$GUI_APP"
fi

# 6. Install root LaunchDaemon (org.rusuban.supervisor)
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"
cat > "$SUPERVISOR_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.rusuban.supervisor</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>set -a; . $CONFIG_DIR/runner.env; set +a; exec $NODE_BIN $INSTALL_DIR/dist/cli-supervisor.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/supervisor.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/supervisor.err.log</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$SUPERVISOR_PLIST"
/bin/launchctl bootout system/org.rusuban.supervisor 2>/dev/null || true
sleep 1
/bin/launchctl bootstrap system "$SUPERVISOR_PLIST" 2>/dev/null || /bin/launchctl kickstart -k system/org.rusuban.supervisor

# 7. Install dedicated DesktopQA Aqua LaunchAgent (org.rusuban.desktop-qa)
# Runs DesktopQA directly as org.rusuban.runner.gui so macOS TCC attributes Accessibility
# and Screen Recording permissions to the signed app bundle rather than parent node.
cat > "$DESKTOP_QA_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.rusuban.desktop-qa</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>org.rusuban.runner.gui</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>$GUI_BINARY</string>
    <string>--socket</string>
    <string>$DESKTOP_QA_SOCK</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/desktop-qa.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/desktop-qa.err.log</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$DESKTOP_QA_PLIST"

# 8. Install Aqua LaunchAgent (org.rusuban.gui-agent)
cat > "$GUI_AGENT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.rusuban.gui-agent</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$INSTALL_DIR/dist/cli-gui-agent.js</string>
    <string>--ipc</string>
    <string>$RUN_DIR/gui-agent.sock</string>
    <string>--macos-gui-socket</string>
    <string>$DESKTOP_QA_SOCK</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/Users/$QA_USER/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>RUSUBAN_MACOS_GUI_BIN</key><string>$GUI_BINARY</string>
    <key>RUSUBAN_MACOS_GUI_SOCKET</key><string>$DESKTOP_QA_SOCK</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/gui-agent.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/gui-agent.err.log</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$GUI_AGENT_PLIST"

QA_UID="$(id -u "$QA_USER")"
if /bin/launchctl print "gui/$QA_UID" >/dev/null 2>&1; then
	/bin/launchctl bootout "gui/$QA_UID/org.rusuban.desktop-qa" 2>/dev/null || true
	/bin/launchctl bootout "gui/$QA_UID/org.rusuban.gui-agent" 2>/dev/null || true
	sleep 1
	/bin/launchctl bootstrap "gui/$QA_UID" "$DESKTOP_QA_PLIST" 2>/dev/null || /bin/launchctl kickstart -k "gui/$QA_UID/org.rusuban.desktop-qa"
	/bin/launchctl bootstrap "gui/$QA_UID" "$GUI_AGENT_PLIST" 2>/dev/null || /bin/launchctl kickstart -k "gui/$QA_UID/org.rusuban.gui-agent"
fi

# 8. Detect Tart on Apple Silicon bare-metal Macs
if [ "$(uname -m)" = "arm64" ] && command -v tart >/dev/null 2>&1; then
	echo "Tart detected on Apple Silicon."
	if [ -n "$TART_BASE_IMAGE" ]; then
		sudo -u "$QA_USER" tart pull "$TART_BASE_IMAGE" || true
	fi
fi

# 9. Optional Cloudflare Access VNC Tunnel (loopback-only behind cloudflared)
if [ "$ENABLE_VNC" -eq 1 ]; then
	/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart \
		-activate -configure -access -on -users "$QA_USER" -privs -all -restart -agent 2>/dev/null || true
	if [ -n "$CLOUDFLARED_TOKEN" ] && command -v cloudflared >/dev/null 2>&1; then
		VNC_PLIST="/Library/LaunchDaemons/org.rusuban.cloudflared-vnc.plist"
		cat > "$VNC_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.rusuban.cloudflared-vnc</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(command -v cloudflared)</string>
    <string>tunnel</string>
    <string>--no-autoupdate</string>
    <string>run</string>
    <string>--token</string>
    <string>$CLOUDFLARED_TOKEN</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
PLIST
		/bin/launchctl bootout system/org.rusuban.cloudflared-vnc 2>/dev/null || true
		/bin/launchctl bootstrap system "$VNC_PLIST"
	fi
fi

echo "macOS Cloud QA Runner bootstrap complete ($RUNNER_NAME)."
