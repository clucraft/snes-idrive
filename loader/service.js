'use strict';
/**
 * service.js - the SNES game loader: lets the SNES app open a page on the car Wi-Fi that takes games from a phone.
 *
 * An app cannot do this itself: the head unit's firewall drops every connection to it. This service runs as
 * root for these things only: the rule for the page's port in the firewall while the page is open (nft.js),
 * starting the page as the SNES app's own user (page.js), which is the process that listens on the car Wi-Fi
 * and writes the games, into the app's own folder, and starting the program that reads a USB gamepad, as that
 * user too (further down).
 *
 * Started by the app's connection to /run/clucraft-snes-loader.sock (systemd socket activation, never at
 * boot); that socket is open to the SNES app's group alone (sockgroup.js). A JSON object a line:
 *
 *   {"cmd":"status"}   -> {"ok":true,"version":"...","app":true,"page":{...}}
 *   {"cmd":"open"}     -> the same, with the page open: {"open":true,"url":"http://172.16.222.97:8494/<token>/",
 *                         "urls":[...],"nets":[{"kind":"car","name":"wlan_bridge","url":"..."}],"until":<ms>,
 *                         "firewall":"...","saved":[{"name","size","replaced","removed","refused","cover"}],"note":"..."}
 *                         (cover: true once the game's cover came from the phone too, false when the phone
 *                         found none for its name; "coverOnly": the line is about a cover alone, of a game sent before)
 *                         and {"event":"page","page":{...}} to that connection whenever the page changes
 *   {"cmd":"open","joined":true}   the same, on a Wi-Fi the head unit has joined too (a home network, a
 *                         phone's hotspot: kind "joined"), which is then the first of "nets" and the "url".
 *                         Without it the page is on the head unit's own Wi-Fi alone.
 *   {"cmd":"close"}    -> closes the page
 *
 * The page belongs to the connection that opened it: when the app closes it or goes, the page and its
 * firewall rules go too; after PAGE_MINUTES without a game they go as well. With no connection and no page
 * for a while the service ends, until the app's next connection.
 *
 * A third thing an app cannot do: read a USB gamepad. The head unit's kernel has no driver for one, and its
 * USB devices are not an app's to open (pad.js). While its drawn screen shows (a game, or the list of them) the app may ask for one:
 *
 *   {"cmd":"pad"}              -> the same answer, with "pad":{"on":true,"name":"Controller" or null,"buttons":<bits>}
 *                                 and {"event":"pad","pad":{...}} to that connection whenever a pad is plugged in
 *                                 or pulled out, and whenever its buttons change (the bits: pad.js, PAD_FULL)
 *   {"cmd":"pad","on":false}   -> no more of it
 *
 * The pad is read for the connection that asked, and no longer. The program that reads it (snes-usbpipe) runs as
 * the SNES app's user in the group the head unit gives its USB devices to, not as root, and no port and no
 * firewall rule comes with it.
 *
 * And a fourth: play a sound. An app has no sound device (sound.js). While a game runs the app may send its sound:
 *
 *   {"cmd":"sound","rate":32040}   -> the same answer, with "sound":{"on":true,"state":"starting"}. From then on
 *                                 what the app sends on that connection is no longer lines but the game's sound,
 *                                 signed 16-bit little-endian, left and right, `rate` samples a second, as it
 *                                 is made; {"event":"sound","sound":{"on":true,"state":"playing"|"waiting"|
 *                                 "busy"|"error","error":...}} comes back whenever that changes. The sound ends
 *                                 with the connection.
 *
 * The program that plays it (snes-sound) runs as nobody in the group of the head unit's sound devices, not as
 * root. That it is heard is the app's doing: it asks the head unit's audio manager for the speakers.
 *
 * Part of snes-idrive (MIT). Runs on the head unit's Node 8.
 */
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const games = require('./games');
const covers = require('./covers');
const firewall = require('./nft');
const pads = require('./pad');
const sounds = require('./sound');

const VERSION = '0.3.0';
const PORT = 8494;                  // (the MGU Store's own page is 8470; other apps' pages 8490 to 8492; the NES game loader's 8493)
const PAGE_MINUTES = 15;
const REFRESH_MS = 5000;            // the car Wi-Fi's addresses and the firewall rules are looked at this often
const IDLE_MS = 2 * 60 * 1000;
const KEPT = 30;                    // games named in the page's status
const PAD_SCAN_MS = 2000;           // a gamepad plugged in while the app asks is found within this
const PAD_SHORT_MS = 3000;          // a gamepad's helper that ends sooner than this did not work...
const PAD_TRIES = 5;                // ...and after this many in a row it is not started again for this game
const SOUND_SHORT_MS = 3000, SOUND_TRIES = 5;   // the same for the program that plays a game's sound
const SOUND_AGAIN_MS = 1000;        // it is started again this long after it ended, while the app still sends

