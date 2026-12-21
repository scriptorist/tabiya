// bookmarks.js — "this line needs fixing", written down instead of acted on.
//
// When Stockfish likes something better than the repertoire's move, the useful thing
// is not for the app to change the PGN — it is for the app to say precisely WHERE to
// look, so the change can be made on a real keyboard, with a board and a database, by
// the person whose repertoire it is.
//
// A bookmark has a `kind`, because there are several ways a card can leave a real
// question open. The core kinds:
//
// `kind: 'engine'`: Stockfish would play something else. Older records
// carry no `kind` and are read as 'engine', which is what they were.
//
// `kind: 'played'`: Stockfish would NOT play something else (your line is its choice),
// and the move you played scores exactly the same anyway. Nothing is wrong there and
// nothing is worth omitting; there are simply two moves you could apparently both play,
// and that is a question for a board, not for a drill.
//
// `kind: 'manual'`: "I am not sure about this move", written because you pressed the
// button, with no second move and no evaluation attached. Doubts happen while drilling
// and get resolved at a keyboard, so the drill has to be able to record one WITHOUT an
// opinion of its own (the engine is not meant to run on the phone). A manual bookmark
// has `suggested: null`, and every reader here has to cope with that rather than assume
// two moves.
//
// `kind: 'weak'`: "this line reaches a position that is bad for you" (for example a
// Winawer line where Black ends up at +1.0 for White). The other kinds say *there is a
// better move here*; this one need not. The engine's own choice may be exactly the move
// you play, and the position still be lost, because the mistake is UPSTREAM, several
// plies back, at the last point where the line had a real alternative. So it is a
// different question with a different repair, and it says so on the card rather than
// borrowing "gives up 0.4 pawns" from a measurement nobody made. It carries `positionCp`
// (the eval AFTER the user's move, from the user's side, in centipawns) and `suggested`
// only when the marker happens to name a better move too.
//
// `kind: 'conflict'`: "your files disagree", two different replies of the user's
// recorded at ONE position. A repertoire must never have two replies for the same
// position, so every one is an error in the files rather than a question about a move.
// The tab scan creates them and the tab scan clears them: once the files agree, the card's
// moves are no longer both expected and `settledIn` sees it replaced. `repertoire` holds every reply the files record there; `suggested` is
// null: neither move is the engine's, both are the user's.
//
// `kind: 'capped'`, written by the desktop's deck analysis and by nothing else: "the
// search stopped early here". It hit the five-minute cap per position before reaching
// the depth the run asked for, so the number written into the files is shallower than
// the rest of the deck, and the bookmark lets the user review it later. Like a manual one
// it names no second move (`suggested` is null) and opens the Analyze screen at its own
// position; it carries `capped: { reached, target }`, the depth the search got to and the
// depth it was asked for.
//
// The other kinds ('long', 'trim', 'sideline', 'branch', 'short', 'won', 'pgnerror') are
// described next to their predicates below.
//
// A bookmark therefore records the position, both moves, both evaluations, and every
// file and move-order that reaches it. Three files reaching one position produce three
// places, because "which of the three did it mean?" is exactly the question a
// one-filename note leaves you with.
//
// The list is exported as Markdown into the repertoire folder itself, next to the
// progress files, so Syncthing carries it to the computer where the PGNs are edited.
// Pure functions only — the I/O lives in main.js.

export const BOOKMARKS_FORMAT = 'tabiya-bookmarks';

// One bookmark per (deck, position, repertoire move): re-meeting a card you have
// already flagged updates it rather than adding a duplicate, so drilling a deck twice
// does not double the to-do list.
export const bookmarkId = (deckId, fenKey, sans) => `${deckId}|${fenKey}|${sans.join(',')}`;

export function makeBookmark({ deck, card, repertoire, suggested = null, lossCp = 0,
                               places, when, kind = 'engine', positionCp = null,
                               capped = null }){
  return {
    id: bookmarkId(deck.id, card.key, repertoire.map(r => r.san)),
    deckId: deck.id, opening: deck.opening, color: deck.color,
    fenKey: card.key, fen: card.fen,
    kind,                          // 'engine' — Stockfish wants something else
                                   // 'played' — your own move, level with your line
                                   // 'manual' — you flagged it; no second move at all
                                   // 'weak'   — the position itself is bad for you
                                   // 'conflict' — your files record two replies here
                                   // 'capped'  — the analysis stopped early here
    repertoire,                    // [{ san, eval }] — usually one
    suggested: suggested || null,  // { san, eval } — the move being weighed against it,
                                   // or null when nothing is being weighed
    lossPawns: Math.round(lossCp) / 100,
    // Only a 'weak' finding has one: what the position after the user's move is worth to
    // the user, in centipawns, negative meaning worse for the user. Held as a number rather than read
    // back out of `repertoire[0].eval` because `severity` sorts on it and a display
    // string would have to be re-parsed on every comparison.
    ...(positionCp === null ? {} : { positionCp: Math.round(positionCp) }),
    // Only a 'capped' finding has one: { reached, target } — the depths, see above.
    ...(capped ? { capped } : {}),
    places,                        // [{ path, line, inVariation }]
    added: when
  };
}

/** True for the kind written from your own move. Older records have no `kind`. */
export const isPlayed = b => b?.kind === 'played';

/** True for the kind that is about the POSITION rather than about the move: the line
 *  gets here and here is bad for you. It may or may not also name a better move. */
export const isWeak = b => b?.kind === 'weak';

