# Abundant Stream worker (Cloudflare, free plan)

Runs every minute. It watches, alerts and turns Restream destinations off. It never starts or stops the stream.

- **Missed-report alert:** if Companion's status goes quiet for 20+ minutes, one alert; another when it recovers.
- **Emergency phone call:** during a service, ntfy calls the owner if both encoders are off for 3+ minutes, the
  church Mac sends nothing for 5+ minutes, or the service never went live. Once per service.
- **Restream destinations:** alert 30 minutes before a service and at service start if a needed destination is
  off. After services it turns destinations off (KTSM from 10:27 Sunday; everything at 2:10 pm Sunday and
  8:10 pm Wednesday), retrying for a few minutes because Restream refuses changes while a stream is in progress.
  Scheduled events such as the Saturday replay are left alone.
- **YouTube:** two minutes after each Live Check, alerts if the English channel (and, when there is one, the
  week's Spanish stream) isn't live. Only asks YouTube during service windows.
- **Restart reminder:** 9:00 am on the day of an evening service, 9:00 pm the night before a morning one, if the
  church Mac hasn't restarted in 24 hours.
- **Timed checks retry:** every check that runs at a set minute (restart reminder, Health Check arrived,
  destinations on, YouTube live, day-before setup, Spanish event, unlisting, digest) runs in a short window and is
  marked done only when it finishes (`dueOnce`). A failed read of ntfy, Restream or YouTube is retried the next
  minute instead of being skipped, and an unreadable service is never reported as off or missing.
- **Heartbeat double-read:** "Church Mac is silent" and "reporting again" are sent only when two reads in a row agree.
- **Replay days (Saturday):** ✅ once when the pre-recorded stream appears in Restream at the right time (looked for
  every 30 minutes, the day before and the day of); ⚠️ at 10:00 am and 2:00 pm on the day if it's missing or at the
  wrong time. The upload itself can't be seen through Restream's API, only the scheduled stream.
- **Tests:** `sh worker/test/run.sh` (fake clock, fake ntfy and Restream).
- **Service history and summary:** 10 minutes after each service (later if it was extended and still live), a
  history entry (status page, last 200 kept) and a short summary to the phone.
- **Silent audio:** during a service, one alert when Companion reports 60 s of silence on the English program
  audio (`aud_en`) or the interpreter's mic (`aud_es`), and an all-clear when sound returns.
- **YouTube health:** every 5 minutes during a service, YouTube's own stream health for each channel; alerts after
  two bad readings in a row. Also shown on the status page.
- **Extended services:** when Companion's Extend button has pushed the end (`end_until`), destination turn-off waits
  until the stream has actually stopped.
- **Extend button, what Companion needs:** every service's End has the conditions `extend_min` = 0 and `end_until` = 0, and
  `End postponed` has an event at every service's end time. Delayed End sets `end_until` to -1 while it winds down. A Go Live
  that follows another service runs as one sequential Action Group whose first step is a loop that waits until an extended one
  has stopped (plus 90 s; outside a sequential group Companion would not wait for the loop), so the service
  running long is never cut off and the next goes live right after it.
- **Extend messages:** "received" at the press, "holding" only once Companion is past the normal end and still live, urgent
  if the stream stops before the promised end or the press came too late, and a note when the next service goes live.
- **Monday digest:** 9:00 am Monday, last week's peak viewers (vs the week before), anything that needed attention,
  and which of this week's services still need info.
- **Which feed is on air:** follows Restream's failover rules from Companion's reports (ATEM primary, OBS backup;
  Restream stays on the backup until OBS's stream stops). Alerts on a switch to the backup, when the ATEM is back
  but Restream is still on the backup (press Return to ATEM in Companion), and when it's back on the ATEM.
- **Health Check arrival:** 5 minutes after each Health Check time, alerts if Companion's message didn't arrive
  (its triggers may not match `schedule.json`).
- **Good to go:** when the hourly setup records the last step for a service day, the worker runs the full check and
  sends "✅ … is set up and good to go" (or ⚠️ with what's still missing), once per submission.
- **Day-before check:** 8:30 pm the night before each service day (after the 8:00 pm automatic setup) (noon on a replay-only Saturday): Subsplash
  marked done in prep.json, both permanent links (followed through their share links), Restream title and
  destinations, the Spanish YouTube event (Auto-start/Auto-stop). Silent when all is well (the setup run already confirmed); ⚠️ if something is missing, rechecked on the day before its first service (7:00 am when that is before 12:30, otherwise noon), unless a later setup run already confirmed it. While an extended service is pending, only its own turn-off sends the "is over" ✅.
- **Spanish YouTube event:** noon the day before each service with Spanish, creates the broadcast on Abundant
  Español if missing (title from prep.json, Auto-start and Auto-stop on, same reusable stream key as last time).
- **Archives:** 15 minutes after the day's last service, unlists that day's earlier live recordings on the English
  channel; the last one is unlisted once the edited upload appears. Silent unless it fails (⚠️).
- **Weekly info form:** `/prep/form` lets the church send series, part, outline link (and optionally a description)
  for a service day, protected by the `PREP_CODE` passcode. Saved in KV and laid over prep.json at `/prep`
  (the status page, digest, day-before check and Spanish event title all read it); a 📝 alert goes to the phone.
- **Drafting from sermon notes:** with the `ANTHROPIC_API_KEY` secret, the form's first step reads an uploaded PDF,
  Word file or pasted notes and drafts the series/part (or event name), the Subsplash description and a fill-in
  outline in the church's format (`/prep/draft`); picking an existing Subsplash outline drafts a description from
  it (`/prep/describe`). Drafted outlines are at `/prep/outline?date=…` for building in Subsplash. Without the key,
  the file is stored for 30 days (`/prep/file`) and drafted at setup. 25 drafts a day at most.
- **Automatic setup:** `/prep/pending` lists form entries still to set up (what's left, the Spanish link, the drafted
  outline, any Saturday replay, and whether shared items may change yet: permanent links and the Restream title wait
  until every earlier service has ended). The Mac Mini's hourly scheduled task does the work in Chrome and marks each
  step with `POST /prep/status {date, sid, step}`. A resend keeps progress and lists what changed (`updates`).
- **Replay checks** count a replay that has already started (Restream's in-progress list) as found, and also confirm the scheduled replay has YouTube, Facebook and Subsplash selected; an unreadable
  channel list counts as unknown, never as off. Restream reads for `/restream/status` and `/setup/check` run in parallel.
- All times come from `schedule.json` (see the repo README).

Routes: `/restream/status` (includes the feed), `/youtube/status`, `/history`, `/feed` (read by the status page);
`/schedule/today`, `/setup/check?date=YYYY-MM-DD` (dry run of the day-before check, sends nothing),
`/youtube/spanish?date=…&key=…` (the Spanish event; `create=1` makes it if missing), `/youtube/connected`;
`/restream/test`, `/youtube/test`, `/ntfy-check`, `/` (diagnostics, change nothing); `/restream/connect` and
`/youtube/connect?ch=en|es` (only work while that sign-in is missing).

Secrets (Cloudflare → Settings → Variables and Secrets): `RESTREAM_CLIENT_ID`, `RESTREAM_CLIENT_SECRET`,
`NTFY_TOKEN`, `PREP_CODE` (form passcode), `ANTHROPIC_API_KEY` (form drafting, optional), `YOUTUBE_API_KEY`, `YT_CLIENT_ID`, `YT_CLIENT_SECRET` (Google sign-in for managing the two
YouTube channels). State is kept in the `STATE` KV namespace.