/**
 * The Wi-Fi a phone reaches the head unit on: its interfaces, [{ name, address, kind }].
 *   kind "car"     the head unit's own Wi-Fi: the hotspot's bridge (wlan_bridge, 172.16.222.x), which wireless
 *                  CarPlay's phone is on too, and an access point of the head unit's own.
 *   kind "joined"  a Wi-Fi the head unit has joined (wlan0, wlan1): a home network, a phone's hotspot. There it
 *                  is a guest among whoever else is on that network, so these are here only when `joined` is
 *                  asked for (the app's setting). They come first then: a car that has joined a Wi-Fi is, as
 *                  a rule, reached on it, and its own Wi-Fi has nobody on it.
 * Never the car's own networks beside those (vlan*, socnet0).
 * `only` names the interfaces instead (a test; "*" is every one, a PC's own network: the emulator).
 * `all`: the interfaces, in place of this computer's (a test).
 */
function carWifi(only, joined, all) {
    const list = all || os.networkInterfaces(), out = [], every = !!only && only.indexOf('*') >= 0;
    Object.keys(list).forEach((name) => (list[name] || []).forEach((a) => {
        if (a.family !== 'IPv4' && a.family !== 4) return;
        let kind = null;
        if (only) { if (every || only.indexOf(name) >= 0) kind = joined ? 'joined' : 'car'; }
        else if (a.internal) kind = null;
        else if (name === 'wlan_bridge' || /^(uap|ap)\d/.test(name) || /^172\.16\.222\./.test(a.address)) kind = 'car';
        else if (joined && /^wlan\d+$/.test(name) && !/^169\.254\./.test(a.address)) kind = 'joined';
        if (kind) out.push({ name, address: a.address, internal: !!a.internal, kind });
    }));
    return out.sort((a, b) => (b.kind === 'joined') - (a.kind === 'joined') || (b.name === 'wlan_bridge') - (a.name === 'wlan_bridge') || a.internal - b.internal);
}

/**
 * opts: { listen: a path or { fd }, oapDir, port, interfaces: [names] (else the car Wi-Fi's), nft: the program
 *         (null: the firewall is left alone), asSelf: the page and the gamepad's helper run as this process's
 *         user, pageMinutes, idleMs, refreshMs, exit: false to stay (tests), log,
 *         padPipe: [the gamepad's helper program, arguments...], padFind(): the pads plugged in, padScanMs,
 *         padEnv: the helper's environment,
 *         soundPipe: [the program that plays sound, arguments before its own...] (null: no sound here),
 *         soundDevice, soundEnv, etc: the folder of passwd and group (a test) }
 */
