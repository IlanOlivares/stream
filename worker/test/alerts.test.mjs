import fs from 'fs';
// The tests use a frozen copy of schedule.json (Dec 2026, with the Holidazzle Friday and Dec 5 replay entries), so cleaning
// past entries out of the live file never breaks them.
const sched = JSON.parse(fs.readFileSync(new URL('./schedule.fixture.json', import.meta.url), 'utf8'));
const MOD = await import('./.build/index.mjs'); const W = MOD.default;
function kv() { const m = new Map(); return { m, get: async k => m.has(k) ? m.get(k) : null, put: async (k, v) => { m.set(k, v); }, delete: async k => { m.delete(k); } }; }
let sent, world;
const T = s => Date.parse(s);
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  const res = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  if (url.includes('github.io') && url.includes('schedule.json')) return res(sched);
  if (url.includes('pulls.txt')) return world.pulls === undefined ? res('', 500) : res(world.pulls);
  if (url.includes('prep.json')) return res({ services: [] });
  if (url.startsWith('https://ntfy.sh/')) {
    if (opts.method === 'POST') { sent.push(String(opts.body)); return res('{}'); }
    const topic = url.split('/')[3];
    if (world.ntfyFail && world.ntfyFail(topic)) throw new Error('ntfy hang');
    const list = (world.topics[topic.startsWith('abundant-status') ? 'status' : topic.startsWith('abundant-log') ? 'log' : 'alerts'] || []);
    const l = typeof list === 'function' ? list() : list;
    return res(l.map(m => JSON.stringify({ event: 'message', id: 'x' + m.time, time: m.time, message: m.message, tags: m.tags || [] })).join('\n'));
  }
  if (opts.method === 'POST' && /\/v2\/user\/events\/[^/]+\/destinations$/.test(url)) { if (world.addFail) return res({ error: 'nope' }, 403); const ev = (world.upcoming || []).find(e => url.includes('/' + e.id + '/')); if (!ev) return res({}, 404);
    const cid = JSON.parse(opts.body).channelId; world.posts = (world.posts || 0) + 1; ev.destinations = (ev.destinations || []).concat([{ id: 'd' + cid, channelId: cid }]); return res({ id: 'd' + cid }, 201); }
  if (opts.method === 'DELETE' && url.includes('/destinations/')) { const id = url.split('/').pop(); (world.upcoming || []).forEach(e => { e.destinations = (e.destinations || []).filter(d => d.id !== id); }); return new Response(null, { status: 204 }); }
  if (url.includes('api.restream.io/v2/user/events/upcoming')) { if (world.rsFail) return res({}, 500); return res(world.upcoming || []); }
  if (url.includes('api.restream.io/v2/user/events/in-progress')) { if (world.rsFail) return res({}, 500); return res(world.inprog || []); }
  if (url.includes('api.restream.io/v2/user/channel/all')) return res(world.channels || []);
  if (url.includes('api.restream.io/v2/platform/all')) return res([{ id: 5, name: 'Youtube' }, { id: 37, name: 'Facebook' }, { id: 1, name: 'Custom RTMP' }]);
  return res({}, 404);
};
async function run(env, iso) {
  const ps = []; await W.scheduled({ scheduledTime: T(iso) }, env, { waitUntil: p => ps.push(p) }); await Promise.all(ps);
}
const RD = Date.now;
function at(iso) { Date.now = () => T(iso); }
function mkEnv() { MOD.__test.resetDone(); const STATE = kv(); STATE.m.set('restream_tokens', JSON.stringify({ access: 'a', refresh: 'r', expires: 4102444800 })); return { STATE, RESTREAM_CLIENT_ID: 'x', RESTREAM_CLIENT_SECRET: 'y' }; }
const st = (iso, up) => ({ time: T(iso) / 1000, message: JSON.stringify({ live: '0', t: String(T(iso) / 1000), comp_up: String(up), atem_stream: false, obs_stream: 'Off-Air' }) });
const fresh = up => () => [{ time: Math.floor(Date.now() / 1000) - 240, message: JSON.stringify({ live: '0', t: String(Math.floor(Date.now() / 1000) - 240), comp_up: String(up), atem_stream: false, obs_stream: 'Off-Air' }) }];
let fails = 0; const ok = (name, cond, extra) => { if (!cond) fails++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  → ' + JSON.stringify(extra))); };

// 1. Restart reminder survives a failed read at 9:00 (Fri Dec 4, evening service), sent once.
{ const env = mkEnv(); sent = []; let n = 0;
  world = { topics: { status: fresh(172000), alerts: [] }, ntfyFail: t => t.startsWith('abundant-status') && world.fail };
  world.fail = true; at('2026-12-04T09:00:10-07:00'); await run(env, '2026-12-04T09:00:00-07:00');
  ok('restart: nothing sent while the read fails', sent.filter(m => m.startsWith('🔄')).length === 0, sent);
  world.fail = false; for (const m of ['09:01', '09:02', '09:03', '09:20']) { at(`2026-12-04T${m}:10-07:00`); await run(env, `2026-12-04T${m}:00-07:00`); }
  ok('restart: sent exactly once after the retry', sent.filter(m => m.startsWith('🔄')).length === 1, sent); }
// 1b. Restarted recently → no reminder.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] } };
  for (const m of ['09:00', '09:01', '09:30']) { at(`2026-12-04T${m}:10-07:00`); await run(env, `2026-12-04T${m}:00-07:00`); }
  ok('restart: silent when the Mac restarted within 24 h', sent.length === 0, sent); }
