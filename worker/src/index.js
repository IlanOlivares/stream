// Abundant Stream cloud worker.
// Job 1: dead man's switch. Companion posts status to ntfy at least every 15 minutes.
// If nothing arrives for 20+ minutes, alert Ilan's phone once; when status resumes, say so.
// Stateless: it reads the alert topic to know whether it already sent the "down" alert.

const NTFY = 'https://ntfy.sh/';
const STATUS_TOPIC = 'abundant-status-m4p8w2';
const ALERT_TOPIC = 'abundant-stream-k7x2q9';
// Quiet log: Companion's routine "ready" and "service ended" messages go here (nobody's phone subscribes).
const LOG_TOPIC = 'abundant-log-k7x2q9';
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

// Every phone message carries its kind as the title, so the lock screen says what sort of message it is before the
// words: Needs you now (the only one that asks for action), Heads up, Resolved, Ready, On air, Service info, Report.
// The message text itself is unchanged; the dashboard and the tests read the text, not the title.
function kindOf(message, tags) {
  const m = String(message || ''), t = String(tags || '');
  if (/rotating_light|emergency/.test(t) || m.startsWith('📞')) return 'Needs you now';
  if (/summary|digest/.test(t) || /is over\b/.test(m)) return 'Report';
  if (m.startsWith('🟢') || m.startsWith('🔊')) return 'Resolved';
  if (m.startsWith('📝')) return 'Service info';
  if (m.startsWith('⏱')) return 'On air';
  if (m.startsWith('✅')) return 'Ready';
  return 'Heads up';
}
async function notify(message, tags, extra) {
  await ntfyFetch(NTFY + ALERT_TOPIC, { method: 'POST', body: message, headers: { Tags: tags, Title: kindOf(message, tags), ...(extra || {}) } });
}

// Timed checks run in a short window after their minute and are marked done only once they finish. A failed read
// (ntfy, Restream or YouTube hiccup) or a skipped minute is then retried on the next run instead of being lost.
const DONE = new Set();
async function dueOnce(env, id, nowMin, min, windowMin, fn) {
  if (nowMin < min || nowMin > min + windowMin) return 'nothing due';
  const key = 'done_' + id;
  if (DONE.has(key) || (env && env.STATE && await env.STATE.get(key))) return 'already done';
  const out = await fn(nowMin === min + windowMin); // fn(lastTry); a throw leaves it unmarked for the next minute
  DONE.add(key); if (DONE.size > 200) DONE.clear();
  if (env && env.STATE) await env.STATE.put(key, '1', { expirationTtl: 12 * 3600 });
  return out;
}

async function heartbeatState() {
  const now = Math.floor(Date.now() / 1000);
  const [status, alerts] = await Promise.all([poll(STATUS_TOPIC, '1h'), poll(ALERT_TOPIC)]);
  const last = status.reduce((t, m) => Math.max(t, m.time), 0);
  const silentFor = last ? now - last : null;
  const silent = !last || silentFor > SILENT_MIN * 60;
  const mine = alerts.filter(m => (m.tags || []).includes('heartbeat')).sort((a, b) => b.time - a.time)[0];
  const downSent = !!mine && (mine.tags || []).includes('down');
  return { now, last, silentFor, silent, mine, downSent, action: silent && !downSent ? 'down' : !silent && downSent ? 'up' : 'none' };
}
async function checkHeartbeat(dryRun) {
  // Before sending anything, read both topics a second time: one empty or partial answer from ntfy must not
  // produce a false "Mac is silent" (or a false "reporting again").
  let h = await heartbeatState();
  if (h.action !== 'none') { const again = await heartbeatState(); if (again.action !== h.action) h = { ...again, action: 'none' }; else h = again; }
  const { now, last, silentFor, silent, mine, downSent } = h;
  let action = h.action;
  if (action === 'down') {
    const since = last ? `since ${clock(last)} (${Math.round(silentFor / 60)} min)` : 'in the last hour';
    if (!dryRun) await notify(`⚠️ Church Mac is silent: no status from Companion ${since}. The Mac may be asleep, off or offline, or Companion is closed.`, 'heartbeat,down');
  } else if (action === 'up') {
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

// ---------- Live chat (YouTube + Facebook through Restream Chat) for the dashboard ----------
// The dashboard asks GET /chat about every 10 s during a service. The worker reads the stream's chat history from
// Restream (needs the chat.read permission) and returns only author, platform, text and time: Restream's sensitive
// embed link never leaves Restream. Cached 8 s so several open dashboards make one Restream call.
// ?last=1 reads the most recent finished stream instead (for testing outside services).
async function chatRoute(req, env, ctx) {
  const last = new URL(req.url).searchParams.get('last') === '1';
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'public, max-age=8' };
  const cache = caches.default, key = new Request(new URL('/chat' + (last ? '?last=1' : ''), req.url).toString());
  const hit = await cache.match(key); if (hit) return hit;
  let body;
  try { body = await readChat(env, last); } catch (e) { body = { ok: false, error: String(e.message || e).slice(0, 200) }; }
  body.t = Math.floor(Date.now() / 1000);
  const res = new Response(JSON.stringify(body), { headers: cors });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
async function readChat(env, last) {
  let ev = null;
  if (last) {
    for (const p of ['/v2/user/events/history?page=1&limit=5', '/v2/user/events/history']) {
      const r = await rsGet(env, p).catch(() => null);
      const list = r && r.status === 200 ? (Array.isArray(r.body) ? r.body : (r.body && (r.body.items || r.body.data || r.body.events)) || []) : [];
      if (list.length) { ev = list[0]; break; }
    }
    if (!ev) return { ok: false, error: 'no finished stream found' };
  } else {
    const r = await rsGet(env, '/v2/user/events/in-progress');
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream events HTTP ' + r.status);
    ev = r.body.find(e => e.isInstant) || r.body[0];
    if (!ev) return { ok: true, live: false, messages: [] };
  }
  const start = last ? 0 : Math.floor(Date.now() / 1000) - 3 * 3600;
  let path = '/v2/user/events/' + ev.id + '/chat/history?pageSize=1000&timestamp=' + start, out = [];
  for (let i = 0; i < 4 && path; i++) {
    const r = await rsGet(env, path);
    if (r.status === 401 || r.status === 403) return { ok: false, needsPermission: true, error: 'Restream said ' + r.status + ' (chat permission missing)' };
    if (r.status !== 200 || !r.body) throw new Error('Restream chat HTTP ' + r.status);
    out = out.concat(r.body.messages || []);
    path = r.body.nextPageToken ? '/v2/user/events/' + ev.id + '/chat/history?pageSize=1000&pageToken=' + encodeURIComponent(r.body.nextPageToken) : null;
  }
  const messages = out.filter(m => m && m.text).slice(-150).map(m => ({ t: Math.floor(Date.parse(m.timestamp) / 1000) || 0,
    platform: String(m.platform || ''), author: String(m.author || '').slice(0, 80), text: String(m.text).slice(0, 500) }));
  return { ok: true, live: !last, title: ev.title || '', messages };
}

// ---------- File transfers on the Mac Mini (HyperDeck copies and Subsplash uploads) ----------
// The Mac Mini's uploader (Desktop › Subsplash › _uploader) POSTs { job: 'pull'|'upload', state: 'running'|'done'|'failed',
// name, size, done, folder } here about every 2 minutes while a transfer runs, with the FILES_TOKEN secret that Ilan
// copied into Cloudflare. The worker keeps the latest of each job; the dashboard reads GET /files. A finished or failed
// transfer sends one message; a running one that stops reporting for 15 min sends one warning.
const FILE_JOBS = { pull: 'HyperDeck copy', upload: 'Subsplash upload' };
const FILES_STALL_MIN = 15;
function gb(n) { n = Number(n) || 0; return n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1e6)) + ' MB'; }
async function filesRoute(req, env) {
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (req.method === 'GET') return new Response(JSON.stringify({ now: Math.floor(Date.now() / 1000), ...JSON.parse(await env.STATE.get('files') || '{}') }), { headers: cors });
  if (req.method !== 'POST') return new Response('{"ok":false}', { status: 405, headers: cors });
  if (!env.FILES_TOKEN) return new Response('{"ok":false,"error":"FILES_TOKEN is not set in Cloudflare"}', { status: 503, headers: cors });
  if ((req.headers.get('authorization') || '') !== 'Bearer ' + env.FILES_TOKEN) return new Response('{"ok":false}', { status: 401, headers: cors });
  let b; try { b = await req.json(); } catch (e) { return new Response('{"ok":false,"error":"bad JSON"}', { status: 400, headers: cors }); }
  const out = await filesUpdate(env, b, Math.floor(Date.now() / 1000));
  return new Response(JSON.stringify(out), { status: out.ok ? 200 : 400, headers: cors });
}
async function filesUpdate(env, b, now) {
  if (!b || !FILE_JOBS[b.job] || !['running', 'done', 'failed'].includes(b.state)) return { ok: false, error: 'job or state missing' };
  const all = JSON.parse(await env.STATE.get('files') || '{}');
  const prev = all[b.job] || {};
  const name = String(b.name || '').slice(0, 160);
  const same = prev.name === name;
  const rec = { state: b.state, name, folder: String(b.folder || '').slice(0, 80), size: Math.max(0, Number(b.size) || 0),
    done: Math.max(0, Number(b.done) || 0), started: same && prev.started && prev.state === 'running' ? prev.started : (b.state === 'running' ? now : (same && prev.started) || now), at: now };
  if (b.state !== 'running') { rec.finished = now; rec.done = rec.size || rec.done; if (b.state === 'failed') rec.note = String(b.note || '').slice(0, 200); }
  const wasStalled = same && prev.stalled && prev.state === 'running';
  // Repeat reports of an already finished transfer are ignored, so a retry from the Mac never sends a second message.
  if (same && prev.state === b.state && b.state !== 'running') return { ok: true, repeat: true };
  all[b.job] = rec;
  // Remember which recordings are on the Mac Mini, by the day in their name (HyperDeck_YYMMDDHHMM_NNNN), for the cut points.
  const fd = b.job === 'pull' && b.state === 'done' && /^HyperDeck_(\d\d)(\d\d)(\d\d)\d{4}_/i.exec(name);
  if (fd) { const k = `rec_20${fd[1]}-${fd[2]}-${fd[3]}`, l = JSON.parse(await env.STATE.get(k) || '[]'); if (!l.some(x => x.name === name)) await env.STATE.put(k, JSON.stringify(l.concat([{ name, folder: rec.folder }]).slice(-8)), { expirationTtl: 400 * 86400 }); }
  await env.STATE.put('files', JSON.stringify(all));
  const where = rec.folder ? ` (${rec.folder})` : '';
  if (b.state === 'done') await notify(b.job === 'pull'
    ? `📥 HyperDeck copy finished: ${name}, ${gb(rec.size)}, is on the Mac Mini${where}.`
    : `☁️ Uploaded to Subsplash: ${name}, ${gb(rec.size)}. It's a draft until it's filled in and published, and ready for the YouTube upload too.`, 'files');
  else if (b.state === 'failed') await notify(`⚠️ ${FILE_JOBS[b.job]} failed: ${name}${rec.note ? '. ' + rec.note : ''}`, 'files,warning');
  else if (wasStalled) await notify(`✅ ${FILE_JOBS[b.job]} is reporting again: ${name}.`, 'files');
  return { ok: true };
}
// Did the day's HyperDeck copy arrive? The copier on the Mac Mini can only report a copy it managed to start, so when the
// Mac Mini can't reach the HyperDeck (Tailscale off, Mac asleep) nothing would say so. Half an hour after a copy is due
// (Sunday 3:00 pm, otherwise 10:00 pm) this sends one message if the worker has heard nothing about that day's recording.
// Which recording is due comes from the copier's own rules, mac/uploader/pulls.txt on the status page.
async function checkPull(env, ts) {
  const now = denverClock(ts), due = (now.day === 0 ? 15 : 22) * 60;
  if (now.min < due + 30 || now.min > due + 55 || !SERVICES.some(x => !x.replay)) return 'nothing due';
  const date = denverDate(ts);
  return dueOnce(env, 'pull_' + date, now.min, due + 30, 25, async () => {
    const r = await fetch('https://ilanolivares.github.io/stream/mac/uploader/pulls.txt'); if (!r.ok) throw new Error('pulls.txt HTTP ' + r.status);
    const rule = (await r.text()).split('\n').map(l => l.trim().split(/\s+/)).find(l => l[0] === date);
    const at = rule ? rule[1] : now.day === 3 ? '18:30' : now.day === 0 ? '10:45' : 'skip';
    if (at === 'skip') return 'no copy today';
    const p = JSON.parse(await env.STATE.get('files') || '{}').pull || {}, name = String(p.name || '');
    if (name.startsWith('HyperDeck_' + date.slice(2).replace(/-/g, '')) || name.includes(date)) return 'copy seen';
    const [h, m] = at.split(':').map(Number), day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][now.day], hm = n => `${(Math.floor(n / 60) + 11) % 12 + 1}:${String(n % 60).padStart(2, '0')} ${n < 720 ? 'am' : 'pm'}`;
    await notify(`⚠️ ${day}'s ${hm(h * 60 + m)} recording hasn't been copied to the Mac Mini. It was due at ${hm(due)}. Check that the Mac Mini is awake and connected to Tailscale; it keeps trying until ${now.day === 0 ? 'midnight' : '6:00 am'}.`, 'files,warning');
    return 'alerted';
  });
}
async function checkFilesStall(env, ts) {
  const raw = await env.STATE.get('files'); if (!raw) return 'nothing running';
  const all = JSON.parse(raw), now = Math.floor(ts / 1000); let changed = false;
  for (const job of Object.keys(FILE_JOBS)) {
    const r = all[job];
    if (!r || r.state !== 'running' || r.stalled || now - r.at < FILES_STALL_MIN * 60) continue;
    r.stalled = true; changed = true;
    await notify(`⚠️ ${FILE_JOBS[job]} stopped reporting: ${r.name} (last update ${Math.round((now - r.at) / 60)} min ago). The Mac Mini may be asleep or offline.`, 'files,warning');
  }
  if (changed) await env.STATE.put('files', JSON.stringify(all));
  return changed ? 'warned' : 'ok';
}

// ---------- Restream destination status ----------
// The status page asks GET /restream/status about once a minute. Answers are cached for 60 s.
async function platformNames(env) {
  const cached = await env.STATE.get('rs_platforms');
  if (cached) return JSON.parse(cached);
  const r = await fetch(RS_API + '/v2/platform/all');
  const list = r.ok ? await r.json() : [];
  const map = {}; (Array.isArray(list) ? list : []).forEach(p => { map[p.id] = p.name; });
  if (Object.keys(map).length) await env.STATE.put('rs_platforms', JSON.stringify(map), { expirationTtl: 7 * 86400 });
  return map;
}
// Restream's newer app chooses destinations per stream (event) instead of global on/off switches, and the
// old "enabled" flag no longer follows it. So: if a stream is in progress or set up as upcoming, a destination
// counts as on when that stream includes it; with no stream set up, fall back to the old flag.
// A stream in progress counts whatever it is. Otherwise only the reusable live stream counts (the one the
// ATEM feeds, no scheduled time); scheduled events such as Saturday's replay upload are ignored until they run.
async function readEvent(env) {
  // Both lists are asked for at once (faster); the stream in progress still wins, and the upcoming list only matters without one.
  const paths = ['/v2/user/events/in-progress', '/v2/user/events/upcoming'];
  const got = await Promise.all(paths.map(p => rsGet(env, p).catch(e => ({ status: 0, body: null, error: e }))));
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i], r = got[i];
    if (r.error) throw r.error;
    // An unreadable list is an error, not "no stream": callers retry instead of trusting the old on/off flags.
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream events HTTP ' + r.status);
    let list = r.body;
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
  const [r, names, ev] = await Promise.all([rsGet(env, '/v2/user/channel/all'), platformNames(env), readEvent(env)]);
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream channel list HTTP ' + r.status);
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
  try { const [rc, feed] = await Promise.all([readChannels(env, true), feedInfo(env).catch(() => null)]); body = { t: Math.floor(Date.now() / 1000), ok: true, channels: rc.channels, event: rc.event, feed }; }
  catch (e) { body = { t: Math.floor(Date.now() / 1000), ok: false, error: String(e.message || e).slice(0, 200) }; }
  const res = new Response(JSON.stringify(body), { headers: cors });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// ---------- Services: all times come from the shared schedule (schedule.json in the repo) ----------
