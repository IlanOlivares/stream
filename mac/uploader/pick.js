// Helper for fetch.sh (run with: osascript -l JavaScript pick.js ...).
//   mount <mounts-json>                          -> URL-encoded name of the HyperDeck's disk, or NONE
//   pick <files-json> <prep-json> <YYYY-MM-DD> <H:MM> <window-min> [exact-file]
//                                                -> name <tab> size <tab> series folder <tab> URL-encoded name, or NONE
function run(argv) {
  if (argv[0] === 'mount') {
    var m = []; try { m = JSON.parse(argv[1]); } catch (e) {}
    var d = m.filter(function (x) { return x && x.type === 'directory'; })[0];
    return d ? encodeURIComponent(d.name) : 'NONE';
  }
  var list = []; try { list = JSON.parse(argv[1]); } catch (e) { return 'NONE'; }
  var prep = {}; try { prep = JSON.parse(argv[2]); } catch (e) {}
  var day = argv[3], pref = argv[4] || '', win = Number(argv[5]) || 60, exact = argv[6] || '';
  var files = list.filter(function (x) { return x && x.type === 'file'; });
  var best = null;
  if (exact) {
    best = files.filter(function (x) { return x.name === exact; })[0] || null;
  } else {
    var ymd = day.slice(2, 4) + day.slice(5, 7) + day.slice(8, 10);
    var p = pref.split(':'), want = Number(p[0]) * 60 + Number(p[1]), gap = 1e9;
    files.forEach(function (x) {
      var m = /^HyperDeck_(\d{6})(\d{2})(\d{2})_\d+\.(mp4|mov)$/i.exec(x.name);
      if (!m || m[1] !== ymd) return;
      var g = Math.abs(Number(m[2]) * 60 + Number(m[3]) - want);
      if (g <= win && g < gap) { gap = g; best = x; }
    });
  }
  if (!best) return 'NONE';
  // Series folder from the day's service info ("I Will Restore: Part 6" -> I WILL RESTORE).
  var folder = 'UNSORTED';
  var rows = (prep.services || []).filter(function (r) { return r && r.date === day && r.title && !/waiting/i.test(r.title); });
  if (rows.length) {
    var t = String(rows[0].title), s = /^(.*?)\s*[:\-]\s*(?:Part|Pt)\.?\s*\d+\s*$/i.exec(t);
    folder = (s ? s[1] : t).toUpperCase().replace(/[\/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || 'UNSORTED';
  }
  return [best.name, best.size, folder, encodeURIComponent(best.name)].join('\t');
}