// 2. Health check arrived on the log topic → silent; missing → one alert.
{ const env = mkEnv(); sent = [];
  world = { topics: { status: fresh(3000), alerts: [], log: [{ time: T('2026-12-04T18:30:05-07:00') / 1000, message: '✅ Fri 7:00 ready: ATEM, OBS, Spanish OBS connected' }] }, channels: [] };
  for (const m of ['18:35', '18:36', '18:37', '18:38']) { at(`2026-12-04T${m}:10-07:00`); await run(env, `2026-12-04T${m}:00-07:00`); }
  ok('health: silent when Companion reported', !sent.some(m => m.includes("didn't send its Health Check")), sent);
  const env2 = mkEnv(); sent = []; world.topics.log = []; world.ntfyFail = t => t.startsWith('abundant-log') && world.fail; world.fail = true;
  at('2026-12-04T18:35:10-07:00'); await run(env2, '2026-12-04T18:35:00-07:00');
  ok('health: no false alarm when the log topic can\'t be read', !sent.some(m => m.includes("didn't send its Health Check")), sent);
  world.fail = false; for (const m of ['18:36', '18:37', '18:38']) { at(`2026-12-04T${m}:10-07:00`); await run(env2, `2026-12-04T${m}:00-07:00`); }
  ok('health: one alert when it really is missing', sent.filter(m => m.includes("didn't send its Health Check")).length === 1, sent); }
// 3. Heartbeat: one empty read doesn't raise "Mac is silent".
{ const env = mkEnv(); sent = []; let reads = 0;
  world = { topics: { status: () => (++reads === 1 ? [] : [st('2026-12-03T10:01:00-07:00', 3000)]), alerts: [] } };
  at('2026-12-03T10:05:10-07:00'); await run(env, '2026-12-03T10:05:00-07:00');
  ok('heartbeat: no false "silent" from one empty read', !sent.some(m => m.includes('silent')), sent);
  sent = []; world = { topics: { status: [], alerts: [] } }; at('2026-12-03T10:10:10-07:00'); await run(env, '2026-12-03T10:10:00-07:00');
  ok('heartbeat: real silence still alerts', sent.filter(m => m.includes('Church Mac is silent')).length === 1, sent); }
// 4. Replay.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, upcoming: [] };
  world.rsFail = true; at('2026-12-05T10:00:10-07:00'); await run(env, '2026-12-05T10:00:00-07:00');
  ok('replay: no alert while Restream can\'t be read', sent.length === 0, sent);
  world.rsFail = false; for (const m of ['10:01', '10:02', '10:30', '11:00']) { at(`2026-12-05T${m}:10-07:00`); await run(env, `2026-12-05T${m}:00-07:00`); }
  ok('replay: one ⚠️ at 10:00 when missing', sent.filter(m => m.includes("isn't scheduled in Restream yet")).length === 1 && sent.length === 1, sent);
  sent = []; world.upcoming = [{ id: 'e', scheduledFor: T('2026-12-05T16:50:00-07:00') / 1000, destinations: [] }];
  for (const m of ['11:30', '12:00', '14:00', '14:01']) { at(`2026-12-05T${m}:10-07:00`); await run(env, `2026-12-05T${m}:00-07:00`); }
  ok('replay: one ✅ once scheduled, no 2:00 warning', sent.length === 1 && sent[0].startsWith('✅') && sent[0].includes('4:50'), sent);
  const env2 = mkEnv(); sent = []; world.upcoming = [{ id: 'e', scheduledFor: T('2026-12-05T17:30:00-07:00') / 1000 }];
  at('2026-12-05T10:00:10-07:00'); await run(env2, '2026-12-05T10:00:00-07:00');
  ok('replay: wrong start time is flagged', sent.length === 1 && sent[0].includes('5:30'), sent);
  const env3 = mkEnv(); sent = []; world.upcoming = [{ id: 'e', scheduledFor: T('2026-12-05T16:50:00-07:00') / 1000 }]; 
  for (const m of ['22:30', '23:00']) { at(`2026-12-04T${m}:10-07:00`); await run(env3, `2026-12-04T${m}:00-07:00`); }
  ok('replay: ✅ the night before, once', sent.filter(m => m.includes('replay')).length === 1 && sent.some(m => m.includes('tomorrow')), sent);
  // Destinations on the scheduled replay itself.
  const rc = [{ id: 1, displayName: 'Abundant Church', streamingPlatformId: 5 }, { id: 2, displayName: 'Abundant Church', streamingPlatformId: 37 }, { id: 3, displayName: 'Subsplash Live', streamingPlatformId: 1 }];
  const rev = ids => [{ id: 'e', scheduledFor: T('2026-12-05T16:50:00-07:00') / 1000, destinations: ids.map(i => ({ id: 'd' + i, channelId: i })) }];
  const env4 = mkEnv(); sent = []; world.channels = rc; world.upcoming = rev([1, 3]);
  for (const m of ['09:30', '10:00', '10:01', '10:30']) { at(`2026-12-05T${m}:10-07:00`); await run(env4, `2026-12-05T${m}:00-07:00`); }
  ok('replay: one ⚠️ when Facebook is not selected, no ✅', sent.length === 1 && sent[0].startsWith('⚠️') && sent[0].includes('Facebook is turned off') && sent[0].includes('Turn it on'), sent);
  sent = []; world.upcoming = rev([1, 2, 3]);
  for (const m of ['11:00', '14:00']) { at(`2026-12-05T${m}:10-07:00`); await run(env4, `2026-12-05T${m}:00-07:00`); }
  ok('replay: ✅ names the destinations once all three are selected', sent.length === 1 && sent[0].startsWith('✅') && sent[0].includes('YouTube, Facebook and Subsplash'), sent);
  const env5 = mkEnv(); sent = []; world.channels = []; world.upcoming = rev([1]);
  for (const m of ['10:00', '10:30']) { at(`2026-12-05T${m}:10-07:00`); await run(env5, `2026-12-05T${m}:00-07:00`); }
  ok('replay: unreadable channel list is never reported as off', sent.length === 1 && sent[0].startsWith('✅') && !sent[0].includes('going to'), sent); }