function createService(opts) {
    const o = Object.assign({ port: PORT, nft: 'nft', pageMinutes: PAGE_MINUTES, idleMs: IDLE_MS, refreshMs: REFRESH_MS,
        padPipe: [path.join(__dirname, 'snes-usbpipe')], padFind: pads.find, padScanMs: PAD_SCAN_MS,
        soundPipe: [path.join(__dirname, 'snes-sound')], soundDevice: sounds.DEVICE }, opts || {});
    const log = o.log || ((s) => console.log(s));
    const connections = new Set();
    let page = null, pad = null, sound = null, lastUse = Date.now(), stopping = false, whyClosed = null;

    const view = () => (page
        ? { open: true, url: page.urls[0] || null, urls: page.urls, nets: page.nets, until: page.until, firewall: page.firewall, saved: page.saved, note: page.note }
        : { open: false, why: whyClosed });
    const padView = () => (pad ? { on: true, name: pad.dev ? pad.dev.name : null, buttons: pad.buttons, error: pad.error } : { on: false });
    const soundView = () => (sound ? { on: true, state: sound.state, error: sound.error } : { on: false });
    const status = () => ({ ok: true, version: VERSION, app: !!games.findApp(o.oapDir), page: view(), pad: padView(), sound: soundView() });
    const say = (c, obj) => { if (c && !c.destroyed) { try { c.write(JSON.stringify(obj) + '\n'); } catch (e) { /* gone */ } } };
    const changed = () => { if (page) say(page.owner, { event: 'page', page: view() }); };
    const padChanged = () => { if (pad) say(pad.owner, { event: 'pad', pad: padView() }); };

    /** the Wi-Fi as it is now: the port open on it, the page listening on it, its address for the code */
    function refresh() {
        if (!page) return;
        const wifi = carWifi(o.interfaces, page.joined);
        // (an interface with two addresses is one interface to the firewall)
        const names = wifi.map((i) => i.name).filter((n, i, all) => all.indexOf(n) === i);
        const before = JSON.stringify([page.nets, page.firewall, page.note]);
        if (o.nft) {
            const r = firewall.open(names, o.port, { program: o.nft, last: page.signature });
            page.signature = r.errors.length ? null : r.signature;
            page.firewall = r.errors.length ? 'failed: ' + r.errors[0] : names.length ? 'open on ' + names.join(', ') : 'nothing to open';
            if (r.changed || r.errors.length) log('firewall: ' + page.firewall);
        } else page.firewall = 'left alone';
        try { page.child.send({ op: 'listen', addresses: wifi.map((i) => i.address) }); } catch (e) { /* it is going */ }
        // (the first is the one for the code: the app shows it, and says which Wi-Fi it is by its kind)
        page.nets = wifi.map((i) => ({ kind: i.kind, name: i.name, url: 'http://' + i.address + ':' + o.port + '/' + page.token + '/' }));
        page.urls = page.nets.map((n) => n.url);
        page.note = wifi.length ? null : page.joined ? 'No Wi-Fi a phone could be on: connect the car to the Wi-Fi the phone is on, or the phone to the car for wireless CarPlay'
            : 'The car\'s Wi-Fi is off: switch on its hotspot, or connect the phone for wireless CarPlay';
        // (for whoever reads the journal: what the head unit has, when none of it is a Wi-Fi to open the page on)
        const seen = wifi.length ? '' : carWifi(['*']).map((i) => i.name + ' ' + i.address).join(', ');
        if (seen !== page.seen) { page.seen = seen; if (seen) log('no Wi-Fi for the page among the interfaces: ' + seen); }
        if (JSON.stringify([page.nets, page.firewall, page.note]) !== before) changed();
    }

    /** joined: on a Wi-Fi the head unit has joined too, not its own alone (the app asks, by its setting) */
    function openPage(owner, joined) {
        const app = games.findApp(o.oapDir);
        if (!app) return { ok: false, error: 'The SNES app is not installed' };
        if (page) {                                  // open already: it is this connection's now, for its full time
            page.owner = owner;
            page.until = Date.now() + o.pageMinutes * 60000;
            if (page.joined !== joined) { page.joined = joined; refresh(); }
            return status();
        }
        // the page runs as the app's user; if that were root (it never is on a head unit), there is no page
        if (!o.asSelf && !(app.uid > 0 && app.gid > 0)) return { ok: false, error: 'The SNES app\'s folder belongs to root: no page as root' };
        // It is started inside the app's data folder and names the games folder from there. The app's user
        // alone does not get that far: the way leads through a folder that opens to a group the head unit gives
        // its apps' processes, and a process started as another user keeps no such group. The data folder is
        // the app's to write in already, so being put there gives the page nothing the app has not. A link in
        // its place is not followed (the app cannot put one there: its own folder is not its to write in).
        try {
            const st = o.asSelf ? fs.statSync(app.data) : fs.lstatSync(app.data);
            if (!st.isDirectory()) throw new Error('not a folder');
        } catch (e) {
            log('no page: ' + app.data + ': ' + (e.code || e.message));
            return { ok: false, error: 'The SNES app has no data folder: ' + (e.code || e.message) };
        }
        const token = crypto.randomBytes(10).toString('hex');
        const as = o.asSelf ? {} : { uid: app.uid, gid: app.gid };
        let child;
        try {
            child = fork(path.join(__dirname, 'page.js'), [JSON.stringify({ token, port: o.port, dir: games.GAMES, covers: covers.COVERS })],
                Object.assign({ cwd: app.data, env: { PATH: process.env.PATH || '/usr/bin:/bin' }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [] }, as));
        } catch (e) {
            log('the page did not start: ' + e.message);
            return { ok: false, error: 'The page did not start: ' + (e.code || e.message) };
        }
        const mine = page = { token, child, owner, joined, until: Date.now() + o.pageMinutes * 60000, urls: [], nets: [], firewall: null, saved: [], note: null, signature: null, timer: null };
        child.on('message', (m) => {
            if (page !== mine || !m) return;
            if (m.event === 'folder') return log('the page cannot use the games folder: ' + String(m.error).slice(0, 80));
            if (m.event === 'saved' || m.event === 'removed' || m.event === 'refused') {
                lastUse = Date.now();
                mine.until = Date.now() + o.pageMinutes * 60000;
                mine.saved = mine.saved.concat([{ name: String(m.name || '').slice(0, 80), size: m.size | 0, replaced: !!m.replaced, removed: m.event === 'removed', refused: m.event === 'refused' ? String(m.why || 'not taken').slice(0, 120) : null }]).slice(-KEPT);
                log(m.event === 'saved' ? 'saved ' + m.name + ' (' + m.size + ' bytes)' : m.event === 'removed' ? 'removed ' + m.name : 'refused ' + m.name + ': ' + m.why);
                changed();
            } else if (m.event === 'cover') {
                // a game's cover came after it, or the phone found none: said with the game, when that is still in the list
                lastUse = Date.now();
                mine.until = Date.now() + o.pageMinutes * 60000;
                const name = String(m.name || '').slice(0, 80), found = m.found === true;
                const of = mine.saved.filter((g) => g.name === name && !g.removed && !g.refused).pop();
                if (of) of.cover = found; else mine.saved = mine.saved.concat([{ name, size: 0, replaced: false, removed: false, refused: null, coverOnly: true, cover: found }]).slice(-KEPT);
                log(found ? 'the cover of ' + name + ' saved' : 'no cover found for ' + name);
                changed();
            } else if (m.event === 'listening') {
                if (m.error) log('the page cannot listen on ' + m.error);
            } else if (m.event === 'strangers') closePage('too many requests without the code');
        });
        // (a page that could not be started says so here, and never ends: it is closed as one that ended)
        child.on('error', (e) => { log('the page: ' + e.message); if (page === mine && /^spawn/.test(e.syscall || '')) { mine.child = null; closePage('the page did not start (' + (e.code || e.message) + ')'); } });
        child.on('exit', (code, signal) => { if (page === mine) { mine.child = null; closePage('the page ended (' + (signal || code) + ')'); } });
        mine.timer = setInterval(() => {
            if (page !== mine) return;
            if (Date.now() > mine.until) return closePage(o.pageMinutes + ' minutes without a game');
            refresh();
        }, o.refreshMs);
        log('page open for ' + app.games + (o.asSelf ? '' : ', as user ' + app.uid) + (joined ? ', on a Wi-Fi the head unit has joined too' : ', on the car\'s own Wi-Fi alone'));
        refresh();
        return status();
    }

    function closePage(why) {
        if (!page) return;
        const was = page;
        page = null;
        whyClosed = why || null;
        clearInterval(was.timer);
        if (was.child) { try { was.child.kill('SIGTERM'); } catch (e) { /* gone */ } }
        if (o.nft) { const n = firewall.shut({ program: o.nft }); if (n) log('firewall: ' + n + ' rule(s) taken out'); }
        log('page closed' + (why ? ': ' + why : ''));
        say(was.owner, { event: 'page', page: view() });
        lastUse = Date.now();
    }

    /* ---------- a USB gamepad, for as long as the app asks ---------- */
    /** the pad that is plugged in, when one is and none is read yet: its buttons to the app from now on */
    function padScan() {
        if (!pad || pad.reader || pad.error) return;
        const mine = pad;
        let dev = null, as = {};
        try { dev = (o.padFind() || [])[0] || null; } catch (e) { log('gamepad: ' + e.message); }
        if (!dev) return;
        if (!o.asSelf) {
            // its helper is not root: the SNES app's user, in the group that may open the head unit's USB devices
            try { as = { uid: mine.app.uid, gid: fs.statSync(dev.node).gid }; } catch (e) { log('gamepad: ' + dev.node + ': ' + (e.code || e.message)); return; }
        }
        const startT = Date.now();
        mine.dev = dev;
        log('gamepad: ' + dev.name + ' (' + ('000' + dev.vid.toString(16)).slice(-4) + ':' + ('000' + dev.pid.toString(16)).slice(-4) + ') at ' + dev.node);
        mine.reader = pads.open(dev, {
            pipe: o.padPipe, as, env: o.padEnv, log: (s) => log('gamepad: ' + s),
            onButtons: (b) => { if (pad === mine && mine.buttons !== b) { mine.buttons = b; padChanged(); } },
            onClose: (why, unplugged) => {
                if (pad !== mine) return;
                mine.reader = null; mine.dev = null; mine.buttons = 0;
                mine.fails = !unplugged && Date.now() - startT < PAD_SHORT_MS ? mine.fails + 1 : 0;
                if (mine.fails >= PAD_TRIES) mine.error = 'The gamepad cannot be read: ' + why;
                log('gamepad: ' + why + (mine.error ? ' (' + PAD_TRIES + ' times: not tried again for this game)' : ''));
                padChanged();
            },
        });
        padChanged();
    }

    function padOn(owner) {
        const app = o.asSelf ? null : games.findApp(o.oapDir);
        if (!o.asSelf && !(app && app.uid > 0)) return { ok: false, error: 'The SNES app is not installed' };
        if (pad) { pad.owner = owner; return status(); }        // asked already: it is this connection's now
        const mine = pad = { owner, app, reader: null, dev: null, buttons: 0, fails: 0, error: null, timer: null };
        mine.timer = setInterval(padScan, o.padScanMs);
        log('gamepad: the app asks for one');
        padScan();
        return status();
    }

    function padOff(why) {
        if (!pad) return;
        const was = pad;
        pad = null;
        clearInterval(was.timer);
        if (was.reader) was.reader.close();
        log('gamepad: no longer read' + (why ? ': ' + why : ''));
        lastUse = Date.now();
    }

    /* ---------- a game's sound, for as long as the app sends it ---------- */
    function soundStart(mine) {
        const startT = Date.now();
        mine.player = sounds.open({
            pipe: o.soundPipe, device: o.soundDevice, rate: mine.rate, as: mine.as, env: o.soundEnv, log: (s) => log('sound: ' + s),
            onState: (st) => {
                if (sound !== mine) return;
                if (st.state === 'ended') {
                    mine.player = null;
                    // a player that ends at once cannot play here (no sound library, no such device): not for ever again
                    mine.fails = Date.now() - startT < SOUND_SHORT_MS ? mine.fails + 1 : 0;
                    if (st.error) mine.error = st.error;
                    if (mine.fails >= SOUND_TRIES) { mine.state = 'error'; mine.error = mine.error || 'the sound cannot be played'; }
                    else mine.timer = setTimeout(() => { if (sound === mine) soundStart(mine); }, o.soundAgainMs || SOUND_AGAIN_MS);
                } else {
                    mine.state = st.state;
                    if (st.error) mine.error = st.error; else if (st.state === 'playing' || st.state === 'open') mine.error = null;
                }
                const now = mine.state + (mine.error ? ': ' + mine.error : '');
                if (now !== mine.said) { mine.said = now; log('sound: ' + now + (mine.state === 'error' ? ' (' + SOUND_TRIES + ' times: not tried again for this game)' : '')); }
                say(mine.owner, { event: 'sound', sound: soundView() });
            },
        });
    }

    function soundOn(owner, rate) {
        if (!o.soundPipe) return { ok: false, error: 'No sound on this computer' };
        const r = Math.round(Number(rate));
        if (!(r >= 8000 && r <= 192000)) return { ok: false, error: 'sound: "rate" is the samples a second, 8000 to 192000' };
        let as = {};
        if (!o.asSelf) { try { as = sounds.ids(o.etc); } catch (e) { log('sound: ' + e.message); return { ok: false, error: e.message }; } }
        if (sound) soundOff('asked again');
        const mine = sound = { owner, rate: r, as, player: null, fails: 0, state: 'starting', error: null, said: null, timer: null };
        // from here on this connection's bytes are the sound
        owner.pcm = (d) => { if (sound === mine && mine.player) mine.player.write(d); };
        log('sound: the app sends a game\'s, ' + r + ' samples a second');
        soundStart(mine);
        return status();
    }

    function soundOff(why) {
        if (!sound) return;
        const was = sound;
        sound = null;
        clearTimeout(was.timer);
        if (was.player) was.player.close();
        log('sound: no longer played' + (why ? ': ' + why : ''));
        lastUse = Date.now();
    }

    function onLine(c, line) {
        let m = null;
        try { m = JSON.parse(line); } catch (e) { /* below */ }
        lastUse = Date.now();
        if (!m || typeof m.cmd !== 'string') return say(c, { ok: false, error: 'a JSON object with "cmd" a line' });
        if (m.cmd === 'status') return say(c, status());
        if (m.cmd === 'open') return say(c, openPage(c, m.joined === true));
        if (m.cmd === 'close') { if (page && page.owner === c) closePage('closed by the app'); return say(c, status()); }
        if (m.cmd === 'pad') {
            if (m.on !== false) return say(c, padOn(c));
            if (pad && pad.owner === c) padOff('the app says so');
            return say(c, status());
        }
        if (m.cmd === 'sound') return say(c, soundOn(c, m.rate));
        say(c, { ok: false, error: 'unknown: ' + m.cmd.slice(0, 20) });
    }

    const server = net.createServer((c) => {
        connections.add(c);
        lastUse = Date.now();
        // lines of JSON, until the connection is one that sends a game's sound (c.pcm, set by "sound"): bytes then
        let held = Buffer.alloc(0);
        c.on('data', (d) => {
            if (c.pcm) return c.pcm(d);
            held = held.length ? Buffer.concat([held, d]) : d;
            for (let nl = held.indexOf(10); nl >= 0 && !c.pcm; nl = held.indexOf(10)) {
                const line = held.slice(0, nl).toString('utf8');
                held = held.slice(nl + 1);
                if (line.trim()) onLine(c, line);
            }
            if (c.pcm) { const rest = held; held = Buffer.alloc(0); if (rest.length) c.pcm(rest); return; }
            if (held.length > 4096) c.destroy();
        });
        c.on('error', () => {});
        c.on('close', () => {
            connections.delete(c);
            lastUse = Date.now();
            if (page && page.owner === c) closePage('the app left');
            if (pad && pad.owner === c) padOff('the app left');
            if (sound && sound.owner === c) soundOff('the app left');
        });
    });
    server.on('error', (e) => { log('socket: ' + e.message); stop(1); });

    const idle = setInterval(() => {
        if (!page && !pad && !sound && !connections.size && Date.now() - lastUse > o.idleMs) { log('nothing to do: ending until the app asks again'); stop(0); }
    }, Math.min(10000, Math.max(50, o.idleMs / 2)));

    function stop(code) {
        if (stopping) return;
        stopping = true;
        clearInterval(idle);
        closePage('the service ends');
        padOff('the service ends');
        soundOff('the service ends');
        connections.forEach((c) => c.destroy());
        try { server.close(); } catch (e) { /* not listening */ }
        if (o.exit !== false) setTimeout(() => process.exit(code || 0), 100);
    }

    if (o.listen) server.listen(o.listen);
    return { server, stop, status, closePage, carWifi: () => carWifi(o.interfaces) };
}