/** True for the kind with no second move: you pressed the button, that is all.
 *
 *  The `!b.suggested` fallback is for older records, which carry no
 *  `kind` at all — every one of those was an engine finding and so had a `suggested`. It
 *  is gated on `!b.kind` because a 'weak' record legitimately has no `suggested`, and without the gate every weak finding would
 *  be read as a manual one and lose its whole card. */
export const isManual = b => b?.kind === 'manual' || (!!b && !b.kind && !b.suggested);

/** True for "your files disagree": two replies of the user's recorded at one position. */
export const isConflict = b => b?.kind === 'conflict';

/** True for "the search stopped early here": the analysis hit its time cap. */
export const isCapped = b => b?.kind === 'capped';
// 'long': raised by the scan, a line that goes past move N (Settings); its position is
// where the line crosses it, the user's move there. 'trim' (Smart Trim): an OPPONENT's
// move that is rarely played (Lichess games), at the position before it;
// `repertoire[0].san` is that rare move and `trim` holds { afterKey, games, total,
// sharePct, source }. Neither has a second move.
// Every kind this version understands. settledIn skips any other: see there.
export const KNOWN_KINDS = new Set(['engine', 'played', 'manual', 'weak', 'conflict', 'capped', 'long', 'trim',
                                    'sideline', 'branch', 'short', 'won']);
// 'won' ("Winning line"): trims lines once the eval difference is high, offered as
// bookmarks plus the Trim screen rather than as a drill setting. Raised by a deck run
// (dialog row "Winning lines"): the first of the user's moves on a line whose eval puts
// the user's side ahead by `won.pawns` or more while the line goes on after it.
// `fenKey` is the position that move is played from, `repertoire[0].san` the move.
// 'sideline': a variation at the user's OWN move that is not
// marked [%tab side] yet — a reference line Tabiya does not drill. Raised by "Side lines"
// on the desktop's Analysis page, decided on the Analyze screen: drop it, keep it as a
// side line, or make it the main line. `repertoire` holds the main move(s), `suggested`
// the side move ({ san, eval: '' }). Settled once that move is no longer an unmarked
// variation there (card.refs).
// 'branch': a move the user played in Explore that no repertoire line has yet, with no
// repertoire move to weigh it against. `fenKey` is the position it is played from, either
// side to move.
export const isBranch = b => b?.kind === 'branch';
// 'short': a line that stops too early, continued on the Analyze screen. `fenKey` is
// the position BEFORE the line's last move, `repertoire[0].san` that move. `stub: true` when the
// file says so ([%tab stub], raised by the scan); otherwise a deck analysis raised it on request.
export const isShort = b => b?.kind === 'short';

/** The user's moves the engine's ranking missed, once the line has beaten the runner-up: only
 *  the better one by its number is the second choice. One still being measured has no rank yet. */
export function rankOffList(off, scoreOf){
  const best = off.filter(c => c.measured?.played)
    .sort((a, b) => scoreOf(b.measured.played) - scoreOf(a.measured.played))[0];
  return off.map(c => !c.measured?.played ? null : c === best ? 'second' : 'off');
}
export const branchId = (deckId, fenKey, san) => `${deckId}|${fenKey}|branch:${san}`;
export const isSideline = b => b?.kind === 'sideline';
export const sidelineId = (deckId, fenKey, mainSans, sideSan) =>
  `${bookmarkId(deckId, fenKey, mainSans)}|side:${sideSan}`;
export const isLong = b => b?.kind === 'long';
export const isTrim = b => b?.kind === 'trim';
export const isWon = b => b?.kind === 'won';
// 'pgnerror': one FILE with something wrong in it (a result glued to a move,
// a comment never closed, a move that cannot be played…). NEVER stored in bookmarks.json: the
// app works these out from the deck records (main.js pgnErrorCards) and draws them in the list.
// No position: `path`, `count`, `first`, `unsaved`. Opened in the desktop's PGN editor.
export const isPgnError = b => b?.kind === 'pgnerror';

/** The second move this bookmark weighs against your line, or null when it names none.
 *
 *  THE ONLY TEST FOR "is there a move to name": never `isManual`. Two kinds have no
 *  second move: a manual one, and a WEAK one whose marker recorded nothing better
 *  ("nothing better here, the cost is earlier in the line"), which is common. `isManual`
 *  is deliberately false for that second one, so a screen using it as the test reads
 *  `.suggested.san` off null and throws. */
export const suggestedSan = b => b?.suggested?.san || null;

/** How big a problem this is, in pawns, on one scale so the list can be sorted by it.
 *  For the move kinds that is what the move gives up; for a weak finding it is
 *  how bad the position is, which is the only number it has. */
//
// A conflict ranks above everything: it is not a cost but an error in the files, and every
// drill of that position is grading the user against two answers at once.
export const severity = b =>
  isPgnError(b) ? MATE_PAWNS + 1
  : isConflict(b) ? MATE_PAWNS
  : isWeak(b) && typeof b?.positionCp === 'number' ? -b.positionCp / 100 : (b?.lossPawns || 0);

// Any bookmark already standing at this position, whatever move it flagged. Used by
// the drill to say "you have been here before" instead of offering the button again:
// re-flagging a position you have already written down adds nothing to the to-do list,
// and the second visit is exactly when you would forget you had.
export const findAt = (list, deckId, fenKey) =>
  (list || []).find(b => b.deckId === deckId && b.fenKey === fenKey);

export function upsert(list, bm){
  const out = (list || []).filter(x => x.id !== bm.id);
  out.push(bm);
  return out;
}