// 5. A quiet weekday minute sends nothing; Friday 8 pm sends no replay nag.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, upcoming: [] };
  for (const m of ['15:00', '15:05', '15:07']) { at(`2026-12-03T${m}:10-07:00`); await run(env, `2026-12-03T${m}:00-07:00`); }
  ok('quiet minute: nothing sent', sent.length === 0, sent); }
// 6. Destinations: pre-check 30 min before Holidazzle (Fri 6:30 pm).
{ const chans = on => [{ id: 1, displayName: 'Abundant Church', streamingPlatformId: 5 }, { id: 2, displayName: 'Abundant Church', streamingPlatformId: 37 }, { id: 3, displayName: 'Subsplash Live', streamingPlatformId: 1 }, { id: 4, displayName: 'KTSM', streamingPlatformId: 1 }];
  const ev = ids => [{ id: 'rtmp', title: 't', destinations: ids.map(i => ({ id: 'd' + i, channelId: i })) }];
  const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [], log: [{ time: T('2026-12-04T18:30:05-07:00') / 1000, message: '✅ Fri 7:00 ready' }] }, channels: chans(), upcoming: ev([1, 2, 3]) };
  world.rsFail = true; at('2026-12-04T18:30:10-07:00'); await run(env, '2026-12-04T18:30:00-07:00');
  ok('destinations: no false "is off" while Restream can\'t be read', sent.length === 0, sent);
  world.rsFail = false; for (const m of ['18:31', '18:32', '18:33']) { at(`2026-12-04T${m}:10-07:00`); await run(env, `2026-12-04T${m}:00-07:00`); }
  ok('destinations: silent when all three are on', sent.length === 0, sent);
  const env2 = mkEnv(); sent = []; world.upcoming = ev([1, 3]);
  for (const m of ['18:30', '18:31', '18:32', '18:33', '18:34']) { at(`2026-12-04T${m}:10-07:00`); await run(env2, `2026-12-04T${m}:00-07:00`); }
  ok('destinations: one ⏰ when Facebook is off', sent.length === 1 && sent[0].includes('Facebook is off'), sent); }
