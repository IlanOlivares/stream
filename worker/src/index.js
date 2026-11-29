// Abundant Stream cloud worker.
// Job 1: dead man's switch. Companion posts status to ntfy at least every 15 minutes.
// If nothing arrives for 20+ minutes, alert Ilan's phone once; when status resumes, say so.
// Stateless: it reads the alert topic to know whether it already sent the "down" alert.

const NTFY = 'https://ntfy.sh/';
const STATUS_TOPIC = 'abundant-status-m4p8w2';
const ALERT_TOPIC = 'abundant-stream-k7x2q9';
const SILENT_MIN = 20;
const TZ = 'America/Denver';

// About 1 in 3 requests from Cloudflare to ntfy hangs; a quick retry almost always gets through.
// If every try fails, the next 5-minute run tries again (the down alert is resent until it lands).
// Optional ntfy access token (secret NTFY_TOKEN) so ntfy counts requests per account, not per shared Cloudflare address.
let NTFY_AUTH = null;
async function ntfyFetch(url, opts) {
  opts = opts || {};
  if (NTFY_AUTH) opts = { ...opts, headers: { ...(opts.headers || {}), authorization: 'Bearer ' + NTFY_AUTH } };
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      // A distinct URL per try so a stuck connection isn't reused.
      const u = (!opts.method || opts.method === 'GET') ? url + (url.includes('?') ? '&' : '?') + 'try=' + i + '-' + Date.now() : url;
      const res = await fetch(u, { ...opts, signal: AbortSignal.timeout(4000) });
      if (res.ok) return res;
      last = new Error(`ntfy ${res.status}`);
    } catch (e) { last = e; }
  }
  throw last;
}

// Keep `since` as short as each job needs: the status topic gets a report a minute during services, and parsing
// 12 hours of it every minute would eat into the worker's 10 ms CPU allowance.
async function poll(topic, since) {
  const res = await ntfyFetch(`${NTFY}${topic}/json?poll=1&since=${since || '12h'}`);
  return (await res.text()).split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(m => m && m.event === 'message');
}

function clock(ts) {
  return new Date(ts * 1000).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
}

async function notify(message, tags, extra) {
  await ntfyFetch(NTFY + ALERT_TOPIC, { method: 'POST', body: message, headers: { Tags: tags, ...(extra || {}) } });
}

async function checkHeartbeat(dryRun) {
  const now = Math.floor(Date.now() / 1000);
  const [status, alerts] = await Promise.all([poll(STATUS_TOPIC, '1h'), poll(ALERT_TOPIC)]);
  const last = status.reduce((t, m) => Math.max(t, m.time), 0);
  const silentFor = last ? now - last : null;
  const silent = !last || silentFor > SILENT_MIN * 60;
  const mine = alerts.filter(m => (m.tags || []).includes('heartbeat')).sort((a, b) => b.time - a.time)[0];
  const downSent = !!mine && (mine.tags || []).includes('down');

  let action = 'none';
  if (silent && !downSent) {
    action = 'down';
    const since = last ? `since ${clock(last)} (${Math.round(silentFor / 60)} min)` : 'in the last hour';
    if (!dryRun) await notify(`⚠️ Church Mac is silent: no status from Companion ${since}. The Mac may be asleep, off or offline, or Companion is closed.`, 'heartbeat,down');
  } else if (!silent && downSent) {
    action = 'up';
    const gap = Math.round((last - mine.time) / 60) + SILENT_MIN;
    if (!dryRun) await notify(`🟢 Church Mac is reporting again (quiet for about ${gap} min).`, 'heartbeat,up');
  }
  return { lastStatus: last ? new Date(last * 1000).toISOString() : null, silentMinutes: silentFor === null ? null : Math.round(silentFor / 60), downAlertOpen: downSent, action, dryRun: !!dryRun };
}


// ---------- Restream (testing stage) ----------
// Secrets RESTREAM_CLIENT_ID and RESTREAM_CLIENT_SECRET live in Cloudflare settings, never in this repo.
const RS_API = 'https://api.restream.io';

