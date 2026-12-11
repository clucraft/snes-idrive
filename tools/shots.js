'use strict';
/**
 * Pictures of the game's screen while it shows its tabs, drawn by the app's own code (app/tabs.js, addpage.js,
 * covers.js, cards.js, library.js) and played into the kit's software canvas: no car, no emulator, no browser.
 *
 *   node tools/shots.js [folder for the pictures = docs] [--covers <a folder of .png covers>]
 *
 * The screen is iDrive 7's, 1920 x 720, as main.js lays it out there: the head unit's own column on the left
 * left black, the page beside it, the four touch buttons under it. The games are made up for the pictures
 * (tools/sample/: their names, and covers drawn for them); with --covers, a folder of your own covers, named as
 * those games, is used instead.
 *
 *   tabs-games.png       the shelf, covers on the cards that have one
 *   tabs-games-more.png  further along it, the focus on a card's second button
 *   tabs-no-covers.png   the same games with the setting "Game covers" off: a tile each
 *   tabs-add.png         "Add games": the code to scan, and what came in
 *   tabs-settings.png    the settings
 *
 * What the pictures cannot show is what only a car has: the head unit's own column and its fonts' exact metrics.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setup, ROOT, KIT } = require('./setup');

setup();
const RT = path.join(KIT, 'kit', 'runtime');
const { Recorder, play, setImage } = require(path.join(RT, 'record'));
const { Canvas } = require(path.join(RT, 'canvas'));
const { HMI7 } = require(path.join(RT, 'display'));
const { Tabs } = require(path.join(ROOT, 'app', 'tabs'));
const { Covers } = require(path.join(ROOT, 'app', 'covers'));
const { cards } = require(path.join(ROOT, 'app', 'cards'));
const { Library } = require(path.join(ROOT, 'app', 'library'));
const addpage = require(path.join(ROOT, 'app', 'addpage'));

const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'app', 'app.json'), 'utf8'));
const args = process.argv.slice(2), at = args.indexOf('--covers');
const coverDir = at >= 0 ? path.resolve(args[at + 1]) : path.join(__dirname, 'sample', 'covers');
const out = path.resolve(args.filter((a, i) => a.indexOf('--') !== 0 && (at < 0 || i !== at + 1))[0] || path.join(ROOT, 'docs'));
const log = { info() {}, debug() {}, warn(s) { console.log('shots: ' + s); }, error(s) { console.log('shots: ' + s); } };

/* ---------- a head unit's data folder, with made-up games in it ---------- */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'shots-')), romDir = path.join(data, 'roms'), usb = path.join(data, 'usb', 'snes');
[romDir, path.join(data, 'saves'), path.join(data, 'covers'), path.join(data, 'usb'), usb].forEach((d) => fs.mkdirSync(d));
// [file, kilobytes, on a USB stick, what is kept: s a place to carry on from, b a battery memory]
const GAMES = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample', 'games.json'), 'utf8'));
GAMES.forEach((g) => fs.writeFileSync(path.join(g[2] ? usb : romDir, g[0]), Buffer.alloc(g[1] * 1024)));
fs.readdirSync(coverDir).filter((f) => /\.png$/i.test(f)).forEach((f) => {
    // a cover goes where the phone's page puts one; the one of a game on the stick lies beside it, as on a stick
    const game = GAMES.find((g) => g[0].replace(/\.[a-z]+$/i, '').toLowerCase() === f.slice(0, -4).toLowerCase());
    if (game) fs.copyFileSync(path.join(coverDir, f), path.join(game[2] ? usb : path.join(data, 'covers'), f));
});
const lib = new Library({ packs: [], dirs: [romDir], more: () => [usb], dataDir: data, log });
lib.scan();
GAMES.forEach((g) => {
    const game = lib.games.find((q) => q.file === g[0]);
    if (/s/.test(g[3] || '')) lib.setState(game, Buffer.alloc(8));
    if (/b/.test(g[3] || '')) lib.setSram(game, Buffer.alloc(8));
});
lib.scan();
const last = lib.games.find((g) => g.file === GAMES.find((q) => /l/.test(q[3] || ''))[0]);