// 7. Setup re-check: Sunday's first service is before 12:30, so the re-check is at 7:00 am, never at noon after services.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, upcoming: [] };
  env.STATE.m.set('setup_2026-12-06', JSON.stringify({ ok: false, items: [] }));
  for (const m of ['12:00', '12:01', '12:20']) { at(`2026-12-06T${m}:10-07:00`); await run(env, `2026-12-06T${m}:00-07:00`); }
  ok('setup: no noon re-check on Sunday', !sent.some(m => /setup|good to go/.test(m)), sent);
  sent = []; at('2026-12-06T07:00:10-07:00'); await run(env, '2026-12-06T07:00:00-07:00');
  ok('setup: Sunday re-check runs at 7:00 am', sent.filter(m => /setup isn't finished|good to go/.test(m)).length === 1, sent);
  const env2 = mkEnv(); sent = []; env2.STATE.m.set('setup_2026-12-06', JSON.stringify({ ok: true, items: [] }));
  at('2026-12-06T07:00:10-07:00'); await run(env2, '2026-12-06T07:00:00-07:00');
  ok('setup: no re-check once a check passed', !sent.some(m => /setup|good to go/.test(m)), sent); }
// 8. Day-before check at 8:30 pm, not 8:00 pm; its warning names the 7:00 am re-check for a Sunday.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, upcoming: [] };
  for (const m of ['20:00', '20:10', '20:29']) { at(`2026-12-05T${m}:10-07:00`); await run(env, `2026-12-05T${m}:00-07:00`); }
  ok('setup: nothing at 8:00 pm', !sent.some(m => /setup/.test(m)), sent);
  for (const m of ['20:30', '20:31']) { at(`2026-12-05T${m}:10-07:00`); await run(env, `2026-12-05T${m}:00-07:00`); }
  ok('setup: one day-before check at 8:30 pm', sent.filter(m => /setup isn't finished/.test(m)).length === 1 && sent.some(m => m.includes('7:00 am tomorrow')), sent); }
// 9. Extended Sunday: one "is over" when the stream stops, not two.
{ const chans = [{ id: 1, displayName: 'Abundant Church', streamingPlatformId: 5 }, { id: 2, displayName: 'Abundant Church', streamingPlatformId: 37 }, { id: 3, displayName: 'Subsplash Live', streamingPlatformId: 1 }, { id: 4, displayName: 'KTSM', streamingPlatformId: 1 }];
  const env = mkEnv(); sent = []; let live = '1';
  world = { topics: { status: () => [{ time: Math.floor(Date.now() / 1000) - 20, message: JSON.stringify({ live, t: String(Math.floor(Date.now() / 1000) - 20), comp_up: '3000', extend_min: '10' }) }], alerts: [] }, channels: chans, upcoming: [{ id: 'rtmp', title: 't', destinations: [1, 2, 3].map(i => ({ id: 'd' + i, channelId: i })) }] };
  at('2026-12-06T14:10:10-07:00'); await run(env, '2026-12-06T14:10:00-07:00');
  live = '0'; for (const m of ['14:11', '14:12', '14:13']) { at(`2026-12-06T${m}:10-07:00`); await run(env, `2026-12-06T${m}:00-07:00`); }
  ok('extended: a single "is over"', sent.filter(m => m.includes('is over')).length === 1, sent); }
// 9b. Extend (Dec 31, 2026): "received" at the press, "holding" only once Companion is past the normal end, the next
// service announced after a long one, and an urgent alert when the stream stops early or the press came too late.
{ const mk = () => { const env = mkEnv(); sent = []; const v = { live: '1', extend_min: '0', end_until: '0' };
    world = { topics: { status: () => [{ time: Math.floor(Date.now() / 1000) - 15, message: JSON.stringify({ ...v, t: String(Math.floor(Date.now() / 1000) - 15), comp_up: '3000' }) }], alerts: [] }, upcoming: [] };
    const go = async m => { at(`2026-12-06T${m}:40-07:00`); await run(env, `2026-12-06T${m}:00-07:00`); }; return { v, go }; };
  const X = () => sent.filter(m => /xtend|ran long/.test(m) && !/is over/.test(m)), u = s => String(T(s) / 1000);
  let { v, go } = mk();
  v.extend_min = '10'; await go('10:20'); await go('10:21');
  ok('extend: 9:00 press is only "received"', X().length === 1 && /Extend received: .*10:35 AM instead of 10:25 AM/.test(X()[0]), X());
  v.extend_min = '0'; v.end_until = u('2026-12-06T10:35:00-07:00'); await go('10:26'); await go('10:27');
  ok('extend: "holding" once past the end, naming the next service', X().length === 2 && /holding: .*10:35 AM \(\+10 min\).*goes live by itself/.test(X()[1]), X());
  await go('10:35'); ok('extend: still the 9:00 after the next Go Live time', X().length === 2, X());
  v.end_until = '-1'; await go('10:36'); v.live = '0'; v.end_until = '0'; await go('10:37');
  ok('extend: nothing said while it winds down', X().length === 2, X());
  v.live = '1'; await go('10:39'); await go('10:40');
  ok('extend: next service announced once', X().length === 3 && /^🟢 .*is live, after .* ran long/.test(X()[2]), X());
  ({ v, go } = mk()); v.extend_min = '10'; await go('10:20'); v.live = '0'; v.extend_min = '0'; await go('10:26');
  ok('extend: urgent when the stream stops early (New Year\'s Eve)', X().length === 2 && /stopped streaming early/.test(X()[1]), X());
  ({ v, go } = mk()); v.extend_min = '10'; await go('10:25'); await go('10:26');
  ok('extend: a press during the wind-down says too late, once', X().length === 1 && /too late/.test(X()[0]), X());
  ({ v, go } = mk()); v.extend_min = '10'; await go('13:50'); v.extend_min = '20'; await go('13:55'); v.extend_min = '0'; v.end_until = u('2026-12-06T14:20:00-07:00'); await go('14:01'); v.live = '0'; await go('14:22');
  ok('extend: last service, two presses, then quiet', X().length === 3 && /2:20 PM/.test(X()[2]) && !/goes live by itself/.test(X()[2]), X()); }
// 10. A replay that has started is in progress, not upcoming: the check says it's playing, not missing.
{ const env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, upcoming: [],
    inprog: [{ id: 'rp', isInstant: false, scheduledFor: T('2026-12-12T16:50:00-07:00') / 1000, destinations: [] }, { id: 'rtmp', isInstant: true, destinations: [] }] };
  at('2026-12-12T17:05:10-07:00');
  const st = await MOD.__test.replayState(env, '2026-12-12', { day: 6, start: 17 * 60 });
  ok('replay: playing counts as found', st.ok === true && st.playing === true && /playing/.test(st.text), st);
  world.inprog = [{ id: 'rtmp', isInstant: true, destinations: [] }];
  const st2 = await MOD.__test.replayState(env, '2026-12-12', { day: 6, start: 17 * 60 });
  ok('replay: the live RTMP stream is not mistaken for the replay', st2.ok === false, st2); }
// 11. Holiday weeks: a Thursday service (Christmas Eve) feeds Saturday's replay like a Wednesday one; a normal Thursday doesn't.
{ const hs = JSON.parse(JSON.stringify(sched)); hs.skip = [{ date: '2026-12-23', key: 'wed' }];
  hs.extra = [{ date: '2026-12-24', key: 'thu4', start: '16:00', end: '17:30', label: 'Christmas Eve 4:00 pm', spanish: true },
    { date: '2026-12-24', key: 'thu6', start: '18:00', end: '19:30', label: 'Christmas Eve 6:00 pm' }];
  MOD.__test.plan(T('2026-12-22T12:00:00-07:00'), hs);
  const r = MOD.__test.replayFor('2026-12-24');
  ok('holiday: Thursday feeds Saturday Dec 26 replay', r.length === 1 && r[0].date === '2026-12-26', r);
  ok('holiday: a normal Thursday feeds no replay', MOD.__test.replayFor('2027-01-07').length === 0);
  ok('holiday: Wednesday still feeds its replay', MOD.__test.replayFor('2026-12-16').length === 1);
  MOD.__test.plan(T('2026-12-22T12:00:00-07:00'), sched); }
// KTSM on a later service (Dec 20: the 10:00 after the 8:15): the worker adds KTSM at 9:46, once, with one ✅;
// no T-30 reminder about KTSM; it waits while the 8:15 is still streaming; one ⚠️ at 9:49 if it can't.
{ const ks = JSON.parse(JSON.stringify(sched)); ks.extra = (ks.extra || []).concat([
    { date: '2026-12-20', key: 'sun9', start: '08:15', end: '09:45', label: 'Sunday 8:15 am', spanish: true },
    { date: '2026-12-20', key: 'sun1045', start: '10:00', end: '11:30', label: 'Sunday 10:00 am', ktsm: true },
    { date: '2026-12-20', key: 'sun1230', start: '11:45', end: '13:15', label: 'Sunday 11:45 am' }]);
  const p = MOD.__test.plan(T('2026-12-20T09:00:00-07:00'), ks);
  const add = p.DEST_CHECKS.filter(c => c.add);
  ok('ktsm: one turn-on step, 9:46 to 9:49', add.length === 1 && add[0].min === 586 && add[0].until === 589, add);
  ok('ktsm: the 9:30 reminder leaves KTSM out', p.DEST_CHECKS.some(c => c.min === 570 && c.pre && !c.on.KTSM), p.DEST_CHECKS.filter(c => c.min === 570));
  ok('ktsm: the 10:00 live check still expects KTSM', p.DEST_CHECKS.some(c => c.min === 600 && c.on && c.on.KTSM));
  const chans = [{ id: 1, displayName: 'Abundant Church', streamingPlatformId: 5 }, { id: 2, displayName: 'Abundant Church', streamingPlatformId: 37 }, { id: 3, displayName: 'Subsplash Live', streamingPlatformId: 1 }, { id: 4, displayName: 'KTSM', streamingPlatformId: 1 }];
  const now = min => ({ day: 0, min });
  // Normal: added at 9:46, ✅ once, quiet after.
  let env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, channels: chans, upcoming: [{ id: 'rtmp', title: 't', destinations: [1, 2, 3].map(i => ({ id: 'd' + i, channelId: i })) }] };
  for (const m of [586, 587, 588]) await MOD.__test.destAddRun(env, now(m), add[0]);
  ok('ktsm: added once with one ✅', world.posts === 1 && sent.length === 1 && sent[0].startsWith('✅ Turned KTSM on'), { posts: world.posts, sent });
  // The 8:15 still streaming (extended): waits quietly, then one ⚠️ at 9:49.
  env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, channels: chans, upcoming: [], inprog: [{ id: 'rtmp', title: 't', destinations: [1, 2, 3].map(i => ({ id: 'd' + i, channelId: i })) }] };
  for (const m of [586, 587, 588, 589]) await MOD.__test.destAddRun(env, now(m), add[0]);
  ok('ktsm: never added during the 8:15 stream; one ⚠️ at 9:49', !world.posts && sent.length === 1 && sent[0].includes('still streaming'), { posts: world.posts, sent });
  // Restream refuses: one ⚠️ at 9:49 with the reason.
  env = mkEnv(); sent = []; world = { topics: { status: fresh(3000), alerts: [] }, channels: chans, addFail: true, upcoming: [{ id: 'rtmp', title: 't', destinations: [1, 2, 3].map(i => ({ id: 'd' + i, channelId: i })) }] };
  for (const m of [586, 587, 588, 589]) await MOD.__test.destAddRun(env, now(m), add[0]);
  ok('ktsm: refused → one ⚠️ with the reason', sent.length === 1 && sent[0].includes('403'), sent);
  // A normal Sunday: no turn-on step (the setup turns KTSM on for the 9:00).
  const p2 = MOD.__test.plan(T('2026-12-27T09:00:00-07:00'), ks);
  ok('ktsm: none on a normal Sunday', !p2.DEST_CHECKS.some(c => c.add));
  MOD.__test.plan(T('2026-12-22T12:00:00-07:00'), sched); }