function html(body, status) {
  return new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Abundant Stream · Restream</title><body style="font:16px system-ui;max-width:640px;margin:40px auto;padding:0 16px;background:#0f1214;color:#e8ecee">${body}</body>`, { status: status || 200, headers: { 'content-type': 'text/html;charset=utf-8' } });
}
function callbackUrl(req) { return new URL('/restream/callback', req.url).toString(); }
function basicAuth(env) { return 'Basic ' + btoa(env.RESTREAM_CLIENT_ID + ':' + env.RESTREAM_CLIENT_SECRET); }

async function saveTokens(env, j) {
  const t = { access: j.access_token, refresh: j.refresh_token, expires: j.expires || (Math.floor(Date.now() / 1000) + (j.expires_in || 3600)) };
  await env.STATE.put('restream_tokens', JSON.stringify(t));
  return t;
}
async function tokenRequest(env, params) {
  const r = await fetch(RS_API + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth(env) }, body: new URLSearchParams(params) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Restream token request failed: ' + r.status + ' ' + JSON.stringify(j.error || j).slice(0, 200));
  return j;
}
async function accessToken(env) {
  const raw = await env.STATE.get('restream_tokens');
  if (!raw) return null;
  return JSON.parse(raw).access;
}
// Only the once-a-minute schedule renews the sign-in, so two renewals can never overlap
// (Restream cancels the old key on each renewal).
async function refreshIfNeeded(env) {
  const raw = await env.STATE.get('restream_tokens');
  if (!raw) return 'not connected';
  const t = JSON.parse(raw);
  if (t.expires - 15 * 60 > Date.now() / 1000) return 'fresh';
  try {
    await saveTokens(env, await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh }));
    if (await env.STATE.get('rs_broken')) { await env.STATE.delete('rs_broken'); await notify('🟢 Restream status is working again.', 'restream,up').catch(() => {}); }
    return 'renewed';
  } catch (e) {
    if (/invalid_grant|400|401/.test(String(e.message))) {
      await env.STATE.delete('restream_tokens');
      if (!(await env.STATE.get('rs_broken'))) {
        await env.STATE.put('rs_broken', '1');
        await notify('⚠️ Restream status needs reconnecting (the sign-in expired). Open abundant-stream.proud-base-a9ba.workers.dev/restream/connect and approve. Streaming is not affected.', 'restream,down').catch(() => {});
      }
    }
    return 'error: ' + e.message;
  }
}
async function rsGet(env, path) {
  const tok = await accessToken(env);
  if (!tok) throw new Error('Not connected to Restream yet');
  const r = await fetch(RS_API + path, { headers: { authorization: 'Bearer ' + tok } });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

async function restreamRoute(req, env, path) {
  if (!env.RESTREAM_CLIENT_ID || !env.RESTREAM_CLIENT_SECRET) return html('<h2>Not set up</h2><p>Add RESTREAM_CLIENT_ID and RESTREAM_CLIENT_SECRET in Cloudflare first.</p>', 503);
  const url = new URL(req.url);
  if (path === '/restream/connect') {
    // Only allowed while not connected (or connected without the write permission the worker now needs),
    // so nobody else can swap in their account. To reconnect on purpose otherwise, delete the restream_tokens
    // key in the worker's KV storage (Cloudflare dashboard) first.
    const scope = await env.STATE.get('rs_scope') || '';
    if (await env.STATE.get('restream_tokens') && scope.includes('stream.write')) return html('<h2>Already connected</h2><p><a style="color:#2fd27a" href="/restream/test">Run the test</a></p>');
    const state = crypto.randomUUID();
    await env.STATE.put('oauth_state', state, { expirationTtl: 600 });
    const q = new URLSearchParams({ response_type: 'code', client_id: env.RESTREAM_CLIENT_ID, redirect_uri: callbackUrl(req), state });
    return Response.redirect(RS_API + '/login?' + q, 302);
  }
  if (path === '/restream/callback') {
    const code = url.searchParams.get('code'), state = url.searchParams.get('state');
    if (!code) {
      const got = [...url.searchParams.entries()].map(([k, v]) => esc(k) + ' = ' + esc(v.slice(0, 200))).join('<br>') || '(nothing)';
      return html('<h2>Not connected</h2><p>Restream didn\'t send a code. It sent back:</p><p style="font-family:monospace;color:#f5b041">' + got + '</p>', 400);
    }
    if (!state || state !== await env.STATE.get('oauth_state')) return html('<h2>Link expired</h2><p>Start again from /restream/connect.</p>', 400);
    await env.STATE.delete('oauth_state');
    const tok = await tokenRequest(env, { grant_type: 'authorization_code', redirect_uri: callbackUrl(req), code });
    await saveTokens(env, tok);
    await env.STATE.put('rs_scope', url.searchParams.get('scope') || tok.scope || '');
    return Response.redirect(new URL('/restream/test', req.url).toString(), 302);
  }
  if (path === '/restream/test') {
    // Shows what Restream reports for each destination (names and on/off-style fields only; no keys).
    const rows = [];
    for (const p of ['/v2/user/channels', '/v2/user/channel/all']) {
      const r = await rsGet(env, p);
      const list = Array.isArray(r.body) ? r.body : (r.body && (r.body.channels || r.body.data)) || [];
      rows.push(`<h3>${p} → HTTP ${r.status}</h3>`);
      if (!list.length) { rows.push(`<pre>${esc(JSON.stringify(r.body).slice(0, 300))}</pre>`); continue; }
      rows.push(`<p>Fields: <code>${esc(Object.keys(list[0]).join(', '))}</code></p><ul>`);
      for (const c of list) {
        const flags = Object.entries(c).filter(([k, v]) => typeof v === 'boolean' || /active|enabled|status|online/i.test(k)).map(([k, v]) => k + '=' + v).join(' · ');
        rows.push(`<li>${esc(c.displayName || c.name || c.id)} <span style="color:#8d989e">${esc(flags || '(no on/off field)')}</span></li>`);
      }
      rows.push('</ul>');
    }
    // Restream's newer app picks destinations per stream (event), so show what the events endpoints report.
    for (const p of ['/v2/user/events/in-progress', '/v2/user/events/upcoming?source=1', '/v2/user/events/upcoming']) {
      try {
        const r = await rsGet(env, p);
        const list = Array.isArray(r.body) ? r.body : (r.body && (r.body.events || r.body.data)) || [];
        rows.push(`<h3>${esc(p)} → HTTP ${r.status}, ${list.length} event(s)</h3>`);
        if (!list.length) { rows.push(`<pre>${esc(JSON.stringify(r.body).slice(0, 300))}</pre>`); continue; }
        rows.push(`<p>Fields: <code>${esc(Object.keys(list[0]).join(', '))}</code></p>`);
        for (const ev of list.slice(0, 5)) {
          const d = (ev.destinations || []).map(x => Object.entries(x).filter(([k]) => !/key|url|token/i.test(k)).map(([k, v]) => k + '=' + v).join(' ')).join('<br>');
          rows.push(`<p><b>${esc(ev.title || ev.id)}</b> status=${esc(ev.status)} scheduledFor=${esc(ev.scheduledFor)}<br><span style="font-family:monospace">${d || '(no destinations field)'}</span></p>`);
        }
      } catch (e) { rows.push(`<h3>${esc(p)}</h3><pre>${esc(e.message)}</pre>`); }
    }
    // Write-permission probe: a delete with a deliberately invalid id changes nothing. 400 = allowed, 401/403 = not.
    try {
      const ev = await readEvent(env);
      if (ev && !ev.live) {
        const t = await accessToken(env);
        const r = await fetch(RS_API + '/v2/user/events/' + ev.id + '/destinations/not-a-uuid', { method: 'DELETE', headers: { authorization: 'Bearer ' + t } });
        rows.push(`<h3>Write permission probe → HTTP ${r.status}</h3><pre>${esc((await r.text()).slice(0, 300))}</pre>`);
      } else rows.push('<h3>Write permission probe skipped</h3><p>' + (ev ? 'A stream is in progress.' : 'No reusable stream found.') + '</p>');
    } catch (e) { rows.push('<h3>Write permission probe</h3><pre>' + esc(e.message) + '</pre>'); }
    try { rows.push('<h3>As the status page will see it</h3><ul>' + (await readChannels(env)).map(c => `<li>${esc(c.platform)} · ${esc(c.name)}: <b>${c.enabled ? 'ON' : 'off'}</b></li>`).join('') + '</ul>'); } catch (e) { rows.push('<pre>' + esc(e.message) + '</pre>'); }
    return html('<h2>Restream test</h2>' + rows.join(''));
  }
  return html('<h2>Not found</h2>', 404);
}

// ---------- Restream destination status ----------
// The status page asks GET /restream/status about once a minute. Answers are cached for 60 s.
async function platformNames(env) {
  const cached = await env.STATE.get('rs_platforms');
  if (cached) return JSON.parse(cached);
  const r = await fetch(RS_API + '/v2/platform/all');
  const list = r.ok ? await r.json() : [];
  const map = {}; (Array.isArray(list) ? list : []).forEach(p => { map[p.id] = p.name; });
  await env.STATE.put('rs_platforms', JSON.stringify(map), { expirationTtl: 7 * 86400 });
  return map;
}
// Restream's newer app chooses destinations per stream (event) instead of global on/off switches, and the
// old "enabled" flag no longer follows it. So: if a stream is in progress or set up as upcoming, a destination
// counts as on when that stream includes it; with no stream set up, fall back to the old flag.
// A stream in progress counts whatever it is. Otherwise only the reusable live stream counts (the one the
// ATEM feeds, no scheduled time); scheduled events such as Saturday's replay upload are ignored until they run.
async function readEvent(env) {
  for (const p of ['/v2/user/events/in-progress', '/v2/user/events/upcoming']) {
    const r = await rsGet(env, p);
    let list = Array.isArray(r.body) ? r.body : [];
    if (r.status !== 200) continue;
    if (!p.includes('in-progress')) list = list.filter(e => !e.scheduledFor && !e.isRecordOnly);
    if (!list.length) continue;
    const ev = list.find(e => e.isInstant) || list[0];
    const ids = new Set(); list.forEach(e => (e.destinations || []).forEach(d => ids.add(String(d.channelId))));
    return { id: ev.id, title: ev.title || '', description: ev.description || '', live: p.includes('in-progress'), ids, count: list.length,
      dests: list.flatMap(e => (e.destinations || []).map(d => ({ event: e.id, id: d.id, channelId: String(d.channelId) }))) };
  }
  return null;
}
async function readChannels(env, withEvent) {
  const r = await rsGet(env, '/v2/user/channel/all');
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream channel list HTTP ' + r.status);
  const names = await platformNames(env);
  const ev = await readEvent(env).catch(() => null);
  const channels = r.body.map(c => ({ name: c.displayName, platform: names[c.streamingPlatformId] || ('Platform ' + c.streamingPlatformId),
    enabled: ev ? ev.ids.has(String(c.id)) : !!c.enabled }));
  return withEvent ? { channels, event: ev ? { title: ev.title, live: ev.live, count: ev.count } : null } : channels;
}
async function restreamStatus(req, env, ctx) {
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'public, max-age=60' };
  const cache = caches.default, key = new Request(new URL('/restream/status', req.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try { const rc = await readChannels(env, true); body = { t: Math.floor(Date.now() / 1000), ok: true, channels: rc.channels, event: rc.event }; }
  catch (e) { body = { t: Math.floor(Date.now() / 1000), ok: false, error: String(e.message || e).slice(0, 200) }; }
  const res = new Response(JSON.stringify(body), { headers: cors });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---------- Services (Mountain time, minutes after midnight) and dates with no service ----------
// SKIP_DATES: days the usual service doesn't happen (holidays). Every cloud check skips them.
const SKIP_DATES = ['2026-11-25']; // no Wednesday service Thanksgiving week (Thursday morning service instead)
// One-off services: entries with `only: 'YYYY-MM-DD'` apply on that date alone (they ignore SKIP_DATES).
const THANKSGIVING = '2026-11-26';
const HOLIDAZZLE = '2026-12-04'; // ONE Sisterhood Holidazzle special service, Fri 7:00 pm
const SERVICES = [
  { day: 0, start: 540, end: 625, label: 'Sun 9:00', key: 'sun9', spanish: true },
  { day: 0, start: 645, end: 730, label: 'Sun 10:45', key: 'sun1045' },
  { day: 0, start: 750, end: 840, label: 'Sun 12:30', key: 'sun1230' },
  { day: 3, start: 1110, end: 1200, label: 'Wed 6:30', key: 'wed', spanish: true },
  { day: 4, start: 540, end: 660, label: 'Thu 9:00', key: 'thu', spanish: true, only: THANKSGIVING },
  { day: 5, start: 1140, end: 1260, label: 'Fri 7:00', key: 'fri', spanish: true, only: HOLIDAZZLE },
];
function denverDate(ts) { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts)); }
function skipped(ts) { return SKIP_DATES.includes(denverDate(ts)); }
// True when a schedule entry applies on this date: weekly entries unless the date is skipped; dated entries only on their date.
function applies(x, ts) { return x.only ? x.only === denverDate(ts) : !skipped(ts); }
async function statusSeries(since) {
  const out = [];
  for (const m of await poll(STATUS_TOPIC, since)) { try { out.push({ time: m.time, j: JSON.parse(m.message) }); } catch {} }
  return out.sort((a, b) => a.time - b.time);
}
const atemOn = j => j.atem_stream === true || j.atem_stream === 'true';
const obsOn = j => !!j.obs_stream && j.obs_stream !== 'Off-Air';

// ---------- YouTube: is the English channel actually live? (needs the YOUTUBE_API_KEY secret) ----------
// Only asks YouTube during service windows. One search (100 quota units, at most every 5 min) finds the live
// video; after that a 1-unit lookup confirms it is still live. Daily quota is 10,000 units.
const YT_CHANNEL = 'UCOVPztRFN8bXFYhak1j7KkQ';
const YT_WINDOWS = [[0, 530, 625], [0, 635, 730], [0, 740, 840], [3, 1100, 1200], [6, 1010, 1110], [4, 530, 660, THANKSGIVING], [6, 1010, 1145, '2026-11-28'], [5, 1130, 1260, HOLIDAZZLE]]; // Nov 28 replays Thursday's longer service
async function ytGet(env, path) {
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + path + '&key=' + env.YOUTUBE_API_KEY, { signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('YouTube API ' + r.status + ' ' + ((j.error && j.error.message) || '').slice(0, 120));
  return j;
}
async function youtubeStatus(env, ts, force) {
  if (!env.YOUTUBE_API_KEY) return { configured: false };
  const now = denverClock(ts), t = Math.floor(ts / 1000);
  const inWindow = YT_WINDOWS.some(([d, a, b, only]) => d === now.day && now.min >= a && now.min < b && (!only || only === denverDate(ts)));
  if (!inWindow) { if (await env.STATE.get('yt_live')) await env.STATE.delete('yt_live'); return { configured: true, inWindow: false, live: false }; } // KV deletes count as writes (1,000 a day on the free plan), so only when needed
  const saved = JSON.parse(await env.STATE.get('yt_live') || 'null');
  if (saved && saved.id) {
    const j = await ytGet(env, 'videos?part=snippet,liveStreamingDetails&id=' + saved.id);
    const v = (j.items || [])[0];
    if (v && v.snippet.liveBroadcastContent === 'live') { const d = v.liveStreamingDetails || {}; return { configured: true, inWindow: true, live: true, id: saved.id, title: v.snippet.title, since: d.actualStartTime, viewers: d.concurrentViewers ? Number(d.concurrentViewers) : null }; }
    await env.STATE.delete('yt_live');
  }
  const last = Number(await env.STATE.get('yt_search_at') || 0);
  if (!force && t - last < 300) return { configured: true, inWindow: true, live: false, nextSearch: last + 300 };
  await env.STATE.put('yt_search_at', String(t), { expirationTtl: 3600 });
  const j = await ytGet(env, 'search?part=snippet&channelId=' + YT_CHANNEL + '&eventType=live&type=video&maxResults=1');
  const hit = (j.items || [])[0];
  if (!hit) return { configured: true, inWindow: true, live: false };
  await env.STATE.put('yt_live', JSON.stringify({ id: hit.id.videoId, at: t }), { expirationTtl: 6 * 3600 });
  return { configured: true, inWindow: true, live: true, id: hit.id.videoId, title: hit.snippet.title };
}
// Spanish stream: its live link for the day is in the status page's prep.json, so one 1-unit lookup of that exact
// video says whether it's live (no search needed).
async function spanishStatus(env, ts) {
  if (!env.YOUTUBE_API_KEY) return { configured: false };
  const now = denverClock(ts), svc = SERVICES.find(x => x.spanish && x.day === now.day && now.min >= x.start - 10 && now.min < x.end && applies(x, ts));
  if (!svc) return { configured: true, inWindow: false, live: false };
  const prep = await fetch('https://ilanolivares.github.io/stream/prep.json?t=' + Date.now(), { signal: AbortSignal.timeout(6000) }).then(r => r.json()).catch(() => null);
  const row = prep && (prep.services || []).find(x => x.key === svc.key && x.date === denverDate(ts));
  const m = row && row.spanish && String(row.spanish).match(/(?:live\/|v=|youtu\.be\/)([\w-]{11})/);
  if (!m) return { configured: true, inWindow: true, live: false, noLink: true };
  const j = await ytGet(env, 'videos?part=snippet,liveStreamingDetails&id=' + m[1]);
  const v = (j.items || [])[0], d = (v && v.liveStreamingDetails) || {};
  return { configured: true, inWindow: true, id: m[1], live: !!v && v.snippet.liveBroadcastContent === 'live', ended: !!d.actualEndTime, viewers: d.concurrentViewers ? Number(d.concurrentViewers) : null };
}
async function youtubeRoute(req, env, ctx) {
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'public, max-age=120' };
  const cache = caches.default, key = new Request(new URL('/youtube/status', req.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try { body = { t: Math.floor(Date.now() / 1000), ok: true, ...(await youtubeStatus(env, Date.now())), es: await spanishStatus(env, Date.now()).catch(e => ({ ok: false, error: String(e.message || e).slice(0, 120) })) }; }
  catch (e) { body = { t: Math.floor(Date.now() / 1000), ok: false, error: String(e.message || e).slice(0, 200) }; }
  const res = new Response(JSON.stringify(body), { headers: cors });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
// ---------- YouTube sign-in (manage access) for the English and Spanish channels ----------
// Secrets YT_CLIENT_ID and YT_CLIENT_SECRET (Google Cloud project "Abundant Stream", web client) live in Cloudflare only.
// Each channel's refresh token is kept in KV (yt_tok_en, yt_tok_es). Access tokens are fetched when needed and never
// stored, so this costs no KV writes. Connecting is refused once a channel is connected (delete the KV key to redo).
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube';
const YT_CH = { en: 'English (ALFCVIDEO)', es: 'Spanish (Abundant Español)' };
function ytCallbackUrl(req) { return new URL('/youtube/callback', req.url).toString(); }
async function ytToken(env, ch) {
  const raw = await env.STATE.get('yt_tok_' + ch);
  if (!raw) return null;
  const t = JSON.parse(raw);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.YT_CLIENT_ID, client_secret: env.YT_CLIENT_SECRET, refresh_token: t.refresh, grant_type: 'refresh_token' }), signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === 'invalid_grant' && !(await env.STATE.get('yt_broken_' + ch))) {
      await env.STATE.put('yt_broken_' + ch, '1', { expirationTtl: 7 * 86400 });
      await notify(`⚠️ YouTube sign-in for the ${YT_CH[ch]} channel expired. Delete yt_tok_${ch} in the worker's storage, then open abundant-stream.proud-base-a9ba.workers.dev/youtube/connect?ch=${ch}. Streaming is not affected.`, 'youtube,warning').catch(() => {});
    }
    throw new Error('YouTube sign-in (' + ch + ') failed: ' + (j.error || r.status));
  }
  return { access: j.access_token, channel: t.channel };
}
// Signed-in YouTube call for one channel. Returns parsed JSON; throws with YouTube's message on failure.
async function ytApi(env, ch, method, path, body) {
  const tok = await ytToken(env, ch);
  if (!tok) throw new Error('The ' + YT_CH[ch] + ' channel is not connected yet');
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + path, { method, headers: { authorization: 'Bearer ' + tok.access, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('YouTube ' + r.status + ' ' + ((j.error && j.error.message) || '').slice(0, 160));
  return j;
}
async function youtubeAuthRoute(req, env, path) {
  if (!env.YT_CLIENT_ID || !env.YT_CLIENT_SECRET) return html('<h2>Not set up</h2><p>Add YT_CLIENT_ID and YT_CLIENT_SECRET in Cloudflare first.</p>', 503);
  const url = new URL(req.url);
  if (path === '/youtube/connect') {
    const ch = url.searchParams.get('ch');
    if (!YT_CH[ch]) return html('<h2>Which channel?</h2><p><a style="color:#2fd27a" href="?ch=en">English (ALFCVIDEO)</a><br><a style="color:#2fd27a" href="?ch=es">Spanish (Abundant Español)</a></p>');
    if (await env.STATE.get('yt_tok_' + ch)) return html(`<h2>${YT_CH[ch]} is already connected</h2><p><a style="color:#2fd27a" href="/youtube/connected">See what's connected</a></p>`);
    const state = ch + '.' + crypto.randomUUID();
    await env.STATE.put('yt_oauth_state', state, { expirationTtl: 600 });
    const q = new URLSearchParams({ client_id: env.YT_CLIENT_ID, redirect_uri: ytCallbackUrl(req), response_type: 'code', scope: YT_SCOPE, access_type: 'offline', prompt: 'consent select_account', state });
    return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q, 302);
  }
  if (path === '/youtube/callback') {
    const code = url.searchParams.get('code'), state = url.searchParams.get('state') || '';
    if (!code) return html('<h2>Not connected</h2><p>Google sent back: ' + esc(url.searchParams.get('error') || 'nothing') + '</p>', 400);
    if (state !== await env.STATE.get('yt_oauth_state')) return html('<h2>Link expired</h2><p>Start again from /youtube/connect.</p>', 400);
    await env.STATE.delete('yt_oauth_state');
    const ch = state.split('.')[0];
    const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.YT_CLIENT_ID, client_secret: env.YT_CLIENT_SECRET, code, redirect_uri: ytCallbackUrl(req), grant_type: 'authorization_code' }) });
    const j = await r.json().catch(() => ({}));
    if (!j.refresh_token) return html('<h2>Not connected</h2><p>Google gave no long-lived sign-in (' + esc(j.error || r.status) + '). Try again.</p>', 400);
    const me = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { authorization: 'Bearer ' + j.access_token } }).then(x => x.json()).catch(() => ({}));
    const c = (me.items || [])[0];
    if (!c) return html('<h2>No channel</h2><p>That Google account has no YouTube channel. Start again and pick the channel\'s account.</p>', 400);
    if (ch === 'en' && c.id !== YT_CHANNEL) return html(`<h2>Wrong channel</h2><p>You picked “${esc(c.snippet.title)}”. For English, pick the Abundant Church (ALFCVIDEO) channel. <a style="color:#2fd27a" href="/youtube/connect?ch=en">Try again</a></p>`, 400);
    if (ch === 'es' && c.id === YT_CHANNEL) return html('<h2>Wrong channel</h2><p>That is the English channel. For Spanish, pick Abundant Español. <a style="color:#2fd27a" href="/youtube/connect?ch=es">Try again</a></p>', 400);
    await env.STATE.put('yt_tok_' + ch, JSON.stringify({ refresh: j.refresh_token, channel: c.id, title: c.snippet.title, at: new Date().toISOString() }));
    await env.STATE.delete('yt_broken_' + ch);
    return html(`<h2>Connected</h2><p>${YT_CH[ch]}: “${esc(c.snippet.title)}”.</p><p><a style="color:#2fd27a" href="/youtube/connected">See what's connected</a></p>`);
  }
  if (path === '/youtube/connected') {
    const rows = [];
    for (const ch of Object.keys(YT_CH)) {
      const raw = await env.STATE.get('yt_tok_' + ch);
      if (!raw) { rows.push(`<li>${YT_CH[ch]}: not connected. <a style="color:#2fd27a" href="/youtube/connect?ch=${ch}">Connect</a></li>`); continue; }
      const t = JSON.parse(raw);
      let check = '';
      try {
        if (ch === 'es') { const s = await ytApi(env, 'es', 'GET', 'liveStreams?part=snippet,cdn&mine=true&maxResults=10'); check = (s.items || []).map(x => esc(x.snippet.title) + ' (reusable stream)').join(', ') || 'no stream keys found'; }
        else { await ytApi(env, 'en', 'GET', 'channels?part=id&mine=true'); check = 'sign-in works'; }
      } catch (e) { check = 'error: ' + esc(e.message); }
      rows.push(`<li>${YT_CH[ch]}: “${esc(t.title)}”, connected ${esc(t.at.slice(0, 10))}. ${check}</li>`);
    }
    return html('<h2>YouTube connections</h2><ul>' + rows.join('') + '</ul>');
  }
  return html('<h2>Not found</h2>', 404);
}