if (require.main === module) {
    const env = process.env;
    const systemd = Number(env.LISTEN_FDS) >= 1;
    const socket = env.SNES_LOADER_SOCK || '/run/clucraft-snes-loader.sock';
    if (!systemd) { try { fs.unlinkSync(socket); } catch (e) { /* none */ } }
    const service = createService({
        listen: systemd ? { fd: 3 } : socket,
        oapDir: env.SNES_LOADER_OAP,
        port: Number(env.SNES_LOADER_PORT) || PORT,
        interfaces: env.SNES_LOADER_IFACES ? env.SNES_LOADER_IFACES.split(',') : null,
        nft: env.SNES_LOADER_NFT === 'none' ? null : env.SNES_LOADER_NFT || 'nft',
        asSelf: env.SNES_LOADER_AS_SELF === '1',
        log: (s) => console.log('clucraft-snes-loader: ' + s),
    });
    console.log('clucraft-snes-loader ' + VERSION + ': listening for the SNES app');
    // the SNES app may have been installed after the socket was made: the socket is its group's from now
    if (systemd) { try { require('./sockgroup').give(socket, env.SNES_LOADER_OAP); } catch (e) { console.log('clucraft-snes-loader: socket: ' + e.message); } }
    process.on('SIGTERM', () => service.stop(0));
    process.on('SIGINT', () => service.stop(0));
    process.on('uncaughtException', (e) => {
        console.error('clucraft-snes-loader: ' + ((e && e.stack) || e));
        try { service.closePage('an error'); } catch (e2) { /* the unit's ExecStopPost clears the firewall */ }
        process.exit(1);
    });
}

module.exports = { createService, carWifi, VERSION, PORT };
