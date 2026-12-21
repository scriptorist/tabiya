// The desktop's tips: the texts that differ from the phone's, and the screens only the
// desktop has. main.js holds the phone's texts and runs every tip (see its "Tips" block);
// this only hands it the desktop's, through registerTips, before the first sync.

const q = sel => document.querySelector(sel);

export function installDesktopTips(app){
  app.registerTips(t => ({
    home: [
      t.home[0],                                  // Train all + Custom training
      t.home[1],                                  // Learning
      { target: () => q('#bookmarksbtn'), title: 'Bookmarks',
        html: '<b>Bookmarks</b> holds the positions worth a second look: the ones Stockfish found and the '
            + 'ones you flagged while drilling. Open one to decide what to do.' },
      { target: () => q('#anqueuebtn'), title: 'Analysis',
        html: '<b>Analysis</b> runs Stockfish over your decks and lets you polish them by finding better '
            + 'moves, short lines, etc.' },
      t.home[3]                                   // a deck card
    ],
    bookmarks: [
      { target: () => q('#bookmarklist .bookmark'), title: 'Bookmarks',
        html: 'One card per position, grouped by deck. <b>Review</b> opens it with Stockfish\'s moves, and '
            + '<b>Analyze bookmarks</b> searches them ahead of time, so they open instantly, without having '
            + 'to wait for the engine analysis to complete.' }
    ],
    settings: [
      { target: () => q('#settingstabs'), title: 'Settings',
        html: 'Settings travel with your folder, so every device uses the same ones, except those under '
            + '<b>This computer</b>.' }
    ],
    // The queue is a section of the Analysis page, not a screen, so it is the page's second step.
    analysis: [
      { target: () => q('#analysis .an-page button.cta'), title: 'Analysis',
        html: '<b>Analyze all…</b> runs Stockfish over your decks. The bars show how deep each deck has been '
            + 'searched, and what it finds goes to <b>Bookmarks</b>.' },
      { target: () => q('#analysis .an-qsect'), title: 'Queue',
        text: 'What Stockfish is working on, in order. Select items to pause them, move them to the top or '
            + 'bottom, or delete them.' }
    ],
    pgnedit: [
      { target: () => [q('#pgnedit .pe-fixall'), q('#pgnedit .pe-save')].filter(Boolean), title: 'PGN editor',
        html: 'Edit the PGN text itself. <b>Fix all</b> repairs the errors Tabiya knows how to fix, and '
            + '<b>Save</b> checks the file before writing it.' }
    ]
  }));
}