// Two minutes after each Live Check: alert if YouTube still isn't showing the stream.
const YT_CHECKS = [
  { day: 0, min: 9 * 60 + 2, label: 'Sun 9:00' }, { day: 0, min: 10 * 60 + 42, label: 'Sun 10:45' },
  { day: 0, min: 12 * 60 + 27, label: 'Sun 12:30' }, { day: 3, min: 18 * 60 + 32, label: 'Wed 6:30' },
  { day: 4, min: 9 * 60 + 2, label: 'Thu 9:00', only: THANKSGIVING },
  { day: 5, min: 19 * 60 + 2, label: 'Fri 7:00', only: HOLIDAZZLE },
];
async function checkYouTube(env, ts) {
  const now = denverClock(ts);
  const c = YT_CHECKS.find(x => x.day === now.day && x.min === now.min && applies(x, ts));
  if (!c || !env.YOUTUBE_API_KEY) return 'nothing due';
  const svc = SERVICES.find(x => x.label === c.label);
  if (svc && svc.spanish) {
    const es = await spanishStatus(env, ts).catch(() => null);
    if (es && es.inWindow && !es.live && !es.noLink) await notify(`⚠️ ${c.label}: the Spanish YouTube stream isn't live yet. Check the Spanish Mac's OBS and the Spanish YouTube event (Auto-start on).`, 'youtube,warning');
  }
  let st;
  try { st = await youtubeStatus(env, ts, true); } catch (e) { await notify(`⚠️ ${c.label}: couldn't check YouTube (${String(e.message || e).slice(0, 80)}). Streaming is not affected.`, 'youtube,warning'); return 'error'; }
  if (st.live) return 'live';
  await notify(`⚠️ ${c.label}: YouTube isn't showing the stream yet. The encoders may be fine; check Restream's YouTube destination and the channel's live page.`, 'youtube,warning');
  return 'alerted';
}