export function remove(list, id){
  return (list || []).filter(x => x.id !== id);
}

// The bookmarks belonging to one deck. A repertoire is studied one opening at a time —
// "I am on the French with Black this month" — so the whole list is the wrong unit of
// work whenever the answer to "what should I fix next?" is bounded by an opening. The
// deck screen asks for this; the bookmarks screen keeps showing everything.
export const inDeck = (list, deckId) => (list || []).filter(b => b.deckId === deckId);

// Biggest gain first: if only three of these ever get fixed, they should be the three
// that cost the most.
export function sorted(list){
  return [...(list || [])].sort((a, b) =>
    (severity(b) - severity(a)) || a.opening.localeCompare(b.opening));
}

// ---------- the orders the bookmarks screen offers ----------
//
// The deck list's sort bar, with the bookmarks' own orders: by color and opening, by
// eval (worst first), by creation date, and by kind. The kinds are different repairs
// (a line to walk back, a move to swap, a move to consider adding, a doubt to settle),
// so a session spent on one kind of repair wants them together.
export const BOOKMARK_SORTS = ['color', 'severity', 'recent', 'kind'];

/** Which kind a bookmark is, as one word (the display kind, see below). */
// "Two moves": a conflict and a side line are the same question, two of the user's moves at
// one position, so they read as one type. The two `kind`s stay in the data, because where
// the moves sit decides what a write has to do.
// 'extend' is a 'short' card with `extend: { until }`: "Add to the queue" on the Analyze
// screen, a line to carry on to move `until` once Analyze bookmarks has prepared it.
export const kindOf = b => isPgnError(b) ? 'pgnerror' : isShort(b) ? (b.extend ? 'extend' : 'short') : isBranch(b) ? 'branch' : isSideline(b) || isConflict(b) ? 'twomoves' : isWeak(b) ? 'weak' : isCapped(b) ? 'capped'
                         : isLong(b) ? 'long' : isWon(b) ? 'won' : isTrim(b) ? 'trim'
                         : isManual(b) ? 'manual'
                         : isPlayed(b) ? 'played' : 'engine';

/** The badge on a bookmark card, icon AND text: the type at a glance, readable without a
 *  legend. Same words as the by-kind group titles, shortened. */
// Each kind's icon: line icons in the single accent color, drawn in place of the colored
// emoji. The emoji stay in KIND_BADGE for plain text (search, the bookmarks.md export).
const I = d => `<svg viewBox="0 0 24 24" class="bi">${d}</svg>`;
export const KIND_ICON = {
  pgnerror: I('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 11v4M12 18h.01"/>'),
  twomoves: I('<path d="M7 21V13a4 4 0 0 1 4-4h6M7 13V3M14 6l3 3-3 3"/>'),
  branch:   I('<path d="M12 21v-9M12 12c0-4 3-6 7-6 0 4-3 6-7 6zM12 15c0-3-2-5-6-5 0 3 2 5 6 5z"/>'),
  short:    I('<path d="M3 12h12M19 7v10"/>'),
  extend:   I('<path d="M5 6l6 6-6 6M13 6l6 6-6 6"/>'),
  weak:     I('<path d="M3 7l6 6 4-4 8 8M15 17h6v-6"/>'),
  engine:   I('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>'),
  played:   I('<path d="M5 9h14M5 15h14"/>'),
  manual:   I('<path d="M5 21V4M5 4h12l-2 4 2 4H5"/>'),
  capped:   I('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M10 2h4"/>'),
  long:     I('<rect x="2" y="8" width="20" height="8" rx="1.5"/><path d="M6 8v3M10 8v4M14 8v3M18 8v4"/>'),
  won:      I('<path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 14v4M8 21h8"/>'),
  trim:     I('<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8 8l12 10M8 16L20 6"/>')
};
// The kind's name, without its emoji.
export const kindName = k => { const b = KIND_BADGE[k] || ''; return b.slice(b.indexOf(' ') + 1); };

export const KIND_BADGE = {
  pgnerror: '\u{1F9FE} PGN errors',
  twomoves: '\u{1F33F} Two moves',
  branch:   '\u{1F331} New line',
  short:    '\u{1F6A7} Short line',
  extend:   '\u23E9 Extend the line',
  weak:     '\u{1F4C9} Bad line',
  engine:   '\u{1F4A1} Better move',
  played:   '\u{1F7F0} Same score',
  manual:   '\u{1F6A9} Flagged',
  capped:   '\u23F1 Stopped early',
  long:     '\u{1F4CF} Long line',
  won:      '\u{1F3C6} Winning line',
  trim:     '\u2702\uFE0F Smart Trim'
};

// The badge's own name, in the plural: each kind has one name everywhere.
const KIND_GROUPS = [
  ['pgnerror', 'PGN errors'],
  ['twomoves', 'Two moves'],
  ['weak',   'Bad lines'],
  ['engine', 'Better moves'],
  ['played', 'Same score'],
  ['manual', 'Flagged'],
  ['capped', 'Stopped early'],
  ['long',   'Long lines'],
  ['won',    'Winning lines'],
  ['trim',   'Smart Trim'],
  ['branch', 'New lines'],
  ['short',  'Short lines'],
  ['extend', 'Extend the line']
];

/**
 * The list in one of BOOKMARK_SORTS, as groups: [{ color?, title?, items }]. A sort that
 * does not group returns ONE group with no title, so every caller walks the same shape.
 *
 *   color    — White before Black, openings A–Z, earliest move first inside each opening
 *   severity — worst first across everything (BM.sorted)
 *   recent   — newest first, by the day it was bookmarked
 *   kind     — one group per display kind (KIND_GROUPS), each earliest move first
 *
 * An unknown order reads as 'color': the value travels in .tabiya/settings.json, so it
 * can arrive from another device or a later version.
 */
