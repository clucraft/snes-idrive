'use strict';
/**
 * cards.js - what a game's card says of its game, and the buttons it has (tabs.js draws both): this app's words.
 *
 *   const { about, actions } = cards({ lib, romDir, resume: () => true, live: (game) => false });
 *   about(game, last)   { tag: over the game's name on the card in focus, lines: two under its picture there,
 *                         note: the one line a card out of focus has }
 *   actions(game)       its buttons, the first the one a press takes: [{ id: 'play' | 'fresh', label }]
 *
 * lib: the Library (library.js); romDir: the games folder on the head unit (a game anywhere else is on a USB
 * stick, or came with the app); resume(): the setting "Carry on where the game was left"; live(game): the
 * console holds this game right now.
 */
const size = (n) => (n < 1048576 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

function cards(o) {
    /** the game the console holds as it stands, or one with a place to carry on from: it is carried on with */
    const carries = (g) => o.live(g) || (o.resume() && !!g.state);
    return {
        about(g, last) {
            const kept = [g.state ? 'Saved game' : null, g.sram ? (g.state ? 'battery save' : 'Battery save') : null].filter(Boolean).join(' \u00b7 ');
            const where = g.pack ? 'Comes with the app' : g.dir === o.romDir ? 'On the car' : 'USB stick', bytes = o.lib.size(g);
            return {
                tag: last ? 'Played last' : g.state ? 'Saved game' : g.sram ? 'Battery save' : 'Not played yet',
                lines: [kept || 'Not played yet', where + (bytes ? ' \u00b7 ' + (/\.zip$/i.test(g.file) ? '.zip, ' : '') + size(bytes) : '')],
                note: g.pack ? where : g.dir !== o.romDir ? where + (g.state ? ' \u00b7 saved game' : '') : kept || 'Not played yet',
            };
        },
        actions(g) { return carries(g) ? [{ id: 'play', label: 'Continue' }, { id: 'fresh', label: 'Start over' }] : [{ id: 'play', label: 'Play' }]; },
    };
}

module.exports = { cards, size };