// ---------- Restream destination checks (alerts only when something is wrong) ----------
// Times are Mountain. "on" = these must be on; "off" = these must be off.
const YT = c => /youtube/i.test(c.platform);
const FB = c => /^facebook$/i.test(c.platform);
const SUB = c => /subsplash/i.test(c.name);
const KTSM = c => /ktsm/i.test(c.name);
const DEST_CHECKS = [
  // 30 min before each service (Health Check time): heads-up while there's still time before Go Live.
  { day: 0, min: 8 * 60 + 30, label: 'Sun 9:00', pre: '8:50', on: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM } },
  { day: 0, min: 10 * 60 + 15, label: 'Sun 10:45', pre: '10:35', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 0, min: 12 * 60, label: 'Sun 12:30', pre: '12:20', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 3, min: 18 * 60, label: 'Wed 6:30', pre: '6:20', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 0, min: 9 * 60, label: 'Sun 9:00', on: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM } },
  // KTSM comes off at 10:30: after the 9:00 service stops (10:25) and before the 10:45 Go Live (10:35).
  // First try at 10:27 (the stream stops by 10:26), retried every minute to 10:34; alert at 10:30 if it's still on.
  { day: 0, min: 10 * 60 + 27, alertAt: 10 * 60 + 30, until: 10 * 60 + 34, label: 'Sun 9:00', off: { KTSM }, remove: 'listed' },
  { day: 0, min: 10 * 60 + 40, label: 'Sun 10:45', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 0, min: 12 * 60 + 25, label: 'Sun 12:30', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 0, min: 14 * 60 + 10, until: 14 * 60 + 20, label: 'Sunday', off: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM }, remove: 'all' },
  { day: 3, min: 18 * 60 + 30, label: 'Wed 6:30', on: { YouTube: YT, Facebook: FB, Subsplash: SUB } },
  { day: 3, min: 20 * 60 + 10, until: 20 * 60 + 20, label: 'Wednesday', off: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM }, remove: 'all' },
  // Thanksgiving Thursday 9:00-11:00 (one-off): no KTSM.
  { day: 4, min: 8 * 60 + 30, label: 'Thu 9:00', pre: '8:50', on: { YouTube: YT, Facebook: FB, Subsplash: SUB }, only: THANKSGIVING },
  { day: 4, min: 9 * 60, label: 'Thu 9:00', on: { YouTube: YT, Facebook: FB, Subsplash: SUB }, only: THANKSGIVING },
  { day: 4, min: 11 * 60 + 10, until: 11 * 60 + 20, label: 'Thanksgiving service', off: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM }, remove: 'all', only: THANKSGIVING },
  // Holidazzle Friday 7:00-9:00 pm (one-off): no KTSM.
  { day: 5, min: 18 * 60 + 30, label: 'Fri 7:00', pre: '6:50', on: { YouTube: YT, Facebook: FB, Subsplash: SUB }, only: HOLIDAZZLE },
  { day: 5, min: 19 * 60, label: 'Fri 7:00', on: { YouTube: YT, Facebook: FB, Subsplash: SUB }, only: HOLIDAZZLE },
  { day: 5, min: 21 * 60 + 10, until: 21 * 60 + 20, label: 'Holidazzle service', off: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM }, remove: 'all', only: HOLIDAZZLE },
];
function denverClock(ts) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(ts));
  const g = t => p.find(x => x.type === t).value;
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')), min: (parseInt(g('hour'), 10) % 24) * 60 + parseInt(g('minute'), 10) };
}
function destProblems(check, channels) {
  const out = [];
  for (const [name, match] of Object.entries(check.on || {})) {
    const c = channels.filter(match);
    if (!c.length) out.push(name + ' not found in Restream');
    else if (!c.some(x => x.enabled)) out.push(name + ' is off');
  }
  for (const [name, match] of Object.entries(check.off || {})) {
    if (channels.filter(match).some(x => x.enabled)) out.push(name + ' is still on');
  }
  return out;
}
// After a service: take destinations off the reusable live stream so the ATEM can't broadcast by accident.
// 'all' removes every destination; 'listed' only the ones named in the check. Needs Restream's stream.write.
async function removeDestinations(env, check) {
  const ev = await readEvent(env);
  if (!ev || ev.live || !ev.dests.length) return { removed: [], failed: ev && ev.live ? 'a stream is still in progress' : null };
  const r = await rsGet(env, '/v2/user/channel/all');
  const names = await platformNames(env);
  const chans = Object.fromEntries((Array.isArray(r.body) ? r.body : []).map(c => [String(c.id), { name: c.displayName, platform: names[c.streamingPlatformId] || '' }]));
  const label = c => c ? ((/custom/i.test(c.platform) || !c.platform) ? c.name : c.platform.replace(/^Youtube$/, 'YouTube')) : 'a destination';
  const want = ev.dests.filter(d => check.remove === 'all' || Object.values(check.off).some(m => chans[d.channelId] && m({ ...chans[d.channelId], enabled: true })));
  const t = await accessToken(env), removed = [];
  let failed = null;
  for (const d of want) {
    const res = await fetch(RS_API + '/v2/user/events/' + d.event + '/destinations/' + d.id, { method: 'DELETE', headers: { authorization: 'Bearer ' + t } });
    if (res.status === 204 || res.status === 404) removed.push(label(chans[d.channelId]));
    else { failed = 'Restream said ' + res.status + (res.status === 403 ? ' (the worker needs write permission)' : ''); break; }
  }
  return { removed, failed };
}
async function checkDestinations(env, ts) {
  const now = denverClock(ts);
  const check = DEST_CHECKS.find(c => c.day === now.day && now.min >= c.min && now.min <= (c.until || c.min) && applies(c, ts));
  if (!check || !(await env.STATE.get('restream_tokens'))) return 'nothing due';
  let problems = destProblems(check, await readChannels(env));
  let extra = '';
  if (!problems.length) return 'ok';
  if (check.remove) {
    const res = await removeDestinations(env, check).catch(e => ({ removed: [], failed: String(e.message || e) }));
    problems = destProblems(check, await readChannels(env));
    if (res.removed.length && !problems.length) {
      await notify(`✅ ${check.label} is over: turned off ${res.removed.join(', ')} in Restream.`, 'restream,destinations');
      return 'removed';
    }
    if (res.failed) extra = ` I couldn't turn ${problems.length > 1 ? 'them' : 'it'} off automatically: ${res.failed}.`;
    // Retry minutes stay quiet: one alert at the set time, then a ✅ if a later try succeeds.
    if (now.min !== (check.alertAt || check.min)) return 'retrying';
    if (check.until) extra += ` Still trying until ${Math.floor(check.until / 60) % 12 || 12}:${String(check.until % 60).padStart(2, '0')}.`;
  }
  const msg = check.pre
    ? `⏰ ${check.label} starts in 30 min: ${problems.join(', ')} in Restream. Turn ${problems.length > 1 ? 'them' : 'it'} on before Go Live at ${check.pre}.${extra}`
    : check.on
    ? `⚠️ ${check.label}: Restream destination problem: ${problems.join(', ')}. Viewers there can't see the stream.`
    : `⚠️ ${check.label} is over but ${problems.join(', ')} in Restream. Turn ${problems.length > 1 ? 'them' : 'it'} off so the ATEM can't broadcast by accident.${extra}`;
  await notify(msg, 'restream,destinations');
  return 'alerted';
}