export function arranged(list, how = 'color'){
  const items = [...(list || [])];
  const worst = (a, b) => (severity(b) - severity(a)) || (b.added || '').localeCompare(a.added || '');
  // Inside a group, the EARLIEST position first, then worst first. With one bookmark at
  // move 9 and another at move 12 of the same deck, changing move 9 may drop the line that
  // reaches move 12, so 9 is the one to look at.
  // A PGN errors card (no position) heads its deck: an error in the files comes first.
  const early = (a, b) => (isPgnError(b) - isPgnError(a)) || (plyOf(a) - plyOf(b)) || worst(a, b);
  if(how === 'severity') return [{ items: sorted(items) }];
  if(how === 'recent')
    return [{ items: items.sort((a, b) => (b.added || '').localeCompare(a.added || '')
                                          || a.opening.localeCompare(b.opening)) }];
  if(how === 'kind')
    return KIND_GROUPS
      .map(([k, title]) => ({ title, items: items.filter(b => kindOf(b) === k).sort(early) }))
      .filter(g => g.items.length);
  const rank = c => (c === 'w' ? 0 : c === 'b' ? 1 : 2);
  items.sort((a, b) => rank(a.color) - rank(b.color)
                    || a.opening.localeCompare(b.opening) || early(a, b));
  const groups = new Map();
  for(const b of items){
    const k = `${b.color}|${b.opening}`;
    if(!groups.has(k)) groups.set(k, { color: b.color, title: b.opening, items: [] });
    groups.get(k).items.push(b);
  }
  return [...groups.values()];
}

/** How far into the game a bookmark's position is, in plies — from the FEN's move
 *  counter, which every bookmark carries. A FEN without one sorts last. */
export function plyOf(b){
  const f = String(b?.fen || '').trim().split(/\s+/);
  const n = parseInt(f[5], 10);
  if(!(n > 0)) return Infinity;
  return (n - 1) * 2 + (f[1] === 'b' ? 1 : 0);
}

const COLOR = { w: 'White', b: 'Black' };

/** Centipawns as signed pawns with the display minus — `−0.70`, never `-0.70` — the way
 *  formatEval writes every other number in the app. */
export const signedPawns = cp => (cp / 100).toFixed(2).replace('-', '−');

// The file a person actually reads. Markdown because it renders in Markdown editors and
// still reads fine as plain text in anything else.
//
// Always ordered by color and opening, earliest move first inside each, whatever the
// screen's sort is set to. Not worst first: with a heading each time the deck CHANGES,
// two decks interleaved by severity would print the same "## French (Black)" heading
// several times over. A file is read top to bottom, one opening at a time; the screen's orders are
// for choosing what to do next.
export function toMarkdown(list, when = new Date().toISOString()){
  const items = arranged(list, 'color').flatMap(g => g.items);
  const out = [];
  out.push('# Tabiya bookmarks');
  out.push('');
  out.push('Positions with a question left open: Stockfish would play something other than');
  out.push('your repertoire move, the move you played scores just as well as your line,');
  out.push('your line reaches a position that is simply bad for you, your files record two');
  out.push('different replies at one position, or you flagged it while drilling.');
  out.push('**A bookmark is a reminder, not an edit**: nothing on this list has been applied');
  out.push('to your PGN files.');
  out.push('');
  out.push(`Written ${when.slice(0, 16).replace('T', ' ')} · ${items.length} to review.`);

  if(!items.length){
    out.push('');
    out.push('Nothing bookmarked yet.');
    return out.join('\n') + '\n';
  }

  let deck = null;
  for(const b of items){
    const label = `${b.opening} (${COLOR[b.color] || b.color})`;
    if(label !== deck){
      deck = label;
      out.push('', `## ${label}`);
    }
    // An eval only when there is one: a manual bookmark carries '—' and "### Qb6 —"
    // reads like a truncated line rather than a move with no number.
    // A conflict's replies carry their numbers too once the files have them.
    const reps = b.repertoire
      .map(r => (r.eval && r.eval !== '—' ? `${r.san} ${r.eval}` : r.san))
      .join(isConflict(b) ? ' vs ' : ' / ');
    out.push('', `### ${reps}`
                 + (isManual(b) || isCapped(b) || !b.suggested ? ''
                 : `  →  ${b.suggested.san} ${b.suggested.eval}` +
                   (isPlayed(b) ? '  (you played this)' : '')));
    out.push('');
    out.push(isConflict(b)
      ? '**Your files disagree**: they record different replies at this one position. ' +
        'Keep one — the other places are patched with it.'
      : isWeak(b)
      // Said as a warning about the LINE, not as a verdict on the move: the engine may
      // well be playing this move itself, and telling the user to look for a better one
      // here would send them hunting where there is nothing to find.
      ? `Your line reaches **${signedPawns(b.positionCp)}** here, from your side. ` +
        (b.suggested
          ? `${b.suggested.san} ${b.suggested.eval} is better at this position, but the ` +
            'whole line is worth walking back: the move that costs it may be earlier.'
          : 'Nothing better is recorded at this position, so the move that costs it is ' +
            'earlier in the line — walk it back to the last point where you had a real ' +
            'alternative.')
      : isCapped(b)
      ? `The deck analysis stopped early here: the search reached depth ${b.capped?.reached ?? '?'} ` +
        `of ${b.capped?.target ?? '?'} before its time limit, so this number is shallower than ` +
        'the rest. Analyze the position to search it properly.'
      : isManual(b)
      ? 'Flagged while drilling — no engine has been asked yet. Analyze the position ' +
        'and decide whether this move should stay.'
      : isPlayed(b)
      ? 'Stockfish plays your line here — and the move you played grades the same. ' +
        'Worth deciding whether it belongs in the repertoire too.'
      : b.lossPawns > 0
      ? `Gives up **${b.lossPawns.toFixed(2)} pawns**.`
      : 'Your move grades at least as well — Stockfish simply chooses differently.');
    out.push('');
    if(b.places.length){
      for(const p of b.places)
        out.push(`- \`${p.path}\`${p.inVariation ? ' (in a variation)' : ''} — after \`${p.line}\``
                 + (p.san ? ` → **${p.san}**` : ''));
    } else {
      out.push('- (position not located in the current PGN files — it may have been edited since)');
    }
    out.push('');
    out.push(`FEN: \`${b.fen}\``);
    out.push(`Bookmarked ${b.added.slice(0, 10)}.`);
  }
  return out.join('\n') + '\n';
}

