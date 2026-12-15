// Shared schedule logic for Abundant Church streams. One file, three readers:
//   - the cloud worker (imported by worker/src/index.js),
//   - the status page (loaded with <script src="worker/src/schedule.js">),
//   - the church website's Watch & Connect block (loaded from GitHub Pages).
// It reads schedule.json (repo root) and works out every time from each service's start and end, following the
// runbook's master timeline. Plain ES5-style JS that sets globalThis.AbundantSchedule so it runs everywhere.
(function (root) {
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  // Used when schedule.json can't be loaded: the usual week, no one-offs.
  var FALLBACK = { weekly: [
    { key: 'sun9', day: 'Sun', start: '09:00', end: '10:25', label: 'Sunday 9:00 am', spanish: true, ktsm: true },
    { key: 'sun1045', day: 'Sun', start: '10:45', end: '12:10', label: 'Sunday 10:45 am', liveCheck: '10:40' },
    { key: 'sun1230', day: 'Sun', start: '12:30', end: '14:00', label: 'Sunday 12:30 pm', liveCheck: '12:25' },
    { key: 'wed', day: 'Wed', start: '18:30', end: '20:05', label: 'Wednesday 6:30 pm', spanish: true },
    { key: 'sat', day: 'Sat', start: '17:00', end: '18:30', label: 'Saturday 5:00 pm replay', replay: true }
  ], skip: [], extra: [] };

  function mins(hhmm) { var p = String(hhmm).split(':'); return parseInt(p[0], 10) * 60 + parseInt(p[1] || '0', 10); }
  // 9:00 / 6:30 (no am/pm), and 9:00 am / 6:30 pm
  function clock(min) { var h = Math.floor(min / 60) % 24, m = ((min % 60) + 60) % 60; return (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m; }
  function clockAP(min) { return clock(min) + (Math.floor(min / 60) % 24 >= 12 ? ' pm' : ' am'); }
  function weekday(date) { var p = date.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).getUTCDay(); }
  function addDays(date, n) { var p = date.split('-'); var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)); return d.toISOString().slice(0, 10); }

  function valid(s) { return s && Array.isArray(s.weekly) && s.weekly.length > 0; }

  // Every service on a date (YYYY-MM-DD), sorted by start. Each has: key, label, short ("Sun 9:00"), date, day,
  // start, end, liveCheck (minutes after midnight), spanish, ktsm, replay, oneOff, last (last live service that day),
  // ktsmAt (only for a KTSM service after an earlier one: the minute the worker turns KTSM on).
  function servicesOn(sched, date) {
    if (!valid(sched)) sched = FALLBACK;
    var day = weekday(date), out = [];
    var skips = (sched.skip || []).filter(function (x) { return x.date === date; });
    var extras = (sched.extra || []).filter(function (x) { return x.date === date; });
    (sched.weekly || []).forEach(function (w) {
      if (DAYS.indexOf(w.day) !== day) return;
      if (skips.some(function (x) { return !x.key || x.key === w.key; })) return;
      if (extras.some(function (x) { return x.key === w.key; })) return;
      out.push(make(w, date, day, false));
    });
    extras.forEach(function (x) { out.push(make(x, date, day, true)); });
    out.sort(function (a, b) { return a.start - b.start; });
    var lives = out.filter(function (s) { return !s.replay; });
    if (lives.length) lives[lives.length - 1].last = true;
    // KTSM on a later service (Dec 20: the 10:00, not the 8:15): the setup can't turn it on the day before, or KTSM
    // would carry the earlier service too, so the cloud worker turns it on the minute after the service before it ends.
    lives.forEach(function (s, i) { if (s.ktsm && i > 0) s.ktsmAt = lives[i - 1].end + 1; });
    return out;
  }
  function make(x, date, day, oneOff) {
    var start = mins(x.start), end = mins(x.end);
    return { key: x.key, label: x.label || (DAY_NAMES[day] + ' ' + clockAP(start)), short: DAYS[day] + ' ' + clock(start), date: date, day: day,
      start: start, end: end, liveCheck: x.liveCheck ? mins(x.liveCheck) : start, spanish: !!x.spanish, ktsm: !!x.ktsm, replay: !!x.replay,
      oneOff: oneOff, last: false, note: x.note || '' };
  }

  // The day's steps for one service: [minute, title, detail, who] in time order. who: companion | worker | restream.
  function timeline(s) {
    if (s.replay) return [
      [s.start - 10, 'Replay starts', s.note || 'Restream plays Wednesday\'s recording', 'restream'],
      [s.start, 'Service time', 'Replay is on air', 'restream'],
      [s.end, 'Replay ends', 'Turn Restream destinations off afterward', 'restream']
    ];
    var t = s.ktsmAt ? [[s.ktsmAt, 'KTSM on', 'The cloud worker turns KTSM on in Restream, after the service before ends', 'worker']] : [];
    t.push(
      [s.start - 30, 'Health check', 'Encoders connected, Restream destinations on, disk space', 'companion'],
      [s.start - 10, 'Go live', 'ATEM streams, OBS records; OBS backup streams a minute later', 'companion']
    );
    t.sort(function (a, b) { return a[0] - b[0]; });
    if (s.spanish) t.push([s.start - 8, 'Spanish go live', 'Reload the Restream pull, Spanish stream starts at ' + clock(s.start - 5), 'companion']);
    t.push([s.liveCheck, 'Live check', 'Everything streaming and recording', 'companion']);
    t.push([s.end, 'End', s.spanish ? 'Fade to still, stop everything' : 'Fade to still, stop streaming and recording', 'companion']);
    if (s.ktsm && !s.last) t.push([s.end + 5, 'KTSM off', 'The cloud worker turns KTSM off in Restream', 'worker']);
    if (s.last) {
      t.push([s.end + 5, 'Wrap-up', 'Confirm everything stopped', 'companion']);
      t.push([s.end + 10, 'Destinations off', 'The cloud worker turns all Restream destinations off', 'worker']);
    }
    return t;
  }

  // When the website shows the live player: 10 minutes before each service until 5 minutes after it ends.
  function liveWindows(sched, date) {
    return servicesOn(sched, date).map(function (s) { return [s.start - 10, s.end + 5]; });
  }

  // Restart reminder due on this date, if any: 9:00 am the same day for a service starting at noon or later,
  // 9:00 pm the day before for a morning service. Returns { min, service } or null.
  function restartReminder(sched, date) {
    var today = servicesOn(sched, date).filter(function (s) { return !s.replay; })[0];
    if (today && today.start >= 12 * 60) return { min: 9 * 60, service: today, when: 'tonight' };
    var tomorrow = servicesOn(sched, addDays(date, 1)).filter(function (s) { return !s.replay; })[0];
    if (tomorrow && tomorrow.start < 12 * 60) return { min: 21 * 60, service: tomorrow, when: 'tomorrow' };
    return null;
  }

  root.AbundantSchedule = { FALLBACK: FALLBACK, DAYS: DAYS, DAY_NAMES: DAY_NAMES, mins: mins, clock: clock, clockAP: clockAP, weekday: weekday,
    addDays: addDays, valid: valid, servicesOn: servicesOn, timeline: timeline, liveWindows: liveWindows, restartReminder: restartReminder };
})(typeof globalThis !== 'undefined' ? globalThis : this);