// ---------- Emergency phone call (ntfy places the call to Ilan's verified number) ----------
// Calls once per service if (a) viewers see nothing: ATEM and OBS both off for 3+ minutes after Go Live, or
// (b) the church Mac has sent nothing for 5+ minutes during a service. ntfy allows 3 calls a day on this plan.
async function checkEmergency(env, ts) {
  const now = denverClock(ts), t = ts / 1000;
  const svc = SERVICES.find(x => x.day === now.day && now.min >= x.start - 10 + 3 && now.min < x.end && applies(x, ts));
  if (!svc) return 'not in a service';
  const series = await statusSeries('20m');
  const last = series[series.length - 1];
  let kind = null, msg = '';
  const pendKey = 'silent_' + denverDate(ts) + '_' + svc.key;
  if (!last || t - last.time > 300) {
    // Confirm silence on two consecutive minutes so one empty read from ntfy can't place a call.
    if (!(await env.STATE.get(pendKey))) { await env.STATE.put(pendKey, '1', { expirationTtl: 240 }); return 'silent, confirming'; }
    kind = last && last.j.live !== '1' ? 'notstarted' : 'silent';
    if (kind === 'notstarted') msg = `Abundant stream emergency. The ${svc.label} service has not gone live. Companion is running but did not start the stream.`; else msg = `Abundant stream emergency. The church Mac has sent no status for 5 minutes during the ${svc.label} service. It may be off, frozen or offline.`; }
  else {
    const recent = series.filter(x => x.time >= t - 210);
    if (recent.length >= 3 && recent.every(x => !atemOn(x.j) && !obsOn(x.j))) { kind = 'down'; msg = `Abundant stream emergency. The stream has been down for 3 minutes during the ${svc.label} service. Both the ATEM and OBS are off.`; }
  }
  if (!kind) return 'ok';
  const key = 'call_' + denverDate(ts) + '_' + svc.key;
  if (await env.STATE.get(key)) return 'already called';
  // Belt and braces (KV can lag by a minute): don't call twice for the same service.
  if ((await poll(ALERT_TOPIC, '3h')).some(m => (m.message || '').startsWith('📞') && (m.message || '').includes(svc.label))) return 'already called';
  await env.STATE.put(key, kind, { expirationTtl: 86400 });
  await notify('📞 ' + msg, 'rotating_light,emergency', { Call: 'yes', Priority: 'urgent' });
  return 'called';
}