// File transfers: route auth, one message per finished transfer, stall warning once, reporting again.
{ const env = mkEnv(); env.FILES_TOKEN = 'tok'; sent = []; world = { topics: { status: fresh(3000), alerts: [] } };
  const post = (b, auth = 'Bearer tok') => W.fetch(new Request('https://w.example/files', { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(b) }), env, { waitUntil() {} });
  at('2026-12-16T22:00:30-07:00');
  ok('files: wrong token refused', (await post({ job: 'pull', state: 'running', name: 'a.mp4' }, 'Bearer nope')).status === 401);
  const base = { job: 'pull', name: 'HyperDeck_2612161825_0215.mp4', size: 19457034370, folder: 'CHRISTMAS AT ABUNDANT' };
  ok('files: running accepted', (await post({ ...base, state: 'running', done: 1e9 })).status === 200);
  ok('files: running sends nothing', sent.length === 0, sent);
  let g = await (await W.fetch(new Request('https://w.example/files'), env, { waitUntil() {} })).json();
  ok('files: GET shows the running pull', g.pull && g.pull.state === 'running' && g.pull.done === 1e9 && g.pull.started === T('2026-12-16T22:00:30-07:00') / 1000, g);
  // No report for 16 min → one warning, not repeated.
  for (const m of ['22:07', '22:12', '22:17', '22:22']) { at(`2026-12-16T${m}:10-07:00`); await run(env, `2026-12-16T${m}:00-07:00`); }
  ok('files: one stall warning', sent.filter(m => m.includes('stopped reporting')).length === 1, sent);
  at('2026-12-16T22:23:00-07:00'); await post({ ...base, state: 'running', done: 9e9 });
  ok('files: "reporting again" once it resumes', sent.filter(m => m.includes('reporting again')).length === 1, sent);
  g = await (await W.fetch(new Request('https://w.example/files'), env, { waitUntil() {} })).json();
  ok('files: start time kept while running', g.pull.started === T('2026-12-16T22:00:30-07:00') / 1000, g.pull);
  at('2026-12-16T23:00:00-07:00'); await post({ ...base, state: 'done' }); await post({ ...base, state: 'done' });
  ok('files: finished → one 📥 message', sent.filter(m => m.startsWith('📥')).length === 1 && sent.some(m => m.includes('19.5 GB')), sent);
  await post({ job: 'upload', state: 'failed', name: 'I WILL RESTORE - PART 7.mov', size: 9e9, note: 'Transmit not running' });
  ok('files: failure → ⚠️', sent.some(m => m.startsWith('⚠️ Subsplash upload failed') && m.includes('Transmit not running')), sent);
  ok('files: bad body refused', (await post({ job: 'x', state: 'done' })).status === 400);
  const env2 = mkEnv(); ok('files: no token set → 503', (await W.fetch(new Request('https://w.example/files', { method: 'POST', body: '{}' }), env2, { waitUntil() {} })).status === 503); }
