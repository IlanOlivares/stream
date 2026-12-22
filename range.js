/* The range: the last services as mountains, each summit one service's peak audience on YouTube, newest in front, under a
   sky that follows the clock in El Paso. Used by the dashboard (RANGE.draw) and by the pages around it (RANGE.page), which
   turn their opening white only once this has run, so a page without it still reads. */
(function (g) {
  function esc(s) { return String(s).replace(/[\u0026<>"]/g, function (c) { return '\u0026#' + c.charCodeAt(0) + ';'; }); }
  function mix(a, b, t) { var p = function (h, i) { return parseInt(h.substr(1 + i * 2, 2), 16); }, o = '#'; for (var i = 0; i < 3; i++) o += ('0' + Math.round(p(a, i) + (p(b, i) - p(a, i)) * t).toString(16)).slice(-2); return o; }
  // [minute of the day, top, middle, horizon]; white text sits on the top and middle.
  var SKIES = [[0, '#080E26', '#142050', '#2F3F7A'], [330, '#0B1433', '#25306A', '#6C5A93'], [400, '#1C2A60', '#6A4676', '#F09A6A'], [470, '#1D4A86', '#2F689F', '#F6CF9C'], [600, '#174E8E', '#2A6BA6', '#A9D3E6'], [930, '#184B88', '#2E689F', '#BFD9DF'], [1010, '#27336F', '#7A4470', '#F7A15C'], [1065, '#1A2258', '#63376E', '#EC7659'], [1125, '#0E1740', '#2C2C66', '#8E5488'], [1200, '#080E26', '#142050', '#35437F'], [1440, '#080E26', '#142050', '#2F3F7A']];
  function skyAt(m) { for (var i = 1; i < SKIES.length; i++) if (m <= SKIES[i][0]) { var a = SKIES[i - 1], b = SKIES[i], t = (m - a[0]) / (b[0] - a[0]); return [mix(a[1], b[1], t), mix(a[2], b[2], t), mix(a[3], b[3], t)]; } return SKIES[0].slice(1); }
  function rnd(seed) { var x = Math.sin(seed * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); }
  // A soft ridge through the given summits [x, y]: rounded tops and valleys, every summit exactly at its number.
  function ridgeD(tops, W, base, seed) {
    var P = [[-60, base]]; tops.forEach(function (t, i) { var n = tops[i + 1]; P.push(t); if (n) P.push([(t[0] + n[0]) / 2 + (rnd(seed + i) - .5) * (n[0] - t[0]) * .22, base - (base - Math.max(t[1], n[1])) * (.5 + rnd(seed + i + 40) * .2)]); }); P.push([W + 60, base]);
    return P.map(function (p, i) { var q = P[i - 1]; if (!q) return p[0].toFixed(1) + ' ' + p[1].toFixed(1); var w = p[0] - q[0], up = p[1] < q[1], d = w * (up ? .5 : .16), e = w * (up ? .16 : .5); return 'C' + (q[0] + d).toFixed(1) + ' ' + q[1].toFixed(1) + ' ' + (p[0] - e).toFixed(1) + ' ' + p[1].toFixed(1) + ' ' + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
  }
  // o: W, H (px), m (minute of the day), rh (height of the mountains), bg (the page's colour), phone, peaks (oldest first), sun (0 to 1, or null)
  function draw(o) {
    var W = o.W, H = o.H, m = o.m, rh = o.rh, bg = o.bg, phone = o.phone, peaks = o.peaks;
    var c = skyAt(m), night = m < 380 || m > 1100, max = Math.max.apply(null, peaks.map(function (h) { return h.peakViewers; }).concat([1])), tall = rh * (phone ? .8 : .86);
    var x = '<svg preserveAspectRatio="none" viewBox="0 0 ' + W + ' ' + H + '"><defs><linearGradient id="sk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + c[0] + '"/><stop offset="' + (1 - rh * 1.15 / H).toFixed(3) + '" stop-color="' + c[1] + '"/><stop offset="' + (1 - rh * .3 / H).toFixed(3) + '" stop-color="' + c[2] + '"/></linearGradient><radialGradient id="gl"><stop offset="0" stop-color="#FFE9C0" stop-opacity=".75"/><stop offset=".25" stop-color="#FFD59A" stop-opacity=".28"/><stop offset="1" stop-color="#FFD59A" stop-opacity="0"/></radialGradient></defs><rect width="' + W + '" height="' + (H - 6) + '" fill="url(#sk)"/>';
    if (night) for (var i = 0; i < (phone ? 40 : 110); i++) x += '<circle cx="' + (rnd(i) * W).toFixed(0) + '" cy="' + (rnd(i + 300) * (H - rh * .9)).toFixed(0) + '" r="' + (.5 + rnd(i + 600) * .9).toFixed(1) + '" fill="#fff" opacity="' + (.25 + rnd(i + 900) * .5).toFixed(2) + '"/>';
    // During a service the sun (the moon after dark) crosses the range from the start to the end.
    if (o.sun != null) { var f = Math.max(0, Math.min(1, o.sun)), sx = W * (.08 + f * .84), sy = H - rh * (.62 + Math.sin(f * Math.PI) * .34), R = phone ? 15 : 21; x += '<circle cx="' + sx.toFixed(0) + '" cy="' + sy.toFixed(0) + '" r="' + R * 7 + '" fill="url(#gl)"/><circle cx="' + sx.toFixed(0) + '" cy="' + sy.toFixed(0) + '" r="' + R + '" fill="' + (night ? '#F4EFE2' : '#FFE3A8') + '"/>'; }
    var per = Math.ceil(peaks.length / 3) || 1, hits = '';
    [0, 1, 2].forEach(function (k) {
      var set = peaks.slice(k * per, (k + 1) * per); if (k === 2 && !set.length && peaks.length) set = peaks.slice(-1);
      var base = H - [.34, .2, .1][k] * rh, sh = [.2, .75, .5][k], amp = tall * [.78, .82, .8][k];
      var tops = set.map(function (h, i) { return [W * (i + sh) / Math.max(per, 1), base - h.peakViewers / max * amp]; });
      var col = k === 2 ? bg : mix(mix(c[2], c[0], [.42, .78][k]), '#1A2142', .15);
      x += '<path class="rg r' + k + '" fill="' + col + '" d="M-60 ' + (k === 2 ? H + 200 : H - 4) + ' L' + ridgeD(tops, W, base, 17 + k * 131) + ' L' + (W + 60) + ' ' + (k === 2 ? H + 200 : H - 4) + ' Z"/>';
      tops.forEach(function (t, i) { var h = set[i]; hits += '<circle class="pk" cx="' + t[0].toFixed(0) + '" cy="' + (t[1] + 14).toFixed(0) + '" r="24" fill="transparent" data-tip="' + esc(new Date(h.date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }) + '|' + String(h.label).replace(/^\w+ /, '') + ', ' + h.peakViewers.toLocaleString('en-US') + ' watching on YouTube at the peak') + '"/>'; });
    });
    return { svg: x + hits + '</svg>', top: c[0] };
  }
  // A page's opening on the sky. o.after: the last element of the opening; o.white: what turns white; o.room: mountains' height.
  function page(o) {
    var d = document, last = d.querySelector(o.after); if (!last) return;
    var sky = d.createElement('div'), sp = d.createElement('div'), peaks = [], key = '';
    sky.id = 'sky'; sky.setAttribute('aria-hidden', 'true'); d.body.insertBefore(sky, d.body.firstChild);
    sp.className = 'range-room'; last.parentNode.insertBefore(sp, last.nextSibling);
    var st = d.createElement('style'), W1 = o.white.split(',').map(function (q) { return 'body.ranged ' + q; }).join(',');
    st.textContent = '#sky{position:absolute;top:0;left:0;right:0;overflow:hidden;z-index:-1;pointer-events:none;animation:none!important}#sky svg{display:block;width:100%;height:100%}.range-room{height:' + o.room + 'px;animation:none!important}@media(max-width:820px){.range-room{height:' + Math.round(o.room * .8) + 'px}}' + W1 + '{color:#fff!important}' +
      'body.ranged .shell .brand,body.ranged .shell-back{color:#fff}body.ranged .shell-back{opacity:.9}body.ranged .shell-tally:not(.live){background:rgba(255,255,255,.16);color:#fff}body.ranged .shell-tally.live{background:#C8312A}body.ranged .shell-add{background:none;color:#fff!important;box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.38)}body.ranged .shell-theme{background:rgba(255,255,255,.16);color:#fff}' +
      '@media(min-width:821px){body.ranged .shell-views{background:none}body.ranged .shell-views a{color:rgba(255,255,255,.82)}body.ranged .shell-views a[aria-current]{background:#fff;color:#101214}}@media(max-width:820px){body.ranged .shell-views a[aria-current],body.ranged~.shell-views a[aria-current]{color:var(--ink)}}@media print{#sky,.range-room{display:none}body.ranged *{color:#000!important}}';
    d.head.appendChild(st); d.body.classList.add('ranged');
    function paint() {
      var y = sp.offsetHeight, e = sp; while (e) { y += e.offsetTop; e = e.offsetParent; }
      var W = d.documentElement.clientWidth, H = Math.round(y), p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date()), v = function (t) { return +p.find(function (x) { return x.type === t; }).value; }, m = v('hour') % 24 * 60 + v('minute');
      var bg = getComputedStyle(d.documentElement).getPropertyValue('--bg').trim(); if (bg.length === 4) bg = '#' + bg[1] + bg[1] + bg[2] + bg[2] + bg[3] + bg[3];
      var phone = W < 821, set = peaks.slice(0, phone ? 12 : 24).reverse(), k = [W, H, m >> 1, bg, set.length].join(); if (k === key) return; key = k;
      var r = draw({ W: W, H: H, m: m, rh: sp.offsetHeight, bg: bg, phone: phone, peaks: set, sun: null });
      sky.style.height = H + 'px'; sky.innerHTML = r.svg; var tc = d.querySelector('meta[name="theme-color"]'); if (tc) tc.setAttribute('content', r.top);
    }
    paint(); if (window.ResizeObserver) new ResizeObserver(paint).observe(d.body); window.addEventListener('resize', paint); d.addEventListener('shelltheme', function () { key = ''; paint(); }); setInterval(paint, 60000);
    if (window.matchMedia) { var q = matchMedia('(prefers-color-scheme: dark)'); if (q.addEventListener) q.addEventListener('change', paint); }
    fetch('https://abundant-stream.proud-base-a9ba.workers.dev/history', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (l) { peaks = (l || []).filter(function (h) { return h.peakViewers; }); paint(); }).catch(function () {});
  }
  g.RANGE = { draw: draw, page: page };
})(window);