// The worker reads https://ilanolivares.github.io/stream/schedule.json (cached 5 min; last good copy kept in KV;
// the usual week built into schedule.js if both are missing) and works out each day's checks from it.
import './schedule.js';
const S = globalThis.AbundantSchedule;
const PAGES = 'https://ilanolivares.github.io/stream/';
const WORKER_URL = 'https://abundant-stream.proud-base-a9ba.workers.dev';
let SCHED = null, SCHED_AT = 0;
async function loadSchedule(env) {
  if (SCHED && Date.now() - SCHED_AT < 5 * 60000) return SCHED;
  try {
    const r = await fetch(PAGES + 'schedule.json?m=' + Math.floor(Date.now() / 300000), { signal: AbortSignal.timeout(5000) });
    const j = r.ok ? await r.json() : null;
    if (S.valid(j)) {
      SCHED = j; SCHED_AT = Date.now();
      const txt = JSON.stringify(j);
      if (env.STATE && txt !== await env.STATE.get('sched_last')) await env.STATE.put('sched_last', txt);
      return j;
    }
  } catch {}
  try { const k = env.STATE && await env.STATE.get('sched_last'); if (k) { SCHED = JSON.parse(k); SCHED_AT = Date.now() - 4 * 60000; return SCHED; } } catch {}
  return S.FALLBACK;
}
// Today's checks, rebuilt from the schedule on every run (see plan()).
let SERVICES = [], YT_WINDOWS = [], YT_CHECKS = [], DEST_CHECKS = [], RESTART_REMINDERS = [], TODAY = [];
function denverDate(ts) { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts)); }
// Every check below is built for today's date only, so "applies" is always true; kept so each check reads the same.
function applies() { return true; }
// Build today's checks from the schedule (runbook master timeline: Check = T-30, Go = T-10, Live Check, End,
// KTSM off after the 9:00, everything off 10 minutes after the day's last service).
const YT = c => /youtube/i.test(c.platform);
const FB = c => /^facebook$/i.test(c.platform);
const SUB = c => /subsplash/i.test(c.name);
const KTSM = c => /ktsm/i.test(c.name);
function plan(ts) {
  const date = denverDate(ts), day = S.weekday(date), sched = SCHED || S.FALLBACK;
  TODAY = S.servicesOn(sched, date);
  const live = TODAY.filter(s => !s.replay);
  SERVICES = live.map(s => ({ day, start: s.start, end: s.end, label: s.short, key: s.key, spanish: s.spanish, ktsm: s.ktsm, ktsmAt: s.ktsmAt, last: s.last, liveCheck: s.liveCheck, full: s.label }));
  YT_WINDOWS = TODAY.map(s => [day, s.start - 10, s.end]);
  YT_CHECKS = TODAY.map(s => ({ day, min: (s.replay ? s.start : s.liveCheck) + 2, label: s.replay ? s.short + ' replay' : s.short }));
  DEST_CHECKS = [];
  for (const s of live) {
    const on = { YouTube: YT, Facebook: FB, Subsplash: SUB };
    if (s.ktsm) on.KTSM = KTSM;
    // KTSM on a later service: the worker adds it between services (ktsmAt until the minute before Go Live), so the
    // T-30 reminder leaves it out; the live check at service time still expects it.
    const pre = s.ktsmAt ? { YouTube: YT, Facebook: FB, Subsplash: SUB } : on;
    if (s.ktsmAt) DEST_CHECKS.push({ day, min: s.ktsmAt, until: s.start - 11, alertAt: s.start - 11, label: s.short, add: { KTSM } });
    DEST_CHECKS.push({ day, min: s.start - 30, label: s.short, pre: S.clock(s.start - 10), on: pre });
    DEST_CHECKS.push({ day, min: s.liveCheck, label: s.short, on });
    if (s.ktsm && !s.last) DEST_CHECKS.push({ day, min: s.end + 2, alertAt: s.end + 5, until: s.end + 9, label: s.short, off: { KTSM }, remove: 'listed' });
    if (s.last) DEST_CHECKS.push({ day, min: s.end + 10, until: s.end + 20, label: s.oneOff ? s.label : S.DAY_NAMES[day], off: { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM }, remove: 'all' });
  }
  const r = S.restartReminder(sched, date);
  RESTART_REMINDERS = r ? [{ day, min: r.min, msg: '🔄 Restart the church Mac before ' + (r.when === 'tonight' ? "tonight's " + S.clock(r.service.start) + ' service'
    : r.service.day === 0 ? "Sunday's services" : "tomorrow's " + S.clock(r.service.start) + ' service') + ' (it hasn\'t restarted in {up}). Apple menu → Restart, with "Reopen windows" unchecked.' }] : [];
}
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
    if (v && v.snippet.liveBroadcastContent === 'live') { const d = v.liveStreamingDetails || {}; return { configured: true, inWindow: true, live: true, id: saved.id, title: v.snippet.title, since: d.actualStartTime, viewers: d.concurrentViewers ? Number(d.concurrentViewers) : null, health: await ytHealth(env, 'en').catch(() => null) }; }
    await env.STATE.delete('yt_live');
  }
  // Signed in: one 1-unit liveBroadcasts call instead of the 100-unit search.
  if (await env.STATE.get('yt_tok_en')) {
    const b = await ytApi(env, 'en', 'GET', 'liveBroadcasts?part=id,snippet&broadcastStatus=active&broadcastType=all&maxResults=1').catch(() => null);
    const it = b && (b.items || [])[0];
    if (b) {
      if (!it) return { configured: true, inWindow: true, live: false };
      await env.STATE.put('yt_live', JSON.stringify({ id: it.id, at: t }), { expirationTtl: 6 * 3600 });
      return { configured: true, inWindow: true, live: true, id: it.id, title: it.snippet.title };
    }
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
  const link = (row && row.spanish) || await env.STATE.get('es_link_' + denverDate(ts) + '_' + svc.key);
  const m = link && String(link).match(/(?:live\/|v=|youtu\.be\/)([\w-]{11})/);
  if (!m) return { configured: true, inWindow: true, live: false, noLink: true };
  const j = await ytGet(env, 'videos?part=snippet,liveStreamingDetails&id=' + m[1]);
  const v = (j.items || [])[0], d = (v && v.liveStreamingDetails) || {};
  const isLive = !!v && v.snippet.liveBroadcastContent === 'live';
  return { configured: true, inWindow: true, id: m[1], live: isLive, ended: !!d.actualEndTime, viewers: d.concurrentViewers ? Number(d.concurrentViewers) : null, health: isLive ? await ytHealth(env, 'es').catch(() => null) : null };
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
        if (ch === 'es') {
          // The same lookup the Spanish event uses: the last finished broadcast and the stream key it was bound to.
          const b = await ytApi(env, 'es', 'GET', 'liveBroadcasts?part=snippet,contentDetails&broadcastStatus=completed&broadcastType=all&maxResults=1');
          const last = (b.items || [])[0];
          check = last ? 'last broadcast “' + esc(last.snippet.title) + '”' : 'no finished broadcasts found';
          const sid = await esStreamId(env, last);
          const st = sid ? await ytApi(env, 'es', 'GET', 'liveStreams?part=snippet,contentDetails&id=' + sid).catch(e => ({ err: String(e.message || e).slice(0, 100) })) : null;
          const it = st && (st.items || [])[0];
          check += '. New Spanish events will use ' + (it ? '“' + esc(it.snippet.title) + '”' + (it.contentDetails && it.contentDetails.isReusable === false ? ' (single-use!)' : ', a reusable key') : sid ? 'stream ' + esc(sid) + (st && st.err ? ' (' + esc(st.err) + ')' : '') : 'no stream key (none found)');
        }
        else { await ytApi(env, 'en', 'GET', 'channels?part=id&mine=true'); check = 'sign-in works'; }
      } catch (e) { check = 'error: ' + esc(e.message); }
      rows.push(`<li>${YT_CH[ch]}: “${esc(t.title)}”, connected ${esc(t.at.slice(0, 10))}. ${check}</li>`);
    }
    return html('<h2>YouTube connections</h2><ul>' + rows.join('') + '</ul>');
  }
  return html('<h2>Not found</h2>', 404);
}

// Two minutes after each Live Check: alert if YouTube still isn't showing the stream.
async function checkYouTube(env, ts) {
  const now = denverClock(ts);
  const c = YT_CHECKS.find(x => x.day === now.day && now.min >= x.min && now.min <= x.min + 3 && applies(x, ts));
  if (!c || !env.YOUTUBE_API_KEY) return 'nothing due';
  return dueOnce(env, 'yt_' + denverDate(ts) + '_' + c.min, now.min, c.min, 3, lastTry => youTubeLiveCheck(env, ts, c, lastTry));
}
async function youTubeLiveCheck(env, ts, c, lastTry) {
  const svc = SERVICES.find(x => x.label === c.label);
  if (svc && svc.spanish) {
    const es = await spanishStatus(env, ts).catch(() => null);
    if (es && es.inWindow && !es.live && !es.noLink) await notify(`⚠️ ${c.label}: the Spanish YouTube stream isn't live yet. Check the Spanish Mac's OBS and the Spanish YouTube event (Auto-start on).`, 'youtube,warning');
  }
  let st;
  try { st = await youtubeStatus(env, ts, true); } catch (e) { if (!lastTry) throw e; await notify(`⚠️ ${c.label}: couldn't check YouTube (${String(e.message || e).slice(0, 80)}). Streaming is not affected.`, 'youtube,warning'); return 'error'; }
  if (st.live) return 'live';
  await notify(`⚠️ ${c.label}: YouTube isn't showing the stream yet. The encoders may be fine; check Restream's YouTube destination and the channel's live page.`, 'youtube,warning');
  return 'alerted';
}