/* ---------- the app's settings, as they start ---------- */
const values = {};
spec.settings.forEach((s) => { values[s.key] = s.default; });
const settings = {
    schema: spec.settings, get: (k) => values[k], set: (k, v) => { values[k] = v; }, shown: (s) => !s.hidden,
    display: (k) => { const s = spec.settings.find((q) => q.key === k), o = (s.options || []).find((q) => q[0] === values[k]); return o ? o[1] : String(values[k]); },
};

/* ---------- the screen, as main.js puts it together (tabsFrame) ---------- */
const covers = new Covers({ dir: lib.coverDir, setImage, log });
const card = cards({ lib, romDir, resume: () => true, live: () => false });
let phone = { step: 'off', page: null };
const tabs = new Tabs({
    name: spec.title, accent: '#6a5ae0', games: () => lib.games, current: () => last, settings,
    about: card.about, actions: card.actions, cover: (g) => (values.covers !== false ? covers.id(g) : 0), frame: () => covers.frame(),
    empty: ['Send your .sfc, .smc or .zip files from a phone: the tab "Add games".', 'Or put them in a folder "snes" on a USB stick.'],
    words: { ok: 'A', tabs: 'LB and RB' },
    addHints: ['Games and covers are in the tab "Games" as they arrive', 'USB stick: a .png named like its game is its cover'],
    drawAdd: (r, x, y, k, w, h) => addpage.draw(r, x, y, k, w, h, { wait: false, state: phone, joined: true, words: { files: '.sfc, .smc or .zip files', loader: 'SNES game loader', folder: 'snes' } }),
});
/** the head unit's own bar buttons, where the kit says they are (display.js: buttons) */
function buttons() {
    const m = new Recorder(1, 1);
    let x = HMI7.btn.x;
    return spec.screens.find((s) => s.name === 'GAME').buttons.map((b) => { const w = Math.round(m.textWidth(b[1], HMI7.btn.size, { font: 'label' }) * HMI7.btn.k) + HMI7.btn.pad, q = { x, w }; x += w; return q; });
}
function frame(info) {
    const W = HMI7.screen.w, H = HMI7.screen.h, r = new Recorder(W, H), bar = buttons(), top = HMI7.barTop + 10, end = bar[bar.length - 1].x + bar[bar.length - 1].w;
    r.fillRect(HMI7.left, 0, W - HMI7.left, H, '#000000');
    tabs.draw(r, HMI7.left, 0, 1, W - HMI7.left, HMI7.barTop - 8, Object.assign({ status: lib.games.length + ' games', pad: 'Xbox pad' }, info));
    tabs.drawBar(r, bar.map((b) => ({ x: b.x + 6, y: top, w: b.w - 12, h: H - top - 10, lit: false })), { x: end + 36, y: top, w: W - end - 76 });
    return r;
}
/** drawn until every cover the page asks for is there, then saved */
function shot(name, info) {
    return new Promise((resolve) => {
        const again = () => {
            const rev = covers.rev, r = frame(info);
            if (covers.busy || covers.queue.length || covers.rev !== rev) return setTimeout(again, 20);
            const cv = new Canvas(HMI7.screen.w, HMI7.screen.h);
            cv.clear([0, 0, 0, 255]);
            play(r.words(), cv);
            fs.writeFileSync(path.join(out, name), cv.png());
            console.log('shots: ' + path.relative(ROOT, path.join(out, name)));
            resolve();
        };
        again();
    });
}

(async () => {
    if (!fs.existsSync(out)) fs.mkdirSync(out);
    tabs.open('games');
    await shot('tabs-games.png');
    tabs.input({ turn: 3 }); tabs.input({ push: 'S' });
    await shot('tabs-games-more.png');
    values.covers = false;
    tabs.input({ turn: -3 });
    await shot('tabs-no-covers.png', { pad: null });
    values.covers = true;
    tabs.input({ tab: 1 });
    const url = 'http://192.168.50.1:8494/3f9c1e7ab2d04c55aa01/';
    phone = { step: 'open', page: { open: true, url, nets: [{ kind: 'joined', name: 'wlan0', url }], saved: [
        { name: 'Harbor Regatta (USA).sfc', size: 1048576, cover: true }, { name: 'Garage Demo 3.sfc', size: 24576, cover: false }, { name: 'readme.sfc', refused: 'not an SNES game: no cartridge header in it' }] } };
    await shot('tabs-add.png');
    tabs.input({ tab: 1 }); tabs.input({ press: true }); tabs.input({ turn: 8 });
    await shot('tabs-settings.png');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
