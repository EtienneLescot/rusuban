#!/usr/bin/env bash
# Zero-friction idempotent root bootstrap for Linux QA runners (Vivo / Cloud Linux VM).
# Usage:
#   sudo bash bootstrap-linux-qa.sh --token "<runner-token>" --cloud-url "wss://your-cloud.example.com/ws/runner"
set -euo pipefail

QA_USER="${RUSUBAN_QA_USER:-rusuban}"
CLOUD_URL="${RUSUBAN_CLOUD_WSS_URL:-}"
RUNNER_NAME="${RUSUBAN_RUNNER_NAME:-$(hostname -s)}"
RUNNER_TOKEN="${RUSUBAN_RUNNER_TOKEN:-}"
TRUST_MODE="${RUSUBAN_TRUST_MODE:-dedicated-qa}"

while [ "$#" -gt 0 ]; do
	case "$1" in
		--token) RUNNER_TOKEN="$2"; shift 2 ;;
		--cloud-url) CLOUD_URL="$2"; shift 2 ;;
		--name) RUNNER_NAME="$2"; shift 2 ;;
		--trust) TRUST_MODE="$2"; shift 2 ;;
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

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
RUNNER_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
INSTALL_DIR="/opt/rusuban/runner"
CONFIG_DIR="/etc/rusuban"
RUN_DIR="/run/rusuban"

# 1. Ensure X11/Wayland AT-SPI & media dependencies
if command -v apt-get >/dev/null 2>&1; then
	apt-get update -q
	DEBIAN_FRONTEND=noninteractive apt-get install -y -q \
		git ffmpeg xdotool ydotool grim scrot xvfb dbus-x11 at-spi2-core imagemagick || true
elif command -v dnf >/dev/null 2>&1; then
	dnf install -y -q git ffmpeg xdotool ydotool grim xorg-x11-server-Xvfb at-spi2-core ImageMagick || true
fi

# 2. Ensure dedicated QA account
if ! id "$QA_USER" >/dev/null 2>&1; then
	useradd --create-home --shell /bin/bash "$QA_USER"
	usermod -p '*' "$QA_USER"
fi
QA_HOME="$(getent passwd "$QA_USER" | cut -d: -f6)"
QA_UID="$(id -u "$QA_USER")"

# 3. Scoped QA sudoers
SUDOERS_FILE="/etc/sudoers.d/rusuban-qa"
cat > "$SUDOERS_FILE.tmp" <<EOF
Defaults:$QA_USER !requiretty
$QA_USER ALL=(root) NOPASSWD: /usr/bin/dpkg, /usr/bin/rpm, /usr/bin/systemctl restart rusuban-supervisor
EOF
chmod 0440 "$SUDOERS_FILE.tmp"
visudo -cf "$SUDOERS_FILE.tmp"
mv "$SUDOERS_FILE.tmp" "$SUDOERS_FILE"

# 4. Disable sleep/suspend & configure GDM/SDDM autologin
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1 || true

if [ -d /etc/gdm3 ] || [ -d /etc/gdm ]; then
	GDM_CONF="/etc/gdm3/custom.conf"
	[ -f /etc/gdm/custom.conf ] && GDM_CONF="/etc/gdm/custom.conf"
	mkdir -p "$(dirname "$GDM_CONF")"
	cat > "$GDM_CONF" <<EOF
[daemon]
AutomaticLoginEnable=True
AutomaticLogin=$QA_USER
EOF
fi

if command -v sddm >/dev/null 2>&1 || [ -d /etc/sddm.conf.d ]; then
	mkdir -p /etc/sddm.conf.d
	cat > /etc/sddm.conf.d/rusuban-autologin.conf <<EOF
[Autologin]
User=$QA_USER
Session=plasma
EOF
fi

# 5. Install runner runtime & environment
mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" "$RUN_DIR" "$QA_HOME/rusuban"
chown -R "$QA_USER:$QA_USER" "$QA_HOME/rusuban"
chown root:"$QA_USER" "$RUN_DIR"
chmod 0775 "$RUN_DIR"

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

cat > "$CONFIG_DIR/runner.env" <<EOF
RUSUBAN_CLOUD_WSS_URL=$CLOUD_URL
RUSUBAN_RUNNER_NAME=$RUNNER_NAME
RUSUBAN_RUNNER_TOKEN=$RUNNER_TOKEN
RUSUBAN_TRUST_MODE=$TRUST_MODE
RUSUBAN_OS_CONTROL=root-daemon
RUSUBAN_IPC_ENDPOINT=$RUN_DIR/gui-agent.sock
PATH=$QA_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
EOF
chmod 0600 "$CONFIG_DIR/runner.env"

# 6. Install root systemd supervisor service
NODE_BIN="${RUSUBAN_NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ]; then
	NODE_BIN="$(find "$QA_HOME/.nvm/versions/node" -maxdepth 3 -name node -type f 2>/dev/null | sort -V | tail -n 1 || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
	echo "Node.js >= 22 binary not found. Install Node or pass RUSUBAN_NODE_BIN." >&2
	exit 1
fi
cat > /etc/systemd/system/rusuban-supervisor.service <<EOF
[Unit]
Description=Rusuban Cloud Runner Supervisor
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Group=$QA_USER
EnvironmentFile=$CONFIG_DIR/runner.env
ExecStart=$NODE_BIN $INSTALL_DIR/dist/cli-supervisor.js
Restart=always
RestartSec=3
RuntimeDirectory=rusuban
RuntimeDirectoryMode=0775

[Install]
WantedBy=multi-user.target
EOF

# 7. Enable systemd --user GUI agent inside graphical session + AT-SPI accessibility bus
loginctl enable-linger "$QA_USER" || true
USER_SYSTEMD_DIR="$QA_HOME/.config/systemd/user"
mkdir -p "$USER_SYSTEMD_DIR"
cat > "$USER_SYSTEMD_DIR/rusuban-gui-agent.service" <<EOF
[Unit]
Description=Rusuban GUI Session Agent
After=graphical-session.target

[Service]
Type=simple
Environment=GTK_MODULES=gail:atk-bridge
Environment=QT_ACCESSIBILITY=1
Environment=NO_AT_BRIDGE=0
Environment=RUSUBAN_IPC_ENDPOINT=$RUN_DIR/gui-agent.sock
ExecStart=$NODE_BIN $INSTALL_DIR/dist/cli-gui-agent.js
Restart=always
RestartSec=3

[Install]
WantedBy=graphical-session.target
EOF
chown -R "$QA_USER:$QA_USER" "$QA_HOME/.config"

systemctl daemon-reload
systemctl enable --now rusuban-supervisor.service
if [ -S "/run/user/$QA_UID/bus" ]; then
	sudo -u "$QA_USER" XDG_RUNTIME_DIR="/run/user/$QA_UID" systemctl --user daemon-reload
	sudo -u "$QA_USER" XDG_RUNTIME_DIR="/run/user/$QA_UID" systemctl --user enable --now rusuban-gui-agent.service || true
fi

echo "Linux QA Runner bootstrap complete ($RUNNER_NAME)."