// ---------- Restream destination checks (alerts only when something is wrong) ----------
// The checks themselves are built each run by plan() from the shared schedule.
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
  // A turn-on step wins over a reminder whose window it overlaps.
  const due = DEST_CHECKS.filter(c => c.day === now.day && now.min >= c.min && now.min <= (c.until || c.min + 3) && applies(c, ts));
  const check = due.find(c => c.add) || due[0];
  if (!check || !(await env.STATE.get('restream_tokens'))) return 'nothing due';
  // "Should be on" checks run once, retried for 3 minutes if Restream can't be read. Turn-off checks keep their own window.
  if (check.add) return destAddRun(env, now, check);
  if (!check.remove) return dueOnce(env, 'dest_' + denverDate(ts) + '_' + check.min, now.min, check.min, 3, () => destCheckRun(env, ts, now, check));
  return destCheckRun(env, ts, now, check);
}
// Before a later KTSM service: add KTSM to the reusable live stream once the earlier service's stream has stopped.
// Quiet retries; one ✅ when it's on, one ⚠️ at the last try (the minute before Go Live) if it still isn't.
async function addDestinations(env, check) {
  const ev = await readEvent(env);
  if (!ev) return { added: [], failed: 'no reusable stream found in Restream' };
  if (ev.live) return { added: [], wait: true };
  const [r, names] = await Promise.all([rsGet(env, '/v2/user/channel/all'), platformNames(env)]);
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream channel list HTTP ' + r.status);
  const t = await accessToken(env), added = [];
  for (const [name, match] of Object.entries(check.add)) {
    const c = r.body.find(x => match({ name: x.displayName, platform: names[x.streamingPlatformId] || '' }));
    if (!c) return { added, failed: name + ' not found in Restream' };
    if (ev.ids.has(String(c.id))) { added.push(name); continue; }
    const res = await fetch(RS_API + '/v2/user/events/' + ev.id + '/destinations', { method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ channelId: c.id }) });
    if (res.status === 201 || res.status === 200 || res.status === 409) added.push(name);
    else return { added, failed: 'Restream said ' + res.status + ' ' + (await res.text()).slice(0, 120) };
  }
  return { added };
}
async function destAddRun(env, now, check) {
  const names = Object.keys(check.add);
  const offNow = () => readChannels(env).then(ch => names.filter(n => !ch.some(c => check.add[n](c) && c.enabled)));
  if (!(await offNow()).length) return 'ok';
  const res = await addDestinations(env, check).catch(e => ({ added: [], failed: String(e.message || e) }));
  const still = await offNow();
  if (!still.length) { await notify(`✅ Turned ${names.join(', ')} on in Restream for ${check.label}.`, 'restream,destinations'); return 'added'; }
  if (now.min !== check.alertAt) return res.wait ? 'waiting for the earlier stream to stop' : 'retrying';
  const why = res.wait ? 'the earlier service is still streaming, so turning it on now would send that service too'
    : res.failed ? 'I couldn\'t turn it on: ' + res.failed : 'it still shows as off';
  await notify(`⚠️ ${check.label}: ${still.join(', ')} is off in Restream (${why}). Turn it on before Go Live at ${S.clock(check.alertAt + 1)}, once the earlier stream has stopped.`, 'restream,destinations');
  return 'alerted';
}
async function destCheckRun(env, ts, now, check) {
  let problems = destProblems(check, await readChannels(env));
  let extra = '';
  if (!problems.length) return 'ok';
  if (check.remove) {
    // An extension is already pending for this turn-off: checkDeferred does it (and sends the one ✅) once the stream stops.
    const pend = JSON.parse(await env.STATE.get('deferred_off') || 'null');
    if (pend && pend.label === check.label && pend.date === denverDate(ts)) return 'deferred (service extended)';
    // Service extended with Companion's Extend button (still live past its end): hand the turn-off to
    // checkDeferred, which runs it once the stream has stopped.
    const latest = await latestStatus();
    if (latest && latest.j.live === '1' && Date.now() / 1000 - latest.time < 300) {
      if (!(await env.STATE.get('deferred_off'))) await env.STATE.put('deferred_off', JSON.stringify({ label: check.label, remove: check.remove, off: Object.keys(check.off), date: denverDate(ts), at: Math.floor(ts / 1000) }), { expirationTtl: 6 * 3600 });
      return 'deferred (service extended)';
    }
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
function destName(c) {
  const n = c.name || '';
  if (/youtube/i.test(c.platform) || /youtube/i.test(n)) return 'YouTube';
  if (/facebook post/i.test(n)) return 'Facebook Post';
  if (/^facebook/i.test(c.platform)) return 'Facebook';
  if (/subsplash/i.test(n)) return 'Church App';
  if (/ktsm/i.test(n)) return 'KTSM';
  return n || c.platform;
}
async function trackService(env, ts) {
  const now = denverClock(ts);
  const svc = SERVICES.find(x => x.day === now.day && now.min >= x.start - 10 && now.min < x.end && applies(x, ts));
  if (!svc || now.min % 5 || !env.YOUTUBE_API_KEY) return 'nothing due';
  const yt = await youtubeStatus(env, ts).catch(() => null);
  const key = 'svc_' + denverDate(ts) + '_' + svc.key;
  const cur = JSON.parse(await env.STATE.get(key) || '{}');
  if (yt && yt.live) { cur.yt = true; if (yt.viewers != null) cur.peak = Math.max(cur.peak || 0, yt.viewers); }
  // One viewer sample every 5 minutes (minute of the day, viewers), kept for the service record. Same write as before.
  try { if (yt && yt.live && yt.viewers != null) { cur.v = (cur.v || []).concat([[now.min, yt.viewers]]).slice(-60); } } catch {}
  // Which destinations Restream had on, noted when it changes ([minute of the day, names]), so the dashboard can draw
  // when each one really joined and left. destsTo is the last minute it was checked.
  try {
    const on = (await readChannels(env)).filter(c => c.enabled).map(destName).filter((x, i, l) => l.indexOf(x) === i).sort(), l = cur.d || [];
    if (!l.length || l[l.length - 1][1].join() !== on.join()) cur.d = l.concat([[now.min, on]]).slice(-40);
    cur.dt = now.min;
  } catch {}
  await env.STATE.put(key, JSON.stringify(cur), { expirationTtl: 2 * 86400 });
  return 'tracked';
}
// The HyperDeck's recordings as the reports saw them, [lo, hi, end]: it started after lo and by hi (epoch seconds; lo is
// null when it was already recording in the first report), so a moment in the service can be found in the file.
function hdRuns(series, to) {
  const out = []; let last = null, on = false;
  for (const x of series) {
    if (x.time > to || x.j.hd_status === undefined) continue;
    const rec = /^record/i.test(x.j.hd_status || '');
    if (rec && !on) out.push([last, Math.round(x.time), null]); else if (!rec && on) out[out.length - 1][2] = Math.round(x.time);
    on = rec; last = Math.round(x.time);
  }
  return out;
}
async function writeHistory(env, ts) {
  const now = denverClock(ts);
  // 10 minutes after the scheduled end, or later if the service was extended (Companion still live): written
  // once, as soon as Companion reports the stream stopped (up to 90 minutes after the scheduled end).
  const due = SERVICES.filter(x => x.day === now.day && now.min >= x.end + 10 && now.min <= x.end + 90 && applies(x, ts)).sort((a, b) => a.start - b.start);
  if (!due.length) return 'nothing due';
  const date = denverDate(ts), dayStart = ts / 1000 - now.min * 60;
  let svc = null;
  for (const x of due) if (!await env.STATE.get('hw_' + date + '_' + x.key)) { svc = x; break; }
  if (!svc) return 'already written';
  const flag = 'hw_' + date + '_' + svc.key;
  // Services can run back to back (Dec 20: 15 minutes apart). Once the next one is due on air, a live stream is that
  // service's, not this one running long, so this one is written instead of waiting until its window passes.
  const next = SERVICES.filter(x => x.day === now.day && x.start > svc.start && applies(x, ts)).sort((a, b) => a.start - b.start)[0];
  const nextLive = next ? dayStart + (next.start - 10) * 60 : Infinity;
  const latest = await latestStatus();
  if (latest && latest.j.live === '1' && ts / 1000 < nextLive) return 'still live (extended)';
  const from = dayStart + (svc.start - 10) * 60, to = Math.max(dayStart + svc.end * 60, Math.min(ts / 1000, nextLive, (latest && Number(latest.j.end_until)) || 0));
  const series = await statusSeries('4h'), rows = series.filter(x => x.time >= from && x.time <= to && x.j.live === '1');
  const firstLive = rows.find(x => atemOn(x.j) || obsOn(x.j));
  const onTime = !!firstLive && firstLive.time <= dayStart + (svc.start + 2) * 60;
  const atemDown = rows.filter(x => !atemOn(x.j)).length, bothDown = rows.filter(x => !atemOn(x.j) && !obsOn(x.j)).length;
  const buffer = rows.reduce((mx, x) => Math.max(mx, parseFloat(x.j.atem_cache) || 0), 0);
  const recMissing = rows.filter(x => x.j.obs_rec === 'Stopped').length;
  const cur = JSON.parse(await env.STATE.get('svc_' + date + '_' + svc.key) || '{}');
  const alerts = (await poll(ALERT_TOPIC, '4h')).filter(m => m.time >= from && m.time <= to + 600 && /^⚠️|^📞|^🔇/.test(m.message || '')).length;
  const feedLog = JSON.parse(await env.STATE.get('feed_log') || '[]').filter(e => e.date === date && e.key === svc.key);
  const switches = feedLog.filter(e => e.from === 'primary' && e.to === 'backup').length + feedLog.filter(e => e.from === 'none' && e.to === 'backup' && e.t < from + 15 * 60).length;
  let backupMin = 0, onSince = null;
  for (const e of feedLog) { if (e.to === 'backup') onSince = e.t; else if (onSince !== null) { backupMin += Math.round((Math.min(e.t, to) - onSince) / 60); onSince = null; } }
  if (onSince !== null) backupMin += Math.round((to - onSince) / 60);
  const entry = { date, key: svc.key, label: svc.label, backupMin, reports: rows.length, onTime, atemDownMin: atemDown, bothDownMin: bothDown, bufferPeak: Math.round(buffer), recordingGapMin: recMissing, youtube: !!cur.yt, peakViewers: cur.peak || null, alerts, switches,
    ok: rows.length > 0 && onTime && bothDown === 0 && alerts === 0 };
  const hist = JSON.parse(await env.STATE.get('history') || '[]').filter(h => !(h.date === date && h.label === svc.label));
  hist.unshift(entry);
  await env.STATE.put('history', JSON.stringify(hist.slice(0, 200)));
  await env.STATE.put(flag, '1', { expirationTtl: 2 * 86400 });
  // The service record: the minute-by-minute reports the summary above was boiled down from, kept so the dashboard
  // can draw the service as lines over time (GET /log?date=&key=). One write per service; never blocks the summary.
  try {
    const tl = rows.map(x => [Math.round((x.time - from) / 60), atemOn(x.j) ? 1 : 0, obsOn(x.j) ? 1 : 0, x.j.obs_rec && x.j.obs_rec !== 'Stopped' ? 1 : 0,
      /^record/i.test(x.j.hd_status || '') ? 1 : 0, x.j.spanish && x.j.spanish !== 'Off-Air' ? 1 : 0, Math.round((parseFloat(x.j.kbps) || 0) / 100) / 10]);
    await env.STATE.put('log_' + date + '_' + svc.key, JSON.stringify({ date, key: svc.key, label: svc.label, from: Math.round(from), to: Math.round(to), start: svc.start, end: svc.end,
      rows: tl, feed: feedLog.map(e => ({ t: e.t, from: e.from, to: e.to })), viewers: cur.v || [], dests: cur.d || [], destsTo: cur.dt || null, hdRuns: hdRuns(series, to), entry }), { expirationTtl: 400 * 86400 });
  } catch {}
  await notify(summaryText(entry, feedLog), 'summary', { Priority: 'low' }).catch(() => {});
  return 'written';
}

// Restart reminders: Ilan restarts the church Mac by hand before each service day. Companion starts with the
// Mac, so its uptime stands in for the Mac's. Reminds if the Mac hasn't restarted in the last 24 hours.
function upText(sec) { const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600); return d ? `${d} day${d > 1 ? 's' : ''}${h ? ' ' + h + ' h' : ''}` : `${h} h`; }
async function macUptime(ts) {
  const status = await poll(STATUS_TOPIC, '1h');
  for (const m of status.sort((a, b) => b.time - a.time)) {
    try { const j = JSON.parse(m.message); const up = Number(j.comp_up); if (!isNaN(up) && j.t) return up + (ts / 1000 - Number(j.t)); } catch {}
  }
  return null; // no report in the last hour: the dead man's switch already covers that
}
async function checkRestartReminder(env, ts) {
  const now = denverClock(ts);
  const r = RESTART_REMINDERS.find(x => x.day === now.day && now.min >= x.min && now.min <= x.min + 30 && applies(x, ts));
  if (!r) return 'nothing due';
  return dueOnce(env, 'restart_' + denverDate(ts) + '_' + r.min, now.min, r.min, 30, async () => {
    const up = await macUptime(ts);
    if (up === null || up < 24 * 3600) return 'ok';
    await notify(r.msg.replace('{up}', upText(up)), 'arrows_counterclockwise,restart');
    return 'reminded';
  });
}

// ---------- Which feed is Restream using: the ATEM (primary) or the OBS backup? ----------
// Both stream into Restream's fallback ingest at the same time with different keys. Restream uses the primary
// while it's there, switches to the backup if the primary drops, and stays on the backup until the backup
// disconnects (runbook, Restream). Restream's API doesn't say which feed is on air, so the worker follows the same
// rules using Companion's reports (status topic: every minute during services, and at once when the ATEM's or
// OBS's stream starts or stops). State is kept in KV only when it changes.
function feedStep(state, a, o) {
  if (state === 'none') return a ? 'primary' : o ? 'backup' : 'none';
  if (state === 'primary') return a ? 'primary' : o ? 'backup' : 'none';
  if (state === 'backup') return o ? 'backup' : a ? 'primary' : 'none';
  return 'none';
}
async function checkFeed(env, ts) {
  const now = denverClock(ts), date = denverDate(ts), t = Math.floor(ts / 1000);
  const svc = SERVICES.find(x => now.min >= x.start - 12 && now.min <= x.end + 3);
  if (!svc) return 'not in a service';
  const dayStart = Math.floor(t / 60) * 60 - now.min * 60;
  let st = JSON.parse(await env.STATE.get('feed') || 'null');
  if (!st || st.date !== date || st.key !== svc.key) st = { date, key: svc.key, label: svc.label, state: 'none', since: dayStart + (svc.start - 12) * 60, atemBackSent: false };
  const series = (await statusSeries('15m')).filter(x => x.time > st.since);
  const log = [];
  let changed = false;
  for (const x of series) {
    const a = atemOn(x.j), o = obsOn(x.j), next = feedStep(st.state, a, o);
    const inService = x.time < dayStart + svc.end * 60; // End stops OBS, then the ATEM: changes after that stay quiet
    if (next !== st.state) {
      const prev = st.state;
      st.state = next; st.since = st.at = x.time; st.atemBackSent = false; changed = true;
      log.push({ t: x.time, from: prev, to: next });
      if (!inService) continue;
      const when = clock(x.time);
      if (prev === 'primary' && next === 'backup') await notify(`⚠️ ${svc.label}: Restream switched to the OBS backup at ${when}. The ATEM stopped sending; viewers are still watching through OBS.`, 'feed,backup');
      else if (prev === 'none' && next === 'backup') await notify(`⚠️ ${svc.label}: Restream started on the OBS backup because OBS connected before the ATEM. It stays on OBS until OBS's stream stops. When the ATEM is streaming, press Return to ATEM in Companion.`, 'feed,backup');
      else if (prev === 'backup' && next === 'primary') await notify(`🟢 ${svc.label}: Restream is back on the ATEM (primary) since ${when}.`, 'feed,primary');
    } else if (st.state === 'backup' && a && !st.atemBackSent && inService) {
      st.atemBackSent = true; st.since = x.time; changed = true;
      await notify(`ℹ️ ${svc.label}: the ATEM is streaming again, but Restream stays on the OBS backup until OBS's stream restarts. To go back to the ATEM, press Return to ATEM in Companion (OBS's stream restarts in about 5 seconds). Viewers are fine on OBS meanwhile.`, 'feed,info');
    }
  }
  if (!changed) return st.state;
  await env.STATE.put('feed', JSON.stringify(st), { expirationTtl: 3 * 86400 });
  if (log.length) {
    const all = JSON.parse(await env.STATE.get('feed_log') || '[]').filter(e => e.date === date);
    for (const e of log) all.push({ date, key: svc.key, label: svc.label, ...e });
    await env.STATE.put('feed_log', JSON.stringify(all.slice(-40)), { expirationTtl: 3 * 86400 });
  }
  return st.state;
}
async function feedInfo(env) {
  const st = JSON.parse(await env.STATE.get('feed') || 'null');
  const log = JSON.parse(await env.STATE.get('feed_log') || '[]');
  return { state: st ? st.state : 'none', service: st ? st.label : null, since: st ? st.at || st.since : null, date: st ? st.date : null, log }; // at = when viewers moved; since also moves on when the ATEM returns
}

// ---------- Did Companion run its Health Check? (catches a Companion schedule that doesn't match schedule.json) ----------
// Five minutes after each Health Check time, look for Companion's "✅ Sun 9:00 ready" (or ⚠️) message naming the service.
async function checkHealthArrived(env, ts) {
  const now = denverClock(ts);
  const svc = SERVICES.find(x => now.min >= x.start - 25 && now.min <= x.start - 22);
  if (!svc) return 'nothing due';
  return dueOnce(env, 'health_' + denverDate(ts) + '_' + svc.key, now.min, svc.start - 25, 3, () => healthArrivedRun(env, ts, now, svc));
}
async function healthArrivedRun(env, ts, now, svc) {
  // Companion's message can land on either topic; both reads must succeed before saying it's missing.
  const from = ts / 1000 - (now.min - (svc.start - 33)) * 60;
  const msgs = (await poll(ALERT_TOPIC, '20m')).concat(await poll(LOG_TOPIC, '20m'));
  if (msgs.some(m => m.time >= from && (m.message || '').includes(svc.label))) return 'arrived';
  await notify(`⚠️ ${svc.label}: Companion didn't send its Health Check at ${S.clock(svc.start - 30)}. Its triggers may not match the shared schedule, the service's collection may be off, or Companion isn't running. Go Live is due at ${S.clock(svc.start - 10)}.`, 'companion,warning');
  return 'missing';
}

// ---------- Post-service summary to the phone (written with the service history entry) ----------
function summaryText(e, feedLog) {
  const parts = [];
  parts.push(e.reports ? (e.onTime ? 'live on time' : 'started late') : 'no live reports from Companion');
  if (e.bothDownMin) parts.push(`viewers saw nothing for about ${e.bothDownMin} min`);
  if (e.backupMin || e.switches) parts.push(`on the OBS backup for about ${Math.max(e.backupMin || 0, 1)} min` + (e.switches ? ` (${e.switches} switch${e.switches > 1 ? 'es' : ''})` : ''));
  else if (!e.bothDownMin) parts.push('ATEM the whole time');
  if (e.recordingGapMin) parts.push(`OBS not recording for ${e.recordingGapMin} min`);
  if (e.peakViewers) parts.push(`${e.peakViewers} peak viewers on YouTube`);
  parts.push(e.alerts ? `${e.alerts} alert${e.alerts > 1 ? 's' : ''}` : 'no alerts');
  return `📋 ${e.label} summary: ${parts.join(', ')}.`;
}

// ---------- Spanish YouTube event: created automatically on the Abundant Español channel ----------
// For each service with Spanish, the worker makes sure one upcoming broadcast exists: title from prep.json (the
// message title) or a placeholder until it's known, scheduled at the service start, Auto-start and Auto-stop on,
// bound to the same reusable stream key as the last broadcast. Created at noon the day before (or on request from
// /youtube/spanish?create=1 during a setup run); the title is synced whenever prep.json has the message title.
const ES_TITLE = t => t ? `${t} | Traducción en Español | Abundant Church` : 'Servicio en Español | Abundant Church';
function utcIso(date, min) {
  // Mountain time → UTC ISO (handles daylight time by asking Intl for the offset on that date).
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), Math.floor(min / 60), min % 60);
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(guess));
  const local = (parseInt(p.find(x => x.type === 'hour').value, 10) % 24) * 60 + parseInt(p.find(x => x.type === 'minute').value, 10);
  let diff = local - min; if (diff > 720) diff -= 1440; if (diff < -720) diff += 1440;
  return new Date(guess - diff * 60000).toISOString().replace('.000', '');
}
let ENV_REF = null;
// prep.json (setup status Claude keeps) with the church's form submissions laid on top: a submission for a day
// fills the title and outline of every live service that day, and Wednesday's also titles the Saturday replay.
async function prepJson() {
  const base = await fetch(PAGES + 'prep.json?t=' + Date.now(), { signal: AbortSignal.timeout(6000) }).then(r => r.json()).catch(() => null);
  const subs = ENV_REF && ENV_REF.STATE ? JSON.parse(await ENV_REF.STATE.get('prep_sub') || '{}') : {};
  return mergePrep(base, subs);
}
function mergePrep(base, subs) {
  const out = base ? JSON.parse(JSON.stringify(base)) : { services: [] };
  out.services = out.services || [];
  const sched = SCHED || S.FALLBACK;
  const put = (date, svc, sub, replay) => {
    let row = out.services.find(x => x.key === svc.key && x.date === date);
    if (!row) { row = { date, service: svc.label, key: svc.key, subsplash: 'Not set', links: 'Not set', restream: 'Not set' }; out.services.push(row); }
    row.title = sub.title;
    if (!replay) { if (sub.outline) row.outline = sub.outline; if (sub.description) row.description = sub.description; if (sub.kind) row.kind = sub.kind; if (sub.build) row.outlineToBuild = WORKER_URL + '/prep/outline?date=' + date; if (sub.file) row.notesFile = WORKER_URL + '/prep/file?id=' + sub.file; }
    if (!row.status || /needs info/i.test(row.status)) row.status = replay ? 'Needs upload' : 'Info in';
    row.submitted = sub.at;
    const st = sub.setup || {};
    if (!replay) {
      for (const k of ['subsplash', 'links', 'restream']) if (st[k]) row[k] = 'Done';
      if (st.subsplash && st.links && st.restream && (!sub.build || sub.outline)) row.status = 'Ready';
      else if (st.subsplash || st.links || st.restream) row.status = 'Setting up';
    }
  };
  for (const [date, sub] of Object.entries(subs || {})) {
    for (const svc of S.servicesOn(sched, date)) if (!svc.replay) put(date, svc, sub, false);
    // Saturday's replay is the midweek service (Wednesday, or Thursday on holiday weeks): give it that service's title.
    if (midweek(sched, date)) for (let d = 1; d <= 3; d++) {
      const later = S.addDays(date, d), rp = S.servicesOn(sched, later).filter(x => x.replay);
      if (rp.length) { rp.forEach(x => put(later, x, sub, true)); break; }
    }
  }
  out.services.sort((a, b) => a.date.localeCompare(b.date) || String(a.key).localeCompare(String(b.key)));
  return out;
}

// ---------- Subsplash fill-in notes: remember each newly published outline ----------
// Subsplash has no public list of a church's notes, but /pages/latest returns the newest published one. Checked
// every 5 minutes (and when the form opens), each new page is kept, so the form can offer recent outlines.
const NOTES_APP = 'SQZWT7';
async function latestNote() {
  const r = await fetch('https://notes.subsplash.com/fill-in/api/pages/latest?appKey=' + NOTES_APP, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('notes ' + r.status);
  const p = (await r.json()).page;
  return p && p.hid ? { hid: p.hid, title: String(p.title || '').trim(), publish: p.publish || p.created, url: 'https://notes.subsplash.com/fill-in/view?page=' + p.hid } : null;
}
async function knownNotes(env, refresh) {
  let list = JSON.parse(await env.STATE.get('notes_seen') || '[]');
  if (refresh) {
    const n = await latestNote().catch(() => null);
    if (n && !list.some(x => x.hid === n.hid)) { list = [n].concat(list).slice(0, 12); await env.STATE.put('notes_seen', JSON.stringify(list)); }
    else if (n) { const i = list.findIndex(x => x.hid === n.hid); if (list[i].title !== n.title) { list[i] = n; await env.STATE.put('notes_seen', JSON.stringify(list)); } }
  }
  return list;
}
async function checkNotes(env, ts) {
  if (new Date(ts).getUTCMinutes() % 5 !== 4) return 'nothing due';
  return (await knownNotes(env, true)).length + ' known';
}
// "I Will Restore - Pt 4" → series and part; anything else is treated as a one-off title.
function parseNoteTitle(t) {
  const m = String(t).match(/^(.*?)[\s:–-]+(?:pt|part)\.?\s*(\d{1,2})\s*$/i);
  return m ? { series: m[1].trim(), part: Number(m[2]) } : { title: String(t).trim() };
}


// ---------- Drafting with Claude (needs the ANTHROPIC_API_KEY secret) ----------
// Sermon notes → series/part or event name, a Subsplash description and a fill-in outline in the church's own
// format. The browser reads the file (PDF as base64, Word/pasted text as plain text); the worker only adds the
// instructions, so it stays inside the free plan's CPU limit.
const DRAFT_MODEL = 'claude-sonnet-5-5';
const DESC_RULES = 'one paragraph, 3 to 4 sentences, warm and inviting, about the theme of the message, written for people deciding to watch; no scripture references, no bullet points, no quotes. Example of the style: "In this new series we take a powerful look at the dangers of living an offended life. What begins as a small irritation or disappointment can grow into anger, bitterness, and a negative attitude that affects our relationships, steals our joy, and hinders our walk with God. Discover how offense becomes a spiritual trap and why we must learn to recognize it and get over it."';
const OUTLINE_RULES = 'HTML for a Subsplash fill-in notes page, in exactly this church\'s format: first line <b><h2>{Series} - Pt {N}</b></h2> (or <b><h2>{Event name}</b></h2> for a one-off), then the main scripture passage on its own line, then nested <ul>/<li> lists. Each passage or section is <li><em><b>{Reference} - </b>{one-line summary}</em></li> followed by a nested <ul> of key words as <li><b>{Word} - </b>{short definition or meaning}</li>. Put {note} on its own line after each major section and at the end. Use only <b>, <em>, <h2>, <ul>, <li>. Follow the sermon notes faithfully; do not invent points or scriptures that are not in them.';
const DRAFT_TOOL = { name: 'service_info', description: 'Return the service details drafted from the sermon notes.', input_schema: { type: 'object', properties: {
  kind: { type: 'string', enum: ['series', 'oneoff'], description: 'series if the notes name a series and part number, otherwise oneoff' },
  series: { type: 'string', description: 'Series name without the part, e.g. "I Will Restore" (series only)' },
  part: { type: 'integer', description: 'Part number (series only)' },
  event: { type: 'string', description: 'Event or message name (oneoff only), e.g. "Holidazzle"' },
  description: { type: 'string', description: 'Subsplash stream description: ' + DESC_RULES },
  outline_html: { type: 'string', description: OUTLINE_RULES }
}, required: ['kind', 'description', 'outline_html'] } };
async function claude(env, contentJson, tool, maxTokens) {
  // contentJson is a JSON array string of content blocks, already safe to splice in. Newer models don't accept a forced
  // tool_choice, so the tool is offered with "auto" and a system instruction to call it; a JSON reply in text is
  // accepted as a fallback.
  const sys = 'Answer only by calling the ' + tool.name + ' tool exactly once, filling every field. Write no other text.';
  const body = '{"model":"' + DRAFT_MODEL + '","max_tokens":' + (maxTokens || 4000) + ',"system":' + JSON.stringify(sys) + ',"tools":' + JSON.stringify([tool]) + ',"tool_choice":{"type":"auto"},"messages":[{"role":"user","content":' + contentJson + '}]}';
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body, headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, signal: AbortSignal.timeout(90000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Claude ' + r.status);
  const use = (j.content || []).find(c => c.type === 'tool_use' && c.name === tool.name);
  if (use) return use.input;
  const txt = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(txt.slice(a, b + 1)); } catch {} }
  throw new Error('No draft came back');
}
function codeOk(env, code) {
  const a = new TextEncoder().encode(String(code || '')), b = new TextEncoder().encode(env.PREP_CODE || '\u0000');
  let diff = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return !diff && !!env.PREP_CODE;
}
async function draftBudget(env) {
  const k = 'draft_n_' + denverDate(Date.now()), n = Number(await env.STATE.get(k) || 0);
  if (n >= 25) return false;
  await env.STATE.put(k, String(n + 1), { expirationTtl: 2 * 86400 });
  return true;
}
// POST /prep/draft  headers: x-code, x-kind: pdf|text, x-name (file name); body: base64 PDF or plain text.
async function prepDraft(req, env) {
  if (!codeOk(env, req.headers.get('x-code'))) return { ok: false, error: 'That passcode didn\'t match.' };
  if (!env.ANTHROPIC_API_KEY) return { ok: false, off: true, error: 'Automatic drafting isn\'t turned on yet. The file will be sent along with the form and Ilan will draft it.' };
  if (!(await draftBudget(env))) return { ok: false, error: 'Too many drafts today. Please fill in the form by hand.' };
  const kind = req.headers.get('x-kind'), raw = await req.text();
  if (!raw || raw.length > 14e6) return { ok: false, error: 'That file is empty or larger than 10 MB.' };
  const ask = { type: 'text', text: 'These are the sermon notes for an upcoming Abundant Church service. Draft the stream details with the service_info tool.' };
  let content;
  if (kind === 'pdf') {
    if (raw.indexOf('"') !== -1 || raw.indexOf('\\') !== -1) return { ok: false, error: 'That PDF couldn\'t be read.' };
    content = '[{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"' + raw + '"}},' + JSON.stringify(ask) + ']';
  } else content = JSON.stringify([{ type: 'text', text: 'Sermon notes:\n\n' + raw.slice(0, 200000) }, ask]);
  const d = await claude(env, content, DRAFT_TOOL, 6000);
  const id = crypto.randomUUID().slice(0, 12);
  await env.STATE.put('draft_' + id, JSON.stringify({ outline_html: d.outline_html, at: Date.now() }), { expirationTtl: 30 * 86400 });
  return { ok: true, id, kind: d.kind, series: d.series || '', part: d.part || '', event: d.event || '', description: d.description || '', outline_html: d.outline_html || '' };
}
// POST /prep/describe  headers: x-code; body: the picked outline's URL. Reads the public notes page and drafts a description.
const DESC_TOOL = { name: 'description', description: 'Return the stream description.', input_schema: { type: 'object', properties: { description: { type: 'string', description: DESC_RULES } }, required: ['description'] } };
async function prepDescribe(req, env) {
  if (!codeOk(env, req.headers.get('x-code'))) return { ok: false, error: 'Enter the passcode first.' };
  if (!env.ANTHROPIC_API_KEY) return { ok: false, off: true };
  const u = (await req.text()).trim(), hid = (u.match(/[?&]page=([\w-]{4,20})/) || [])[1];
  if (!hid) return { ok: false, error: 'Not a Subsplash outline link.' };
  const cache = await env.STATE.get('desc_' + hid);
  if (cache) return { ok: true, description: cache, cached: true };
  if (!(await draftBudget(env))) return { ok: false, error: 'Too many drafts today.' };
  const p = (await (await fetch('https://notes.subsplash.com/fill-in/api/pages/view?hid=' + hid, { signal: AbortSignal.timeout(8000) })).json()).page;
  if (!p || !p.content) return { ok: false, error: 'Couldn\'t read that outline.' };
  const text = String(p.title || '') + '\n\n' + String(p.content).replace(/\{note\}/g, '').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').slice(0, 20000);
  const d = await claude(env, JSON.stringify([{ type: 'text', text: 'Fill-in notes outline for an upcoming Abundant Church service:\n\n' + text + '\n\nWrite the stream description with the description tool.' }]), DESC_TOOL, 600);
  await env.STATE.put('desc_' + hid, d.description, { expirationTtl: 30 * 86400 });
  return { ok: true, description: d.description };
}
// POST /prep/file  headers: x-code, x-name; body: the raw file. Kept 30 days when drafting is off, for Ilan to work from.
async function prepFile(req, env) {
  if (!codeOk(env, req.headers.get('x-code'))) return { ok: false, error: 'That passcode didn\'t match.' };
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > 10e6) return { ok: false, error: 'That file is empty or larger than 10 MB.' };
  const id = crypto.randomUUID().slice(0, 12), name = String(req.headers.get('x-name') || 'notes').replace(/[^\w .()-]/g, '').slice(0, 80);
  await env.STATE.put('file_' + id, buf, { expirationTtl: 30 * 86400, metadata: { name, type: req.headers.get('content-type') || '' } });
  return { ok: true, id, name };
}