// ---------- Service history: one summary per service, kept for the status page ----------
// During each service the worker notes YouTube's peak viewers every 5 minutes; 10 minutes after it ends, it
// writes a summary from Companion's minute-by-minute status reports.
async function trackService(env, ts) {
  const now = denverClock(ts);
  const svc = SERVICES.find(x => x.day === now.day && now.min >= x.start && now.min < x.end && applies(x, ts));
  if (!svc || now.min % 5 || !env.YOUTUBE_API_KEY) return 'nothing due';
  const yt = await youtubeStatus(env, ts).catch(() => null);
  const key = 'svc_' + denverDate(ts) + '_' + svc.key;
  const cur = JSON.parse(await env.STATE.get(key) || '{}');
  if (yt && yt.live) { cur.yt = true; if (yt.viewers != null) cur.peak = Math.max(cur.peak || 0, yt.viewers); }
  await env.STATE.put(key, JSON.stringify(cur), { expirationTtl: 2 * 86400 });
  return 'tracked';
}
async function writeHistory(env, ts) {
  const now = denverClock(ts);
  const svc = SERVICES.find(x => x.day === now.day && now.min === x.end + 10 && applies(x, ts));
  if (!svc) return 'nothing due';
  const date = denverDate(ts), dayStart = ts / 1000 - now.min * 60;
  const from = dayStart + (svc.start - 10) * 60, to = dayStart + svc.end * 60;
  const rows = (await statusSeries('3h')).filter(x => x.time >= from && x.time <= to && x.j.live === '1');
  const firstLive = rows.find(x => atemOn(x.j) || obsOn(x.j));
  const onTime = !!firstLive && firstLive.time <= dayStart + (svc.start + 2) * 60;
  const atemDown = rows.filter(x => !atemOn(x.j)).length, bothDown = rows.filter(x => !atemOn(x.j) && !obsOn(x.j)).length;
  const buffer = rows.reduce((mx, x) => Math.max(mx, parseFloat(x.j.atem_cache) || 0), 0);
  const recMissing = rows.filter(x => x.j.obs_rec === 'Stopped').length;
  const cur = JSON.parse(await env.STATE.get('svc_' + date + '_' + svc.key) || '{}');
  const alerts = (await poll(ALERT_TOPIC, '3h')).filter(m => m.time >= from && m.time <= to + 600 && /^⚠️|^📞/.test(m.message || '')).length;
  const entry = { date, label: svc.label, reports: rows.length, onTime, atemDownMin: atemDown, bothDownMin: bothDown, bufferPeak: Math.round(buffer), recordingGapMin: recMissing, youtube: !!cur.yt, peakViewers: cur.peak || null, alerts,
    ok: rows.length > 0 && onTime && bothDown === 0 && alerts === 0 };
  const hist = JSON.parse(await env.STATE.get('history') || '[]').filter(h => !(h.date === date && h.label === svc.label));
  hist.unshift(entry);
  await env.STATE.put('history', JSON.stringify(hist.slice(0, 20)));
  return 'written';
}

