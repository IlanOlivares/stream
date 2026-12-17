#!/bin/bash
# HyperDeck pull: downloads a service's recording from the HyperDeck into
#   <Subsplash folder>/<SERIES>/SOURCE/
# Automatic: Wednesday's recording at 10:00 pm, Sunday's 10:45 recording at 3:00 pm.
# Never downloads while the HyperDeck is recording. Read-only on the HyperDeck.
#
# By hand:   fetch.sh --date 2026-12-13 --time 9:00
#            fetch.sh --file HyperDeck_0106.mp4 --folder "SOME SERIES"
# Or put one line in  _uploader/pull-now.txt :   2026-12-13 9:00
# A different service for the next automatic pull:  _uploader/next-pull.txt  with a time, e.g.  9:00

APP="$HOME/Library/Application Support/SubsplashUploader"
. "$APP/config"
. "$APP/report.sh"
HD="${HYPERDECK:-172.16.1.184}"
WORKER="${WORKER:-https://abundant-stream.proud-base-a9ba.workers.dev}"
LOG="$APP/uploader.log"
mkdir -p "$APP/pulled"

log() { printf '%s  Pull: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }
notify() { /usr/bin/osascript -e "display notification \"$2\" with title \"$1\"" >/dev/null 2>&1; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
say() { log "$*"; [ -t 1 ] && echo "$*"; }

LOCK="$APP/pull.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  pid=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then exit 0; fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
fi
echo $$ > "$LOCK/pid"
BEAT=""
trap '[ -n "$BEAT" ] && kill $BEAT 2>/dev/null; rm -rf "$LOCK"' EXIT

MODE=auto; FILE=""; FOLDER=""; DAY=$(date +%Y-%m-%d); PREF=""; WIN=60; USED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --file) FILE="$2"; MODE=manual; shift 2 ;;
    --folder) FOLDER="$2"; shift 2 ;;
    --date) DAY="$2"; MODE=manual; shift 2 ;;
    --time) PREF="$2"; MODE=manual; shift 2 ;;
    *) shift ;;
  esac
done

# A request left in pull-now.txt runs once, right away.
REQ="$WATCH_ROOT/_uploader/pull-now.txt"
if [ "$MODE" = auto ] && [ -f "$REQ" ]; then
  line=$(head -1 "$REQ" | tr -d '\r')
  mv -f "$REQ" "$REQ.done"
  case "$line" in
    20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]\ *) DAY="${line%% *}"; PREF="${line#* }"; MODE=manual ;;
    *.mp4*|*.mov*) FILE="${line%%|*}"; case "$line" in *"|"*) FOLDER="${line#*|}" ;; esac; MODE=manual ;;
  esac
  log "request from pull-now.txt: $line"
fi

if [ "$MODE" = auto ]; then
  hm=$((10#$(date +%H%M)))
  RULES="$WATCH_ROOT/_uploader/pulls.txt"
  rule_for() { [ -f "$RULES" ] && awk -v d="$1" '$1==d {print $2; exit}' "$RULES" | tr -d '\r'; }
  today=$(date +%Y-%m-%d); yday=$(date -v-1d +%Y-%m-%d)
  rt=$(rule_for "$today"); ry=$(rule_for "$yday")
  start=2200; [ "$(date +%a)" = Sun ] && start=1500
  if [ -n "$rt" ] && [ "$rt" != skip ] && [ $hm -ge $start ]; then DAY=$today; PREF=$rt        # special day (pulls.txt)
  elif [ $hm -lt 600 ] && [ -n "$ry" ]; then [ "$ry" = skip ] && exit 0; DAY=$yday; PREF=$ry  # still last night's special pull
  elif [ -n "$rt" ]; then exit 0                                                             # special day, not time yet, or skip
  else
    case "$(date +%a)" in
      Wed) [ $hm -ge 2200 ] || exit 0; PREF=18:30 ;;
      Thu) [ $hm -lt 600 ] || exit 0; DAY=$yday; PREF=18:30 ;;   # still Wednesday's pull
      Sun) [ $hm -ge 1500 ] || exit 0; PREF=10:45 ;;
      *) exit 0 ;;
    esac
  fi
  [ -e "$APP/pulled/$DAY" ] && exit 0
  nowS=$(date +%s); last=$(cat "$APP/pull-try" 2>/dev/null || echo 0)
  [ $((nowS - last)) -ge 600 ] || exit 0          # one try every 10 minutes
  echo "$nowS" > "$APP/pull-try"
  OV="$WATCH_ROOT/_uploader/next-pull.txt"
  if [ -f "$OV" ]; then
    t=$(head -1 "$OV" | tr -d ' \r\n')
    case "$t" in [0-9]:[0-9][0-9]|[0-9][0-9]:[0-9][0-9]) PREF="$t"; USED="$OV" ;; esac
  fi
fi

warn_once() {   # one notification per day and reason
  local f="$APP/pulled/$DAY.warned-$1"
  [ -e "$f" ] && return 1; : > "$f"; notify "HyperDeck download" "$2"
}

