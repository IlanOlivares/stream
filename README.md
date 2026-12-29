# Abundant Church — Stream Status

Public status page for Abundant Church's livestreams, served by GitHub Pages at
https://ilanolivares.github.io/stream/. The full runbook (alerts, schedule, emergency card, change rules)
lives in the "Abundant Livestream Runbook" doc.

## What's here

- `index.html`: the status page. It reads:
  - Companion's status reports from ntfy (`abundant-status-m4p8w2`): once a minute during a service, every
    15 minutes otherwise.
  - Alerts from ntfy (`abundant-stream-k7x2q9`), the same messages sent to the phone.
  - Companion's routine "ready" and "service ended" messages go to a quiet log topic (`abundant-log-k7x2q9`) that no phone
    subscribes to; the worker reads it to confirm each Health Check ran. Warnings still go to the alerts topic.
  - Restream destinations, YouTube live status and recent-service history from the cloud worker.
  - The week's services from the church's form submissions (worker `/prep/form`), merged at the worker's `/prep`,
    which the page reads first. `prep.json` holds only the platform links now (its `services` list is a manual
    fallback and is normally empty).
- `report.html`: the monthly viewer report for church leadership, from the worker's `/history`.
- `worker/`: the Cloudflare worker (see `worker/README.md`). Pushing to `main` deploys it.

Both ntfy topics are reserved: anyone can read, only the owner's account can post.
No stream keys or passwords are stored in this repo.

## Service times live in one place: `schedule.json`

`schedule.json` is the one schedule. The cloud worker, this status page and the church website's Watch & Connect
block all read it (the logic is in `worker/src/schedule.js`), so a holiday or special service is one edit here:

- **Skip a usual service:** add `{ "date": "YYYY-MM-DD", "key": "wed" }` to `skip`.
- **Add a one-off:** add `{ "date": "YYYY-MM-DD", "key": "fri", "start": "19:00", "end": "21:00", "label": "…", "spanish": true }`
  to `extra` (an extra with the same key as a usual service replaces it that day).
- **Change a usual time:** edit `weekly`.

Companion's triggers still have to be changed by hand to match (Companion can't read the file). The worker
checks: if Companion's Health Check doesn't arrive 5 minutes after it's due, it alerts.

From the schedule the worker works out every check (Check = start − 30, Go = start − 10, Live Check, End, KTSM off
after the 9:00, all destinations off 10 minutes after the day's last service, restart reminders, the day-before
check). `GET /schedule/today` on the worker shows what it worked out for today.

## Dashboard v3 (Dec 21, 2026)

The dashboard was redrawn around time. `index.html` now opens with a kicker, one sentence and one line under it, then
"the score": every source, destination and recording as a line over the service on one shared clock, with a line marking
now (solid = happened, pale = planned, dotted = not known because the church Mac went quiet). Between services the same
drawing shows the week. Tabs are Now, Reports and Tools; the Week tab was folded into Now. The page follows the device's
light or dark setting.

- `classic.html` is the previous dashboard, kept as a fallback: https://ilanolivares.github.io/stream/classic.html
- Worker: after each service the minute-by-minute reports behind the summary are saved as a service record
  (`log_<date>_<key>` in KV, one write per service) and served at `GET /log?date=YYYY-MM-DD&key=sun9`. During a
  service the same address returns the 5-minute viewer samples so far. Reports draws the newest saved record.
- `room.html` is the video room wall screen: one sentence, one line, three facts, sized in viewport units for a TV.
  When something is wrong the sentence is the instruction ("Press record on the HyperDeck."). It reads the same status
  topic as the dashboard and `/schedule/today`, reloads itself nightly and asks the browser to keep the screen awake.
- `year.html` draws every service in `/history` as a line, one row per week. `note.html` writes last Sunday as three
  sentences for staff (never names the speaker) with a Copy as text button; nothing is sent automatically.
- On the dashboard: tapping an amber backup mark opens its account; during a service with a problem a button copies a
  plain message for the video room; before a service a dot marks each device that has reported in; on Reports, moving
  across the drawn service rewrites the sentence for that minute.
- Worker: every phone message now carries its kind as the ntfy title (Needs you now, Heads up, Resolved, Ready, On air,
  Service info, Report); message text is unchanged. The info form took the dashboard's look; its questions, fields and
  submission are unchanged (it already reads uploaded notes and drafts the outline, title and description).
- Equipment problems are worded once, in `words.js`: what is wrong, what to do, how serious. The dashboard, its copy
  button and the video room screen all read it. `tell()` in `index.html` adds the ones only the dashboard can see
  (Restream, YouTube, restarts). Raise `words.js?v=` in both pages when changing it.
- Destinations: every 5 minutes from 10 minutes before a service, the worker notes which channels Restream has turned on
  (`dests` in `/log`, saved with the service record). Solid = Restream had it on. It doesn't prove the picture arrived.
- Tools draws the last 12 hours from the church Mac's reports. A gap means the Mac was quiet or that device wasn't answering.
- The range (Dec 21): `renderSky()` draws the last services as mountains, each summit one service's YouTube peak, newest in
  front, under a sky that follows Denver's clock. During a service the sun (moon after dark) crosses it from start to end.
- `range.js` holds the drawing. The dashboard calls `RANGE.draw`; the form, Year, Monday Note and Viewer Report call
  `RANGE.page`, which also turns their opening white, so they stay readable if it doesn't load. Raise `?v=` when it changes.
- The message: buttons on Now post to the worker's `/mark` (only while that service is on). `/log` returns `message:
  [start, end]` in minutes of the day; the timeline and Reports draw it. A Companion button can post the same thing later.
- Reports over time: `renderTrends()`. Growth is claimed only with 8 or more of the same regular service. Git tag
  `before-range` is the look before this.

## Cut points

Reports shows where the message is inside the HyperDeck's file. The dashboard's "The message is starting" and "The message just ended"
buttons give the clock times; the HyperDeck's start comes from the minute reports around it (`hdRuns` in the service record) and from the
recording's name (`HyperDeck_YYMMDDHHMM_NNNN`, kept in `rec_<date>` when the Mac Mini finishes copying it). The start is known to about a
minute, so the first time is the earliest the message can begin and the second the latest it can end. No button presses, no cut points.

## Recording copies

The dashboard knows which recording should be on the Mac Mini and when, from `mac/uploader/pulls.txt` (keep it the same as the one in
Desktop › Subsplash › `_uploader`). Under Files it says Waiting, the percent while copying, Copied, or Not copied half an hour after it was
due. The last one is also a line at the top, because the copier can't report anything when it can't reach the HyperDeck.
The worker sends one phone message at the same time (`checkPull`).

The live chat (YouTube and Facebook comments, through the worker's `/chat`) shows on the Now page during a service.

## Titles and descriptions

Tools lists the last five teachings with buttons that copy the title (`Series: Part N | Pastor Name | Abundant Church`, as the edited
YouTube videos use) and the description with the church's footer. The worker saves them from the info form 30 minutes after the day's
last live service (`/teachings`), so the speaker is never shown before or during a live service.
