'use strict';
/**
 * page.js - the page a phone opens to send games to the car, and their covers.
 *
 * The service starts this as its own process, as the SNES app's user and not as root: what the page can do
 * is what the app can, write into the app's own folder. It is started inside the app's data folder and is
 * told the games folder from there ("roms"), and the covers folder ("covers"): on a head unit that user does
 * not get to the folder from outside (games.js has the folders as a car has them). It serves, under an address
 * only the QR code on the car's screen tells (http://<car Wi-Fi address>:<port>/<token>/):
 *
 *   GET    /<token>/                  the page
 *   GET    /<token>/games             the games in the app's folder, and which of them have a cover
 *   POST   /<token>/games?name=...    a game (the file as the request's body)
 *   DELETE /<token>/games?name=...    takes one out again, and its cover with it
 *   GET    /<token>/covers?name=...   a game's cover, a PNG (the page shows it beside the game)
 *   POST   /<token>/covers?name=...   a game's cover (a PNG as the request's body: covers.js says which are taken);
 *                                     with &found=0 and no body: the phone looked for one and found none
 *   DELETE /<token>/covers?name=...   takes a game's cover out again
 *
 * Anything else is "not found". The covers are the phone's work: it looks a game's box art up by its name in a
 * collection on the internet (the libretro thumbnails, on GitHub), over its own connection, or takes a picture
 * picked on the phone, makes it as small as the app shows it and sends that. The car fetches nothing.
 *
 * It talks to the service over the channel fork() gives a child:
 *   from it   { op: 'listen', addresses: [...] }     the car Wi-Fi's addresses to serve on, whenever they change
 *   to it     { event: 'listening', addresses }, { event: 'saved', name, size, replaced }, { event: 'removed', name },
 *             { event: 'refused', name, why }, { event: 'cover', name, found } (a game's cover came, or none was found),
 *             { event: 'strangers' } (many requests without the token),
 *             { event: 'folder', error } (at its start: it cannot read or write the games folder)
 *
 *   node page.js '{"token": "...", "port": 8494, "dir": "<the games folder, from where it is started>", "covers": "<the covers folder>"}'
 *
 * Part of the SNES game loader (snes-idrive, MIT). Runs on the head unit's Node 8.
 */
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const querystring = require('querystring');
const games = require('./games');
const covers = require('./covers');
const unzip = require('./unzip');

const STRANGERS = 100;              // requests without the token before the page is closed
// what the page says of this app, and where its games' box art is looked up
const WORDS = { APP: 'SNES', FILES: '.sfc, .smc or .zip', ACCENT: '#6a5ae0', ART: 'Nintendo_-_Super_Nintendo_Entertainment_System', SIDE: String(covers.SIDE), DISCS: '0' };
const ART_HOST = 'https://raw.githubusercontent.com';