// Restart reminders: Ilan restarts the church Mac by hand before each service day. Companion starts with the
// Mac, so its uptime stands in for the Mac's. Reminds if the Mac hasn't restarted in the last 24 hours.
const RESTART_REMINDERS = [
  { day: 3, min: 9 * 60, msg: "🔄 Restart the church Mac before tonight's 6:30 service (it hasn't restarted in {up}). Apple menu → Restart, with \"Reopen windows\" unchecked." },
  { day: 6, min: 21 * 60, msg: "🔄 Restart the church Mac before Sunday's services (it hasn't restarted in {up}). Apple menu → Restart, with \"Reopen windows\" unchecked." },
  { day: 3, min: 21 * 60, only: '2026-11-25', msg: "🔄 Restart the church Mac before Thursday's 9:00 Thanksgiving service (it hasn't restarted in {up}). Apple menu → Restart, with \"Reopen windows\" unchecked." },
  { day: 5, min: 9 * 60, only: HOLIDAZZLE, msg: "🔄 Restart the church Mac before tonight's 7:00 Holidazzle service (it hasn't restarted in {up}). Apple menu → Restart, with \"Reopen windows\" unchecked." },
];
function upText(sec) { const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600); return d ? `${d} day${d > 1 ? 's' : ''}${h ? ' ' + h + ' h' : ''}` : `${h} h`; }
async function macUptime(ts) {
  const status = await poll(STATUS_TOPIC, '1h');
  for (const m of status.sort((a, b) => b.time - a.time)) {
    try { const j = JSON.parse(m.message); const up = Number(j.comp_up); if (!isNaN(up) && j.t) return up + (ts / 1000 - Number(j.t)); } catch {}
  }
  return null; // no report in the last hour: the dead man's switch already covers that
}
async function checkRestartReminder(ts) {
  const now = denverClock(ts);
  const r = RESTART_REMINDERS.find(x => x.day === now.day && x.min === now.min && applies(x, ts));
  if (!r) return 'nothing due';
  const up = await macUptime(ts);
  if (up === null || up < 24 * 3600) return 'ok';
  await notify(r.msg.replace('{up}', upText(up)), 'arrows_counterclockwise,restart');
  return 'reminded';
}