// ---------- Automatic setup: the Mac Mini's hourly scheduled task reads /prep/pending and marks steps done ----------
// Shared items (permanent app links, Restream title and destinations) wait until every earlier service has ended, so a
// Wednesday entry sent on Saturday doesn't change Sunday's links.
function sharedAfter(date) {
  const sched = SCHED || S.FALLBACK, now = Date.now(), today = denverDate(now);
  const first = S.servicesOn(sched, date).filter(x => !x.replay).sort((a, b) => a.start - b.start)[0];
  let wait = 0;
  for (let d = today; d <= date; d = S.addDays(d, 1)) {
    for (const s of S.servicesOn(sched, d)) {
      if (d === date && first && s.start >= first.start) continue;
      // +25 min: after a day's last service the worker turns Restream destinations off until end+20, so the next
      // service's Restream setup must not start before then or it would be undone.
      const endTs = Date.parse(utcIso(d, s.end)) + 25 * 60000;
      if (endTs > now) wait = Math.max(wait, endTs);
    }
  }
  return wait;
}
// Wednesday's Saturday replay (same title, description, outline) gets its own Subsplash stream in the Wednesday run.
// The midweek service that Saturday replays: Wednesday, or Thursday when a holiday moves it (Dec 24 and 31, 2026).
function midweek(sched, date) {
  const dow = new Date(date + 'T12:00:00Z').getUTCDay();
  return dow === 3 || (dow === 4 && S.servicesOn(sched, date).some(x => !x.replay));
}
function replayFor(date) {
  if (!midweek(SCHED || S.FALLBACK, date)) return [];
  for (let d = 1; d <= 3; d++) {
    const later = S.addDays(date, d), rp = S.servicesOn(SCHED || S.FALLBACK, later).filter(x => x.replay);
    if (rp.length) return rp.map(x => ({ date: later, key: x.key, label: x.label, start: x.start, end: x.end }));
  }
  return [];
}
async function prepPending(env) {
  const subs = JSON.parse(await env.STATE.get('prep_sub') || '{}'), today = denverDate(Date.now()), out = [];
  for (const [date, sub] of Object.entries(subs).sort()) {
    if (date < today) continue;
    const svcs = S.servicesOn(SCHED || S.FALLBACK, date).filter(x => !x.replay);
    if (!svcs.length) continue;
    const st = sub.setup || {}, needOutline = !!sub.build && !sub.outline;
    const todo = ['subsplash', 'links', 'restream'].filter(k => !st[k]).concat(needOutline ? ['outline'] : []).concat((sub.updates || []).length ? ['update'] : []);
    if (!todo.length) continue;
    const sp = svcs.find(x => x.spanish);
    const esLink = sp ? await env.STATE.get('es_link_' + date + '_' + sp.key) : null;
    const draft = needOutline && sub.draft ? JSON.parse(await env.STATE.get('draft_' + sub.draft) || 'null') : null;
    // An extended service's destination turn-off is still pending (checkDeferred): hold shared steps until it has run.
    const wait = sharedAfter(date) || (await env.STATE.get('deferred_off') ? Date.now() + 15 * 60000 : 0);
    out.push({ date, sid: sub.sid, kind: sub.kind, title: sub.title, series: sub.series, part: sub.part,
      streamTitle: '#ChurchOnline | ' + sub.title + ' | Abundant Church', description: sub.description || '',
      services: svcs.map(x => ({ key: x.key, label: x.label, start: x.start, end: x.end, spanish: !!x.spanish, ktsm: !!x.ktsm && !x.ktsmAt })), // a later KTSM service is turned on by the worker (ktsmAt), never by the setup
      outline: sub.outline || null, buildOutline: needOutline, outlineHtml: draft ? draft.outline_html : null,
      spanishKey: sp ? sp.key : null, spanishLink: esLink, todo, done: st,
      updates: sub.updates || [], replays: replayFor(date),
      sharedReady: !wait, sharedReadyAt: wait ? new Date(wait).toISOString() : null, by: sub.by, submitted: sub.at });
  }
  return out;
}
async function prepStatus(req, env) {
  const b = await req.json().catch(() => ({}));
  const subs = JSON.parse(await env.STATE.get('prep_sub') || '{}'), sub = subs[b.date];
  if (!sub || !sub.sid || b.sid !== sub.sid) return { ok: false, error: 'unknown entry' };
  if (!['subsplash', 'links', 'restream', 'outline', 'update'].includes(b.step)) return { ok: false, error: 'unknown step' };
  if (b.step === 'update') { delete sub.updates; await env.STATE.put('prep_sub', JSON.stringify(subs)); await announceReady(env, subs, b.date, true); return { ok: true }; }
  if (b.step === 'outline') {
    if (!/^https:\/\/notes\.subsplash\.com\/fill-in\/view\?page=[\w-]{4,20}$/.test(String(b.outline || ''))) return { ok: false, error: 'outline must be a notes.subsplash.com view link' };
    sub.outline = b.outline;
  } else {
    if ((b.step === 'links' || b.step === 'restream') && (sharedAfter(b.date) > 0 || await env.STATE.get('deferred_off'))) return { ok: false, error: 'earlier services have not ended yet' };
    sub.setup = sub.setup || {}; sub.setup[b.step] = new Date().toISOString();
  }
  await env.STATE.put('prep_sub', JSON.stringify(subs));
  await announceReady(env, subs, b.date, false);
  return { ok: true, setup: sub.setup, outline: sub.outline || null };
}
// When the hourly setup records the last step for a service day, check it end to end and tell Ilan once:
// "✅ … is set up and good to go", or what the check still found missing.
async function announceReady(env, subs, date, updated) {
  const sub = subs[date], st = sub.setup || {};
  if (sub.okSent === sub.sid && !updated) return;
  if (['subsplash', 'links', 'restream'].some(k => !st[k]) || (sub.build && !sub.outline) || (sub.updates || []).length) return;
  sub.okSent = sub.sid; await env.STATE.put('prep_sub', JSON.stringify(subs));
  const r = await setupCheck(env, date).catch(() => null);
  if (!r) return;
  // Recorded like the day-before check's result, so a re-check doesn't fire on an earlier warning this has cleared.
  if (r.ok) await env.STATE.put('setup_' + date, JSON.stringify(r), { expirationTtl: 3 * 86400 });
  const today = denverDate(Date.now());
  const when = date === today ? 'today' : date === S.addDays(today, 1) ? 'tomorrow' : new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
  if (r.ok) await notify(`✅ ${r.label} ${when} is ${updated ? 'updated and still' : 'set up and'} good to go: ${sub.title}. ${r.items.map(i => i.text).join('; ')}.`, 'setup,ok');
  else await notify(`⚠️ ${r.label} ${when}: setup ran, but the check still finds:\n` + r.items.filter(i => !i.ok).map(i => '• ' + i.text).join('\n'), 'setup,warning');
}

