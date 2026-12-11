'use strict';
/**
 * library.js - the games (ROM files) the app can start, and what it keeps for each of them.
 *
 * Games come from these places, a later one's file winning over an earlier one's of the same name:
 *   games.pack         app/games/*.sfc: the free game that comes with the app (games/ has its source)
 *   roms.pack          app/roms/*.sfc, *.smc and *.zip on the PC: your own, packed into the app by a build for your car
 *                      (kit/tools/pack_data.py); never in a package that is published
 *   <data>/roms/       .sfc, .smc and .zip files copied to the app's data folder on the head unit (and any
 *                      folder listed in app.json config.romDirs)
 *   a USB stick        .sfc, .smc and .zip files in a folder "snes" at the top of a stick that is plugged in
 *                      (usbFolders; they are played from the stick, not copied)
 *
 * A .zip is a game as it comes out of most collections: one .sfc or .smc file, zipped. It is listed by its
 * own name without being opened, and unpacked in memory when it is played (rom(); unzip.js): the first file in
 * it that is named as a game is the game. Nothing is written for it.
 *
 * Kept per game in <data>/saves/: <game>.srm (the cartridge's battery memory) and <game>.state (where
 * the game stood when it was last left). A state is the emulator core's own: the one of another core (the
 * setting "Sound chip" picks between two) is kept beside it as <game>.<core>.state, and neither is handed to
 * the other. <data>/last.json names the game played last. A scan notes for each game which of the two it has
 * (game.state, game.sram): its card says so (tabs.js).
 *
 * A game's cover is a .png named as the game (covers.js draws it): in <data>/covers/, where the page a phone
 * sends games through puts it (game.cover), or beside the game in its own folder, a USB stick's as a rule
 * (game.art), from which one is made for the covers folder the first time it is shown.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const unzip = require('./unzip');

const MAGIC = 'MGUPACK1';
const ROM_RE = /\.(sfc|smc|zip)$/i;                 // what is listed
const GAME_RE = /\.(sfc|smc)$/i, ZIP_RE = /\.zip$/i;
const ART_RE = /\.png$/i;                           // a cover, or a picture to make one of
const MAX_ROM = (8 << 20) + 512;                   // the biggest game taken, and a copier's header in front of it
const MAX_ZIP = MAX_ROM + (1 << 20);               // the biggest .zip read: a game that did not shrink, and what else is in it

function mkdirp(dir) {
    // (Node 8's mkdirSync has no { recursive })
    if (fs.existsSync(dir)) return;
    mkdirp(path.dirname(dir));
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
}

/** a short stable number for a name (FNV-1a), as 8 hex digits */
function hash(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8);
}

/** "Some Game (USA) (Rev 1).sfc" -> "Some Game": the name shown in the menu */
function titleOf(file) {
    const base = path.basename(file).replace(ROM_RE, '');
    const t = base.replace(/\s*[([][^)\]]*[)\]]/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    return (t || base).slice(0, 48);
}

/** the files of a data pack: { names: [...], read(name) -> Buffer } (pack_data.py's format), or null */
function openPack(file) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (e) { return null; }
    try {
        const head = Buffer.alloc(12);
        fs.readSync(fd, head, 0, 12, 0);
        if (head.toString('latin1', 0, 8) !== MAGIC) throw new Error('not a data pack');
        const ilen = head.readUInt32LE(8), ibuf = Buffer.alloc(ilen);
        fs.readSync(fd, ibuf, 0, ilen, 12);
        const index = JSON.parse(zlib.inflateRawSync(ibuf).toString('utf8'));
        const base = 12 + ilen;
        return {
            names: Object.keys(index.files || {}),
            read(name) {
                const e = index.files[name];
                if (!e) return null;
                const b = Buffer.alloc(e[1]);
                fs.readSync(fd, b, 0, e[1], base + e[0]);
                return zlib.inflateRawSync(b);
            },
        };
    } catch (e) {
        try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
        return null;
    }
}

