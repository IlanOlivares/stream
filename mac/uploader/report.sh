# Tells the cloud worker about a transfer, for the dashboard and the phone messages.
# Sourced by watch.sh and fetch.sh. Does nothing until the installer has made FILES_TOKEN.
json_str() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\000-\037'; }
report() {   # job state name size done folder note
  [ -n "$FILES_TOKEN" ] || return 0
  local body tries=1
  body="{\"job\":\"$1\",\"state\":\"$2\",\"name\":\"$(json_str "$3")\",\"size\":${4:-0},\"done\":${5:-0},\"folder\":\"$(json_str "$6")\",\"note\":\"$(json_str "$7")\"}"
  [ "$2" = running ] || tries=3          # a finished or failed transfer is worth a retry
  while [ $tries -gt 0 ]; do
    /usr/bin/curl -sf -m 15 -o /dev/null -X POST -H "Authorization: Bearer $FILES_TOKEN" -H 'content-type: application/json' \
      --data-binary "$body" "${WORKER:-https://abundant-stream.proud-base-a9ba.workers.dev}/files" && return 0
    tries=$((tries - 1)); [ $tries -gt 0 ] && sleep 10
  done
  return 0
}
beat() {     # job name size folder [file to measure]: reports "running" every 2 minutes until killed
  local d
  while sleep 120; do
    d=0; [ -n "$5" ] && d=$(/usr/bin/stat -f %z "$5" 2>/dev/null || echo 0)
    report "$1" running "$2" "$3" "$d" "$4"
  done
}