// ---------- Weekly info form (/prep/form): the church sends series, part and outline link ----------
// Who's preaching. Kept private until the day's services are over (never on a live stream); only the on-demand media
// item uses it, through /prep/speaker.
const SPEAKERS = ["Pastor Charles Nieman", "Pastor Jared Nieman", "Pastor Shannon Nieman", "Pastor Jimmy Salas", "Pastor Cruz Ramirez"];
const FORM_DAYS = 14;
function formDays() {
  const today = denverDate(Date.now()), out = [];
  for (let d = 0; d <= FORM_DAYS; d++) {
    const date = S.addDays(today, d), live = S.servicesOn(SCHED || S.FALLBACK, date).filter(x => !x.replay);
    if (live.length) out.push({ date, label: new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' }), services: live.map(x => x.short).join(', ') });
  }
  return out;
}
function formPage(env, msg, ok, notes) {
  const days = formDays(), notesList = (notes || []).slice().sort((a, b) => String(b.publish).localeCompare(String(a.publish))).slice(0, 3);
  const ai = !!env.ANTHROPIC_API_KEY;
  const dayCards = days.map((d, i) => `<label class="opt"><input type="radio" name="date" value="${d.date}"${i === 0 ? ' checked' : ''} required><span class="opt-b"><b>${esc(d.label)}</b><small>${esc(d.services)}</small></span></label>`).join('');
  const noteOpts = notesList.map(n => { const p = parseNoteTitle(n.title);
    return `<option value="${esc(n.url)}" data-series="${esc(p.series || '')}" data-part="${p.part || ''}" data-title="${esc(p.title || '')}">${esc(n.title)} (published ${esc(new Date(n.publish).toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric' }))})</option>`; }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Service Info</title><meta name="robots" content="noindex">
<meta name="theme-color" content="#ffffff">
<script>
/* Opened from the dashboard: ?from=dashboard&theme=light|dark|auto. Keep both for this tab so the page matches the dashboard. */
(function(){var d=document.documentElement,q=location.search;try{var t=/[?&]theme=(light|dark|auto)(&|$)/.exec(q);if(t)sessionStorage.setItem('theme',t[1]);if(/[?&]from=dashboard/.test(q))sessionStorage.setItem('fromDash','1');var m=sessionStorage.getItem('theme');if(m==='light'||m==='dark')d.setAttribute('data-theme',m);if(sessionStorage.getItem('fromDash')){d.classList.add('in-dash');var pl=document.createElement('link');pl.rel='preload';pl.as='script';pl.href='${PAGES}shell.js';document.head.appendChild(pl)}}catch(e){}
var m2=d.getAttribute('data-theme'),dark=m2==='dark'||(!m2&&matchMedia('(prefers-color-scheme: dark)').matches);document.querySelector('meta[name="theme-color"]').setAttribute('content',dark?'#0E1012':'#ffffff')})();
</script>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400..700&display=swap">
<style>
:root{--bg:#ffffff;--card:#ffffff;--sunk:#F4F5F7;--soft:#F1F2F4;--idle:#C5CAD3;--dock:rgba(255,255,255,.94);--line:#E6E8EB;--line-2:#D5D9DF;--ink:#101214;--ink-2:#5C636E;--ink-3:#5C636E;--rose:#0A8754;--ok:#086B43;--ok-dot:#0A8754;--ok-bg:#E7F4EE;--warn:#8A5200;--warn-bg:#FBF1DC;--pill:#101214;--pill-ink:#ffffff;--shadow:none;--font:"Instrument Sans",-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",system-ui,sans-serif;--mono:var(--font);color-scheme:light}
:root[data-theme=dark]{--bg:#0E1012;--card:#0E1012;--sunk:#1B1E22;--soft:#1B1E22;--idle:#393e4a;--dock:rgba(20,22,26,.94);--line:#24282D;--line-2:#3A3F46;--ink:#F2F3F5;--ink-2:#9AA1AC;--ink-3:#9AA1AC;--rose:#2DBE82;--ok:#4FD19A;--ok-dot:#2DBE82;--ok-bg:#0e2a1e;--warn:#E9B44C;--warn-bg:#33250b;--pill:#F2F3F5;--pill-ink:#0E1012;--shadow:none;color-scheme:dark}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#0E1012;--card:#0E1012;--sunk:#1B1E22;--soft:#1B1E22;--idle:#393e4a;--dock:rgba(20,22,26,.94);--line:#24282D;--line-2:#3A3F46;--ink:#F2F3F5;--ink-2:#9AA1AC;--ink-3:#9AA1AC;--rose:#2DBE82;--ok:#4FD19A;--ok-dot:#2DBE82;--ok-bg:#0e2a1e;--warn:#E9B44C;--warn-bg:#33250b;--pill:#F2F3F5;--pill-ink:#0E1012;--shadow:none;color-scheme:dark}}
*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 var(--font);-webkit-font-smoothing:antialiased}
main{max-width:640px;margin:0 auto;padding:22px 16px 72px}
.brand{display:block;font-weight:700;font-size:18px;letter-spacing:-.01em;color:var(--ink);margin-bottom:34px}
h1{font-size:clamp(36px,8vw,52px);line-height:1;font-weight:700;letter-spacing:-.045em;margin:0 0 12px}
.lede{color:var(--ink-2);font-size:17px;margin:0 0 28px;max-width:46ch}
.card{background:var(--card);border:0;border-radius:24px;padding:24px;box-shadow:var(--shadow)}
.stack{display:grid;gap:16px}
.q{display:grid;gap:14px;transition:opacity .2s}
.q h2{display:flex;align-items:center;gap:12px;font-size:20px;font-weight:650;letter-spacing:-.02em;margin:0}
.q h2 .n{display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--sunk);font-size:14px;font-weight:650;color:var(--ink-2);flex:none}
.q.done h2 .n{background:var(--ok-bg);color:var(--ok)}
.help{color:var(--ink-3);font-size:14.5px;margin:-6px 0 0}
label.f{display:grid;gap:7px;font-weight:550;font-size:15px}
label.f small,.small{font-weight:400;color:var(--ink-3);font-size:13.5px}
input[type=text],input[type=url],input[type=password],input:not([type]),select,textarea{font:16px var(--font);color:var(--ink);background:var(--sunk);border:1.5px solid transparent;border-radius:16px;padding:13px 15px;width:100%}
input::placeholder,textarea::placeholder{color:var(--ink-3)}
select{appearance:none;-webkit-appearance:none;padding-right:44px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5 6 6.5 11 1.5' fill='none' stroke='%23a68b85' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 16px center;background-size:12px 8px}
textarea{min-height:140px;resize:vertical;line-height:1.55}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--rose);background:var(--card)}
.opts{display:grid;gap:10px}.opts.two{grid-template-columns:repeat(2,minmax(0,1fr))}
.opt{position:relative;display:block;cursor:pointer}
.opt input{position:absolute;opacity:0;width:1px;height:1px}
.opt-b{display:flex;flex-direction:column;gap:2px;border:1.5px solid transparent;border-radius:18px;padding:14px 16px 14px 48px;background:var(--sunk);position:relative;min-height:60px;justify-content:center;transition:border-color .15s,background .15s}
.opt-b::before{content:"";position:absolute;left:16px;top:50%;width:20px;height:20px;margin-top:-10px;border-radius:50%;border:1.5px solid var(--line-2);background:var(--card)}
.opt:hover .opt-b{border-color:var(--line-2)}
.opt input:checked+.opt-b{border-color:var(--rose);background:var(--card)}
.opt input:checked+.opt-b::before{border:6px solid var(--rose)}
.opt input:focus-visible+.opt-b{outline:2px solid var(--rose);outline-offset:2px}
.opt-b b{font-weight:650;font-size:16px;letter-spacing:-.01em}.opt-b small{color:var(--ink-3);font-size:13.5px}
.reveal{display:grid;gap:12px;padding:16px;border-radius:20px;background:var(--bg)}
.reveal input,.reveal select,.reveal textarea{background:var(--card)}
.drop{display:grid;place-items:center;text-align:center;gap:4px;border:1.5px dashed var(--line-2);border-radius:18px;padding:26px 16px;background:var(--card);cursor:pointer}
.drop b{font-weight:650}.drop.over{border-color:var(--rose)}.drop input{position:absolute;width:1px;height:1px;opacity:0}
.drop:focus-within{outline:2px solid var(--rose);outline-offset:2px}
.status{font-size:14.5px;color:var(--ink-2);display:flex;align-items:center;gap:10px}.status:empty{display:none}.status.no{color:var(--warn)}.status.ok{color:var(--ok)}
.spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--line-2);border-top-color:var(--rose);animation:sp .8s linear infinite;flex:none}@keyframes sp{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spin{animation:none}.q,.opt-b{transition:none}}
/* Opening entrance, same as the dashboard: the page's blocks rise in turn. Skipped for reduced motion. */
@media (prefers-reduced-motion:no-preference){@keyframes rise{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
main>*{animation:rise .65s cubic-bezier(.2,.75,.25,1) backwards}main>:nth-child(2){animation-delay:.07s}main>:nth-child(3){animation-delay:.14s}main>:nth-child(4){animation-delay:.21s}main>:nth-child(5){animation-delay:.28s}main>:nth-child(n+6){animation-delay:.35s}}
.linkbtn{background:none;border:0;padding:0;font:550 14.5px var(--font);color:var(--rose);cursor:pointer;justify-self:start}
.seg{display:inline-flex;background:var(--sunk);border-radius:999px;padding:4px;gap:2px;justify-self:start}
.seg input{position:absolute;opacity:0;width:1px;height:1px}.seg label{display:block;font-weight:550;font-size:14.5px;padding:8px 16px;border-radius:999px;cursor:pointer;color:var(--ink-2)}
.seg input:checked+label{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.12)}.seg input:focus-visible+label{outline:2px solid var(--rose);outline-offset:2px}
.row{display:grid;grid-template-columns:minmax(0,1fr) 110px;gap:12px}
.preview-title{font-size:14px;color:var(--ink-2);padding:12px 14px;border-radius:16px;background:var(--bg);overflow-wrap:anywhere}
.preview-title b{color:var(--ink);font-weight:550}
details.ol{border-radius:16px;background:var(--card)}details.ol summary{cursor:pointer;padding:12px 14px;font-weight:550;font-size:14.5px}
.olv{padding:0 14px 12px;font-size:14px;line-height:1.55;max-height:320px;overflow:auto}.olv h2{font-size:17px;margin:4px 0 8px}.olv ul{padding-left:20px;margin:4px 0}
.unlock{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:end}
button.go,button.sec{border:0;border-radius:999px;font:650 16px var(--font);height:52px;padding:0 26px;cursor:pointer}
button.go{background:var(--pill);color:var(--pill-ink);width:100%}button.sec{background:var(--sunk);color:var(--ink)}
button.go:focus-visible,button.sec:focus-visible{outline:2px solid var(--rose);outline-offset:2px}
.locked .q:not(.q0){opacity:.4;pointer-events:none}
.q0.done{padding:16px 24px}.q0.done h2,.q0.done .unlock{display:none}
.q0.done .status.ok::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--ok-dot)}
.summary{font-size:15px;color:var(--ink-2);margin:0}.summary b{color:var(--ink);font-weight:650}
.msg{border-radius:20px;padding:16px 18px;margin-bottom:18px;font-weight:550}.msg.ok{background:var(--ok-bg);color:var(--ok)}.msg.no{background:var(--warn-bg);color:var(--warn)}
@media (max-width:520px){.opts.two{grid-template-columns:minmax(0,1fr)}.card{padding:20px;border-radius:24px}.unlock{grid-template-columns:minmax(0,1fr)}}
/* Opened from the dashboard: the shared header (shell.js) with the section tabs, on-air pill and theme button. */
.in-dash body{padding:max(18px,env(safe-area-inset-top)) 18px 0}
.in-dash main{padding:42px 0 72px}.in-dash main.has-back{padding-top:0}
/* The shared header loads a moment after the page: its space is held so nothing moves when it arrives. */
.in-dash #shell:not(.shell){display:block!important;min-height:44px;max-width:1180px;margin:0 auto 30px}
@media (max-width:820px){.in-dash #shell:not(.shell){min-height:32px;margin-bottom:22px}}.in-dash main>.brand{display:none}
@media (display-mode:standalone){.in-dash body{padding-top:calc(env(safe-area-inset-top) + 34px)}}
/* v3: the dashboard's look. White ground, ruled sections where cards were, one typeface, green for what is chosen. */
body{font-variant-numeric:tabular-nums}
h1{font-weight:600;letter-spacing:-.03em;line-height:1.06}
.brand{font-size:19px;letter-spacing:-.02em}
.card{background:none;border-radius:0;box-shadow:none;padding:26px 0 6px;border-top:1px solid var(--line)}
.stack{gap:10px}
.q h2{font-weight:600}
input[type=text],input[type=url],input[type=password],input:not([type]),select,textarea{background:var(--card);border-color:var(--line-2);border-radius:14px}
.opt-b{background:var(--card);border-color:var(--line-2);border-radius:14px}
.opt input:checked+.opt-b{background:var(--ok-bg)}
.reveal{background:var(--sunk);border-radius:16px}
.drop{border-radius:16px}
.preview-title{background:var(--sunk)}
button.go{border-radius:14px}
.q0.done{padding:14px 0}
/* The range (range.js): blocks instead of rules, like the dashboard. The mountains stay low so the first question is close. */
.card{border-top:0;padding:18px 0 6px}
input[type=text],input[type=url],input[type=password],input:not([type]),select,textarea,.opt-b{background-color:var(--sunk);border-color:transparent}
.opt input:checked+.opt-b{background:var(--ok-bg);border-color:var(--rose)}
</style></head><body>
<header id="shell" data-section="form" data-back="#now" data-back-label="Back to the dashboard" hidden></header>
<main>
<div class="brand">Abundant Stream</div>
<h1>Service Info</h1>
<p class="lede">Tell us about one service day. It's set up automatically within the hour: the stream, the app links and Restream.</p>
${msg ? `<div class="msg ${ok ? 'ok' : 'no'}" role="status">${esc(msg)}</div>` : ''}
${env.PREP_CODE ? `<form method="post" action="/prep/submit" id="f" class="stack locked" novalidate>
<input type="hidden" name="draft_id" id="draft_id"><input type="hidden" name="file_id" id="file_id"><input type="hidden" name="outline_pick" id="outline_pick"><input type="hidden" name="code" id="code_h">

<section class="card q q0" id="q0">
<h2>Team Passcode</h2>
<div class="unlock"><label class="f">Passcode<input type="password" id="code" autocomplete="current-password" required></label><button type="button" class="sec" id="unlock">Continue</button></div>
<div class="status" id="st0" role="status" aria-live="polite"></div>
</section>

<section class="card q" id="q1">
<h2><span class="n">1</span>Which service day?</h2>
<p class="help">Sunday covers all of that day's services. Wednesday (or Thursday on holiday weeks) also covers that week's Saturday replay.</p>
<div class="opts two">${dayCards}</div>
</section>

<section class="card q" id="q2">
<h2><span class="n">2</span>Where's the message outline?</h2>
<div class="opts">
<label class="opt"><input type="radio" name="src" value="subsplash"><span class="opt-b"><b>It's already in Subsplash</b><small>Pick the outline the team published</small></span></label>
<label class="opt"><input type="radio" name="src" value="notes"><span class="opt-b"><b>Upload the sermon notes</b><small>${ai ? 'We draft the outline, title and description for you' : 'Ilan drafts the outline from them'}</small></span></label>
<label class="opt"><input type="radio" name="src" value="none"><span class="opt-b"><b>No outline</b><small>Special events or services without notes</small></span></label>
</div>
<div class="reveal" id="r-subsplash" hidden>
<label class="f">Outline<select id="pick"><option value="" disabled selected>Choose an outline</option>${noteOpts}<option value="other">Not listed: paste its link</option></select></label>
<label class="f" id="other" hidden>Outline link<input type="url" id="outline" name="outline" placeholder="https://notes.subsplash.com/fill-in/view?page=…"></label>
</div>
<div class="reveal" id="r-notes" hidden>
<label class="drop" id="drop"><input type="file" id="file" accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"><b>Choose a file or drop it here</b><span class="small">PDF or Word, up to 10 MB</span></label>
<button type="button" class="linkbtn" id="paste-toggle">Paste the notes as text instead</button>
<label class="f" id="paste-row" hidden>Notes<textarea id="paste" placeholder="Paste the sermon notes here"></textarea><button type="button" class="sec" id="paste-go" style="justify-self:start;height:40px">Use these notes</button></label>
<div class="status" id="st" role="status" aria-live="polite"></div>
<details class="ol" id="ol-box" hidden><summary>Preview the drafted outline</summary><div class="olv" id="ol"></div></details>
</div>
</section>

<section class="card q" id="q3">
<h2><span class="n">3</span>What's the message called?</h2>
<div class="seg" role="radiogroup" aria-label="Kind of service"><input type="radio" name="kind" id="k-s" value="series" checked><label for="k-s">Part of a series</label><input type="radio" name="kind" id="k-o" value="oneoff"><label for="k-o">One-off event</label></div>
<div class="row" id="series-row"><label class="f">Series<input type="text" name="series" id="series" maxlength="80" placeholder="I Will Restore"></label><label class="f">Part<input type="text" name="part" id="part" inputmode="numeric" pattern="[0-9]{1,2}" maxlength="2" placeholder="5"></label></div>
<label class="f" id="title-row" hidden>Event name<input type="text" name="title" id="title" maxlength="80" placeholder="Holidazzle"></label>
<div class="preview-title" id="pt">Stream title: <b id="pt-t">#ChurchOnline | … | Abundant Church</b></div>
<label class="f">Who's preaching<select name="speaker" id="speaker"><option value="" disabled selected>Choose who's preaching</option>${SPEAKERS.map(n => `<option>${n}</option>`).join('')}<option value="guest">Guest speaker</option><option value="unsure">Not sure yet</option></select></label>
<label class="f" id="guest-row" hidden>Guest speaker's name<input type="text" name="guest" id="guest" maxlength="60" placeholder="Full name"></label>
<p class="help">Kept private until the service is over: it only goes on the on-demand video, never the live stream.</p>
</section>

<section class="card q" id="q4">
<h2 id="q4h"><span class="n">4</span>Description</h2>
<p class="help" id="desc-hint">${ai ? 'Written for you from the outline or the notes. Edit it however you like.' : 'A short paragraph about the message. Leave it blank and Ilan will write one.'}</p>
<textarea name="description" id="desc" maxlength="800" aria-labelledby="q4h"></textarea>
</section>

<section class="card q" id="q5">
<label class="f">Your name<input type="text" name="by" maxlength="40" autocomplete="name"></label>
<p class="summary" id="sum"></p>
<div class="status" id="st2" role="alert"></div>
<button type="submit" class="go">Send Service Info</button>
</section>
</form>
<script>
(function(){
var AI=${ai ? 'true' : 'false'},$=function(i){return document.getElementById(i)},F=$('f');
var code=$('code'),pick=$('pick'),desc=$('desc'),ks=$('k-s'),ko=$('k-o'),se=$('series'),pa=$('part'),ti=$('title');
var sp=$('speaker'),gu=$('guest');
var autoDesc='',busy=false,draft=null,unlocked=false,pending=null;
function st(id,t,cls,spin){var e=$(id);e.className='status'+(cls?' '+cls:'');e.replaceChildren();if(spin){var s=document.createElement('span');s.className='spin';e.appendChild(s);}if(t)e.appendChild(document.createTextNode(t));}
function src(){var r=F.querySelector('input[name=src]:checked');return r?r.value:'';}
function setDesc(t){if(t&&(!desc.value.trim()||desc.value===autoDesc)){desc.value=t;autoDesc=t;}}
function streamTitle(){var t=ko.checked?ti.value.trim():(se.value.trim()&&pa.value.trim()?se.value.trim()+': Part '+pa.value.trim():'');return t?'#ChurchOnline | '+t+' | Abundant Church':'#ChurchOnline | … | Abundant Church';}
function dayLabel(){var r=F.querySelector('input[name=date]:checked');return r?r.parentNode.querySelector('b').textContent:'';}
function refresh(){
 var one=ko.checked;$('series-row').hidden=one;$('title-row').hidden=!one;
 $('pt-t').textContent=streamTitle();
 var s=src();$('r-subsplash').hidden=s!=='subsplash';$('r-notes').hidden=s!=='notes';$('other').hidden=!(s==='subsplash'&&pick.value==='other');
 $('q1').classList.toggle('done',!!F.querySelector('input[name=date]:checked'));
 $('q2').classList.toggle('done',s==='none'||(s==='subsplash'&&!!pick.value&&(pick.value!=='other'||!!$('outline').value))||(s==='notes'&&(!!draft||!!$('file_id').value)));
 $('guest-row').hidden=sp.value!=='guest';
 $('q3').classList.toggle('done',streamTitle().indexOf('…')<0&&!!sp.value&&(sp.value!=='guest'||!!gu.value.trim()));
 $('q4').classList.toggle('done',!!desc.value.trim());
 var o=s==='subsplash'?(pick.value==='other'?'the outline link you pasted':(pick.options[pick.selectedIndex]||{}).text):s==='notes'?(draft?'a new outline from the notes':'the notes you uploaded'):s==='none'?'no outline':'';
 $('sum').innerHTML='';var b=document.createElement('b');b.textContent=dayLabel();
 if(dayLabel()){$('sum').append('Sends ',b,o?' with '+o.replace(/ \\(published.*\\)$/,'')+'.':'.',' Setup starts within the hour.');}
}
// Passcode first: it unlocks drafting and is checked again on Send.
function unlock(){if(!code.value){st('st0','Enter the team passcode.','no');return;}
 st('st0','Checking…','',true);
 fetch('/prep/check',{method:'POST',headers:{'x-code':code.value}}).then(function(r){return r.json()}).then(function(j){
  if(!j.ok){st('st0',j.error||'That passcode didn\\'t match.','no');return;}
  unlocked=true;$('code_h').value=code.value;F.classList.remove('locked');$('q0').classList.add('done');st('st0','Passcode accepted.','ok');
  try{sessionStorage.setItem('pc',code.value);}catch(e){}
  if(pending)handle(pending);
 }).catch(function(){st('st0','Couldn\\'t check the passcode. Try again.','no');});}
$('unlock').addEventListener('click',unlock);code.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();unlock();}});
try{var pc=sessionStorage.getItem('pc');if(pc){code.value=pc;unlock();}}catch(e){}
function describe(u){if(!AI||!u||!unlocked)return;if(desc.value.trim()&&desc.value!==autoDesc)return;
 $('desc-hint').textContent='Writing a description from the outline…';
 fetch('/prep/describe',{method:'POST',headers:{'x-code':code.value},body:u}).then(function(r){return r.json()}).then(function(j){
  $('desc-hint').textContent=j.ok?'Written from the outline. Edit it however you like.':(j.error||'Couldn\\'t write a description. Add one yourself.');if(j.ok)setDesc(j.description);refresh();
 }).catch(function(){$('desc-hint').textContent='Couldn\\'t write a description. Add one yourself.';});}
function fromPick(){var o=pick.options[pick.selectedIndex];
 if(o&&o.dataset.series){ks.checked=true;se.value=o.dataset.series;pa.value=o.dataset.part;describe(o.value);}
 else if(o&&o.dataset.title){ko.checked=true;ti.value=o.dataset.title;describe(o.value);}
 refresh();}
pick.addEventListener('change',fromPick);
F.addEventListener('change',function(e){if(e.target.name==='src'&&e.target.value==='notes'&&draft)fillDraft();refresh();});
F.addEventListener('input',refresh);
function norm(x){return String(x||'').toLowerCase().replace(/[^a-z0-9]/g,'');}
function fillDraft(){if(!draft)return;if(draft.kind==='oneoff'){ko.checked=true;ti.value=draft.event||'';}else{ks.checked=true;se.value=draft.series||'';pa.value=draft.part||'';}setDesc(draft.description||'');refresh();}
function applyDraft(j){$('draft_id').value=j.id;draft=j;
 var ol=$('ol');ol.innerHTML=String(j.outline_html||'').replace(/<(?!\\/?(b|em|h2|ul|li|br)\\b)[^>]*>/gi,'').replace(/\\{note\\}/g,'<span class="small">[space for notes]</span>');$('ol-box').hidden=false;
 // If the team already published this outline in Subsplash, use theirs.
 var match=null;for(var i=0;i<pick.options.length;i++){var o=pick.options[i];if((o.dataset.series&&norm(o.dataset.series)===norm(j.series)&&String(o.dataset.part)===String(j.part))||(o.dataset.title&&j.event&&norm(o.dataset.title)===norm(j.event)))match=o;}
 fillDraft();
 if(match){F.querySelector('input[name=src][value=subsplash]').checked=true;pick.value=match.value;st('st','The team already published this outline in Subsplash, so we\\'ll use theirs. The title and description are filled in from your notes.','ok');}
 else st('st','Done. We drafted a new outline (preview below), the title and a description. Check them below.','ok');
 refresh();}
function send(kindHdr,body,name,ctype){if(busy)return;busy=true;
 st('st',AI?'Reading the notes and drafting… about 20 seconds.':'Uploading…','',true);
 fetch(AI?'/prep/draft':'/prep/file',{method:'POST',headers:{'x-code':code.value,'x-kind':kindHdr,'x-name':name||'notes','content-type':ctype||'text/plain'},body:body}).then(function(r){return r.json()}).then(function(j){
  busy=false;if(!j.ok){st('st',j.error||'Something went wrong.','no');return;}
  if(AI)applyDraft(j);else{$('file_id').value=j.id;st('st','Attached '+j.name+'. Ilan will draft the outline from it.','ok');refresh();}
 }).catch(function(){busy=false;st('st','The upload failed. Check the connection and try again.','no');});}
function b64(buf){var s='',b=new Uint8Array(buf),CH=0x8000;for(var i=0;i<b.length;i+=CH)s+=String.fromCharCode.apply(null,b.subarray(i,i+CH));return btoa(s);}
function docxText(buf){return new Promise(function(res,rej){function go(){JSZip.loadAsync(buf).then(function(z){return z.file('word/document.xml').async('string')}).then(function(x){res(x.replace(/<w:tab\\/>/g,'\\t').replace(/<\\/w:p>/g,'\\n').replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'"))}).catch(rej);}
 if(window.JSZip)go();else{var sc=document.createElement('script');sc.src='https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';sc.onload=go;sc.onerror=rej;document.head.appendChild(sc);}});}
function handle(f){if(!f)return;if(!unlocked){pending=f;st('st','Enter the team passcode at the top first.','no');code.focus();return;}pending=null;
 if(f.size>10e6){st('st','That file is larger than 10 MB.','no');return;}
 var n=f.name.toLowerCase(),rd=new FileReader();
 rd.onload=function(){var buf=rd.result;
  if(!AI){send(n.endsWith('.pdf')?'pdf':'text',buf,f.name,f.type||'application/octet-stream');return;}
  if(n.endsWith('.pdf'))send('pdf',b64(buf),f.name);
  else if(n.endsWith('.docx'))docxText(buf).then(function(t){send('text',t,f.name)}).catch(function(){st('st','That Word file couldn\\'t be read. Try saving it as a PDF.','no')});
  else send('text',new TextDecoder().decode(buf),f.name);};
 rd.readAsArrayBuffer(f);}
$('file').addEventListener('change',function(e){handle(e.target.files[0]);e.target.value='';});
var drop=$('drop');['dragenter','dragover'].forEach(function(t){drop.addEventListener(t,function(e){e.preventDefault();drop.classList.add('over');});});
['dragleave','drop'].forEach(function(t){drop.addEventListener(t,function(e){e.preventDefault();drop.classList.remove('over');});});
drop.addEventListener('drop',function(e){handle(e.dataTransfer.files[0]);});
$('paste-toggle').addEventListener('click',function(){$('paste-row').hidden=!$('paste-row').hidden;});
$('paste-go').addEventListener('click',function(){var t=$('paste').value.trim();if(!t)return;if(!unlocked){st('st','Enter the team passcode at the top first.','no');return;}if(AI)send('text',t,'pasted');else send('text',new Blob([t],{type:'text/plain'}),'notes.txt');});
// Send: turn the choices into the fields the worker expects, and say plainly what's missing.
F.addEventListener('submit',function(e){
 var s=src(),miss=[];
 if(!unlocked)miss.push('the team passcode');
 if(!s)miss.push('where the outline is');
 if(s==='subsplash'&&!pick.value)miss.push('which outline');
 if(s==='subsplash'&&pick.value==='other'&&!/^https:\\/\\//.test($('outline').value))miss.push('the outline link');
 if(s==='notes'&&!draft&&!$('file_id').value)miss.push('the sermon notes');
 if(ko.checked?!ti.value.trim():(!se.value.trim()||!/^\\d{1,2}$/.test(pa.value.trim())))miss.push(ko.checked?'the event name':'the series and part number');
 if(!sp.value)miss.push('who is preaching');
 if(sp.value==='guest'&&!gu.value.trim())miss.push("the guest speaker's name");
 if(miss.length){e.preventDefault();st('st2','Still needed: '+miss.join(', ')+'.','no');return;}
 $('outline_pick').value=s==='subsplash'?pick.value:s==='notes'?(draft?'draft':'none'):'none';
});
refresh();
})();
</script>` : '<div class="msg no">The form isn\'t turned on yet.</div>'}
</main>
<script>if(document.documentElement.classList.contains('in-dash')){var h=document.getElementById('shell');h.hidden=false;var sc=document.createElement('script');sc.src='${PAGES}shell.js';document.body.appendChild(sc)}</script>
<script src="${PAGES}range.js?v=1"></script><script>if(window.RANGE)RANGE.page({after:'.lede',room:104,white:'main>.brand,h1,.lede'})</script>
</body></html>`;
}
// The day's speaker for the on-demand media item, only once every live service that day has ended (plus 30 minutes,
// for a service that runs long). Before then it says only that the services haven't ended.
async function prepSpeaker(env, date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { ok: false, error: 'date=YYYY-MM-DD needed' };
  const sub = JSON.parse(await env.STATE.get('prep_sub') || '{}')[date];
  if (!sub) return { ok: false, error: 'no service info for that date (it is kept for 7 days)' };
  const ends = S.servicesOn(SCHED || S.FALLBACK, date).filter(x => !x.replay).map(x => x.end);
  const endTs = ends.length ? Date.parse(utcIso(date, Math.max(...ends))) + 30 * 60000 : 0;
  if (Date.now() < endTs) return { ok: true, date, ended: false };
  return { ok: true, date, ended: true, title: sub.title, speaker: sub.speaker || null };
}
// ---------- Past teachings: title, speaker and description, for uploading the edited versions ----------
// The form's info is only kept for a week, so once a day's last live service has ended (plus 30 minutes) it is copied to
// 'teachings' in KV, newest first. Nothing about a service, the speaker above all, is here before then. A Sunday is one
// entry. Older ones can be listed under "teachings" in prep.json.
function pastTeachings(subs, kept, now) {
  const by = {}; for (const t of kept) if (t && t.date && t.title) by[t.date] = t;
  for (const [date, s] of Object.entries(subs)) {
    const ends = S.servicesOn(SCHED || S.FALLBACK, date).filter(x => !x.replay).map(x => x.end);
    if (!s.title || !ends.length || now < Date.parse(utcIso(date, Math.max(...ends))) + 30 * 60000) continue;
    by[date] = { date, title: s.title, speaker: s.speaker || null, description: s.description || '' };
  }
  return Object.values(by).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 12);
}
async function teachings(env, now, base) {
  const was = await env.STATE.get('teachings') || '[]', subs = JSON.parse(await env.STATE.get('prep_sub') || '{}');
  const list = pastTeachings(subs, (base || []).concat(JSON.parse(was)), now), next = JSON.stringify(list);
  if (next !== was) await env.STATE.put('teachings', next);
  return list;
}
async function teachingsRoute(env) {
  const base = await fetch(PAGES + 'prep.json?t=' + Date.now(), { signal: AbortSignal.timeout(6000) }).then(r => r.json()).catch(() => null);
  const list = await teachings(env, Date.now(), base && base.teachings);
  return new Response(JSON.stringify({ ok: true, teachings: list.slice(0, 5) }), { headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
async function prepSubmit(req, env) {
  const f = await req.formData().catch(() => null);
  const g = k => String((f && f.get(k)) || '').trim();
  if (!env.PREP_CODE) return [false, 'The form isn\'t turned on yet.'];
  const today = denverDate(Date.now()), tries = Number(await env.STATE.get('prep_n_' + today) || 0);
  if (tries >= 30) return [false, 'Too many submissions today. Please text Ilan instead.'];
  await env.STATE.put('prep_n_' + today, String(tries + 1), { expirationTtl: 2 * 86400 });
  if (!codeOk(env, g('code'))) return [false, 'That passcode didn\'t match.'];
  const date = g('date'), kind = g('kind') === 'oneoff' ? 'oneoff' : 'series', series = g('series').replace(/\s+/g, ' '), part = g('part'), event = g('title').replace(/\s+/g, ' ');
  const draftId = /^[\w-]{6,40}$/.test(g('draft_id')) ? g('draft_id') : '', fileId = /^[\w-]{6,40}$/.test(g('file_id')) ? g('file_id') : '';
  const pick = g('outline_pick'), outline = pick === 'other' ? g('outline') : (pick === 'none' || pick === 'draft') ? '' : pick, description = g('description'), by = g('by').slice(0, 40);
  const day = formDays().find(d => d.date === date);
  if (!day) return [false, 'Pick one of the listed service days.'];
  const spk = g('speaker'), speaker = spk === 'guest' ? g('guest').replace(/\s+/g, ' ').slice(0, 60) : SPEAKERS.includes(spk) ? spk : '';
  if (!spk) return [false, 'Choose who is preaching, or “Not sure yet”.'];
  if (spk === 'guest' && !speaker) return [false, 'Add the guest speaker\'s name.'];
  if (spk !== 'guest' && spk !== 'unsure' && !speaker) return [false, 'Choose who is preaching from the list.'];
  if (!pick) return [false, 'Choose an outline, or “No outline for this service”.'];
  if (pick === 'draft' && !draftId) return [false, 'The drafted outline was lost. Read the notes file again, or pick another outline option.'];
  if (kind === 'series' && (!series || series.length > 80)) return [false, 'Add the series name.'];
  if (kind === 'series' && !/^\d{1,2}$/.test(part)) return [false, 'The part should be a number, like 5.'];
  if (kind === 'oneoff' && (!event || event.length > 80)) return [false, 'Add the event name.'];
  if (outline && !/^https:\/\/(notes\.subsplash\.com|[\w-]+\.subspla\.sh)\//i.test(outline)) return [false, 'The outline link should start with https://notes.subsplash.com/'];
  const subs = JSON.parse(await env.STATE.get('prep_sub') || '{}');
  for (const k of Object.keys(subs)) if (k < S.addDays(today, -7)) delete subs[k];
  const title = kind === 'series' ? series + ': Part ' + Number(part) : event, was = subs[date];
  subs[date] = { kind, title, series: kind === 'series' ? series : null, part: kind === 'series' ? Number(part) : null, outline: outline || null, build: pick === 'draft', draft: draftId || null, file: fileId || null, description: description.slice(0, 800), speaker: speaker || null, by, at: new Date().toISOString(), sid: crypto.randomUUID().replace(/-/g, '').slice(0, 16), setup: {} };
  // A resend for a day that's already (partly) set up keeps its progress; what changed is listed so the setup
  // task edits the existing streams instead of making new ones.
  if (was && was.sid) {
    const nw = subs[date]; nw.sid = was.sid; nw.setup = was.setup || {};
    // Keep the outline already in place, including one Claude built from this same draft (so it isn't built twice).
    if (!nw.outline && was.outline && (!nw.build || (nw.draft && nw.draft === was.draft))) nw.outline = was.outline;
    const changed = ['title', 'description', 'outline'].filter(k => (nw[k] || '') !== (was[k] || ''));
    if (Object.keys(nw.setup).length && (changed.length || (was.updates || []).length)) nw.updates = [...new Set((was.updates || []).concat(changed))];
  }
  await env.STATE.put('prep_sub', JSON.stringify(subs));
  await notify(`📝 ${was ? 'Updated info' : 'Info in'} for ${day.label}: ${title}${kind === 'oneoff' ? ' (one-off)' : ''}${by ? ' (from ' + by + ')' : ''}. ${pick === 'draft' ? 'Outline drafted from the notes, to build in Subsplash. ' : outline ? '' : fileId ? 'Sermon notes file attached. ' : 'No outline. '}${description ? 'Description included.' : 'No description, one is needed.'} Claude will set up ${day.services} within the hour.`, 'prep', { Click: PAGES });
  return [true, `Thanks! ${day.label} is set to “${title}”. It will be set up automatically within the hour, and Ilan has been notified.`];
}
// The Spanish OBS streams with the channel's reusable "Default stream key", so new Spanish events are bound to it.
// Found by name among the channel's keys; else the key the last broadcast used; remembered in KV once found.
const ES_KEY_NAME = 'Default stream key';
async function esStreamId(env, prev) {
  const list = await ytApi(env, 'es', 'GET', 'liveStreams?part=snippet,contentDetails&mine=true&maxResults=50').catch(() => null);
  const items = (list && list.items) || [];
  const named = items.find(x => x.snippet && x.snippet.title === ES_KEY_NAME) || items.find(x => x.contentDetails && x.contentDetails.isReusable && items.length === 1);
  const id = (named && named.id) || (prev && prev.contentDetails && prev.contentDetails.boundStreamId) || await env.STATE.get('es_stream_id');
  if (id && id !== await env.STATE.get('es_stream_id')) await env.STATE.put('es_stream_id', id);
  return id || null;
}
const ytId = u => { const m = u && String(u).match(/(?:live\/|v=|youtu\.be\/)([\w-]{11})/); return m ? m[1] : null; };
async function spanishEnsure(env, svc, date, create) {
  if (!(await env.STATE.get('yt_tok_es'))) return { ok: false, error: 'Spanish channel not connected' };
  const prep = await prepJson();
  const row = prep && (prep.services || []).find(x => x.key === svc.key && x.date === date);
  const title = ES_TITLE(row && row.title && !/waiting/i.test(row.title) ? row.title : null);
  const when = utcIso(date, svc.start);
  const up = await ytApi(env, 'es', 'GET', 'liveBroadcasts?part=snippet,contentDetails,status&broadcastStatus=upcoming&broadcastType=all&maxResults=25');
  let b = (up.items || []).find(x => x.snippet.scheduledStartTime === when);
  if (!b && row && ytId(row.spanish)) {
    const own = await ytApi(env, 'es', 'GET', 'liveBroadcasts?part=snippet,contentDetails,status&id=' + ytId(row.spanish));
    b = (own.items || [])[0]; // made by hand this week: keep it
  }
  if (!b) {
    if (!create) return { ok: true, exists: false, title, when };
    const last = await ytApi(env, 'es', 'GET', 'liveBroadcasts?part=contentDetails,status&broadcastStatus=completed&broadcastType=all&maxResults=1');
    const prev = (last.items || [])[0];
    const streamId = await esStreamId(env, prev);
    if (!streamId) return { ok: false, error: 'couldn\'t find the Spanish channel\'s "Default stream key"' };
    const cd = (prev && prev.contentDetails) || {};
    b = await ytApi(env, 'es', 'POST', 'liveBroadcasts?part=snippet,contentDetails,status', {
      snippet: { title, scheduledStartTime: when },
      status: { privacyStatus: (prev && prev.status && prev.status.privacyStatus) || 'public', selfDeclaredMadeForKids: false },
      contentDetails: { enableAutoStart: true, enableAutoStop: true, enableDvr: cd.enableDvr !== false, enableEmbed: cd.enableEmbed !== false,
        latencyPreference: cd.latencyPreference || 'normal', recordFromStart: true } });
    await ytApi(env, 'es', 'POST', 'liveBroadcasts/bind?part=id,contentDetails&id=' + b.id + '&streamId=' + streamId);
    await env.STATE.put('es_link_' + date + '_' + svc.key, 'https://youtube.com/live/' + b.id, { expirationTtl: 14 * 86400 });
    return { ok: true, created: true, id: b.id, link: 'https://youtube.com/live/' + b.id, title, when, autoStart: true, autoStop: true };
  }
  // Exists: sync the title once the message title is known, and report Auto-start/Auto-stop.
  if (title !== b.snippet.title && !title.startsWith('Servicio')) {
    await ytApi(env, 'es', 'PUT', 'liveBroadcasts?part=snippet', { id: b.id, snippet: { title, scheduledStartTime: b.snippet.scheduledStartTime, description: b.snippet.description || '' } });
  }
  if (!(await env.STATE.get('es_link_' + date + '_' + svc.key))) await env.STATE.put('es_link_' + date + '_' + svc.key, 'https://youtube.com/live/' + b.id, { expirationTtl: 14 * 86400 });
  return { ok: true, exists: true, id: b.id, link: 'https://youtube.com/live/' + b.id, title, when: b.snippet.scheduledStartTime, autoStart: !!b.contentDetails.enableAutoStart, autoStop: !!b.contentDetails.enableAutoStop };
}
// Noon the day before each Spanish service: create the broadcast if it isn't there yet.
async function checkSpanishCreate(env, ts) {
  const now = denverClock(ts);
  if (now.min < 12 * 60 || now.min > 12 * 60 + 20 || !env.YT_CLIENT_ID) return 'nothing due';
  return dueOnce(env, 'escreate_' + denverDate(ts), now.min, 12 * 60, 20, () => spanishCreateRun(env, ts));
}
async function spanishCreateRun(env, ts) {
  const date = S.addDays(denverDate(ts), 1);
  const out = [];
  for (const s of S.servicesOn(SCHED || S.FALLBACK, date).filter(x => x.spanish && !x.replay)) {
    const r = await spanishEnsure(env, { key: s.key, start: s.start }, date, true).catch(e => ({ ok: false, error: e.message }));
    if (!r.ok) await notify(`⚠️ Couldn't set up the Spanish YouTube event for ${s.label} tomorrow: ${r.error}. Create it by hand in YouTube Studio (Auto-start and Auto-stop on).`, 'youtube,warning');
    out.push(r);
  }
  return out;
}

