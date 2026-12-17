#!/bin/bash
# Installs (or updates) the Subsplash uploader on this Mac.
# Run:  bash ~/Desktop/Subsplash/_uploader/install.sh
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
WATCH_ROOT="$(dirname "$HERE")"
APP="$HOME/Library/Application Support/SubsplashUploader"
BUNDLE="$APP/Subsplash Uploader.app"
LABEL="com.ilanolivares.subsplash-uploader"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
FIRST=1; [ -d "$APP/sent" ] && FIRST=0

echo "Subsplash uploader"
echo "Watching: $WATCH_ROOT/<Series>/OUTPUT/"
echo
mkdir -p "$APP" "$HOME/Library/LaunchAgents"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true

# Which Transmit server to use (asked once).
if [ ! -f "$APP/config" ]; then
  echo "Servers saved in Transmit (if macOS asks to let Terminal control Transmit, choose OK):"
  names=$(/usr/bin/osascript -e 'tell application "Transmit" to set n to name of favorites' -e "set AppleScript's text item delimiters to linefeed" -e 'return n as text' 2>/dev/null || true)
  if [ -z "$names" ]; then echo "Could not read Transmit's servers. Open Transmit once and run this again."; exit 1; fi
  i=0
  while IFS= read -r n; do i=$((i + 1)); echo "  $i) $n"; done <<< "$names"
  printf "Number of the Subsplash server: "
  read -r pick
  FAVORITE=$(printf '%s\n' "$names" | sed -n "${pick}p")
  if [ -z "$FAVORITE" ]; then echo "No server chosen. Nothing installed."; exit 1; fi
  { printf 'WATCH_ROOT=%q\n' "$WATCH_ROOT"; printf 'FAVORITE=%q\n' "$FAVORITE"; } > "$APP/config"
fi
. "$APP/config"

cp "$HERE/watch.sh" "$HERE/upload.applescript" "$HERE/fetch.sh" "$HERE/pick.js" "$HERE/report.sh" "$APP/"
NEWTOKEN=0
if ! grep -q "^FILES_TOKEN=" "$APP/config"; then
  printf 'FILES_TOKEN=%s\n' "$(/usr/bin/openssl rand -hex 24)" >> "$APP/config"; NEWTOKEN=1
fi
chmod 600 "$APP/config"
grep -q "^HYPERDECK=" "$APP/config" || echo "HYPERDECK=172.16.1.184" >> "$APP/config"
chmod +x "$APP/watch.sh"
: > "$APP/uploader.log"

if [ "$FIRST" = 1 ]; then
  echo "Marking the exports that are already here, so only new ones are sent:"
  /bin/bash "$APP/watch.sh" --baseline
else
  pending=$(/bin/bash "$APP/watch.sh" --pending)
  if [ -n "$pending" ]; then
    echo "These files have not been sent yet and WILL be uploaded:"
    echo "$pending"
    printf "Upload them? y = upload, n = treat them as already done: "
    read -r ans
    if [ "$ans" != "y" ] && [ "$ans" != "Y" ]; then /bin/bash "$APP/watch.sh" --baseline >/dev/null; echo "Marked as already done."; fi
  fi
fi

# A small background app, so macOS can ask for exactly the access it needs
# (the Desktop folder, and control of Transmit) and nothing more.
if [ ! -d "$BUNDLE" ]; then
  SRC="$(mktemp -d)/uploader.applescript"
  cat > "$SRC" <<'AS'
on runWatcher()
	try
		do shell script "/bin/bash " & quoted form of ((POSIX path of (path to home folder)) & "Library/Application Support/SubsplashUploader/watch.sh")
	end try
end runWatcher
on run
	runWatcher()
end run
on idle
	runWatcher()
	return 60
end idle
AS
  /usr/bin/osacompile -s -o "$BUNDLE" "$SRC"
  PB=/usr/libexec/PlistBuddy; INFO="$BUNDLE/Contents/Info.plist"
  $PB -c "Add :LSUIElement bool true" "$INFO" 2>/dev/null || $PB -c "Set :LSUIElement true" "$INFO"
  $PB -c "Add :CFBundleIdentifier string $LABEL" "$INFO" 2>/dev/null || $PB -c "Set :CFBundleIdentifier $LABEL" "$INFO"
  $PB -c "Add :NSDesktopFolderUsageDescription string 'Finds finished exports in Desktop > Subsplash.'" "$INFO" 2>/dev/null || true
  $PB -c "Add :NSAppleEventsUsageDescription string 'Asks Transmit to upload finished exports to Subsplash.'" "$INFO" 2>/dev/null || $PB -c "Set :NSAppleEventsUsageDescription 'Asks Transmit to upload finished exports to Subsplash.'" "$INFO"
  /usr/bin/codesign --force --deep -s - "$BUNDLE" 2>/dev/null
  echo "Built: Subsplash Uploader.app"
fi

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BUNDLE/Contents/MacOS/applet</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
PL
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo
echo "Installed. Server: $FAVORITE"
echo "macOS will now ask twice on behalf of \"Subsplash Uploader\":"
echo "  1. access to files in the Desktop folder   -> Allow"
echo "  2. control of Transmit (at the first upload) -> Allow"
echo "HyperDeck pulls: Wednesday 10:00 pm, Sunday 3:00 pm (10:45 recording), into <SERIES>/SOURCE."
if [ "$NEWTOKEN" = 1 ] || [ "$1" = "--copy-token" ]; then
  grep "^FILES_TOKEN=" "$APP/config" | cut -d= -f2 | tr -d '\n' | /usr/bin/pbcopy
  echo
  echo "STATUS TOKEN: a new token is on your clipboard (it is not shown here). Add it to Cloudflare once:"
  echo "  dash.cloudflare.com > Workers & Pages > abundant-stream > Settings > Variables and Secrets > Add"
  echo "  Type: Secret, Name: FILES_TOKEN, Value: paste, then Deploy."
  echo "  To copy it again later:  bash ~/Desktop/Subsplash/_uploader/install.sh --copy-token"
fi
echo "Log:       $APP/uploader.log"
echo "Turn off:  launchctl bootout gui/$(id -u)/$LABEL"
