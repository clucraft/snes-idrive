'use strict';
/**
 * covers.js - what the loader takes as a game's cover and where it puts it: a small PNG, into the SNES app's
 * covers folder, <the app's data folder>/covers, beside its games folder (games.js has how that is found).
 *
 * The page a phone sends games through makes the cover: it looks a game's box art up by its name, or takes a
 * picture the phone picks, makes it as small as the app shows it (SIDE pixels each way at most; the head unit
 * draws a picture without smoothing, so it is kept at the size it is shown) and sends it as a PNG. What arrives
 * is checked here for being that: a PNG by its header and by the layout of its parts, 8 bits a channel, not
 * interlaced, no bigger than SIDE either way, no longer than MAX_COVER. Its pixels are not unpacked here: the
 * app does that when it shows the cover, with a limit on what may come out (app/png.js).
 *
 * A cover is named as its game, with .png in place of the game's ending, and is taken only for a game that is
 * in the games folder. It goes when its game is removed.
 *
 * Part of the SNES game loader (snes-idrive, MIT). Runs on the head unit's Node 8.
 */
const fs = require('fs');
const path = require('path');
const games = require('./games');

const COVERS = 'covers';            // the covers folder, in the app's data folder
const SIDE = 256;                   // a cover's width and height, at most (app/covers.js: SIDE)
const MAX_COVER = 320 << 10;        // one cover (app/covers.js reads no bigger one)
const MAX_FOLDER = 16 << 20;        // all of them together: they share the app's part of the disk with its games and saves
const SIGN = [137, 80, 78, 71, 13, 10, 26, 10];

/** an error whose message is for the person at the phone */
function refused(message) { const e = new Error(message); e.refused = true; return e; }

/** why `data` is no cover, or null when it is one */
function refuse(data) {
    if (!data || data.length < 57) return 'not a PNG picture';
    if (data.length > MAX_COVER) return 'bigger than ' + (MAX_COVER >> 10) + ' KB';
    for (let i = 0; i < 8; i++) if (data[i] !== SIGN[i]) return 'not a PNG picture';
    if (data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') return 'not a PNG picture';
    const w = data.readUInt32BE(16), h = data.readUInt32BE(20);
    if (!(w >= 1 && w <= SIDE && h >= 1 && h <= SIDE)) return 'not ' + SIDE + ' pixels each way at most';
    if (data[24] !== 8 || (data[25] !== 2 && data[25] !== 6) || data[26] !== 0 || data[27] !== 0 || data[28] !== 0) return 'not a PNG of the kind the page makes';
    // its parts, one after the other to its end: the header, the packed pixels, the end, and nothing after it
    let p = 8, packed = 0, ended = false;
    while (p + 12 <= data.length && !ended) {
        const len = data.readUInt32BE(p), name = data.toString('latin1', p + 4, p + 8);
        if (len > data.length - p - 12 || !/^[A-Za-z]{4}$/.test(name)) return 'a damaged picture';
        if (name === 'IDAT') packed += len;
        if (name === 'IEND') ended = true;
        p += 12 + len;
    }
    if (!ended || p !== data.length || !packed) return 'a damaged picture';
    return null;
}

/** the cover's file name for the game sent as `raw`, or null when that cannot be a game's name */
function coverName(raw) {
    const name = games.safeName(raw);
    return name ? name.slice(0, -4) + '.png' : null;
}

/** the covers in the folder: [{ name, size }]. None while there is no folder. */
function list(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const out = [];
    names.filter((n) => /\.png$/i.test(n) && n[0] !== '.').forEach((n) => {
        try { const st = fs.lstatSync(path.join(dir, n)); if (st.isFile()) out.push({ name: n, size: st.size }); } catch (e) { /* gone */ }
    });
    return out;
}

/** the games (games.list) with whether each has a cover: [{ name, size, cover }] */
function mark(gamesList, dir) {
    let have = [];
    try { have = list(dir).map((c) => c.name.slice(0, -4).toLowerCase()); } catch (e) { /* none to be read */ }
    return gamesList.map((g) => ({ name: g.name, size: g.size, cover: have.indexOf(g.name.slice(0, -4).toLowerCase()) >= 0 }));
}

/**
 * Puts a game's cover into the covers folder: { name: the game's, as it is in the games folder, size, replaced }.
 * gamesDir: the games folder (a cover is taken for a game that is there). Throws (refused: true) when it is no
 * cover, or there is no room.
 */
function save(dir, gamesDir, rawGame, data) {
    const asked = games.safeName(rawGame);
    if (!asked) throw refused('not a game\'s name');
    const why = refuse(data);
    if (why) throw refused(why);
    // (named as the game is in the folder, in its letters: the app finds a cover by its game's name)
    const of = games.list(gamesDir).filter((g) => g.name.toLowerCase() === asked.toLowerCase())[0];
    if (!of) throw refused('no such game in the car');
    const game = of.name, name = coverName(game);
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const have = list(dir), same = have.filter((c) => c.name.toLowerCase() === name.toLowerCase());
    if (have.filter((c) => c.name.toLowerCase() !== name.toLowerCase()).reduce((n, c) => n + c.size, 0) + data.length > MAX_FOLDER) throw refused('no room for more covers: the covers folder holds ' + (MAX_FOLDER >> 20) + ' MB at most');
    const tmp = path.join(dir, '.' + name + '.' + process.pid + '.part');
    const fd = fs.openSync(tmp, 'wx', 0o644);          // (never through a link someone left there)
    try {
        fs.writeSync(fd, data, 0, data.length, 0);
        fs.fsyncSync(fd);
    } catch (e) {
        try { fs.closeSync(fd); fs.unlinkSync(tmp); } catch (e2) { /* nothing to clear */ }
        throw e;
    }
    fs.closeSync(fd);
    same.filter((c) => c.name !== name).forEach((c) => { try { fs.unlinkSync(path.join(dir, c.name)); } catch (e) { /* gone */ } });
    fs.renameSync(tmp, path.join(dir, name));
    return { name: game, size: data.length, replaced: same.length > 0 };
}

/** the cover of the game sent as `raw`: its bytes, or null when it has none */
function read(dir, rawGame) {
    const name = coverName(rawGame);
    if (!name) return null;
    let hit = null;
    try { hit = list(dir).filter((c) => c.name.toLowerCase() === name.toLowerCase())[0]; } catch (e) { return null; }
    if (!hit || hit.size > MAX_COVER) return null;
    try { return fs.readFileSync(path.join(dir, hit.name)); } catch (e) { return null; }
}

/** takes a game's cover out of the folder; false when it has none */
function remove(dir, rawGame) {
    const name = coverName(rawGame);
    if (!name) return false;
    let hit = [];
    try { hit = list(dir).filter((c) => c.name.toLowerCase() === name.toLowerCase()); } catch (e) { return false; }
    hit.forEach((c) => { try { fs.unlinkSync(path.join(dir, c.name)); } catch (e) { /* gone */ } });
    return hit.length > 0;
}

/** files a save that was cut short left behind */
function sweep(dir) { games.sweep(dir); }

module.exports = { COVERS, SIDE, MAX_COVER, MAX_FOLDER, refuse, coverName, list, mark, save, read, remove, sweep };