export default {
  // Runs every minute: renew the Restream sign-in when needed; heartbeat check every 5 minutes.
  async scheduled(event, env, ctx) {
    NTFY_AUTH = env.NTFY_TOKEN || null;
    const min = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    const jobs = [];
    if (env.STATE && env.RESTREAM_CLIENT_ID) jobs.push(refreshIfNeeded(env).then(() => checkDestinations(env, event.scheduledTime || Date.now())));
    jobs.push(checkRestartReminder(event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(checkYouTube(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(checkEmergency(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(trackService(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(writeHistory(env, event.scheduledTime || Date.now()));
    if (min % 5 === 0) jobs.push(checkHeartbeat(false).then(
      // Record the result hourly, or whenever it acted (saves KV writes: the free plan allows 1,000 a day).
      r => env.STATE && (min === 0 || r.action !== 'none') && env.STATE.put('hb_last', JSON.stringify({ at: new Date().toISOString(), ok: true, action: r.action })),
      e => env.STATE && env.STATE.put('hb_last', JSON.stringify({ at: new Date().toISOString(), ok: false, error: String(e && e.message || e) }))));
    ctx.waitUntil(Promise.allSettled(jobs));
  },
  // Visiting the worker's URL shows the current check without sending anything.
  async fetch(req, env, ctx) {
    NTFY_AUTH = env.NTFY_TOKEN || null;
    const path = new URL(req.url).pathname;
    if (path === '/restream/status') return restreamStatus(req, env, ctx);
    if (path === '/youtube/status') return youtubeRoute(req, env, ctx);
    if (path === '/history') return new Response(await env.STATE.get('history') || '[]', { headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
    if (path === '/youtube/test') {
      // One 1-unit call to confirm the key works: reads the channel's public name.
      if (!env.YOUTUBE_API_KEY) return Response.json({ configured: false });
      const h = new URL(req.url).searchParams.get('handle');
      if (h) { try { const j = await ytGet(env, 'channels?part=snippet&forHandle=' + encodeURIComponent(h)); return Response.json({ handle: h, found: (j.items || []).map(c => ({ id: c.id, title: c.snippet.title })) }); } catch (e) { return Response.json({ error: String(e.message || e) }); } }
      try { const j = await ytGet(env, 'channels?part=snippet&id=' + YT_CHANNEL); return Response.json({ configured: true, ok: true, channel: j.items && j.items[0] && j.items[0].snippet.title }); }
      catch (e) { return Response.json({ configured: true, ok: false, error: String(e.message || e) }); }
    }
    if (['/youtube/connect', '/youtube/callback', '/youtube/connected'].includes(path)) {
      try { return await youtubeAuthRoute(req, env, path); }
      catch (e) { return html('<h2>Error</h2><pre>' + esc(e.message || e) + '</pre>', 502); }
    }
    if (path.startsWith('/restream/')) {
      try { return await restreamRoute(req, env, path); }
      catch (e) { return html('<h2>Error</h2><pre>' + esc(e.message || e) + '</pre>', 502); }
    }
    if (path === '/ntfy-check') {
      // Three quick reads from ntfy to see whether Cloudflare can reach it reliably.
      const out = [];
      for (let i = 0; i < 3; i++) { const t0 = Date.now(); try { const r = await fetch(NTFY + STATUS_TOPIC + '/json?poll=1&since=5m', { headers: NTFY_AUTH ? { authorization: 'Bearer ' + NTFY_AUTH } : {}, signal: AbortSignal.timeout(8000) }); out.push(r.status + ' in ' + (Date.now() - t0) + ' ms'); } catch (e) { out.push(e.name + ' after ' + (Date.now() - t0) + ' ms'); } }
      if (new URL(req.url).searchParams.get('reserved') === '1') {
        // Confirms the worker's token may post to the (reserved) status topic. The text isn't JSON, so the status page ignores it.
        try { const r = await ntfyFetch(NTFY + STATUS_TOPIC, { method: 'POST', body: 'worker auth test' }); return Response.json({ reservedPost: r.status }); }
        catch (e) { return Response.json({ reservedPost: 'failed', error: String(e.message || e) }); }
      }
      const posts = [];
      for (let i = 0; i < 2; i++) { const t0 = Date.now(); try { const r = await fetch(NTFY + 'abundant-debug-x7q2', { method: 'POST', body: 'check', headers: NTFY_AUTH ? { authorization: 'Bearer ' + NTFY_AUTH } : {}, signal: AbortSignal.timeout(4000) }); posts.push(r.status + ' in ' + (Date.now() - t0) + ' ms ' + (r.status >= 400 ? (await r.text()).slice(0, 120) : '')); } catch (e) { posts.push(e.name + ' after ' + (Date.now() - t0) + ' ms'); } }
      return Response.json({ token: !!NTFY_AUTH, reads: out, posts, lastScheduledCheck: env.STATE ? JSON.parse(await env.STATE.get('hb_last') || 'null') : null });
    }
    try { return Response.json(await checkHeartbeat(true)); }
    catch (e) { return Response.json({ error: String(e) }, { status: 502 }); }
  },
};