// (String.raw: the page's own script is written here as it is sent, its backslashes its own)
const HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%APP% games for the car</title>
<style>
  body { font: 17px/1.4 -apple-system, system-ui, sans-serif; margin: 0; padding: 20px; background: #111418; color: #e8eaed; }
  h1 { font-size: 24px; margin: 0 0 6px; color: #fff; }
  h2 { font-size: 16px; margin: 26px 0 4px; color: #aab1ba; }
  p { margin: 6px 0 16px; color: #aab1ba; }
  .pick { display: block; background: %ACCENT%; color: #fff; text-align: center; padding: 15px; border-radius: 12px; font-weight: 600; }
  input[type=file] { display: none; }
  .auto { display: flex; align-items: center; gap: 14px; margin: 16px 0 0; border: 1px solid #2a3038; border-radius: 12px; padding: 12px 14px; }
  .auto span { flex: 1; } .auto b { display: block; color: #fff; font-size: 16px; } .auto small { color: #aab1ba; font-size: 13px; line-height: 1.35; display: block; }
  .auto input { width: 26px; height: 26px; accent-color: %ACCENT%; }
  ul { list-style: none; margin: 12px 0 0; padding: 0; }
  li { padding: 10px 0; border-bottom: 1px solid #2a3038; word-break: break-word; }
  li.ok { color: #7ddc8a; } li.bad { color: #ff8f8f; }
  .top { display: flex; align-items: center; gap: 14px; }
  .art { width: 64px; height: 64px; flex: none; background: #1a1e24; object-fit: contain; display: flex; align-items: center; justify-content: center; color: #8c939c; font-size: 26px; font-weight: 700; }
  .what { flex: 1; min-width: 0; } .what b { display: block; color: #fff; font-size: 16px; } .what small { color: #aab1ba; font-size: 14px; }
  .acts { display: flex; gap: 10px; margin-top: 10px; }
  .acts button, .acts label { font: inherit; font-size: 15px; font-weight: 600; flex: 1; min-height: 44px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; text-align: center; background: none; color: #e8eaed; border: 1px solid #4a525c; border-radius: 10px; padding: 4px 10px; }
  .acts button.del { flex: none; color: #ff8f8f; border-color: #7a3a44; padding: 4px 16px; }
  #note { font-size: 13px; color: #8c939c; margin-top: 18px; }
</style>
</head>
<body>
<h1>%APP% games for the car</h1>
<p>Pick %FILES% files on this phone. They go straight to the %APP% app; a zipped game is unpacked on the way.</p>
<label class="pick">Choose games<input id="files" type="file" multiple></label>
<label class="auto"><span><b>Find covers by name</b><small>Box art is looked up on this phone's connection and sent with the game. The car needs no internet.</small></span><input id="auto" type="checkbox" checked></label>
<ul id="sent"></ul>
<h2 id="count">In the car</h2>
<ul id="games"></ul>
<p id="note">This page works while "Add games" is open on the car's screen.</p>
<script>
(function () {
  var base = location.pathname.replace(/\/+$/, '') + '/';
  var ART = '%ARTHOST%/libretro-thumbnails/%ART%/master/Named_Boxarts/', SIDE = %SIDE%, DISCS = %DISCS%;
  var byId = function (id) { return document.getElementById(id); };
  var sent = byId('sent'), list = byId('games'), note = byId('note'), auto = byId('auto'), count = byId('count');
  var said = {};                      // what was last said of a game's cover, by the game's name
  try { auto.checked = localStorage.getItem('covers') !== 'off'; } catch (e) { /* not kept */ }
  auto.onchange = function () { try { localStorage.setItem('covers', auto.checked ? 'on' : 'off'); } catch (e) { /* not kept */ } };
  function size(n) { return n < 1048576 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  function make(tag, text, cls) { var e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
  function item(parent, text, cls) { var li = make('li', text, cls); parent.appendChild(li); return li; }
  function answer(x) { try { return JSON.parse(x.responseText) || {}; } catch (e) { return {}; } }
  function gone() { note.textContent = 'The page is closed. Open "Add games" in the %APP% app again and scan the new code.'; }
  // done(the request, or null when nothing answered); sending(part done, 0 to 1) while the body goes out
  function ask(method, url, body, done, type, sending) {
    var x = new XMLHttpRequest();
    x.open(method, url);
    if (type) x.responseType = type;
    if (sending) x.upload.onprogress = function (e) { if (e.lengthComputable) sending(e.loaded / e.total); };
    x.onload = function () { done(x); };
    x.onerror = function () { done(null); };
    x.send(body || null);
  }

  /* ---------- covers ---------- */
  // the names a game's box art may have in the collection: its own, and its title with one of the usual regions
  // (a game that comes on discs is named as it is, without a file's ending, and is there under its first disc's name)
  function artNames(file) {
    var name = DISCS ? file : file.replace(/\.[A-Za-z0-9]+$/, ''), safe = function (s) { return s.replace(/[&*\/:\x60<>?\\|"]/g, '_'); };
    var bare = name.replace(/\s*[(\[][^)\]]*[)\]]/g, '').replace(/\s+/g, ' ').trim(), out = [];
    var add = function (n) { n = safe(n); if (n && out.indexOf(n) < 0) out.push(n); };
    var regions = ['(USA)', '(World)', '(Europe)', '(Japan)', '(USA, Europe)'];
    add(name);
    if (DISCS && !/\(Disc \d+\)/i.test(name)) add(name + ' (Disc 1)');
    if (bare) regions.forEach(function (r) { add(bare + ' ' + r); });
    if (bare && DISCS) regions.slice(0, 3).forEach(function (r) { add(bare + ' ' + r + ' (Disc 1)'); });
    return out;
  }
  // done(the picture, or null; true when the collection could not be reached at all)
  function findArt(file, done) {
    var names = artNames(file), i = 0;
    (function next() {
      if (i >= names.length) return done(null, false);
      ask('GET', ART + encodeURIComponent(names[i++]) + '.png', null, function (x) {
        if (!x) return done(null, true);
        if (x.status === 200 && x.response && x.response.size) return done(x.response, false);
        next();
      }, 'blob');
    })();
  }
  // a picture as a cover: as big as fits SIDE each way, its colours a little coarser (it packs smaller), a PNG
  function toCover(blob, done) {
    var url = URL.createObjectURL(blob), img = new Image();
    img.onerror = function () { URL.revokeObjectURL(url); done(null); };
    img.onload = function () {
      var w = img.naturalWidth, h = img.naturalHeight, src = img;
      URL.revokeObjectURL(url);
      if (!w || !h) return done(null);
      var k = Math.min(1, SIDE / w, SIDE / h), cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
      // by halves first: made much smaller in one step a picture comes out rough
      while (w / 2 >= cw * 1.5 && h / 2 >= ch * 1.5) {
        var half = document.createElement('canvas');
        half.width = w = Math.round(w / 2); half.height = h = Math.round(h / 2);
        half.getContext('2d').drawImage(src, 0, 0, w, h);
        src = half;
      }
      var c = document.createElement('canvas'), g = c.getContext('2d');
      c.width = cw; c.height = ch;
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.drawImage(src, 0, 0, cw, ch);
      try {
        var d = g.getImageData(0, 0, cw, ch), p = d.data;
        for (var i = 0; i < p.length; i += 4) { p[i] = (p[i] & 248) | (p[i] >> 5); p[i + 1] = (p[i + 1] & 248) | (p[i + 1] >> 5); p[i + 2] = (p[i + 2] & 248) | (p[i + 2] >> 5); }
        g.putImageData(d, 0, 0);
      } catch (e) { /* as it is */ }
      if (!c.toBlob) return done(null);
      c.toBlob(function (b) { done(b); }, 'image/png');
    };
    img.src = url;
  }
  // a picture for a game, to the car: done(true), or done(false, why)
  function sendCover(game, picture, done) {
    toCover(picture, function (png) {
      if (!png) return done(false, 'not a picture this phone can read');
      ask('POST', base + 'covers?name=' + encodeURIComponent(game), png, function (x) {
        if (!x) { gone(); return done(false, 'the car did not answer'); }
        var a = answer(x);
        done(!!a.ok, a.error || 'not taken');
      });
    });
  }
  // a game's cover looked up by its name and sent; what came of it is said beside the game
  function lookUp(game, done) {
    said[game] = 'looking for its cover...';
    findArt(game, function (picture, offline) {
      if (!picture) {
        said[game] = offline ? 'no cover: this phone has no way to the internet now' : 'no cover found by its name';
        if (!offline) ask('POST', base + 'covers?name=' + encodeURIComponent(game) + '&found=0', null, function () {});
        return done();
      }
      sendCover(game, picture, function (ok, why) { said[game] = ok ? 'cover found by its name' : 'cover: ' + why; done(); });
    });
  }
  // one after the other, as long as the switch is on; each(n) before the n-th
  function lookUpAll(names, i, done, each) {
    if (i >= names.length || !auto.checked) return done();
    if (each) each(i);
    lookUp(names[i], function () { refresh(); lookUpAll(names, i + 1, done, each); });
  }

  /* ---------- the games in the car ---------- */
  function row(g) {
    var li = make('li'), top = make('div', null, 'top'), what = make('div', null, 'what'), acts = make('div', null, 'acts'), art;
    if (g.cover) { art = make('img', null, 'art'); art.alt = ''; art.src = base + 'covers?name=' + encodeURIComponent(g.name) + '&at=' + Date.now(); }
    else art = make('div', g.name.charAt(0).toUpperCase(), 'art');
    what.appendChild(make('b', g.name));
    what.appendChild(make('small', size(g.size) + ' · ' + (said[g.name] || (g.cover ? 'has a cover' : 'no cover yet'))));
    top.appendChild(art); top.appendChild(what);
    if (!g.cover) {
      var find = make('button', 'Find cover');
      find.onclick = function () { find.disabled = true; find.textContent = 'Looking...'; lookUp(g.name, refresh); };
      acts.appendChild(find);
    }
    var pick = make('label', g.cover ? 'Change cover' : 'Pick a picture'), file = make('input');
    file.type = 'file'; file.accept = 'image/*';
    file.onchange = function () {
      var f = file.files && file.files[0];
      if (!f) return;
      said[g.name] = 'sending your picture...';
      sendCover(g.name, f, function (ok, why) { said[g.name] = ok ? 'your own picture' : 'cover: ' + why; refresh(); });
    };
    pick.appendChild(file);
    acts.appendChild(pick);
    if (g.cover) {
      var none = make('button', 'No cover');
      none.onclick = function () { ask('DELETE', base + 'covers?name=' + encodeURIComponent(g.name), null, function (x) { if (!x) return gone(); said[g.name] = 'no cover'; refresh(); }); };
      acts.appendChild(none);
    }
    var del = make('button', 'Remove', 'del');
    del.onclick = function () {
      if (!confirm('Remove ' + g.name + ' from the car?')) return;
      ask('DELETE', base + 'games?name=' + encodeURIComponent(g.name), null, function (x) { if (!x) return gone(); delete said[g.name]; refresh(); });
    };
    acts.appendChild(del);
    li.appendChild(top); li.appendChild(acts);
    return li;
  }
  function refresh() {
    ask('GET', base + 'games', null, function (x) {
      if (!x) return gone();
      var a = answer(x), all = a.games || [];
      if (x.status !== 200 && !a.error) return gone();
      list.textContent = '';
      if (a.error) return item(list, a.error, 'bad');
      count.textContent = 'In the car' + (all.length ? ' · ' + all.length + (all.length === 1 ? ' game' : ' games') : '');
      all.forEach(function (g) { list.appendChild(row(g)); });
      if (!all.length) item(list, 'None of your own yet.');
    });
  }
  function send(files, i) {
    if (i >= files.length) return refresh();
    var f = files[i], li = item(sent, f.name + ' ...');
    ask('POST', base + 'games?name=' + encodeURIComponent(f.name), f, function (x) {
      if (!x) { li.className = 'bad'; li.textContent = f.name + ': the car did not answer'; return gone(); }
      var a = answer(x), names = a.ok ? [a.name].concat(a.more || []) : [];
      var text = a.ok ? a.name + ' is in the car' + (a.replaced ? ' (replaced)' : '') + (a.more && a.more.length ? ', and ' + a.more.length + ' more from the zip' : '') : f.name + ': ' + (a.error || 'not taken');
      li.className = a.ok ? 'ok' : 'bad';
      li.textContent = text;
      // its cover next (the switch above), then the next game
      if (!names.length || !auto.checked) return send(files, i + 1);
      refresh();
      lookUpAll(names, 0, function () { li.textContent = text; send(files, i + 1); },
        function (n) { li.textContent = text + ' \u00b7 looking for ' + (names.length > 1 ? 'cover ' + (n + 1) + ' of ' + names.length : 'its cover') + '...'; });
    }, null, function (part) { li.textContent = f.name + ' ... ' + Math.round(100 * part) + ' %'; });
  }
  byId('files').onchange = function () {
    var files = Array.prototype.slice.call(this.files || []);
    this.value = '';
    send(files, 0);
  };
  refresh();
})();
</script>
</body>
</html>
`.replace(/%ARTHOST%/g, ART_HOST).replace(/%([A-Z]+)%/g, (m, k) => (WORDS[k] != null ? WORDS[k] : m));

const CLOSED = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SNES</title></head>' +
    '<body style="font: 17px sans-serif; padding: 20px">Nothing here. Open "Add games" in the SNES app on the car\'s screen and scan the code it shows.</body></html>\n';

// (the page may ask the car, and the one place its games' box art is looked up; a picture it shows is the car's, or one the phone holds)
const HEADERS = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' " + ART_HOST + "; img-src 'self' blob:; base-uri 'none'; form-action 'none'",
};

/** opts: { token, port, dir, covers: the covers folder (beside dir, without it), tell(message) } -> { handle(req, res), listen(addresses), close() } */
function createPage(opts) {
    const tell = opts.tell || (() => {});
    const token = Buffer.from(String(opts.token));
    const coverDir = opts.covers || path.join(path.dirname(opts.dir), covers.COVERS);
    const servers = new Map();          // address -> http.Server
    let strangers = 0;

    const send = (res, code, type, body) => {
        const data = Buffer.from(body);
        res.writeHead(code, Object.assign({ 'Content-Type': type, 'Content-Length': data.length }, HEADERS));
        res.end(data);
    };
    const json = (res, code, o) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(o) + '\n');

    /** what follows /<token> in the path, or null without the token */
    function inside(pathname) {
        const given = Buffer.from(pathname.slice(1, 1 + token.length));
        if (pathname[0] !== '/' || given.length !== token.length || !crypto.timingSafeEqual(given, token)) return null;
        const rest = pathname.slice(1 + token.length);
        return rest === '' || rest[0] === '/' ? rest : null;
    }

    /** a game into the folder: { saved } or { why, code } (said on the car's screen too) */
    function keep(name, data) {
        try {
            const saved = games.save(opts.dir, name, data);
            tell(Object.assign({ event: 'saved' }, saved));
            return { saved };
        } catch (e) {
            const why = e.refused ? e.message : 'the car could not save it (' + (e.code || 'error') + ')';
            if (!e.refused) console.error('snes loader page: saving ' + games.shown(name) + ': ' + e.message);
            tell({ event: 'refused', name: games.safeName(name) || games.shown(name), why });
            return { why, code: e.refused ? 400 : 500 };
        }
    }

    /** the request's body, when it is no longer than max: done(bytes); a longer one is answered here */
    function body(req, res, max, done) {
        if (Number(req.headers['content-length']) > max) return json(res, 413, { ok: false, error: 'bigger than ' + (max >= 1 << 20 ? (max >> 20) + ' MB' : (max >> 10) + ' KB') });
        const parts = [];
        let size = 0, over = false;
        req.on('data', (d) => {
            if (over) return;
            size += d.length;
            if (size > max) { over = true; parts.length = 0; json(res, 413, { ok: false, error: 'bigger than ' + (max >= 1 << 20 ? (max >> 20) + ' MB' : (max >> 10) + ' KB') }); req.destroy(); return; }
            parts.push(d);
        });
        req.on('error', () => { over = true; });
        req.on('end', () => { if (!over) done(Buffer.concat(parts, size)); });
        return null;
    }

    function receive(req, res, name) {
        // a game, or a .zip with games in it: those are unpacked here and saved as the games they are
        const zip = games.IS_ZIP.test(String(name || '')), max = zip ? games.MAX_ZIP : games.MAX_GAME;
        if (!zip && !games.safeName(name)) { tell({ event: 'refused', name: games.shown(name), why: 'not a .sfc, .smc or .zip file' }); return json(res, 400, { ok: false, error: 'not a .sfc, .smc or .zip file' }); }
        if (Number(req.headers['content-length']) > max) tell({ event: 'refused', name: games.shown(name), why: 'too big' });
        return body(req, res, max, (data) => {
            if (!zip) {
                const r = keep(name, data);
                return r.saved ? json(res, 200, Object.assign({ ok: true }, r.saved)) : json(res, r.code, { ok: false, error: r.why });
            }
            return unzip.games(data, { isGame: games.IS_GAME, max: games.MAX_GAME, most: games.IN_ZIP }).then((list) => {
                const done = list.map((g) => keep(g.name, g.data)), saved = done.filter((r) => r.saved).map((r) => r.saved), failed = done.filter((r) => !r.saved);
                if (!saved.length) return json(res, failed[0].code, { ok: false, error: failed[0].why });
                return json(res, 200, Object.assign({ ok: true }, saved[0], { more: saved.slice(1).map((s) => s.name) }));
            }).catch((e) => {
                // (the zip's own fault is said as it is; anything else must not end the page)
                const why = e && e.zip ? (e.message === 'no game in the zip' ? 'no .sfc or .smc file in the zip' : e.message) : 'the zip could not be unpacked';
                if (!(e && e.zip)) console.error('snes loader page: unpacking ' + games.shown(name) + ': ' + (e && e.message));
                tell({ event: 'refused', name: games.shown(name), why });
                json(res, 400, { ok: false, error: why });
            });
        });
    }

    /** a game's cover: shown, taken, told to be none, or taken out again */
    function cover(req, res, name, query) {
        const game = games.safeName(name);
        if (!game) return json(res, 400, { ok: false, error: 'not a game\'s name' });
        if (req.method === 'GET') {
            const b = covers.read(coverDir, game);
            if (!b) return send(res, 404, 'text/plain; charset=utf-8', 'no cover\n');
            res.writeHead(200, Object.assign({ 'Content-Type': 'image/png', 'Content-Length': b.length }, HEADERS));
            return res.end(b);
        }
        if (req.method === 'POST' && query.found === '0') { tell({ event: 'cover', name: game, found: false }); return json(res, 200, { ok: true }); }
        if (req.method === 'POST') {
            return body(req, res, covers.MAX_COVER, (data) => {
                try {
                    const saved = covers.save(coverDir, opts.dir, game, data);
                    tell({ event: 'cover', name: saved.name, found: true });
                    return json(res, 200, Object.assign({ ok: true }, saved));
                } catch (e) {
                    if (!e.refused) console.error('snes loader page: saving the cover of ' + game + ': ' + e.message);
                    return json(res, e.refused ? 400 : 500, { ok: false, error: e.refused ? e.message : 'the car could not save it (' + (e.code || 'error') + ')' });
                }
            });
        }
        if (req.method === 'DELETE') { const removed = covers.remove(coverDir, game); return json(res, removed ? 200 : 404, { ok: removed }); }
        res.writeHead(405, Object.assign({ Allow: 'GET, POST, DELETE', 'Content-Length': 0 }, HEADERS));
        return res.end();
    }

    function handle(req, res) {
        const url = String(req.url || ''), q = url.indexOf('?');
        const rest = inside(q < 0 ? url : url.slice(0, q));
        if (rest === null) {
            if (++strangers === STRANGERS) tell({ event: 'strangers' });
            return send(res, 404, 'text/html; charset=utf-8', CLOSED);
        }
        const query = q < 0 ? {} : querystring.parse(url.slice(q + 1)), name = Array.isArray(query.name) ? query.name[0] : query.name;
        if (rest === '' && req.method === 'GET') { res.writeHead(302, Object.assign({ Location: '/' + opts.token + '/', 'Content-Length': 0 }, HEADERS)); return res.end(); }
        if (rest === '/' && req.method === 'GET') return send(res, 200, 'text/html; charset=utf-8', HTML);
        if (rest === '/covers') return cover(req, res, name, query);
        if (rest !== '/games') return send(res, 404, 'text/html; charset=utf-8', CLOSED);
        if (req.method === 'GET') {
            // (a folder that cannot be read is not an empty one: the phone says so)
            try { return json(res, 200, { games: covers.mark(games.list(opts.dir), coverDir) }); } catch (e) { return json(res, 500, { ok: false, error: 'The car cannot read its games folder (' + (e.code || 'error') + ')' }); }
        }
        if (req.method === 'POST') return receive(req, res, name);
        if (req.method === 'DELETE') {
            let removed = false;
            try { removed = games.remove(opts.dir, name); } catch (e) { return json(res, 500, { ok: false, error: 'the car could not remove it (' + (e.code || 'error') + ')' }); }
            if (removed) { covers.remove(coverDir, name); tell({ event: 'removed', name: games.safeName(name) }); }
            return json(res, removed ? 200 : 404, { ok: removed });
        }
        res.writeHead(405, Object.assign({ Allow: 'GET, POST, DELETE', 'Content-Length': 0 }, HEADERS));
        return res.end();
    }

    /** serves on these addresses, and on no others any more */
    function listen(addresses) {
        const want = (addresses || []).filter((a, i, all) => typeof a === 'string' && all.indexOf(a) === i);
        Array.from(servers.keys()).filter((a) => want.indexOf(a) < 0).forEach((a) => { servers.get(a).close(); servers.delete(a); });
        want.filter((a) => !servers.has(a)).forEach((a) => {
            const server = http.createServer(handle);
            server.maxConnections = 16;
            server.setTimeout(60000);
            server.on('error', (e) => {
                if (servers.get(a) === server) servers.delete(a);
                console.error('snes loader page: ' + a + ':' + opts.port + ': ' + e.message);
                tell({ event: 'listening', addresses: Array.from(servers.keys()).filter((x) => servers.get(x).listening), error: a + ': ' + (e.code || e.message) });
            });
            server.listen(opts.port, a, () => tell({ event: 'listening', addresses: Array.from(servers.keys()).filter((x) => servers.get(x).listening) }));
            servers.set(a, server);
        });
    }

    function close() { servers.forEach((s) => s.close()); servers.clear(); }

    games.sweep(opts.dir);
    covers.sweep(coverDir);
    return { handle, listen, close };
}

if (require.main === module) {
    let config = null;
    try { config = JSON.parse(process.argv[2]); } catch (e) { /* below */ }
    if (!config || !/^[0-9a-f]{16,64}$/.test(config.token || '') || !(config.port > 0) || typeof config.dir !== 'string') {
        console.error('snes loader page: started without its token, port and folder');
        process.exit(2);
    }
    const tell = (m) => { if (process.connected) process.send(m); };
    const page = createPage({ token: config.token, port: config.port, dir: config.dir, covers: typeof config.covers === 'string' ? config.covers : null, tell });
    const cannot = games.unusable(config.dir);
    if (cannot) { console.error('snes loader page: the games folder ' + config.dir + ': ' + cannot); tell({ event: 'folder', error: cannot }); }
    process.on('message', (m) => { if (m && m.op === 'listen') page.listen(m.addresses); });
    // the service is gone: so is the page
    process.on('disconnect', () => { page.close(); process.exit(0); });
    process.on('SIGTERM', () => { page.close(); process.exit(0); });
}

module.exports = { createPage, HTML, WORDS, ART_HOST };
