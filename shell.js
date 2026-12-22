/* Shared header for the pages around the dashboard (viewer report, service info form): the same brand, section
   tabs (a bottom dock on phones), on-air pill and theme button as the dashboard, so the platform feels like one app.
   Usage: <header id="shell" data-section="history" data-back="#history" data-back-label="Back to History"></header>
   <script src="https://ilanolivares.github.io/stream/shell.js"></script>
   Theme: the dashboard keeps the choice in localStorage on github.io. Pages on another origin (the worker's form)
   receive it as ?theme=light|dark|auto, keep it in sessionStorage, and hand it back in their dashboard links. */
(function () {
  var PAGES = 'https://ilanolivares.github.io/stream/';
  var STATUS = 'https://ntfy.sh/abundant-status-m4p8w2/json?poll=1&since=20m';
  var home = location.origin + '/' === PAGES.replace(/stream\/$/, '') && location.pathname.indexOf('/stream/') === 0;
  var el = document.getElementById('shell');
  if (!el) return;

  function store() { try { return home ? localStorage : sessionStorage; } catch (e) { return null; } }
  function getMode() { var s = store(), t = null; try { t = s && s.getItem('theme'); } catch (e) {} return t === 'light' || t === 'dark' ? t : 'auto'; }
  function setMode(m) { var s = store(); try { if (s) { if (m === 'auto') s.removeItem('theme'); else s.setItem('theme', m); } } catch (e) {} }
  function link(hash) { return PAGES + (home ? '' : '?theme=' + getMode()) + hash; }

  var css = '' +
    '.shell{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;max-width:1180px;margin:0 auto 30px}' +
    '.shell a,.shell-views a{color:inherit;text-decoration:none}' +
    '.shell .brand{font-weight:700;font-size:18px;letter-spacing:-.01em;margin:0}' +
    '.shell .brand::before{content:none}' +
    '.shell-r{justify-self:end;display:flex;align-items:center;gap:8px}' +
    '.shell-tally{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 14px;border-radius:999px;background:var(--soft);color:var(--ink-2);font-weight:600;font-size:14px;white-space:nowrap}' +
    '.shell-tally i{width:7px;height:7px;border-radius:50%;background:var(--idle)}' +
    '.shell-tally.live{background:var(--rose);color:#fff}.shell-tally.live i{background:#fff;animation:shellbeat 1.6s ease-in-out infinite}' +
    '@keyframes shellbeat{50%{opacity:.35}}' +
    '.shell-add{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px 0 11px;border-radius:999px;background:var(--ink);color:var(--bg)!important;font-weight:600;font-size:14px;white-space:nowrap}.shell-add svg{width:14px;height:14px}.shell-add:hover{opacity:.88}' +
    '.shell-theme{width:32px;height:32px;border-radius:50%;border:0;background:var(--soft);color:var(--ink-2);display:grid;place-items:center;cursor:pointer;padding:0}' +
    '.shell-theme svg{width:15px;height:15px}' +
    '.shell-views{display:flex;gap:4px;background:var(--soft);border-radius:999px;padding:4px}' +
    '.shell-views a{height:36px;padding:0 20px;border-radius:999px;font-weight:600;font-size:15px;color:var(--ink-2);display:inline-flex;align-items:center;gap:7px}' +
    '.shell-views a svg{display:none;width:22px;height:22px}' +
    '.shell-views a[aria-current]{background:var(--card);color:var(--ink);box-shadow:0 1px 3px rgba(16,20,28,.08)}' +
    '.shell a:focus-visible,.shell button:focus-visible,.shell-back:focus-visible{outline:2px solid var(--rose);outline-offset:2px}' +
    '.shell-back{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:15px;color:var(--ink-2);text-decoration:none;margin:0 0 20px}' +
    '.shell-back:hover{color:var(--ink)}' +
    '@media (max-width:820px){body{padding-bottom:110px}.shell{grid-template-columns:1fr auto;margin-bottom:22px}' +
    '.shell-views{position:fixed;z-index:100;left:max(14px,env(safe-area-inset-left));right:max(14px,env(safe-area-inset-right));bottom:max(14px,env(safe-area-inset-bottom));height:66px;border-radius:24px;background:var(--dock);box-shadow:var(--shadow);padding:6px;justify-content:space-around;-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px)}' +
    '.shell-add{width:32px;padding:0;justify-content:center}.shell-add span{display:none}' +
    '.shell-views a{flex:1;height:54px;flex-direction:column;justify-content:center;align-items:center;gap:4px;padding:0;font-size:11.5px;line-height:1;border-radius:18px}' +
    '.shell-views a svg{display:block}.shell-views a[aria-current]{background:none;box-shadow:none;color:var(--rose)}}' +
    '@media (prefers-reduced-motion:no-preference){@keyframes shellfade{from{opacity:0}to{opacity:1}}html:not(.vt) .shell{animation:shellfade .5s ease both}.shell-back{animation:shellfade .5s ease .05s both}}' +
        'body.leaving{opacity:0;transition:opacity .18s ease}' +
    '@media (prefers-reduced-motion:reduce){.shell-tally.live i{animation:none}}' +
    '@media print{.shell,.shell-back{display:none}}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  var ICONS = {
    now: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
    week: '<rect x="4" y="5" width="16" height="15" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 10h16M9 3v4M15 3v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    history: '<path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/>',
    tools: '<path d="M5 7h14M5 12h14M5 17h9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
  };
  var sec = el.getAttribute('data-section');
  el.className = 'shell';
  el.innerHTML = '<a class="brand" data-hash="#now" href="#">Abundant Stream</a>' +
    '<nav class="shell-views" aria-label="Dashboard sections">' + ['now', 'history', 'tools'].map(function (k) {
      return '<a data-hash="#' + k + '" href="#"' + (k === sec ? ' aria-current="page"' : '') + '><svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[k] + '</svg>' + (k === 'history' ? 'Reports' : k.charAt(0).toUpperCase() + k.slice(1)) + '</a>';
    }).join('') + '</nav>' +
    '<div class="shell-r">' + (/\/prep\/form/.test(location.pathname) ? '' : '<a class="shell-add" aria-label="Send service info" href="#"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><span>Send service info</span></a>') + '<div class="shell-tally" role="status" hidden><i></i><span>Off Air</span></div>' +
    '<button class="shell-theme" type="button"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor"/></svg></button></div>';
  var back = el.getAttribute('data-back');
  if (back) {
    var b = document.createElement('a'); b.className = 'shell-back'; b.setAttribute('data-hash', back);
    b.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' + (el.getAttribute('data-back-label') || 'Back');
    var target = document.querySelector(el.getAttribute('data-back-into') || 'main');
    if (target) { target.insertBefore(b, target.firstChild); target.classList.add('has-back'); }
  }

  // On phones the tabs are a dock fixed to the bottom of the screen: moved out of the header so nothing can be drawn over it.
  var dock = el.querySelector('.shell-views'), mqd = window.matchMedia ? matchMedia('(max-width: 820px)') : null;
  function placeDock() {
    var phone = mqd && mqd.matches;
    if (phone && dock.parentNode !== document.body) document.body.appendChild(dock);
    else if (!phone && dock.parentNode !== el) el.insertBefore(dock, el.querySelector('.shell-r'));
  }
  if (mqd) { if (mqd.addEventListener) mqd.addEventListener('change', placeDock); else if (mqd.addListener) mqd.addListener(placeDock); }
  placeDock();

  function applyTheme() {
    var m = getMode();
    if (m === 'auto') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', m);
    var next = { auto: 'light', light: 'dark', dark: 'auto' }[m];
    el.querySelector('.shell-theme').setAttribute('aria-label', 'Color theme: ' + (m === 'auto' ? 'follows this device' : m) + '. Switch to ' + (next === 'auto' ? 'follow this device' : next));
    var dark = m === 'dark' || (m === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    var tc = document.querySelector('meta[name="theme-color"]'); if (tc) tc.setAttribute('content', dark ? '#0b0c0f' : '#f2f3f5');
    document.querySelectorAll('[data-hash]').forEach(function (a) { a.href = link(a.getAttribute('data-hash')); });
    var add = el.querySelector('.shell-add'); if (add) add.href = 'https://abundant-stream.proud-base-a9ba.workers.dev/prep/form?from=dashboard&theme=' + getMode();
    document.dispatchEvent(new CustomEvent('shelltheme'));
  }
  el.querySelector('.shell-theme').addEventListener('click', function () { setMode({ auto: 'light', light: 'dark', dark: 'auto' }[getMode()]); applyTheme(); });
  if (window.matchMedia) { var mq = matchMedia('(prefers-color-scheme: dark)'); if (mq.addEventListener) mq.addEventListener('change', applyTheme); }
  applyTheme();


  // Leaving for another page of the platform: a short fade-out instead of a hard cut. Browsers that animate
  // same-site page changes themselves (view transitions) are left to it; the form lives on another site, so it always fades.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a || a.target === '_blank' || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var u; try { u = new URL(a.href, location.href); } catch (x) { return; }
    var platform = u.origin === location.origin || /ilanolivares\.github\.io$|abundant-stream\.[\w-]+\.workers\.dev$/.test(u.hostname);
    if (!platform || (u.origin === location.origin && u.pathname === location.pathname)) return;
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (u.origin === location.origin && 'onpagereveal' in window) return;
    e.preventDefault(); document.body.classList.add('leaving');
    setTimeout(function () { location.href = u.href; }, 190);
  });
  window.addEventListener('pageshow', function () { document.body.classList.remove('leaving'); });

  // Pick up a newly published version straight away (same as the dashboard): compare the copies this page was opened
  // from (the page and this shared header) with the server's current ones, and reload once if either differs.
  if (home) (function () {
    function h(t) { var x = 0; for (var i = 0; i < t.length; i++) x = (x * 31 + t.charCodeAt(i)) | 0; return String(x); }
    function pair(u) {
      return Promise.all([fetch(u, { cache: 'force-cache' }).then(function (r) { return r.text(); }),
        fetch(u, { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.text(); })]);
    }
    try {
      Promise.all([pair(location.pathname), pair(PAGES + 'shell.js')]).then(function (v) {
        var mine = h(v[0][0]) + '.' + h(v[1][0]), latest = h(v[0][1]) + '.' + h(v[1][1]), key = 'reloadedFor:' + location.pathname;
        if (mine === latest || sessionStorage.getItem(key) === latest) return;
        sessionStorage.setItem(key, latest); location.reload();
      }).catch(function () {});
    } catch (e) {}
  })();

  // On-air pill: the church Mac's latest report. Shown only once it has been read, so it never guesses.
  var tally = el.querySelector('.shell-tally');
  function readTally() {
    if (document.hidden) return;
    fetch(STATUS, { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.text(); }).then(function (t) {
      var last = null;
      t.split('\n').forEach(function (l) { try { var j = JSON.parse(l); if (j.event === 'message') last = j; } catch (e) {} });
      var on = false;
      if (last && Date.now() / 1000 - last.time < 300) { try { on = JSON.parse(last.message).live === '1'; } catch (e) {} }
      tally.className = 'shell-tally' + (on ? ' live' : ''); tally.lastChild.textContent = on ? 'On Air' : 'Off Air'; tally.hidden = false;
    }).catch(function () {});
  }
  readTally(); setInterval(readTally, 60000); document.addEventListener('visibilitychange', readTally);
})();