state=$(/usr/bin/curl -s -m 10 "http://$HD/control/api/v1/transports/0")
if [ -z "$state" ]; then say "HyperDeck can't be reached at $HD"; warn_once reach "The HyperDeck can't be reached. Will keep trying."; exit 0; fi
case "$state" in *InputRecord*) say "HyperDeck is recording; waiting"; exit 0 ;; esac

mounts=$(/usr/bin/curl -s -m 15 "http://$HD/mounts/")
menc=$(/usr/bin/osascript -l JavaScript "$APP/pick.js" mount "$mounts" 2>>"$LOG")
if [ -z "$menc" ] || [ "$menc" = NONE ]; then say "HyperDeck shows no SSD"; warn_once ssd "The HyperDeck shows no SSD. Was it removed?" && report pull failed "the $DAY recording" 0 0 "" "The HyperDeck shows no SSD. Was it removed?"; exit 0; fi

list=$(/usr/bin/curl -s -m 30 "http://$HD/mounts/$menc/")
prep=$(/usr/bin/curl -s -m 15 "$WORKER/prep")
out=$(/usr/bin/osascript -l JavaScript "$APP/pick.js" pick "$list" "$prep" "$DAY" "$PREF" "$WIN" "$FILE" 2>>"$LOG")
if [ -z "$out" ] || [ "$out" = NONE ]; then say "no recording found for $DAY ${PREF}${FILE}"; exit 0; fi
IFS=$'\t' read -r name size folder enc <<< "$out"
[ -n "$FOLDER" ] && folder="$FOLDER"

# Optional renames in _uploader/folders.txt, one per line:   A Pastor's Gift = CHRISTMAS AT ABUNDANT
MAP="$WATCH_ROOT/_uploader/folders.txt"
if [ -f "$MAP" ]; then
  while IFS= read -r ln; do
    case "$ln" in *=*) ;; *) continue ;; esac
    k=$(printf '%s' "${ln%%=*}" | sed 's/^ *//; s/ *$//'); v=$(printf '%s' "${ln#*=}" | tr -d '\r' | sed 's/^ *//; s/ *$//')
    if [ -n "$v" ] && [ "$(lower "$k")" = "$(lower "$folder")" ]; then folder="$v"; fi
  done < "$MAP"
fi

dir=""
for d in "$WATCH_ROOT"/*/; do
  b=$(basename "$d"); [ "$(lower "$b")" = "$(lower "$folder")" ] && dir="$WATCH_ROOT/$b"
done
[ -z "$dir" ] && dir="$WATCH_ROOT/$folder"
dest="$dir/SOURCE"

done_mark() { [ "$MODE" = auto ] && : > "$APP/pulled/$DAY"; [ -n "$USED" ] && mv -f "$USED" "$USED.used"; }

have=$(/usr/bin/find "$dir" -maxdepth 2 -type f -name "$name" 2>/dev/null | head -1)
if [ -n "$have" ] && [ "$(/usr/bin/stat -f %z "$have")" = "$size" ]; then say "already here: ${have#$WATCH_ROOT/}"; done_mark; exit 0; fi

mkdir -p "$dest" || { say "can't create $dest"; warn_once folder "Couldn't create the SOURCE folder."; exit 0; }
freeK=$(/bin/df -k "$dest" | awk 'NR==2 {print $4}')
if [ "$freeK" -lt $((size / 1024 + 10485760)) ]; then say "not enough free space for $name"; warn_once space "Not enough free space on the Mac for $name." && report pull failed "$name" "$size" 0 "" "Not enough free space on the Mac Mini."; exit 0; fi

say "downloading $name ($size bytes) to ${dest#$WATCH_ROOT/}"
notify "HyperDeck download started" "$name"
part="$dest/$name.part"; tries=0; got=0
where="$(basename "$dir") › SOURCE"
report pull running "$name" "$size" "$(/usr/bin/stat -f %z "$part" 2>/dev/null || echo 0)" "$where"
beat pull "$name" "$size" "$where" "$part" & BEAT=$!
while [ $tries -lt 40 ]; do
  tries=$((tries + 1))
  /usr/bin/caffeinate -i /usr/bin/curl -f -sS -C - --connect-timeout 20 -o "$part" "http://$HD/mounts/$menc/$enc" 2>>"$LOG"
  got=$(/usr/bin/stat -f %z "$part" 2>/dev/null || echo 0)
  [ "$got" = "$size" ] && break
  sleep 20
done
kill $BEAT 2>/dev/null; BEAT=""
if [ "$got" = "$size" ]; then
  mv -f "$part" "$dest/$name"
  report pull done "$name" "$size" "$size" "$where"
  say "finished $name -> ${dest#$WATCH_ROOT/} (attempts: $tries)"
  notify "HyperDeck download finished" "$name is in ${dest#$WATCH_ROOT/}"
  done_mark
else
  say "download incomplete: $got of $size bytes after $tries attempts; will resume"
  warn_once incomplete "$name didn't finish downloading. Will resume."
fi
