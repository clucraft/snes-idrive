'use strict';
/**
 * picture.js - how big the game's picture is drawn on the screen, and where across it.
 *
 * The console's picture is 256 pixels wide and 224 lines high (239 in a few games); a high-resolution frame
 * has twice the pixels one way or both and goes in the same place. The head unit's screen is far wider than
 * that: 1920 x 720, less a column on the left that the head unit keeps. So the picture is as high as whole
 * screen pixels allow, three to a line on the 720 lines, and the setting "Picture width" says how wide:
 *
 *   square   three screen pixels each way for one of the console's: 768 x 672. The sharpest.
 *   tv       four wide to three high, which is the shape a TV gave it: 896 x 672. Its columns are three and
 *            four screen pixels wide in turn.
 *   x4       four screen pixels wide and three high for one of the console's: 1024 x 672. Whole pixels again,
 *            a seventh wider than a TV had it.
 *   full     as many whole screen pixels wide as the screen has room for, seven: 1792 x 672, nearly all of
 *            it. Everything is twice as wide as a TV had it.
 *
 * None of them shows more of the game. The console draws 256 columns and a game prepares no more: its tiles
 * and sprites come and go at those edges. A wider picture is the same picture, stretched. The stretching is
 * the graphics chip's (the renderer scales the image it is handed), so no width costs the app more than another.
 *
 *   size(pic, room, mode) -> { k, w, h }     pic: { w, h } as the core gives it; room: { w, h } free on the screen;
 *                                            k: screen pixels to a line
 *   across(w, screen, left, panelAt, wanted) -> { x, side }
 *                                            at the right edge, with a panel left of it (side) when one is wanted
 *                                            and has room from panelAt on; else in the middle of what is free
 *
 * MIT. Runs on the head unit's Node 8.
 */
const MODES = ['square', 'tv', 'x4', 'full'];
const PANEL = 600;                  // screen pixels the panel beside the picture wants at least

/** the picture's size in the console's own pixels: a high-resolution frame counts as the plain one it stands for */
function base(pic) { return { w: pic.w > 256 ? pic.w / 2 : pic.w, h: pic.h > 240 ? pic.h / 2 : pic.h }; }

function size(pic, room, mode) {
    const b = base(pic);
    if (!(b.w > 0 && b.h > 0)) return { k: 1, w: 0, h: 0 };
    const k = Math.max(1, Math.floor(Math.min(room.h / b.h, room.w / b.w)));
    let w = b.w * k;
    if (mode === 'tv') w = Math.round(b.h * k * 4 / 3);
    else if (mode === 'x4') w = b.w * (k + 1);
    else if (mode === 'full') w = b.w * Math.max(k, Math.floor(room.w / b.w));
    // never wider than there is room, never narrower than square
    return { k, w: Math.max(b.w * k, Math.min(w, Math.floor(room.w))), h: b.h * k };
}

function across(w, screen, left, panelAt, wanted) {
    const side = !!wanted && screen - w - panelAt >= PANEL;
    return { x: side ? screen - w : left + Math.round((screen - left - w) / 2), side };
}

module.exports = { MODES, PANEL, base, size, across };