// ---------- Unlist live archives on the English channel ----------
// 15 minutes after the day's last live service: unlist that day's live recordings except the last one; the last
// one waits for the edited upload (Monday after Sunday, Thursday after Wednesday) and is unlisted once a new
// regular video appears in the channel's videos-only playlist.
async function setUnlisted(env, id) {
  const v = await ytApi(env, 'en', 'GET', 'videos?part=status&id=' + id);
  const s = v.items && v.items[0] && v.items[0].status;
  if (!s || s.privacyStatus !== 'public') return false;
  await ytApi(env, 'en', 'PUT', 'videos?part=status', { id, status: { ...s, privacyStatus: 'unlisted' } });
  return true;
}
async function checkArchives(env, ts) {
  if (!(await env.STATE.get('yt_tok_en'))) return 'not connected';
  const now = denverClock(ts), date = denverDate(ts);
  const last = SERVICES.find(x => x.last);
  const out = [];
  if (last && now.min >= last.end + 15 && now.min <= last.end + 35) out.push(await dueOnce(env, 'unlist_' + date, now.min, last.end + 15, 20, async () => {
    const j = await ytApi(env, 'en', 'GET', 'liveBroadcasts?part=snippet&broadcastStatus=completed&broadcastType=all&maxResults=10');
    const todays = (j.items || []).filter(b => b.snippet.actualStartTime && denverDate(Date.parse(b.snippet.actualStartTime)) === date)
      .sort((a, b) => Date.parse(a.snippet.actualStartTime) - Date.parse(b.snippet.actualStartTime));
    const keep = todays[todays.length - 1];
    const done = [], failed = [];
    for (const b of todays) {
      if (b === keep) continue;
      const when = clock(Date.parse(b.snippet.actualStartTime) / 1000);
      try { if (await setUnlisted(env, b.id)) done.push(when); } catch (e) { failed.push(when); }
    }
    if (keep) {
      const pend = JSON.parse(await env.STATE.get('yt_pending_unlist') || '[]');
      pend.push({ id: keep.id, label: last.label, after: Math.floor(ts / 1000) });
      await env.STATE.put('yt_pending_unlist', JSON.stringify(pend.slice(-6)));
    }
    if (failed.length) await notify(`⚠️ Couldn't unlist today's earlier live recordings on YouTube (started ${failed.join(', ')}). Set them to Unlisted in YouTube Studio.`, 'youtube,warning');
    return 'unlisted ' + done.length;
  }));
  // Every 30 minutes: has an edited upload appeared? Then unlist the waiting live recordings.
  if (now.min % 30 === 7) {
    const pend = JSON.parse(await env.STATE.get('yt_pending_unlist') || '[]');
    if (pend.length && env.YOUTUBE_API_KEY) {
      const pl = await ytGet(env, 'playlistItems?part=contentDetails&playlistId=UULF' + YT_CHANNEL.slice(2) + '&maxResults=1');
      const newest = pl.items && pl.items[0] && Date.parse(pl.items[0].contentDetails.videoPublishedAt) / 1000;
      const ready = pend.filter(p => newest && newest > p.after);
      for (const p of ready) {
        try { await setUnlisted(env, p.id); }
        catch (e) { await notify(`⚠️ The edited upload is on YouTube, but I couldn't unlist the ${p.label} live recording. Set it to Unlisted in YouTube Studio.`, 'youtube,warning'); }
      }
      if (ready.length) await env.STATE.put('yt_pending_unlist', JSON.stringify(pend.filter(p => !ready.includes(p))));
      out.push('pending ' + pend.length + ', unlisted ' + ready.length);
    }
  }
  return out.filter(x => x !== 'nothing due' && x !== 'already done').join('; ') || 'nothing due';
}

