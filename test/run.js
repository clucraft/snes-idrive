'use strict';

// SNES app: what counts as a game file (snes-core.js, romInfo), the emulator (app/snes.wasm and app/snes-plus.wasm
// through snes-core.js) on a small cartridge made here, the controller -> pad mapping (controls.js), the tabs of
// the game's screen (tabs.js: the shelf of games, the settings, and what steers them), the games / saves on disk
// (library.js), their covers (png.js, covers.js, cards.js), games that come zipped (unzip.js), and the game that comes
// with the app (app/games/), played in the emulator. "Add games from a
// phone": the QR code (qr.js), what the page says (addpage.js) and the SNES game loader (loader/) from the app's request
// to a game and its cover sent over HTTP, with a stand-in for the head unit's firewall program. A USB gamepad: what its packets mean
// (loader/pad.js), and its buttons from a stand-in for the program that reads it (test/fake-usbpipe.js) through
// the loader to the app. A game's sound: out of the emulator, through the loader to a stand-in for the program
// that plays it (test/fake-sound.js), that program itself where it runs (Linux), and the request for the car's
// speakers. Then the MGU Store's view of this repository: mgu-repo.json and the committed package in store/.
// No SDK, head unit or game needed; runs on Node 8 (the head unit's) as on a current one:
//   node test/run.js        (npm test; npm run test:node8 for Node 8)
//
// Most of it is the NES project's suite (clucraft/nes-idrive, test/run.js), with what an SNES changes.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const ROOT = path.join(__dirname, '..');
const { Snes, BTN, isRom, romInfo, MAX_ROM } = require(path.join(ROOT, 'app/snes-core'));
const { Controls, TAP, GAP, SEEN } = require(path.join(ROOT, 'app/controls'));
const { Library, titleOf, openPack, usbFolders } = require(path.join(ROOT, 'app/library'));
const { unpack } = require(path.join(ROOT, 'tools/tar'));
const { spawnSync } = require('child_process');
const http = require('http');
const net = require('net');
const { qr } = require(path.join(ROOT, 'app/qr'));
const { Phone } = require(path.join(ROOT, 'app/phone'));
const { Pad, PAD, toSnes, wantsOut } = require(path.join(ROOT, 'app/pad'));
const { Tabs } = require(path.join(ROOT, 'app/tabs'));
const png = require(path.join(ROOT, 'app/png'));
const { Covers, fit, well, SIDE, SLOTS, FIRST } = require(path.join(ROOT, 'app/covers'));
const { cards } = require(path.join(ROOT, 'app/cards'));
const addpage = require(path.join(ROOT, 'app/addpage'));
const { Sound, ahead } = require(path.join(ROOT, 'app/sound'));
const { createCarAudio } = require(path.join(ROOT, 'app/caraudio'));
const loader = { games: require(path.join(ROOT, 'loader/games')), covers: require(path.join(ROOT, 'loader/covers')), nft: require(path.join(ROOT, 'loader/nft')), service: require(path.join(ROOT, 'loader/service')), pad: require(path.join(ROOT, 'loader/pad')), page: require(path.join(ROOT, 'loader/page')), sound: require(path.join(ROOT, 'loader/sound')) };

let failed = 0;
const check = async (name, fn) => {
    // (FULL=1 node test/run.js: the whole of what went wrong, and where)
    try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (process.env.FULL ? e.stack : e.message.split('\n')[0])); }
};
const log = { info() {}, debug() {}, warn() {}, error(s, e) { console.log('     ' + s + ' ' + ((e && e.message) || '')); } };

/** the header's checksum and its complement, as a cartridge has them: the sum of every byte of the ROM */
function sign(rom, at) {
    rom[at + 0x1c] = 0xff; rom[at + 0x1d] = 0xff; rom[at + 0x1e] = 0; rom[at + 0x1f] = 0;
    let sum = 0;
    for (let i = 0; i < rom.length; i++) sum = (sum + rom[i]) & 0xffff;
    rom[at + 0x1e] = sum & 255; rom[at + 0x1f] = sum >> 8;
    rom[at + 0x1c] = ~sum & 255; rom[at + 0x1d] = (~sum >> 8) & 255;
    return rom;
}
/**
 * A cartridge of our own: 128 KB LoROM with 8 KB of battery memory. Each frame it reads pad 1 (the console's
 * own reading of it, $4218) and makes the whole screen blue, or red while A is held. No layer is on: the
 * picture is the backdrop colour. hires: in the console's high-resolution mode (mode 5, interlaced), which a
 * core draws with twice the pixels each way.
 */
function testRom(hires) {
    const rom = Buffer.alloc(131072, 0xff), code = [
        0x78, 0x18, 0xfb, 0xe2, 0x30,                         // 8000 SEI, CLC, XCE (native mode), SEP #$30 (8-bit A, X, Y)
        0xa9, 0x8f, 0x8d, 0x00, 0x21,                         // 8005 LDA #$8F, STA $2100 (screen off)
        0x9c, 0x2c, 0x21, 0x9c, 0x2d, 0x21,                   // 800A STZ $212C, STZ $212D (no layers)
        0xa9, 0x01, 0x8d, 0x00, 0x42,                         // 8010 LDA #1, STA $4200 (the console reads the pads each frame; no NMI)
        0xad, 0x12, 0x42, 0x10, 0xfb,                         // 8015 LDA $4212, BPL 8015 (vertical blank)
        0xad, 0x12, 0x42, 0x29, 0x01, 0xd0, 0xf9,             // 801A LDA $4212, AND #1, BNE 801A (the pads are read)
        0xad, 0x18, 0x42, 0x29, 0x80, 0xf0, 0x0d,             // 8021 LDA $4218, AND #$80 (A), BEQ 8035
        0x9c, 0x21, 0x21, 0xa9, 0x1f, 0x8d, 0x22, 0x21, 0x9c, 0x22, 0x21,   // 8028 colour 0 = $001F, red
        0x80, 0x0b,                                           // 8033 BRA 8040
        0x9c, 0x21, 0x21, 0x9c, 0x22, 0x21, 0xa9, 0x7c, 0x8d, 0x22, 0x21,   // 8035 colour 0 = $7C00, blue
        0xa9, 0x0f, 0x8d, 0x00, 0x21,                         // 8040 LDA #$0F, STA $2100 (screen on)
        0xad, 0x12, 0x42, 0x30, 0xfb,                         // 8045 LDA $4212, BMI 8045 (the blank is over)
        0x4c, 0x15, 0x80,                                     // 804A JMP 8015
        0x40,                                                 // 804D RTI
    ];
    if (hires) {
        // in place of "no layers": mode 5 and an interlaced picture, then on to 8015
        const more = [0xa9, 0x05, 0x8d, 0x05, 0x21,           // 8050 LDA #5, STA $2105
            0xa9, 0x01, 0x8d, 0x33, 0x21,                     // 8055 LDA #1, STA $2133
            0xa9, 0x01, 0x8d, 0x00, 0x42,                     // 805A LDA #1, STA $4200
            0x4c, 0x15, 0x80];                                // 805F JMP 8015
        Buffer.from(more).copy(rom, 0x50);
        code.splice(16, 5, 0x4c, 0x50, 0x80, 0xea, 0xea);     // 8010 JMP 8050
    }
    Buffer.from(code).copy(rom, 0);
    const h = 0x7fc0;
    Buffer.from('SNES IDRIVE TEST     ', 'ascii').copy(rom, h);
    rom[h + 0x15] = 0x20;                                     // LoROM
    rom[h + 0x16] = 0x02;                                     // ROM, RAM and a battery
    rom[h + 0x17] = 0x07;                                     // 128 KB of ROM
    rom[h + 0x18] = 0x03;                                     // 8 KB of RAM
    rom[h + 0x19] = 0x01;                                     // North America: 60 Hz
    rom[h + 0x1a] = 0x00; rom[h + 0x1b] = 0x00;
    for (let v = 0x24; v < 0x40; v += 2) { rom[h + v] = 0x4d; rom[h + v + 1] = 0x80; }     // every vector: the RTI
    rom[h + 0x3c] = 0x00; rom[h + 0x3d] = 0x80;               // reset: 8000
    return sign(rom, h);
}
/** of sound as signed 16-bit left and right: { frames, peak, cycles: times the left goes from below its middle to above } */
function heard(bytes) {
    const b = Buffer.from(bytes), n = b.length >> 2;
    let lo = 0, hi = 0;
    for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 4); if (v < lo) lo = v; if (v > hi) hi = v; }
    const mid = (lo + hi) / 2;
    let cycles = 0, below = true;
    for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 4); if (below && v > mid + (hi - mid) / 4) { cycles++; below = false; } else if (v < mid - (mid - lo) / 4) below = true; }
    return { frames: n, peak: Math.max(-lo, hi), swing: hi - lo, cycles };
}
/** the picture's one colour as [r, g, b], or null when it has more than one */
function colour(f) {
    for (let i = 4; i < f.px.length; i += 4) if (f.px[i] !== f.px[0] || f.px[i + 1] !== f.px[1] || f.px[i + 2] !== f.px[2]) return null;
    return [f.px[0], f.px[1], f.px[2]];
}
const frames = (snes, n, pad) => { for (let i = 0; i < n; i++) { snes.setPad(0, pad || 0); snes.run(); } return snes.frame(); };
/** the picture after n more frames, as a copy (the core's own is only good until it runs again) */
const shot = (snes, n, pad) => { const f = frames(snes, n, pad); return { w: f.w, h: f.h, px: new Uint8Array(f.px) }; };
/** a copy of the tiles from column x, row y of the picture (8 x 8 pixels each), n of them in a row */
const tiles = (f, x, y, n) => { const out = []; for (let r = y * 8; r < y * 8 + 8; r++) out.push(Buffer.from(f.px.buffer, f.px.byteOffset + (r * f.w + x * 8) * 4, n * 32)); return Buffer.concat(out); };
/** the colour in the middle of the tile at column x, row y */
const middle = (f, x, y) => { const i = ((y * 8 + 4) * f.w + x * 8 + 4) * 4; return [f.px[i], f.px[i + 1], f.px[i + 2]]; };
/** the game that comes with the app, and no other */
const BUNDLED = ['Pad_Test.sfc'];
/** a data pack as kit/tools/pack_data.py writes it */
function writePack(file, files) {
    const index = {}, blobs = [];
    let off = 0;
    Object.keys(files).forEach((n) => { const z = zlib.deflateRawSync(files[n]); index[n] = [off, z.length]; off += z.length; blobs.push(z); });
    const ix = zlib.deflateRawSync(Buffer.from(JSON.stringify({ files: index, split: {} }))), len = Buffer.alloc(4);
    len.writeUInt32LE(ix.length, 0);
    fs.writeFileSync(file, Buffer.concat([Buffer.from('MGUPACK1'), len, ix].concat(blobs)));
}