// Speaker from the info form: private until the day's services are over.
{ const env = mkEnv(); await env.STATE.put('prep_sub', JSON.stringify({ '2026-12-16': { title: "A Pastor's Gift: Part 3", speaker: 'Pastor Jared Nieman', sid: 'x', setup: {} } }));
  const get = async () => (await W.fetch(new Request('https://w.example/prep/speaker?date=2026-12-16'), env, { waitUntil() {} })).json();
  at('2026-12-16T19:30:00-07:00'); let r = await get();
  ok('speaker: hidden during the service', r.ok && r.ended === false && !('speaker' in r), r);
  at('2026-12-16T20:20:00-07:00'); r = await get();
  ok('speaker: hidden until 30 min after the end', r.ended === false, r);
  at('2026-12-16T20:40:00-07:00'); r = await get();
  ok('speaker: given after the service', r.ended === true && r.speaker === 'Pastor Jared Nieman', r);
  const pend = await (await W.fetch(new Request('https://w.example/prep/pending'), env, { waitUntil() {} })).text();
  ok('speaker: never in /prep/pending', !pend.includes('Nieman'), pend.slice(0, 200)); }
// The service record: /log answers with the saved record, or with the viewer samples so far while a service is on.
{ const env = mkEnv(); const get = async q => (await W.fetch(new Request('https://w.example/log' + q), env, { waitUntil() {} })).json();
  ok('log: needs a date and key', (await get('?date=x')).ok === false);
  await env.STATE.put('svc_2026-12-20_sun9', JSON.stringify({ yt: true, peak: 212, v: [[545, 180], [550, 212]] }));
  let g = await get('?date=2026-12-20&key=sun9'); ok('log: during a service, the samples so far', g.ok && g.pending && g.viewers.length === 2);
  await env.STATE.put('log_2026-12-20_sun9', JSON.stringify({ date: '2026-12-20', key: 'sun9', rows: [[0, 1, 1, 1, 1, 1, 5.8]], feed: [], viewers: [[545, 180]] }));
  g = await get('?date=2026-12-20&key=sun9'); ok('log: after the service, the saved record', g.ok && !g.pending && g.rows.length === 1); }