// `removed` ({ id: ISO time }) travels with the list, see mergeLists. A file
// in the older format has no such key, and an older build ignores it.
export function serialize(list, when = new Date().toISOString(), removed = {}){
  return JSON.stringify({
    format: BOOKMARKS_FORMAT, version: 1, written: when, bookmarks: sorted(list),
    removed
  }, null, 1);
}

export function parseRemoved(text){
  if(!text) return {};
  try {
    const r = JSON.parse(text)?.removed;
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
  } catch { return {}; }
}

// When a bookmark last came into being on some device: added, or put back by an Undo.
const bornAt = b => b.restored && b.restored > (b.added || '') ? b.restored : (b.added || '');

// ---------- new bookmarks ----------
// After a deck run raises a batch of bookmarks, the user needs to see which ones are new.
// A bookmark is new until its Analyze (or Trim) screen has been opened once, on any device:
// `opened` is written into the record then, and travels with it in bookmarks.json.
// NEW_SINCE: bookmarks in an older record format carry no `opened`, and all of them
// would read as new. Anything born before this cutoff is therefore treated as already seen.
export const NEW_SINCE = '2026-11-06T17:00:00.000Z';
export const isNew = b => !!b && !b.opened && bornAt(b) > NEW_SINCE;

/** The folder merge, pure. A UNION by id with the later record winning — losing a
 *  bookmark you meant to fix is worse than seeing one twice — except where either side
 *  has REMOVED it after it was last added. Removals merge by the later time.
 *  Returns { list, removed }. */
export function mergeLists(local, folder, localRemoved = {}, folderRemoved = {}){
  const removed = { ...localRemoved };
  for(const [id, at] of Object.entries(folderRemoved || {}))
    if(!removed[id] || at > removed[id]) removed[id] = at;
  let list = local || [];
  for(const b of folder || []){
    const mine = list.find(x => x.id === b.id);
    if(!mine || bornAt(b) > bornAt(mine)) list = upsert(list, b);
  }
  list = list.filter(b => !(removed[b.id] && removed[b.id] >= bornAt(b)));
  // A record older than the bookmark it names has been overtaken by a re-add; drop it so
  // it cannot outlive its purpose.
  for(const b of list) delete removed[b.id];
  return { list, removed };
}

export function parse(text){
  if(!text) return null;
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if(obj?.format !== BOOKMARKS_FORMAT || !Array.isArray(obj.bookmarks)) return null;
  return obj.bookmarks;
}

// ---------- the bookmarks your own files have already earned ----------
//
// A deck analysis measures every decision and writes what it found into the PGNs as
// `[%tab e …]`, and the disagreements become bookmarks rather than a printed list: a
// report you cannot act on is a to-do list retyped by hand, and the point of a batch pass is to front-run the
// drill rather than wait for it to rediscover each finding one card at a time.
//
// So the promotion is a pass over the MARKERS, not over a run's results. Three things
// follow from that, and all three are the reason it is shaped this way:
//
//   * it reaches decks analyzed weeks ago, whose run objects are long gone;
//   * changing the threshold costs a second rather than another 27 minutes, because
//     every number is already on disk;
//   * and there is ONE code path — the salvage of an old run and the tail of a new one
//     are the same function.
//
// The markers carry the DISPLAY eval, which formatEval rounds to one decimal. So the
// finest gap these can express is 0.1 pawns, and a threshold below that cannot mean
// what it says. The default threshold is 0.10 (0.02 is practically nothing), so the grid
// and the default agree, but adding 0.05 to the dropdown would add a control that does
// nothing.

/** Pawns for a mate score. Far outside any real evaluation, and deliberately finite:
 *  Infinity would make every mate-vs-mate comparison NaN rather than 0. */
export const MATE_PAWNS = 100;

/**
 * A display eval — `+0.5`, `−0.4`, `0.0`, `M3`, `−M3`, `#`, `+M` — as a number of
 * pawns from the perspective it was written in. `null` when there is nothing to read.
 *
 * The minus sign is U+2212 in everything formatEval produces, and ASCII in anything
 * typed by hand. Both parse, because a marker corrected at a keyboard is a supported
 * way for one of these to arrive.
 */