// ---------- Day-before check: is tomorrow's setup finished? ----------
// 8:00 pm the day before each service day (one message), and again at noon on the day only if something was missing.
const normUrl = u => String(u || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '').toLowerCase();
async function shareTarget(url) {
  const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(6000) });
  return r.headers.get('location') || '';
}
const SHARE = { outline: 'https://abundantlivingfaithcente.subspla.sh/7w3q4wb', spanish: 'https://abundantlivingfaithcente.subspla.sh/4qr3bkf' };
async function setupCheck(env, date) {
  const svcs = S.servicesOn(SCHED || S.FALLBACK, date);
  if (!svcs.length) return null;
  const live = svcs.filter(s => !s.replay), first = live[0], items = [];
  const add = (ok, text) => items.push({ ok, text });
  const prep = await prepJson();
  const rows = prep ? (prep.services || []).filter(x => x.date === date) : [];
  const row = first ? rows.find(x => x.key === first.key) : null;
  const title = row && row.title && !/waiting/i.test(row.title) ? row.title : null;
  if (live.length) {
    const notDone = live.filter(s => { const r = rows.find(x => x.key === s.key); return !r || r.subsplash !== 'Done'; });
    add(!notDone.length, notDone.length ? `Subsplash: ${notDone.map(s => s.short).join(', ')} not scheduled yet` : `Subsplash stream${live.length > 1 ? 's' : ''} scheduled`);
    const outline = await shareTarget(SHARE.outline).catch(() => '');
    if (row && !row.outline && row.outlineToBuild) add(false, 'Message Outline: drafted from the notes, not built in Subsplash yet'); else
    if (row && row.kind === 'oneoff' && !row.outline) add(true, 'Message Outline: none for this one-off event'); else
    add(!!row && !!row.outline && normUrl(outline) === normUrl(row.outline), !row || !row.outline ? 'Message Outline: no outline yet' : normUrl(outline) === normUrl(row.outline) ? 'Message Outline link points to this week\'s outline' : 'Message Outline link still points to an older outline');
    const esLink = (row && row.spanish) || (first.spanish ? await env.STATE.get('es_link_' + date + '_' + first.key) : null);
    if (first.spanish) {
      const tgt = await shareTarget(SHARE.spanish).catch(() => '');
      add(!!esLink && ytId(tgt) === ytId(esLink), !esLink ? 'Escuche en Español: no Spanish link yet' : ytId(tgt) === ytId(esLink) ? 'Escuche en Español link points to this week\'s Spanish stream' : 'Escuche en Español link still points to an older Spanish stream');
      let es = null;
      if (await env.STATE.get('yt_tok_es')) es = await spanishEnsure(env, first, date, false).catch(e => ({ ok: false, error: e.message }));
      if (es && es.ok && (es.exists || es.created)) add(es.autoStart && es.autoStop, `Spanish YouTube event ${es.autoStart && es.autoStop ? 'scheduled, Auto-start and Auto-stop on' : 'scheduled, but Auto-start or Auto-stop is off'}`);
      else if (es && es.ok) add(false, 'Spanish YouTube event not created yet');
      else if (esLink && env.YOUTUBE_API_KEY) {
        const v = await ytGet(env, 'videos?part=snippet,liveStreamingDetails&id=' + ytId(esLink)).catch(() => ({}));
        const it = (v.items || [])[0];
        add(!!it && it.snippet.liveBroadcastContent === 'upcoming', it ? 'Spanish YouTube event scheduled (Auto-start can\'t be checked without the sign-in)' : 'Spanish YouTube link not found on YouTube');
      }
    }
    if (await env.STATE.get('restream_tokens')) {
      const ev = await readEvent(env).catch(() => null);
      add(!!ev && !!title && ev.title.includes(title), !ev ? 'Restream: no reusable stream found' : !title ? 'Restream title: message title not known yet' : ev.title.includes(title) ? 'Restream title updated' : `Restream title still “${ev.title.replace(/^#ChurchOnline \| | \| Abundant Church$/g, '')}”`);
      const chans = await readChannels(env).catch(() => []);
      const need = { YouTube: YT, Facebook: FB, Subsplash: SUB }; if (first.ktsm) need.KTSM = KTSM;
      const off = Object.keys(need).filter(k => !chans.some(c => need[k](c) && c.enabled));
      add(!off.length, off.length ? `Restream: ${off.join(', ')} not turned on yet` : 'Restream destinations on (' + Object.keys(need).join(', ') + ')');
    }
  }
  const rep = svcs.find(s => s.replay);
  if (rep && await env.STATE.get('restream_tokens')) {
    // ok: null = Restream couldn't be read, so the replay's state is unknown (never reported as missing).
    const st = await replayState(env, date, rep).catch(() => null);
    items.push(st ? { ok: st.ok, text: st.text, playing: !!st.playing } : { ok: null, text: 'Couldn\'t read Restream to check the replay just now' });
  }
  return { date, label: (first || rep).label, items, ok: items.every(i => i.ok !== false), at: Math.floor(Date.now() / 1000) };
}
// ---------- Replay days (Saturday): is the pre-recorded stream scheduled in Restream, at the right time? ----------
// Throws if Restream can't be read, so callers can retry instead of reporting a replay as missing.
async function replayState(env, date, rep) {
  const [r, ip, ch, names] = await Promise.all([rsGet(env, '/v2/user/events/upcoming'), rsGet(env, '/v2/user/events/in-progress').catch(() => null),
    rsGet(env, '/v2/user/channel/all').catch(() => null), platformNames(env).catch(() => ({}))]);
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('Restream said ' + r.status);
  const name = S.DAY_NAMES[rep.day] + ' replay';
  // A replay leaves the upcoming list once it starts and shows up as in progress instead (not the RTMP live stream,
  // which is "instant"). It counts as found, and playing.
  const evAt = e => e.scheduledFor || e.startedAt || 0;
  const onDay = e => evAt(e) && denverDate(evAt(e) * 1000) === date;
  const playing = ip && ip.status === 200 && Array.isArray(ip.body) ? ip.body.filter(e => !e.isInstant && onDay(e)) : [];
  const ev = playing.concat(r.body.filter(e => e.scheduledFor && onDay(e))).sort((a, b) => evAt(a) - evAt(b))[0];
  if (!ev) return { ok: false, scheduled: false, text: name + ' not scheduled in Restream yet' };
  if (playing.includes(ev)) return { ok: true, scheduled: true, playing: true, at: evAt(ev), dests: null, fix: '', text: `${name} playing in Restream now (started ${clock(evAt(ev))})` };
  // The replay goes out 10 minutes before the service time, like a live Go Live; anything from 15 minutes early to on time is fine.
  const early = rep.start - denverClock(ev.scheduledFor * 1000).min, timeOk = early >= 0 && early <= 15;
  // Where it will go: YouTube, Facebook and the church app (Subsplash) must be selected on the scheduled replay itself.
  // missing = null when the channel list couldn't be read: unknown, never reported as off.
  let missing = null;
  if (ch && ch.status === 200 && Array.isArray(ch.body) && ch.body.length && Object.keys(names).length) {
    const ids = new Set((ev.destinations || []).map(d => String(d.channelId)));
    const chans = ch.body.map(c => ({ name: c.displayName, platform: names[c.streamingPlatformId] || '', on: ids.has(String(c.id)) }));
    const need = { YouTube: YT, Facebook: FB, Subsplash: SUB };
    missing = Object.keys(need).filter(k => !chans.some(c => need[k](c) && c.on));
  }
  const list = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1] : a[0];
  const destBad = !!(missing && missing.length), when = clock(ev.scheduledFor);
  const probs = [], fix = [];
  if (!timeOk) { probs.push('the service time is ' + S.clock(rep.start)); fix.push('Fix the start time in Restream.'); }
  if (destBad) { probs.push(list(missing) + (missing.length > 1 ? ' are' : ' is') + ' turned off'); fix.push('Turn ' + (missing.length > 1 ? 'them' : 'it') + ' on for the scheduled replay in Restream.'); }
  return { ok: timeOk && !destBad, scheduled: true, at: ev.scheduledFor, dests: missing ? !destBad : null, fix: fix.join(' '),
    text: probs.length ? `${name} is scheduled in Restream for ${when}, but ${probs.join(' and ')}` : `${name} scheduled in Restream (${when})` };
}
// ✅ once, as soon as the replay shows up in Restream (looked for every 30 minutes, today and tomorrow).
// ⚠️ at 10:00 am and again at 2:00 pm on the day if it's still missing or at the wrong time.
async function checkReplay(env, ts) {
  if (!(await env.STATE.get('restream_tokens'))) return 'not connected';
  const now = denverClock(ts), today = denverDate(ts), out = [];
  for (const d of [0, 1]) {
    const date = S.addDays(today, d), rep = S.servicesOn(SCHED || S.FALLBACK, date).find(x => x.replay);
    if (!rep || (d === 0 && now.min >= rep.start)) continue;
    const when = d === 0 ? 'today' : 'tomorrow', label = rep.label;
    const warnMin = d === 0 ? [10 * 60, 14 * 60].find(m => m < rep.start - 30 && now.min >= m && now.min <= m + 20) : undefined;
    if (warnMin !== undefined) {
      out.push(await dueOnce(env, 'replaywarn_' + date + '_' + warnMin, now.min, warnMin, 20, async () => {
        const st = await replayState(env, date, rep);
        if (st.ok) return 'scheduled';
        const again = warnMin < 14 * 60 && rep.start - 30 > 14 * 60 ? ' I\'ll check again at 2:00 pm.' : '';
        await notify(st.scheduled ? `⚠️ ${label} today: ${st.text}. ${st.fix}` : `⚠️ ${label} today isn't scheduled in Restream yet. Upload the midweek recording to Restream, then ask Claude to schedule the replay.${again}`, 'setup,warning');
        return 'warned';
      }));
    }
    if (now.min % 30 === 0 && !(await env.STATE.get('replay_ok_' + date))) {
      const st = await replayState(env, date, rep).catch(() => null);
      if (st && st.ok) {
        await env.STATE.put('replay_ok_' + date, '1', { expirationTtl: 3 * 86400 });
        await notify(`✅ ${label} ${when} is scheduled in Restream for ${clock(st.at)}${st.dests ? ', going to YouTube, Facebook and Subsplash' : ''}.`, 'setup,ok');
        out.push('announced');
      }
    }
  }
  return out.join('; ') || 'nothing due';
}
async function checkSetup(env, ts) {
  const now = denverClock(ts), today = denverDate(ts);
  let date, retry = false;
  // A day with only a replay (Saturday) has its own checks (checkReplay).
  const replayOnly = d => { const l = S.servicesOn(SCHED || S.FALLBACK, d); return l.length > 0 && l.every(x => x.replay); };
  // Day-before check at 8:30 pm (after the 8:00 pm automatic setup has had time to finish). If it found something
  // missing, the day is checked again before its first service: 7:00 am when that service is before 12:30, else noon.
  let at;
  if (now.min >= 20 * 60 + 30 && now.min <= 20 * 60 + 50) { at = 20 * 60 + 30; date = S.addDays(today, 1); }
  else if (now.min >= recheckAt(today) && now.min <= recheckAt(today) + 20) { at = recheckAt(today); date = today; retry = true; }
  else return 'nothing due';
  if (replayOnly(date)) return 'replay day: see checkReplay';
  return dueOnce(env, 'setup_' + date + '_' + at, now.min, at, 20, () => setupRun(env, date, today, retry));
}
function recheckAt(date) {
  const first = S.servicesOn(SCHED || S.FALLBACK, date).filter(x => !x.replay).sort((a, b) => a.start - b.start)[0];
  return first && first.start < 12 * 60 + 30 ? 7 * 60 : 12 * 60;
}
async function setupRun(env, date, today, retry) {
  if (retry) { const prev = JSON.parse(await env.STATE.get('setup_' + date) || 'null'); if (!prev || prev.ok) return 'no retry needed'; }
  const r = await setupCheck(env, date);
  if (!r) return 'no service';
  await env.STATE.put('setup_' + date, JSON.stringify(r), { expirationTtl: 3 * 86400 });
  const dayName = date === today ? 'today' : 'tomorrow';
  // All good at 8 pm is silent (the setup run already said so); a noon re-check that clears an earlier ⚠️ says so.
  if (r.ok) { if (retry) await notify(`✅ ${r.label} today is good to go now: ${r.items.map(i => i.text).join('; ')}.`, 'setup,ok'); }
  else await notify(`⚠️ ${r.label} ${dayName}: setup isn't finished.\n` + r.items.filter(i => i.ok === false).map(i => '• ' + i.text).join('\n') + (date === today ? '' : `\nI'll check again at ${recheckAt(date) === 7 * 60 ? '7:00 am' : 'noon'} tomorrow.`), 'setup,warning');
  return r.ok ? 'ok' : 'missing';
}

// ---------- Shared: Companion's latest report (one poll per run) ----------
let LATEST = undefined;
async function latestStatus() {
  if (LATEST !== undefined) return LATEST;
  const s = await statusSeries('10m').catch(() => []);
  LATEST = s.length ? s[s.length - 1] : null;
  return LATEST;
}

// ---------- Extended services: turn destinations off once the stream has really stopped ----------
const OFF_MATCH = { YouTube: YT, Facebook: FB, Subsplash: SUB, KTSM };
async function checkDeferred(env, ts) {
  const raw = await env.STATE.get('deferred_off');
  if (!raw) return 'nothing deferred';
  const d = JSON.parse(raw), latest = await latestStatus();
  if (latest && latest.j.live === '1') return 'still live';
  const check = { label: d.label, remove: d.remove, off: Object.fromEntries(d.off.map(k => [k, OFF_MATCH[k]])) };
  const res = await removeDestinations(env, check).catch(e => ({ removed: [], failed: String(e.message || e) }));
  const left = destProblems(check, await readChannels(env));
  if (!left.length) {
    await env.STATE.delete('deferred_off');
    if (res.removed.length) await notify(`✅ ${d.label} is over (it ran long): turned off ${res.removed.join(', ')} in Restream.`, 'restream,destinations');
    return 'removed';
  }
  if (ts / 1000 - d.at > 3 * 3600) { await env.STATE.delete('deferred_off'); await notify(`⚠️ ${d.label} ran long and I couldn't turn off ${left.join(', ')} in Restream${res.failed ? ' (' + res.failed + ')' : ''}. Turn ${left.length > 1 ? 'them' : 'it'} off by hand.`, 'restream,destinations'); return 'gave up'; }
  return 'retrying';
}

// ---------- Silent audio (Companion counts seconds of silence from OBS's peak meters) ----------
// aud_en: seconds the English program audio (OBS "Blackmagic_Device") has stayed below the silence level;
// aud_es: the same for the interpreter's mic on the Spanish Mac ("AKG"). One alert per silence, then an all-clear.
const SILENT_SEC = 60, SILENT_SEC_ES = 180; // the interpreter pauses during worship songs
async function checkAudio(env, ts) {
  const now = denverClock(ts), date = denverDate(ts);
  const svc = SERVICES.find(x => now.min >= x.start - 10 && now.min <= x.end + 60);
  if (!svc) return 'not in a service';
  const latest = await latestStatus();
  if (!latest || latest.j.live !== '1' || ts / 1000 - latest.time > 180) return 'not live';
  const en = Number(latest.j.aud_en || 0), es = Number(latest.j.aud_es || 0);
  const spOn = !!latest.j.spanish && latest.j.spanish !== 'Off-Air';
  let st = JSON.parse(await env.STATE.get('aud') || 'null');
  if (!st || st.date !== date) st = { date, en: false, es: false };
  const was = JSON.stringify(st);
  if (!st.en && en >= SILENT_SEC) { st.en = true; await notify(`🔇 ${svc.label}: no sound on the stream for ${Math.round(en / 60) || 1} min. OBS hears silence from the program feed; check the soundboard feed to the HyperDeck and ATEM.`, 'audio,warning'); }
  else if (st.en && en === 0) { st.en = false; await notify(`🔊 ${svc.label}: sound is back on the stream.`, 'audio,ok'); }
  if (!st.es && spOn && es >= SILENT_SEC_ES) { st.es = true; await notify(`🔇 ${svc.label}: the Spanish stream has had no sound from the interpreter's mic for ${Math.round(es / 60) || 1} min. Check the AKG mic on the Spanish Mac.`, 'audio,warning'); }
  else if (st.es && (es === 0 || !spOn)) { st.es = false; if (spOn) await notify(`🔊 ${svc.label}: the interpreter's mic has sound again.`, 'audio,ok'); }
  if (JSON.stringify(st) !== was) await env.STATE.put('aud', JSON.stringify(st), { expirationTtl: 2 * 86400 });
  return 'en ' + en + 's, es ' + es + 's';
}