// History: back-to-back services. The 9:00 is written although the 10:45 is already live; a lone service running long still waits.
{ const env = mkEnv(); sent = []; const rows = []; for (let t = T('2026-12-13T08:50:00-07:00') / 1000; t <= T('2026-12-13T10:36:00-07:00') / 1000; t += 60) rows.push({ time: t, message: JSON.stringify({ live: '1', t: String(t), comp_up: '3000', atem_stream: true, obs_stream: 'Streaming', obs_rec: 'Recording', hd_status: 'Record' }) });
  world = { topics: { status: rows, alerts: [] } }; at('2026-12-13T10:36:10-07:00'); await run(env, '2026-12-13T10:36:00-07:00');
  const h = JSON.parse(await env.STATE.get('history') || '[]'); ok('history: back-to-back service is written', h.some(x => x.date === '2026-12-13' && x.key === 'sun9' && x.onTime && x.reports >= 93 && x.reports <= 97), h);
  const env2 = mkEnv(), late = []; for (let t = T('2026-12-16T18:20:00-07:00') / 1000; t <= T('2026-12-16T20:20:00-07:00') / 1000; t += 60) late.push({ time: t, message: JSON.stringify({ live: '1', t: String(t), comp_up: '3000', atem_stream: true, obs_stream: 'Streaming' }) });
  world = { topics: { status: late, alerts: [] } }; at('2026-12-16T20:20:10-07:00'); await run(env2, '2026-12-16T20:20:00-07:00');
  ok('history: a service running long still waits', !(await env2.STATE.get('history')), await env2.STATE.get('history')); }
// Destinations: noted when they change, from 10 minutes before the start, and carried into the service record.
{ const env = mkEnv(); env.YOUTUBE_API_KEY = 'k'; sent = []; const ch = on => [{ id: 1, displayName: 'Abundant Church', streamingPlatformId: 5, enabled: true }, { id: 2, displayName: 'KTSM', streamingPlatformId: 1, enabled: on }];
  world = { topics: { status: [], alerts: [] }, channels: ch(false), upcoming: [] };
  for (const [m, on] of [['08:50', false], ['08:55', false], ['09:00', true], ['09:05', true]]) { world.channels = ch(on); at(`2026-12-13T${m}:10-07:00`); await run(env, `2026-12-13T${m}:00-07:00`); }
  const g = await (await W.fetch(new Request('https://w.example/log?date=2026-12-13&key=sun9'), env, { waitUntil() {} })).json();
  ok('destinations: noted only when they change', JSON.stringify(g.dests) === JSON.stringify([[530, ['YouTube']], [540, ['KTSM', 'YouTube']]]) && g.destsTo === 545, g); }
// The feed keeps the minute viewers moved to the backup, even after the ATEM is streaming again (it still needs Return to ATEM).
{ const env = mkEnv(); sent = []; const mk = (iso, a) => ({ time: T(iso) / 1000, message: JSON.stringify({ live: '1', t: String(T(iso) / 1000), comp_up: '3000', atem_stream: a, obs_stream: 'Live' }) }), rows = [];
  world = { topics: { status: () => rows, alerts: [] }, channels: [], upcoming: [] };
  for (const [m, a] of [['09:20', true], ['09:21', false], ['09:22', false], ['09:23', true], ['09:24', true]]) { rows.push(mk(`2026-12-13T${m}:04-07:00`, a)); at(`2026-12-13T${m}:10-07:00`); await run(env, `2026-12-13T${m}:00-07:00`); }
  const f = await (await W.fetch(new Request('https://w.example/feed'), env, { waitUntil() {} })).json();
  ok('feed: still on the backup since the first drop', f.state === 'backup' && f.since === T('2026-12-13T09:21:04-07:00') / 1000, f); }
// The message marks: only for the service that is on, start then end, undo, and shown by /log.
{ const env = mkEnv(), post = async b => (await W.fetch(new Request('https://w.example/mark', { method: 'POST', body: JSON.stringify(b) }), env, { waitUntil() {} })).json(), D = '2026-12-13';
  world = { topics: { status: [], alerts: [] }, channels: [], upcoming: [] }; at(D + 'T09:22:00-07:00'); await run(env, D + 'T09:22:00-07:00');
  ok('mark: not for a service that is not on', !(await post({ date: D, key: 'sun1230', kind: 'start' })).ok && !(await post({ date: '2026-12-06', key: 'sun9', kind: 'start' })).ok);
  ok('mark: no end before a start', !(await post({ date: D, key: 'sun9', kind: 'end' })).ok);
  await post({ date: D, key: 'sun9', kind: 'start' }); at(D + 'T10:01:00-07:00'); const e = await post({ date: D, key: 'sun9', kind: 'end' });
  ok('mark: start and end', JSON.stringify(e.message) === '[562,601]', e);
  const g = await (await W.fetch(new Request('https://w.example/log?date=' + D + '&key=sun9'), env, { waitUntil() {} })).json(); ok('mark: in the service record', JSON.stringify(g.message) === '[562,601]', g);
  ok('mark: undo', JSON.stringify((await post({ date: D, key: 'sun9', kind: 'undo' })).message) === '[562]'); }