/**
 * The games folders of the USB sticks plugged in: <root>/<stick>/<name> for the first of names that
 * is there on each stick. The head unit mounts a stick at /media/<its label>.
 * -> { dirs: [folders], errors: [what could not be read, e.g. the app may not look there] }
 */
function usbFolders(roots, names) {
    const dirs = [], errors = [];
    (roots || []).forEach((root) => {
        let sticks = [];
        try { sticks = fs.readdirSync(root); } catch (e) { if (e.code !== 'ENOENT') errors.push(root + ': ' + (e.code || e.message)); return; }
        sticks.forEach((stick) => {
            for (let i = 0; i < names.length; i++) {
                const dir = path.join(root, stick, names[i]);
                try {
                    if (!fs.statSync(dir).isDirectory()) continue;
                    fs.readdirSync(dir);                       // (it can be read)
                    dirs.push(dir);
                    return;
                } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') errors.push(dir + ': ' + (e.code || e.message)); }
            }
        });
    });
    return { dirs, errors };
}

class Library {
    /**
     * opts: { packs: [data packs with games, the app's own], dirs: [folders with .sfc and .smc files],
     *         more: () => [folders that come and go, looked up at each scan], dataDir, coverDir (<dataDir>/covers), log }
     */
    constructor(opts) {
        this.o = opts;
        this.log = opts.log || console;
        this.saveDir = path.join(opts.dataDir, 'saves');
        this.coverDir = opts.coverDir || path.join(opts.dataDir, 'covers');
        this.lastFile = path.join(opts.dataDir, 'last.json');
        this.games = [];
        this.packs = null;
    }

    /**
     * Look for games: [{ id, title, file, dir | null, pack | null, cover | null, art | null, state, sram }] by title.
     * cover: its picture in the covers folder; art: a .png of its name beside it; state, sram: what is kept of it.
     */
    scan() {
        const found = new Map();                 // lower-case file name -> game
        /** the pictures among a folder's files: a game's name in lower case -> the picture's file name */
        const pictures = (names) => { const m = new Map(); names.forEach((n) => { if (ART_RE.test(n) && n[0] !== '.') m.set(n.slice(0, -4).toLowerCase(), n); }); return m; };
        let covers = new Map(), saves = [];
        try { covers = pictures(fs.readdirSync(this.coverDir)); } catch (e) { /* none yet */ }
        try { saves = fs.readdirSync(this.saveDir); } catch (e) { /* none yet */ }
        // <game>.state and <game>.<core>.state are both a place to carry on from
        const states = new Set(), srams = new Set(saves.filter((n) => /\.srm$/.test(n)).map((n) => n.slice(0, -4)));
        saves.filter((n) => /\.state$/.test(n)).forEach((n) => { const stem = n.slice(0, -6); states.add(stem); states.add(stem.replace(/\.[A-Za-z0-9]+$/, '')); });
        const add = (file, dir, pack, art) => {
            const name = path.basename(file), base = name.replace(ROM_RE, '').toLowerCase();
            const id = name.replace(ROM_RE, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) + '-' + hash(name.toLowerCase());
            found.set(name.toLowerCase(), {
                id, title: titleOf(name), file, dir, pack,
                cover: covers.has(base) ? path.join(this.coverDir, covers.get(base)) : null,
                art: art && art.has(base) ? path.join(dir, art.get(base)) : null,
                state: states.has(id), sram: srams.has(id),
            });
        };
        if (!this.packs) this.packs = (this.o.packs || []).map(openPack).filter(Boolean);
        this.packs.forEach((pack) => pack.names.filter((n) => ROM_RE.test(n)).forEach((n) => add(n, null, pack)));
        (this.o.dirs || []).concat(this.o.more ? this.o.more() : []).forEach((dir) => {
            let list = [];
            try { list = fs.readdirSync(dir); } catch (e) { return; }
            const art = pictures(list);
            list.filter((n) => ROM_RE.test(n)).forEach((n) => add(n, dir, null, art));
        });
        this.games = Array.from(found.values()).sort((a, b) => a.title.toLowerCase() < b.title.toLowerCase() ? -1 : a.title.toLowerCase() > b.title.toLowerCase() ? 1 : 0);
        return this.games;
    }
    byId(id) { return this.games.find((g) => g.id === id) || null; }
    /** how big the game's file is, in bytes; null for one that came with the app */
    size(g) { try { return g.dir ? fs.statSync(path.join(g.dir, g.file)).size : null; } catch (e) { return null; } }