(async () => {
    console.log('node ' + process.version);
    const rom = testRom();
    const WASM = path.join(ROOT, 'app/snes.wasm'), PLUS = path.join(ROOT, 'app/snes-plus.wasm');
    const snes = new Snes({ wasm: WASM, log });

    /* ---------- what is a game ---------- */
    await check('game files: the test cartridge is one (LoROM, its title, its size)', () => {
        const i = romInfo(rom);
        assert(i && isRom(rom), 'not taken for a game');
        assert(i.mapping === 'LoROM' && i.title === 'SNES IDRIVE TEST' && i.skip === 0 && i.bytes === 131072 && i.chip === 2, JSON.stringify(i));
    });
    await check('game files: a copier\'s 512 bytes in front (.smc) are seen and left out', () => {
        const smc = Buffer.concat([Buffer.alloc(512), rom]), i = romInfo(smc);
        assert(i && i.skip === 512 && i.bytes === 131072 && i.title === 'SNES IDRIVE TEST', JSON.stringify(i));
    });
    await check('game files: a wrong checksum is still a game (translations and hacks have them)', () => {
        const hack = Buffer.from(rom);
        hack[0x7fde] ^= 0x5a; hack[0x7fdc] ^= 0x33; hack[0x100] = 0x12;
        assert(isRom(hack), 'refused');
    });
    const hiRom = () => {
        const hi = Buffer.alloc(1048576, 0xff), h = 0xffc0;
        Buffer.from('HIROM TEST           ', 'ascii').copy(hi, h);
        hi[h + 0x15] = 0x21; hi[h + 0x16] = 0x00; hi[h + 0x17] = 0x0a; hi[h + 0x18] = 0x00; hi[h + 0x19] = 0x01; hi[h + 0x1a] = 0x01;
        hi[h + 0x3c] = 0x00; hi[h + 0x3d] = 0x80;
        return sign(hi, h);
    };
    await check('game files: a HiROM game is found at its own place', () => {
        const i = romInfo(hiRom());
        assert(i && i.mapping === 'HiROM' && i.title === 'HIROM TEST', JSON.stringify(i));
    });
    const NOT_GAMES = () => {
        const nes = Buffer.concat([Buffer.from([0x4e, 0x45, 0x53, 0x1a, 2, 1]), Buffer.alloc(10), Buffer.alloc(40960, 0xea)]);
        const text = Buffer.from(new Array(4000).join('All work and no play makes Jack a dull boy.\n'));
        return [['nothing', null], ['an empty file', Buffer.alloc(0)], ['zeros', Buffer.alloc(262144)], ['0xFF', Buffer.alloc(262144, 0xff)], ['text', text],
            ['an NES game', nes], ['this script', fs.readFileSync(__filename)], ['the emulator itself', fs.readFileSync(WASM)], ['a program', fs.readFileSync(path.join(ROOT, 'loader/snes-usbpipe'))]];
    };
    await check('game files: other files are none (text, zeros, an NES game, this script, the emulator, a program)', () => {
        NOT_GAMES().forEach((c) => assert(!isRom(c[1]), c[0] + ' was taken for a game'));
    });
    await check('game files: too small and too big are refused', () => {
        assert(!isRom(rom.slice(0, 16384)), '16 KB taken');
        const big = Buffer.alloc(MAX_ROM + 32768, 0xff);
        rom.copy(big, 0);
        assert(!isRom(big), 'over ' + MAX_ROM + ' bytes taken');
    });
    await check('game files: the loader, which is installed by itself, takes and refuses the same files as the app', () => {
        const yes = [rom, Buffer.concat([Buffer.alloc(512), rom]), hiRom(), fs.readFileSync(path.join(ROOT, 'app/games/Pad_Test.sfc'))];
        yes.forEach((b, i) => { assert.deepStrictEqual(loader.games.romInfo(b), romInfo(b), 'game ' + i + ' is read differently'); assert.strictEqual(loader.games.refuse(b), null, 'game ' + i + ' refused'); });
        NOT_GAMES().forEach((c) => { assert.strictEqual(loader.games.romInfo(c[1]), null, c[0] + ' is a game to the loader'); assert(loader.games.refuse(c[1]), c[0] + ' not refused'); });
        assert.strictEqual(loader.games.MAX_ROM, MAX_ROM);
        // (the two functions are one text)
        const fn = (file) => { const s = fs.readFileSync(path.join(ROOT, file), 'utf8'), a = s.indexOf('function romInfo(b) {'); return s.slice(a, s.indexOf('\n}\n', a)); };
        assert.strictEqual(fn('loader/games.js'), fn('app/snes-core.js'), 'loader/games.js and app/snes-core.js have two different romInfo');
    });

    /* ---------- the emulator ---------- */
    let mem0 = 0;
    await check('core: snes.wasm compiles and a cartridge loads', async () => {
        await snes.compile();
        assert(snes.load(rom), 'the test cartridge did not load');
        mem0 = snes.memoryBytes;
        assert(snes.fps > 59.5 && snes.fps < 60.5, 'frame rate ' + snes.fps);
    });
    let blue, red;
    await check('core: the picture is 256 x 224 RGBA, one opaque colour from the test program', () => {
        const f = frames(snes, 30);
        assert(f && f.w === 256 && f.h === 224 && f.px.length === 256 * 224 * 4, 'picture ' + (f && f.w + 'x' + f.h));
        blue = colour(f);
        assert(blue, 'more than one colour on the screen');
        assert(f.px[3] === 255, 'alpha ' + f.px[3]);
        assert(blue[2] > 200 && blue[0] < 40 && blue[1] < 40, 'not blue: ' + blue);
    });
    await check('core: pad 1\'s A reaches the game (the screen turns red), no other button does, and letting go turns it back', () => {
        red = colour(frames(snes, 6, BTN.A));
        assert(red && red[0] > 200 && red[2] < 40, 'not red with A held: ' + red);
        const others = BTN.B | BTN.Y | BTN.X | BTN.L | BTN.R | BTN.START | BTN.SELECT | BTN.RIGHT | BTN.UP;
        assert.deepStrictEqual(colour(frames(snes, 6, others)), blue, 'other buttons are not A');
        assert.deepStrictEqual(colour(frames(snes, 6, 0)), blue, 'still red after A was let go');
    });
    await check('core: a save state brings the same machine back, also into a new instance', async () => {
        frames(snes, 6, BTN.A);
        const st = snes.saveState();
        assert(st && st.length > 1000, 'no state');
        assert.deepStrictEqual(colour(frames(snes, 8)), blue);
        assert(snes.loadState(st), 'state did not load');
        assert.deepStrictEqual(colour(frames(snes, 1, BTN.A)), red, 'after the state: the screen it was saved with');
        const other = new Snes({ wasm: WASM, log });
        other.mod = snes.mod;                                 // (the compiled module is shared)
        assert(other.load(rom) && other.loadState(st), 'state did not load into a new instance');
        assert.deepStrictEqual(colour(frames(other, 2, BTN.A)), red);
        snes.loadState(Buffer.alloc(64, 1));                  // (what is no state must not end the instance, taken or not)
        assert(snes.loaded && !snes.dead, 'the instance ended on a state that is none');
    });
    await check('core: the cartridge\'s battery memory is 8 KB, can be read and put back', () => {
        assert(snes.load(rom));
        const a = snes.sram();
        assert(a && a.length === 8192, 'battery memory ' + (a && a.length));
        const mine = Buffer.alloc(8192);
        for (let i = 0; i < mine.length; i++) mine[i] = (i * 7) & 255;
        assert(snes.setSram(mine), 'not taken');
        frames(snes, 3);
        assert(snes.sram().equals(mine), 'not what was put in');
        assert(!snes.setSram(Buffer.alloc(100)), 'a wrong size was taken');
    });
    await check('core: what is no cartridge is refused; the next game still loads', () => {
        assert(!snes.load(Buffer.from('not a game')) && !snes.load(Buffer.alloc(40000, 7)));
        assert(snes.load(rom) && colour(frames(snes, 30)), 'no picture after loading again');
    });
    await check('core: a frame that is run and not drawn leaves the picture as it was, and the game goes on', () => {
        assert.deepStrictEqual(colour(frames(snes, 4)), blue);
        const before = Buffer.from(snes.frame().px);
        for (let i = 0; i < 6; i++) { snes.setPad(0, BTN.A); assert.strictEqual(snes.run(false), false, 'a frame not to be drawn gave a picture'); }
        assert(Buffer.from(snes.frame().px).equals(before), 'the picture changed without a frame drawn');
        snes.setPad(0, BTN.A);
        assert.strictEqual(snes.run(), true, 'no picture from a frame that is drawn again');
        assert.deepStrictEqual(colour(snes.frame()), red, 'the game did not see the pad while it was not drawn');
        frames(snes, 4);
    });
    await check('core: a high-resolution picture comes as the core makes it, or shrunk to the console\'s 256 x 224', async () => {
        const hi = new Snes({ wasm: WASM, log });
        hi.mod = snes.mod;
        assert(hi.load(testRom(true)), 'the high-resolution cartridge did not load');
        const f = frames(hi, 30);
        assert(f.w === 512 && f.h === 448, 'picture ' + f.w + 'x' + f.h + ', not 512x448');
        assert.deepStrictEqual(colour(f), blue);
        hi.setShrink(true);
        const g = frames(hi, 2);
        assert(g.w === 256 && g.h === 224 && g.px.length === 256 * 224 * 4, 'shrunk: ' + g.w + 'x' + g.h);
        assert.deepStrictEqual(colour(g), blue, 'shrinking changed the colour');
        assert.deepStrictEqual(colour(frames(hi, 6, BTN.A)), red);
        // the plain picture is left alone
        snes.setShrink(true);
        const p = frames(snes, 2);
        assert(p.w === 256 && p.h === 224, 'a plain picture was shrunk: ' + p.w + 'x' + p.h);
        snes.setShrink(false);
    });
    const padTest = fs.readFileSync(path.join(ROOT, 'app/games/Pad_Test.sfc'));
    /** n frames of a game's sound, with these buttons held: the bytes, as one Buffer */
    const listen = (s, n, pad) => { const parts = []; for (let i = 0; i < n; i++) { s.setPad(0, pad || 0); s.run(); const a = s.audio(); if (a) parts.push(Buffer.from(a.bytes)); } return Buffer.concat(parts); };
    await check('core: a game\'s sound comes with each frame: 32040 samples a second, left and right; Pad Test\'s hum of a held button is 500 Hz', async () => {
        const tone = new Snes({ wasm: WASM, log });
        tone.mod = snes.mod;
        assert.strictEqual(tone.audio(), null, 'sound without a game');
        assert(tone.load(padTest), 'Pad Test did not load');
        assert.strictEqual(tone.sampleRate, 32040);
        frames(tone, 70);
        for (let i = 0; i < 30; i++) {
            tone.setPad(0, BTN.B); tone.run();
            const a = tone.audio();
            assert(a && a.bytes.length === a.frames * 4 && Math.abs(a.frames - 32040 / tone.fps) < 4, 'frame ' + i + ': ' + (a && a.frames) + ' samples');
        }
        // (a stretch that keeps clear of the second's beep: frames 100 to 115 of the clock)
        const h = heard(listen(tone, 12, BTN.B)), seconds = h.frames / 32040;
        assert(h.swing > 2000, 'the hum is not in the sound: ' + JSON.stringify(h));
        assert(Math.abs(h.cycles / seconds - 500) < 12, (h.cycles / seconds).toFixed(1) + ' Hz');
    });
    await check('core: snes-plus.wasm, the same core with blargg\'s sound chip, plays the same games and hums the same note', async () => {
        const plus = new Snes({ wasm: PLUS, log });
        await plus.compile();
        assert(plus.load(rom), 'the test cartridge did not load');
        assert.deepStrictEqual(colour(frames(plus, 30)), blue);
        assert.deepStrictEqual(colour(frames(plus, 6, BTN.A)), red);
        const st = plus.saveState();
        assert(st && st.length > 1000 && plus.loadState(st), 'its own state did not load');
        assert(plus.load(padTest) && plus.sampleRate === 32040, 'Pad Test, or its rate: ' + plus.sampleRate);
        frames(plus, 100);
        const h = heard(listen(plus, 12, BTN.B)), seconds = h.frames / 32040;
        assert(h.swing > 2000 && Math.abs(h.cycles / seconds - 500) < 12, 'the hum: ' + (h.cycles / seconds).toFixed(1) + ' Hz, ' + JSON.stringify(h));
        // the memory is all there from the start for this one too, and given back when the app changes cores
        assert.strictEqual(plus.memoryBytes, 24 << 20);
        plus.close();
        assert(!plus.ready && !plus.loaded && plus.memoryBytes === 0, 'not closed');
        await plus.compile();
        assert(plus.load(rom) && colour(frames(plus, 30)), 'no game after closing and compiling again');
    });
    await check('core: the memory never grows (24 MiB from the start: Node 8 copies on growth)', () => {
        for (let i = 0; i < 20; i++) { assert(snes.load(rom)); frames(snes, 3); snes.saveState(); }
        assert(snes.load(padTest)); frames(snes, 30); snes.saveState();
        assert(snes.load(rom));
        assert.strictEqual(snes.memoryBytes, 24 << 20);
        assert.strictEqual(mem0, 24 << 20);
    });

    /* ---------- controller and buttons -> pad ---------- */
    const ev = (knob, push, tilt) => ({ frontRotaryEncoderOperation: knob, frontRotaryEncoderPushButton: push, frontRotaryEncoderDeflection: tilt });
    let now = 0;
    const set = { press: 'a', turnR: 'b', turnL: 'start' };
    const mk = () => { const c = new Controls({ log, now: () => now, press: () => set.press, turnR: () => set.turnR, turnL: () => set.turnL }); c.enable(true); return c; };
    await check('controls: push holds the D-pad, press holds A (or B, by the setting)', () => {
        const c = mk();
        c.raw(ev(10, 0, 0), true);
        assert.strictEqual(c.mask(), 0);
        c.raw(ev(10, 1, 4), true);
        assert.strictEqual(c.mask(), BTN.RIGHT | BTN.A);
        c.raw(ev(10, 2, 'WEST_LANG_GEDRUECKT'), true);        // (the SDK's names work as the numbers do)
        assert.strictEqual(c.mask(), BTN.LEFT | BTN.A);
        set.press = 'b';
        assert.strictEqual(c.mask(), BTN.LEFT | BTN.B);
        set.press = 'a';
        c.raw(ev(10, 0, 0), true);
        assert.strictEqual(c.mask(), 0);
    });
    await check('controls: a push or press that is over before the next frame still reaches the game, for ' + SEEN + ' frames', () => {
        const c = mk();
        c.raw(ev(10, 0, 0), true);
        c.raw(ev(10, 1, 0), true); c.raw(ev(10, 0, 0), true);  // pressed and let go between two frames
        for (let i = 0; i < SEEN; i++) assert.strictEqual(c.mask(), BTN.A, 'frame ' + i);
        assert.strictEqual(c.mask(), 0);
        c.raw(ev(10, 0, 1), true); c.raw(ev(10, 0, 0), true);  // and a push
        for (let i = 0; i < SEEN; i++) assert.strictEqual(c.mask(), BTN.UP, 'frame ' + i);
        assert.strictEqual(c.mask(), 0);
        c.raw(ev(10, 0, 4), true); c.raw(ev(10, 0, 7), true);  // one direction, then another held on: the one held wins
        assert.strictEqual(c.mask(), BTN.DOWN);
        c.enable(false);
        c.raw(ev(10, 1, 0), true); c.raw(ev(10, 0, 0), true);  // a press while the game is stopped is not kept for its start
        c.enable(true);
        assert.strictEqual(c.mask(), 0);
    });
    await check('controls: each knob click is one tap (' + TAP + ' frames held, ' + GAP + ' let go); the first message only says where the knob stands', () => {
        const c = mk(), seq = () => { const s = []; for (let i = 0; i < 2 * (TAP + GAP) + 2; i++) s.push(c.mask()); return s; };
        c.raw(ev(65535, 0, 0), true);
        assert.strictEqual(c.mask(), 0, 'the first message tapped');
        c.raw(ev(1, 0, 0), true);                             // two clicks to the right, over the counter's wrap
        const s = seq(), want = [];
        for (let k = 0; k < 2; k++) { for (let i = 0; i < TAP; i++) want.push(BTN.B); for (let i = 0; i < GAP; i++) want.push(0); }
        assert.deepStrictEqual(s.slice(0, want.length), want);
        assert.deepStrictEqual(s.slice(want.length), [0, 0]);
        c.raw(ev(0, 0, 0), true);                             // one to the left
        assert.strictEqual(c.mask(), BTN.START);
        set.turnL = 'none';
        c.raw(ev(65535, 0, 0), true);
        for (let i = 0; i < TAP + GAP; i++) c.mask();
        assert.strictEqual(c.mask(), 0, '"Nothing" tapped');
        set.turnL = 'start';
    });
    await check('controls: a touch button taps; the HMI pressing one for the knob\'s own press does not', () => {
        const c = mk();
        assert(c.bar('BTN_SELECT') && c.mask() === BTN.SELECT && c.lit('BTN_SELECT') > 0);
        now += 1000;
        assert.strictEqual(c.lit('BTN_SELECT'), 0);
        c.raw(ev(5, 0, 0), false); c.raw(ev(5, 1, 0), false); // no controller gate: the HMI gets this press too
        assert(!c.bar('BTN_START'), 'the HMI\'s press counted as a tap');
        now += 1000;
        c.raw(ev(5, 0, 0), false);
        assert(c.bar('BTN_START'));
    });
    await check('controls: nothing while the game is stopped; a lost release is let go after 1.5 s', () => {
        const c = mk();
        c.raw(ev(3, 0, 0), true); c.raw(ev(3, 1, 7), true);
        c.enable(false);
        assert.strictEqual(c.mask(), 0);
        assert(!c.bar('BTN_A'));
        c.enable(true);
        assert.strictEqual(c.mask(), BTN.DOWN | BTN.A);
        for (let i = 0; i < 6; i++) c.raw(ev(3, 1, 7), true);  // the car repeats its messages...
        now += 2000;                                           // ...and then none comes
        assert.strictEqual(c.mask(), 0);
        c.setExternal(BTN.LEFT | BTN.RIGHT | BTN.A);           // (another pad: opposite directions cancel)
        assert.strictEqual(c.mask(), BTN.A);
        c.setExternal(BTN.B);
        c.enable(false); c.enable(true);                       // its buttons are let go with the game: no button stuck at the next start
        assert.strictEqual(c.mask(), 0);
    });

    await check('controls: while the tabs show, the controller and the four touch buttons steer them; the press that chose a game is not the game\'s until it was let go', () => {
        const got = [];
        const c = new Controls({ log, now: () => now, press: () => 'a', turnR: () => 'b', turnL: () => 'start', nav: (e) => got.push(e) });
        c.raw(ev(7, 0, 0), true);
        c.raw(ev(9, 0, 0), true);                              // nobody asked for the tabs yet
        assert.deepStrictEqual(got, []);
        c.navigate(true);
        c.raw(ev(11, 0, 0), true); c.raw(ev(10, 0, 0), true);
        c.raw(ev(10, 0, 1), true); c.raw(ev(10, 0, 2), true); c.raw(ev(10, 0, 0), true);    // pushed up, held on, let go: one push
        c.raw(ev(10, 0, 'OST_KURZ_GEDRUECKT'), true); c.raw(ev(10, 0, 7), true); c.raw(ev(10, 0, 10), true); c.raw(ev(10, 0, 0), true);
        c.raw(ev(10, 1, 0), true);
        assert.deepStrictEqual(got, [{ turn: 2 }, { turn: -1 }, { push: 'N' }, { push: 'E' }, { push: 'S' }, { push: 'W' }, { press: true }]);
        assert.strictEqual(c.mask(), 0, 'a button for a game while the tabs show');
        got.length = 0; now += 1000;
        ['BTN_SELECT', 'BTN_START', 'BTN_B', 'BTN_A'].forEach((b) => assert(c.bar(b), b));
        assert.deepStrictEqual(got, [{ tab: 1 }, { step: -1 }, { step: 1 }, { press: true }]);
        // the game starts with the press still down, and a gamepad's A and D-pad with it
        c.setExternal(BTN.A | BTN.RIGHT);
        c.enable(true); c.navigate(false);
        assert.strictEqual(c.mask(), 0, 'the press that chose the game reached it');
        c.setExternal(BTN.RIGHT); c.raw(ev(10, 0, 0), true);   // A let go, on both
        c.setExternal(BTN.RIGHT | BTN.A); c.raw(ev(10, 1, 0), true);
        assert.strictEqual(c.mask(), BTN.A, 'pressed anew it is the game\'s; what was never let go is not');
        got.length = 0;
        c.raw(ev(12, 0, 0), true);
        assert.deepStrictEqual(got, [], 'the tabs steered while a game runs');
        // and as it happens in the app: the game starts while the tabs are told of the press
        const d = new Controls({ log, now: () => now, press: () => 'a', turnR: () => 'b', turnL: () => 'start', nav: (e) => { if (e.press) { d.enable(true); d.navigate(false); } } });
        d.navigate(true);
        d.raw(ev(3, 0, 0), true); d.raw(ev(3, 1, 0), true);
        assert(d.enabled && d.mask() === 0, 'the press that started the game was its first button');
        d.raw(ev(3, 0, 0), true); d.raw(ev(3, 1, 0), true);
        assert.strictEqual(d.mask(), BTN.A);
    });

    /* ---------- the tabs of the game's screen (tabs.js) ---------- */
    // (a stand-in for the kit's Recorder: what was written, and which pictures were drawn where)
    const paper = () => {
        const said = [], images = [];
        const r = { said, images, text(t, x, y, size) { said.push(String(t)); return String(t).length * size * 0.5; }, textWidth: (t, size) => String(t).length * size * 0.5,
            image(id, x, y, w, h) { images.push([id, x, y, w, h]); return r; } };
        ['roundRect', 'strokeRoundRect', 'fillRect', 'circle', 'line', 'arc', 'fill'].forEach((k) => { r[k] = () => r; });
        return r;
    };
    {
        const kept = (schema) => {
            const v = {};
            schema.forEach((q) => { v[q.key] = q.default; });
            return { schema, v, get: (k) => v[k], set: (k, x) => { v[k] = x; }, shown: (q) => !q.hidden, display: (k) => { const q = schema.find((it) => it.key === k), o = (q.options || []).find((it) => it[0] === v[k]); return o ? o[1] : 'is ' + v[k]; } };
        };
        const games = 'Alpha Bravo Charlie Delta Echo Foxtrot Golf Hotel India Juliett Kilo Lima'.split(' ').map((t, i) => ({ id: 'g' + i, title: t }));
        // (a card's buttons as an app gives them: one game has nothing to carry on from, one has a second disc)
        const actions = (g, last) => (g.id === 'g2' ? [{ id: 'play', label: 'Play' }]
            : [{ id: 'play', label: last ? 'Continue' : 'Play' }, { id: 'fresh', label: 'Start over' }].concat(g.id === 'g5' ? [{ id: 'disc', label: 'Disc 1 of 2', icon: 'disc', stay: true }] : []));
        const about = (g, last) => ({ tag: last ? 'Played last' : 'A game', lines: ['kept ' + g.id, 'where ' + g.id], note: 'note ' + g.id });
        await check('tabs: the games are a shelf of cards, the one played last first; the controller goes along them, a press plays the one in focus, a push down goes to its other buttons', () => {
            const played = [];
            let cur = games[3];
            const tabs = new Tabs({ games: () => games, current: () => cur, settings: kept([]), actions, about, onAct: (g, id) => played.push([g.id, id]) });
            tabs.open('games');
            assert.deepStrictEqual(tabs.rows().map((q) => q.game.id + (q.last ? '*' : '')), ['g3*'].concat(games.map((g) => g.id)));
            tabs.input({ press: true });
            tabs.input({ turn: 2 }); tabs.input({ push: 'S' }); tabs.input({ press: true });
            tabs.input({ press: true });                           // ("Start over" was for that one press)
            tabs.input({ push: 'S' }); tabs.input({ push: 'E' }); tabs.input({ press: true });   // (and is left by moving on; pushed right is the next card)
            tabs.input({ push: 'S' }); tabs.input({ push: 'S' }); tabs.input({ press: true });   // (that card has the one button)
            tabs.input({ push: 'W' }); tabs.input({ step: 1 }); tabs.input({ step: 1 }); tabs.input({ step: 1 }); tabs.input({ step: 1 });    // (a touch button: a card on)
            tabs.input({ push: 'S' }); tabs.input({ push: 'S' }); tabs.input({ push: 'S' }); tabs.input({ press: true });   // (its third and last button)
            tabs.input({ press: true });                           // (which keeps the focus: the next press is the disc after)
            tabs.input({ step: -1 }); tabs.input({ push: 'S' }); tabs.input({ push: 'N' }); tabs.input({ press: true });   // (down a button and up again: the first)
            assert.deepStrictEqual(played, [['g3', 'play'], ['g1', 'fresh'], ['g1', 'play'], ['g2', 'play'], ['g2', 'play'], ['g5', 'disc'], ['g5', 'disc'], ['g4', 'play']]);
            assert.strictEqual(tabs.zone, 'page');
        });
        await check('tabs: the card in focus is the wide one, with what is kept of its game and its buttons; as many more follow as the page is wide; a cover is drawn at its own size, a tile where there is none', () => {
            let cur = games[3];
            const asked = [], framed = [];
            const tabs = new Tabs({ name: 'SNES', games: () => games, current: () => cur, settings: kept([]), actions, about, empty: ['Send them from a phone.'],
                cover: (g) => { asked.push(g.id); return g.id === 'g1' ? 21 : 0; }, frame: () => framed.push(asked.length) });
            tabs.open('games');
            // iDrive 7's page: 1836 wide beside the head unit's own column, 588 high over the touch buttons
            let r = paper();
            tabs.draw(r, 84, 0, 1, 1836, 588, { status: '12 games', pad: 'Xbox pad' });
            const titles = (q) => q.said.filter((t) => games.some((g) => g.title === t));
            assert.deepStrictEqual(titles(r), ['Delta', 'Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'], 'the card in focus, and the five that fit beside it (the last cut by the page\'s edge)');
            ['SNES', 'Games', 'Add games', 'Settings', '12 games', 'Xbox pad', 'PLAYED LAST', 'kept g3', 'where g3', 'Continue', 'Start over', 'note g0', 'note g4', '1', 'of 13', 'A', 'L'].forEach((t) => assert(r.said.indexOf(t) >= 0, t + ' is not said: ' + r.said.join(' | ')));
            ['note g5', 'Play', 'Foxtrot'].forEach((t) => assert(r.said.indexOf(t) < 0, t + ' is said'));
            // the one cover there is: 256 screen pixels each way, 12 inside its card (the third: 40 + 520 + 20 + 300 from the page's edge)
            assert.deepStrictEqual(r.images, [[21, 84 + 880 + 12, 102 + 12, 256, 256]]);
            // every card on the page was asked for its cover, the one in focus first, then the next three and nothing before the first
            assert.deepStrictEqual([framed, asked], [[0], ['g3', 'g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7']]);
            // twice as big, as where there is no renderer the page is shown smaller or bigger than it is laid out
            r = paper();
            tabs.draw(r, 0, 10, 2, 1836, 588, {});
            assert.deepStrictEqual(r.images, [[21, 892 * 2, 10 + 114 * 2, 512, 512]]);
            // further along: the cards before the one in focus are off the page; the last one stands alone
            tabs.input({ turn: 6 });
            r = paper();
            tabs.draw(r, 84, 0, 1, 1836, 588, { notice: 'Parked only', pad: null });
            assert.deepStrictEqual(titles(r), ['Foxtrot', 'Golf', 'Hotel', 'India', 'Juliett', 'Kilo']);
            ['A GAME', 'Play', 'Start over', 'Disc 1 of 2', 'Parked only', 'No gamepad', '7', 'of 13'].forEach((t) => assert(r.said.indexOf(t) >= 0, t + ' is not said: ' + r.said.join(' | ')));
            tabs.input({ turn: 100 });
            r = paper();
            tabs.draw(r, 84, 0, 1, 1836, 588, {});
            assert.deepStrictEqual(titles(r), ['Lima']);
            // a long name takes as many lines as the card has room for, and is cut after them
            const long = [{ id: 'x', title: 'The Very Long Name Of A Game That Goes On And On Beyond Any Card' }];
            const wide = new Tabs({ games: () => long, current: () => null, settings: kept([]) });
            wide.open('games');
            r = paper();
            wide.draw(r, 0, 0, 1, 1836, 588, {});
            const lines = r.said.filter((t) => /^The |Name|^Of |\.\.\.$/.test(t));
            assert(lines.length === 3 && /\.\.\.$/.test(lines[2]) && lines.every((t) => t.length * 18 <= 212), 'its name is ' + JSON.stringify(lines));
            // no game played yet, no games at all
            cur = null;
            assert.strictEqual(tabs.rows().length, games.length);
            const none = new Tabs({ games: () => [], current: () => null, settings: kept([]), empty: ['Send them from a phone.'] });
            none.open('games');
            assert.strictEqual(none.zone, 'tabs', 'the focus on a page without cards');
            r = paper();
            none.draw(r, 0, 0, 1, 1836, 588, {});
            assert(r.said.indexOf('No games yet') >= 0 && r.said.indexOf('Send them from a phone.') >= 0);
            none.input({ press: true }); none.input({ push: 'S' }); none.input({ step: 1 }); none.input({ turn: 3 });
            assert.deepStrictEqual([none.zone, none.name], ['tabs', 'settings']);
            // an app that knows why there are none says so in its own words
            let why = { title: 'This needs the game loader', lines: ['Install it.'] };
            const told = new Tabs({ games: () => [], current: () => null, settings: kept([]), empty: () => why });
            told.open('games');
            r = paper(); told.draw(r, 0, 0, 1, 1836, 588, {});
            assert(r.said.indexOf('This needs the game loader') >= 0 && r.said.indexOf('Install it.') >= 0 && r.said.indexOf('No games yet') < 0, r.said.join(' | '));
            why = ['Send one.'];
            r = paper(); told.draw(r, 0, 0, 1, 1836, 588, {});
            assert(r.said.indexOf('No games yet') >= 0 && r.said.indexOf('Send one.') >= 0);
        });
        await check('tabs: up from a card\'s first button to the tabs, along them and down into a page; a gamepad\'s LB and RB go round them from anywhere', () => {
            const opened = [], drawn = [];
            const tabs = new Tabs({ games: () => games, current: () => null, settings: kept([{ key: 'a', label: 'A switch', type: 'bool', default: true }]), onTab: (n) => opened.push(n),
                drawAdd: (r, x, y, k, w, h) => drawn.push([x, y, k, w, h]) });
            tabs.open('games');
            tabs.input({ push: 'S' }); tabs.input({ push: 'N' });
            assert.deepStrictEqual([tabs.zone, tabs.at.games, tabs.act], ['page', 0, 0]);
            tabs.input({ push: 'N' });
            assert.strictEqual(tabs.zone, 'tabs');
            tabs.input({ push: 'W' }); tabs.input({ turn: -3 });   // the first tab: no further
            assert.deepStrictEqual([tabs.name, opened], ['games', []]);
            tabs.input({ turn: 1 });
            tabs.input({ press: true }); tabs.input({ push: 'S' }); tabs.input({ step: 1 });   // (the page of a phone's code has nothing to go to)
            assert.deepStrictEqual([tabs.name, tabs.zone], ['add', 'tabs']);
            tabs.draw(paper(), 100, 10, 2, 900, 500, {});
            assert.deepStrictEqual(drawn, [[100, 10 + 76 * 2, 2, 900, 424]], 'the page of a phone\'s code goes under the tabs');
            tabs.input({ push: 'E' }); tabs.input({ push: 'E' });
            tabs.input({ step: 1 });                                // (a touch button goes into the page from the tabs)
            assert.deepStrictEqual([tabs.name, tabs.zone, tabs.at.settings], ['settings', 'page', 0]);
            tabs.input({ tab: 1 });
            assert.deepStrictEqual([tabs.name, tabs.zone], ['games', 'page']);
            tabs.input({ tab: -1 }); tabs.input({ tab: -1 });
            assert.deepStrictEqual([tabs.name, tabs.zone], ['add', 'tabs'], 'nothing to go to on that page: the focus is on the tabs');
            assert.deepStrictEqual(opened, ['add', 'settings', 'games', 'settings', 'add']);
            const rev = tabs.rev;
            tabs.input({ turn: 1 });
            assert(tabs.rev > rev, 'what changed is not told (rev)');
        });
        await check('tabs: the settings by their groups, in two columns; a switch, or one value of several: a press goes on to the next, a push right or left as far as the last or first; hidden ones are no rows', () => {
            const s = kept([{ key: 'parked', label: 'Parked only (pauses while driving)', group: 'Play', type: 'bool', default: true },
                { key: 'turn', label: 'Turn left', group: 'Controls', type: 'choice', default: 'start', options: [['start', 'Start'], ['select', 'Select (the small one)'], ['none', 'Nothing']] },
                { key: 'late', label: 'Named late', group: 'Play', type: 'bool', default: false },
                { key: 'loose', label: 'In no group', type: 'bool', default: false },
                { key: 'secret', label: 'Not shown', type: 'bool', default: false, hidden: true }]);
            const tabs = new Tabs({ games: () => [], current: () => null, settings: s });
            tabs.open('settings');
            assert.deepStrictEqual(tabs.rows().map((q) => q.item.key), ['parked', 'late', 'turn', 'loose'], 'gone through as they are drawn: group by group');
            assert.deepStrictEqual(tabs.help(), { title: 'Parked only', text: 'Pauses while driving' });
            tabs.input({ press: true });
            assert.strictEqual(s.v.parked, false);
            tabs.input({ push: 'W' });
            assert.strictEqual(s.v.parked, false, 'off, pushed left');
            tabs.input({ push: 'E' });
            assert.strictEqual(s.v.parked, true);
            tabs.input({ turn: 1 }); tabs.input({ push: 'S' });
            tabs.input({ push: 'W' });
            assert.strictEqual(s.v.turn, 'start', 'the first value, pushed left');
            tabs.input({ push: 'E' }); tabs.input({ push: 'E' }); tabs.input({ push: 'E' });
            assert.strictEqual(s.v.turn, 'none');
            tabs.input({ press: true });
            assert.strictEqual(s.v.turn, 'start', 'a press goes round');
            tabs.input({ press: true });
            assert.strictEqual(s.v.turn, 'select');
            assert.deepStrictEqual(tabs.help(), { title: 'Turn left', text: 'Select: the small one' });
            const r = paper();
            tabs.draw(r, 0, 0, 1, 1836, 588, {});
            assert(['PLAY', 'CONTROLS', 'MORE', 'Parked only', 'On', 'Off', 'Turn left', 'Select', 'Named late', 'In no group'].every((t) => r.said.indexOf(t) >= 0) && r.said.indexOf('Not shown') < 0, r.said.join(' | '));
            assert(r.said.indexOf('PLAY') < r.said.indexOf('Named late') && r.said.indexOf('Named late') < r.said.indexOf('CONTROLS'), 'a group\'s settings stand together');
            // too many for the page: it moves up as far as the one in focus needs, and no row is drawn half
            const many = kept(Array.from({ length: 40 }, (q, i) => ({ key: 'k' + i, label: 'Setting ' + i, group: 'Group ' + (i >> 2), type: 'bool', default: false })));
            const long = new Tabs({ games: () => [], current: () => null, settings: many });
            long.open('settings');
            const seen = (q) => { const p = paper(); q.draw(p, 0, 0, 1, 1836, 588, {}); return p.said.filter((t) => /^Setting /.test(t)); };
            assert(seen(long).indexOf('Setting 0') >= 0 && seen(long).indexOf('Setting 19') < 0);
            long.input({ turn: 19 });
            assert(seen(long).indexOf('Setting 19') >= 0 && seen(long).indexOf('Setting 0') < 0, seen(long).join(' | '));
            long.input({ turn: 100 });
            assert(seen(long).indexOf('Setting 39') >= 0);
        });
        await check('tabs: the four touch buttons under the page say what they do on it, and beside them what steers it; a setting in focus is told in words', () => {
            const s = kept([{ key: 'sound', label: 'Sound (needs the loader)', group: 'Sound', type: 'bool', default: true }]);
            const tabs = new Tabs({ games: () => games, current: () => games[0], settings: s, actions, about, words: { ok: 'Cross', tabs: 'L1 and R1', noPad: 'BACK: the menu. A game wants a gamepad' }, addHints: ['Covers come with the games'] });
            const bar = [0, 1, 2, 3].map((i) => ({ x: 100 + i * 200, y: 606, w: 180, h: 104, lit: i === 3 }));
            const told = (pad) => { const p = paper(); tabs.draw(paper(), 0, 0, 1, 1836, 588, { pad }); tabs.drawBar(p, bar, { x: 1000, y: 606, w: 900 }); return p.said; };
            tabs.open('games');
            assert.deepStrictEqual(told('Xbox pad'), ['TABS', 'PLAY', 'Turn: next game · Press: continue · Push down: start over', 'Gamepad: D-pad and Cross · L1 and R1 switch tabs']);
            tabs.input({ push: 'S' });
            assert.deepStrictEqual(told(null).slice(2), ['Push up or down: the card\'s buttons · Press: start over', 'BACK: the menu. A game wants a gamepad']);
            assert.strictEqual(new Tabs({ games: () => games, current: () => null, settings: s }).hints().lines[1], 'BACK: the menu', 'an app that says nothing of its own');
            tabs.input({ push: 'N' }); tabs.input({ push: 'N' });
            assert(/another tab/.test(told(null)[2]), 'the focus on the tabs');
            tabs.input({ tab: 1 });
            assert.deepStrictEqual(told(null), ['TABS', 'OK', 'Covers come with the games']);
            tabs.input({ tab: 1 }); tabs.input({ step: 1 });
            assert.deepStrictEqual(told(null), ['TABS', 'OK', 'Sound', 'Needs the loader', 'Push left or right, or press, to change it']);
            // without room for the words there are none, with little they are cut, and without the buttons the words alone
            let p = paper();
            tabs.drawBar(p, bar, null);
            assert.deepStrictEqual(p.said, ['TABS', 'OK']);
            p = paper();
            tabs.drawBar(p, bar, { x: 1500, y: 606, w: 300 });
            assert.deepStrictEqual(p.said.slice(2), ['Sound', 'Needs the loader', 'Push left or right, or p...']);
            p = paper();
            tabs.drawBar(p, [], { x: 40, y: 600, w: 900 });
            assert.deepStrictEqual(p.said, ['Sound', 'Needs the loader', 'Push left or right, or press, to change it']);
        });
    }

    /* ---------- a USB gamepad: what its packets mean (loader/pad.js), and its buttons as the SNES pad's (app/pad.js) ---------- */
    /** an Xbox pad's input report: its two button bytes and its left stick */
    const report = (b4, b5, x, y) => { const d = Buffer.alloc(18); d[0] = 0x20; d[3] = 0x0e; d[4] = b4; d[5] = b5; d.writeInt16LE(x || 0, 10); d.writeInt16LE(y || 0, 12); return d; };
    /** the same with its triggers and its right stick too */
    const whole = (b4, b5, lt, rt, x, y, rx, ry) => { const d = report(b4, b5, x, y); d.writeUInt16LE(lt, 6); d.writeUInt16LE(rt, 8); d.writeInt16LE(rx, 14); d.writeInt16LE(ry, 16); return d; };
    const XBOX_ONE_S = { vid: 0x045e, pid: 0x02ea };
    await check('gamepad: an Xbox One S pad is switched on by the kernel driver\'s four packets, counted; another make\'s pad by three', () => {
        const hexes = (list) => list.map((b) => b.toString('hex'));
        const g = new loader.pad.Gip(XBOX_ONE_S);
        assert.deepStrictEqual(hexes(g.start()), ['0520000100', '0520010f06', '0a200203000114', '062003020100']);
        assert.deepStrictEqual(hexes(g.start()), ['0520040100', '0520050f06', '0a200603000114', '062007020100'], 'asked again: the count goes on');
        assert.deepStrictEqual(hexes(new loader.pad.Gip({ vid: 0x0e6f, pid: 0x02a4 }).start()), ['0520000100', '0a200103000114', '062002020100']);
    });
    await check('gamepad: an Xbox pad\'s report is its buttons; the left stick is the D-pad too; anything else is no report', () => {
        const g = new loader.pad.Gip(XBOX_ONE_S), P = loader.pad.PAD, F = loader.pad.PAD_FULL, far = loader.pad.STICK + 1;
        const b = (d) => g.packet(d).buttons;
        assert.strictEqual(b(report(0, 0)), 0);
        [[0x04, 0, P.START], [0x08, 0, P.SELECT], [0x10, 0, P.A], [0x20, 0, P.B], [0x40, 0, P.X], [0x80, 0, P.Y], [0, 0x01, P.UP], [0, 0x02, P.DOWN],
            [0, 0x04, P.LEFT], [0, 0x08, P.RIGHT], [0, 0x10, P.L], [0, 0x20, P.R], [0, 0x40, F.LS], [0, 0x80, F.RS], [0x01, 0xc0, F.LS | F.RS], [0x03, 0, 0]].forEach((t) => assert.strictEqual(b(report(t[0], t[1])), t[2], 'bytes ' + t[0] + ' ' + t[1]));
        assert.strictEqual(b(report(0x50, 0x09)), P.A | P.X | P.UP | P.RIGHT);
        assert.strictEqual(b(report(0, 0, far, 0)), P.RIGHT);
        assert.strictEqual(b(report(0, 0, -far, far)), P.LEFT | P.UP, 'up is the greater number');
        assert.strictEqual(b(report(0, 0, 0, -far)), P.DOWN);
        assert.strictEqual(b(report(0, 0, far - 2, 2 - far)), 0, 'a stick at rest, or not far out');
        assert.strictEqual(b(report(0x10, 0).slice(0, 8)), P.A, 'a report without the sticks');
        [Buffer.alloc(0), Buffer.from([0x20, 0, 1]), Buffer.from([0x20, 0, 1, 2, 0x10]), Buffer.from([0x03, 0x20, 1, 4, 0x80, 0, 0, 0]), null].forEach((d) => assert.deepStrictEqual(g.packet(d), {}));
        // what an Xbox One S pad sent, read through snes-usbpipe, once it was switched on: its report with nothing held and
        // the sticks where they rest (a little off the middle), and every 20 seconds a packet that is no report
        assert.strictEqual(b(Buffer.from('20000c0e0000000000004906a7027c020cf8', 'hex')), 0);
        assert.deepStrictEqual(g.packet(Buffer.from('0320430480010000', 'hex')), {});
    });
    await check('gamepad: the packets a real Xbox One S pad sent for its buttons and its left stick are read as those', () => {
        // (captured through loader/snes-usbpipe with tools/pad-try.js --raw, a button or a direction held at a time)
        const g = new loader.pad.Gip(XBOX_ONE_S), P = loader.pad.PAD;
        const sent = {
            '2000230e8000000000004906a7027c020cf8': P.Y, '2000410e0400000000004906a7027c020cf8': P.START, '2000470e0800000000004906a7027c020cf8': P.SELECT,
            '20002f0e0002000000004906a7027c020cf8': P.DOWN, '20004f0e00100000000049062c027c020cf8': P.L, '20005e0e10080000000049062c027c020cf8': P.A | P.RIGHT,
            '2000ee0e0000000000004800004f6e051cfa': P.UP, '2000550e0000000000005f05dda86e051cfa': P.DOWN,           // the stick: up, down,
            '20009f0e0000000000009c8f79fd6e051cfa': P.LEFT, '2000d50e000000000000f84954036e051cfa': P.RIGHT,        // left, right
        };
        Object.keys(sent).forEach((hex) => assert.strictEqual(g.packet(Buffer.from(hex, 'hex')).buttons, sent[hex], hex));
        // its Xbox button, pressed and let go: each wants its own answer, and got it
        assert.strictEqual(g.packet(Buffer.from('07300102015b', 'hex')).send[0].toString('hex'), '01200109000720020000000000');
        assert.strictEqual(g.packet(Buffer.from('07300202005b', 'hex')).send[0].toString('hex'), '01200209000720020000000000');
    });
    await check('gamepad: the whole pad, for a program that wants it: both sticks, both triggers, the sticks pressed in, and the D-pad apart from the stick', () => {
        const g = new loader.pad.Gip(XBOX_ONE_S), P = loader.pad.PAD, F = loader.pad.PAD_FULL, far = loader.pad.STICK + 1;
        Object.keys(P).forEach((k) => assert.strictEqual(F[k], P[k], k + ' is the same bit in both'));
        assert(F.LS && F.RS && F.GUIDE && F.LS !== F.RS && F.GUIDE !== F.LS && F.GUIDE !== F.RS && !Object.keys(P).some((k) => P[k] & (F.LS | F.RS | F.GUIDE)), 'the sticks pressed in and the Xbox button are bits of their own');
        let r = g.packet(whole(0x10, 0xc1, 300, 1023, -far, far, 32767, -32768));
        assert.deepStrictEqual(r.state, { buttons: P.A | P.UP | F.LS | F.RS, lt: 300, rt: 1023, lx: -far, ly: far, rx: 32767, ry: -32768 });
        assert.strictEqual(r.buttons, P.A | P.UP | P.LEFT | F.LS | F.RS, 'the SNES app\'s buttons: the left stick is the D-pad too, and the sticks pressed in are told (its way out of a game)');
        r = g.packet(whole(0, 0, 0, 0, far, -far, 0, 0));
        assert.strictEqual(r.state.buttons, 0, 'a stick held out is no button of the whole pad');
        assert.strictEqual(r.buttons, P.RIGHT | P.DOWN);
        r = g.packet(whole(0, 0, 0xffff, 2000, 0, 0, 0, 0));
        assert(r.state.lt === loader.pad.TRIGGER_MAX && r.state.rt === loader.pad.TRIGGER_MAX && loader.pad.TRIGGER_MAX === 1023, 'a trigger is never more than all the way');
        // a report cut short tells what it has
        assert.deepStrictEqual(g.packet(whole(0x20, 0, 5, 6, 7, 8, 9, 10).slice(0, 8)).state, { buttons: P.B, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0 });
        assert.deepStrictEqual(g.packet(whole(0x20, 0, 5, 6, 7, 8, 9, 10).slice(0, 14)).state, { buttons: P.B, lt: 5, rt: 6, lx: 7, ly: 8, rx: 0, ry: 0 });
        // what a real Xbox One S pad sent (tools/pad-try.js --raw): its right trigger pulled all the way; its right
        // stick full right, and far out another way; its left stick at each of its four ends; A with the D-pad's
        // right. Its left trigger and its sticks pressed in were not among what it sent.
        const sent = {
            '20007d0e00000000ff03610c46020f05d9f8': { buttons: 0, lt: 0, rt: 1023, lx: 3169, ly: 582, rx: 1295, ry: -1831 },
            '2000400e000000000000610c4602ff7fca03': { buttons: 0, lt: 0, rt: 0, lx: 3169, ly: 582, rx: 32767, ry: 970 },
            '2000620e000000000000610c4602c16a5fa1': { buttons: 0, lt: 0, rt: 0, lx: 3169, ly: 582, rx: 27329, ry: -24225 },
            '2000fa0e000000000000ff7fdbf86e051cfa': { buttons: 0, lt: 0, rt: 0, lx: 32767, ly: -1829, rx: 1390, ry: -1508 },
            '2000a00e00000000000000802cfd6e051cfa': { buttons: 0, lt: 0, rt: 0, lx: -32768, ly: -724, rx: 1390, ry: -1508 },
            '2000f10e00000000000014fdff7f6e051cfa': { buttons: 0, lt: 0, rt: 0, lx: -748, ly: 32767, rx: 1390, ry: -1508 },
            '2000570e000000000000820000806e051cfa': { buttons: 0, lt: 0, rt: 0, lx: 130, ly: -32768, rx: 1390, ry: -1508 },
            '20005e0e10080000000049062c027c020cf8': { buttons: P.A | P.RIGHT, lt: 0, rt: 0, lx: 1609, ly: 556, rx: 636, ry: -2036 },
        };
        Object.keys(sent).forEach((hex) => assert.deepStrictEqual(g.packet(Buffer.from(hex, 'hex')).state, sent[hex], hex));
    });
    await check('gamepad: the Xbox button\'s report is acknowledged; a pad that says hello later is switched on again, its buttons let go', () => {
        let t = 0;
        const g = new loader.pad.Gip(XBOX_ONE_S, () => t);
        g.start();
        // (held or not is bit 0 of the fifth byte, as the kernel's driver has it: a button of its own beside the report's)
        const F = loader.pad.PAD_FULL;
        const down = g.packet(Buffer.from('07302a02015b', 'hex'));
        assert.deepStrictEqual(down.send.map((b) => b.toString('hex')), ['01202a09000720020000000000']);
        assert.strictEqual(down.buttons, F.GUIDE, 'the Xbox button held');
        assert.deepStrictEqual(g.packet(Buffer.from('07302b02015b', 'hex')).buttons, undefined, 'said again: nothing new');
        assert.strictEqual(g.packet(report(0x10, 0)).buttons, F.A | F.GUIDE, 'a report while it is held');
        assert.deepStrictEqual(g.packet(Buffer.from('07202a02005b', 'hex')), { buttons: F.A }, 'let go, and no acknowledgement asked for: none sent');
        assert.strictEqual(g.packet(report(0, 0)).buttons, 0);
        const hello = Buffer.from('02200a1c7eed8be0', 'hex');
        assert.deepStrictEqual(g.packet(hello), {}, 'hello at the start: it is being switched on');
        t += 5000;
        const r = g.packet(hello);
        assert(r.buttons === 0 && r.send.length === 4 && r.send[0].toString('hex') === '0520040100', JSON.stringify(r));
        assert.deepStrictEqual(r.state, { buttons: 0, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0 }, 'and its sticks and triggers');
        assert.deepStrictEqual(g.packet(hello), {}, 'and not again at once');
    });
    await check('gamepad: found on the USB bus as the head unit lists an Xbox One S pad; one a kernel driver has, or another device, is not', () => {
        // (as read on a head unit with the pad plugged in: probe-controller.txt)
        const iface = (cls, sub, proto, n) => ({ bInterfaceClass: cls, bInterfaceSubClass: sub, bInterfaceProtocol: proto, bInterfaceNumber: n });
        const tree = {
            usb1: { busnum: '1', devnum: '1', idVendor: '1d6b', idProduct: '0002', product: 'xHCI Host Controller' },
            '1-0:1.0': Object.assign(iface('09', '00', '00', '00'), { driver: '' }),
            '1-3': { busnum: '1', devnum: '2', idVendor: '0424', idProduct: '4502' },
            '1-3:1.0': Object.assign(iface('09', '00', '01', '00'), { driver: '' }),
            '1-3.1': { busnum: '1', devnum: '4', idVendor: '045e', idProduct: '02ea', product: 'Controller', manufacturer: 'Microsoft' },
            '1-3.1:1.0': Object.assign(iface('ff', '47', 'd0', '00'), { 'ep_02/bEndpointAddress': '02', 'ep_02/bmAttributes': '03', 'ep_02/wMaxPacketSize': '0040', 'ep_82/bEndpointAddress': '82', 'ep_82/bmAttributes': '03', 'ep_82/wMaxPacketSize': '0040' }),
            '1-3.1:1.1': iface('ff', '47', 'd0', '01'),
            '1-3.1:1.2': iface('ff', '47', 'd0', '02'),
            '1-3.3': { busnum: '1', devnum: '3', idVendor: '0424', idProduct: '2530', product: 'Bridge device' },
            '1-3.3:1.0': iface('ff', '00', '00', '00'),
        };
        const SYS = '/sys/bus/usb/devices';
        const entry = (file) => { const rel = file.slice(SYS.length + 1), i = rel.indexOf('/'); return [tree[i < 0 ? rel : rel.slice(0, i)], i < 0 ? null : rel.slice(i + 1)]; };
        const io = {
            list: (dir) => { if (dir === SYS) return Object.keys(tree); const e = entry(dir)[0]; return e ? Object.keys(e).map((k) => k.split('/')[0]).filter((k, i, all) => all.indexOf(k) === i) : []; },
            read: (file) => { const e = entry(file); return e[0] && e[0][e[1]] !== undefined ? e[0][e[1]] : null; },
            has: (file) => { const e = entry(file); return !!e[0] && e[0][e[1]] !== undefined; },
        };
        assert.deepStrictEqual(loader.pad.find({ io }), [{ kind: 'gip', node: '/dev/bus/usb/001/004', iface: 0, epIn: 0x82, epOut: 0x02, packet: 64, vid: 0x045e, pid: 0x02ea, name: 'Controller' }]);
        tree['1-3.1:1.0'].driver = '';                         // (a PC: its kernel's own driver has the pad)
        assert.deepStrictEqual(loader.pad.find({ io }), []);
        delete tree['1-3.1:1.0'].driver;
        delete tree['1-3.1:1.0']['ep_02/bEndpointAddress'];
        assert.deepStrictEqual(loader.pad.find({ io }), [], 'a pad that takes no packets cannot be switched on');
        assert.deepStrictEqual(loader.pad.find({ sys: path.join(os.tmpdir(), 'snes-test-no-such-folder') }), [], 'no USB bus to look at (a PC that is not Linux)');
    });
    await check('gamepad: the app knows the loader\'s buttons, and makes the SNES pad of an Xbox pad\'s', () => {
        assert.deepStrictEqual(PAD, loader.pad.PAD_FULL);
        // by where a button is: the Xbox pad's A (at the bottom) is the SNES pad's B, its B (on the right) the A,
        // its X (on the left) the Y, its Y (at the top) the X
        assert.strictEqual(toSnes(PAD.A), BTN.B);
        assert.strictEqual(toSnes(PAD.B), BTN.A);
        assert.strictEqual(toSnes(PAD.X), BTN.Y);
        assert.strictEqual(toSnes(PAD.Y), BTN.X);
        assert.strictEqual(toSnes(PAD.L | PAD.R), BTN.L | BTN.R, 'the shoulder buttons are the game\'s');
        assert.strictEqual(toSnes(PAD.UP | PAD.A), BTN.UP | BTN.B);
        assert.strictEqual(toSnes(PAD.Y | PAD.LEFT | PAD.DOWN), BTN.X | BTN.LEFT | BTN.DOWN);
        assert.strictEqual(toSnes(PAD.START | PAD.SELECT | PAD.RIGHT), BTN.START | BTN.SELECT | BTN.RIGHT);
        // by its letter, for whoever wants that
        assert.strictEqual(toSnes(PAD.A, true), BTN.A);
        assert.strictEqual(toSnes(PAD.B | PAD.X | PAD.Y, true), BTN.B | BTN.X | BTN.Y);
        assert.strictEqual(toSnes(PAD.L | PAD.UP, true), BTN.L | BTN.UP);
        // either way every one of the SNES pad's twelve buttons has a button of the gamepad's, and only one
        const twelve = ['UP', 'DOWN', 'LEFT', 'RIGHT', 'A', 'B', 'X', 'Y', 'START', 'SELECT', 'L', 'R'];
        [false, true].forEach((letters) => {
            const got = twelve.map((k) => toSnes(PAD[k], letters));
            assert.strictEqual(got.reduce((a, m) => a | m, 0), 0xfff, 'not all twelve');
            got.forEach((m) => assert(m && !(m & (m - 1)), 'a button that is two'));
        });
        // the sticks pressed in and the Xbox button are no button of an SNES pad: both sticks together, or the Xbox
        // button, are the way out of a game
        assert.strictEqual(toSnes(PAD.LS | PAD.RS | PAD.GUIDE), 0);
        assert(wantsOut(PAD.LS | PAD.RS) && wantsOut(PAD.GUIDE) && wantsOut(PAD.LS | PAD.RS | PAD.A), 'no way out');
        assert(!wantsOut(PAD.LS) && !wantsOut(PAD.RS) && !wantsOut(PAD.L | PAD.R) && !wantsOut(PAD.START | PAD.SELECT) && !wantsOut(0), 'out by a button of the game\'s');
    });

    /* ---------- games and saves ---------- */
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snes-test-'));
    const other = Buffer.concat([rom, Buffer.from('another')]);
    await check('library: games from the app\'s packs and from the data folder, by title; a later place wins', () => {
        writePack(path.join(tmp, 'games.pack'), { 'Snake.sfc': rom, 'alpha_run.smc': rom });
        writePack(path.join(tmp, 'roms.pack'), { 'Zebra Quest (USA).sfc': rom, 'alpha_run.smc': other, 'README.txt': Buffer.from('x'), 'Old Game.nes': rom });
        fs.mkdirSync(path.join(tmp, 'roms'));
        fs.writeFileSync(path.join(tmp, 'roms', 'Middle Game [!].SMC'), rom);
        fs.writeFileSync(path.join(tmp, 'roms', 'SNAKE.SFC'), other);
        fs.writeFileSync(path.join(tmp, 'roms', 'notes.txt'), 'x');
        const lib = new Library({ packs: [path.join(tmp, 'games.pack'), path.join(tmp, 'roms.pack'), path.join(tmp, 'no.pack')], dirs: [path.join(tmp, 'roms'), path.join(tmp, 'none')], dataDir: tmp, log });
        assert.deepStrictEqual(lib.scan().map((g) => g.title), ['alpha run', 'Middle Game', 'SNAKE', 'Zebra Quest']);
        assert.deepStrictEqual(lib.games.map((g) => lib.read(g).equals(other)), [true, false, true, false], 'the same name in a later pack or a folder was not the one read');
        assert(lib.read(lib.games[1]).equals(rom) && lib.read(lib.games[3]).equals(rom));
        assert.strictEqual(titleOf('Some Game (Europe) (Rev 1) [b2].smc'), 'Some Game');
    });
    await check('library: games in a folder "snes" on a USB stick are there while the stick is', () => {
        const media = path.join(tmp, 'media'), mk = (p) => { p.split('/').reduce((d, part) => { const n = path.join(d, part); if (!fs.existsSync(n)) fs.mkdirSync(n); return n; }, media); };
        fs.mkdirSync(media);
        mk('STICK/snes'); mk('MUSIC/albums'); mk('OTHER/SNES'); mk('OTHER/nes2');
        fs.writeFileSync(path.join(media, 'STICK', 'snes', 'Stick Game.sfc'), rom);
        fs.writeFileSync(path.join(media, 'OTHER', 'SNES', 'Other Game.smc'), rom);
        fs.writeFileSync(path.join(media, 'MUSIC', 'snes'), 'a file, not a folder');
        const names = ['snes', 'SNES', 'Snes'], roots = [media, path.join(tmp, 'no-such-root')];
        const found = usbFolders(roots, names);
        // (in whatever letters the folder is named: a file system that does not tell them apart finds it by the first)
        assert.deepStrictEqual(found.dirs.map((d) => path.relative(media, d).replace(/\\/g, '/').toLowerCase()).sort(), ['other/snes', 'stick/snes']);
        assert.deepStrictEqual(found.errors, [], 'a stick without the folder, or no stick at all, is no error');
        const lib = new Library({ packs: [], dirs: [], more: () => usbFolders(roots, names).dirs, dataDir: tmp, log });
        assert.deepStrictEqual(lib.scan().map((g) => g.title), ['Other Game', 'Stick Game']);
        assert(lib.read(lib.games[1]).equals(rom));
        fs.unlinkSync(path.join(media, 'STICK', 'snes', 'Stick Game.sfc'));
        fs.rmdirSync(path.join(media, 'STICK', 'snes'));
        assert.deepStrictEqual(lib.scan().map((g) => g.title), ['Other Game'], 'the stick is out: its games are still listed');
    });
    await check('library: state, battery memory and the game played last are kept per game', () => {
        const lib = new Library({ packs: [path.join(tmp, 'roms.pack')], dirs: [path.join(tmp, 'roms')], dataDir: tmp, log });
        const a = lib.scan()[0], b = lib.games[1];
        assert(lib.state(a) === null && lib.sram(a) === null && lib.last() === null);
        assert(lib.setState(a, Buffer.from('state-a')) && lib.setSram(b, Buffer.from('sram-b')));
        lib.setLast(b);
        const again = new Library({ packs: [path.join(tmp, 'roms.pack')], dirs: [path.join(tmp, 'roms')], dataDir: tmp, log });
        again.scan();
        assert.strictEqual(String(again.state(again.byId(a.id))), 'state-a');
        assert.strictEqual(String(again.sram(again.byId(b.id))), 'sram-b');
        assert(again.state(again.byId(b.id)) === null);
        assert.strictEqual(again.last().id, b.id);
        // a state is one core's: the other core's (setting "Sound chip") is kept beside it and never handed over
        assert(again.setState(again.byId(a.id), Buffer.from('state-a-plus'), 'plus'));
        assert.strictEqual(String(again.state(again.byId(a.id))), 'state-a');
        assert.strictEqual(String(again.state(again.byId(a.id), 'plus')), 'state-a-plus');
        assert(again.state(again.byId(b.id), 'plus') === null);
        assert(again.setState(again.byId(b.id), Buffer.from('state-b')));
        // "Start over" drops the game's states, whichever core made them, and no other game's
        again.dropState(again.byId(a.id));
        assert(again.state(again.byId(a.id)) === null && again.state(again.byId(a.id), 'plus') === null);
        assert.strictEqual(String(again.state(again.byId(b.id))), 'state-b');
        assert.strictEqual(String(again.sram(again.byId(b.id))), 'sram-b', 'the battery memory went with a state');
        assert(!fs.readdirSync(path.join(tmp, 'saves')).some((f) => /\.tmp$/.test(f)), 'a temporary file was left');
    });

    /* ---------- the games' covers: a PNG into pixels (png.js), the pictures on the cards (covers.js), their words (cards.js) ---------- */
    const soon = async (what, fn) => { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error('never: ' + what); };
    /** bytes that look like nothing, the same at every run */
    const noise = (n, seed) => { const b = Buffer.alloc(n); let v = seed || 1; for (let i = 0; i < n; i++) { v = (Math.imul(v, 1103515245) + 12345) >>> 0; b[i] = v >>> 16; } return b; };
    /**
     * A PNG as a picture program writes one: lines: its rows as they are before packing (the samples, bit for bit);
     * o: { filters: [how each row is packed, 0..4, in turn], palette, clear (tRNS), interlace, says: [w, h] to claim, raw: in place of the rows }
     */
    const pngOf = (w, h, type, depth, lines, o) => {
        o = o || {};
        const bits = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type] * depth, row = Math.ceil(w * bits / 8), step = Math.max(1, bits >> 3), raw = Buffer.alloc((row + 1) * h);
        for (let y = 0; y < h && !o.raw; y++) {
            const kind = o.filters ? o.filters[y % o.filters.length] : 0, at = y * (row + 1);
            raw[at] = kind;
            for (let x = 0; x < row; x++) {
                const a = x >= step ? lines[y][x - step] : 0, c = y ? lines[y - 1][x] : 0, d = y && x >= step ? lines[y - 1][x - step] : 0;
                let sub = 0;
                if (kind === 1) sub = a; else if (kind === 2) sub = c; else if (kind === 3) sub = (a + c) >> 1;
                else if (kind === 4) { const q = a + c - d, qa = Math.abs(q - a), qc = Math.abs(q - c), qd = Math.abs(q - d); sub = qa <= qc && qa <= qd ? a : qc <= qd ? c : d; }
                raw[at + 1 + x] = (lines[y][x] - sub) & 255;
            }
        }
        const chunk = (name, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(name, 4, 4, 'latin1'); data.copy(b, 8); b.writeUInt32BE(png.crc32(b, 4, 8 + data.length), 8 + data.length); return b; };
        const head = Buffer.alloc(13);
        head.writeUInt32BE(o.says ? o.says[0] : w, 0); head.writeUInt32BE(o.says ? o.says[1] : h, 4);
        head[8] = depth; head[9] = type; head[12] = o.interlace ? 1 : 0;
        const packed = zlib.deflateSync(o.raw || raw), cut = packed.length >> 1, parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head)];
        if (o.palette) parts.push(chunk('PLTE', Buffer.from(o.palette)));
        if (o.clear) parts.push(chunk('tRNS', Buffer.from(o.clear)));
        // (the packed pixels in two pieces, as a writer may, and a note in between that is nobody's business)
        parts.push(chunk('IDAT', packed.slice(0, cut)), chunk('IDAT', packed.slice(cut)), chunk('tEXt', Buffer.from('Comment\0made for a test')), chunk('IEND', Buffer.alloc(0)));
        return Buffer.concat(parts);
    };
    /** a picture of one colour per quarter, as RGBA pixels: something to tell apart from any other by its seed */
    const swatch = (w, h, seed) => {
        const px = Buffer.alloc(w * h * 4), tones = noise(12, seed);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const q = (y * 2 >= h ? 2 : 0) + (x * 2 >= w ? 1 : 0), o = (y * w + x) * 4; px[o] = tones[q * 3]; px[o + 1] = tones[q * 3 + 1]; px[o + 2] = tones[q * 3 + 2]; px[o + 3] = 255; }
        return px;
    };
    await check('png: a picture of each kind is read to the same pixels: RGB and RGBA of 8 and 16 bits, grey, grey with alpha, a palette of 8, 4 and 1 bits with see-through colours; each row packed any of the five ways', async () => {
        const w = 5, h = 6, all = [0, 1, 2, 3, 4];
        const rows = (n, seed, mask) => { const b = noise(n * h, seed); return Array.from({ length: h }, (q, y) => { const line = b.slice(y * n, y * n + n); if (mask !== undefined) for (let i = 0; i < n; i++) line[i] &= mask; return line; }); };
        const each = (lines, fn) => { const px = Buffer.alloc(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(fn(lines[y], x)).copy(px, (y * w + x) * 4); return px; };
        const palette = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120], clear = [0, 128];
        const ink = (v) => [palette[v * 3], palette[v * 3 + 1], palette[v * 3 + 2], v < clear.length ? clear[v] : 255];
        const kinds = [
            ['RGBA', 6, 8, rows(20, 1), (l, x) => [l[x * 4], l[x * 4 + 1], l[x * 4 + 2], l[x * 4 + 3]]],
            ['RGB', 2, 8, rows(15, 2), (l, x) => [l[x * 3], l[x * 3 + 1], l[x * 3 + 2], 255]],
            ['RGBA of 16 bits', 6, 16, rows(40, 3), (l, x) => [l[x * 8], l[x * 8 + 2], l[x * 8 + 4], l[x * 8 + 6]]],
            ['RGB of 16 bits', 2, 16, rows(30, 4), (l, x) => [l[x * 6], l[x * 6 + 2], l[x * 6 + 4], 255]],
            ['grey', 0, 8, rows(5, 5), (l, x) => [l[x], l[x], l[x], 255]],
            ['grey of 16 bits', 0, 16, rows(10, 6), (l, x) => [l[x * 2], l[x * 2], l[x * 2], 255]],
            ['grey of 2 bits', 0, 2, rows(2, 7), (l, x) => { const v = Math.round(((l[x >> 2] >> (6 - (x & 3) * 2)) & 3) * 85); return [v, v, v, 255]; }],
            ['grey with alpha', 4, 8, rows(10, 8), (l, x) => [l[x * 2], l[x * 2], l[x * 2], l[x * 2 + 1]]],
            ['a palette', 3, 8, rows(5, 9, 3), (l, x) => ink(l[x]), { palette, clear }],
            ['a palette of 4 bits', 3, 4, rows(3, 10, 0x33), (l, x) => ink((l[x >> 1] >> (x & 1 ? 0 : 4)) & 15), { palette, clear }],
            ['a palette of 1 bit', 3, 1, rows(1, 11), (l, x) => ink((l[0] >> (7 - x)) & 1), { palette, clear }],
        ];
        for (const k of kinds) {
            const file = pngOf(w, h, k[1], k[2], k[3], Object.assign({ filters: all }, k[5])), head = png.info(file);
            assert.deepStrictEqual([head.w, head.h, head.type, head.depth], [w, h, k[1], k[2]], k[0]);
            const pic = await png.decode(file, { w: 16, h: 16, bytes: 4096 });
            assert(pic.w === w && pic.h === h && pic.px.equals(each(k[3], k[4])), k[0] + ' came out as other pixels');
        }
        // and the app's own: what it writes, it reads; the loader takes it for a cover, any reader for a PNG
        const px = swatch(40, 28, 77), mine = png.encode(40, 28, px);
        assert((await png.decode(mine)).px.equals(px));
        assert.strictEqual(loader.covers.refuse(mine), null);
        assert.strictEqual(mine.readUInt32BE(mine.length - 4), 0xae426082, 'the checksum of its last part, which is the same in every PNG');
        assert(mine.length < px.length / 8, 'a picture of four colours is ' + mine.length + ' bytes');
    });
    await check('png: one that is no PNG, is interlaced, bigger than asked for, cut short, lies about its size or unpacks to more than it says (64 MB of a few kilobytes) is refused, with the reason', async () => {
        const w = 4, h = 4, lines = Array.from({ length: h }, (q, y) => noise(w * 4, 20 + y)), fine = pngOf(w, h, 6, 8, lines);
        const why = (file, max) => png.decode(file, max).then(() => 'read', (e) => (e.png ? e.message : 'not the picture\'s fault: ' + e.message));
        assert.strictEqual(await why(fine), 'read');
        assert.strictEqual(await why(Buffer.from('GIF89a' + 'x'.repeat(60))), 'not a PNG picture');
        assert.strictEqual(await why(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), noise(200, 3)])), 'not a PNG picture');
        assert.strictEqual(await why(null), 'not a PNG picture');
        assert(/interlaced/.test(await why(pngOf(w, h, 6, 8, lines, { interlace: true }))));
        assert.strictEqual(await why(fine, { w: 3, h: 16 }), 'a picture of 4 x 4 pixels: too big');
        assert.strictEqual(await why(fine, { bytes: fine.length - 1 }), 'a picture file too big');
        assert.strictEqual(await why(fine.slice(0, fine.length - 60)), 'a damaged picture', 'cut short in its pixels');
        assert.strictEqual(await why(fine.slice(0, fine.length - 12)), 'read', 'cut short after them: nothing is missing');
        assert.strictEqual(await why(pngOf(w, h, 6, 8, lines, { says: [4, 5] })), 'a damaged picture', 'fewer rows than it says');
        assert.strictEqual(await why(pngOf(w, h, 6, 8, lines, { says: [4, 3] })), 'a damaged picture (more in it than it says)');
        assert.strictEqual(await why(pngOf(w, h, 6, 8, lines, { raw: Buffer.concat([Buffer.from([9]), noise(w * 4 * h + h - 1, 5)]) })), 'a damaged picture', 'a row packed in no way there is');
        assert.strictEqual(await why(pngOf(w, h, 3, 8, lines.map((l) => l.slice(0, w)))), 'a damaged picture (no palette)');
        assert.strictEqual(await why(pngOf(w, h, 3, 8, lines.map((l) => l.slice(0, w)), { palette: [1, 2, 3, 4, 5, 6] })), 'a damaged picture', 'a colour its palette does not have');
        // the header says 16 x 16; what is packed in it is 64 MB of nothing: given up on at once, without unpacking the rest
        const bomb = pngOf(16, 16, 6, 8, [], { raw: Buffer.alloc(64 << 20) });
        assert(bomb.length < 100000, 'the bomb is ' + bomb.length + ' bytes');
        const before = Date.now();
        assert.strictEqual(await why(bomb, { w: 256, h: 256 }), 'a damaged picture (more in it than it says)');
        assert(Date.now() - before < 3000, 'it took ' + (Date.now() - before) + ' ms');
        assert.strictEqual(loader.covers.refuse(bomb), null, 'the loader, which does not unpack, takes it; the app, which does, refuses it (above)');
    });
    await check('covers: a picture is made small by the mean of what each new pixel covers, never bigger; a card shows it in the middle of a square of its own colour, darkened', () => {
        const pic = { w: 4, h: 2, px: Buffer.from([10, 20, 30, 255, 30, 40, 50, 255, 100, 0, 0, 255, 200, 0, 0, 0,
            20, 30, 40, 255, 40, 50, 60, 255, 0, 0, 0, 0, 0, 0, 0, 0]) };
        const small = fit(pic, 2);
        // (a see-through pixel has no say in the colour: the right half is the one red pixel, a quarter there)
        assert.deepStrictEqual([small.w, small.h, Array.from(small.px)], [2, 1, [25, 35, 45, 255, 100, 0, 0, 64]]);
        assert.strictEqual(fit(pic, 4), pic, 'one that fits is left as it is');
        assert.deepStrictEqual([fit({ w: 1000, h: 10, px: Buffer.alloc(40000) }, 256).w, fit({ w: 1000, h: 10, px: Buffer.alloc(40000) }, 256).h], [256, 3]);
        const sq = well(small, 4), at = (x, y) => Array.from(sq.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
        // its ground: (25 * 255 + 100 * 64) / 319 = 40 of red and so on, a third as bright
        const ground = [Math.round((25 * 255 + 100 * 64) / 319 * 0.34), Math.round(35 * 255 / 319 * 0.34), Math.round(45 * 255 / 319 * 0.34)];
        assert.strictEqual(sq.length, 64);
        assert.deepStrictEqual(at(0, 0), ground.concat(255));
        assert.deepStrictEqual(at(1, 1), [25, 35, 45, 255], 'the picture, in the middle');
        assert.deepStrictEqual(at(2, 1), [0, 1, 2].map((c) => Math.round(([100, 0, 0][c] * 64 + ground[c] * 191) / 255)).concat(255), 'what is half see-through lets the ground through');
        assert.deepStrictEqual(at(3, 3), ground.concat(255));
        for (let i = 3; i < 64; i += 4) assert.strictEqual(sq[i], 255, 'the renderer takes no see-through picture');
        assert.deepStrictEqual(Array.from(well({ w: 1, h: 1, px: Buffer.from([9, 9, 9, 0]) }, 1)), [18, 21, 26, 255], 'see-through all over: the cards\' own dark');
    });
    const coverDir = path.join(tmp, 'covers');
    await check('covers: a game\'s cover is read between frames and handed to the renderer as a square of 256; the page being drawn first, in the order it asks; a broken one is tried once', async () => {
        fs.mkdirSync(coverDir);
        const names = Array.from({ length: SLOTS + 2 }, (q, i) => 'Game ' + i);
        names.forEach((n, i) => fs.writeFileSync(path.join(coverDir, n + '.png'), png.encode(64, 48, swatch(64, 48, 100 + i))));
        fs.writeFileSync(path.join(coverDir, 'Broken.png'), png.encode(64, 48, swatch(64, 48, 1)).slice(0, 90));
        fs.writeFileSync(path.join(coverDir, 'Huge.png'), pngOf(300, 2, 6, 8, [noise(1200, 1), noise(1200, 2)]));
        const game = (n) => ({ id: n.replace(/ /g, '_'), title: n, cover: path.join(coverDir, n + '.png') });
        const g = names.map(game), set = [], warned = [];
        let changed = 0;
        const covers = new Covers({ dir: coverDir, setImage: (id, w, h, px) => set.push({ id, w, h, px: Buffer.from(px) }), log: { warn: (m) => warned.push(m) }, onChange: () => changed++ });
        assert.strictEqual(covers.id({ id: 'none', title: 'None' }), 0, 'a game without a cover');
        assert.strictEqual(covers.id(null), 0);
        covers.frame();
        assert.deepStrictEqual([covers.id(g[0]), covers.id(g[1]), covers.id(g[2])], [0, 0, 0], 'not there yet: the card shows its tile');
        await soon('the three', () => set.length === 3);
        assert.deepStrictEqual(set.map((q) => [q.id, q.w, q.h, q.px.length]), [0, 1, 2].map((i) => [FIRST + i, SIDE, SIDE, SIDE * SIDE * 4]));
        assert.deepStrictEqual([covers.id(g[0]), covers.id(g[1]), covers.id(g[2]), changed, covers.rev], [FIRST, FIRST + 1, FIRST + 2, 3, 3]);
        // the picture in the middle (64 x 48 in 256 x 256: from 96, 104), its own colours, on its darkened ground
        const px = swatch(64, 48, 100), o = (104 * SIDE + 96) * 4, edge = set[0].px.slice(0, 4);
        assert(set[0].px.slice(o, o + 4).equals(px.slice(0, 4)) && !edge.equals(px.slice(0, 4)) && edge[3] === 255);
        // a page asks for two; before the first is read the page moves on and asks for another: that one is next
        covers.frame();
        covers.id(g[3]); covers.id(g[4]);
        covers.frame();
        covers.id(g[5]);
        await soon('the next three', () => set.length === 6);
        assert.deepStrictEqual(set.slice(3).map((q) => q.id), [FIRST + 3, FIRST + 5, FIRST + 4]);
        // no more are held than the renderer is asked to keep: the one not asked for longest makes room
        covers.frame();
        for (let i = 6; i < SLOTS; i++) covers.id(g[i]);
        await soon('all the slots', () => set.length === SLOTS);
        for (let i = 1; i < SLOTS; i++) assert(covers.id(g[i]) > 0);          // (all but the first were on a page since)
        assert.strictEqual(covers.id(g[SLOTS]), 0);
        await soon('one more', () => set.length === SLOTS + 1);
        assert.deepStrictEqual([set[SLOTS].id, covers.id(g[SLOTS]), covers.id(g[1])], [FIRST, FIRST, FIRST + 1], 'it has the place of the first');
        assert.strictEqual(covers.id(g[0]), 0, 'and the first is read anew when it is asked for');
        await soon('the first again', () => set.length === SLOTS + 2);
        assert.deepStrictEqual([set[SLOTS + 1].id, covers.id(g[0])], [FIRST + 2, FIRST + 2]);
        assert(set.every((q) => q.id >= FIRST && q.id < FIRST + SLOTS));
        // what cannot be read, or is no cover by its size: its card keeps the tile, and it is not read at every frame
        const broken = game('Broken'), huge = game('Huge');
        for (let i = 0; i < 5; i++) { assert.strictEqual(covers.id(broken) + covers.id(huge), 0); await new Promise((r) => setTimeout(r, 20)); }
        await soon('the warnings', () => warned.length === 2);
        assert(/Broken\.png: a damaged picture/.test(warned.join(' | ')) && /Huge\.png: a picture of 300 x 2 pixels: too big/.test(warned.join(' | ')), warned.join(' | '));
        assert.strictEqual(set.length, SLOTS + 2);
        // games came from a phone: every cover may be another file now
        const rev = covers.rev;
        fs.writeFileSync(path.join(coverDir, 'Broken.png'), png.encode(8, 8, swatch(8, 8, 5)));
        covers.reset();
        assert(covers.rev > rev);
        assert.deepStrictEqual([covers.id(g[1]), covers.id(broken)], [0, 0]);
        await soon('read anew', () => set.length === SLOTS + 4);
        assert(covers.id(g[1]) > 0 && covers.id(broken) > 0 && covers.id(broken) !== covers.id(g[1]));
    });
    await check('covers: an app whose covers are not its own files says where their bytes come from; a picture too big for a card is made small each time, and nothing is kept', async () => {
        const asked = [], set = [], kept = path.join(tmp, 'covers-none');
        const bytes = { 'cover:a': png.encode(64, 48, swatch(64, 48, 41)), 'art:b': png.encode(512, 384, swatch(512, 384, 42)), 'cover:c': png.encode(512, 384, swatch(512, 384, 43)) };
        const covers = new Covers({ dir: kept, setImage: (id, w, h, px) => set.push(Buffer.from(px)), log: { warn() {} },
            read: (what, max, game) => { asked.push([what, max, game.id]); return bytes[what] ? Promise.resolve(bytes[what]) : Promise.reject(new Error('not there')); } });
        const a = { id: 'a', cover: 'cover:a' }, b = { id: 'b', art: 'art:b' }, c = { id: 'c', cover: 'cover:c' }, d = { id: 'd', cover: 'cover:d' };
        covers.frame();
        [a, b, c, d].forEach((g) => covers.id(g));
        await soon('the two that can be shown', () => set.length === 2 && asked.length === 4);
        assert.deepStrictEqual(asked.map((q) => q[0] + ' ' + q[2] + ' ' + (q[1] >> 10)), ['cover:a a 320', 'art:b b 2048', 'cover:c c 320', 'cover:d d 320']);
        assert(covers.id(a) > 0 && covers.id(b) > 0 && covers.id(c) === 0 && covers.id(d) === 0, 'a cover bigger than a card is no cover; one that is not there neither');
        assert(set[1].equals(well(fit({ w: 512, h: 384, px: swatch(512, 384, 42) }, SIDE), SIDE)));
        assert(!fs.existsSync(kept), 'a covers folder was made');
    });
    await check('covers: a .png named as its game beside it on a USB stick is its cover: made small once, kept in the covers folder, and found there from then on', async () => {
        const stick = path.join(tmp, 'stick-art'), kept = path.join(tmp, 'covers-kept');
        fs.mkdirSync(stick);
        fs.writeFileSync(path.join(stick, 'Boxed Game (USA).sfc'), rom);
        fs.writeFileSync(path.join(stick, 'boxed game (usa).PNG'), png.encode(512, 384, swatch(512, 384, 9)));
        fs.writeFileSync(path.join(stick, 'Bare Game.sfc'), rom);
        fs.writeFileSync(path.join(stick, 'holiday.png'), png.encode(8, 8, swatch(8, 8, 2)));
        const lib = new Library({ packs: [], dirs: [stick], dataDir: tmp, coverDir: kept, log });
        const found = lib.scan();
        assert.deepStrictEqual(found.map((g) => [g.title, g.cover, g.art && path.basename(g.art)]), [['Bare Game', null, null], ['Boxed Game', null, 'boxed game (usa).PNG']]);
        const set = [], covers = new Covers({ dir: kept, setImage: (id, w, h, px) => set.push(Buffer.from(px)), log });
        assert.strictEqual(covers.id(found[0]) + covers.id(found[1]), 0);
        await soon('the cover', () => set.length === 1);
        const small = await png.decode(fs.readFileSync(path.join(kept, 'boxed game (usa).PNG')), { w: SIDE, h: SIDE });
        assert.deepStrictEqual([small.w, small.h], [256, 192]);
        assert(small.px.slice(0, 4).equals(swatch(512, 384, 9).slice(0, 4)), 'its colours');
        assert(set[0].equals(well(small, SIDE)), 'what the card shows is what was kept');
        assert.deepStrictEqual(fs.readdirSync(kept), ['boxed game (usa).PNG'], 'the covers folder');
        const again = lib.scan();
        assert.strictEqual(again[1].cover, path.join(kept, 'boxed game (usa).PNG'), 'at the next look it is the game\'s cover');
        assert(covers.id(found[1]) > 0);
    });
    await check('library: a scan says of each game what is kept of it and where its cover is; a cover is its game\'s by its name, in whatever letters', () => {
        const dir = path.join(tmp, 'marks'), data = path.join(tmp, 'marks-data');
        [dir, data, path.join(data, 'covers')].forEach((d) => fs.mkdirSync(d));
        ['First Game (USA).sfc', 'Second Game.smc', 'Third Game.zip'].forEach((n) => fs.writeFileSync(path.join(dir, n), rom));
        fs.writeFileSync(path.join(data, 'covers', 'first game (usa).png'), png.encode(8, 8, swatch(8, 8, 1)));
        fs.writeFileSync(path.join(data, 'covers', 'Third Game.zip.png'), 'x');
        fs.writeFileSync(path.join(data, 'covers', '.Second Game.png.1.part'), 'x');
        fs.writeFileSync(path.join(data, 'covers', 'Second Game.jpg'), 'x');
        const lib = new Library({ packs: [], dirs: [dir], dataDir: data, log });
        const g = lib.scan(), marks = () => lib.games.map((q) => [q.state, q.sram]);
        assert.deepStrictEqual(g.map((q) => q.cover && path.relative(data, q.cover).replace(/\\/g, '/')), ['covers/first game (usa).png', null, null]);
        assert.deepStrictEqual(marks(), [[false, false], [false, false], [false, false]]);
        assert.strictEqual(lib.size(g[0]), rom.length);
        lib.setState(g[0], Buffer.from('s')); lib.setSram(g[1], Buffer.from('m')); lib.setState(g[2], Buffer.from('s'), 'plus');
        assert.deepStrictEqual(marks(), [[true, false], [false, true], [true, false]], 'as soon as it is kept');
        lib.scan();
        assert.deepStrictEqual(marks(), [[true, false], [false, true], [true, false]], 'and found again, the other core\'s state too');
        lib.dropState(lib.games[2]);
        assert.deepStrictEqual([lib.games[2].state, lib.scan()[2].state], [false, false]);
        assert.strictEqual(new Library({ packs: [path.join(tmp, 'games.pack')], dirs: [], dataDir: data, log }).scan().map((q) => lib.size(q))[0], null, 'a game of the app\'s own has no size to tell');
    });
    await check('cards: a card says what is kept of its game and where the game is; it carries on with a game that has a place to carry on from, and has "Start over" for that one alone', () => {
        let resume = true, live = null;
        const card = cards({ lib: { size: (g) => g.bytes }, romDir: '/car/roms', resume: () => resume, live: (g) => g === live });
        const own = { file: 'Pad_Test.sfc', pack: {}, dir: null, bytes: null, state: false, sram: false };
        const car = { file: 'Long Quest.sfc', dir: '/car/roms', bytes: 2621440, state: true, sram: true };
        const usb = { file: 'Stick Game.zip', dir: '/media/STICK/snes', bytes: 307200, state: false, sram: true };
        const dot = '·';
        assert.deepStrictEqual(card.about(own, false), { tag: 'Not played yet', lines: ['Not played yet', 'Comes with the app'], note: 'Comes with the app' });
        assert.deepStrictEqual(card.about(car, true), { tag: 'Played last', lines: ['Saved game ' + dot + ' battery save', 'On the car ' + dot + ' 2.5 MB'], note: 'Saved game ' + dot + ' battery save' });
        assert.strictEqual(card.about(car, false).tag, 'Saved game');
        assert.deepStrictEqual(card.about(usb, false), { tag: 'Battery save', lines: ['Battery save', 'USB stick ' + dot + ' .zip, 300 KB'], note: 'USB stick' });
        assert.strictEqual(card.about(Object.assign({}, usb, { state: true }), false).note, 'USB stick ' + dot + ' saved game');
        const labels = (g) => card.actions(g).map((a) => a.id + ':' + a.label);
        assert.deepStrictEqual([labels(own), labels(car), labels(usb)], [['play:Play'], ['play:Continue', 'fresh:Start over'], ['play:Play']]);
        resume = false;
        assert.deepStrictEqual(labels(car), ['play:Play'], 'the setting "carry on" is off: every game starts from its beginning');
        live = usb;
        assert.deepStrictEqual(labels(usb), ['play:Continue', 'fresh:Start over'], 'the game the console holds is carried on with');
        assert.deepStrictEqual([require(path.join(ROOT, 'app/cards')).size(300), require(path.join(ROOT, 'app/cards')).size(524288), require(path.join(ROOT, 'app/cards')).size(1048576)], ['1 KB', '512 KB', '1.0 MB']);
    });
    await check('add games: the page says what to scan and what came in, a game with its cover or without; or why there is nothing to scan', () => {
        assert.deepStrictEqual(addpage.told({ name: 'A.sfc', cover: true }), ['A.sfc', 'Added, with its cover', false]);
        assert.deepStrictEqual(addpage.told({ name: 'A.sfc', replaced: true }), ['A.sfc', 'Replaced', false]);
        assert.deepStrictEqual(addpage.told({ name: 'A.sfc', cover: false }), ['A.sfc', 'Added. No cover found by its name: pick a picture on the phone', false]);
        assert.deepStrictEqual(addpage.told({ name: 'A.sfc', coverOnly: true, cover: true }), ['A.sfc', 'Its cover is here', false]);
        assert.deepStrictEqual(addpage.told({ name: 'A.sfc', removed: true, cover: true }), ['A.sfc', 'Removed', false]);
        assert.deepStrictEqual(addpage.told({ name: 'notes.txt', refused: 'not a game' }), ['notes.txt', 'Not taken: not a game', true]);
        assert.deepStrictEqual(addpage.told({ name: 'scph1001.bin', bios: true }), ['scph1001.bin', 'A console BIOS, added', false]);
        const words = { files: '.sfc, .smc or .zip files', loader: 'SNES game loader', folder: 'snes' };
        const page = { url: 'http://192.168.0.1:8494/0123456789abcdef0123/', nets: [{ kind: 'car' }], saved: [{ name: 'Old.sfc' }, { name: 'One.sfc', cover: true }, { name: 'Two.sfc', cover: false }, { name: 'notes.txt', refused: 'not an SNES game' }] };
        const said = (o) => { const p = paper(); p.squares = 0; p.fillRect = () => { p.squares++; return p; }; addpage.draw(p, 84, 76, 1, 1836, 512, Object.assign({ words }, o)); return p; };
        let p = said({ state: { step: 'open', page } });
        ['Scan with your phone', 'The phone on the car\'s Wi-Fi (wireless CarPlay, or its hotspot)', 'Scan the code with the camera and pick your games: .sfc, .smc or .zip files', page.url,
            'One.sfc', 'Added, with its cover', 'Two.sfc', 'notes.txt', 'Not taken: not an SNES game'].forEach((t) => assert(p.said.indexOf(t) >= 0, t + ' is not said: ' + p.said.join(' | ')));
        assert(p.said.indexOf('Old.sfc') < 0 && p.squares > 100, 'the last three, and a code of ' + p.squares + ' runs');
        p = said({ state: { step: 'open', page: Object.assign({}, page, { nets: [{ kind: 'joined' }, { kind: 'car' }], saved: [] }) }, joined: true });
        assert(p.said.some((t) => /same Wi-Fi as the car/.test(t)) && p.said.some((t) => /wireless CarPlay is on the car's own Wi-Fi/.test(t)), p.said.join(' | '));
        const first = (o) => said(o).said[0];
        assert.deepStrictEqual([first({ wait: true, state: { step: 'open', page } }), first({ state: { step: 'open', page: {} } }), first({ state: { step: 'open', page: {} }, joined: true }),
            first({ state: { step: 'missing' } }), first({ state: { step: 'refused' } }), first({ state: { step: 'failed', error: 'no' } }), first({ state: { step: 'asking' } })],
        ['Parked only', 'The car\'s Wi-Fi is off', 'No Wi-Fi to send over', 'This needs the SNES game loader', 'Restart the head unit once', 'The page did not open', 'Opening the page...']);
        // a game that takes minutes to arrive says how far it is; an app may have steps and lines of its own
        const own = { loader: 'PS1 game loader', steps: ['Pick a game', 'Keep the page open'], idle: ['Room for 3 GB more'], missing: ['It keeps the games.'], size: (n) => (n >> 20) + ' megs' };
        p = said({ words: own, state: { step: 'open', page: Object.assign({}, page, { receiving: { name: 'Big Disc.chd', got: 100 << 20, size: 400 << 20 } }) } });
        assert(['Pick a game', 'Keep the page open', 'Receiving Big Disc.chd: 100 megs of 400 megs', 'Two.sfc', 'notes.txt'].every((t) => p.said.indexOf(t) >= 0) && p.said.indexOf('One.sfc') < 0 && !p.said.some((t) => /Covers come along/.test(t)), p.said.join(' | '));
        p = said({ words: own, state: { step: 'open', page: Object.assign({}, page, { saved: [] }) } });
        assert(p.said.indexOf('Room for 3 GB more') >= 0, p.said.join(' | '));
        p = said({ words: own, state: { step: 'missing' } });
        assert(p.said.indexOf('This needs the PS1 game loader') >= 0 && p.said.indexOf('It keeps the games.') >= 0 && !p.said.some((t) => /USB stick/.test(t)), p.said.join(' | '));
        assert(said({ state: { step: 'missing' } }).said.some((t) => /put your \.sfc, \.smc or \.zip files in a folder "snes" on a USB stick/.test(t)));
    });

    /* ---------- games that come zipped (unzip.js): in the app's list, and through the loader's page ---------- */
    const unzip = require(path.join(ROOT, 'app/unzip'));
    /**
     * A .zip of these files, as zip programs write one: [{ name, data, store: true (not deflated), says: a size to
     * claim in place of the true one, crc, flags, method, packed: the bytes to put in place of the packed ones }]
     */
    const zipOf = (files, comment) => {
        const locals = [], centrals = [];
        let at = 0;
        files.forEach((f) => {
            const name = Buffer.from(f.name, 'utf8'), packed = f.packed || (f.store ? f.data : zlib.deflateRawSync(f.data));
            const method = f.method !== undefined ? f.method : f.store ? 0 : 8, size = f.says !== undefined ? f.says : f.data.length;
            const crc = f.crc !== undefined ? f.crc : unzip.crc32(f.data), flags = (f.flags || 0) | 0x800;
            const local = Buffer.alloc(30);
            local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
            local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(name.length, 26);
            const central = Buffer.alloc(46);
            central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
            central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(at, 42);
            locals.push(local, name, packed);
            centrals.push(central, name);
            at += 30 + name.length + packed.length;
        });
        const dir = Buffer.concat(centrals), note = Buffer.from(comment || ''), end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(note.length, 20);
        return Buffer.concat(locals.concat([dir, end, note]));
    };
    const IS_GAME = /\.(sfc|smc)$/i, MOST = { isGame: IS_GAME, max: MAX_ROM + 512, most: 20 };
    const failsAs = (promise, re, what) => promise.then(() => { throw new Error(what + ': unpacked'); }, (e) => { assert(e.zip === true && re.test(e.message), what + ': ' + e.message); });
    await check('zip: a game stored and a game deflated come out as they went in; folders, hidden files and what is no game by its name are passed over', async () => {
        const smc = Buffer.concat([Buffer.alloc(512), rom]);
        const z = zipOf([{ name: 'readme.txt', data: Buffer.from('not a game') }, { name: 'games/', data: Buffer.alloc(0), store: true }, { name: '__MACOSX/games/._One Game (USA).sfc', data: Buffer.from('a resource fork') },
            { name: 'games/.hidden.sfc', data: rom }, { name: 'games/One Game (USA).sfc', data: rom }, { name: 'games/Two Game.SMC', data: smc, store: true }, { name: 'Spätes Spiel.sfc', data: rom }], 'a comment at the end');
        assert(unzip.isZip(z) && !unzip.isZip(rom) && !unzip.isZip(Buffer.alloc(0)) && !unzip.isZip(null));
        assert.deepStrictEqual(unzip.entries(z).map((e) => e.name), ['readme.txt', 'games/', '__MACOSX/games/._One Game (USA).sfc', 'games/.hidden.sfc', 'games/One Game (USA).sfc', 'games/Two Game.SMC', 'Spätes Spiel.sfc']);
        const all = await unzip.games(z, MOST);
        assert.deepStrictEqual(all.map((g) => g.name), ['games/One Game (USA).sfc', 'games/Two Game.SMC', 'Spätes Spiel.sfc']);
        assert(all[0].data.equals(rom) && all[1].data.equals(smc) && all[2].data.equals(rom), 'not the bytes that went in');
        const one = await unzip.games(z, { isGame: IS_GAME, max: MAX_ROM + 512, most: 1 });
        assert(one.length === 1 && one[0].data.equals(rom), 'the first game in it');
        // a game of the biggest size, which packs to little
        const big = Buffer.alloc(MAX_ROM, 0x5a);
        rom.copy(big, 0);
        assert((await unzip.games(zipOf([{ name: 'Big.sfc', data: big }]), MOST))[0].data.equals(big), 'an 8 MB game');
    });
    await check('zip: one that lies about its size, is damaged, too big, has a password, is of a kind not read, or is no zip is refused, and says why', async () => {
        const heavy = Buffer.alloc(40 << 20);            // 40 MB that pack to 40 KB
        const packed = zlib.deflateRawSync(heavy);
        assert(packed.length < 100000, 'the test\'s own bomb is ' + packed.length + ' bytes');
        const before = process.memoryUsage().rss;
        await failsAs(unzip.games(zipOf([{ name: 'Liar.sfc', data: rom, packed, says: rom.length }]), MOST), /more in it than it says/, 'a zip that holds 40 MB and says 128 KB');
        await failsAs(unzip.games(zipOf([{ name: 'Liar.sfc', data: rom, packed, says: 1000 }]), MOST), /more in it than it says/, 'the same saying 1000 bytes');
        assert(process.memoryUsage().rss - before < (30 << 20), 'a lying zip made the program hold ' + ((process.memoryUsage().rss - before) >> 20) + ' MB more');
        await failsAs(unzip.games(zipOf([{ name: 'Huge.sfc', data: rom, says: MAX_ROM + 513 }]), MOST), /bigger than 8 MB/, 'a game said to be over 8 MB');
        await failsAs(unzip.games(zipOf([{ name: 'Short.sfc', data: rom, says: rom.length + 1 }]), MOST), /damaged/, 'less in it than it says');
        await failsAs(unzip.games(zipOf([{ name: 'Sum.sfc', data: rom, crc: 12345 }]), MOST), /damaged/, 'a wrong checksum');
        await failsAs(unzip.games(zipOf([{ name: 'Noise.sfc', data: rom, packed: Buffer.alloc(3000, 0xff) }]), MOST), /damaged/, 'bytes that are no packed data');
        await failsAs(unzip.games(zipOf([{ name: 'Locked.sfc', data: rom, flags: 1 }]), MOST), /password/, 'a password');
        await failsAs(unzip.games(zipOf([{ name: 'Odd.sfc', data: rom, method: 14 }]), MOST), /not read here/, 'another way of packing');
        await failsAs(unzip.games(zipOf([{ name: 'readme.txt', data: rom }]), MOST), /no game in the zip/, 'no game in it');
        await failsAs(unzip.games(zipOf([]), MOST), /no game in the zip/, 'an empty zip');
        const good = zipOf([{ name: 'Good.sfc', data: rom }]);
        await failsAs(unzip.games(good.slice(0, good.length - 30), MOST), /damaged|no end/, 'a zip cut short');
        await failsAs(unzip.games(Buffer.concat([good.slice(0, 40), good.slice(400)]), MOST), /damaged/, 'a zip with a piece missing');
        const far = Buffer.from(good); far.writeUInt32LE(0xfffffff0, far.length - 22 + 16);
        await failsAs(unzip.games(far, MOST), /damaged/, 'a list of files said to be beyond the end');
        const many = Buffer.from(good); many.writeUInt16LE(0xffff, many.length - 22 + 8); many.writeUInt16LE(0xffff, many.length - 22 + 10);
        await failsAs(unzip.games(many, MOST), /too big/, 'a zip of the kind for more than 65535 files');
        await failsAs(unzip.games(rom, MOST), /not a zip/, 'a game that is not zipped');
        await failsAs(unzip.games(Buffer.from('PK\u0003\u0004 and then nothing of a zip at all, just some text'), MOST), /damaged|no end/, 'four right bytes and text');
        // a damaged game among good ones costs that one alone
        const mixed = await unzip.games(zipOf([{ name: 'Bad.sfc', data: rom, crc: 1 }, { name: 'Fine.sfc', data: rom }]), MOST);
        assert.deepStrictEqual(mixed.map((g) => g.name), ['Fine.sfc']);
    });
    await check('zip: the loader, which is installed by itself, has the app\'s unzip.js, to the letter', () => {
        assert(fs.readFileSync(path.join(ROOT, 'loader/unzip.js')).equals(fs.readFileSync(path.join(ROOT, 'app/unzip.js'))), 'loader/unzip.js is not app/unzip.js');
    });
    await check('library: a .zip is listed by its name, and played as the game in it; one without a game is no game', async () => {
        const dir = path.join(tmp, 'zipped');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'Zipped Game (USA) (Rev 1).zip'), zipOf([{ name: 'Zipped Game (USA) (Rev 1).sfc', data: rom }]));
        fs.writeFileSync(path.join(dir, 'Copier Game.ZIP'), zipOf([{ name: 'notes.txt', data: Buffer.from('x') }, { name: 'Copier Game.smc', data: Buffer.concat([Buffer.alloc(512), rom]), store: true }]));
        fs.writeFileSync(path.join(dir, 'Holiday Photos.zip'), zipOf([{ name: 'beach.jpg', data: Buffer.alloc(5000, 9) }]));
        fs.writeFileSync(path.join(dir, 'Plain Game.sfc'), rom);
        writePack(path.join(tmp, 'zipped.pack'), { 'Packed Game.zip': zipOf([{ name: 'inside.sfc', data: rom }]) });
        const said = [], lib = new Library({ packs: [path.join(tmp, 'zipped.pack')], dirs: [dir], dataDir: tmp, log: { info() {}, warn(s) { said.push(s); }, error() {} } });
        assert.deepStrictEqual(lib.scan().map((g) => g.title), ['Copier Game', 'Holiday Photos', 'Packed Game', 'Plain Game', 'Zipped Game']);
        const by = (title) => lib.games.find((g) => g.title === title);
        assert((await lib.rom(by('Zipped Game'))).equals(rom) && (await lib.rom(by('Packed Game'))).equals(rom) && (await lib.rom(by('Plain Game'))).equals(rom), 'not the game');
        const smc = await lib.rom(by('Copier Game'));
        assert(smc.length === rom.length + 512 && isRom(smc), 'the copier\'s header came along, and the core leaves it out');
        assert.strictEqual(await lib.rom(by('Holiday Photos')), null, 'a zip without a game gave one');
        assert(said.some((s) => /Holiday Photos\.zip: no game in the zip/.test(s)), 'the log does not say why: ' + said.join(' | '));
        // as the app plays it: out of the zip, into the core
        const zipped = new Snes({ wasm: WASM, log });
        zipped.mod = snes.mod;
        assert(zipped.load(await lib.rom(by('Zipped Game'))) && zipped.load(smc), 'the core did not take a game out of a zip');
        const seen = colour(frames(zipped, 30));
        assert(seen && seen[2] > 200 && seen[0] < 40, 'the game out of the zip does not show its picture: ' + seen);
        // a save belongs to the game under its own name, zipped or not
        assert(lib.setSram(by('Zipped Game'), Buffer.from('zipped')) && lib.sram(by('Plain Game')) === null && String(lib.sram(by('Zipped Game'))) === 'zipped');
        // too big a zip is not read
        fs.writeFileSync(path.join(dir, 'Too Big.zip'), Buffer.alloc(require(path.join(ROOT, 'app/library')).MAX_ZIP + 1));
        lib.scan();
        assert.strictEqual(await lib.rom(by('Too Big')), null);
    });
    await check('loader: a .zip sent to the page is unpacked on the way: the games in it are saved as the games they are, and a zip without one, or one that lies, is refused with the reason', async () => {
        const dir = path.join(tmp, 'page-zips'), told = [];
        const page = loader.page.createPage({ token: 'tokentokentokentoken', port: 0, dir, tell: (m) => told.push(m) });
        const server = http.createServer((req, res) => page.handle(req, res));
        await new Promise((done) => server.listen(0, '127.0.0.1', done));
        const post = (name, body) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/tokentokentokentoken/games?name=' + encodeURIComponent(name), headers: { 'Content-Length': body.length } }, (res) => {
                let text = '';
                res.on('data', (d) => { text += d; });
                res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(text) }); } catch (e) { reject(e); } });
            });
            req.on('error', reject);
            req.end(body);
        });
        try {
            let r = await post('Zipped Game (USA).zip', zipOf([{ name: 'Zipped Game (USA).sfc', data: rom }]));
            assert.deepStrictEqual([r.status, r.body], [200, { ok: true, name: 'Zipped Game (USA).sfc', size: rom.length, replaced: false, more: [] }]);
            assert(fs.readFileSync(path.join(dir, 'Zipped Game (USA).sfc')).equals(rom), 'what is in the folder is not the game');
            // a collection in one zip: every game in it, under its own name, folders and odd characters taken out
            const smc = Buffer.concat([Buffer.alloc(512), rom]);
            r = await post('../My Games.ZIP', zipOf([{ name: 'snes/First: Game.sfc', data: rom }, { name: 'snes/readme.txt', data: Buffer.from('x') }, { name: 'snes/Second Game.SMC', data: smc, store: true }, { name: 'snes/Not A Game.sfc', data: Buffer.alloc(40000, 7) }]));
            assert.deepStrictEqual([r.status, r.body], [200, { ok: true, name: 'First_ Game.sfc', size: rom.length, replaced: false, more: ['Second Game.smc'] }]);
            assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['First_ Game.sfc', 'Second Game.smc', 'Zipped Game (USA).sfc'], 'the games folder');
            assert(fs.readFileSync(path.join(dir, 'Second Game.smc')).equals(smc));
            // the same game again replaces it
            r = await post('again.zip', zipOf([{ name: 'ZIPPED GAME (USA).SFC', data: rom }]));
            assert(r.status === 200 && r.body.replaced === true && r.body.name === 'ZIPPED GAME (USA).sfc', JSON.stringify(r.body));
            // what is refused, and why
            r = await post('Holiday Photos.zip', zipOf([{ name: 'beach.jpg', data: Buffer.alloc(5000, 9) }]));
            assert.deepStrictEqual([r.status, r.body], [400, { ok: false, error: 'no .sfc or .smc file in the zip' }]);
            r = await post('Only Junk.zip', zipOf([{ name: 'Junk.sfc', data: Buffer.alloc(40000, 7) }]));
            assert(r.status === 400 && /not an SNES game/.test(r.body.error), JSON.stringify(r.body));
            r = await post('Liar.zip', zipOf([{ name: 'Liar.sfc', data: rom, packed: zlib.deflateRawSync(Buffer.alloc(30 << 20)), says: 4000 }]));
            assert(r.status === 400 && /more in it than it says/.test(r.body.error), JSON.stringify(r.body));
            r = await post('Not Really.zip', rom);
            assert(r.status === 400 && /not a zip/.test(r.body.error), JSON.stringify(r.body));
            r = await post('archive.7z', rom);
            assert(r.status === 400 && /not a \.sfc, \.smc or \.zip file/.test(r.body.error), JSON.stringify(r.body));
            r = await post('Huge.zip', Buffer.alloc(loader.games.MAX_ZIP + 1)).catch((e) => ({ status: 413, body: {} }));
            assert.strictEqual(r.status, 413, 'a zip bigger than is read is cut off');
            assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['First_ Game.sfc', 'Second Game.smc', 'ZIPPED GAME (USA).sfc'], 'the games folder after what was refused');
            // the app is told each game, and each refusal, for its screen
            assert.deepStrictEqual(told.filter((m) => m.event === 'saved').map((m) => m.name), ['Zipped Game (USA).sfc', 'First_ Game.sfc', 'Second Game.smc', 'ZIPPED GAME (USA).sfc']);
            assert(told.some((m) => m.event === 'refused' && m.name === 'Holiday Photos.zip' && /no \.sfc or \.smc file/.test(m.why)) && told.some((m) => m.event === 'refused' && m.name === 'Not A Game.sfc'), JSON.stringify(told.filter((m) => m.event === 'refused')));
        } finally { server.close(); }
    });

    /* ---------- the game that comes with the app (app/games/, built from games/ by games/build.js) ---------- */
    const gamesDir = path.join(ROOT, 'app/games');
    const bundled = (name) => fs.readFileSync(path.join(gamesDir, name));
    await check('games: app/games/ holds the one game written for the app, and nothing else to play', () => {
        assert.deepStrictEqual(fs.readdirSync(gamesDir).filter((f) => /\.(sfc|smc)$/i.test(f)).sort(), BUNDLED);
        BUNDLED.forEach((f) => { const b = fs.readFileSync(path.join(gamesDir, f)), i = romInfo(b); assert(i && i.mapping === 'LoROM' && i.title === 'SNES IDRIVE PAD TEST' && i.chip === 0 && b.length === 131072, f + ': ' + JSON.stringify(i)); });
        // its header's checksum is right (games/build.js signs it)
        const b = fs.readFileSync(path.join(gamesDir, BUNDLED[0]));
        let sum = 0;
        for (let i = 0; i < b.length; i++) sum = (sum + b[i]) & 0xffff;
        assert.strictEqual(b[0x7fde] | (b[0x7fdf] << 8), sum, 'the checksum in the header');
    });
    // where Pad Test shows a button: its light's column and row on the 32 x 28 map (games/src/pad_test.s)
    const SPOT = { UP: [9, 7], DOWN: [9, 9], LEFT: [9, 11], RIGHT: [9, 13], SELECT: [9, 15], START: [9, 17], B: [25, 7], A: [25, 9], Y: [25, 11], X: [25, 13], L: [25, 15], R: [25, 17] };
    const isRed = (c) => c[0] > 200 && c[1] < 60 && c[2] < 60;
    await check('games: Pad Test lights each of the twelve buttons while it is held and no other, counts its presses, and its clock runs', () => {
        const g = new Snes({ wasm: WASM, log });
        g.mod = snes.mod;
        assert(g.load(fs.readFileSync(path.join(gamesDir, 'Pad_Test.sfc'))), 'Pad Test did not load');
        const start = shot(g, 40);
        assert(start.w === 256 && start.h === 224, 'picture ' + start.w + 'x' + start.h);
        const zero = tiles(start, 12, 7, 1);                   // a "0" of a count
        Object.keys(SPOT).forEach((k) => assert(!isRed(middle(start, SPOT[k][0], SPOT[k][1])), k + ' is lit with nothing held'));
        // the four corner marks: the whole picture is the game's
        [[0, 0], [31, 0], [0, 27], [31, 27]].forEach((c) => assert(!tiles(start, c[0], c[1], 1).equals(tiles(start, 5, 0, 1)), 'no mark in the corner ' + c));
        let one = null;
        Object.keys(SPOT).forEach((k) => {
            const held = shot(g, 4, BTN[k]);
            Object.keys(SPOT).forEach((o) => assert.strictEqual(isRed(middle(held, SPOT[o][0], SPOT[o][1])), o === k, 'with ' + k + ' held, ' + o + (o === k ? ' is not lit' : ' is lit')));
            const after = shot(g, 4, 0), at = SPOT[k];
            assert(!isRed(middle(after, at[0], at[1])), k + ' stays lit');
            const digits = tiles(after, at[0] + 3, at[1], 3);
            assert(digits.slice(0, 0).length === 0 && tiles(after, at[0] + 3, at[1], 1).equals(zero) && tiles(after, at[0] + 4, at[1], 1).equals(zero), k + ': its count is not 00x');
            const ones = tiles(after, at[0] + 5, at[1], 1);
            assert(!ones.equals(zero), k + ' was not counted');
            if (one) assert(ones.equals(one), k + ': its count is not 1'); else one = ones;
        });
        // a second press of A is a 2, a held button counts once
        shot(g, 4, BTN.A);
        const twice = shot(g, 30, 0), two = tiles(twice, 30, 9, 1);
        assert(!two.equals(one) && !two.equals(zero), 'A pressed twice is not 2');
        assert(tiles(shot(g, 40, BTN.A), 30, 9, 1).equals(tiles(shot(g, 4, 0), 30, 9, 1)), 'a held button counts on');
        // the clock: TIME mm:ss.t at column 15 of row 20; after 600 more frames ten seconds more
        const t0 = shot(g, 1), secs0 = tiles(t0, 18, 20, 2);
        const t1 = shot(g, 600), secs1 = tiles(t1, 18, 20, 2);
        assert(!secs0.equals(secs1), 'the clock stands');
        assert(tiles(t0, 19, 20, 1).equals(tiles(t1, 19, 20, 1)) && !tiles(t0, 18, 20, 1).equals(tiles(t1, 18, 20, 1)), '600 frames are not ten seconds on its clock');
        // the ball: a sprite in row 23, a pixel a frame
        const xs = [];
        for (let i = 0; i < 3; i++) { const f = shot(g, 1); for (let x = 0; x < 256; x++) { const p = ((23 * 8 + 4) * f.w + x) * 4; if (f.px[p] > 200 && f.px[p + 1] < 60) { xs.push(x); break; } } }
        assert(xs.length === 3 && Math.abs(xs[1] - xs[0]) === 1 && xs[2] - xs[1] === xs[1] - xs[0], 'the ball does not go a pixel a frame: ' + xs);
    });
    await check('games: Pad Test beeps as each second begins on its clock (1000 Hz, a tenth of a second), and is quiet between', () => {
        const g = new Snes({ wasm: WASM, log });
        g.mod = snes.mod;
        assert(g.load(fs.readFileSync(path.join(gamesDir, 'Pad_Test.sfc'))));
        const loud = [];
        let beep = [];
        for (let i = 0; i < 250; i++) {
            g.run();
            const a = g.audio(), h = a ? heard(a.bytes) : { peak: 0 };
            loud.push(h.peak > 1500);
            if (i >= 122 && i <= 125 && a) beep.push(Buffer.from(a.bytes));
        }
        const starts = [];
        loud.forEach((on, i) => { if (on && !loud[i - 1]) starts.push(i); });
        assert.strictEqual(starts.length, 4, 'beeps began in frames ' + starts);
        starts.forEach((s, i) => assert(Math.abs(s - 60 * (i + 1)) <= 3, 'a beep began in frame ' + s));
        assert(starts[1] - starts[0] === 60 && starts[2] - starts[1] === 60, 'the beeps are not 60 frames apart: ' + starts);
        const len = loud.slice(starts[0], starts[0] + 20).filter(Boolean).length;
        assert(len >= 5 && len <= 9, 'a beep lasts ' + len + ' frames');
        assert(!loud.slice(starts[0] + 15, starts[1] - 2).some(Boolean), 'not quiet between two beeps');
        const h = heard(Buffer.concat(beep)), seconds = h.frames / 32040;
        assert(Math.abs(h.cycles / seconds - 1000) < 30, 'the beep is ' + (h.cycles / seconds).toFixed(0) + ' Hz');
    });

    /* ---------- games from a phone: the code on the screen, the loader, the page ---------- */
    await check('phone: a QR code is, module for module, what a reference encoder makes of the same text', () => {
        // (from python-qrcode: byte mode, level L, the mask named; rows from the top, 8 modules a byte)
        const known = [
            ['A', 1, 0, 'fe5bfc13906eb6bb74a5dba2aec10507faafe01b00eff6258411979a22b1844368aa804aabfaddf05fb8bad76dd311aeb22305046feeab80'],
            ['http://172.16.222.97:8493/0123456789abcdef0123', 3, 6, 'fe9e4bfc1334d06e8becbb741ae5dba521aec1167107faaaafe016c100da726a0dea5ce5bacde82828f6b3143d9360f063b56d8d7f61bb1a6125ca6db505c1ceafbfe55fc38bf945cf6036ff006dc463f8f5eb10410910ba933f85d6e88b6e895c270517665fed7aec00'],
            ['m'.repeat(106), 5, 1, 'fea22223fc155555506e955554bb74eeeee5dbaa22222ec155555507faaaaaafe015555500e6e8888f9e46eeeedb7da555542a5bd5555bafb08888b4509eeeedb6cdd55542a3015555ba03e8888b4689eeeedb418d55542a8355555ba5f08888b4746eeeedb69a555542ba215555ba7ac8888b4222eeeedb7e8d55542a52d5555bacf48888fc006eeee477f8d5552ab05d555719ba48889fd5d2eeeea76ead55512b0515555e8fe88888a480'],
        ];
        known.forEach((k) => {
            const q = qr(k[0], { mask: k[2] });
            assert(q.version === k[1] && q.size === 17 + 4 * k[1] && q.modules.length === q.size * q.size, 'version ' + q.version + ' for ' + k[0].slice(0, 20));
            const bytes = Buffer.alloc(Math.ceil(q.modules.length / 8));
            q.modules.forEach((d, i) => { if (d) bytes[i >> 3] |= 0x80 >> (i & 7); });
            assert.strictEqual(bytes.toString('hex'), k[3], 'the code of ' + k[0].slice(0, 30));
        });
        const best = qr('http://172.16.222.97:8494/0123456789abcdef0123/');
        assert(best.version === 3 && best.mask >= 0 && best.mask < 8, 'the page\'s address is a version 3 code');
        assert.throws(() => qr('n'.repeat(107)), /too long/);
    });
    const game = bundled('Pad_Test.sfc');
    const spec0 = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/app.json'), 'utf8'));
    await check('loader: a name is made safe; what is no SNES game is refused', () => {
        const names = { 'Super Game (USA).sfc': 'Super Game (USA).sfc', '../../etc/passwd': null, '../../evil.sfc': 'evil.sfc', 'C:\\roms\\Zelda.SFC': 'Zelda.sfc', '.hidden.sfc': 'hidden.sfc',
            '   .sfc': null, 'game.zip': null, 'game.nes': null, 'Copied Game.SMC': 'Copied Game.smc', 'Other.Smc': 'Other.smc', 'a\u0000b\n.sfc': 'a_b_.sfc', '': null, 'G\u00e4nse & Co [!].sfc': 'G_nse & Co [!].sfc' };
        Object.keys(names).forEach((n) => assert.strictEqual(loader.games.safeName(n), names[n], JSON.stringify(n)));
        assert(loader.games.safeName('x'.repeat(300) + '.sfc').length <= 80);
        assert.strictEqual(loader.games.refuse(game), null);
        assert(/too small/.test(loader.games.refuse(game.slice(0, 5000))) && /not an SNES game/.test(loader.games.refuse(Buffer.alloc(40000, 7))));
        assert(/bigger/.test(loader.games.refuse(Buffer.concat([game.slice(0, 16), Buffer.alloc(loader.games.MAX_GAME)]))));
    });
    await check('loader: a game goes into the games folder whole, under its safe name, and out again', () => {
        const dir = path.join(tmp, 'loader-games');
        const saved = loader.games.save(dir, '../My Game.SFC', game);
        assert.deepStrictEqual(saved, { name: 'My Game.sfc', size: game.length, replaced: false });
        assert(fs.readFileSync(path.join(dir, 'My Game.sfc')).equals(game));
        assert.strictEqual(loader.games.save(dir, 'my game.sfc', game).replaced, true, 'the same name in other letters is the same game');
        assert.deepStrictEqual(fs.readdirSync(dir), ['my game.sfc'], 'one file, and none half written');
        assert.throws(() => loader.games.save(dir, 'notes.txt', game), (e) => e.refused === true);
        assert.throws(() => loader.games.save(dir, 'broken.sfc', Buffer.alloc(40000)), (e) => e.refused === true && /not an SNES game/.test(e.message));
        if (process.platform !== 'win32') {
            // a link someone left under the game's name is replaced, never written through
            const outside = path.join(tmp, 'outside.txt');
            fs.writeFileSync(outside, 'untouched');
            fs.symlinkSync(outside, path.join(dir, 'Trap.sfc'));
            loader.games.save(dir, 'Trap.sfc', game);
            assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'untouched');
            assert(fs.lstatSync(path.join(dir, 'Trap.sfc')).isFile());
        }
        assert.deepStrictEqual(loader.games.list(dir).map((g) => g.name).filter((n) => n !== 'Trap.sfc'), ['my game.sfc']);
        assert(loader.games.remove(dir, 'MY GAME.sfc') && !loader.games.remove(dir, 'my game.sfc') && !loader.games.remove(dir, '../outside.txt'));
    });
    await check('loader: the app\'s user is the number in its folder\'s name, whoever owns the folder; no games folder yet is no games, one that cannot be read is an error', () => {
        const oap = path.join(tmp, 'oap-names'), root = path.join(oap, 'oap_12244');
        [oap, root, path.join(root, 'source'), path.join(root, 'data'), path.join(oap, 'oap_12201'), path.join(oap, 'notes')].forEach((d) => fs.mkdirSync(d));
        assert.strictEqual(loader.games.findApp(oap), null, 'no app yet');
        fs.writeFileSync(path.join(root, 'source', 'package.json'), JSON.stringify({ name: 'clucraft_snes' }));
        const app = loader.games.findApp(oap);
        assert.deepStrictEqual([app.root, app.data, app.games, app.uid], [root, path.join(root, 'data'), path.join(root, 'data', 'roms'), 12244]);
        assert.deepStrictEqual(loader.games.list(app.games), []);
        assert.strictEqual(loader.games.unusable(app.games), null, 'no folder yet, where one can be made');
        assert.strictEqual(loader.games.unusable(path.join(app.games, 'deeper', 'still')), 'ENOENT');
        if (process.platform !== 'win32' && process.getuid() !== 0) {
            fs.mkdirSync(app.games);
            fs.chmodSync(app.games, 0);
            try {
                assert.throws(() => loader.games.list(app.games), (e) => e.code === 'EACCES');
                assert.strictEqual(loader.games.unusable(app.games), 'EACCES');
            } finally { fs.chmodSync(app.games, 0o755); }
        }
        // the page says so to the phone, and to the service for the car's screen, in place of "no games"
        const notAFolder = path.join(root, 'source', 'package.json'), told = [];
        const page = loader.page.createPage({ token: 'a'.repeat(20), port: 1, dir: notAFolder, tell: (m) => told.push(m) });
        const ask = (method, url, body) => new Promise((resolve) => {
            const req = new (require('events'))();
            Object.assign(req, { method, url, headers: {}, destroy() {} });
            page.handle(req, { writeHead(code) { this.code = code; }, end(data) { resolve({ status: this.code, body: JSON.parse(String(data)) }); } });
            if (body) { req.emit('data', body); req.emit('end'); }
        });
        const loud = console.error;
        console.error = () => {};           // (the page tells its journal too)
        return ask('GET', '/' + 'a'.repeat(20) + '/games').then((r) => {
            assert.deepStrictEqual(r, { status: 500, body: { ok: false, error: 'The car cannot read its games folder (ENOTDIR)' } });
            return ask('POST', '/' + 'a'.repeat(20) + '/games?name=A.sfc', game);
        }).then((r) => {
            console.error = loud;
            assert.deepStrictEqual(r, { status: 500, body: { ok: false, error: 'the car could not save it (ENOTDIR)' } });
            assert.deepStrictEqual(told, [{ event: 'refused', name: 'A.sfc', why: 'the car could not save it (ENOTDIR)' }]);
        }, (e) => { console.error = loud; throw e; });
    });
    await check('loader: the page is on the car\'s own Wi-Fi; on a Wi-Fi the car has joined only when the app asks, and that one is first then; never on the car\'s other networks', () => {
        const v4 = (address, internal) => [{ address, family: 'IPv4', internal: !!internal }, { address: 'fe80::1', family: 'IPv6', internal: !!internal }];
        // (as a head unit had them, on its owner's home Wi-Fi: its /sys/class/net and /proc/net/fib_trie)
        const unit = { lo: v4('127.0.0.1', true), 'p2p-wlan0-0': [], socnet0: v4('160.48.199.99'), vlan65: v4('160.48.199.119'), vlan73: v4('160.48.199.161'), wlan0: v4('192.168.1.50'), wlan_bridge: v4('172.16.222.97') };
        const pick = (only, joined, all) => loader.service.carWifi(only, joined, all).map((i) => i.kind + ' ' + i.name + ' ' + i.address);
        const but = (name) => { const o = Object.assign({}, unit); delete o[name]; return o; };
        assert.deepStrictEqual(pick(null, false, unit), ['car wlan_bridge 172.16.222.97']);
        assert.deepStrictEqual(pick(null, true, unit), ['joined wlan0 192.168.1.50', 'car wlan_bridge 172.16.222.97']);
        // it has joined nothing, or has no address there yet
        assert.deepStrictEqual(pick(null, true, but('wlan0')), ['car wlan_bridge 172.16.222.97']);
        assert.deepStrictEqual(pick(null, true, Object.assign({}, unit, { wlan0: v4('169.254.10.7') })), ['car wlan_bridge 172.16.222.97']);
        // it has no Wi-Fi of its own (no hotspot, no CarPlay): the one it joined, when asked, and nothing else
        assert.deepStrictEqual(pick(null, true, but('wlan_bridge')), ['joined wlan0 192.168.1.50']);
        assert.deepStrictEqual(pick(null, false, but('wlan_bridge')), []);
        // an access point of its own under another name, a second Wi-Fi joined, a cable
        assert.deepStrictEqual(pick(null, true, { uap0: v4('192.168.50.1'), wlan1: v4('10.0.0.12'), eth0: v4('10.1.1.1') }), ['joined wlan1 10.0.0.12', 'car uap0 192.168.50.1']);
        // a test's own choice, and the emulator's
        assert.deepStrictEqual(pick(['lo'], false, unit), ['car lo 127.0.0.1']);
        assert.deepStrictEqual(pick(['*'], true, { lo: v4('127.0.0.1', true), eth0: v4('192.168.1.20') }), ['joined eth0 192.168.1.20', 'joined lo 127.0.0.1']);
    });
    await check('loader: the firewall listing is read as the head unit prints it; a rule names one interface, the port and our mark', () => {
        const listing = ['table ip filter { # handle 1', '\tchain INPUT { # handle 1', '\t\ttype filter hook input priority filter; policy drop;',
            '\t\tiifname "wlan_bridge" tcp dport 8470 accept comment "mgu-updater-web" # handle 77',
            '\t\tiifname "wlan_bridge" tcp dport 8494 accept comment "clucraft-snes-loader" # handle 91', '\t\tct state established,related accept # handle 5', '\t}',
            '\tchain OUTPUT { # handle 2', '\t\ttype filter hook output priority filter; policy drop;', '\t}', '\tchain helper { # handle 3', '\t\ttcp dport 22 accept # handle 12', '\t}', '}',
            'table inet mgu_uplink { # handle 4', '\tchain in { # handle 1', '\t\ttype filter hook input priority 10; policy accept;', '\t}', '}'].join('\n');
        assert.deepStrictEqual(loader.nft.chains(listing), [
            { family: 'ip', table: 'filter', chain: 'INPUT', hook: 'input', mine: ['91'] }, { family: 'ip', table: 'filter', chain: 'OUTPUT', hook: 'output', mine: [] },
            { family: 'ip', table: 'filter', chain: 'helper', hook: null, mine: [] }, { family: 'inet', table: 'mgu_uplink', chain: 'in', hook: 'input', mine: [] }]);
        assert.deepStrictEqual(loader.nft.rulesFor('input', ['wlan_bridge', 'x"; drop'], 8494).map((r) => r.join(' ')), ['iifname "wlan_bridge" tcp dport 8494 accept comment "clucraft-snes-loader"']);
        assert.deepStrictEqual(loader.nft.rulesFor('output', ['uap0'], 8494).map((r) => r.join(' ')), ['oifname "uap0" tcp sport 8494 accept comment "clucraft-snes-loader"']);
        assert.deepStrictEqual(loader.nft.rulesFor('forward', ['uap0'], 8494), []);
        assert.strictEqual(loader.nft.rulesFor('input', ['uap0', 'wlan_bridge', 'uap0'], 8494).length, 2, 'an interface with two addresses is named twice: one rule for it');
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (what, fn) => { for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(50); } throw new Error('never: ' + what); };
    if (process.platform === 'win32') console.log('skip loader: the service with a firewall and the app (a head unit runs Linux: these need its kind of sockets and a shell)');
    else {
        // the head unit in small: an app's folder as MainApp lays it out, and a firewall that drops what no rule accepts
        const oap = path.join(tmp, 'oap'), appRoot = path.join(oap, 'oap_12345'), state = path.join(tmp, 'nft.json'), nftProgram = path.join(tmp, 'nft');
        [oap, appRoot, path.join(appRoot, 'source'), path.join(appRoot, 'data'), path.join(oap, 'oap_12201'), path.join(oap, 'oap_12201', 'source')].forEach((d) => fs.mkdirSync(d));
        fs.writeFileSync(path.join(oap, 'oap_12201', 'source', 'package.json'), JSON.stringify({ name: 'mainapp' }));
        const ruleset = () => JSON.parse(fs.readFileSync(state, 'utf8'));
        const rules = (family, table, chain) => ruleset().tables.find((t) => t.family === family && t.name === table).chains.find((c) => c.name === chain).rules.map((r) => r.text);
        const fresh = () => fs.writeFileSync(state, JSON.stringify({ next: 100, tables: [
            { family: 'ip', name: 'filter', chains: [{ name: 'INPUT', hook: 'input', policy: 'drop', rules: [{ text: 'ct state established,related accept', handle: 5 }] }, { name: 'OUTPUT', hook: 'output', policy: 'drop', rules: [] }, { name: 'side', rules: [] }] },
            { family: 'inet', name: 'mgu_uplink', chains: [{ name: 'in', hook: 'input', rules: [{ text: 'iifname "vethuplink" drop', handle: 9 }] }, { name: 'fwd', hook: 'forward', rules: [] }] },
            { family: 'ip6', name: 'filter', chains: [{ name: 'INPUT', hook: 'input', rules: [] }] }] }));
        fs.writeFileSync(nftProgram, '#!/bin/sh\nFAKE_NFT_STATE="' + state + '" exec "' + process.execPath + '" "' + path.join(ROOT, 'test', 'fake-nft.js') + '" "$@"\n');
        fs.chmodSync(nftProgram, 0o755);
        const mark = 'comment "clucraft-snes-loader"';
        await check('loader: the port is opened in every chain packets come in and go out through, once, and closed without a trace', () => {
            fresh();
            let r = loader.nft.open(['wlan_bridge'], 8494, { program: nftProgram });
            assert(r.changed && r.chains === 3 && !r.errors.length, JSON.stringify(r));
            assert.deepStrictEqual(rules('ip', 'filter', 'INPUT'), ['iifname "wlan_bridge" tcp dport 8494 accept ' + mark, 'ct state established,related accept'], 'our rule is first: before what drops');
            assert.deepStrictEqual(rules('ip', 'filter', 'OUTPUT'), ['oifname "wlan_bridge" tcp sport 8494 accept ' + mark]);
            assert.deepStrictEqual(rules('inet', 'mgu_uplink', 'in'), ['iifname "wlan_bridge" tcp dport 8494 accept ' + mark, 'iifname "vethuplink" drop']);
            assert(!rules('ip', 'filter', 'side').length && !rules('inet', 'mgu_uplink', 'fwd').length && !rules('ip6', 'filter', 'INPUT').length, 'a chain that is not on the way got a rule');
            r = loader.nft.open(['wlan_bridge'], 8494, { program: nftProgram, last: r.signature });
            assert(!r.changed && r.chains === 3 && rules('ip', 'filter', 'INPUT').length === 2, 'asked again: rules were added again');
            r = loader.nft.open(['wlan_bridge', 'uap0'], 8494, { program: nftProgram, last: r.signature });
            assert(r.changed && !r.errors.length);
            assert.deepStrictEqual(rules('ip', 'filter', 'INPUT'), ['iifname "wlan_bridge" tcp dport 8494 accept ' + mark, 'iifname "uap0" tcp dport 8494 accept ' + mark, 'ct state established,related accept'], 'a second interface');
            assert.strictEqual(loader.nft.shut({ program: nftProgram }), 6);
            assert.deepStrictEqual([rules('ip', 'filter', 'INPUT'), rules('ip', 'filter', 'OUTPUT'), rules('inet', 'mgu_uplink', 'in')], [['ct state established,related accept'], [], ['iifname "vethuplink" drop']], 'the firewall is not as it was');
            assert.strictEqual(loader.nft.shut({ program: nftProgram }), 0);
            assert.strictEqual(loader.nft.open(['wlan_bridge'], 8494, { program: path.join(tmp, 'no-such-nft') }).errors.length, 1, 'no nft: an error to show, nothing thrown');
        });
        const request = (method, address, body) => new Promise((resolve, reject) => {
            const u = require('url').parse(address);
            const r = http.request({ method, hostname: u.hostname, port: u.port, path: u.path }, (m) => { const parts = []; m.on('data', (d) => parts.push(d)); m.on('end', () => resolve({ status: m.statusCode, type: m.headers['content-type'], body: Buffer.concat(parts).toString() })); });
            r.on('error', reject);
            r.end(body);
        });
        const socket = path.join(tmp, 'loader.sock');
        const said = [];
        const service = loader.service.createService({ listen: socket, oapDir: oap, port: 18493, interfaces: ['lo'], nft: nftProgram, asSelf: true, exit: false, refreshMs: 100, idleMs: 1e9, log: (s) => said.push(s) });
        const phone = new Phone({ socket, log });
        try {
            await check('loader: without the SNES app on the head unit there is no page; without the loader the app says it is missing', async () => {
                phone.open();
                await until('an answer', () => phone.state.step === 'failed');
                assert(/not installed/.test(phone.state.error), phone.state.error);
                phone.close();
                const lost = new Phone({ socket: path.join(tmp, 'no-loader.sock'), log });
                lost.open();
                await until('missing', () => lost.state.step === 'missing');
                lost.close();
                assert.strictEqual(lost.state.step, 'off');
            });
            fs.writeFileSync(path.join(appRoot, 'source', 'package.json'), JSON.stringify({ name: 'clucraft_snes', version: spec0.version }));
            let base = null;
            await check('loader: the app asks, and gets a page on the car Wi-Fi behind an address nobody can guess, its port open in the firewall', async () => {
                fresh();
                phone.open();
                await until('the page', () => phone.state.step === 'open' && phone.state.page.url);
                base = phone.state.page.url;
                assert(/^http:\/\/127\.0\.0\.1:18493\/[0-9a-f]{20}\/$/.test(base), base);
                assert(phone.state.page.nets[0].url === base && phone.state.page.nets.every((n) => n.kind === 'car' && n.name === 'lo'), JSON.stringify(phone.state.page.nets));
                assert.strictEqual(qr(base).version, 3, 'the address fits a small code');
                await until('the rules', () => rules('ip', 'filter', 'INPUT').length === 2);
                assert.deepStrictEqual(rules('ip', 'filter', 'INPUT')[0], 'iifname "lo" tcp dport 18493 accept ' + mark);
                let r = null;
                for (let i = 0; i < 40 && !r; i++) { r = await request('GET', base).catch(() => null); if (!r) await sleep(50); }
                assert(r && r.status === 200 && /^text\/html/.test(r.type) && /Choose games/.test(r.body), 'the page: ' + (r && r.status));
                assert.strictEqual((await request('GET', base.slice(0, -1))).status, 302);
                for (const wrong of ['http://127.0.0.1:18493/', base.replace(/[0-9a-f]\/$/, 'x/'), base.replace(/\/$/, 'ff/'), 'http://127.0.0.1:18493/' + '0'.repeat(20) + '/games']) {
                    assert.strictEqual((await request('GET', wrong)).status, 404, wrong);
                }
            });
            await check('loader: a game sent to the page is in the app\'s games folder and on the app\'s screen; what is no game is not', async () => {
                const roms = path.join(appRoot, 'data', 'roms');
                let r = await request('POST', base + 'games?name=' + encodeURIComponent('../../Sent from a phone (v1).sfc'), game);
                assert.deepStrictEqual([r.status, JSON.parse(r.body)], [200, { ok: true, name: 'Sent from a phone (v1).sfc', size: game.length, replaced: false }]);
                assert(fs.readFileSync(path.join(roms, 'Sent from a phone (v1).sfc')).equals(game));
                r = await request('POST', base + 'games?name=notes.txt', game);
                assert(r.status === 400 && JSON.parse(r.body).ok === false);
                r = await request('POST', base + 'games?name=broken.sfc', Buffer.alloc(40000, 3));
                assert(r.status === 400 && /not an SNES game/.test(JSON.parse(r.body).error));
                r = await request('POST', base + 'games?name=huge.sfc', Buffer.concat([game.slice(0, 16), Buffer.alloc(loader.games.MAX_GAME)])).catch((e) => ({ status: 413, body: e.code }));
                assert.strictEqual(r.status, 413, 'more than the app reads is cut off');
                assert.deepStrictEqual(fs.readdirSync(roms), ['Sent from a phone (v1).sfc'], 'the games folder');
                assert.deepStrictEqual(fs.readdirSync(path.join(appRoot, 'data')), ['roms'], 'nothing beside the games folder');
                assert.deepStrictEqual(JSON.parse((await request('GET', base + 'games')).body), { games: [{ name: 'Sent from a phone (v1).sfc', size: game.length, cover: false }] });
                await until('the app hearing of it', () => (phone.state.page.saved || []).length >= 3);
                const heard = phone.state.page.saved;
                assert(heard[0].name === 'Sent from a phone (v1).sfc' && !heard[0].refused && heard[1].refused && heard[2].refused, JSON.stringify(heard));
                // the app finds it as any game in its folder
                const lib = new Library({ packs: [], dirs: [roms], dataDir: tmp, log });
                assert.deepStrictEqual(lib.scan().map((g) => g.title), ['Sent from a phone']);
                assert.strictEqual((await request('DELETE', base + 'games?name=' + encodeURIComponent('sent from a phone (v1).sfc'))).status, 200);
                assert.deepStrictEqual(fs.readdirSync(roms), []);
            });
            await check('loader: a game\'s cover sent to the page is in the app\'s covers folder, named as its game, and on the game\'s card; what is no cover is not; it goes with its game', async () => {
                const data = path.join(appRoot, 'data'), roms = path.join(data, 'roms'), kept = path.join(data, 'covers');
                const art = png.encode(256, 176, swatch(256, 176, 31)), name = 'Boxed (USA).sfc', at = base + 'covers?name=' + encodeURIComponent(name);
                const post = async (address, body) => { const r = await request('POST', address, body); return [r.status, JSON.parse(r.body)]; };
                // no cover for a game that is not there, and none before its game
                assert.deepStrictEqual(await post(at, art), [400, { ok: false, error: 'no such game in the car' }]);
                assert.strictEqual((await request('GET', at)).status, 404);
                assert.strictEqual((await request('POST', base + 'games?name=' + encodeURIComponent(name), game)).status, 200);
                assert.deepStrictEqual(await post(at, art), [200, { ok: true, name, size: art.length, replaced: false }]);
                assert.deepStrictEqual(fs.readdirSync(kept), ['Boxed (USA).png']);
                assert(fs.readFileSync(path.join(kept, 'Boxed (USA).png')).equals(art));
                let r = await new Promise((resolve, reject) => { http.get(at, (m) => { const parts = []; m.on('data', (d) => parts.push(d)); m.on('end', () => resolve({ status: m.statusCode, type: m.headers['content-type'], body: Buffer.concat(parts) })); }).on('error', reject); });
                assert(r.status === 200 && r.type === 'image/png' && r.body.equals(art), 'the cover as the page shows it: ' + r.status);
                assert.deepStrictEqual(JSON.parse((await request('GET', base + 'games')).body), { games: [{ name, size: game.length, cover: true }] });
                // another one for the same game takes its place, whatever the letters of the name it comes with
                const other = png.encode(120, 256, swatch(120, 256, 32));
                assert.deepStrictEqual(await post(base + 'covers?name=' + encodeURIComponent('../BOXED (usa).SFC'), other), [200, { ok: true, name, size: other.length, replaced: true }]);
                assert.deepStrictEqual(fs.readdirSync(kept), ['Boxed (USA).png'], 'named as the game in the folder is');
                // what is no cover: no PNG, one bigger than a card shows, one of a kind the page does not make, one that is damaged, one too long
                const wide = png.encode(257, 8, swatch(257, 8, 1)), grey = pngOf(8, 8, 0, 8, Array.from({ length: 8 }, () => noise(8, 4)));
                for (const [body, why] of [[Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>' + ' '.repeat(40)), /not a PNG picture/], [Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), noise(400, 1)]), /not a PNG picture/],
                    [wide, /not 256 pixels each way at most/], [grey, /not a PNG of the kind the page makes/], [art.slice(0, art.length - 20), /a damaged picture/], [Buffer.concat([art, Buffer.from('more')]), /a damaged picture/]]) {
                    const got = await post(at, body);
                    assert(got[0] === 400 && got[1].ok === false && why.test(got[1].error), JSON.stringify(got));
                }
                r = await request('POST', at, Buffer.concat([art.slice(0, 33), Buffer.alloc(loader.covers.MAX_COVER)])).catch((e) => ({ status: 413, body: e.code }));
                assert.strictEqual(r.status, 413, 'more than a cover may be is cut off');
                assert.deepStrictEqual(await post(base + 'covers?name=notes.txt', art), [400, { ok: false, error: 'not a game\'s name' }]);
                assert.strictEqual((await request('PUT', at, art)).status, 405);
                assert.deepStrictEqual([fs.readdirSync(kept), fs.readdirSync(data).sort()], [['Boxed (USA).png'], ['covers', 'roms']], 'nothing else was written');
                assert(fs.readFileSync(path.join(kept, 'Boxed (USA).png')).equals(other));
                // the app hears of it with the game: on the car's screen "Added, with its cover"; a second game for which the phone found none says so
                assert.strictEqual((await request('POST', base + 'games?name=Bare.sfc', game)).status, 200);
                assert.deepStrictEqual(await post(base + 'covers?name=Bare.sfc&found=0', null), [200, { ok: true }]);
                // (the loader keeps the last few lines only: these two are among them)
                const mine = () => (phone.state.page.saved || []).filter((g) => (g.name === name || g.name === 'Bare.sfc') && !g.removed);
                await until('the app hearing of them', () => { const s = mine(); return s.length === 2 && s[0].cover === true && s[1].cover === false; });
                const heard = mine();
                assert.deepStrictEqual(heard.map((g) => addpage.told(g).slice(0, 2)), [[name, 'Added, with its cover'], ['Bare.sfc', 'Added. No cover found by its name: pick a picture on the phone']]);
                // the app finds the cover as the game's, and its card shows it
                const lib = new Library({ packs: [], dirs: [roms], dataDir: data, log });
                const found = lib.scan();
                assert.deepStrictEqual(found.map((g) => [g.title, g.cover]), [['Bare', null], ['Boxed', path.join(kept, 'Boxed (USA).png')]]);
                const set = [], shown = new Covers({ dir: kept, setImage: (id, w, h, px) => set.push([id, w, h, px.length]), log });
                shown.id(found[1]);
                await until('its picture', () => set.length === 1);
                assert.deepStrictEqual(set[0], [FIRST, SIDE, SIDE, SIDE * SIDE * 4]);
                // taken out again by itself, and with its game
                assert.deepStrictEqual([(await request('DELETE', at)).status, (await request('DELETE', at)).status, fs.readdirSync(kept)], [200, 404, []]);
                assert.deepStrictEqual(await post(at, art), [200, { ok: true, name, size: art.length, replaced: false }]);
                assert.strictEqual((await request('DELETE', base + 'games?name=' + encodeURIComponent(name))).status, 200);
                assert.deepStrictEqual([fs.readdirSync(kept), fs.readdirSync(roms)], [[], ['Bare.sfc']]);
                assert.strictEqual((await request('DELETE', base + 'games?name=Bare.sfc')).status, 200);
            });
            await check('loader: covers by themselves: a name is its game\'s with .png; the folder holds 16 MB of them and no more; a cover cut short on its way leaves nothing', () => {
                const dir = path.join(tmp, 'cv'), roms = path.join(tmp, 'cv-roms'), art = png.encode(32, 32, swatch(32, 32, 7));
                fs.mkdirSync(roms);
                ['One.sfc', 'Two.smc'].forEach((n) => fs.writeFileSync(path.join(roms, n), game));
                assert.deepStrictEqual([loader.covers.coverName('../x/One.sfc'), loader.covers.coverName('Two (USA).SMC'), loader.covers.coverName('One.png'), loader.covers.coverName('')], ['One.png', 'Two (USA).png', null, null]);
                assert.deepStrictEqual([loader.covers.list(dir), loader.covers.read(dir, 'One.sfc'), loader.covers.remove(dir, 'One.sfc')], [[], null, false], 'no covers folder yet');
                assert.deepStrictEqual(loader.covers.mark(loader.games.list(roms), dir), [{ name: 'One.sfc', size: game.length, cover: false }, { name: 'Two.smc', size: game.length, cover: false }]);
                assert.deepStrictEqual(loader.covers.save(dir, roms, 'One.sfc', art), { name: 'One.sfc', size: art.length, replaced: false });
                assert.deepStrictEqual(loader.covers.mark(loader.games.list(roms), dir).map((g) => g.cover), [true, false]);
                assert(loader.covers.read(dir, 'one.SFC').equals(art));
                // the folder full but for a little: one more does not fit, another for a game that has one does
                fs.writeFileSync(path.join(dir, 'Filler.png'), Buffer.alloc(loader.covers.MAX_FOLDER - art.length - 10));
                assert.throws(() => loader.covers.save(dir, roms, 'Two.smc', art), (e) => e.refused && /no room for more covers/.test(e.message));
                assert.deepStrictEqual(loader.covers.save(dir, roms, 'One.sfc', art).replaced, true);
                fs.unlinkSync(path.join(dir, 'Filler.png'));
                // a link someone left where the cover goes is not written through, and what a cut-short save left is swept
                fs.writeFileSync(path.join(dir, '.Two.png.1.part'), 'half');
                fs.writeFileSync(path.join(tmp, 'elsewhere'), 'untouched');
                fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(dir, 'Two.png'));
                assert.strictEqual(loader.covers.mark(loader.games.list(roms), dir)[1].cover, false, 'a link is no cover');
                loader.covers.save(dir, roms, 'Two.smc', art);
                assert.strictEqual(fs.readFileSync(path.join(tmp, 'elsewhere'), 'utf8'), 'untouched');
                assert(fs.lstatSync(path.join(dir, 'Two.png')).isFile() && fs.readFileSync(path.join(dir, 'Two.png')).equals(art));
                loader.covers.sweep(dir);
                assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['One.png', 'Two.png']);
                assert.deepStrictEqual([loader.covers.remove(dir, 'Two.smc'), fs.readdirSync(dir)], [true, ['One.png']]);
                assert.deepStrictEqual([loader.covers.SIDE, loader.covers.MAX_COVER], [SIDE, require(path.join(ROOT, 'app/covers')).MAX_FILE], 'the loader takes what the app shows, and the app reads what the loader takes');
            });
            await check('loader: the phone\'s page looks covers up at the one place it names, by the game\'s name, and nowhere else; its script is one a phone of any age runs', () => {
                const page = require(path.join(ROOT, 'loader/page'));
                assert.strictEqual(page.ART_HOST, 'https://raw.githubusercontent.com');
                const html = page.HTML, script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
                new Function(script);                                    // (it parses)
                assert(!/%[A-Z]+%/.test(html), 'a word was not filled in: ' + (/%[A-Z]+%/.exec(html) || [])[0]);
                assert(html.indexOf(page.ART_HOST + '/libretro-thumbnails/' + page.WORDS.ART + '/master/Named_Boxarts/') >= 0, 'where a cover is looked up');
                assert.strictEqual(page.WORDS.ART, 'Nintendo_-_Super_Nintendo_Entertainment_System');
                assert.deepStrictEqual((html.match(/https?:\/\/[^\s'"<>)]+/g) || []).filter((u) => u.indexOf(page.ART_HOST + '/libretro-thumbnails/') !== 0), [], 'another address in the page');
                assert(!/=>|\bconst\b|\blet\b|`|\basync\b|\bfetch\(/.test(script), 'the script wants a newer phone than it has to');
                assert(/Find covers by name/.test(html) && /Pick a picture/.test(script) && new RegExp('\\b' + page.WORDS.SIDE + '\\b').test(script));
            });
            await check('loader: when the app leaves the screen the page is gone, and the firewall is as it was', async () => {
                phone.close();
                await until('the rules gone', () => rules('ip', 'filter', 'INPUT').length === 1 && !rules('ip', 'filter', 'OUTPUT').length && rules('inet', 'mgu_uplink', 'in').length === 1);
                await until('the page gone', () => service.status().page.open === false);
                let r = 'answered';
                for (let i = 0; i < 40 && r === 'answered'; i++) { r = await request('GET', base).then(() => 'answered', (e) => e.code); if (r === 'answered') await sleep(50); }
                assert.strictEqual(r, 'ECONNREFUSED', 'the page still answers');
                // and when the app goes without a word (it crashed): the same
                // (this time asked for on a Wi-Fi the head unit has joined, as the app's setting has it: the loader says which kind)
                const gone = new Phone({ socket, log, joined: () => true });
                gone.open();
                await until('a page again', () => gone.state.step === 'open' && rules('ip', 'filter', 'INPUT').length === 2);
                assert.notStrictEqual(gone.state.page.url, base, 'the same address twice');
                assert(gone.state.page.nets.length && gone.state.page.nets.every((n) => n.kind === 'joined'), JSON.stringify(gone.state.page.nets));
                assert(said.some((l) => /page open for .*on a Wi-Fi the head unit has joined too/.test(l)), said.join(' | '));
                gone.conn.destroy();
                gone.wanted = false;
                await until('the rules gone again', () => rules('ip', 'filter', 'INPUT').length === 1);
                assert(said.some((l) => /page closed: the app left/.test(l)), said.join(' | '));
            });
        } finally {
            phone.close();
            service.stop(0);
        }

        // The folders as a car has them (read on one, 2026-11-20): the apps' folder opens to a group the head
        // unit gives its apps' processes, the app's folder belongs to whoever installed it. A page started as the
        // folder's owner, or outside it, answered a game with "the car could not save it (EACCES)" there.
        if (process.getuid() !== 0) console.log('skip loader: the page as the app\'s own user, in an app\'s folder as a head unit has it (as root alone: wsl -u root)');
        else await check('loader: as on a head unit, the page is the app\'s own user and saves a game in a folder that user cannot get to from outside', async () => {
            const door = path.join(tmp, 'door'), root = path.join(door, 'oap_12244'), data = path.join(root, 'data'), roms = path.join(data, 'roms');
            const dir = (d, mode, uid, gid) => { fs.mkdirSync(d); fs.chownSync(d, uid, gid); fs.chmodSync(d, mode); };
            dir(door, 0o770, 8000, 903);
            dir(root, 0o750, 12201, 12244);
            dir(path.join(root, 'source'), 0o750, 12201, 12244);
            dir(data, 0o770, 12201, 12244);
            fs.writeFileSync(path.join(root, 'source', 'package.json'), JSON.stringify({ name: 'clucraft_snes' }));
            const lines = [], at = path.join(tmp, 'door.sock');
            const behind = loader.service.createService({ listen: at, oapDir: door, port: 18494, interfaces: ['lo'], nft: null, exit: false, refreshMs: 100, idleMs: 1e9, log: (s) => lines.push(s) });
            const asker = new Phone({ socket: at, log });
            try {
                asker.open();
                await until('the page', () => asker.state.step === 'open' && asker.state.page.url);
                const url = asker.state.page.url;
                let r = null;
                for (let i = 0; i < 40 && !r; i++) { r = await request('GET', url + 'games').catch(() => null); if (!r) await sleep(50); }
                assert(r, 'the page does not answer: ' + lines.join(' | '));
                assert.deepStrictEqual([r.status, JSON.parse(r.body)], [200, { games: [] }]);
                r = await request('POST', url + 'games?name=Behind.sfc', game);
                assert.strictEqual(r.status, 200, r.body + ' ' + lines.join(' | '));
                // and its cover, in a folder beside the games folder: the app's own user's too
                r = await request('POST', url + 'covers?name=Behind.sfc', png.encode(16, 16, swatch(16, 16, 3)));
                assert.strictEqual(r.status, 200, r.body + ' ' + lines.join(' | '));
                const cst = fs.statSync(path.join(data, 'covers', 'Behind.png')), cfolder = fs.statSync(path.join(data, 'covers'));
                assert.deepStrictEqual([cst.uid, cst.gid, cfolder.uid, cfolder.gid, cst.mode & 0o777], [12244, 12244, 12244, 12244, 0o644], 'whose the cover and its folder are');
                const st = fs.statSync(path.join(roms, 'Behind.sfc')), folder = fs.statSync(roms);
                assert.deepStrictEqual([st.uid, st.gid, folder.uid, folder.gid], [12244, 12244, 12244, 12244], 'whose the game and its folder are');
                assert(fs.readFileSync(path.join(roms, 'Behind.sfc')).equals(game));
                assert.deepStrictEqual(JSON.parse((await request('GET', url + 'games')).body), { games: [{ name: 'Behind.sfc', size: game.length, cover: true }] });
                assert(lines.some((l) => /page open for .*as user 12244/.test(l)) && !lines.some((l) => /cannot use the games folder/.test(l)), lines.join(' | '));
                asker.close();
                await until('the page gone', () => behind.status().page.open === false);
                // a link where the data folder was: root does not walk into what it points at
                fs.renameSync(data, path.join(root, 'elsewhere'));
                fs.symlinkSync(path.join(root, 'elsewhere'), data);
                asker.open();
                await until('an answer', () => asker.state.step === 'failed');
                assert(/no data folder/.test(asker.state.error), asker.state.error);
            } finally {
                asker.close();
                behind.stop(0);
            }
        });
    }

    /* ---------- a USB gamepad, from the program that reads it to the app (a stand-in for that program: test/fake-usbpipe.js) ---------- */
    {
        // (Windows has pipes of this kind of name where other systems have socket files)
        const sock = (name) => (process.platform === 'win32' ? '\\\\.\\pipe\\snes-test-' + process.pid + '-' + name : path.join(tmp, name + '.sock'));
        const padLog = path.join(tmp, 'pad.log'), wrote = () => (fs.existsSync(padLog) ? fs.readFileSync(padLog, 'utf8').split('\n').filter(Boolean) : []);
        // the pad, once switched on: A; let go and left on the D-pad; the stick right with X; Menu; nothing; the
        // Xbox button, which wants an answer; and then it waits to be pulled out
        const does = [report(0x10, 0), report(0, 0x04), report(0x40, 0, 30000, 0), report(0x04, 0), report(0, 0)].map((b) => b.toString('hex')).concat(['07302a02015b', 'pulled']).join(',');
        const dev = { kind: 'gip', node: '/dev/bus/usb/001/004', iface: 0, epIn: 0x82, epOut: 0x02, packet: 64, vid: 0x045e, pid: 0x02ea, name: 'Controller' };
        const padSaid = [], seen = [], own = [];
        let plugged = false;
        const padService = loader.service.createService({ listen: sock('pad'), nft: null, asSelf: true, exit: false, idleMs: 1e9, padScanMs: 40, padFind: () => (plugged ? [dev] : []),
            padPipe: [process.execPath, path.join(ROOT, 'test', 'fake-usbpipe.js'), padLog, does], padEnv: process.env, log: (s) => padSaid.push(s) });
        const pad = new Pad({ socket: sock('pad'), log, onMask: (m) => seen.push(m), onButtons: (b) => own.push(b) });
        try {
            await check('gamepad: the app asks while a game runs; a pad plugged in then is switched on, and its buttons are the SNES pad\'s in the app', async () => {
                pad.start();
                await until('the loader\'s answer', () => padService.status().pad.on === true);
                await sleep(150);
                assert(pad.name === null && !seen.length && !wrote().length, 'no pad is plugged in yet');
                plugged = true;
                await until('its buttons', () => seen.length >= 5);
                // (by where they are: the Xbox pad's A is the SNES pad's B, its X the Y)
                assert.deepStrictEqual(seen, [BTN.B, BTN.LEFT, BTN.RIGHT | BTN.Y, BTN.START, 0]);
                assert.deepStrictEqual(own.slice(0, 5), [PAD.A, PAD.LEFT, PAD.RIGHT | PAD.X, PAD.START, 0], 'the pad\'s own buttons, for the tabs');
                assert.strictEqual(pad.name, 'Controller');
                const log0 = wrote();
                assert.strictEqual(log0[0], 'args /dev/bus/usb/001/004 0 82 2 64', 'what the program is started with');
                assert.deepStrictEqual(log0.slice(1, 5), ['out 0520000100', 'out 0520010f06', 'out 0a200203000114', 'out 062003020100'], 'what switches the pad on');
                await until('the answer to the Xbox button', () => wrote().indexOf('out 01202a09000720020000000000') >= 0);
                await until('the Xbox button in the app', () => own.indexOf(PAD.GUIDE) >= 0);
                assert(wantsOut(own[own.length - 1]) && seen.length === 5, 'the Xbox button is the way out of a game, and no button of the game\'s');
                assert.strictEqual(padService.status().page.open, false, 'a gamepad opens no page and no port');
            });
            await check('gamepad: pulled out, it is gone for the app; plugged in again, it is read again; the game stopping lets go of it', async () => {
                plugged = false;
                fs.writeFileSync(padLog + '.pull', '');
                await until('the pad gone', () => wrote().indexOf('gone') >= 0 && pad.name === null && padService.status().pad.name === null);
                assert(padSaid.some((l) => /gamepad: unplugged/.test(l)), padSaid.join(' | '));
                assert.strictEqual(seen.length, 5, 'buttons from a pad that is gone');
                fs.unlinkSync(padLog + '.pull');
                plugged = true;
                await until('the pad again', () => wrote().filter((l) => /^args /.test(l)).length === 2 && seen.length >= 6);
                assert.strictEqual(seen[5], BTN.B);
                pad.stop();
                assert.strictEqual(seen[seen.length - 1], 0, 'a button held when the game stops is let go');
                await until('the loader letting go', () => padService.status().pad.on === false && wrote().indexOf('end') >= 0);
                const n = seen.length;
                await sleep(200);
                assert.strictEqual(seen.length, n, 'buttons after the game stopped');
            });
            await check('gamepad: read by a program of one\'s own, the whole pad is told whenever anything of it changes, and its buttons as the loader gets them', async () => {
                const log2 = path.join(tmp, 'pad-whole.log'), states = [], bits = [], P = loader.pad.PAD, F = loader.pad.PAD_FULL;
                const st = (buttons, lt, rt, lx, ly, rx, ry) => ({ buttons, lt, rt, lx, ly, rx, ry });
                // a trigger pulled a little, then all the way; the same again; let go, with A and the right stick
                // pressed in and out to the left; all let go
                const steps = [whole(0, 0, 0, 200, 0, 0, 0, 0), whole(0, 0, 0, 1023, 0, 0, 0, 0), whole(0, 0, 0, 1023, 0, 0, 0, 0), whole(0x10, 0x80, 0, 0, 0, 0, -20000, 9), whole(0, 0, 0, 0, 0, 0, 0, 0)]
                    .map((b) => b.toString('hex')).concat(['pulled']).join(',');
                let closed = null;
                const reader = loader.pad.open(dev, { pipe: [process.execPath, path.join(ROOT, 'test', 'fake-usbpipe.js'), log2, steps], env: process.env,
                    onState: (s) => states.push(s), onButtons: (b) => bits.push(b), onClose: (why) => { closed = why; } });
                try {
                    await until('the pad at rest again', () => states.length >= 4);
                    assert.deepStrictEqual(states, [st(0, 0, 200, 0, 0, 0, 0), st(0, 0, 1023, 0, 0, 0, 0), st(P.A | F.RS, 0, 0, 0, 0, -20000, 9), st(0, 0, 0, 0, 0, 0, 0)]);
                    assert.deepStrictEqual(bits, [P.A | F.RS, 0], 'a trigger is no button; a stick pressed in is told, as the loader tells the SNES app');
                } finally { reader.close(); }
                await until('the program let go of', () => fs.existsSync(log2) && fs.readFileSync(log2, 'utf8').split('\n').indexOf('end') >= 0);
                assert.strictEqual(closed, null, 'let go of by its reader, it does not say it ended');
            });
            await check('gamepad: a program that cannot read the pad is not started over and over; a loader from before gamepads is asked once', async () => {
                const said = [];
                const broken = loader.service.createService({ listen: sock('pad-broken'), nft: null, asSelf: true, exit: false, idleMs: 1e9, padScanMs: 20, padFind: () => [dev],
                    padPipe: [process.execPath, '-e', 'console.error("snes-usbpipe: interface 0 of /dev/bus/usb/001/004: permission denied"); process.exit(2)'], padEnv: process.env, log: (s) => said.push(s) });
                const p = new Pad({ socket: sock('pad-broken'), log, onMask: (m) => seen.push(m) });
                try {
                    p.start();
                    await until('giving up', () => p.given === true);
                    assert(/cannot be read.*permission denied/.test(p.said), p.said);
                    const tries = said.filter((l) => /Controller \(045e:02ea\)/.test(l)).length;
                    await sleep(200);
                    assert.strictEqual(said.filter((l) => /Controller \(045e:02ea\)/.test(l)).length, tries, 'started again after giving up');
                    assert(tries >= 2 && tries <= 5, tries + ' tries');
                } finally { p.stop(); broken.stop(0); }
                let asked = 0;
                const old = net.createServer((c) => { asked++; c.on('error', () => {}); c.on('data', () => c.write('{"ok":false,"error":"unknown: pad"}\n')); });
                await new Promise((r) => old.listen(sock('pad-old'), r));
                const q = new Pad({ socket: sock('pad-old'), log });
                try {
                    q.start();
                    await until('its answer', () => q.given === true);
                    await sleep(150);
                    assert.strictEqual(asked, 1);
                } finally { q.stop(); old.close(); }
            });
        } finally {
            pad.stop();
            padService.stop(0);
        }
    }

    /* ---------- a game's sound: the app, the loader, the program that plays it, and the car's speakers ---------- */
    {
        const sock = (name) => (process.platform === 'win32' ? '\\\\.\\pipe\\snes-test-' + process.pid + '-' + name : path.join(tmp, name + '.sock'));
        const soundLog = path.join(tmp, 'sound.log'), wrote = () => (fs.existsSync(soundLog) ? fs.readFileSync(soundLog, 'utf8').split('\n').filter(Boolean) : []);
        const pcm = () => (fs.existsSync(soundLog + '.pcm') ? fs.readFileSync(soundLog + '.pcm') : Buffer.alloc(0));
        const said = [];
        const service = loader.service.createService({ listen: sock('sound'), nft: null, asSelf: true, exit: false, idleMs: 1e9,
            soundPipe: [process.execPath, path.join(ROOT, 'test', 'fake-sound.js'), soundLog], soundEnv: process.env, soundAgainMs: 30, log: (s) => said.push(s) });
        const states = [];
        const sound = new Sound({ socket: sock('sound'), log, onChange: (s) => states.push(s.step + (s.player ? ' ' + s.player : '')) });
        try {
            await check('sound: the app asks while a game runs; what it sends then reaches the program that plays it, whole and in order, and what that program says comes back', async () => {
                assert.strictEqual(sound.write(Buffer.alloc(400, 1)), false, 'sound taken before anybody asked for it');
                sound.start(48000);
                await until('the loader\'s yes', () => sound.ready);
                assert.strictEqual(service.status().sound.on, true);
                const sent = [];
                for (let i = 0; i < 20; i++) {
                    const b = Buffer.alloc(3196, i + 1); b.writeUInt32LE(i, 0); sent.push(b); assert(sound.write(b), 'part ' + i + ' not sent'); await sleep(5);
                    // (the stand-in says it waits with the first sound it gets: the second part goes once it has said so)
                    if (!i) await until('the program waiting for the speakers', () => states.indexOf('on waiting') >= 0);
                }
                const all = Buffer.concat(sent);
                await until('all of it', () => pcm().length >= all.length);
                assert(pcm().equals(all), 'what was played is not what was sent');
                await until('playing', () => sound.state.player === 'playing');
                assert.deepStrictEqual(wrote()[0], 'args ' + loader.sound.DEVICE + ' 48000', 'what the program is started with');
                assert(states.indexOf('on waiting') >= 0 && states[states.length - 1] === 'on playing', states.join(' | '));
                assert(said.some((l) => /sound: the app sends a game's, 48000 samples a second/.test(l)) && said.some((l) => l === 'sound: playing'), said.join(' | '));
                assert.strictEqual(service.status().page.open, false, 'a sound opens no page and no port');
                // the lines of other connections are still lines
                const other = new Phone({ socket: sock('sound'), log });
                other.open();
                await until('an answer to another connection', () => other.state.step !== 'off' && other.state.step !== 'asking');
                other.close();
            });
            await check('sound: when the game stops the program\'s input ends and it goes; asked again, it plays again; far too much at once is not sent', async () => {
                sound.stop();
                await until('the program gone', () => wrote().indexOf('end') >= 0 && service.status().sound.on === false);
                assert.strictEqual(sound.state.step, 'off');
                assert(said.some((l) => /sound: no longer played: the app left/.test(l)), said.join(' | '));
                sound.start(44100);
                await until('the loader\'s yes again', () => sound.ready && wrote().filter((l) => /^args/.test(l)).length === 2);
                assert.strictEqual(wrote().filter((l) => /^args/.test(l))[1], 'args ' + loader.sound.DEVICE + ' 44100');
                let refused = 0;
                for (let i = 0; i < 64; i++) if (!sound.write(Buffer.alloc(65536))) refused++;      // 4 MiB in one go: 20 s of sound
                assert(refused > 0, 'everything was taken: the sound would run late');
                sound.stop();
            });
            await check('sound: a program that cannot play is not started over and over, and the app is told why; without one, or with a loader from before, the app is told once', async () => {
                const log2 = [];
                const broken = loader.service.createService({ listen: sock('sound-broken'), nft: null, asSelf: true, exit: false, idleMs: 1e9, soundAgainMs: 20, log: (s) => log2.push(s),
                    soundPipe: [process.execPath, '-e', 'console.log(JSON.stringify({ ev: "error", error: "dlopen libasound.so.2: no such file" })); process.exit(3)'], soundEnv: process.env });
                const s = new Sound({ socket: sock('sound-broken'), log });
                try {
                    s.start(48000);
                    await until('giving up', () => s.state.player === 'error');
                    assert(/libasound/.test(s.state.error), s.state.error);
                    assert(log2.some((l) => /not tried again/.test(l)), log2.join(' | '));
                } finally { s.stop(); broken.stop(0); }
                const none = loader.service.createService({ listen: sock('sound-none'), nft: null, asSelf: true, exit: false, idleMs: 1e9, soundPipe: null, log: () => {} });
                const t = new Sound({ socket: sock('sound-none'), log });
                try {
                    t.start(48000);
                    await until('its answer', () => t.given === true);
                    assert(t.state.step === 'failed' && /No sound on this computer/.test(t.state.error), JSON.stringify(t.state));
                    assert.strictEqual(t.write(Buffer.alloc(64)), false);
                } finally { t.stop(); none.stop(0); }
                let asked = 0;
                const old = net.createServer((c) => { asked++; c.on('error', () => {}); c.on('data', () => c.write('{"ok":false,"error":"unknown: sound"}\n')); });
                await new Promise((r) => old.listen(sock('sound-old'), r));
                const q = new Sound({ socket: sock('sound-old'), log });
                try {
                    q.start(48000);
                    await until('its answer', () => q.given === true);
                    await sleep(150);
                    assert(asked === 1 && /update it in the MGU Store/.test(q.state.error), asked + ' ' + q.state.error);
                } finally { q.stop(); old.close(); }
            });
        } finally {
            sound.stop();
            service.stop(0);
        }
        await check('sound: the program that plays runs as nobody in the head unit\'s sound group, by the head unit\'s own numbers; without that group there is no sound', () => {
            const etc = path.join(tmp, 'etc');
            fs.mkdirSync(etc);
            fs.writeFileSync(path.join(etc, 'passwd'), 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/sbin/nologin\n');
            fs.writeFileSync(path.join(etc, 'group'), 'root:x:0:\nmgu_usb:x:912:\nmgu_alsa:x:905:ent_audiomanager,nobody\n');
            assert.deepStrictEqual(loader.sound.ids(etc), { uid: 65534, gid: 905 });
            fs.writeFileSync(path.join(etc, 'group'), 'root:x:0:\nmgu_alsa_x:x:906:\n');
            assert.throws(() => loader.sound.ids(etc), /no group "mgu_alsa"/);
            assert.throws(() => loader.sound.ids(path.join(tmp, 'no-etc')), /no user "nobody"/);
        });
        await check('sound: the car\'s speakers are asked for as other apps ask: source 287 made available and connected to the front speakers, and only this app\'s connection ended', async () => {
            const calls = [], list = [{ mainConnectionID: 7, sourceID: 12, sinkID: 1024 }];
            let next = 40;
            const signals = {
                proxy: async (iface) => ({ iface }),
                call: async (p, method, args) => {
                    calls.push(method + ' ' + JSON.stringify(args));
                    if (method === 'getListMainConnections') return { listConnections: list.slice() };
                    if (method === 'connect') { list.push({ mainConnectionID: ++next, sourceID: args.sourceID, sinkID: args.sinkID }); return { amError: 'E_OK', mainConnectionID: next }; }
                    if (method === 'disconnect') { const i = list.findIndex((c) => c.mainConnectionID === args.mainConnectionID); if (i >= 0) list.splice(i, 1); return { amError: 'E_OK' }; }
                    return {};
                },
            };
            const file = path.join(tmp, 'speakers.json');
            const audio = createCarAudio(signals, log, file, { retryMs: 20 });
            audio.want(true);
            await until('connected', () => audio.state().connected);
            assert.deepStrictEqual(calls.filter((c) => !/^getList/.test(c)), [
                'hookSourceAvailablityStatusChange {"sourceID":287,"availability":{"availability":"A_AVAILABLE","availabilityReason":0}}',
                'connect {"sourceID":287,"sinkID":1024}']);
            assert.deepStrictEqual(list.map((c) => c.mainConnectionID), [7, 41]);
            audio.want(true);                                       // (asked again and again: nothing more)
            await sleep(60);
            assert.strictEqual(calls.filter((c) => /^connect/.test(c)).length, 1);
            calls.length = 0;
            audio.want(false);
            await until('hung up', () => !audio.state().connected);
            assert.deepStrictEqual(calls.filter((c) => !/^getList/.test(c)), ['disconnect {"mainConnectionID":41}',
                'hookSourceAvailablityStatusChange {"sourceID":287,"availability":{"availability":"A_UNAVAILABLE","availabilityReason":0}}']);
            assert.deepStrictEqual(list.map((c) => c.mainConnectionID), [7], 'another source\'s connection was touched');
            assert(!fs.existsSync(file), 'the connection\'s number is kept though it is gone');
        });
        // the program itself, where it can run: Linux for the head unit's processor. Its loader is where the head
        // unit has it, which is not where a PC's Linux has it, so it is started through the PC's.
        const ld = '/lib64/ld-linux-x86-64.so.2', player = path.join(ROOT, 'loader', 'snes-sound');
        if (process.platform !== 'linux' || process.arch !== 'x64' || !fs.existsSync(ld)) console.log('skip sound: the program that plays it, loader/snes-sound, run on a tone (it is a Linux program for x86-64)');
        else {
            const run = (args, env, feed) => new Promise((resolve) => {
                const { spawn } = require('child_process');
                const c = spawn(ld, [player].concat(args), { env: Object.assign({}, process.env, env), stdio: ['pipe', 'pipe', 'pipe'] });
                let out = '';
                c.stdout.on('data', (d) => { out += d; });
                c.stdin.on('error', () => {});
                c.on('exit', (code) => resolve({ code, events: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)) }));
                feed(c.stdin);
            });
            /** seconds of a note at rate, handed over as a game hands its sound over: in pieces, as much as the clock says is due */
            const note = (stdin, rate, hz, seconds) => new Promise((done) => {
                const t0 = Date.now(), total = Math.round(seconds * rate);
                let n = 0;
                const t = setInterval(() => {
                    const due = Math.min(total, Math.round((Date.now() - t0) * rate / 1000)) - n;
                    if (due > 0) {
                        const b = Buffer.alloc(due * 4);
                        for (let k = 0; k < due; k++, n++) { const v = Math.round(9000 * Math.sin(2 * Math.PI * hz * n / rate)); b.writeInt16LE(v, k * 4); b.writeInt16LE(-v, k * 4 + 2); }
                        stdin.write(b);
                    }
                    if (n >= total) { clearInterval(t); setTimeout(() => { stdin.end(); done(); }, 150); }
                }, 8);
            });
            await check('sound: the program plays a note at the device\'s 48000 samples a second as the note it is, from an SNES core\'s 32040 a second, and from 48000 and 44100, and ends with its input', async () => {
                for (const rate of [32040, 48000, 44100]) {
                    const file = path.join(tmp, 'played-' + rate + '.raw');
                    // (as root, as this suite also runs, it plays only when told that it may: the loader never tells it)
                    const r = await run(['a-device', String(rate)], { SNES_SOUND_OUT: 'file:' + file, SNES_SOUND_AS_ROOT: '1' }, (stdin) => note(stdin, rate, 440, 1.5));
                    assert.strictEqual(r.code, 0, JSON.stringify(r.events));
                    assert(r.events.some((e) => e.ev === 'open' && e.device === 'a-device' && e.rate === rate) && r.events.some((e) => e.ev === 'playing'), JSON.stringify(r.events));
                    const b = fs.readFileSync(file), h = heard(b);
                    // (what is not silence: the note starts once 40 ms of it wait, and silence follows it until the input ends)
                    let first = 0, end = h.frames;
                    while (first < h.frames && Math.abs(b.readInt16LE(first * 4)) < 200) first++;
                    while (end > first && Math.abs(b.readInt16LE((end - 1) * 4)) < 200) end--;
                    const loud = heard(b.slice(first * 4, end * 4)), seconds = loud.frames / 48000;
                    assert(seconds > 1.2 && seconds < 1.7, rate + ': ' + seconds.toFixed(2) + ' s of the note');
                    assert(Math.abs(loud.cycles / seconds - 440) < 6, rate + ': ' + (loud.cycles / seconds).toFixed(1) + ' Hz');
                    assert(loud.peak > 8000 && loud.peak <= 9001, rate + ': peak ' + loud.peak);
                    for (let i = first; i < h.frames; i += 97) assert(Math.abs(b.readInt16LE(i * 4) + b.readInt16LE(i * 4 + 2)) <= 2, 'left and right are not what was sent');
                }
            });
            await check('sound: the program reaches the C library\'s own loader of libraries (it has no sound library on a PC, and says so), and does not run as root', async () => {
                const r = await run(['plug:smartx:CarLifeMedia_CF_48_STEREO', '48000'], { SNES_SOUND_OUT: '' }, (stdin) => stdin.end());
                if (process.getuid() === 0) assert(r.code === 2 && /not as root/.test(r.events[0].error), JSON.stringify(r));
                else if (r.events.some((e) => e.ev === 'open')) console.log('     (this PC has a sound library and that device: played to it)');
                else assert(r.events.length >= 1 && /libasound\.so\.2|snd_pcm_open/.test(r.events[0].error), JSON.stringify(r));
            });
        }
    }

    /* ---------- the MGU Store: mgu-repo.json and store/ (the Store's docs/PUBLISHING.md, "Repo tree") ---------- */
    const json = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    const SEMVER = /^\d+\.\d+\.\d+$/, relPath = (p) => typeof p === 'string' && !!p && !path.isAbsolute(p) && p.split('/').indexOf('..') < 0;
    const spec = json('app/app.json');
    let entry = null, output = null, members = [];
    await check('store: mgu-repo.json lists the app with a build script and a committed output', () => {
        const repo = json('mgu-repo.json');
        assert(repo.schema === 1 && Array.isArray(repo.components) && repo.components.length === 1, 'schema 1 with one component');
        entry = repo.components[0];
        assert.strictEqual(entry.id, spec.id);
        assert(/^[a-z0-9]+_[a-z0-9_]+$/.test(entry.id), 'the id has a prefix of its own: ' + entry.id);
        assert(entry.kind === 'app' && relPath(entry.path), 'kind app and a path in the repository');
        const b = entry.build;
        assert(b && relPath(b.node) && b.python === undefined && fs.existsSync(path.join(ROOT, b.node)), 'build.node names a script in the repository');
        assert(Array.isArray(b.args) && b.args.every((a) => typeof a === 'string') && !b.network && !b.sdk, 'args are strings; no network, no SDK folder');
        // (with "shared", an install downloads the app's folder, these and the script, not the whole repository)
        assert(Array.isArray(b.shared) && b.shared.length && b.shared.every((f) => relPath(f) && fs.existsSync(path.join(ROOT, f))), 'build.shared names files in the repository');
        assert(Array.isArray(entry.mguHmi) && entry.mguHmi.length && entry.mguHmi.every((h) => h === 'ID7' || h === 'ID8'), 'mguHmi');
        assert(Array.isArray(entry.needs) && entry.needs.every((n) => /^[a-z][a-z0-9-]*$/.test(n)), 'needs: capabilities');
        assert(Object.keys(entry.requires).every((k) => k !== entry.id && SEMVER.test(entry.requires[k])), 'requires: ids to x.y.z versions');
    });
    await check('store: store/app.json is this version of the app, with a title, a description and an icon', () => {
        const m = json(path.join(entry.path, 'app.json'));
        assert.strictEqual(m.id, entry.id);
        assert.strictEqual(m.version, spec.version, 'store/ is version ' + m.version + ', app/app.json ' + spec.version + ': run "npm run build:store"');
        assert(SEMVER.test(m.version) && m.title === spec.title && m.description === spec.description && m.description.length > 20);
        const icon = fs.readFileSync(path.join(ROOT, entry.path, 'icon.png'));
        assert(icon.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && icon.length <= 128 << 10, 'icon.png: a PNG of at most 128 KiB');
        assert(icon.readUInt32BE(16) === 140 && icon.readUInt32BE(20) === 140, 'icon.png is 140 x 140');
        assert(icon.equals(fs.readFileSync(path.join(ROOT, 'app/icon.png'))), 'it is the app\'s own icon');
        const fill = (t) => t.replace(/\{id\}/g, entry.id).replace(/\{version\}/g, m.version).replace(/\{dir\}/g, entry.path);
        output = fill(entry.build.output);
        assert(relPath(output) && fs.existsSync(path.join(ROOT, output)), 'the build\'s output ' + output + ' is in the repository');
        assert.deepStrictEqual(fs.readdirSync(path.join(ROOT, entry.path)).filter((f) => /\.tgz$/.test(f)), [path.basename(output)], 'one package in store/');
    });
    await check('store: the package is an OAP package of that id and version, without an SDK and without games of anyone\'s', () => {
        members = unpack(fs.readFileSync(path.join(ROOT, output)));
        assert(members.length > 50 && members.every((m) => m.name.indexOf('package/') === 0 && m.name.indexOf('..') < 0), 'its files are under package/');
        const bad = members.filter((m) => /node_modules|oap-sdk\/|roms\.pack$|\.(sfc|smc)$/i.test(m.name)).map((m) => m.name);
        assert(!bad.length, 'must not be published: ' + bad.join(' '));
        const pkg = JSON.parse(members.find((m) => m.name === 'package/package.json').data.toString());
        assert(pkg.name === entry.id && pkg.version === spec.version && pkg.main === 'javascript/app.js', pkg.name + '@' + pkg.version);
        assert.deepStrictEqual(pkg.mguHmi, entry.mguHmi);
        // its licence is not one with a short name: it points at NOTICE, and carries both licences' texts
        assert.strictEqual(pkg.license, 'SEE LICENSE IN javascript/NOTICE');
        const text = (n) => members.find((m) => m.name === 'package/javascript/' + n).data.toString().replace(/\r\n/g, '\n');
        const norm = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
        assert(/NON-COMMERCIAL USE ONLY/.test(text('NOTICE')) && /snes9x2005/.test(text('NOTICE')), 'NOTICE does not say what the package may be used for');
        assert(text('LICENSE').indexOf(norm('LICENSE')) >= 0, 'this project\'s licence is not in the package\'s LICENSE');
        assert(text('LICENSE').indexOf(norm('vendor/snes9x2005/copyright')) >= 0, 'the emulator core\'s own licence file is not in the package\'s LICENSE, whole');
        assert(/for non-commercial purposes/.test(text('LICENSE')) && norm('LICENSE.snes9x2005') === norm('vendor/snes9x2005/copyright'), 'the core\'s licence at the repository\'s top is not the core\'s');
        assert.strictEqual(spawnSync(process.execPath, [path.join(ROOT, 'tools/licenses.js'), '--check']).status, 0, 'app/LICENSE or app/NOTICE is not what tools/licenses.js writes');
        ['package/rhmiData/application.json', 'package/manifest.json', 'package/permissions.json', 'package/javascript/kit/mgu.js'].forEach((n) => assert(members.some((m) => m.name === n), n + ' is missing'));
        // the head unit generates the oap-sdk module for a package whose javascript asks for it and ships none
        assert(/require\(['"]oap-sdk['"]\)/.test(members.find((m) => m.name === 'package/javascript/kit/mgu.js').data.toString()));
    });
    await check('store: the package holds this app/ (else: npm run build:store)', () => {
        const inPkg = (n) => { const m = members.find((x) => x.name === 'package/javascript/' + n); assert(m, n + ' is not in the package'); return m.data; };
        [['app.js', 'main.js'], ['controls.js'], ['library.js'], ['unzip.js'], ['picture.js'], ['snes-core.js'], ['phone.js'], ['pad.js'], ['qr.js'], ['tabs.js'], ['covers.js'], ['png.js'], ['cards.js'], ['addpage.js'], ['sound.js'], ['caraudio.js'], ['snes.wasm'], ['snes-plus.wasm'], ['LICENSE'], ['NOTICE']].forEach((q) => {
            assert(inPkg(q[0]).equals(fs.readFileSync(path.join(ROOT, 'app', q[1] || q[0]))), 'app/' + (q[1] || q[0]) + ' changed since the package was built');
        });
        // the game in it: the app's own, as it is in app/games/
        const packed = path.join(tmp, 'store-games.pack');
        fs.writeFileSync(packed, inPkg('games.pack'));
        const pack = openPack(packed);
        assert(pack, 'games.pack is no data pack');
        assert.deepStrictEqual(pack.names.slice().sort(), BUNDLED, 'the games in the package');
        BUNDLED.forEach((n) => assert(pack.read(n).equals(bundled(n)), 'app/games/' + n + ' changed since the package was built'));
        const rt = JSON.parse(inPkg('kit/app-spec.json').toString());
        ['id', 'title', 'version', 'screens', 'settings', 'config'].forEach((k) => assert.deepStrictEqual(rt[k], spec[k], 'app/app.json "' + k + '" changed since the package was built'));
    });
    await check('store: the SNES game loader is listed as a tool the Store can pack: its files and units are there, its hooks among them', () => {
        const repo = json('mgu-repo.json');
        assert(Array.isArray(repo.tools) && repo.tools.length === 1, 'one tool');
        const tool = repo.tools[0], c = json(path.join(tool.path, 'component.json'));
        assert(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(tool.id) && tool.id !== spec.id && relPath(tool.path) && tool.build === undefined, 'its entry');
        assert(c.id === tool.id && c.kind === 'tool' && SEMVER.test(c.version) && c.build === undefined, 'component.json names ' + tool.id + ', a tool with a version and no build step');
        assert.strictEqual(c.version, loader.service.VERSION, 'the service says another version than component.json');
        assert(tool.optional === true && tool.uninstallable === true && Array.isArray(tool.mguHmi), 'optional, removable, for named head units');
        assert(Object.keys(c.requires).every((k) => k !== c.id && SEMVER.test(c.requires[k])) && c.requires['mgu-deploy'], 'requires the deploy tool its "deactivate" needs');
        const inFolder = (rel) => relPath(rel) && fs.existsSync(path.join(ROOT, tool.path, rel));
        c.files.forEach((f) => assert(relPath(f.path) && /^[0-7]{3,4}$/.test(f.mode) && inFolder(f.from || f.path), 'file ' + JSON.stringify(f)));
        c.units.forEach((u) => assert(/^[A-Za-z0-9@_.-]+\.(service|socket)$/.test(u.name) && inFolder(u.from || u.name), 'unit ' + JSON.stringify(u)));
        const paths = c.files.map((f) => f.path), units = c.units.map((u) => u.name);
        // every .js the service loads is installed with it
        fs.readdirSync(path.join(ROOT, tool.path)).filter((f) => /\.js$/.test(f)).forEach((f) => assert(paths.indexOf(f) >= 0, f + ' is not among the files'));
        assert(paths.indexOf(c.check[0]) >= 0 && c.deactivate[0] === 'node' && paths.indexOf(c.deactivate[1]) >= 0, 'check and deactivate are files of the tool');
        c.enable.forEach((e) => assert(units.indexOf(e.unit) >= 0, 'enabled: ' + e.unit));
        c.restart.forEach((u) => assert(units.indexOf(u) >= 0, 'restarted: ' + u));
        assert(c.recmgr.every((n) => /^[A-Za-z0-9:._+@-]+$/.test(n)));
        // the units run what the Store installs, where it installs it
        const unitText = (n) => fs.readFileSync(path.join(ROOT, tool.path, c.units.find((u) => u.name === n).from), 'utf8');
        const svc = unitText(tool.id + '.service'), sock = unitText(tool.id + '.socket');
        ['service.js', 'cleanup.js'].forEach((f) => assert(svc.indexOf('/var/opt/' + tool.id + '/current/' + f) >= 0, 'the service unit runs ' + f));
        assert(/^LimitCORE=1$/m.test(svc) && !/^WantedBy=/m.test(svc), 'the service: no core files, and not started at boot');
        assert(sock.indexOf('ListenStream=' + require(path.join(ROOT, 'app/phone')).SOCKET) >= 0 && /^SocketMode=0600$/m.test(sock), 'the socket is the one the app asks at, root\'s alone until sockgroup.js opens it to the app');
        assert.strictEqual(spec.config.loaderSocket, require(path.join(ROOT, 'app/phone')).SOCKET);
        assert.strictEqual(require(path.join(ROOT, 'loader/games')).APP, spec.id, 'the loader looks for another app');
        // the program that reads a gamepad: for the head unit's processor, needing no library of the head unit's
        // (tools/build-usbpipe.js builds it from loader/src/snes-usbpipe/main.go)
        // the program that plays a game's sound: for the head unit's processor, started by the head unit's own
        // loader of programs and asking for no version of a C library function (tools/build-sound.js builds it so)
        const asks = require(path.join(ROOT, 'tools/build-sound')).asks(path.join(ROOT, tool.path, 'snes-sound'));
        assert(c.files.some((f) => f.path === 'snes-sound' && f.mode === '0755') && c.files.some((f) => f.path === 'sound.js'), 'snes-sound and sound.js are installed');
        assert.deepStrictEqual([asks.loader, asks.versions], ['/lib/ld-linux-x86-64.so.2', []], 'snes-sound: build it with tools/build-sound.js');
        assert(asks.needs.every((n) => ['libc.so.6', 'libdl.so.2', 'libpthread.so.0'].indexOf(n) >= 0), 'snes-sound needs ' + asks.needs.join(', '));
        const pipe = fs.readFileSync(path.join(ROOT, tool.path, 'snes-usbpipe'));
        assert(c.files.some((f) => f.path === 'snes-usbpipe' && f.mode === '0755'), 'snes-usbpipe is installed as a program');
        assert(pipe.slice(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && pipe[4] === 2 && pipe[5] === 1 && pipe.readUInt16LE(16) === 2 && pipe.readUInt16LE(18) === 0x3e, 'snes-usbpipe is a 64-bit x86 Linux program');
        const heads = pipe.readUInt32LE(32), headSize = pipe.readUInt16LE(54), headCount = pipe.readUInt16LE(56);   // (the program headers; none names a loader for libraries: type 3)
        for (let i = 0; i < headCount; i++) assert.notStrictEqual(pipe.readUInt32LE(heads + i * headSize), 3, 'snes-usbpipe needs libraries: build it with tools/build-usbpipe.js');
    });
    await check('store: the on-unit build passes with only the files an install downloads, and says what is wrong without the package', () => {
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'snes-store-'));
        const put = (rel) => {
            const from = path.join(ROOT, rel), to = path.join(copy, rel);
            if (fs.statSync(from).isDirectory()) { fs.mkdirSync(to); fs.readdirSync(from).forEach((f) => put(rel + '/' + f)); return; }
            rel.split('/').slice(0, -1).reduce((d, part) => { const n = path.join(d, part); if (!fs.existsSync(n)) fs.mkdirSync(n); return n; }, copy);
            fs.writeFileSync(to, fs.readFileSync(from));
        };
        [entry.path].concat(entry.build.shared, [entry.build.node]).forEach(put);
        const args = entry.build.args.map((a) => a.replace(/\{id\}/g, entry.id).replace(/\{version\}/g, spec.version).replace(/\{dir\}/g, entry.path));
        const run = () => spawnSync(process.execPath, [entry.build.node].concat(args), { cwd: copy, encoding: 'utf8' });
        let r = run();
        assert(r.status === 0 && fs.statSync(path.join(copy, output)).isFile(), 'the build failed: ' + r.stdout + r.stderr);
        fs.unlinkSync(path.join(copy, output));
        r = run();
        assert(r.status === 1 && /build:store/.test(r.stderr), 'no clear failure without the package: ' + r.status + ' ' + r.stderr);
    });
    await check('app: one drawn screen, the game\'s, and every picture goes to it (the GPU renderer shows an app\'s first drawn screen only; a car\'s HMI took no picture for a second); a menu of four rows before it', () => {
        assert.deepStrictEqual(spec.screens.filter((s) => s.kind === 'canvas').map((s) => s.name), ['GAME']);
        const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
        const to = (main.match(/ui\.image\('[A-Z_]+'/g) || []).filter((v, i, all) => all.indexOf(v) === i);
        assert.deepStrictEqual(to, ['ui.image(\'GAME_GFX\''], 'a picture for another screen');
        assert(!/ui\.open\('(?!MAIN'|GAME'|SETTINGS')/.test(main), 'a screen opened that is not the menu, the game\'s, or the HMI\'s own of the settings');
        assert.deepStrictEqual(spec.screens[0].items.map((it) => it[1]), ['BTN_PLAY', 'BTN_GAMES', 'BTN_ADD', 'BTN_SET', 'MENU_INFO'], 'the menu\'s rows');
        assert(spec.screens[0].settings !== true && spec.settings.length > 0, 'the settings are not rows of the menu: the kit makes the HMI\'s own screen of them');
        // every row of the menu is answered, and the four touch buttons have a name on the tabs
        spec.screens[0].items.filter((it) => it[0] === 'button').forEach((it) => assert(main.indexOf('ui.onClick(\'' + it[1] + '\'') >= 0, it[1] + ' does nothing'));
        // the sound: the two interfaces of the head unit's audio manager, each only if the head unit has it, and a setting
        ['org.genivi.am.commandinterface.CommandControl', 'org.genivi.am.routinginterface.RoutingControlObserver'].forEach((i) => {
            assert(spec.signals[i] && spec.signals[i]._optional && spec.signals[i]._instances === '1' && spec.signals[i]._methods.length, i + ' is not asked for as an option');
        });
        assert(spec.settings.some((s) => s.key === 'sound' && s.type === 'bool' && s.default === true), 'no setting for the sound');
        const bar = spec.screens.find((s) => s.name === 'GAME').buttons.map((b) => b[0]);
        assert.deepStrictEqual(bar, ['BTN_SELECT', 'BTN_START', 'BTN_B', 'BTN_A']);
        // (what each does while the tabs show: controls.js; what it says there: tabs.js draws it)
        assert.deepStrictEqual(Object.keys(require(path.join(ROOT, 'app/controls')).BAR_NAV), bar, 'a touch button does nothing on the tabs');
        assert(/tabs\.drawBar\(/.test(main), 'the touch buttons say nothing on the tabs');
        // the covers are pictures of the game's screen like the game's own: their ids are apart from it, and no more than the renderer keeps (64)
        assert(/\bIMG = 1\b/.test(main), 'the game\'s own picture is not image 1');
        assert(FIRST > 1 && FIRST + SLOTS <= 64, 'covers are images ' + FIRST + ' to ' + (FIRST + SLOTS - 1));
        assert(spec.settings.some((q) => q.key === 'covers' && q.type === 'bool' && q.default === true) && /settings\.get\('covers'\)/.test(main), 'no setting for the covers');
        assert(spec.settings.every((q) => typeof q.group === 'string' && q.group), 'a setting in no group');
    });
    await check('picture: as high as whole screen pixels allow and as wide as the setting says, up to the whole screen; never wider than there is room, never narrower than square', () => {
        const picture = require(path.join(ROOT, 'app/picture'));
        const car = { w: 1920 - 84, h: 720 };                  // iDrive 7's screen, less the column the head unit keeps on the left
        const of = (w, h, room) => picture.MODES.map((m) => { const s = picture.size({ w, h }, room, m); return s.w + 'x' + s.h; });
        assert.deepStrictEqual(picture.MODES, ['square', 'tv', 'x4', 'full']);
        assert.deepStrictEqual(of(256, 224, car), ['768x672', '896x672', '1024x672', '1792x672']);
        assert.deepStrictEqual(of(256, 239, car), ['768x717', '956x717', '1024x717', '1792x717'], 'a game of 239 lines');
        // a high-resolution frame goes where the plain one does
        [[512, 448], [512, 224], [256, 448], [512, 478]].forEach((p) => assert.deepStrictEqual(of(p[0], p[1], car), of(p[0] > 256 ? p[0] / 2 : p[0], p[1] > 240 ? p[1] / 2 : p[1], car), p.join('x')));
        // whatever the setting says that is no width is square; three screen pixels to a line on 720 lines
        ['', undefined, 'wide', 'every'].forEach((m) => assert.deepStrictEqual(picture.size({ w: 256, h: 224 }, car, m), { k: 3, w: 768, h: 672 }));
        // the app's own image area, where there is no renderer: two to a line
        assert.deepStrictEqual(of(256, 224, { w: 1600, h: 520 }), ['512x448', '597x448', '768x448', '1536x448']);
        // little room: no wider than it, and no narrower than square
        assert.deepStrictEqual(of(256, 224, { w: 800, h: 720 }), ['768x672', '800x672', '800x672', '768x672']);
        assert.deepStrictEqual(of(256, 224, { w: 200, h: 100 }), ['256x224', '256x224', '256x224', '256x224']);
        assert.deepStrictEqual(picture.size({ w: 0, h: 0 }, car, 'full'), { k: 1, w: 0, h: 0 }, 'no picture yet');
        // across the screen: at the right edge with the panel beside it while that has room, else in the middle
        const at = (w, wanted) => picture.across(w, 1920, 84, 132, wanted);
        assert.deepStrictEqual([768, 896, 1024, 1792].map((w) => at(w, true)), [{ x: 1152, side: true }, { x: 1024, side: true }, { x: 896, side: true }, { x: 106, side: false }]);
        assert.deepStrictEqual(at(768, false), { x: 618, side: false }, 'no touch buttons wanted: the picture in the middle');
        [768, 896, 1024, 1792].forEach((w) => { const a = at(w, true); assert(a.x >= 84 && a.x + w <= 1920, w + ' wide is not all on the screen'); });
        // the setting's choices are these widths, and it starts square
        const set = spec.settings.find((s) => s.key === 'width');
        assert(set && set.default === 'square', 'the setting "Picture width"');
        assert.deepStrictEqual(set.options.map((o) => o[0]), picture.MODES);
        // under a wide picture the head unit's hidden touch buttons are still there: only those drawn count
        const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
        assert(/barShown\.has\(b\)/.test(main) && /barShown\.add\(b\.id\)/.test(main) && /picture\.size\(pic, /.test(main), 'main.js does not go by picture.js, or takes taps on buttons it did not draw');
    });
    await check('app: every file of the app and the loader is code this Node reads (the head unit\'s is Node 8); every setting the app asks for is one it has', () => {
        const files = ['app', 'loader', 'tools', 'core', 'games', 'bakeoff'].reduce((all, d) => all.concat(fs.readdirSync(path.join(ROOT, d)).filter((f) => /\.js$/.test(f)).map((f) => path.join(ROOT, d, f))), []);
        assert(files.length > 40, 'only ' + files.length + ' files found');
        files.forEach((f) => { const r = spawnSync(process.execPath, ['--check', f]); assert.strictEqual(r.status, 0, path.relative(ROOT, f) + ': ' + String(r.stderr).split('\n').slice(0, 5).join(' ')); });
        const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8'), keys = spec.settings.map((s) => s.key);
        const asked = (main.match(/settings\.get\('([A-Za-z]+)'\)/g) || []).map((m) => m.slice(14, -2)).filter((k, i, all) => all.indexOf(k) === i);
        asked.forEach((k) => assert(keys.indexOf(k) >= 0, 'main.js asks for the setting "' + k + '", which app.json does not have'));
        keys.forEach((k) => assert(asked.indexOf(k) >= 0, 'app.json has the setting "' + k + '", which main.js never asks for'));
        // how it starts: the gamepad on, by where its buttons are; the quick sound chip; every frame drawn until that is
        // too slow; high resolution as it is
        const dflt = {}; spec.settings.forEach((s) => { dflt[s.key] = s.default; });
        assert.deepStrictEqual([dflt.pad, dflt.padButtons, dflt.soundChip, dflt.draw, dflt.hires, dflt.press, dflt.turnR, dflt.turnL, dflt.parkedOnly, dflt.sound],
            [true, 'place', 'fast', 'auto', 'full', 'b', 'a', 'start', true, true]);
        spec.settings.filter((s) => s.type === 'choice').forEach((s) => assert(s.options.some((o) => o[0] === s.default), s.key + ': its first value is none of its choices'));
        // the two cores the setting "Sound chip" picks between are the two files the app has
        assert(/fast: 'snes\.wasm', plus: 'snes-plus\.wasm'/.test(main) && fs.existsSync(path.join(ROOT, 'app/snes.wasm')) && fs.existsSync(path.join(ROOT, 'app/snes-plus.wasm')));
        // the log's line about the frame's time, which is what a car is asked for first
        assert(/ms a frame \(worst /.test(main) && /skipped/.test(main) && /emulator compiled in/.test(fs.readFileSync(path.join(ROOT, 'app/snes-core.js'), 'utf8')), 'the frame time is not in the log');
        // its own names everywhere: nothing of the NES app's or its loader's
        const texts = files.filter((f) => !/bakeoff/.test(f)).concat([path.join(ROOT, 'app/app.json'), path.join(ROOT, 'loader/component.json'), path.join(ROOT, 'mgu-repo.json'),
            path.join(ROOT, 'loader/systemd/clucraft-snes-loader.socket'), path.join(ROOT, 'loader/systemd/clucraft-snes-loader.service')]);
        texts.forEach((f) => { const t = fs.readFileSync(f, 'utf8'); ['clucraft_nes', 'clucraft-nes-loader', 'NES_LOADER_SOCK', '"OAA6"'].forEach((w) => assert(t.replace(/SNES_LOADER_SOCK/g, '').indexOf(w) < 0, path.relative(ROOT, f) + ' has "' + w + '" in it')); });
        assert.strictEqual(spec.loggingId, 'OACA');
        assert(loader.service.PORT === undefined || loader.service.PORT === 8494);
        assert(/const PORT = 8494;/.test(fs.readFileSync(path.join(ROOT, 'loader/service.js'), 'utf8')), 'the loader\'s port is not its own (8493 is the NES game loader\'s)');
    });

    console.log(failed ? failed + ' failed' : 'snes: all ok');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
