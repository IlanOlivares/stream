#!/bin/bash
# Subsplash uploader: sends finished exports to Subsplash through Transmit.
# Looks in  <Subsplash folder>/<Series>/OUTPUT/  for video files, once a minute.
# Installed by install.sh. Log: ~/Library/Application Support/SubsplashUploader/uploader.log

APP="$HOME/Library/Application Support/SubsplashUploader"
. "$APP/config"            # WATCH_ROOT, FAVORITE, FILES_TOKEN
. "$APP/report.sh"
LOG="$APP/uploader.log"
mkdir -p "$APP/sent" "$APP/state"

log() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }
notify() { /usr/bin/osascript -e "display notification \"$2\" with title \"$1\"" >/dev/null 2>&1; }
key() { /sbin/md5 -q -s "$1"; }

# Start the HyperDeck pull check alongside (it exits at once unless a pull is due).
if [ -z "$1" ] && [ -f "$APP/fetch.sh" ]; then ( /bin/bash "$APP/fetch.sh" </dev/null >/dev/null 2>&1 & ); fi

# One run at a time.
LOCK="$APP/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  pid=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
fi
echo $$ > "$LOCK/pid"
BEAT=""
trap '[ -n "$BEAT" ] && kill $BEAT 2>/dev/null; rm -rf "$LOCK"' EXIT

if [ ! -d "$WATCH_ROOT" ]; then log "Folder not found: $WATCH_ROOT"; exit 0; fi

case "$1" in
  --baseline) MODE=baseline ;;   # mark everything not yet sent as already done
  --pending)  MODE=pending ;;    # only list what would be sent
  *)          MODE=run ;;
esac

/usr/bin/find "$WATCH_ROOT" -mindepth 3 -maxdepth 3 -type f \
  \( -iname '*.mov' -o -iname '*.mp4' -o -iname '*.m4v' \) ! -name '.*' -print0 2>>"$LOG" |
while IFS= read -r -d '' f; do
  parent=$(basename "$(dirname "$f")" | tr '[:upper:]' '[:lower:]')
  [ "$parent" = "output" ] || continue
  k=$(key "$f")
  [ -e "$APP/sent/$k" ] && continue

  if [ "$MODE" = pending ]; then echo "  ${f#$WATCH_ROOT/}"; continue; fi
  if [ "$MODE" = baseline ]; then
    printf 'existing\t%s\n' "$f" > "$APP/sent/$k"
    echo "  already there, will not be sent: ${f#$WATCH_ROOT/}"
    continue
  fi

  size=$(/usr/bin/stat -f %z "$f" 2>/dev/null) || continue
  mtime=$(/usr/bin/stat -f %m "$f" 2>/dev/null) || continue
  psize=""; pmtime=""; count=0; fails=0
  [ -e "$APP/state/$k" ] && read -r psize pmtime count fails < "$APP/state/$k"
  if [ "$size" = "$psize" ] && [ "$mtime" = "$pmtime" ]; then
    count=$((count + 1))
  else
    [ -z "$psize" ] && log "New export seen: ${f#$WATCH_ROOT/}"
    count=1
  fi
  echo "$size $mtime $count ${fails:-0}" > "$APP/state/$k"

  # Finished = unchanged for 3 checks, untouched for 2 minutes, not open in any app.
  now=$(date +%s)
  [ "$count" -ge 3 ] || continue
  [ $((now - mtime)) -ge 120 ] || continue
  [ "$size" -gt 0 ] || continue
  if /usr/sbin/lsof -- "$f" >/dev/null 2>&1; then continue; fi

  name=$(basename "$f")
  log "Uploading: ${f#$WATCH_ROOT/} ($size bytes)"
  notify "Subsplash upload started" "$name"
  series=$(basename "$(dirname "$(dirname "$f")")")
  report upload running "$name" "$size" 0 "$series"
  beat upload "$name" "$size" "$series" & BEAT=$!
  out=$(/usr/bin/caffeinate -i /usr/bin/osascript "$APP/upload.applescript" "$FAVORITE" "$f" "$name" 2>&1)
  rc=$?
  kill $BEAT 2>/dev/null; BEAT=""
  if [ $rc -eq 0 ]; then
    printf 'uploaded %s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$f" > "$APP/sent/$k"
    rm -f "$APP/state/$k"
    log "Uploaded: $name ($out)"
    notify "Subsplash upload finished" "$name"
    report upload done "$name" "$size" "$size" "$series"
  else
    fails=$((${fails:-0} + 1))
    log "Upload failed ($fails of 3): $name: $out"
    if [ "$fails" -ge 3 ]; then
      printf 'failed %s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$f" > "$APP/sent/$k"
      rm -f "$APP/state/$k"
      notify "Subsplash upload failed" "$name. Not retrying."
      report upload failed "$name" "$size" 0 "$series" "$(printf '%s' "$out" | tail -1 | cut -c1-150)"
    else
      echo "$size $mtime 0 $fails" > "$APP/state/$k"
      notify "Subsplash upload failed" "$name. Will retry."
    fi
  fi
done