// ---------- Extend button: what really happened ----------
// Companion reports extend_min (minutes queued before the normal end) and end_until (the new end, epoch seconds, set at
// the normal end; -1 while an extended stream winds down). Dec 31, 2026: a press was confirmed as "worked" on a service
// whose End ignored it. So a press is only "received" until Companion has passed the normal end and kept streaming; then
// it is confirmed. A stream that stops before the promised end is an urgent alert. Kept in ext_seen for the day.
async function checkExtend(env, ts) {
  const now = denverClock(ts), date = denverDate(ts);
  const latest = await latestStatus();
  const raw = await env.STATE.get('ext_seen');
  let seen = raw ? JSON.parse(raw) : null;
  if (seen && seen.date !== date) seen = null;
  if (!latest || ts / 1000 - latest.time > 180) return 'no fresh status';
  const live = latest.j.live === '1', until = Math.max(0, Number(latest.j.end_until || 0)), ext = Number(latest.j.extend_min || 0);
  const at = min => Math.floor(Date.parse(utcIso(date, min)) / 1000);
  const save = x => env.STATE.put('ext_seen', JSON.stringify(x), { expirationTtl: 86400 });
  const starts = SERVICES.slice().sort((a, b) => b.start - a.start);
  // Which service runs long: with a new end, the latest one whose normal end came first; before that, the one under way.
  const svc = until ? starts.find(x => at(x.end) <= until && now.min >= x.end - 1) : starts.find(x => now.min >= x.start - 10 && now.min <= x.end + 2);

  if (live && svc && (until || ext > 0)) {
    const base = at(svc.end), eff = until || base + ext * 60, total = Math.round((eff - base) / 60);
    const next = starts.filter(x => x.start > svc.start).pop();
    const bumps = next && eff > at(next.start - 10) - 60 ? ` ${next.label} goes live by itself about 4 minutes after that.` : '';
    // Pressed after the normal end had already begun: that stream is stopping.
    if (!until && latest.time >= base + 20) {
      if (seen && seen.late === svc.key) return 'pressed too late';
      await notify(`⚠️ Extend was pressed too late for ${svc.label}: it was already ending. To keep streaming, hold START STREAM once it has stopped.`, 'extend,warning', { Priority: 'urgent' });
      await save({ date, key: svc.key, late: svc.key });
      return 'pressed too late';
    }
    const same = seen && seen.key === svc.key && seen.until;
    if (until && !(same && seen.held && eff <= seen.until + 30)) {
      await notify(`✅ ${same && seen.held ? 'Extended again' : 'Extend is holding'}: ${svc.label} is past its normal end and still live. It now ends at ${clock(eff)} (+${total} min).${bumps}`, 'extend,ok');
      await save({ date, key: svc.key, label: svc.label, until: eff, held: true, next: bumps ? next.key : null });
      return 'holding to ' + clock(eff);
    }
    if (!until && !(same && eff <= seen.until + 30)) {
      await notify(`⏱️ Extend received: ${svc.label} should end at ${clock(eff)} instead of ${clock(base)} (+${total} min). I'll confirm at ${clock(base)} that it's holding.`, 'extend');
      await save({ date, key: svc.key, label: svc.label, until: eff, held: false, next: bumps ? next.key : null });
      return 'received, to ' + clock(eff);
    }
    return 'extended to ' + clock(eff);
  }
  if (!seen || !seen.until) return 'no extension';
  if (!live && !seen.ended) {
    if (latest.time < seen.until - 30) {
      await notify(`⚠️ ${seen.label} stopped streaming early: it was extended to ${clock(seen.until)}. If the service is still going, hold START STREAM in Companion now.`, 'extend,warning', { Priority: 'urgent' });
      await env.STATE.delete('ext_seen');
      return 'stopped early';
    }
    if (seen.next) { seen.ended = true; await save(seen); return 'ended, next service to come'; }
    await env.STATE.delete('ext_seen');
    return 'ended';
  }
  if (live && seen.ended) {
    const n = SERVICES.find(x => x.key === seen.next);
    await env.STATE.delete('ext_seen');
    if (n) await notify(`🟢 ${n.label} is live, after ${seen.label} ran long.`, 'extend,ok');
    return 'next service live';
  }
  return 'winding down';
}

// ---------- YouTube's own view of the stream (needs the YouTube sign-ins) ----------
// The active broadcast's bound stream reports YouTube's ingestion health (good / ok / bad / noData) and issues
// such as a low bitrate. Asked only during service windows.
async function ytHealth(env, ch) {
  if (!(await env.STATE.get('yt_tok_' + ch))) return null;
  const b = await ytApi(env, ch, 'GET', 'liveBroadcasts?part=id,contentDetails&broadcastStatus=active&broadcastType=all&maxResults=5');
  const it = (b.items || []).find(x => x.contentDetails && x.contentDetails.boundStreamId);
  if (!it) return { status: 'none' };
  const s = await ytApi(env, ch, 'GET', 'liveStreams?part=status&id=' + it.contentDetails.boundStreamId);
  const h = s.items && s.items[0] && s.items[0].status && s.items[0].status.healthStatus;
  if (!h) return { status: 'noData', broadcast: it.id };
  return { status: h.status, broadcast: it.id, issues: (h.configurationIssues || []).map(i => ({ severity: i.severity, reason: i.reason, text: i.description || i.reason })).slice(0, 4) };
}
// Every 5 minutes during a service: alert once if YouTube reports bad health twice in a row.
async function checkYtHealth(env, ts) {
  const now = denverClock(ts);
  const svc = SERVICES.find(x => now.min >= x.start && now.min <= x.end);
  if (!svc || now.min % 5 !== 3) return 'nothing due';
  const out = [];
  for (const ch of svc.spanish ? ['en', 'es'] : ['en']) {
    const h = await ytHealth(env, ch).catch(() => null);
    if (!h) continue;
    const key = 'yth_' + denverDate(ts) + '_' + svc.key + '_' + ch, prev = await env.STATE.get(key);
    if (h.status === 'bad') {
      if (prev === 'bad1') {
        await env.STATE.put(key, 'alerted', { expirationTtl: 86400 });
        const why = (h.issues || []).filter(i => i.severity !== 'info').map(i => i.text).slice(0, 2).join('; ');
        await notify(`⚠️ ${svc.label}: YouTube says the ${ch === 'es' ? 'Spanish' : 'English'} stream's health is bad${why ? ': ' + why : ''}. Viewers may see buffering.`, 'youtube,health');
      } else if (!prev) await env.STATE.put(key, 'bad1', { expirationTtl: 86400 });
    } else if (prev === 'bad1') await env.STATE.delete(key);
    out.push(ch + ' ' + h.status);
  }
  return out.join(', ') || 'not connected';
}

// ---------- Monday digest (9:00 am): last week's services and what this week needs ----------
async function checkDigest(env, ts) {
  const now = denverClock(ts);
  if (now.day !== 1 || now.min < 9 * 60 || now.min > 9 * 60 + 30) return 'nothing due';
  return dueOnce(env, 'digest_' + denverDate(ts), now.min, 9 * 60, 30, () => digestRun(env, ts));
}
async function digestRun(env, ts) {
  const today = denverDate(ts), weekAgo = S.addDays(today, -7), twoAgo = S.addDays(today, -14);
  const hist = JSON.parse(await env.STATE.get('history') || '[]');
  const last = hist.filter(h => h.date >= weekAgo && h.date < today), prev = hist.filter(h => h.date >= twoAgo && h.date < weekAgo);
  const lines = [];
  if (last.length) {
    const svcLines = last.slice().reverse().map(h => {
      const p = prev.find(x => x.label === h.label);
      const diff = h.peakViewers && p && p.peakViewers ? h.peakViewers - p.peakViewers : null;
      return `${h.label} ${h.peakViewers || '?'}${diff === null ? '' : diff >= 0 ? ' (up ' + diff + ')' : ' (down ' + (-diff) + ')'}`;
    });
    lines.push('Peak YouTube viewers: ' + svcLines.join(', ') + '.');
    const issues = last.filter(h => !h.ok);
    lines.push(issues.length ? 'Needed attention: ' + issues.map(h => h.label + (h.switches ? ' (OBS backup)' : h.bothDownMin ? ' (outage)' : h.alerts ? ' (' + h.alerts + ' alert' + (h.alerts > 1 ? 's' : '') + ')' : '')).join(', ') + '.' : 'Every service ran clean.');
  } else lines.push('No services recorded last week.');
  const prep = await prepJson();
  const up = [];
  for (let d = 0; d < 7; d++) {
    const date = S.addDays(today, d);
    for (const s of S.servicesOn(SCHED || S.FALLBACK, date)) {
      const row = prep && (prep.services || []).find(x => x.key === s.key && x.date === date);
      up.push(`${s.short}${s.replay ? ' replay' : ''}${row && /ready|done/i.test(row.status) ? '' : row && row.status === 'Info in' ? ' (info in, setup to do)' : s.replay ? '' : ' (needs info)'}`);
    }
  }
  lines.push('This week: ' + (up.length ? up.join(', ') : 'no services scheduled') + '.');
  await notify('📊 Weekly stream digest\n' + lines.join('\n'), 'digest', { Priority: 'low' });
  return 'sent';
}

export default {
  // Runs every minute: renew the Restream sign-in when needed; heartbeat check every 5 minutes.
  async scheduled(event, env, ctx) {
    NTFY_AUTH = env.NTFY_TOKEN || null; ENV_REF = env;
    await loadSchedule(env); plan(event.scheduledTime || Date.now());
    const min = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    const jobs = [];
    if (env.STATE && env.RESTREAM_CLIENT_ID) jobs.push(refreshIfNeeded(env).then(() => checkDestinations(env, event.scheduledTime || Date.now())));
    jobs.push(checkRestartReminder(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(checkYouTube(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(checkEmergency(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(trackService(env, event.scheduledTime || Date.now()));
    if (env.STATE) jobs.push(writeHistory(env, event.scheduledTime || Date.now()));
    const ts = event.scheduledTime || Date.now();
    LATEST = undefined;
    if (env.STATE) jobs.push(checkFeed(env, ts), checkAudio(env, ts), checkExtend(env, ts), checkDeferred(env, ts), checkDigest(env, ts));
    if (env.STATE && env.YT_CLIENT_ID) jobs.push(checkYtHealth(env, ts));
    jobs.push(checkHealthArrived(env, ts));
    if (env.STATE) jobs.push(checkSetup(env, ts), checkNotes(env, ts), checkReplay(env, ts));
    if (env.STATE && env.YT_CLIENT_ID) jobs.push(checkSpanishCreate(env, ts), checkArchives(env, ts));
    if (env.STATE && min === 41) jobs.push(teachings(env, ts)); // hourly, so the form's info is saved before it is cleared
    if (env.STATE && min % 5 === 2) jobs.push(checkFilesStall(env, ts), checkPull(env, ts));
    if (min % 5 === 0) jobs.push(checkHeartbeat(false).then(
      // Record the result hourly, or whenever it acted (saves KV writes: the free plan allows 1,000 a day).
      r => env.STATE && (min === 0 || r.action !== 'none') && env.STATE.put('hb_last', JSON.stringify({ at: new Date().toISOString(), ok: true, action: r.action })),
      e => env.STATE && env.STATE.put('hb_last', JSON.stringify({ at: new Date().toISOString(), ok: false, error: String(e && e.message || e) }))));
    // A job that throws is retried by its own window; log it so failures show in the worker's logs.
    ctx.waitUntil(Promise.allSettled(jobs).then(rs => rs.forEach((r, i) => { if (r.status === 'rejected') console.error('job ' + i + ' failed:', String(r.reason && r.reason.message || r.reason)); })));
  },
  // Visiting the worker's URL shows the current check without sending anything.
  async fetch(req, env, ctx) {
    NTFY_AUTH = env.NTFY_TOKEN || null;
    await loadSchedule(env); plan(Date.now());
    const path = new URL(req.url).pathname;
    ENV_REF = env;
    if (path === '/prep') return new Response(JSON.stringify(await prepJson()), { headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'no-store' } });
    if (path === '/prep/form') return new Response(formPage(env, null, false, await knownNotes(env, true).catch(() => [])), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
    const pjson = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    if (path === '/prep/check' && req.method === 'POST') {
      const k = 'code_bad_' + denverDate(Date.now()), bad = Number(await env.STATE.get(k) || 0);
      if (bad >= 50) return pjson({ ok: false, error: 'Too many tries today. Ask Ilan for help.' });
      if (codeOk(env, req.headers.get('x-code'))) return pjson({ ok: true });
      await env.STATE.put(k, String(bad + 1), { expirationTtl: 2 * 86400 });
      return pjson({ ok: false, error: 'That passcode didn\'t match.' });
    }
    if (req.method === 'POST' && ['/prep/draft', '/prep/describe', '/prep/file'].includes(path)) {
      const fn = path === '/prep/draft' ? prepDraft : path === '/prep/describe' ? prepDescribe : prepFile;
      try { return pjson(await fn(req, env)); } catch (e) { return pjson({ ok: false, error: 'Drafting failed: ' + String(e.message || e).slice(0, 160) }); }
    }
    if (path === '/teachings') return teachingsRoute(env);
    if (path === '/prep/speaker') return pjson(await prepSpeaker(env, new URL(req.url).searchParams.get('date')));
    if (path === '/prep/pending') return pjson({ now: new Date().toISOString(), pending: await prepPending(env) });
    if (path === '/prep/status' && req.method === 'POST') return pjson(await prepStatus(req, env));
    if (path === '/prep/outline') {
      // The drafted fill-in outline for a service day (?date=YYYY-MM-DD), shown as HTML and as code to paste into Subsplash.
      const subs = JSON.parse(await env.STATE.get('prep_sub') || '{}'), sub = subs[new URL(req.url).searchParams.get('date') || ''];
      const d = sub && sub.draft ? JSON.parse(await env.STATE.get('draft_' + sub.draft) || 'null') : null;
      if (!d) return html('<p>No drafted outline for that day.</p>', 404);
      return html('<h2>' + esc(sub.title) + ': drafted outline</h2><div style="background:#fff;color:#111;padding:16px;border-radius:12px">' + d.outline_html.replace(/<(?!\/?(b|em|h2|ul|li|br)\b)[^>]*>/gi, '') + '</div><h3>Code to paste into Subsplash</h3><textarea style="width:100%;height:320px">' + esc(d.outline_html) + '</textarea>');
    }
    if (path === '/prep/file' && req.method === 'GET') {
      const id = new URL(req.url).searchParams.get('id') || '';
      const f = await env.STATE.getWithMetadata('file_' + id, { type: 'arrayBuffer' });
      if (!f || !f.value) return new Response('Not found', { status: 404 });
      return new Response(f.value, { headers: { 'content-type': (f.metadata && f.metadata.type) || 'application/octet-stream', 'content-disposition': 'attachment; filename="' + ((f.metadata && f.metadata.name) || 'notes') + '"' } });
    }
    if (path === '/prep/submit' && req.method === 'POST') {
      const [ok, msg] = await prepSubmit(req, env).catch(e => [false, 'Something went wrong: ' + (e.message || e)]);
      return new Response(formPage(env, msg, ok, await knownNotes(env, false).catch(() => [])), { status: ok ? 200 : 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
    }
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
    const json = (o, age) => new Response(JSON.stringify(o), { headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json', 'cache-control': 'public, max-age=' + (age === undefined ? 30 : age) } });
    if (path === '/feed') return json(await feedInfo(env));
    // The service record for one service (date=YYYY-MM-DD, key=sun9...). While a service is on, only the viewer samples so far.
    if (path === '/log') {
      const q = new URL(req.url).searchParams, date = q.get('date') || '', key = q.get('key') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[a-z0-9]{1,16}$/i.test(key)) return json({ ok: false, error: 'date and key are required' });
      const log = await env.STATE.get('log_' + date + '_' + key), message = JSON.parse(await env.STATE.get('mark_' + date + '_' + key) || '[]');
      if (log) return json(Object.assign({ ok: true, message, recs: JSON.parse(await env.STATE.get('rec_' + date) || '[]') }, JSON.parse(log)), 300);
      const cur = JSON.parse(await env.STATE.get('svc_' + date + '_' + key) || '{}');
      return json({ ok: true, pending: true, date, key, viewers: cur.v || [], dests: cur.d || [], destsTo: cur.dt || null, message }, 60);
    }
    // When the message started and ended, tapped by someone in the room: [minute, minute]. Only while that service is on
    // (from 10 minutes before it to 45 after), so nobody can change an older service's times.
    if (path === '/mark' && req.method === 'POST') {
      const b = await req.json().catch(() => ({})), ts = Date.now(), now = denverClock(ts), date = denverDate(ts);
      const svc = SERVICES.find(x => x.key === b.key && x.day === now.day && applies(x, ts) && now.min >= x.start - 10 && now.min <= x.end + 45);
      if (!svc || b.date !== date || !['start', 'end', 'undo'].includes(b.kind)) return json({ ok: false, error: 'that service is not on now' }, 0);
      const key = 'mark_' + date + '_' + svc.key, m = JSON.parse(await env.STATE.get(key) || '[]'), at = Math.floor((ts / 1000 % 60) / 6) / 10 + now.min;
      if (b.kind === 'start') { m[0] = at; m.length = 1; } else if (b.kind === 'end') { if (m[0] == null) return json({ ok: false, error: 'no start yet' }, 0); m[1] = at; } else m.pop();
      await env.STATE.put(key, JSON.stringify(m), { expirationTtl: 400 * 86400 });
      return json({ ok: true, message: m }, 0);
    }
    if (path === '/chat') return chatRoute(req, env, ctx);
    if (path === '/files') return filesRoute(req, env);
    if (path === '/schedule/today') return json({ date: denverDate(Date.now()), services: TODAY, checks: { destinations: DEST_CHECKS.map(c => ({ min: c.min, until: c.until, label: c.label, pre: c.pre, on: Object.keys(c.on || {}), off: Object.keys(c.off || {}), add: Object.keys(c.add || {}) })), youtube: YT_CHECKS, restart: RESTART_REMINDERS } }, 60);
    if (path === '/setup/check') {
      // Dry run of the day-before check (sends nothing). ?date=YYYY-MM-DD, default tomorrow. The last scheduled result is under "last".
      const d = new URL(req.url).searchParams.get('date') || S.addDays(denverDate(Date.now()), 1);
      try {
        const [now, last, messageOutline, escuche] = await Promise.all([setupCheck(env, d), env.STATE.get('setup_' + d),
          shareTarget(SHARE.outline).catch(e => 'error: ' + e.message), shareTarget(SHARE.spanish).catch(e => 'error: ' + e.message)]);
        return json({ now, last: JSON.parse(last || 'null'), links: { messageOutline, escuche } }, 30);
      }
      catch (e) { return json({ error: String(e.message || e) }); }
    }
    if (path === '/youtube/spanish') {
      // The Spanish YouTube event for a service: ?date=YYYY-MM-DD&key=wed (create=1 makes it if missing; only for
      // services with Spanish in the shared schedule within the next 8 days).
      const q = new URL(req.url).searchParams, d = q.get('date'), k = q.get('key');
      const days = d ? (Date.parse(d + 'T12:00:00Z') - Date.parse(denverDate(Date.now()) + 'T12:00:00Z')) / 86400000 : -1;
      const s = d && S.servicesOn(SCHED || S.FALLBACK, d).find(x => x.key === k && x.spanish && !x.replay);
      if (!s || days < 0 || days > 8) return json({ ok: false, error: 'No Spanish service with that date and key in the next 8 days' });
      try { return json(await spanishEnsure(env, s, d, q.get('create') === '1'), 0); } catch (e) { return json({ ok: false, error: String(e.message || e) }, 0); }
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

// For local tests only (not a route): today's plan for a given time.
export const __test = { prepSpeaker: (...a) => prepSpeaker(...a), filesUpdate: (...a) => filesUpdate(...a), checkFilesStall: (...a) => checkFilesStall(...a), destAddRun: (...a) => destAddRun(...a), replayState: (...a) => replayState(...a), replayFor: (...a) => replayFor(...a), resetDone: () => DONE.clear(), plan: (ts, sched) => { SCHED = sched || SCHED; plan(ts); return { SERVICES, YT_WINDOWS, YT_CHECKS, DEST_CHECKS, RESTART_REMINDERS, TODAY }; } };