    /** the game's file as it is (a .zip still zipped), or null */
    read(g) {
        const max = ZIP_RE.test(g.file) ? MAX_ZIP : MAX_ROM;
        try {
            if (g.dir) {
                const f = path.join(g.dir, g.file);
                if (fs.statSync(f).size > max) { this.log.warn('snes: ' + g.file + ': bigger than ' + (max >> 20) + ' MB'); return null; }
                return fs.readFileSync(f);
            }
            const b = g.pack && g.pack.read(g.file);
            return b && b.length <= max ? b : null;
        } catch (e) { this.log.warn('snes: ' + g.file + ': ' + e.message); return null; }
    }

    /** A Promise of the game's ROM, out of its .zip when it is in one; null when there is none to be had. Never rejects. */
    rom(g) {
        const b = this.read(g);
        if (!b || !ZIP_RE.test(g.file)) return Promise.resolve(b);
        return unzip.games(b, { isGame: GAME_RE, max: MAX_ROM, most: 1 }).then((list) => list[0].data,
            (e) => { this.log.warn('snes: ' + g.file + ': ' + (e.zip ? e.message : 'could not be unpacked (' + e.message + ')')); return null; });
    }

    /* ---------- what is kept per game ---------- */
    _file(g, ext) { return path.join(this.saveDir, g.id + ext); }
    _get(g, ext) { try { return fs.readFileSync(this._file(g, ext)); } catch (e) { return null; } }
    /** written to a temporary file first: a save cut short (the head unit going down) leaves the old one */
    _put(g, ext, data) {
        try {
            mkdirp(this.saveDir);
            const f = this._file(g, ext);
            fs.writeFileSync(f + '.tmp', data);
            fs.renameSync(f + '.tmp', f);
            return true;
        } catch (e) { this.log.warn('snes: saving ' + g.id + ext + ': ' + e.message); return false; }
    }
    /* (core: '' for the app's first core, a name for another; dropState drops every core's) */
    state(g, core) { return this._get(g, (core ? '.' + core : '') + '.state'); }
    setState(g, b, core) { const ok = this._put(g, (core ? '.' + core : '') + '.state', b); if (ok) g.state = true; return ok; }
    dropState(g) {
        let names = [];
        try { names = fs.readdirSync(this.saveDir); } catch (e) { return; }
        names.forEach((n) => { if (n.indexOf(g.id + '.') === 0 && /\.state$/.test(n)) { try { fs.unlinkSync(path.join(this.saveDir, n)); } catch (e) { /* gone */ } } });
        g.state = false;
    }
    sram(g) { return this._get(g, '.srm'); }
    setSram(g, b) { const ok = this._put(g, '.srm', b); if (ok) g.sram = true; return ok; }

    /** the game played last (still there), or null */
    last() {
        try { return this.byId(JSON.parse(fs.readFileSync(this.lastFile, 'utf8')).id); } catch (e) { return null; }
    }
    setLast(g) {
        try { mkdirp(this.o.dataDir); fs.writeFileSync(this.lastFile, JSON.stringify({ id: g.id, title: g.title })); } catch (e) { /* not kept */ }
    }
}

module.exports = { Library, titleOf, mkdirp, openPack, usbFolders, MAX_ROM, MAX_ZIP };