export function pawnsOf(text){
  const s = String(text ?? '').replace(/−/g, '-').replace(/^\+/, '').trim();
  if(!s) return null;
  if(s === '#') return MATE_PAWNS;                 // mate on the board
  const m = /^(-?)M\d*$/.exec(s);                  // M3, −M3, +M, −M
  if(m) return m[1] ? -MATE_PAWNS : MATE_PAWNS;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Centipawns, as an integer. The comparison MUST happen here rather than in pawns:
// 0.3 − 0.2 is 0.09999999999999998 in binary floating point, so a `>= 0.1` threshold
// silently drops exactly the gaps it was set to catch.
const cp = v => Math.round(v * 100);

/**
 * The disagreements a deck's `[%tab e …]` markers already record, worst first.
 *
 * `evals` is collectTab().evals. A disagreement is exactly `bestKnown && bestSan`
 * non-empty: `=` means the engine agreed and parses to an empty bestSan, and a marker
 * in the older format records no opinion at all and parses to bestKnown false. Neither
 * is a finding, and neither may be guessed at.
 *
 * `color` IS THE DECK'S COLOR AND IT IS NOT OPTIONAL. Everything formatEval writes
 * is WHITE-POSITIVE — the convention every chess player reads — so in a Black deck the
 * BETTER move is the LOWER number. `[%tab e +0.6/28 SF19 Nf6 +0.4]` in the French is the
 * engine saying Nf6 is 0.2 pawns better for Black, and read as "higher is better" it
 * says the opposite. Read backwards, it reports no disagreements at all (the loud
 * failure) or bookmarks every position where the repertoire is already right (the quiet one).
 * Hence the throw rather than a default: a sign trap that guesses is worse than one that
 * stops.
 *
 * ONE entry per POSITION, the costliest move at it. A position with two prepared moves
 * can produce two markers, but it is one question on one board — and a bookmark screen
 * showing the same position twice, once for a 0.4 loss and once for a 0.1, buries the
 * thing worth looking at under the thing that is nearly fine.
 *
 * Pure: no I/O, no bookmarks, no deck. Which of these is worth promoting is the
 * caller's judgement — see promoteEvalBookmarks in main.js.
 */
export function disagreements(evals, color, thresholdPawns = 0.1){
  if(color !== 'w' && color !== 'b')
    throw new Error(`disagreements needs the deck color ('w' or 'b'), got ${color}`);
  const sign = color === 'w' ? 1 : -1;      // how much a bigger display number is worth
  const floor = cp(thresholdPawns);
  const worst = new Map();
  for(const e of evals || []){
    if(!e.bestKnown || !e.bestSan) continue;
    const mine = pawnsOf(e.eval), theirs = pawnsOf(e.bestEval);
    // A hand-written `… SF19 Bd7` names a move and no number for it. It is a real
    // opinion and it is unmeasurable, so it cannot be weighed against a threshold —
    // and inventing a gap for it is how a bookmark acquires a loss nobody computed.
    if(mine === null || theirs === null) continue;
    const lossCp = (cp(theirs) - cp(mine)) * sign;
    if(lossCp < floor) continue;
    const cand = { fenKey: e.fenKey, fen: e.fen, san: e.san, evalText: e.eval,
                   bestSan: e.bestSan, bestEval: e.bestEval, lossCp,
                   depth: e.depth, engine: e.engine };
    const prev = worst.get(e.fenKey);
    if(!prev || cand.lossCp > prev.lossCp) worst.set(e.fenKey, cand);
  }
  return [...worst.values()].sort((a, b) => b.lossCp - a.lossCp);
}

// ---------- lines that simply go badly ----------
//
// Lines where the user's side reaches a clearly negative eval, so they can be pruned
// (for example a Winawer line in the French where Black reaches +1.0 for White).
//
// THIS IS NOT THE SAME QUESTION `disagreements` ASKS, and the difference is the whole
// reason it is a separate function and a separate bookmark kind. `disagreements` is
// RELATIVE: the engine wants a different move HERE, so swap it. This one is ABSOLUTE:
// the position the user's move leads to is bad, whatever the best move at it happens to
// be. The two are independent: a move can be the engine's own first choice and still hand
// over a position worth −1.0, because the move that lost it was played five plies earlier.
// That case produces NO disagreement marker anywhere, so the disagreement promotion alone
// never finds such a line.
//
// So the finding is a pointer at a LINE, not a verdict on a move, and everything that
// reads it has to keep that straight: see the 'weak' branches in toMarkdown and on the
// bookmarks screen.
//
// Same sign trap as `disagreements`, and the same refusal to guess: `e.eval` is
// WHITE-POSITIVE, so in a Black deck a BAD position for the user is a LARGE POSITIVE
// number. `+1.0` in the French is the finding; `−1.0` is the user winning.
//
// And the eval is the one recorded AFTER the user's move (the position handed over),
// which is precisely what "your line reaches" means. It is not a measurement of the move.
//
// ONE entry per POSITION, the worst of them, for the same reason disagreements is: one
// board, one question.
//
// Pure: `evals` is collectTab().evals, `color` the deck's, `thresholdPawns` a positive
// number of pawns (0.6 meaning "−0.60 or worse for me"). Returns worst first.
export function weakPositions(evals, color, thresholdPawns = 0.6){
  if(color !== 'w' && color !== 'b')
    throw new Error(`weakPositions needs the deck color ('w' or 'b'), got ${color}`);
  const sign = color === 'w' ? 1 : -1;      // display number → the user's side
  const floor = cp(Math.abs(thresholdPawns));
  const worst = new Map();
  for(const e of evals || []){
    const shown = pawnsOf(e.eval);
    if(shown === null) continue;            // a marker that names a move and no number
    const positionCp = cp(shown) * sign;    // the user's side, negative = worse for the user
    if(positionCp > -floor) continue;
    // The better move, when the same marker happens to name one. It is extra information
    // on the card, never the point of it — `bestKnown && bestSan` exactly as in
    // disagreements, so `=` (the engine agreed) and an older-format marker both give nothing.
    const theirs = e.bestKnown && e.bestSan ? pawnsOf(e.bestEval) : null;
    const cand = { fenKey: e.fenKey, fen: e.fen, san: e.san, evalText: e.eval, positionCp,
                   bestSan: e.bestKnown && e.bestSan ? e.bestSan : '',
                   bestEval: e.bestEval || '',
                   lossCp: theirs === null ? 0 : Math.max(0, (cp(theirs) - cp(shown)) * sign),
                   depth: e.depth, engine: e.engine };
    const prev = worst.get(e.fenKey);
    if(!prev || cand.positionCp < prev.positionCp) worst.set(e.fenKey, cand);
  }
  return [...worst.values()].sort((a, b) => a.positionCp - b.positionCp);
}

// ---------- bookmarks the files have already answered ----------
//
// A bookmark is a note about the PGN files, and the PGN files are edited on a real
// keyboard, which is the whole point of the list. So the decision routinely gets made
// somewhere else than in the app, and the app must notice it instead of listing the
// bookmark as outstanding forever.
//
// A bookmark is SETTLED when the folder no longer holds the question open:
//
//   'marker'   — a [%tab] omit sits at that position rejecting the very move the
//                bookmark was weighing. The user kept the line and said no to the other.
//   'replaced' — the position no longer expects the user's move: either the card is
//                gone, or its `expected` has lost one of the sans the bookmark was about.
//                The move was swapped for something else, so the bookmark's question no
//                longer has a subject.
// A 'weak' finding settles by the same three tests and that is deliberate, even though
// its question ("this line goes badly") is not strictly the one any of them answers. All
// three are the user having DECIDED something about that move on purpose (rejecting the
// alternative, validating the move, or swapping it out), and a to-do list that cannot be
// closed by a deliberate act is a to-do list that only grows. The other way to close one
// is the Delete button, which is what it is for.
//
//   'validated' — a [%tab ok …] sits on the user's own move at that position. A
//                bookmark asks "should I be playing the engine's move instead?", and a
//                validation is that question answered by a stronger search than the one
//                that raised it. It has to be on a move the bookmark was ABOUT: a
//                validation of some other move at the same position says nothing.
//
// 'engine' and 'played' settle by the same test: a 'played' bookmark's `suggested` is the
// user's own move, and the marker written to reject it carries exactly that san.
//
// Detection only; the caller clears. There is no confirmation banner (the user already
// made the decision in the files): refreshTabState removes them on the scan, leaving out a
// "replaced" one whose position has left the deck, which a half-synced file can also cause.
export const SETTLED_MARKER = 'marker';
export const SETTLED_REPLACED = 'replaced';
export const SETTLED_VALIDATED = 'validated';

// ---------- one bad-line finding per DECISION, not one per ply ----------
//
// `weakPositions` flags every one of the user's moves that sits below the floor, which is
// the right question asked at the wrong grain: a Winawer that stays at −0.7 for twelve
// plies is twelve findings, all of them the same decision made once at move three.
//
// Measured on a real repertoire: thirteen bad-line bookmarks are THREE decisions: the Winawer (4 cards, falling at 3…Bb4), the King's
// Gambit itself (4 cards, 2.f4), and one real repair inside a chosen line (5 cards, 6.d4
// −1.0 where 6.Nxg4 is half a pawn better). The one card worth looking at is buried
// under twelve saying the same thing.
//
// THE GROUPING KEY IS THE MOVE THE CARD IS ABOUT — `fix` where the files name a better
// move, else the biggest fall (`worst`). Not the bookmarked position: the whole point is
// that the bookmarked positions differ while the decision behind them does not. The key is
// built by the caller, which is the only side that can walk the line; this stays pure.
//
// A finding with NO key is never dropped. One measured move on the route and there is
// nothing to group it by, and silently losing a finding is much worse than showing two.

/**
 * Which of a set of bad-line findings are duplicates of another one's decision.
 *
 * `records` is [{ id, key, cp, depth }] — `key` the decision it belongs to (null when it
 * has none), `cp` how bad the position is from the user's side (negative is worse),
 * `depth` how many of the user's moves the route holds.
 *
 * The survivor of a group is the WORST position on it, and the EARLIEST of those on a tie
 * — a shorter walk reading to the same verdict is the better card. Returns a Set of the
 * ids to drop; never mutates, never touches I/O.
 */
export function collapseWeakFindings(records){
  const best = new Map();
  for(const r of records || []){
    if(!r || !r.key) continue;
    const prev = best.get(r.key);
    if(!prev || r.cp < prev.cp || (r.cp === prev.cp && r.depth < prev.depth)) best.set(r.key, r);
  }
  const keep = new Set([...best.values()].map(r => r.id));
  const drop = new Set();
  for(const r of records || []) if(r?.key && !keep.has(r.id)) drop.add(r.id);
  return drop;
}

/**
 * Which of `list`'s bookmarks this deck's files have already settled.
 *
 * `omits` is scanDeck's derived omission list for the same deck — entries keyed on the
 * REJECTED move (`suggested.san`), where a bookmark's id is keyed on the repertoire
 * moves. The two asymmetric keyings are why this is a join and not an id lookup, and
 * why a replaced move can only ever be caught by the second test: once the swap lands,
 * the sans the bookmark's id was built from are not in the tree any more.
 *
 * Returns [{ id, deckId, why }] — never mutates, never touches I/O.
 */
export function settledIn(list, deck, omits, oks){
  if(!deck) return [];
  const rejected = new Set();
  for(const o of omits || []) rejected.add(`${o.fenKey}|${o.suggested?.san}`);
  const validated = new Map();              // fenKey|san -> the deepest lock's depth (0 = none given)
  for(const k of oks || []){
    const id = `${k.fenKey}|${k.san}`;
    validated.set(id, Math.max(validated.get(id) ?? 0, Number(k.depth) || 0));
  }
  // A bookmark that REOPENED a lock (promoteEvalBookmarks' reopenPawns) is settled
  // only by a lock at least as deep as the search that reopened it: locking the move again there.
  const lockSettles = (b, san) => validated.has(`${b.fenKey}|${san}`)
    && (!b.reopened?.depth || validated.get(`${b.fenKey}|${san}`) >= b.reopened.depth);

  // A deck that failed to load, or built no cards from the files it has, makes "the
  // user's move is not expected here" true of every bookmark in it — and the banner would
  // then offer to wipe the lot. The replacement test is only meaningful against a deck
  // that actually read.
  const loaded = !!(deck.sources?.length && deck.cards?.length);
  const byKey = loaded ? new Map(deck.cards.map(c => [c.key, c])) : null;

  const out = [];
  for(const b of list || []){
    if(b.deckId !== deck.id) continue;
    // A KIND THIS VERSION DOES NOT KNOW IS LEFT ALONE. Read as ordinary cards, a newer
    // kind finds no move of the user's at its positions and would all be cleared. A newer device's
    // bookmark is that device's business; only it can say it is settled.
    if(b.kind && !KNOWN_KINDS.has(b.kind)) continue;
    // Smart Trim: settled once the rare move is gone from the files — the position after
    // it is no longer a card. (Its move is the OPPONENT's, so the tests below do not apply.)
    // A side line: settled once its move is no longer an UNMARKED variation at
    // the position — dropped, kept as a side line, or made the main line.
    if(isShort(b)) continue;             // main.js › shortLineSync reads the files for these
    if(isWon(b)) continue;               // …and wonLineSync for these (a lock must not settle one: it would come straight back)
    if(isBranch(b)){
      // Settled once a repertoire line plays it: read from the position it leads to.
      if(loaded && b.after && (byKey.has(b.after) || byKey.get(b.fenKey)?.expected?.some(e => e.san === b.suggested?.san)))
        out.push({ id: b.id, deckId: b.deckId, why: SETTLED_REPLACED });
      continue;
    }
    if(isSideline(b)){
      const card = loaded ? byKey.get(b.fenKey) : null;
      if(loaded && !(card?.refs || []).includes(b.suggested?.san))
        out.push({ id: b.id, deckId: b.deckId, why: SETTLED_REPLACED });
      continue;
    }
    if(isTrim(b)){
      if(loaded && b.trim?.afterKey && !byKey.has(b.trim.afterKey))
        out.push({ id: b.id, deckId: b.deckId, why: SETTLED_REPLACED });
      continue;
    }
    // A manual bookmark names no second move, so no omit marker can be ABOUT it — the
    // `undefined` this would otherwise look up could only ever match by accident.
    if(b.suggested?.san && rejected.has(`${b.fenKey}|${b.suggested.san}`)){
      out.push({ id: b.id, deckId: b.deckId, why: SETTLED_MARKER });
      continue;
    }
    // Every move the bookmark was weighing on the user's side has been checked properly.
    // `every`, not `some`: a conflict bookmark can name two, and one validated move
    // does not answer a question about the other.
    const mine = (b.repertoire || []).map(r => r.san);
    if(mine.length && mine.every(san => lockSettles(b, san))){
      out.push({ id: b.id, deckId: b.deckId, why: SETTLED_VALIDATED });
      continue;
    }
    if(!loaded) continue;
    const card = byKey.get(b.fenKey);
    if(!card || !(b.repertoire || []).every(r => card.expected.some(e => e.san === r.san)))
      out.push({ id: b.id, deckId: b.deckId, why: SETTLED_REPLACED });
  }
  return out;
}

// Used by store.putBookmarks(list, base): a writer's own changes onto the list as it is now.
/** Pure: `next` was made from `base`; apply its changes to `cur`. Pure, so the smoke test reaches it. */
export function rebaseBookmarks(base, next, cur){
  const same = (a, b) => a.length === b.length && a.every((x, i) => x.id === b[i].id && JSON.stringify(x) === JSON.stringify(b[i]));
  if(same(base, cur)) return next;                    // nobody wrote meanwhile: exactly as asked
  const baseById = new Map(base.map(b => [b.id, JSON.stringify(b)]));
  const nextIds = new Set(next.map(b => b.id));
  const gone = new Set(base.filter(b => !nextIds.has(b.id)).map(b => b.id));
  const mine = new Map(next.filter(b => baseById.get(b.id) !== JSON.stringify(b)).map(b => [b.id, b]));
  const out = [];
  for(const b of cur){
    if(gone.has(b.id)) continue;
    if(mine.has(b.id)){ out.push(mine.get(b.id)); mine.delete(b.id); }
    else out.push(b);
  }
  for(const b of mine.values()) out.push(b);         // new ones, in the caller's order
  return out;
}