// Cut points: when the HyperDeck started, from the reports, and which files are on the Mac Mini.
{ const env = mkEnv(); env.FILES_TOKEN = 'tok'; sent = []; const D = '2026-12-13', rows = [];
  for (let m = 525; m <= 625; m++) rows.push({ time: T(D + 'T00:00:04-07:00') / 1000 + m * 60, message: JSON.stringify({ live: m >= 530 && m < 620 ? '1' : '0', t: String(T(D + 'T00:00:04-07:00') / 1000 + m * 60), atem_stream: true, obs_stream: 'Live', obs_rec: 'Recording', hd_status: m >= 536 && m < 622 ? 'record' : 'stopped', comp_up: '9000' }) });
  world = { topics: { status: () => rows, alerts: [] }, channels: [], upcoming: [] };
  const post = n => W.fetch(new Request('https://w.example/files', { method: 'POST', headers: { authorization: 'Bearer tok' }, body: JSON.stringify({ job: 'pull', state: 'done', name: n, size: 5e9, done: 5e9, folder: 'X' }) }), env, { waitUntil() {} });
  at(D + 'T10:36:00-07:00'); await run(env, D + 'T10:36:00-07:00'); await post('HyperDeck_2612130855_0212.mp4');
  const g = await (await W.fetch(new Request('https://w.example/log?date=' + D + '&key=sun9'), env, { waitUntil() {} })).json(), z = T(D + 'T00:00:04-07:00') / 1000;
  ok('cut points: the HyperDeck started between two reports', g.hdRuns && g.hdRuns.length === 1 && g.hdRuns[0][0] === z + 535 * 60 && g.hdRuns[0][1] === z + 536 * 60, g.hdRuns);
  ok('cut points: the file on the Mac Mini', g.recs && g.recs[0].name === 'HyperDeck_2612130855_0212.mp4', g.recs); }
// A HyperDeck copy that never starts.
{ const go = async (d, times, pulls, pull) => { const env = mkEnv(); sent = []; if (pull) env.STATE.m.set('files', JSON.stringify({ pull })); world = { topics: { status: fresh(3000), alerts: [] }, channels: [], upcoming: [], pulls };
    for (const m of times) { at(`${d}T${m}:10-07:00`); await run(env, `${d}T${m}:00-07:00`); } return sent.filter(m => /hasn't been copied/.test(m)); };
  const old = { state: 'done', name: 'HyperDeck_2612061040_0208.mp4' }, sun = ['15:02', '15:27', '15:32', '15:37', '15:52', '16:02'], wed = ['22:02', '22:32', '22:37', '22:52'];
  let r = await go('2026-12-13', sun, '# x\n', old);
  ok('missed copy: one alert on Sunday, for the 10:45', r.length === 1 && r[0].startsWith("⚠️ Sunday's 10:45 am recording hasn't been copied") && r[0].includes('due at 3:00 pm'), r);
  r = await go('2026-12-13', sun, '2026-12-13  9:00\n', old); ok('missed copy: follows pulls.txt', r.length === 1 && r[0].includes('9:00 am'), r);
  r = await go('2026-12-09', wed, '', old); ok('missed copy: one alert on Wednesday', r.length === 1 && r[0].includes("Wednesday's 6:30 pm") && r[0].includes('6:00 am'), r);
  r = await go('2026-12-09', wed, '2026-12-09 skip', old); ok('missed copy: silent on a skipped day', !r.length, r);
  r = await go('2026-12-09', wed, '', { state: 'running', name: 'HyperDeck_2612091829_0211.mp4' }); ok('missed copy: silent once the copy started', !r.length, r);
  r = await go('2026-12-09', wed, '', { state: 'failed', name: 'the 2026-12-09 recording' }); ok('missed copy: no second alert after a failure message', !r.length, r);
  r = await go('2026-12-09', wed, undefined, old); ok('missed copy: silent when the rules can\'t be read', !r.length, r);
  r = await go('2026-12-10', wed, '', old); ok('missed copy: silent on a day without a copy', !r.length, r); }
// Past teachings: only after the day's last live service, and kept after the form's info is cleared.
{ const env = mkEnv(); world = { topics: { status: fresh(3000), alerts: [] }, channels: [], upcoming: [] };
  env.STATE.m.set('prep_sub', JSON.stringify({ '2026-12-09': { title: 'A: Part 1', speaker: 'Pastor X', description: 'One.' }, '2026-12-13': { title: 'B: Part 2', speaker: 'Pastor Y', description: 'Two.' } }));
  const read = async iso => { at(iso); return (await (await W.fetch(new Request('https://w.example/teachings'), env, { waitUntil() {} })).json()).teachings; };
  let r = await read('2026-12-13T14:10:00-07:00'); ok('teachings: today\'s speaker stays private until the last service is over', r.length === 1 && r[0].title === 'A: Part 1' && !JSON.stringify(r).includes('Pastor Y'), r);
  at('2026-12-13T14:41:10-07:00'); await run(env, '2026-12-13T14:41:00-07:00'); env.STATE.m.set('prep_sub', '{}');
  r = await read('2026-12-28T10:00:00-07:00'); ok('teachings: kept after the form info is cleared, newest first', r.length === 2 && r[0].title === 'B: Part 2' && r[0].speaker === 'Pastor Y', r); }
Date.now = RD; console.log(fails ? fails + ' FAILED' : 'all passed'); process.exit(fails ? 1 : 0);
