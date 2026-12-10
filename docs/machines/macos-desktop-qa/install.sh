#!/bin/sh
set -eu
umask 077

[ "$(id -un)" = rusuban ] || {
    echo 'Install from the dedicated standard account rusuban.' >&2
    exit 1
}
workspace="$HOME/rusuban"
driver="$workspace/desktop-qa"
bundle="$HOME/Applications/Rusuban Desktop QA.app"
binary="$bundle/Contents/MacOS/DesktopQA"
agent="$HOME/Library/LaunchAgents/org.rusuban.desktop-qa.plist"
[ ! -e "$bundle" ] && [ ! -e "$driver" ] && [ ! -e "$agent" ] || {
    echo 'An existing QA driver is present. Review and back it up before replacing it.' >&2
    exit 1
}

source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
build=$(mktemp -d "$workspace/.desktop-build.XXXXXXXX")
trap 'rm -f "$build/DesktopQA"; rmdir "$build"' EXIT
xcrun swiftc -parse-as-library "$source_dir/DesktopQA.swift" "$source_dir/KeyboardShortcuts.swift" -o "$build/DesktopQA"

mkdir -p "$driver" "$bundle/Contents/MacOS" "$(dirname "$agent")"
install -m 700 "$build/DesktopQA" "$binary"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>org.rusuban.desktop-qa</string>
  <key>CFBundleName</key><string>Rusuban Desktop QA</string>
  <key>CFBundleExecutable</key><string>DesktopQA</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$bundle/Contents/Info.plist"
/usr/bin/codesign --sign - --timestamp=none "$bundle"
/usr/bin/codesign --verify --strict "$bundle"

cat > "$driver/start-mcp.sh" <<'WRAPPER'
#!/bin/sh
set -eu
[ "$#" -eq 1 ] || exit 2
[ "$(id -un)" = rusuban ] || exit 3
if [ "$(/usr/bin/stat -f %Su /dev/console)" != rusuban ]; then
    echo 'Log into the dedicated macOS graphical console as rusuban.' >&2
    exit 3
fi
printf '%s\n' "$1" | /usr/bin/grep -Eq '^worker-[0-9]{14}-[a-z0-9]{4}$' || exit 2
socket="$HOME/rusuban/desktop-qa/control.sock"
[ -S "$socket" ] || {
    echo 'The Rusuban Desktop QA LaunchAgent is unavailable in this GUI session.' >&2
    exit 3
}
{ printf '%s\n' "$1"; cat; } | /usr/bin/nc -U "$socket"
WRAPPER
chmod 700 "$driver/start-mcp.sh"

# The Unix socket is accessible only to rusuban. launchd hands each connection to the
# app in the Aqua session, so it never inherits the SSH process's background UI context.
cat > "$agent" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.rusuban.desktop-qa</string>
  <key>ProgramArguments</key><array><string>$binary</string><string>$workspace</string></array>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>Sockets</key>
  <dict>
    <key>Control</key>
    <dict>
      <key>SockPathName</key><string>$driver/control.sock</string>
      <key>SockPathMode</key><integer>384</integer>
    </dict>
  </dict>
  <key>StandardErrorPath</key><string>$driver/launch-error.log</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$agent"
target="gui/$(id -u)"
if /bin/launchctl print "$target" >/dev/null 2>&1; then
    /bin/launchctl bootstrap "$target" "$agent"
else
    echo 'LaunchAgent is installed and starts when rusuban signs in to the Mac desktop.'
fi