// Node smoke test for the pure logic (no DOM, no IndexedDB, no engine).
//   node test/smoke.mjs

import { buildDeck, normalizePgn, posKey, BUILD_V } from '../src/repertoire.js';
import { buildTree, rowsFor, runFrom, formatRun, pathTo, cardKeysUnder,
         isConflict, ROOT_KEY } from '../src/tree.js';
import { findMove, formatLine, hasPosition, walkMoves, trailingRun } from '../src/pgnlocate.js';
import * as PW from '../src/pgnwrite.js';
import * as LINT from '../src/pgnlint.js';
import * as PF from '../src/pgnfiles.js';
import { decodePgn, encodePgn, encode1252, looks1252, sample1252 } from '../src/encoding.js';
import * as BM from '../src/bookmarks.js';
import { Chess } from 'chess.js';
import * as S from '../src/stats.js';
import * as FS from '../src/folderstore.js';
import { groupByDeck, changedFiles, fingerprintOf, mergeSources, planSync,
         isConflictCopy, isStateConflict } from '../src/foldersync.js';

let pass = 0, fail = 0;
const ok = (cond, label) => cond ? (pass++, console.log('  ok  ' + label))
                                 : (fail++, console.log('  FAIL ' + label));

console.log('\nrepertoire.js');
{
  // Two files in one deck, nested paths, an opponent variation at 2...Nc6.
  const sources = [
    { path: 'Open/Nf3.pgn',   text: '[Event "x"]\n\n1. e4 c5 2. Nf3 d6 (2... Nc6 3. d4) 3. d4 *\n' },
    { path: 'Closed/Nc3.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nc3 Nc6 3. g3 *\n' }
  ];
  const deck = buildDeck(sources, 'w');
  ok(deck.stats.errors === 0, 'sources parse with no errors');
  ok(deck.cards.length > 0, 'cards are produced');
  ok(deck.cards.every(c => c.tags.every(t => !t.includes('/') && !t.endsWith('.pgn'))),
     'tag is the bare variant name, not the nested path');
  ok(deck.cards.some(c => c.tags.includes('Nf3')), 'tag taken from the file basename');

  // The player's FIRST move is never drilled — you know what you open with.
  const start = deck.cards.find(c => c.fen.startsWith('rnbqkbnr/pppppppp'));
  ok(!start, 'the start position (move 1) is not a card');
  ok(deck.cards.every(c => c.fen.split(' ')[5] !== '1'),
     'no card sits on fullmove 1');
  ok(deck.cards.some(c => c.expected.some(e => e.san === 'Nf3')),
     'the second move IS drilled');

  // Opponent variations ARE drilled: after 1.e4 c5 2.Nf3, Black's 2...Nc6 sideline
  // must give White a card for 3.d4.
  const afterNc6 = deck.cards.find(c =>
    c.fen.includes(' w ') && c.expected.some(e => e.san === 'd4') && c.fen.split(' ')[5] === '3');
  ok(!!afterNc6, 'opponent variation creates a card for the prepared reply');

  // Lines: Nf3 mainline, the Nc6 sideline, and the Nc3 file = 3 leaves. First moves
  // are excluded from their keys, and every key is a real card.
  ok(deck.lines.length === 3, `one line per leaf (got ${deck.lines.length})`);
  const cardKeys = new Set(deck.cards.map(c => c.key));
  ok(deck.lines.every(l => l.keys.every(k => cardKeys.has(k))),
     'every line key is a drilled card');
  ok(deck.lines.every(l => l.keys.length >= 1), 'no empty lines');

  ok(normalizePgn('1. e4 {good} $1 *').includes('$1 {good}'),
     '{comment} $NAG ordering is normalized');

  // Legacy {name, text} inputs still work.
  const legacy = buildDeck([{ name: 'X/Nf3.pgn', text: '1. e4 c5 2. Nf3 d6 3. d4 *' }], 'w');
  ok(legacy.stats.errors === 0 && legacy.cards.length > 0, 'legacy {name,text} input still accepted');

  ok(deck.buildV === BUILD_V, 'a build stamps the card-shape version it produced');
}

console.log('\nthe move that reached the position (card.prev)');
{
  // The opponent's last move is not in the position, and one case needs it: after a
  // double pawn step, en passant is legal for exactly one move and the pawn looks
  // like any other pawn standing there.
  const d = buildDeck([{ path: 'x.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nf3 d6 3. d4 *\n' }], 'w');
  const afterC5 = d.cards.find(c => c.expected.some(e => e.san === 'Nf3'));
  ok(afterC5.prev?.uci === 'c7c5', "the card carries the move that reached it");
  ok(afterC5.prev.fen.split(' ')[1] === 'b', 'and the position it was played from');
  ok(new Chess(afterC5.prev.fen).move({ from: 'c7', to: 'c5' }).san === 'c5',
     'prev.fen + prev.uci really is the move into the card');

  // A variation starts from the move its parent was reached by, not from nothing.
  const v = buildDeck([{ path: 'v.pgn',
    text: '[Event "x"]\n\n1. e4 c5 2. Nf3 d6 (2... Nc6 3. d4) 3. d4 *\n' }], 'w');
  const afterNc6 = v.cards.find(c => c.fen.split(' ')[5] === '3' &&
                                     c.expected.some(e => e.san === 'd4') &&
                                     c.fen.includes('2n5'));
  ok(afterNc6?.prev?.uci === 'b8c6', 'an opponent variation carries its own last move');

  // Two move orders, one position: no single last move is true of it, so the card
  // claims none — the highlight would otherwise say the opponent played something
  // they did not.
  // (1.d4 Nf6 2.Nf3 e6 and 1.d4 e6 2.Nf3 Nf6 are the same position with White to
  // move, reached by ...e6 in one order and ...Nf6 in the other.)
  const t = buildDeck([
    { path: 'a.pgn', text: '[Event "x"]\n\n1. d4 Nf6 2. Nf3 e6 3. c4 *\n' },
    { path: 'b.pgn', text: '[Event "x"]\n\n1. d4 e6 2. Nf3 Nf6 3. c4 *\n' }
  ], 'w');
  const merged = t.cards.find(c => c.expected.some(e => e.san === 'c4') &&
                                   c.fen.split(' ')[5] === '3');
  ok(!!merged, 'the two move orders reach one card');
  ok(merged.prev === null, 'a position reached two ways carries no last move');
  ok(merged.prevWays === 2, 'but it counts the ways, so the drill can say why');
  ok(afterC5.prevWays === 1, 'a position reached one way says so too');

  // The case the whole feature exists for: en passant. The target square is part of
  // the position key, and only the double step that created it can produce that key —
  // so an e.p. card can never be one of the ambiguous ones, whatever the move order.
  const ep = buildDeck([
    { path: 'a.pgn', text: '[Event "x"]\n\n1. e4 e6 2. e5 d5 3. exd6 *\n' },
    { path: 'b.pgn', text: '[Event "x"]\n\n1. e4 d5 2. e5 e6 3. d4 *\n' }
  ], 'w');
  const capture = ep.cards.find(c => c.expected.some(e => e.san === 'exd6'));
  ok(capture.key.split(' ')[3] === 'd6', 'the e.p. square is part of the position key');
  ok(capture.prev?.uci === 'd7d5' && capture.prevWays === 1,
     'so the e.p. card keeps its last move even across move orders');

  // The first card of a Black deck is a reply to White's second move, and White's
  // second move is what reached it.
  const b = buildDeck([{ path: 'ck.pgn', text: '[Event "x"]\n\n1. e4 c6 2. d4 d5 *\n' }], 'b');
  const afterD4 = b.cards.find(c => c.expected.some(e => e.san === 'd5'));
  ok(afterD4?.prev?.uci === 'd2d4', 'a Black card carries White\'s move into it');
}

console.log('\ncolor purity (a deck only ever holds one side\'s cards)');
{
  // Shaped like a BLACK repertoire: Black's replies are the mainline and the
  // alternatives sit at WHITE's moves.
  const blackRep = { path: 'Caro-Kann.pgn', text: `[Event "Caro-Kann"]

1. e4 c6 2. d4 (2. Nf3 d5 3. Nc3 Bg4) (2. Nc3 d5 3. Nf3 Bg4) (2. c4 d5 3. exd5 cxd5)
d5 3. Nc3 (3. e5 Bf5 4. Nf3 e6) (3. exd5 cxd5 4. Bd3 Nc6) (3. f3 dxe4 4. fxe4 e5)
dxe4 4. Nxe4 Bf5 5. Ng3 Bg6 *
` };

  const asWhite = buildDeck([blackRep], 'w');
  const asBlack = buildDeck([blackRep], 'b');
  const sides = deck => new Set(deck.cards.map(c => c.fen.split(' ')[1]));

  ok([...sides(asWhite)].join() === 'w', 'a White deck contains only White-to-move cards');
  ok([...sides(asBlack)].join() === 'b', 'a Black deck contains only Black-to-move cards');
  ok(asBlack.cards.length > asWhite.cards.length,
     'the correct color yields more cards (opponent variations are drilled)');

  // 1...c6 is Black's reply to move 1: excluded. But the reply to EVERY White second
  // move is drilled — 2.d4 d5, 2.Nf3 d5, 2.Nc3 d5, 2.c4 d5 all merge into cards.
  ok(asBlack.cards.every(c => c.fen.split(' ')[5] !== '1'),
     "Black's reply to move 1 is not drilled");
  ok(asBlack.cards.some(c => c.expected.some(e => e.san === 'd5')),
     "Black's second-move replies are drilled");

  // One line per leaf: the mainline plus 6 opponent alternatives = 7.
  ok(asBlack.lines.length === 7, `black repertoire has 7 leaves (got ${asBlack.lines.length})`);

  // A swap is a rebuild from sources, so it must equal a fresh build for that color.
  const rebuilt = buildDeck([blackRep], 'b');
  ok(rebuilt.cards.length === asBlack.cards.length,
     'rebuilding for the other color is deterministic (no accumulation)');
}

console.log('\nstats.js');
{
  const DAY = 86400000;
  const now = new Date('2026-08-09T20:00:00').getTime();   // local time on purpose
  const card = k => ({ key: k, fen: '', expected: [], tags: [] });
  const deck = { cards: [card('a'), card('b'), card('c'), card('d')] };

  // a: mastered & not due, b: learning & overdue, c: learning & due later, d: unseen
  const progress = {
    a: { due: new Date(now + 20 * DAY).toISOString(), stability: 40 },
    b: { due: new Date(now - 2 * DAY).toISOString(),  stability: 3 },
    c: { due: new Date(now + 2 * DAY).toISOString(),  stability: 10 }
  };

  const b = S.deckBreakdown(deck, progress, now);
  ok(b.mastered === 1 && b.learning === 2 && b.new === 1, 'breakdown splits mastered/learning/new');
  ok(b.due === 2, 'due counts the overdue card and the unseen one');
  ok(b.masteryPct === 25, 'mastery is a percentage of the whole deck');
  ok(b.seenPct === 75, 'seen percentage counts every started card');
  ok(S.cardState(undefined) === 'new', 'a card with no record is new');
  ok(S.cardState({ stability: S.MATURE_STABILITY }) === 'mastered',
     'the mature threshold is inclusive');

  // Lines: learned means every key seen, whatever the stability.
  const withLines = { ...deck, lines: [
    { tag: 'x', keys: ['a', 'b'] },      // both seen -> learned
    { tag: 'y', keys: ['a', 'd'] },      // d unseen  -> not learned
    { tag: 'z', keys: ['c'] }            // seen      -> learned
  ] };
  const lb = S.lineBreakdown(withLines, progress);
  ok(lb.total === 3 && lb.learned === 2, 'a line is learned once every position is seen');
  ok(S.lineBreakdown(deck, progress).total === 0, 'a deck without lines reports zero, not NaN');

  // Unseen cards must NOT sit in today's bar — hundreds of them would dwarf the
  // scheduled days into invisible 1-pixel bars. They are reported separately as `fresh`.
  const fc = S.forecast(deck, progress, now);
  ok(fc.buckets.length === 7, 'forecast covers seven days');
  ok(fc.buckets[0].count === 1, 'today holds only the overdue card');
  ok(fc.fresh === 1, 'unseen cards are counted separately, not charted');
  ok(fc.buckets[2].count === 1, 'a card due in two days lands in that bucket');
  ok(fc.buckets.reduce((n, x) => n + x.count, 0) === 2, 'cards beyond the window are not shown');

  // Streak: studied on each of the last 3 days but not yet today. Being partway
  // through today must not read as a broken streak.
  const days = {};
  for(const i of [1, 2, 3]) days[S.dayKey(S.addDays(now, -i))] = { n: 5, ok: 4 };
  ok(S.streak(days, now) === 3, 'streak survives a today that has not been studied yet');
  days[S.dayKey(now)] = { n: 2, ok: 2 };
  ok(S.streak(days, now) === 4, 'studying today extends the streak');
  ok(S.reviewsOn(days, now) === 2, 'reviews today read from the day tally');

  const gap = { [S.dayKey(S.addDays(now, -2))]: { n: 5, ok: 5 } };
  ok(S.streak(gap, now) === 0, 'a whole missed day breaks the streak');

  const acc = S.accuracy(days, now, null);
  ok(acc.n === 17 && acc.ok === 14, 'all-time accuracy sums every day');
  ok(S.accuracy({}, now, null).pct === null, 'accuracy is null, not NaN, with no reviews');

  // The accuracy ring reads a span of ONE — today only, the same day scope as
  // the goal ring beside it.
  const today1 = S.accuracy(days, now, 1);
  ok(today1.n === 2 && today1.ok === 2 && today1.pct === 100,
     'a span of 1 is today alone, not the last few days');
  const noneYet = { ...days };
  delete noneYet[S.dayKey(now)];
  ok(S.accuracy(noneYet, now, 1).pct === null,
     'before the first answer of the day the ring has null, which it shows as a dash');
  ok(S.accuracy(noneYet, now, 1).n === 0, 'and nothing is counted from yesterday into it');

  // Day tallies: new moves and completed lines ride along with each review.
  let rec = S.recordReview({}, new Date(now), false);
  ok(rec[S.dayKey(now)].n === 1 && rec[S.dayKey(now)].ok === 0, 'a wrong answer counts as a review');
  rec = S.recordReview(rec, new Date(now), true, { isNew: true, linesCompleted: 2 });
  const today = rec[S.dayKey(now)];
  ok(today.n === 2 && today.new === 1 && today.lines === 2,
     'first-time reviews and completed lines are tallied');
  const legacyDay = S.recordReview({ [S.dayKey(now)]: { n: 3, ok: 2 } }, new Date(now), true);
  ok(legacyDay[S.dayKey(now)].new === 0, 'older tallies (no `new`) still read');

  // "Recently played" counts only sessions on the deck alone.
  const dd = S.recordReview(S.recordReview({}, new Date('2026-10-13T10:00'), true, { direct: true }),
                            new Date('2026-10-14T10:00'), true, { direct: false });
  ok(S.lastDirectDay(dd) === '2026-10-13', 'last played: a session across decks does not count');
  ok(S.lastDirectDay({ '2026-10-01': { n: 2, ok: 1 }, '2026-10-02': { n: 0, ok: 0 } }) === '2026-10-01',
     'last played: an older day record counts any review');
  ok(S.lastDirectDay({}) === '', 'last played: never played is empty');

  const merged = S.mergeDays([{ x: { n: 1, ok: 1, new: 1, lines: 1 } }, { x: { n: 2, ok: 0 } }]);
  ok(merged.x.n === 3 && merged.x.ok === 1 && merged.x.new === 1 && merged.x.lines === 1,
     'day tallies merge across decks, old records counting as zero');

  // History rows: newest first, only days with activity, extras defaulted.
  const hist = {
    [S.dayKey(now)]: { n: 4, ok: 3, new: 2, lines: 1 },
    [S.dayKey(S.addDays(now, -2))]: { n: 6, ok: 6 }
  };
  const rows = S.recentDays(hist, now, 30);
  ok(rows.length === 2, 'recentDays keeps only studied days');
  ok(rows[0].n === 4 && rows[1].n === 6, 'rows come newest first');
  ok(rows[1].new === 0 && rows[1].lines === 0, 'missing day fields default to zero');

  ok(S.deckBreakdown({ cards: [] }, {}, now).masteryPct === 0, 'an empty deck is 0%, not NaN');
}

console.log('\nfolderstore.js — merging two devices');
{
  const older = { due: '2026-08-01T10:00:00Z', last_review: '2026-07-30T10:00:00Z', stability: 5 };
  const newer = { due: '2026-08-10T10:00:00Z', last_review: '2026-08-05T10:00:00Z', stability: 9 };

  const m = FS.mergeCards({ a: older, b: newer }, { a: newer, c: older });
  ok(m.a.stability === 9, 'the later review wins per card');
  ok(m.b.stability === 9 && m.c.stability === 5, 'cards unique to either side are kept');

  const unseen = { due: '2026-08-10T10:00:00Z', stability: 0 };   // no last_review yet
  ok(FS.mergeCards({ a: unseen }, { a: newer }).a.stability === 9,
     'a record with no last_review loses to a reviewed one');

  const days = FS.mergeDayTallies(
    { '2026-08-01': { n: 10, ok: 9 }, '2026-08-02': { n: 3, ok: 3 } },
    { '2026-08-01': { n: 4, ok: 4 },  '2026-08-03': { n: 7, ok: 5 } });
  ok(days['2026-08-01'].n === 10, 'the fuller day tally wins (no double counting)');
  ok(days['2026-08-02'].n === 3 && days['2026-08-03'].n === 7, 'days unique to either side are kept');

  // Round trip through the file format.
  const text = FS.serializeProgressFile('Sicilian-w', { a: newer }, { '2026-08-01': { n: 1, ok: 1 } });
  const back = FS.parseProgressFile(text);
  ok(back && back.cards.a.stability === 9 && back.days['2026-08-01'].n === 1,
     'progress files round-trip');
  ok(FS.parseProgressFile('{ torn') === null, 'a torn write parses to null, not a crash');
  ok(FS.parseProgressFile('{"format":"other","cards":{}}') === null, 'foreign JSON is rejected');

  const whole = FS.mergeProgressFile(
    { cards: { a: older }, days: {} },
    { cards: { a: newer }, days: { '2026-08-01': { n: 1, ok: 0 } } });
  ok(whole.cards.a.stability === 9 && whole.days['2026-08-01'].n === 1,
     'file-level merge combines cards and days');

  ok(FS.sameState({ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 }), 'sameState ignores key order');
  ok(!FS.sameState({ a: 1 }, { a: 2 }), 'sameState sees real differences');
}

console.log('\nfolderstore.js — answers counted per device');
{
  const at = new Date('2026-12-28T20:00'), K = '2026-12-28';
  const play = (days, n, device) => { for(let i = 0; i < n; i++) days = S.recordReview(days, at, i % 2 === 0, { device, direct: true }); return days; };
  const laptop = play({}, 20, 'aa'), phone = play({}, 7, 'bb');
  ok(laptop[K].n === 20 && laptop[K].by.aa.n === 20, 'the day keeps its total beside the count of each device');
  const both = FS.mergeDayTallies(laptop, phone);
  ok(both[K].n === 27 && both[K].ok === 14 && both[K].d === 27, '20 on one device and 7 on the other are 27');
  ok(FS.sameState(both, FS.mergeDayTallies(phone, laptop)), 'whichever side merges');
  ok(FS.sameState(FS.mergeDayTallies(both, phone), both) && FS.sameState(FS.mergeDayTallies(both, both), both),
     'merging again adds nothing');
  const more = play(both, 1, 'bb');
  ok(more[K].n === 28 && more[K].by.bb.n === 8 && both[K].by.bb.n === 7, 'the next answer adds to its own device only');
  const old = { [K]: { n: 5, ok: 4, new: 1, lines: 0, d: 5 } };
  const on = play(old, 2, 'aa');
  ok(on[K].n === 7 && on[K].by[''].n === 5, 'a day begun before the per-device count keeps its answers');
  ok(FS.mergeDayTallies(old, play(old, 1, 'bb'))[K].n === 6, 'against an older day the larger count wins');
  ok(FS.mergeDayTallies(on, play(old, 1, 'bb'))[K].n === 8, 'its answers are not counted twice');
  const tie = FS.mergeDayTallies({ [K]: { n: 7, ok: 4 } }, phone);
  ok(tie[K].by?.bb.n === 7, 'a tie keeps the side that knows its devices');
}

console.log('\nfolderstore.js — erased progress, damaged files, conflict copies');
{
  const card = when => ({ due: when, last_review: when, stability: 1 });
  const erased = '2026-12-28T12:00:00.000Z';
  const m = FS.mergeProgressFile({ cards: { c: card('2026-12-28T13:00:00.000Z') }, days: {}, erased },
    { cards: { a: card('2026-12-27T10:00:00.000Z') }, days: { '2026-12-27': { n: 1, ok: 1 } } });
  ok(!m.cards.a && m.cards.c && m.days['2026-12-27'].n === 1 && m.erased === erased,
     'an erased card does not come back from another copy; later answers and the history stay');
  ok(FS.parseProgressFile(FS.serializeProgressFile('French-b', {}, {}, { erased })).erased === erased, 'the time travels in the file');
  ok(!('erased' in FS.parseProgressFile(FS.serializeProgressFile('French-b', {}, {}))), 'and only when there is one');

  // "Erase progress" on a device whose clock is a year ahead.
  const ahead = '2027-12-28T12:00:00.000Z', at = s => Date.parse(s);
  const seen = FS.mergeProgressFile({ cards: { a: card('2026-12-27T10:00:00.000Z') }, days: {} },
    { cards: {}, days: {}, erased: ahead }, at('2026-12-28T12:00:00.000Z'));
  ok(!seen.cards.a && seen.erased === erased && seen.erasedWas === ahead,
     'an erase from a clock that is ahead still erases, with the time of the device that sees it');
  const later = { ...seen, cards: { a: card('2026-12-29T10:00:00.000Z') } };
  const saved = FS.parseProgressFile(FS.serializeProgressFile('French-b', later.cards, {}, later));
  ok(FS.mergeProgressFile(later, saved, at('2026-12-29T11:00:00.000Z')).cards.a, 'the next answers stay');
  const wrong = { cards: {}, days: {}, erased: ahead };
  for(const [x, y] of [[wrong, saved], [saved, wrong]])
    for(const now of ['2026-12-29T12:00:00.000Z', '2027-12-29T12:00:00.000Z']){
      const m2 = FS.mergeProgressFile(x, y, at(now));
      ok(m2.cards.a && m2.erased === erased && m2.erasedWas === ahead, 'also on the device with the wrong clock, and in any order');
    }

  const D = 'Black/French', P = `${D}/.b-French.json`;
  const C = `${D}/.b-French.sync-conflict-20261228-214200-7KXPQ2A.json`;
  ok(FS.conflictOriginal(C) === P, 'Syncthing conflict name → the file it copies');
  ok(FS.conflictOriginal(`${D}/.b-French (Alex's conflicted copy 2026-12-28).json`) === P, 'Dropbox too');
  ok(isStateConflict(C) && !isStateConflict(P) && !isStateConflict(`${D}/French.sync-conflict-20261228-214200-7KXPQ2A.pgn`),
     'only a copy of a progress file counts');
  const disk = { [P]: FS.serializeProgressFile('French-b', { a: card(erased) }, {}),
                 [C]: FS.serializeProgressFile('French-b', { b: card(erased) }, {}) };
  const be = { async readFile(_r, p){ return disk[p] ?? null; }, async writeFile(_r, p, t){ disk[p] = t; },
               async deleteFile(_r, p){ delete disk[p]; } };
  const copies = await FS.readConflictCopies(be, {}, 'French-b', D, [C, 'White/French/.w-French.sync-conflict-20261228-214200-7KXPQ2A.json']);
  ok(copies.length === 1 && copies[0].state.cards.b, 'a deck reads its own conflict copies only');
  const merged = FS.mergeProgressFile(FS.parseProgressFile(disk[P]), copies[0].state);
  await FS.dropConflictCopies(be, {}, 'French-b', D, copies, merged);
  ok(C in disk, 'a copy stays until the deck\'s file holds what it held');
  await FS.writeDeckState(be, {}, 'French-b', D, merged.cards, merged.days);
  await FS.dropConflictCopies(be, {}, 'French-b', D, copies, merged);
  ok(!(C in disk) && FS.parseProgressFile(disk[P]).cards.b, 'and goes once it does');

  disk[P] = '{ torn';
  const bad = await FS.readDeckState(be, {}, 'French-b', D);
  ok(bad.damaged === '{ torn' && !bad.failed, 'a damaged file is noticed');
  await FS.writeDeckState(be, {}, 'French-b', D, merged.cards, merged.days, { damaged: bad.damaged });
  ok(Object.keys(disk).some(p => p.startsWith('.tabiya/damaged/b-French-') && disk[p] === '{ torn') && FS.parseProgressFile(disk[P]),
     'and copied aside before it is replaced');
}

console.log('\nfolderstore.js — where a deck\'s progress lives, and the two migrations');
{
  ok(FS.progressFileName('French-w') === 'w-French', 'color moves to the front');
  ok(FS.progressFileName('Caro-Kann-b') === 'b-Caro-Kann', 'hyphenated openings keep their name intact');
  ok(FS.deckProgressPath('White/French', 'French-w') === 'White/French/.w-French.json',
     'the file goes inside the deck\'s own folder');
  ok(FS.deckProgressPath('White', 'Italian-w') === 'White/.w-Italian.json',
     'a deck with no folder of its own keeps its file beside the PGN');
  ok(FS.deckProgressPath('White/French', 'French-w').split('/').pop().startsWith('.'),
     'the progress file is hidden');
  ok(FS.legacyProgressPaths('French-w').join() ===
     '.tabiya/progress/w-French.json,.tabiya/progress/French-w.json',
     'both older locations are still known');

  // A fake backend holding only an oldest-named file: reads must fall back to it, and the
  // next write must create the new one and remove the old.
  const text = FS.serializeProgressFile('French-w', { a: { due: '2026-08-01T10:00:00Z', stability: 2 } }, {});
  const disk = { '.tabiya/progress/French-w.json': text };
  const deleted = [];
  const backend = {
    async readFile(_ref, path){ return disk[path] ?? null; },
    async writeFile(_ref, path, t){ disk[path] = t; },
    async deleteFile(_ref, path){ deleted.push(path); delete disk[path]; }
  };
  const DIR = 'White/French';

  const r = await FS.readDeckState(backend, {}, 'French-w', DIR);
  ok(r.state !== null && r.legacy === true, 'an oldest-named file is found in its old home and flagged legacy');

  await FS.writeDeckState(backend, {}, 'French-w', DIR, r.state.cards, r.state.days, { cleanLegacy: true });
  ok('White/French/.w-French.json' in disk, 'the write lands in the opening folder');
  ok(deleted.includes('.tabiya/progress/French-w.json'), 'the old file is cleaned up');

  const r2 = await FS.readDeckState(backend, {}, 'French-w', DIR);
  ok(r2.legacy === false && r2.state.cards.a.stability === 2, 'after migration the new file is read directly');

  // Without cleanLegacy (the per-review debounced save) nothing extra is deleted.
  const before = deleted.length;
  await FS.writeDeckState(backend, {}, 'French-w', DIR, r2.state.cards, r2.state.days);
  ok(deleted.length === before, 'routine saves do not re-attempt the legacy delete');

  const missing = await FS.readDeckState(backend, {}, 'Nimzo-b', 'Black/Nimzo');
  ok(missing.state === null && missing.legacy === false, 'a deck with no file reads as empty, not legacy');

  // The ugly ordering: the NEW file already exists (this device migrated) and then
  // Syncthing delivers a file in the older location from a device that still writes it there.
  disk['.tabiya/progress/w-French.json'] = FS.serializeProgressFile('French-w',
    { b: { due: '2026-08-02T10:00:00Z', last_review: '2026-08-01T10:00:00Z', stability: 7 } },
    { '2026-07-31': { n: 4, ok: 2 } });
  const both = await FS.readDeckState(backend, {}, 'French-w', DIR);
  ok(both.legacy === true, 'a late-arriving file in an old location is noticed after the move');
  ok(both.state.cards.a && both.state.cards.b, 'cards from both files survive the merge');
  ok(both.state.days['2026-07-31'].n === 4, 'day tallies from the stray file survive too');

  // Reading every deck's files in one call gives the same answers as one by one.
  {
    const asked = [];
    const batch = { ...backend, async readFile(){ throw new Error('read one by one'); },
      async readFiles(_r, paths){ asked.push(...paths); return new Map(paths.map(p => [p, disk[p] ?? null])); } };
    const decks = [{ id: 'French-w', dir: DIR }, { id: 'Nimzo-b', dir: 'Black/Nimzo' }];
    const texts = await FS.readStateTexts(batch, {}, decks);
    ok(asked.length === 6, 'one call asks for every place a deck\'s progress can be');
    const same = await FS.readDeckState(batch, {}, 'French-w', DIR, texts);
    ok(JSON.stringify(same) === JSON.stringify(both), 'the batch read merges like the single reads');
    const none = await FS.readDeckState(batch, {}, 'Nimzo-b', 'Black/Nimzo', texts);
    ok(none.state === null && !none.failed, 'a deck with no file is empty, not failed');
    texts.set('White/French/.w-French.json', new Error('provider said no'));
    const bad = await FS.readDeckState(batch, {}, 'French-w', DIR, texts);
    ok(bad.failed === true && bad.state === null, 'an unreadable file is reported as failed, not as missing');
    ok(await FS.readStateTexts(backend, {}, decks) === null, 'a backend without the call reads one by one');
  }

  // An opening whose PGNs left the folder: the copies in an older location go, the file
  // beside the PGNs stays for them to come back to (it went by itself if the folder did).
  disk['White/French/.w-French.json'] = text;
  disk['.tabiya/progress/w-French.json'] = text;
  await FS.removeDeckState(backend, {}, 'French-w');
  ok('White/French/.w-French.json' in disk && !('.tabiya/progress/w-French.json' in disk),
     'removing a deck clears the older locations only, never the progress file beside the PGNs');

  // A read-only grant has no deleteFile at all; asking must not throw.
  await FS.removeDeckState({ async readFile(){ return null; } }, {}, 'French-w');
  ok(true, 'removal on a backend that cannot delete is a no-op, not a crash');

  ok(await FS.writeDeckState(backend, {}, 'French-w', null, {}, {}) === false,
     'a deck with no known folder refuses the write rather than guessing a path');
}

console.log('\nfoldersync.js — folder layout');
{
  const entries = [
    { path: 'White/Sicilian/Open/Nf3.pgn',   size: 10, modified: 1 },
    { path: 'White/Sicilian/Closed/Nc3.pgn', size: 10, modified: 1 },
    { path: 'Black/Caro-Kann/Advance.pgn',   size: 10, modified: 1 },
    { path: 'White/Italian.pgn',             size: 10, modified: 1 },
    { path: 'Notes/todo.pgn',                size: 10, modified: 1 },
    { path: 'White/Sicilian/.sync.pgn',      size: 10, modified: 1 },
    { path: 'White/Sicilian/readme.txt',     size: 10, modified: 1 },
    { path: '.tabiya/progress/Sicilian-w.json', size: 10, modified: 1 }
  ];
  const { decks, ignored } = groupByDeck(entries);
  const byId = Object.fromEntries(decks.map(d => [d.id, d]));

  ok(decks.length === 3, 'one deck per Opening folder');
  ok(byId['Sicilian-w'].files.length === 2, 'nested subfolders collapse into one deck');
  ok(byId['Sicilian-w'].files.map(f => f.rel).join() === 'Closed/Nc3.pgn,Open/Nf3.pgn',
     'paths are stored relative to the opening folder');
  ok(byId['Caro-Kann-b'].color === 'b', 'the Black folder sets the color');
  ok(byId['Sicilian-w'].folderPath === 'White/Sicilian', 'folderPath records where it came from');
  ok(byId['Sicilian-w'].dir === 'White/Sicilian', 'dir is the folder the deck\'s files sit in');
  ok(!!byId['Italian-w'], 'a loose .pgn directly under White becomes its own deck');
  // The one place dir and folderPath differ: a deck with no folder of its own must not
  // have White/Italian/ invented for its progress file, or the next scan would meet an
  // empty directory that looks like an opening.
  ok(byId['Italian-w'].dir === 'White' && byId['Italian-w'].folderPath === 'White/Italian',
     'a loose .pgn keeps its progress beside itself, not in a folder that does not exist');
  ok(ignored.length === 1 && ignored[0].path === 'Notes/todo.pgn',
     'files outside White/ or Black/ are reported, not silently dropped');
  ok(!JSON.stringify(decks).includes('.sync.pgn'), 'dotfiles are skipped');
  ok(!JSON.stringify(decks).includes('readme.txt'), 'non-pgn files are skipped');
  ok(!JSON.stringify(decks).includes('.tabiya') && !JSON.stringify(ignored).includes('.tabiya'),
     'the hidden .tabiya state folder is invisible to the deck scan');
}

console.log('\nfoldersync.js — change detection');
{
  const group = { files: [
    { rel: 'a.pgn', size: 10, modified: 100 },
    { rel: 'b.pgn', size: 20, modified: 200 }
  ] };
  const fp = fingerprintOf(group);
  ok(changedFiles(group, fp).length === 0, 'nothing to re-read when stamps match');
  ok(changedFiles(group, {}).length === 2, 'everything is read on the first sync');

  const moved = { files: [{ rel: 'a.pgn', size: 11, modified: 100 }, group.files[1]] };
  ok(changedFiles(moved, fp).length === 1, 'a changed size marks just that file');

  // A provider with no usable mtime must not be able to hide an edit.
  const noMtime = { files: [{ rel: 'a.pgn', size: 10, modified: 0 }] };
  ok(changedFiles(noMtime, { 'a.pgn': '10:0' }).length === 1,
     'a file with no mtime is always re-read');

  // mergeSources is the authority: identical text means no rebuild, whatever the stamps say.
  const stored = [{ path: 'a.pgn', text: 'X' }, { path: 'b.pgn', text: 'Y' }];
  const same = mergeSources(stored, [{ rel: 'a.pgn', text: 'X' }], ['a.pgn', 'b.pgn']);
  ok(same.changed === false, 'a re-read file with identical text is not a change');

  const edited = mergeSources(stored, [{ rel: 'a.pgn', text: 'Z' }], ['a.pgn', 'b.pgn']);
  ok(edited.changed === true, 'edited text is a change');

  const deleted = mergeSources(stored, [], ['a.pgn']);
  ok(deleted.changed === true && deleted.sources.length === 1,
     'a file removed from the folder leaves the deck too');

  const added = mergeSources(stored, [{ rel: 'c.pgn', text: 'Z' }], ['a.pgn', 'b.pgn', 'c.pgn']);
  ok(added.sources.length === 3, 'a new file joins the deck');
}

console.log('\nfoldersync.js — planSync against a fake backend');
{
  // A fake backend stands in for SAF / the File System Access API, so the whole
  // planner runs here with no device and no picker.
  const PGN = '[Event "x"]\n1. e4 c5 2. Nf3 d6 3. d4 *\n';
  const files = {
    'White/Sicilian/Open/Nf3.pgn': { text: PGN, size: PGN.length, modified: 1 },
    'Black/Caro-Kann/Adv.pgn':     { text: PGN, size: PGN.length, modified: 1 }
  };
  let reads = 0;
  const backend = {
    async list(){
      return Object.entries(files).map(([path, f]) => ({ path, size: f.size, modified: f.modified }));
    },
    async read(_ref, paths){
      reads += paths.length;
      // Strict on purpose: a backend only knows the FULL path it reported from list().
      // A suffix match would hide a planner that asks for deck-relative paths, where every
      // read comes back empty and decks are rebuilt from zero files.
      return paths.map(full => {
        if(!(full in files)) throw new Error(`backend asked for unknown path "${full}"`);
        return { path: full, text: files[full].text };
      });
    }
  };

  const store = {};
  const lookup = async id => store[id] || null;

  const first = await planSync(backend, {}, {}, lookup);
  ok(first.plan.length === 2, 'first scan plans both decks');
  ok(first.plan.every(p => p.isNew && p.changed), 'both are new and need building');
  ok(reads === 2, 'first scan reads every file');
  ok(first.plan.every(p => p.sources.length === 1 && p.sources[0].text.includes('1. e4')),
     'planned sources carry the real file text, keyed by deck-relative path');
  ok(first.plan.find(p => p.id === 'Sicilian-w').sources[0].path === 'Open/Nf3.pgn',
     'sources are stored relative to the opening folder, not the picked root');
  ok(first.plan.every(p => p.dir), 'every planned deck carries the folder to write its progress into');
  ok(first.readAll === true, 'a first scan says it read every file');
  ok(first.scanned === 2, 'the scan reports how many files it actually saw');

  // Sync removes decks the folder no longer has, so "which ids does the folder still
  // contain?" is load-bearing: it is the set everything else is diffed against.
  ok(first.plan.map(p => p.id).sort().join() === 'Caro-Kann-b,Sicilian-w',
     'the plan names exactly the decks the folder currently holds');

  // The count the first read shows: from 0 to every file, never past it, and the reads go
  // out in batches rather than one call per file.
  {
    const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) =>
      [`White/Deck ${i % 3}/${i}.pgn`, { text: PGN, size: 1, modified: 1 }]));
    let calls = 0; const seen = [];
    const big = {
      list: async () => Object.keys(many).map(path => ({ path, size: 1, modified: 1 })),
      read: async (_r, paths) => { calls++; return paths.map(path => ({ path, text: many[path].text })); }
    };
    const r = await planSync(big, {}, {}, async () => null, { onProgress: (d, t) => seen.push(`${d}/${t}`) });
    ok(seen.join() === '0/70,32/70,64/70,70/70', 'the first read counts its files up to the total');
    ok(calls === 3, 'files are read in batches, across decks');
    ok(r.plan.length === 3 && r.plan.reduce((n, p) => n + p.sources.length, 0) === 70
       && r.plan.every(p => p.sources.every(s => many[`White/${p.opening}/${s.path}`])),
       'every file lands in its own deck');
  }

  // Pretend they were saved, then rescan with the fingerprints we recorded.
  const fps = {};
  for(const p of first.plan){
    fps[p.id] = p.fingerprint;
    store[p.id] = { id: p.id, sources: p.sources };
  }
  reads = 0;
  const second = await planSync(backend, {}, fps, lookup);
  ok(second.plan.every(p => !p.changed), 'an unchanged folder rebuilds nothing');
  ok(reads === 0, 'unchanged files are not re-read');
  ok(second.readAll === false, 'and that scan does not claim to have read them');

  // Edit one file: only that deck should be touched.
  files['White/Sicilian/Open/Nf3.pgn'].text = '[Event "x"]\n1. e4 c5 2. Nc3 Nc6 3. g3 *\n';
  files['White/Sicilian/Open/Nf3.pgn'].modified = 2;
  const third = await planSync(backend, {}, fps, lookup);
  const changed = third.plan.filter(p => p.changed);
  ok(changed.length === 1 && changed[0].id === 'Sicilian-w', 'only the edited deck is rebuilt');

  // And the rebuilt sources really do produce a deck (with lines).
  const built = buildDeck(changed[0].sources, 'w');
  ok(built.stats.errors === 0 && built.cards.length > 0, 'planned sources build a real deck');

  // Delete an opening from the folder: it leaves the plan, which is what runSync reads
  // as "this deck is gone" before removing it and its progress file.
  delete files['Black/Caro-Kann/Adv.pgn'];
  const fourth = await planSync(backend, {}, fps, lookup);
  ok(fourth.plan.map(p => p.id).join() === 'Sicilian-w', 'a deleted opening drops out of the plan');
  ok(fourth.scanned === 1, 'the scan still saw a file, so the removal is trustworthy');

  // The guard that matters: nothing left to list. runSync removes NOTHING in this
  // case, because an empty folder and a failed listing are indistinguishable here.
  delete files['White/Sicilian/Open/Nf3.pgn'];
  const empty = await planSync(backend, {}, fps, lookup);
  ok(empty.plan.length === 0 && empty.scanned === 0,
     'an empty listing plans nothing and reports scanning nothing');
  ok(Array.isArray(built.lines) && built.lines.length > 0, 'built decks carry their lines');
}

console.log('\nstats.js — daily goal');
{
  const days = { [S.dayKey(Date.now())]: { n: 12, ok: 9, new: 3, lines: 1 } };
  const g = S.dailyGoal(days, Date.now(), 20);
  ok(g.on && g.done === 12 && g.target === 20, 'goal reports today against the target');
  ok(g.pct === 60, '12 of 20 is 60%');
  ok(!g.met, 'not met below the target');

  const over = S.dailyGoal(days, Date.now(), 10);
  ok(over.met && over.pct === 100, 'past the target reads 100% and met');
  ok(over.done === 12, 'done is NOT capped — passing the goal still shows');

  ok(!S.dailyGoal(days, Date.now(), 0).on, 'target 0 turns the goal off');
  // Every review counts, not just new cards: a fully-learned deck must still be able
  // to reach the goal.
  const repeats = { [S.dayKey(Date.now())]: { n: 30, ok: 30, new: 0, lines: 0 } };
  ok(S.dailyGoal(repeats, Date.now(), 20).met, 'repeat reviews alone can meet the goal');
}

console.log('\nstats.js — time to learn');
{
  const now = Date.now();
  const day = (i, v) => [S.dayKey(S.addDays(now, -i)), v];
  const days = Object.fromEntries([
    day(0, { n: 20, ok: 18, new: 5, lines: 0 }),
    day(1, { n: 20, ok: 17, new: 7, lines: 0 }),
    day(3, { n: 20, ok: 19, new: 6, lines: 0 })     // a day off in between
  ]);

  const pace = S.newPace(days, now);
  // Today (5 new) is excluded: a day still in progress is not a studied day's worth.
  // The two completed days are weighted 1 and 0.5^(1/3), most recent first.
  const w1 = Math.pow(0.5, 1 / 4);          // PACE_HALF_LIFE
  const expected = (7 + w1 * 6) / (1 + w1);
  ok(pace.studied === 2, 'only COMPLETED studied days count towards the pace');
  ok(Math.abs(pace.perDay - expected) < 1e-9,
     'pace is a decay-weighted mean of new moves per studied day');
  ok(pace.perDay > 6, 'and leans towards the most recent day, which was the better one');

  const eta = S.timeToLearn(120, pace.perDay, 20);
  ok(eta.days === Math.ceil(120 / expected) && eta.measured,
     'the estimate divides by the measured pace');

  // ---- the two rules newPace keeps ----

  // 1. Drilling must never make the pace worse. A session of pure REVIEWS must not make
  //    today a studied day contributing zero new moves, dragging the mean down.
  const beforeSession = S.newPace(days, now).perDay;
  const midSession = S.newPace({ ...days,
    [S.dayKey(now)]: { n: 40, ok: 38, new: 0, lines: 0 } }, now).perDay;
  ok(midSession === beforeSession,
     'a session of pure reviews does not move the pace down');

  // 2. It has to react. A hard day yesterday should be visible at once, not spread
  //    across a fortnight.
  const steady = {};
  for(let i = 1; i <= 20; i++) steady[S.dayKey(S.addDays(now, -i))] = { n: 20, ok: 18, new: 5 };
  const flat = S.newPace(steady, now).perDay;
  const afterBigDay = S.newPace({ ...steady,
    [S.dayKey(S.addDays(now, -1))]: { n: 60, ok: 55, new: 25 } }, now).perDay;
  ok(Math.abs(flat - 5) < 1e-9, 'a steady 5 a day reads as 5 a day');
  ok(afterBigDay > 7 && afterBigDay < 10,
     `one 25-move day lifts a steady 5 to ${afterBigDay.toFixed(1)} — visible, not wild`);
  const w1b = Math.pow(0.5, 1 / 4);
  ok(Math.abs(expected - (7 + w1b * 6) / (1 + w1b)) < 1e-9,
     'the weights follow PACE_HALF_LIFE, so this test moves if that constant does');

  // 3. A first session still measures something rather than falling back to the goal.
  const firstDay = S.newPace({ [S.dayKey(now)]: { n: 12, ok: 11, new: 12 } }, now);
  ok(firstDay.perDay === 12 && firstDay.studied === 1,
     'with no completed day yet, today is used rather than reporting nothing');

  // 4. Days off still do not count against you.
  const sparse = {};
  for(let i = 1; i <= 20; i += 5) sparse[S.dayKey(S.addDays(now, -i))] = { n: 20, ok: 18, new: 5 };
  ok(Math.abs(S.newPace(sparse, now).perDay - 5) < 1e-9,
     'studying every fifth day still reads as 5 new moves per studied day');
  // The whole point: the daily goal is NOT the rate, because reviews eat most of it.
  ok(eta.days !== Math.ceil(120 / 20), 'the estimate does not just divide by the daily goal');

  const fresh = S.timeToLearn(120, 0, 20);
  ok(fresh.days === 6 && !fresh.measured, 'with no history it falls back to the goal, flagged');
  ok(S.timeToLearn(120, 0, 0) === null, 'no pace and no goal gives no estimate at all');
  ok(S.timeToLearn(0, 6, 20) === null, 'nothing left to learn gives no estimate');

  // A deck with fewer unseen moves must always read as the shorter job — that is what
  // makes "finish the easy one first" a decision you can see.
  ok(S.timeToLearn(30, 6, 20).days < S.timeToLearn(300, 6, 20).days,
     'a smaller deck estimates shorter at the same pace');

  // deckSummary takes the pace from the caller, because new moves come out of ONE daily
  // budget shared by every deck.
  const deck = { cards: [{ key: 'a' }, { key: 'b' }, { key: 'c' }], lines: [] };
  const sum = S.deckSummary(deck, { a: { due: new Date(now).toISOString(), stability: 1 } },
                            { days }, now, { pace: 1, target: 20 });
  ok(sum.eta.days === 2 && sum.eta.rate === 1, 'deckSummary uses the caller-supplied pace');
}

console.log('\npgnlocate.js');
{
  const keyAfter = sans => { const c = new Chess(); for(const s of sans) c.move(s); return posKey(c.fen()); };

  const text = '[Event "x"]\n[Site "?"]\n\n' +
    '1. e4 c5 2. Nf3 d6 (2... Nc6 3. d4 cxd4 4. Nxd4) 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 *\n';

  // The mainline occurrence, with the moves that lead to it.
  const main = findMove(text, keyAfter(['e4','c5','Nf3','d6','d4','cxd4','Nxd4','Nf6']), 'Nc3');
  ok(main.length === 1, 'a mainline move is found exactly once');
  ok(main[0].line === '1.e4 c5 2.Nf3 d6 3.d4 cxd4 4.Nxd4 Nf6', 'the line leading to it is reported');
  ok(main[0].inVariation === false, 'and is marked as mainline');

  // Inside a variation the path is still a real sequence from the start position:
  // entering "(2... Nc6" drops the 2.Nf3 d6 that the variation replaces.
  const insideVar = findMove(text, keyAfter(['e4','c5','Nf3','Nc6']), 'd4');
  ok(insideVar.length === 1, 'a move inside a variation is found');
  ok(insideVar[0].line === '1.e4 c5 2.Nf3 Nc6', 'the variation path replaces the move it branches from');
  ok(insideVar[0].inVariation === true, 'and is marked as a variation');

  // 4.Nxd4 is reached by two different move orders in this file: both are reported,
  // because "which of the two did it mean?" is the question a single filename leaves.
  const both = findMove(text, keyAfter(['e4','c5','Nf3','Nc6','d4','cxd4']), 'Nxd4');
  ok(both.length === 1, 'transposed positions are keyed by position, not by path');

  ok(hasPosition(text, keyAfter(['e4','c5'])), 'hasPosition finds a position in the file');
  ok(!hasPosition(text, keyAfter(['d4','d5'])), 'and rejects one the file never reaches');

  // Comments, NAGs and annotation marks must not derail the walk.
  const messy = '[Event "x"]\n\n1. e4! {best by test} c5 $1 2. Nf3?! {my move} d6 3. d4 *\n';
  const m = findMove(messy, keyAfter(['e4','c5']), 'Nf3');
  ok(m.length === 1 && m[0].line === '1.e4 c5', 'comments, NAGs and !? do not break the walk');

  ok(formatLine(['e4','c5','Nf3']) === '1.e4 c5 2.Nf3', 'formatLine numbers moves like a page');
  ok(formatLine([]) === '', 'an empty line formats to nothing');

  // A file that does not parse must report nothing rather than something wrong.
  ok(findMove('[Event "x"]\n\n1. e4 c5 2. Qxq9 *\n', keyAfter(['e4','c5']), 'Nf3').length === 0,
     'an unparsable file yields no locations');
}

console.log('\nbookmarks.js');
{
  const deck = { id: 'Sicilian-w', opening: 'Sicilian', color: 'w' };
  const card = { key: 'k1', fen: 'k1 w - -' };
  const mk = (san, when) => BM.makeBookmark({
    deck, card,
    repertoire: [{ san, eval: '+0.10' }],
    suggested: { san: 'f3', eval: '+0.45' },
    lossCp: 35,
    places: [{ path: 'Open/Nf3.pgn', line: '1.e4 c5', inVariation: false }],
    when
  });

  const a = mk('Nc3', '2026-08-17T10:00:00.000Z');
  ok(a.lossPawns === 0.35, 'loss is carried in pawns, not centipawns');

  // Re-meeting a flagged card must update, not duplicate: drilling a deck twice should
  // not double the to-do list.
  let list = BM.upsert(BM.upsert([], a), mk('Nc3', '2026-08-17T11:00:00.000Z'));
  ok(list.length === 1, 'the same position and move updates in place');
  ok(list[0].added.endsWith('11:00:00.000Z'), 'and keeps the newer record');

  const other = BM.makeBookmark({
    deck: { id: 'French-b', opening: 'French', color: 'b' }, card: { key: 'k2', fen: 'k2 b - -' },
    repertoire: [{ san: 'Nf6', eval: '−0.30' }], suggested: { san: 'c5', eval: '+0.10' },
    lossCp: 40, places: [], when: '2026-08-17T12:00:00.000Z'
  });
  list = BM.upsert(list, other);
  ok(list.length === 2, 'a different position adds a second bookmark');
  ok(BM.sorted(list)[0].lossPawns === 0.40, 'the biggest loss sorts first');
  ok(BM.remove(list, other.id).length === 1, 'remove drops exactly one');

  // One deck's share of the list — what the deck screen's bookmark button opens.
  ok(BM.inDeck(list, 'French-b').length === 1 &&
     BM.inDeck(list, 'French-b')[0].deckId === 'French-b',
     'inDeck keeps only the deck asked for');
  ok(BM.inDeck(list, 'Sicilian-w').length === 1, 'and the other deck keeps its own');
  ok(BM.inDeck(list, 'Nothing-w').length === 0, 'a deck with none gets an empty list');
  ok(BM.inDeck(list, 'French-b') !== list && list.length === 2,
     'and the whole list is never mutated — the scope is a view');
  ok(BM.inDeck(null, 'French-b').length === 0, 'no list at all is an empty list');

  // The flavor with no second move: you pressed the button, that is all. It
  // has to survive every reader here, because the phone is losing its engine and this
  // becomes the ONLY kind a drill can write.
  const man = BM.makeBookmark({
    deck, card, repertoire: [{ san: 'Nc3', eval: '—' }],
    places: [{ path: 'Open/Nf3.pgn', line: '1.e4 c5', inVariation: false }],
    when: '2026-09-07T09:00:00.000Z', kind: 'manual'
  });
  ok(man.suggested === null, 'a manual bookmark names no second move');
  ok(man.lossPawns === 0, 'and gives up nothing, because nothing was compared');
  ok(BM.isManual(man) && !BM.isPlayed(man), 'it reads as manual and not as either other kind');
  ok(!BM.isManual(a), 'and an engine bookmark does not read as manual');
  ok(BM.isManual({ repertoire: [] }), 'a record with no suggested move reads as manual too');
  ok(man.id === BM.bookmarkId(deck.id, card.key, ['Nc3']),
     'it keys on the position and the repertoire move, like every other kind');
  const manMd = BM.toMarkdown([man], '2026-09-07T09:30:00.000Z');
  ok(manMd.includes('### Nc3') && !manMd.includes('→'),
     'the markdown shows one move and draws no arrow to a move that is not there');
  ok(manMd.includes('Flagged while drilling.') && !/not analyzed|no engine/.test(manMd),
     'and says where it comes from, without claiming the position was never analyzed');
  ok(!manMd.includes('undefined') && !manMd.includes('null'),
     'nothing leaks a missing field into the file the user reads');

  const md = BM.toMarkdown(list, '2026-08-17T12:30:00.000Z');
  ok(md.includes('# Tabiya bookmarks'), 'markdown has a title');
  ok(md.includes('a reminder, not an edit'), 'markdown says a bookmark has not been applied');
  // A level disagreement is bookmarkable, and "gives up 0.00 pawns" is
  // not a description of one.
  const level = BM.toMarkdown([BM.makeBookmark({
    deck: { id: 'd', opening: 'Italian', color: 'w' },
    card: { key: 'k', fen: 'f' },
    repertoire: [{ san: 'd3', eval: '+0.3' }], suggested: { san: 'c3', eval: '+0.3' },
    lossCp: 0, places: [], when: '2026-08-27T12:00:00.000Z'
  })], '2026-08-27T12:30:00.000Z');
  ok(level.includes('grades at least as well') && !level.includes('0.00 pawns'),
     'a level bookmark is not described as a loss');

  // The second move is not always the engine's. When Stockfish plays the
  // repertoire move and what the user played ties with it, the bookmark is written from
  // the USER's move — and the file has to say so, or a note reading "Stockfish would play Rae1"
  // about a move Stockfish did not choose is worse than no note at all.
  const mine = BM.makeBookmark({
    deck: { id: 'd', opening: 'Spanish', color: 'w' },
    card: { key: 'k', fen: 'f' },
    repertoire: [{ san: 'Qc5', eval: '0.0' }], suggested: { san: 'Rae1', eval: '0.0' },
    lossCp: 0, places: [], when: '2026-08-28T09:12:00.000Z', kind: 'played'
  });
  ok(mine.kind === 'played' && BM.isPlayed(mine), 'a bookmark records which move it is about');
  ok(!BM.isPlayed(a) && a.kind === 'engine', 'and defaults to the engine flavour');
  ok(!BM.isPlayed({ suggested: {} }), 'an older record reads as the engine flavor');
  const mineMd = BM.toMarkdown([mine], '2026-08-28T09:30:00.000Z');
  ok(mineMd.includes('you played this') && mineMd.includes('Stockfish plays your line'),
     'the markdown says whose move the second one is');
  ok(!mineMd.includes('chooses differently'),
     'and does not claim a disagreement the engine never had');
  ok(BM.upsert(BM.upsert([], a), { ...mine, id: a.id }).length === 1,
     'one bookmark per position, whichever move it flags');
  ok(md.includes('Open/Nf3.pgn') && md.includes('1.e4 c5'), 'markdown carries file and line');
  ok(md.includes('## Sicilian (White)') && md.includes('## French (Black)'),
     'markdown groups by deck and color');
  // By color and opening, worst first INSIDE each — so White's Sicilian comes
  // before Black's French whatever they cost, and each deck's heading is printed once.
  ok(md.indexOf('Sicilian') < md.indexOf('French'), 'markdown is ordered White first, then Black');
  ok(md.split('## French (Black)').length === 2, 'and each deck heading appears exactly once');
  ok(BM.toMarkdown([], '2026-08-17T12:30:00.000Z').includes('Nothing bookmarked yet.'),
     'an empty list still produces a readable file');

  // Round trip through the JSON copy that lives in the folder.
  const back = BM.parse(BM.serialize(list));
  ok(back && back.length === 2, 'the JSON copy round-trips');
  ok(BM.parse('{"format":"nope"}') === null, 'a foreign JSON file is rejected');
  ok(BM.parse('not json') === null, 'a torn file is rejected rather than thrown on');
}

console.log('\npgnwrite.js — the [%tab e] measurement marker');
{
  const pgn = '[Event "?"]\n\n1. e4 e6 2. d4 d5 *\n';
  const M = PW.formatEvalMarker('+0.24', 20, 'SF19');
  ok(M === '[%tab e +0.24/20 SF19]', 'the marker reads as specified');
  ok(PW.formatEvalMarker('\u22120.31', 18, 'SF18') === '[%tab e -0.31/18 SF18]',
     'a display minus is normalised to ASCII, like every other marker');

  const one = PW.parseTabMarkers(`x ${M}`.slice(2));
  ok(one.length === 1 && one[0].kind === 'eval', 'it parses as its own kind');
  ok(one[0].eval === '+0.24' && one[0].depth === 20 && one[0].engine === 'SF19',
     'carrying eval, depth and engine');
  ok(!one[0].bestKnown, 'a marker with no best move says so rather than implying agreement');

  // The engine's own choice travels in the marker, which is what lets a drill
  // skip the search. Three states, and the difference between the last two is the whole
  // point: "the engine agrees" and "nobody asked" are not the same fact.
  const wants = PW.formatEvalMarker('+0.24', 20, 'SF19', { san: 'Bd7', eval: '+0.31' });
  ok(wants === '[%tab e +0.24/20 SF19 Bd7 +0.31]', 'a preferred move is written after the engine');
  const agrees = PW.formatEvalMarker('+0.24', 20, 'SF19', '=');
  ok(agrees === '[%tab e +0.24/20 SF19 =]', 'and agreement is one character, not a repeated SAN');

  const pw = PW.parseTabMarkers(wants)[0];
  ok(pw.bestKnown && pw.bestSan === 'Bd7' && pw.bestEval === '+0.31',
     'the preferred move and its score read back');
  const pa = PW.parseTabMarkers(agrees)[0];
  ok(pa.bestKnown && pa.bestSan === '' && pa.bestEval === '+0.24',
     '"=" reads as: known, no other move, and worth what this move is worth');
  ok(PW.formatEvalMarker('\u22120.4', 26, 'SF19', { san: 'c5', eval: '\u22120.1' })
       === '[%tab e -0.4/26 SF19 c5 -0.1]',
     'both minuses are normalised, not just the first');
  const mate = PW.parseTabMarkers(
    PW.formatEvalMarker('M3', 20, 'SF19', { san: 'Qh5', eval: '-M2' }))[0];
  ok(mate.eval === 'M3' && mate.bestSan === 'Qh5' && mate.bestEval === '-M2',
     'a mate score survives the round trip — no spaces in any eval formatEval produces');

  // The runner-up, so the explorer can show what the best alternative costs.
  const runner = PW.formatEvalMarker('+0.6', 28, 'SF19', '=', { san: 'Nf6', eval: '−0.3' });
  ok(runner === '[%tab e +0.6/28 SF19 = Nf6 -0.3]', 'an agreement carries the runner-up after "="');
  const pr = PW.parseTabMarkers(runner)[0];
  ok(pr.bestKnown && pr.bestSan === '' && pr.bestEval === '+0.6'
     && pr.altKnown && pr.altSan === 'Nf6' && pr.altEval === '-0.3',
     'and it reads back as agreement plus the alternative');
  ok(pa.bestKnown && !pa.altKnown, 'a bare "=" (older format) knows no alternative');
  ok(pw.altKnown && pw.altSan === 'Bd7' && pw.altEval === '+0.31',
     'a disagreement\'s preferred move IS the best alternative');
  ok(PW.formatEvalMarker('+0.6', 28, 'SF19', { san: 'd4', eval: '+0.7' }, { san: 'Nf6', eval: '+0.1' })
       === '[%tab e +0.6/28 SF19 d4 +0.7]', 'no runner-up tail on a disagreement');
  const ct = PW.collectTab('[Event "x"]\n\n1. e4 e6 2. d4 { ' + runner + ' } d5 *\n').evals[0];
  ok(ct?.altSan === 'Nf6' && ct.altEval === '-0.3' && ct.altKnown, 'collectTab passes the runner-up on');

  // The trap: if collectTab's last branch were a bare `else`, any marker that is not omit
  // or ok would become a STUB, and the first eval marker written would fill the home
  // screen with phantom unfinished lines.
  const withEval = '[Event "?"]\n\n1. e4 e6 2. d4 { ' + M + ' } d5 *\n';
  const tab = PW.collectTab(withEval);
  ok(tab.evals.length === 1, 'collectTab reports it');
  ok(tab.stubs.length === 0, 'and does NOT mistake it for a stub');
  ok(tab.oks.length === 0 && tab.omits.length === 0, 'nor for a validation or an omission');
  ok(tab.evals[0].san === 'd4' && tab.evals[0].depth === 20,
     'it hangs on the move it measures');

  // An `e` replaces an `e`; an `ok` beside it is a different claim and must survive.
  const q = [{ fenKey: PW.collectTab(withEval).evals[0].fenKey, san: 'd4',
               marker: PW.formatEvalMarker('+0.31', 26, 'SF19') }];
  const r1 = PW.evalEdits(withEval, q);
  const done = PW.applyEdits(withEval, r1.edits);
  ok(r1.replaced === 1 && r1.hits === 0, 'a second measurement replaces the first');
  ok(done.includes('+0.31/26') && !done.includes('+0.24/20'),
     'so exactly one measurement is left on the move');
  ok((done.match(/%tab e/g) || []).length === 1, 'and never two');

  // A shallower run must NOT overwrite a deeper marker: a depth-20 pass silently
  // replacing a depth-26 one is data loss in the exact direction this feature exists to prevent.
  const deep = '[Event "?"]\n\n1. e4 e6 2. d4 { [%tab e +0.31/26 SF19 Bd7 +0.4] } d5 *\n';
  const dk = PW.collectTab(deep).evals[0].fenKey;
  const shallow = [{ fenKey: dk, san: 'd4', engine: 'SF19', depth: 20,
                     marker: PW.formatEvalMarker('+0.2', 20, 'SF19', '=') }];
  const rs = PW.evalEdits(deep, shallow);
  ok(rs.edits.length === 0 && rs.kept === 1,
     'a depth-20 measurement is declined where depth 26 already stands');
  ok(PW.applyEdits(deep, rs.edits).includes('+0.31/26'), 'so the deeper one survives untouched');
  const deeper = [{ fenKey: dk, san: 'd4', engine: 'SF19', depth: 30,
                    marker: PW.formatEvalMarker('+0.2', 30, 'SF19', '=') }];
  const rd = PW.evalEdits(deep, deeper);
  ok(rd.replaced === 1 && rd.kept === 0, 'and a depth-30 one does replace it');
  ok(PW.applyEdits(deep, rd.edits).includes('+0.2/30'), 'leaving the newer number');
  // A query with no depth still replaces: that is a deliberate correction, not a search.
  const forced = [{ fenKey: dk, san: 'd4', marker: PW.formatEvalMarker('0.0', 8, 'SF19', '=') }];
  ok(PW.evalEdits(deep, forced).replaced === 1,
     'a query naming no depth still overwrites — a hand correction is not a measurement');

  // A re-analysis (`replaceEqual`, one engine on every core) replaces a marker
  // of EXACTLY its own depth, and nothing deeper.
  const again = d => [{ fenKey: dk, san: 'd4', engine: 'SF19', depth: d, replaceEqual: true,
                        marker: PW.formatEvalMarker('+0.5', d, 'SF19', '=') }];
  ok(PW.evalEdits(deep, again(26)).replaced === 1, 'a re-analysis replaces an equal-depth marker');
  ok(PW.applyEdits(deep, PW.evalEdits(deep, again(26)).edits).includes('+0.5/26'), 'with its own number');
  ok(PW.evalEdits(deep, again(20)).kept === 1, 'but a shallower re-analysis is still declined');
  ok(PW.evalEdits(deep, again(26).map(q => ({ ...q, replaceEqual: false }))).kept === 1,
     'and without the flag an equal depth keeps what is written');

  const both = '[Event "?"]\n\n1. e4 e6 2. d4 { [%tab ok +0.10/30 SF18] } d5 *\n';
  const key = PW.collectTab(both).oks[0].fenKey;
  const r2 = PW.applyEdits(both, PW.evalEdits(both, [{ fenKey: key, san: 'd4', marker: M }]).edits);
  ok(r2.includes('[%tab ok +0.10/30 SF18]'), 'writing a measurement leaves a validation alone');
  ok(r2.includes('[%tab e +0.24/20 SF19]'), 'and adds itself beside it');
  const back = PW.collectTab(r2);
  ok(back.oks.length === 1 && back.evals.length === 1, 'both are then read back, as two kinds');

  // The strongest-wins rule is okStands, reused rather than re-derived: a Stockfish 19
  // measurement must not lose to an older one that is deeper by a ply.
  const older = { engine: 'SF18', depth: 22 };
  ok(!PW.okStands(older, 'SF19', 22), 'a newer Stockfish supersedes at equal depth');
  ok(PW.okStands({ engine: 'SF19', depth: 22 }, 'SF18', 30),
     'and an older one never overrules the newer, however deep');
  ok(PW.okStands({ engine: 'SF19', depth: 20 }, 'SF19', 18),
     'a shallower search of the same engine does not replace a deeper one');
}

console.log('\npgnwrite.js — what the compare screen\'s "keep" writes');
{
  // The compare screen is the ONLY writer of a [%tab ok …] in the app, and one
  // "keep" makes TWO writes to the same move: the rejection of the engine's choice, then
  // the validation of the user's own. They have to coexist on one move, and the second must not
  // splice the first back out. That trap is real — the omission is written first and the
  // ok pass must run against the REBUILT text, not the text it started from.
  const BOM = '\uFEFF';
  const src = BOM + '[Event "t"]\n\n1. e4 e6 2. d4 d5 { [%tab e +0.3/26 SF19 =] } *\n';
  const k = PW.collectTab(src).evals[0].fenKey;

  let t = PW.applyEdits(src, PW.omitEdits(src, [{ fenKey: k, sans: ['d5'], rejSan: 'Nf6',
    marker: PW.formatOmitMarker('Nf6', '+0.5', 26) }]).edits);
  ok(t.includes('[%tab x Nf6 +0.5/26]'), 'the rejection lands');

  t = PW.applyEdits(t, PW.okEdits(t, [{ fenKey: k, san: 'd5', engine: 'SF19', depth: 26,
    marker: PW.formatOkMarker('+0.3', 26, 'SF19') }]).edits);
  ok(t.includes('[%tab x Nf6 +0.5/26]'),
     'and SURVIVES the validation written after it — the stale-text trap');
  ok(t.includes('[%tab ok +0.3/26 SF19]'), 'the validation lands beside it');
  ok(t.includes('[%tab e +0.3/26 SF19 =]'),
     'and the measurement already there is left alone — three kinds, one move');
  ok(t.charCodeAt(0) === 0xFEFF, 'the BOM survives both writes');

  const readBack = PW.collectTab(t);
  ok(readBack.oks.length === 1 && readBack.evals.length === 1 && readBack.omits.length === 1,
     'all three read back, as three kinds');

  // A shallow verdict may never overwrite the one just written — the direction this must
  // not fail in. The compare screen passes engine and depth precisely so this applies.
  const shallow = PW.okEdits(t, [{ fenKey: k, san: 'd5', engine: 'SF19', depth: 14,
    marker: PW.formatOkMarker('+0.9', 14, 'SF19') }]);
  ok(shallow.edits.length === 0 && shallow.kept === 1,
     'a shallower search of the same engine is declined, not applied');

  // And the SAME engine at the SAME depth leaves it alone: with exactly the same engine
  // and depth, that decision is taken only once.
  const same = PW.okEdits(t, [{ fenKey: k, san: 'd5', engine: 'SF19', depth: 26,
    marker: PW.formatOkMarker('+0.3', 26, 'SF19') }]);
  ok(same.edits.length === 0 && same.kept === 1,
     'and so is the identical search — a decision is taken once');

  // A lock carried into a copied line (`onlyMissing`) fills a place with none and
  // never touches one already standing, however shallow the carried one is.
  const carried = PW.okEdits(t, [{ fenKey: k, san: 'd5', onlyMissing: true, marker: '[%tab ok]' }]);
  ok(carried.edits.length === 0 && carried.kept === 1, 'a carried lock leaves a standing lock alone');
  const bare = t.replace(/\[%tab ok[^\]]*\]/, '');
  const filled = PW.okEdits(bare, [{ fenKey: k, san: 'd5', onlyMissing: true, marker: '[%tab ok]' }]);
  ok(filled.hits + filled.replaced === 1 && PW.collectTab(PW.applyEdits(bare, filled.edits)).oks.length === 1,
     'and fills a place that has none');
}

console.log('\npgnwrite.js — validating the winner of a file-vs-file split');
{
  // The conflict path replaces the loser with the winner and then validates the winner,
  // in ONE edit set — it offers Undo, and undoLastPgnOp walks back exactly one operation.
  // So the ok is layered onto the text the replacement produced, which means it has to
  // find a move that did not exist in that file a moment earlier.
  const BOM = '\uFEFF';
  const loser  = BOM + '[Event "a"]\n\n1. e4 e6 2. d4 Nf6 3. e5 *\n';
  const winner = BOM + '[Event "b"]\n\n1. e4 e6 2. d4 d5 *\n';
  const k = PW.collectTab(BOM + '[Event "x"]\n\n1. e4 e6 2. d4 d5 { [%tab e +0.3/26 SF19 =] } *\n')
              .evals[0].fenKey;

  const mk = PW.formatOmitMarker('Nf6', '+0.6', 26);
  const rep = PW.replaceEdits(loser, { fenKey: k, oldSan: 'Nf6', newSan: 'd5',
                                       marker: mk, contSans: [] });
  ok(rep.edits.length === 1, 'the replacement finds the losing move');
  let patched = PW.applyEdits(loser, rep.edits);
  ok(patched.includes('d5') && patched.includes('[%tab x Nf6 +0.6/26]'),
     'the winner replaces it and the loser is written off');

  const okq = { fenKey: k, san: 'd5', engine: 'SF19', depth: 26,
                marker: PW.formatOkMarker('+0.3', 26, 'SF19') };
  const layered = PW.okEdits(patched, [okq]);
  ok(layered.edits.length === 1, 'the validation finds the move the replacement just wrote');
  patched = PW.applyEdits(patched, layered.edits);
  ok(patched.includes('[%tab ok +0.3/26 SF19]') && patched.includes('[%tab x Nf6 +0.6/26]'),
     'both land, in one text — the second never undoes the first');
  ok(patched.charCodeAt(0) === 0xFEFF, 'the BOM survives the pair');

  // And the file that was playing the winner all along gets the verdict too. A
  // decision is made at a POSITION and propagates to every place it occurs; that rule
  // does not stop at the files that happened to be wrong.
  const untouched = PW.okEdits(winner, [okq]);
  ok(untouched.edits.length === 1,
     'a file the replacement never touched is still validated');
  ok(PW.applyEdits(winner, untouched.edits).includes('[%tab ok +0.3/26 SF19]'),
     'so the verdict reaches every place the winner is played');
}

console.log('\nbookmarks.js — a manual bookmark against the markers');
{
  const deck = {
    id: 'French-b', opening: 'French', color: 'b',
    sources: [{ path: 'a.pgn', text: '' }],
    cards: [{ key: 'k1', expected: [{ san: 'Nf6' }] }]
  };
  const man = BM.makeBookmark({
    deck, card: { key: 'k1', fen: 'k1 b - -' },
    repertoire: [{ san: 'Nf6', eval: '—' }], places: [],
    when: '2026-09-07T09:00:00.000Z', kind: 'manual'
  });
  // An omit marker rejecting some other move says nothing about a bookmark that never
  // named one, never `k1|undefined`, which could match by accident.
  ok(BM.settledIn([man], deck, [{ fenKey: 'k1', suggested: { san: 'c5' } }], []).length === 0,
     'an omit marker on another move does not settle a manual bookmark');
  ok(BM.settledIn([man], deck, [{ fenKey: 'k1', suggested: undefined }], []).length === 0,
     'and neither does an omit entry with no move of its own');
  // A validation on the move it was ABOUT is exactly what answers it — that is the whole
  // loop: flag it on the phone, let the desktop check it, and the flag goes.
  const done = BM.settledIn([man], deck, [], [{ fenKey: 'k1', san: 'Nf6' }]);
  ok(done.length === 1 && done[0].why === BM.SETTLED_VALIDATED,
     'a validation of the flagged move settles it, with the validated reason');
  ok(BM.settledIn([man], deck, [], [{ fenKey: 'k1', san: 'c5' }]).length === 0,
     'a validation of a different move does not');
}

console.log('\nbookmarks.js — settled against the markers');
{
  // A deck as refreshTabState sees it, plus scanDeck's derived omissions. The
  // bookmark weighs the repertoire's Nc3 against the engine's f3.
  const deck = { id: 'Sicilian-w', opening: 'Sicilian', color: 'w',
                 sources: [{ path: 'a.pgn', text: '...' }],
                 cards: [{ key: 'k1', fen: 'k1 w - -', expected: [{ san: 'Nc3' }] },
                         { key: 'k2', fen: 'k2 w - -', expected: [{ san: 'Bb5' }] }] };
  const bm = BM.makeBookmark({
    deck, card: deck.cards[0], repertoire: [{ san: 'Nc3', eval: '+0.10' }],
    suggested: { san: 'f3', eval: '+0.45' }, lossCp: 35, places: [],
    when: '2026-08-30T10:00:00.000Z' });
  const other = BM.makeBookmark({
    deck, card: deck.cards[1], repertoire: [{ san: 'Bb5', eval: '+0.20' }],
    suggested: { san: 'd4', eval: '+0.30' }, lossCp: 10, places: [],
    when: '2026-08-30T10:00:00.000Z' });
  const list = [bm, other];
  const omit = (fenKey, rejSan) => ({ fenKey, suggested: { san: rejSan, eval: '' } });

  ok(BM.settledIn(list, deck, []).length === 0,
     'a deck that still expects the user\'s move, with no markers, settles nothing');

  // (a) — the 37 markers written outside the app.
  const byMarker = BM.settledIn(list, deck, [omit('k1', 'f3')]);
  ok(byMarker.length === 1 && byMarker[0].id === bm.id,
     'an omit marker rejecting the bookmarked move settles it');
  ok(byMarker[0].why === BM.SETTLED_MARKER, 'and says the marker settled it');
  ok(BM.settledIn(list, deck, [omit('k1', 'Qh5')]).length === 0,
     'a marker rejecting some OTHER move at that position settles nothing');
  ok(BM.settledIn(list, deck, [omit('k2', 'f3')]).length === 0,
     'nor does the same rejected move at a different position');

  // (b) — the 10 replacements. The id keys on the repertoire sans, which no longer
  // exist in the tree, so only this test can ever catch them.
  const swapped = { ...deck,
    cards: [{ key: 'k1', fen: 'k1 w - -', expected: [{ san: 'f3' }] }, deck.cards[1]] };
  const bySwap = BM.settledIn(list, swapped, []);
  ok(bySwap.length === 1 && bySwap[0].id === bm.id && bySwap[0].why === BM.SETTLED_REPLACED,
     'a position that no longer expects the user\'s move settles by replacement');
  const gone = { ...deck, cards: [deck.cards[1]] };
  ok(BM.settledIn(list, gone, [])[0]?.why === BM.SETTLED_REPLACED,
     'and so does a position that is gone from the deck entirely');
  const partial = BM.makeBookmark({
    deck, card: deck.cards[0], repertoire: [{ san: 'Nc3' }, { san: 'g3' }],
    suggested: { san: 'f3', eval: '' }, lossCp: 0, places: [],
    when: '2026-08-30T10:00:00.000Z' });
  ok(BM.settledIn([partial], deck, []).length === 1,
     'a two-move bookmark settles when EITHER of its moves stops being expected');

  // The guard. A deck that failed to load makes "the repertoire move is not expected here" true
  // of every bookmark in it, and the banner would offer to wipe all 47.
  ok(BM.settledIn(list, { ...deck, cards: [] }, []).length === 0,
     'a deck that built no cards settles nothing by replacement');
  ok(BM.settledIn(list, { ...deck, sources: [] }, []).length === 0,
     'nor does a deck with no sources');
  ok(BM.settledIn(list, { ...deck, cards: [] }, [omit('k1', 'f3')]).length === 1,
     'but a marker still settles there — that test does not depend on the cards');

  // A 'played' bookmark settles by the same test: its `suggested` is the USER's move, and the
  // marker written to reject it carries exactly that san. No second code path.
  const played = BM.makeBookmark({
    deck, card: deck.cards[0], repertoire: [{ san: 'Nc3', eval: '+0.10' }],
    suggested: { san: 'g3', eval: '+0.10' }, lossCp: 0, places: [], kind: 'played',
    when: '2026-08-30T10:00:00.000Z' });
  ok(BM.settledIn([played], deck, [omit('k1', 'g3')])[0]?.why === BM.SETTLED_MARKER,
     'a played bookmark settles through the marker on the move it flagged');

  // Other decks are not this deck's business — refreshTabState calls this per deck.
  ok(BM.settledIn([{ ...bm, deckId: 'French-b' }], deck, [omit('k1', 'f3')]).length === 0,
     'a bookmark belonging to another deck is left alone');

  // Idempotency: clearing removes them, and the next detection finds nothing.
  const cleared = byMarker.reduce((l, s) => BM.remove(l, s.id), list);
  ok(BM.settledIn(cleared, deck, [omit('k1', 'f3')]).length === 0,
     're-running detection after the clear yields zero, not the same list again');
  ok(BM.settledIn(list, null, []).length === 0, 'a missing deck is not an exception');

  // A validation on the repertoire move answers the question the bookmark asked.
  const ok1 = (fenKey, san) => ({ fenKey, san });
  ok(BM.settledIn([bm], deck, [], [ok1('k1', 'Nc3')])[0]?.why === BM.SETTLED_VALIDATED,
     'a validation on the user\'s move settles the bookmark that was weighing it');
  ok(BM.settledIn([bm], deck, [], [ok1('k1', 'g3')]).length === 0,
     'a validation of a DIFFERENT move at the same position settles nothing');
  ok(BM.settledIn([bm], deck, [], [ok1('k9', 'Nc3')]).length === 0,
     'nor one at a different position');
  ok(BM.settledIn([bm], deck, [], []).length === 0, 'and no validations settle nothing');
}


console.log('\npgnlocate.js — the byte-order mark');
{
  // Many PGN tools write a leading BOM. It is not whitespace: a walker that does not
  // skip it fails the header test on line 1, begins at byte 0 and reads "﻿[Event"
  // as a move — which chess.js refuses, abandoning the file. Every bookmark would then
  // record ZERO places, while the deck builds perfectly (normalizePgn strips the BOM).
  const body = '[Event "?"]\n[Result "*"]\n\n1.e4 e5 2.f4 exf4 3.Nf3 *\n';
  const plain = body;
  const bom = '﻿' + body;
  const afterExf4 = posKey(new Chess('rnbqkbnr/pppp1ppp/8/8/4Pp2/8/PPPP2PP/RNBQKBNR w KQkq - 0 3').fen());

  ok(findMove(plain, afterExf4, 'Nf3').length === 1, 'a move is located in a plain file');
  ok(findMove(bom, afterExf4, 'Nf3').length === 1,
     'and in the same file with a BOM — the bug that emptied every bookmark');
  ok(hasPosition(bom, afterExf4), 'hasPosition sees through a BOM too');
  ok(findMove(bom, afterExf4, 'Nf3')[0].line === '1.e4 e5 2.f4 exf4',
     'and reports the move order that reaches it');
  // The whole file must still be walked, not just the first move.
  ok(findMove(bom, posKey(new Chess().fen()), 'e4').length === 1,
     'the first move of a BOM file is found as well');
}

console.log('\nstats.js — deck ordering');
{
  const row = (opening, seenPct, lastPlayed) =>
    ({ deck: { opening, color: 'w' }, b: { seenPct }, lastPlayed });
  const rows = [
    row('Sicilian', 40, '2026-08-01'),
    row('Alekhine', 90, ''),
    row('Modern',   40, '2026-08-19')
  ];
  const names = rs => rs.map(r => r.deck.opening).join(',');

  ok(names(S.sortDecks(rows, 'alpha')) === 'Alekhine,Modern,Sicilian', 'by name');
  ok(names(S.sortDecks(rows, 'completion')) === 'Alekhine,Modern,Sicilian',
     'by completion, most complete first');
  ok(names(S.sortDecks(rows, 'recent')) === 'Modern,Sicilian,Alekhine',
     'by last played, and a deck never played sorts LAST');
  ok(names(S.sortDecks(rows, undefined)) === 'Alekhine,Modern,Sicilian',
     'an unknown sort falls back to name');
  ok(names(S.sortDecks([row('B', 0, ''), row('A', 0, '')], 'completion')) === 'A,B',
     'ties break by name, so the order is stable between launches');
  ok(rows[0].deck.opening === 'Sicilian', 'the input array is not reordered in place');

  // The White/Black split is a SORT. Every deck is in one list, and 'color' is
  // the option that groups by side.
  ok(S.DECK_SORTS.includes('color'), "'color' is a sort");
  const mixed = [
    { deck: { opening: 'Sicilian', color: 'w' }, b: { seenPct: 10 }, lastPlayed: '' },
    { deck: { opening: 'Caro-Kann', color: 'b' }, b: { seenPct: 90 }, lastPlayed: '' },
    { deck: { opening: 'Alekhine', color: 'w' }, b: { seenPct: 50 }, lastPlayed: '' }
  ];
  ok(names(S.sortDecks(mixed, 'color')) === 'Alekhine,Sicilian,Caro-Kann',
     'color puts White above Black, alphabetical inside each');
  ok(names(S.sortDecks(mixed, 'alpha')) === 'Alekhine,Caro-Kann,Sicilian',
     'every other sort mixes the colors freely');
}

console.log('\nstats.js — line mode');
{
  // Two lines sharing a trunk (a, b) and splitting after it. Cards are the deck's own
  // objects, so the ordering must not write anything onto them.
  const card = key => ({ key, fen: key });
  const cards = ['a', 'b', 'c', 'd', 'e'].map(card);
  const lines = [
    { tag: 'one', keys: ['a', 'b', 'c'] },
    { tag: 'two', keys: ['a', 'b', 'd', 'e'] }
  ];
  const progress = {};                       // everything new
  // Assert the CONTRACT, not one outcome. orderByFreshness shuffles inside a tier, and
  // that shuffle decides which line is walked first — so 'abdec' and 'abcde' are both
  // correct, and an assertion on either one fails about half the time. (It did.)
  const { order, marks } = S.orderByLines(cards, progress, lines);
  const keys = order.map(c => c.key);
  const at = k => keys.indexOf(k);

  ok(order.length === 5, 'every eligible card is still in the queue');
  ok(new Set(keys).size === 5, 'and none of them twice');
  ok(at('a') < at('b'), 'the shared trunk is met in move order');
  ok(at('d') < at('e'), 'and so is the line that continues past it');
  ok(at('b') === at('a') + 1, 'a walk is contiguous — nothing cuts into the middle of it');
  // Whichever line claimed the trunk, its cards are one run numbered 1..of.
  const first = marks.get(keys[0]);
  ok(first.step === 1 && first.line === 1, 'the first card is the first move of walk 1');
  ok(keys.slice(0, first.of).every((k, i) => marks.get(k).step === i + 1 && marks.get(k).line === 1),
     'and the rest of that walk follows it, numbered in order');
  ok(keys.slice(first.of).every(k => marks.get(k).line === 2),
     'what is left of the other line is a walk of its own');
  ok(marks.get(keys.at(-1)).step === marks.get(keys.at(-1)).of, 'the last card ends its walk');
  ok(cards.every(c => Object.keys(c).join(',') === 'key,fen'),
     'the cards themselves are untouched — they belong to the deck record');

  // A card on no line at all still has to be met.
  const loose = S.orderByLines([card('z')], {}, lines);
  ok(loose.order.length === 1 && !loose.marks.has('z'),
     'a card on no line is met on its own, with nothing to say about a walk');
  // And the layer really is a layer: same cards in, same cards out.
  ok(S.orderByLines(cards, progress, []).order.length === 5,
     'a deck with no recorded lines still drills every card');
}

console.log('\nstats.js — Progressive: a new move only after the one before it');
{
  const card = key => ({ key, fen: key });
  const cards = ['a', 'b', 'c', 'd', 'e', 'z'].map(card);
  const lines = [
    { tag: 'one', keys: ['a', 'b', 'c'] },
    { tag: 'two', keys: ['a', 'b', 'd', 'e'] },
    { tag: 'three', keys: ['x', 'c'] }               // c is reached another way too
  ];
  const keysOf = cs => cs.map(c => c.key).sort().join('');
  ok(keysOf(S.progressiveGate(cards, {}, lines)) === 'az',
     'nothing seen: only the first move of a line (and a card on no line) is open');
  ok(keysOf(S.progressiveGate(cards, { a: {} }, lines)) === 'abz',
     'a seen opens b, the next move on both lines through it');
  ok(keysOf(S.progressiveGate(cards, { a: {}, b: {} }, lines)) === 'abcdz',
     'b seen opens c and d, never e');
  ok(keysOf(S.progressiveGate(cards, { x: {} }, lines)) === 'acz',
     'a transposition opens a move by the other way in');
  ok(S.nextOnLines(lines, 'b').sort().join('') === 'cd', 'nextOnLines: what a just-seen move opens');
  ok(S.nextOnLines(lines, 'e').length === 0, 'and the end of a line opens nothing');
  ok(S.learnModeOf({}, 'D') === 'progressive', 'a deck with no mode is Progressive');
  ok(S.learnModeOf({ lineMode: true }, 'D') === 'line', 'unless the older global line mode is set');
  ok(S.learnModeOf({ lineMode: true, learnMode: 'random' }, 'D') === 'random', 'the Settings mode wins (one for every deck)');
  ok(S.learnModeOf({ learnModes: { D: 'random' } }, 'D') === 'progressive', 'an old per-deck mode is not read');

  // Archived decks are ids in the portable settings, nothing more.
  ok(!S.isArchived({}, 'Horwitz Defense-b') && S.archivedIds({ archived: 'x' }).length === 0,
     'no list (or a malformed one) archives nothing');
  const arch = S.withArchived({ archived: ['Zz-w'] }, 'Horwitz Defense-b', true);
  ok(JSON.stringify(arch) === '["Horwitz Defense-b","Zz-w"]', 'archive adds the id, sorted');
  ok(JSON.stringify(S.withArchived({ archived: arch }, 'Horwitz Defense-b', true)) === JSON.stringify(arch),
     'archiving twice keeps one copy');
  ok(S.isArchived({ archived: arch }, 'Horwitz Defense-b'), 'isArchived reads it');
  ok(JSON.stringify(S.withArchived({ archived: arch }, 'Horwitz Defense-b', false)) === '["Zz-w"]',
     'restore takes only that id out');
  ok(JSON.stringify(S.withArchived({}, 'Gone-w', false)) === '[]', 'restoring an id not there is harmless');
  // Archiving takes the deck's lines out of the training sets; an emptied set stays.
  const sets = [
    { name: 'Opp A', mode: 'all', lines: [{ deck: 'French-b', moves: ['e4'] }, { deck: 'Horwitz Defense-b', moves: [] }] },
    { name: 'Opp B', mode: 'due', lines: [{ deck: 'Horwitz Defense-b', moves: ['d4', 'e6'] }] },
    { name: 'Opp C', mode: 'due', lines: [{ deck: 'French-b', moves: [] }] }];
  const changed = S.dropDeckLines(sets, 'Horwitz Defense-b');
  ok(JSON.stringify(changed) === JSON.stringify([{ name: 'Opp A', lines: 1, empties: false }, { name: 'Opp B', lines: 1, empties: true }]),
     'dropDeckLines names the sets it changed and the one it emptied');
  ok(sets.length === 3 && sets[1].lines.length === 0 && sets[0].lines.length === 1 && sets[0].lines[0].deck === 'French-b'
     && sets[2].lines.length === 1, 'the lines go, the emptied set is kept, other sets untouched');
  ok(S.dropDeckLines(sets, 'Horwitz Defense-b').length === 0, 'a second pass changes nothing');
  const deck = { cards, lines };
  ok(S.deckBreakdown(deck, {}, Date.now(), 'progressive').due === 2
     && S.deckBreakdown(deck, {}, Date.now()).due === 6,
     'Progressive counts only the open new moves as due');
}

console.log('\nstats.js — the order a session meets its cards in');
{
  // Three cards: one due since yesterday, one answered (and failed) today, one never
  // seen. The shuffle inside each group means the assertion has to be about the
  // GROUPS, which is exactly what the rule is.
  const now = new Date('2026-08-30T18:00:00').getTime();
  const cards = [{ key: 'stale' }, { key: 'today' }, { key: 'new' }];
  const progress = {
    stale: { due: '2026-08-29T09:00:00.000Z', last_review: '2026-08-27T09:00:00' },
    today: { due: '2026-08-30T10:05:00.000Z', last_review: '2026-08-30T10:00:00' }
  };
  // Run it a few times: the answer must not depend on which way the shuffle fell.
  let alwaysRight = true, everyCardEveryTime = true;
  for(let i = 0; i < 20; i++){
    const order = S.orderByFreshness(cards, progress, now).map(c => c.key);
    if(order.join(',') !== 'stale,today,new') alwaysRight = false;
    if(order.length !== 3) everyCardEveryTime = false;
  }
  ok(alwaysRight,
     'a review already met today waits behind the ones that have not been met');
  ok(everyCardEveryTime, 'nothing is dropped from the queue — only reordered');

  // The point of the whole thing: reopening the deck later the same day does not open
  // on the position you just failed.
  const firstOf = () => S.orderByFreshness(cards, progress, now)[0].key;
  ok([...Array(20)].every(() => firstOf() !== 'today'),
     'reopening a deck the same day never starts on a move already answered today');

  // And with a fresh deck, or one that has been left alone for a day, the middle group
  // is empty and the plain rule — reviews first, new moves last — is what is left.
  const yesterday = new Date('2026-08-31T09:00:00').getTime();
  const later = S.orderByFreshness(cards, progress, yesterday).map(c => c.key);
  ok(later[2] === 'new' && later.indexOf('today') < 2,
     'a day later, both reviews come before the new move again');
  ok(S.orderByFreshness([], {}, now).length === 0, 'an empty deck orders to nothing');
}

console.log('\nstats.js — the new-move mix');
{
  // 40 reviews all due since yesterday, 40 moves never seen: the real case where a
  // plain reviews-first order serves forty reviews and not one new move.
  const now = new Date('2026-09-18T18:00:00').getTime();
  const cards = [], progress = {};
  for(let i = 0; i < 40; i++){
    cards.push({ key: 'r' + i });
    progress['r' + i] = { due: '2026-09-17T09:00:00.000Z', last_review: '2026-09-15T09:00:00' };
  }
  for(let i = 0; i < 40; i++) cards.push({ key: 'n' + i });
  const isNew = k => k.startsWith('n');
  const keysAt = perTen => S.orderByFreshness(cards, progress, now, perTen).map(c => c.key);

  // With no mix set, that is exactly what happens.
  ok(keysAt(0).slice(0, 40).every(k => !isNew(k)),
     'with no mix set, forty reviews still come before the first new move');

  const two = keysAt(2);
  ok(two.length === 80 && new Set(two).size === 80,
     'mixing drops nothing and duplicates nothing — it is an order, not a filter');
  ok(two.slice(0, 10).filter(isNew).length === 2,
     'at 2 in ten, two of the first ten cards are new');
  ok(two.slice(0, 20).filter(isNew).length === 4, 'and four of the first twenty');
  ok(!isNew(two[0]), 'a session never opens on a move you have never seen');
  // The rate is against the TOTAL, not against the reviews: 2 in every 10 answered.
  ok(two.slice(0, 50).filter(isNew).length === 10,
     'the rate is a share of what you answer, not of the reviews alone');

  const five = keysAt(5);
  ok(five.slice(0, 10).filter(isNew).length === 5, 'at 5 in ten, half of the first ten');
  ok(keysAt(1).slice(0, 10).filter(isNew).length === 1, 'at 1 in ten, one of the first ten');

  // Every card is still in there, wherever the mix put them.
  ok(two.filter(isNew).length === 40, 'every unseen move is still in the queue');

  // A value from another device, a hand-edited settings file, or simply nonsense.
  ok(S.clampMix('3') === 3 && S.clampMix(99) === 5 && S.clampMix(-4) === 0
     && S.clampMix(undefined) === 0 && S.clampMix('nonsense') === 0,
     'a newMix value out of range or unreadable is clamped, never trusted');

  // The two edges. Nothing to mix in, and nothing to mix INTO.
  const reviewsOnly = cards.slice(0, 40);
  ok(S.orderByFreshness(reviewsOnly, progress, now, 2).length === 40,
     'a deck with every move seen is unchanged by the mix');
  const freshOnly = cards.slice(40);
  ok(S.orderByFreshness(freshOnly, {}, now, 2).length === 40,
     'a brand-new deck with no reviews to mix into still drills every move');

  // Line mode gets it through the priority order, and a walk stays contiguous.
  const lineCards = ['a', 'b', 'c', 'd'].map(key => ({ key }));
  const lines = [{ tag: 'one', keys: ['a', 'b'] }, { tag: 'two', keys: ['c', 'd'] }];
  const walked = S.orderByLines(lineCards, {}, lines, now, 3);
  const wk = walked.order.map(c => c.key);
  ok(wk.length === 4 && new Set(wk).size === 4, 'line mode still emits every card once');
  ok(Math.abs(wk.indexOf('a') - wk.indexOf('b')) === 1
     && Math.abs(wk.indexOf('c') - wk.indexOf('d')) === 1,
     'and the mix never cuts into the middle of a walk');
}

console.log('\nstats.js — new moves today, as the ring reads it');
{
  const now = new Date('2026-09-18T18:00:00').getTime();
  const day = (n, fresh) => ({ '2026-09-18': { n, ok: n, new: fresh, lines: 0 } });

  const m = S.newMixToday(day(40, 8), now, 2);
  ok(m.count === 8, 'the ring prints the count of new moves, which is what was asked for');
  ok(m.done === 40 && Math.round(m.share * 100) === 20, 'and knows the share they were');
  ok(m.pct === 100, 'hitting the mix you set fills the ring');

  ok(S.newMixToday(day(40, 4), now, 2).pct === 50, 'half the mix is half a ring');
  ok(S.newMixToday(day(40, 0), now, 2).pct === 0, 'a day of pure reviews shows an empty one');
  ok(S.newMixToday(day(40, 20), now, 2).pct === 100, 'beating it caps the arc…');
  ok(S.newMixToday(day(40, 20), now, 2).count === 20, '…and never the number');

  const none = S.newMixToday({}, now, 2);
  ok(none.count === 0 && none.done === 0 && none.share === null && none.pct === 0,
     'before the first answer of the day there is no share, not a share of zero');
  // With the mix switched off the ring still says something rather than sitting empty.
  ok(S.newMixToday(day(10, 2), now, 0).pct === 100,
     'with no mix set the arc falls back to a 2-in-10 reference');
}

console.log('\nrepertoire.js — a move the position cannot play');
{
  // A typo, or a line edited into an illegal position: the FILE still parses, so it is
  // not dropped — everything before the bad move is drilled and the rest of the line
  // silently is not. That silence must not happen: the error has to name the file.
  const deck = buildDeck([
    { path: 'White/Sicilian/Open.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nf3 d6 3. Qh8 Nf6 *\n' }
  ], 'w');
  const bad = deck.errors.filter(e => e[1] !== 'PARSE');
  ok(bad.length === 1, `the unplayable move is reported (got ${bad.length})`);
  ok(bad[0][0] === 'White/Sicilian/Open.pgn',
     'named by the FILE, not by the variant name walk() carries');
  ok(bad[0][1] === 'Qh8', 'and by the move that could not be played');
  ok(deck.cards.length > 0, 'the moves before it are still drilled');
  ok(deck.errors.every(e => (e[2] || '').length <= 60),
     'the reason is short enough to put on a phone screen');

  // A file that will not parse at all is the other error, and stays distinguishable.
  const torn = buildDeck([{ path: 'a.pgn', text: '[Event "x"]\n\n1. e4 ( ( *\n' }], 'w');
  ok(torn.errors.some(e => e[1] === 'PARSE'), 'a file that cannot be read says PARSE');
  ok(torn.errors.every(e => e[0] === 'a.pgn'), 'and names its file too');

  // The clean case, so a validator that cries wolf would be caught here.
  const good = buildDeck([{ path: 'b.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nf3 d6 3. d4 *\n' }], 'w');
  ok(good.errors.length === 0, 'a sound file reports nothing');
}

console.log('\nfolderstore.js — the omitted file');
{
  ok(FS.OMITTED_JSON_PATH === '.tabiya/omitted.json',
     'omissions travel in the folder, next to the bookmarks');
}


console.log('\nrepertoire.js — a comment with no move after it');
{
  // "( 9... Nbc6 ) { the point of the line } *" is legal PGN that the grammar alone
  // rejects; dropping the file whole would mean its lines are never drilled. A real
  // French (Black) file ends exactly that way.
  const head = '[Event "?"]\n[Result "*"]\n\n';
  const dangling = head + '1. d4 e6 2. c4 Nf6 ( 2... f5 ) { the point of the line } *\n';
  const nested   = head + '1. d4 e6 2. c4 Nf6 ( 2... f5 ( 2... d5 ) ) { a note } *\n';
  const run      = head + '1. d4 e6 2. c4 Nf6 ( 2... f5 ) { one } $14 { two } *\n';
  for(const [label, text] of [['at the end', dangling], ['after a nested variation', nested],
                              ['a whole run of them', run]]){
    const d = buildDeck([{ path: 'x.pgn', text }], 'b');
    ok(d.stats.errors === 0 && d.cards.length > 0, `a dangling comment ${label} still parses`);
  }

  // What must NOT change: a comment that a move follows is ordinary annotation and is
  // load-bearing for the "{comment} $NAG" reordering, so it has to survive untouched.
  const keep = head + '1. d4 e6 2. c4 Nf6 ( 2... f5 ) { still thinking } 3. Nf3 Bb4+ *\n';
  const kept = buildDeck([{ path: 'x.pgn', text: keep }], 'b');
  ok(kept.stats.errors === 0, 'a comment that is followed by a move is left alone');
  ok(normalizePgn(keep).includes('{ still thinking }'),
     'and is still in the text the parser sees');
  ok(!normalizePgn(dangling).includes('the point of the line'),
     'while the dangling one is dropped before parsing');

  // A parse failure that is NOT recoverable must still be reported rather than hidden.
  const broken = buildDeck([{ path: 'bad.pgn', text: head + '1. d4 e6 2. Qz9 *\n' }], 'b');
  ok(broken.errors.length > 0, 'a file that genuinely will not parse is reported');
}

// ================================================================
// The PGN editor — offsets, markers, and the write path
// ================================================================
// A fixture with every trait of real repertoire files: a byte-order mark, ~79-column
// wrapping (a move split across lines), a [%cal]+prose comment abutting the next
// move number, `)` abutting a move number, NAGs before `)`. The moves are generic
// Giuoco Pianissimo, not a real repertoire.
const BOM = '\uFEFF';
const HEAD = '[Event "?"]\n[Result "*"]\n\n';
const ITAL = BOM + HEAD +
  '1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5 (3...Nf6 4.d3 Bc5 5.O-O d6 6.c3 a6 7.a4 Ba7 8.Re1\n' +
  'O-O $10 )(3...d6 4.d4 exd4 5.Nxd4 $14 )4.c3 Nf6 {[%cal Gg8f6][#]Plan: d4 y\n' +
  'enroque.}5.d3 d6 6.O-O O-O 7.Re1 a6 8.a4 Ba7 $10 *\n';

// The position key before a given move sequence, straight from chess.js.
const keyAfter = sans => {
  const c = new Chess();
  for(const s of sans) c.move(s);
  return posKey(c.fen());
};

console.log('\npgnlocate.js — offsets and trailing runs');
{
  // The walker's offsets must point into the ORIGINAL text, BOM included: they are
  // what the write path splices by.
  let seen = null;
  walkMoves(ITAL, ev => { if(ev.san === 'e4' && ev.depth === 0){ seen = ev; return true; } });
  ok(seen && ITAL.slice(seen.start, seen.end) === 'e4', 'token offsets index the original text (BOM intact)');

  // A move's trailing run: its comment, up to but not into the next move number.
  let nf6 = null;
  walkMoves(ITAL, ev => { if(ev.san === 'Nf6' && ev.depth === 0){ nf6 = ev; return true; } });
  const run = trailingRun(ITAL, nf6.end);
  ok(run.comments.length === 1 && run.comments[0].inner.includes('Plan'),
     'trailingRun finds the comment glued to the move');
  ok(ITAL[run.insertAt] === '5', 'insertAt lands right before the next move number');

  // A NAG belongs to its move; a "(" does not.
  const t = HEAD + '1.e4 e5 $1 (1...c5 2.Nf3 ) 2.Nf3 *\n';
  let e5 = null;
  walkMoves(t, ev => { if(ev.san === 'e5'){ e5 = ev; return true; } });
  const r2 = trailingRun(t, e5.end);
  ok(t.slice(e5.end, r2.insertAt).trim() === '$1', 'the NAG is inside the run');
  ok(t[r2.insertAt + 1] === '(', 'the variation is not');
}

console.log('\npgnwrite.js — markers');
{
  const m = PW.formatOmitMarker('Nf6', '+0.22', 20);
  ok(m === '[%tab x Nf6 +0.22/20]', 'marker format matches the agreed shape');
  const parsed = PW.parseTabMarkers(` ${m} ${PW.STUB_MARKER} [%tab x Bd6]`);
  ok(parsed.length === 3, 'all three markers parse');
  ok(parsed[0].kind === 'omit' && parsed[0].san === 'Nf6' && parsed[0].eval === '+0.22'
     && parsed[0].depth === 20, 'omit marker round-trips san, eval and depth');
  ok(parsed[1].kind === 'stub', 'stub marker recognised');
  ok(parsed[2].kind === 'omit' && parsed[2].eval === '' && parsed[2].depth === null,
     'a hand-typed marker without an eval is honoured');
  ok(PW.parseTabMarkers('[%tab x Rd1 −0.4/18]')[0].eval === '-0.4',
     'the display minus sign is normalised on parse');
  ok(PW.formatOmitMarker('Rd1', '−0.4', 18) === '[%tab x Rd1 -0.4/18]',
     'and on format');

  ok(PW.stripMachinery('[%cal Gg8f6][#]Plan: d4 y enroque.') === 'Plan: d4 y enroque.',
     'stripMachinery removes [%cal] and [#], keeps the prose');
  ok(PW.stripMachinery('[%tab x Nf6 +0.2/20]') === '', 'a marker-only comment has no prose');
}

console.log('\npgnwrite.js — omit');
{
  // Position before 5.d3 in the fixture's mainline.
  const key = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);
  const q = { fenKey: key, sans: ['d3'], rejSan: 'd4',
              marker: PW.formatOmitMarker('d4', '+0.30', 20) };
  const { edits, hits } = PW.omitEdits(ITAL, [q]);
  ok(hits === 1, 'one place found for the omission');
  const out = PW.applyEdits(ITAL, edits);
  ok(out.startsWith(BOM), 'the BOM survives the write');
  ok(out.includes('5.d3 { [%tab x d4 +0.30/20] }'), 'the marker hangs on the OWN move');
  ok(out.includes('Plan: d4 y\nenroque.'), 'the existing comment and its wrapping are untouched');
  const rebuilt = buildDeck([{ path: 'i.pgn', text: out }], 'w');
  ok(rebuilt.stats.errors === 0, 'the edited file still parses');
  ok(rebuilt.cards.length === buildDeck([{ path: 'i.pgn', text: ITAL }], 'w').cards.length,
     'an omission changes no cards');

  // Idempotency: the gate is the marker already being there, not a count.
  const again = PW.omitEdits(out, [q]);
  ok(again.hits === 0 && again.skipped === 1, 're-omitting adds nothing');

  // Per-query counts. The drift detector asks one file about every omission
  // the deck holds in a single walk, and has to know WHICH of them the file is missing
  // — an aggregate would report "something drifted here" and nothing more.
  const q2 = { fenKey: keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3']),
               sans: ['Nf6'], rejSan: 'd6', marker: PW.formatOmitMarker('d6', '-0.10', 20) };
  const both = PW.omitEdits(ITAL, [q, q2]);
  ok(both.perQuery.length === 2, 'a count comes back for every query asked');
  ok(both.perQuery[0] === 1 && both.perQuery[1] === 1, 'each query is counted separately');
  ok(both.hits === both.perQuery.reduce((a, b) => a + b, 0), 'the counts add up to the total');
  ok(PW.applyEdits(ITAL, both.edits).match(/\[%tab x/g).length === 2,
     'and both markers still land in one pass');
  // A query nobody matches reports zero rather than dropping out of the list.
  const miss = PW.omitEdits(ITAL, [{ fenKey: 'nowhere', sans: ['Nf3'], rejSan: 'd4', marker: 'x' }, q]);
  ok(miss.perQuery[0] === 0 && miss.perQuery[1] === 1, 'an unmatched query keeps its place at 0');
  // The marker already present is a skip, not a miss: that is exactly how a place that
  // already carries the decision is told apart from one that has drifted.
  const marked1 = PW.applyEdits(ITAL, PW.omitEdits(ITAL, [q]).edits);
  ok(PW.omitEdits(marked1, [q, q2]).perQuery[0] === 0,
     'a place already carrying the marker counts as no drift');

  // Propagation: a position reached twice gets the marker in BOTH places.
  const TRANS = BOM + HEAD +
    '1.Nf3 Nf6 2.g3 (2.b3 g6 3.g3 Bg7 4.Bb2 O-O )2...g6 3.b3 Bg7 4.Bb2 O-O 5.Bg2 *\n';
  const tkey = keyAfter(['Nf3','Nf6','g3','g6','b3','Bg7']);
  const tq = { fenKey: tkey, sans: ['Bb2'], rejSan: 'Bg2',
               marker: PW.formatOmitMarker('Bg2', '+0.10', 20) };
  const tr = PW.omitEdits(TRANS, [tq]);
  ok(tr.hits === 2, 'the decision propagates to every place the position occurs');
  const tout = PW.applyEdits(TRANS, tr.edits);
  ok((tout.match(/\[%tab x Bg2/g) || []).length === 2, 'both places carry the marker');
  ok(buildDeck([{ path: 't.pgn', text: tout }], 'w').stats.errors === 0,
     'the doubly-marked file still parses');

  // A comment glued to the move ({...}5.d3) is respected: the marker goes after it.
  const gkey = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3']);
  const gq = { fenKey: gkey, sans: ['Nf6'], rejSan: 'd6',
               marker: PW.formatOmitMarker('d6', '-0.10', 20) };
  const gout = PW.applyEdits(ITAL, PW.omitEdits(ITAL, [gq]).edits);
  ok(gout.includes('enroque.} { [%tab x d6 -0.10/20] }5.d3'),
     'a marker lands after the existing comment, before the next move number');
  ok(buildDeck([{ path: 'g.pgn', text: gout }], 'w').stats.errors === 0,
     'and the abutting result still parses');
}

console.log('\npgnwrite.js — remove (allow again)');
{
  const key = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);
  const q = { fenKey: key, sans: ['d3'], rejSan: 'd4',
              marker: PW.formatOmitMarker('d4', '+0.30', 20) };
  const marked = PW.applyEdits(ITAL, PW.omitEdits(ITAL, [q]).edits);

  const rem = PW.removeOmitEdits(marked, [{ fenKey: key, rejSan: 'd4' }]);
  ok(rem.hits === 1, 'the marker is found for removal');
  const clean = PW.applyEdits(marked, rem.edits);
  ok(!clean.includes('[%tab'), 'a marker-only comment goes entirely');
  ok(clean.includes('5.d3 d6'), 'the seam reads naturally after the delete');
  ok(buildDeck([{ path: 'c.pgn', text: clean }], 'w').stats.errors === 0, 'still parses');

  // A comment that also holds prose keeps the prose.
  const mixed = HEAD + '1.e4 e5 {solid [%tab x c5 +0.1/20] as ever} 2.Nf3 *\n';
  const k1 = keyAfter(['e4']);
  const mixedOut = PW.applyEdits(mixed, PW.removeOmitEdits(mixed, [{ fenKey: k1, rejSan: 'c5' }]).edits);
  ok(mixedOut.includes('{solid as ever}'), 'prose survives when its marker is removed');

  // A comment alone on its line must not leave a blank line behind — some PGN
  // readers treat one as the end of the game.
  const alone = HEAD + '1.e4 e5\n{ [%tab x c5 +0.1/20] }\n2.Nf3 *\n';
  const aloneOut = PW.applyEdits(alone, PW.removeOmitEdits(alone, [{ fenKey: k1, rejSan: 'c5' }]).edits);
  ok(!/\n\s*\n\s*2\.Nf3/.test(aloneOut), 'no blank line is left inside the movetext');
  ok(aloneOut.includes('2.Nf3'), 'the following move is intact');
}

console.log('\npgnwrite.js — collect');
{
  const key = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);
  const q = { fenKey: key, sans: ['d3'], rejSan: 'd4',
              marker: PW.formatOmitMarker('d4', '+0.30', 20) };
  const marked = PW.applyEdits(ITAL, PW.omitEdits(ITAL, [q]).edits);
  const col = PW.collectTab(marked);
  ok(col.omits.length === 1, 'the omission is collected from the text');
  const o = col.omits[0];
  ok(o.fenKey === key && o.hisSan === 'd3' && o.rejSan === 'd4'
     && o.eval === '+0.30' && o.depth === 20,
     'with position, both moves, eval and depth');
  ok(o.line.startsWith('1.e4 e5'), 'and the human-readable move order');
  ok(col.stubs.length === 0, 'no stubs in a whole file');

  // Comments, by the position they describe.
  const reachKey = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);  // after 4...Nf6
  const planKey  = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3']);       // before 4...Nf6
  const found = PW.collectComments(ITAL, new Set([reachKey, planKey]));
  ok(found.some(c => c.key === reachKey && c.kind === 'reach' && c.text === 'Plan: d4 y enroque.'),
     'a comment on the move that PRODUCES the position is a reach comment');
  ok(found.some(c => c.key === planKey && c.kind === 'plan'),
     'and a plan comment for the position it is played from');
  ok(found.every(c => !c.text.includes('[%cal]') && !c.text.includes('[#]')),
     'machinery is stripped from what the drill will show');
}

console.log('\npgnwrite.js — replace and the stub');
{
  // Replace 5.d3 with 5.d4 in the mainline: the continuation is discarded, the old
  // move becomes a marker. NO stub marker is written (bookmarks
  // only on demand); the stub tests below read an older file that carries one.
  const key = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);
  const r = PW.replaceEdits(ITAL, {
    fenKey: key, oldSan: 'd3', newSan: 'd4',
    marker: PW.formatOmitMarker('d3', '+0.30', 20)
  });
  ok(r.places.length === 1, 'one place to replace');
  ok(r.discarded === 7, `the old continuation is 7 moves (got ${r.discarded})`);
  const out = PW.applyEdits(ITAL, r.edits);
  ok(out.includes('5.d4 { [%tab x d3 +0.30/20] } *') && !out.includes('stub'),
     'new move, judgement marker, NO stub marker, and the result survives');
  const old = out.replace('5.d4 { [%tab x d3 +0.30/20] }', '5.d4 { [%tab x d3 +0.30/20] [%tab stub] }');
  ok(!out.includes('7.Re1 a6'), 'the discarded continuation is gone from the top level');
  ok(out.includes('8.Re1\nO-O $10 )'), 'the untouched variation keeps its own 8.Re1');
  const deck = buildDeck([{ path: 'r.pgn', text: out }], 'w');
  ok(deck.stats.errors === 0, 'the replaced file parses');
  ok(deck.cards.find(c => c.key === key)?.expected.some(e => e.san === 'd4'),
     'the deck now drills the NEW move');

  // Inside a variation the discard stops at the matching ")".
  const vkey = keyAfter(['e4','e5','Nf3','Nc6','Bc4','d6']);
  const v = PW.replaceEdits(ITAL, {
    fenKey: vkey, oldSan: 'd4', newSan: 'c3',
    marker: PW.formatOmitMarker('d4', '+0.20', 20)
  });
  const vout = PW.applyEdits(ITAL, v.edits);
  ok(v.discarded === 2, 'two moves discarded inside the variation');
  ok(vout.includes('4.c3 { [%tab x d4 +0.20/20] } )'),
     'the variation closes right after the new move, no stub');
  const vold = vout.replace('4.c3 { [%tab x d4 +0.20/20] }', '4.c3 { [%tab x d4 +0.20/20] [%tab stub] }');
  ok(vout.includes('4.c3 Nf6 {'), 'the mainline 4.c3 is untouched');
  ok(buildDeck([{ path: 'v.pgn', text: vout }], 'w').stats.errors === 0, 'and it parses');

  // The stub is collected, and extending it writes the continuation and takes the
  // marker down.
  const col = PW.collectTab(old);
  ok(col.stubs.length === 1 && col.stubs[0].san === 'd4' && !col.stubs[0].extended,
     'the stub is found and knows it has no continuation yet');
  const ext = PW.extendStubEdits(old, { fenKey: key, san: 'd4', contSans: ['exd4', 'cxd4', 'Bb4+'] });
  ok(ext.hits === 1, 'the stub is extended');
  const eout = PW.applyEdits(old, ext.edits);
  ok(eout.includes('5.d4 { [%tab x d3 +0.30/20] } 5...exd4 6.cxd4 Bb4+ *'),
     'continuation written with correct numbering, stub marker gone, omit marker kept');
  ok(buildDeck([{ path: 'e.pgn', text: eout }], 'w').stats.errors === 0, 'and it parses');
  ok(PW.collectTab(eout).stubs.length === 0, 'no stub is reported');

  // The same write, extending a stub (extendStubEdits). Two seams matter and real files
  // hold both — a stub at the end of the MAINLINE (covered above, before `*`) and one
  // closing a VARIATION with `)`. And a place that already grew back is left alone,
  // which is what stops the board's line overwriting a continuation somebody typed.
  const vext = PW.extendStubEdits(vold, { fenKey: vkey, san: 'c3', contSans: ['Nf6', 'd3'] });
  ok(vext.hits === 1, 'a stub closing a variation is extended too');
  const vextOut = PW.applyEdits(vold, vext.edits);
  ok(vextOut.includes('4.c3 { [%tab x d4 +0.20/20] } 4...Nf6 5.d3 )'),
     'the continuation goes in before the closing paren, and the stub marker goes');
  ok(buildDeck([{ path: 've.pgn', text: vextOut }], 'w').stats.errors === 0, 'and it parses');
  ok(PW.extendStubEdits(vextOut, { fenKey: vkey, san: 'c3', contSans: ['Bc4'] }).hits === 0,
     'a place that already has a continuation is never extended again');

  // A stub whose line grew back by hand reports `extended`, and clearing takes just
  // the marker.
  const handEdited = old.replace('} *', '} 5...exd4 *');
  const hcol = PW.collectTab(handEdited);
  ok(hcol.stubs.length === 1 && hcol.stubs[0].extended, 'a hand-extended stub says so');
  const cleared = PW.applyEdits(handEdited,
    PW.clearStubEdits(handEdited, { fenKey: key, san: 'd4' }).edits);
  ok(!cleared.includes('stub') && cleared.includes('[%tab x d3'),
     'clearing removes the stub marker and keeps the judgement');

  // Patching with a continuation: no stub at all.
  const p = PW.replaceEdits(ITAL, {
    fenKey: key, oldSan: 'd3', newSan: 'd4',
    marker: PW.formatOmitMarker('d3', '+0.30', 20),
    contSans: ['exd4', 'cxd4', 'Bb4+']
  });
  const pout = PW.applyEdits(ITAL, p.edits);
  ok(pout.includes('5.d4 { [%tab x d3 +0.30/20] } 5...exd4 6.cxd4 Bb4+ *'),
     'a replacement with a continuation writes it in one step, without a stub');
  ok(buildDeck([{ path: 'p.pgn', text: pout }], 'w').stats.errors === 0, 'and it parses');
}

console.log('\npgnwrite.js — continuationAfter and applyEdits');
{
  const key = keyAfter(['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6']);
  const cont = PW.continuationAfter(ITAL, key, 'd3');
  ok(cont.join(' ') === 'd6 O-O O-O Re1 a6 a4 Ba7',
     `the continuation is the branch mainline (got "${cont.join(' ')}")`);

  // Nested variations and sibling branches stay out of a continuation.
  const NEST = HEAD + '1.e4 e5 2.Nf3 Nc6 (2...d6 3.d4 (3.Bc4 g6 4.c3 )3...exd4 4.Nxd4 )' +
               '(2...Nf6 3.Nxe5 d6 )3.Bb5 a6 *\n';
  const nkey = keyAfter(['e4','e5','Nf3','d6']);
  const ncont = PW.continuationAfter(NEST, nkey, 'd4');
  ok(ncont.join(' ') === 'exd4 Nxd4',
     `nested variation and sibling branch excluded (got "${ncont.join(' ')}")`);

  // formatContinuation numbering from a Black-to-move start.
  const c = new Chess();
  for(const s of ['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6','d4']) c.move(s);
  ok(PW.formatContinuation(c.fen(), ['exd4', 'cxd4', 'Bb4+']) === '5...exd4 6.cxd4 Bb4+',
     'Black-first continuations are numbered with "..."');

  // An edit inside a span another edit deletes is dropped, not spliced into limbo.
  const edits = [
    { start: 10, end: 30, insert: 'X' },
    { start: 15, end: 15, insert: 'Y' },     // inside the deleted span
    { start: 40, end: 40, insert: 'Z' }
  ];
  const s = 'a'.repeat(50);
  const applied = PW.applyEdits(s, edits);
  ok(!applied.includes('Y') && applied.includes('X') && applied.includes('Z'),
     'an edit swallowed by an outer replacement is dropped');
}

console.log('\npgnfiles.js — temp-and-swap, verify, rollback');
{
  // An in-memory backend with the same contract as the real ones.
  const makeBackend = (opts = {}) => {
    const files = new Map();
    return {
      files,
      async readFile(ref, path){ return files.has(path) ? files.get(path) : null; },
      async writeFile(ref, path, text){
        if(opts.failOn === path) throw new Error('provider said no');
        files.set(path, opts.corruptOn === path ? text + 'GARBAGE' : text);
      },
      async deleteFile(ref, path){ files.delete(path); },
      async rename(ref, path, newName){
        const dir = path.split('/').slice(0, -1).join('/');
        const target = dir ? `${dir}/${newName}` : newName;
        files.set(target, files.get(path));
        files.delete(path);
      }
    };
  };

  const deck = {
    id: 'Italian-w', folderDir: 'White/Italian',
    sources: [{ path: 'Main.pgn', text: ITAL }, { path: 'Other.pgn', text: ITAL }]
  };

  // The happy path: temp written, verified, swapped, no residue.
  const b1 = makeBackend();
  b1.files.set('White/Italian/Main.pgn', ITAL);
  await PF.writeVerified(b1, {}, 'White/Italian/Main.pgn', ITAL + ' ', null);
  ok(b1.files.get('White/Italian/Main.pgn') === ITAL + ' ', 'the swap lands the new text');
  ok(![...b1.files.keys()].some(k => k.endsWith('.tmp')), 'no temp file is left behind');

  // A verify failure never touches the original.
  const b2 = makeBackend();
  b2.files.set('White/Italian/Main.pgn', ITAL);
  let threw = null;
  try { await PF.writeVerified(b2, {}, 'White/Italian/Main.pgn', 'broken', () => 'it does not parse.'); }
  catch(e){ threw = e.message; }
  ok(threw && threw.includes('NOT touched'), 'a failed verify fails loudly');
  ok(b2.files.get('White/Italian/Main.pgn') === ITAL, 'and the original is untouched');

  // A batch that fails on file 2 rolls file 1 back.
  const b3 = makeBackend({ corruptOn: 'White/Italian/Other.pgn.tmp' });
  b3.files.set('White/Italian/Main.pgn', ITAL);
  b3.files.set('White/Italian/Other.pgn', ITAL);
  let batchErr = null;
  try {
    await PF.applyToFiles(b3, {}, deck, [
      { rel: 'Main.pgn', newText: ITAL + ' ' },
      { rel: 'Other.pgn', newText: ITAL + ' ' }
    ]);
  } catch(e){ batchErr = e.message; }
  ok(!!batchErr, 'the batch reports the failure');
  ok(b3.files.get('White/Italian/Main.pgn') === ITAL, 'the file already written was rolled back');
  ok(b3.files.get('White/Italian/Other.pgn') === ITAL, 'the failing file was never touched');

  // A batch that succeeds records the operation for undo.
  const b4 = makeBackend();
  b4.files.set('White/Italian/Main.pgn', ITAL);
  b4.files.set('White/Italian/Other.pgn', ITAL);
  // Each file reports as it lands: a write of several files is seconds of silence on
  // a phone otherwise, and the drill turns this into a bar.
  const seen = [];
  const n = await PF.applyToFiles(b4, {}, deck, [
    { rel: 'Main.pgn', newText: ITAL + ' ' },
    { rel: 'Other.pgn', newText: ITAL + ' ' }
  ], null, (done, total) => seen.push(`${done}/${total}`));
  ok(n === 2, 'both files written');
  ok(seen.join(' ') === '1/2 2/2', `progress is reported per file (got "${seen.join(' ')}")`);
  ok(PF.lastOp?.files.length === 2, 'the operation is undoable');
  const undone = await PF.undoLastOp(b4, {}, deck);
  ok(undone === 2 && b4.files.get('White/Italian/Main.pgn') === ITAL,
     'undo puts the previous text back');
  ok(PF.sessionUndo.get('Italian-w|Main.pgn') === ITAL,
     'the session stash holds the pre-edit text');
}

console.log('\ntree.js — the repertoire as a graph');
{
  // 1.e4 c5 2.Nc3 and then four Black replies, one of them deep and forced, one with
  // a variation of its own, and two that transpose into each other.
  const SRC = [
    { path: 'Deep/Najdorfish.pgn',
      text: '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 3. f4 Nc6 4. Nf3 g6 5. Bc4 e6 6. O-O *\n' },
    { path: 'Deep/Frenchy.pgn',
      text: '[Event "x"]\n\n1. e4 c5 2. Nc3 e6 3. f4 a6 (3... d5 4. exd5) 4. Nf3 *\n' },
    { path: 'Trans/Knight.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nc3 Nc6 3. f4 g6 4. Nf3 Bg7 *\n' },
    { path: 'Trans/Fianchetto.pgn', text: '[Event "x"]\n\n1. e4 c5 2. Nc3 g6 3. f4 Nc6 4. Nf3 Bg7 *\n' }
  ];
  const T = buildTree(SRC, 'w');
  ok(T.errors.length === 0, 'the sources build with no errors');

  // The map must contain move 1 or it cannot be navigated from the start position —
  // the one rule buildDeck has that this walk deliberately does not.
  const root = T.nodes.get(ROOT_KEY);
  ok(!!root && root.moves.has('e4'), 'the root position holds the first move');

  // Forced runs collapse: the root has one move, so the first real page is the branch.
  const open = runFrom(T.nodes, ROOT_KEY);
  ok(open.sans.join(' ') === 'e4 c5 Nc3', `the opening run collapses (got "${open.sans.join(' ')}")`);
  const branch = T.nodes.get(open.endKey);
  ok(branch.moves.size === 4, `the first branch point has four replies (got ${branch.moves.size})`);

  const rows = rowsFor(T.nodes, open.endKey, { fileCount: T.stats.files });
  // Decision 5: lines under the branch desc, then deepest line desc, then SAN asc.
  ok(rows.map(r => r.san).join(' ') === 'e6 d6 g6 Nc6',
     `rows sort by lines, then depth, then SAN (got "${rows.map(r => r.san).join(' ')}")`);
  ok(rows[0].leaves === 2 && rows[1].leaves === 1, 'the branch with a variation counts two lines');
  ok(rows[1].depth === 7 && rows[2].depth === 4, 'depth breaks the tie between equal line counts');

  // A chain of single-child nodes is the label of the row that leads into it, not a
  // page of its own.
  const d6 = rows.find(r => r.san === 'd6');
  ok(d6.ends === true, 'a run that reaches a leaf says so');

  // ONE ROW PER DECISION, with NO exception: a tail is one ply too. Show only one move,
  // even if there is only one line: a row loads the next move, not the last move of the line.
  ok(rows.every(r => r.steps.length === 1 && r.sans.length === 1),
     'every row is ONE ply deep, tails included');
  ok(rows.every(r => r.targetKey === r.firstKey),
     'so tapping any row lands on its own move, never at the end of the line');
  ok(runFrom(T.nodes, d6.firstKey).sans.join(' ') === 'f4 Nc6 Nf3 g6 Bc4 e6 O-O',
     'and the rest of a tail is still there to walk');
  const d6line = ['d6', ...runFrom(T.nodes, d6.firstKey).sans];
  ok(formatRun(branch.fen, d6line) === '2.\u00a0…\u00a0d6 3.f4 Nc6 4.Nf3 g6 5.Bc4 e6 6.O-O',
     `move numbers start where the line does (got "${formatRun(branch.fen, d6line)}")`);

  // Everything is move-based, not file-based: no file name on a row.
  ok(rows.every(r => !('file' in r)), 'no row carries a file name');

  // Transpositions are first-class. 2...Nc6 3.f4 g6 and 2...g6 3.f4 Nc6 are one page.
  const merge = [...T.nodes.values()].filter(n => n.prevs.size > 1);
  ok(merge.length === 1, `the two move orders reach one position (got ${merge.length})`);
  ok([...merge[0].prevs.values()].map(p => p.san).sort().join(',') === 'Nc6,g6',
     'both ways in are kept');
  ok(merge[0].leaves === 1, 'the shared continuation is not counted twice below the merge');

  // A page is a position, so it can be entered from anywhere — but the breadcrumb
  // still has to say something true. Shortest route, breadth-first.
  const path = pathTo(T.nodes, ROOT_KEY, merge[0].key);
  ok(path.length === 6, `pathTo finds the shortest route (got ${path.length})`);
  ok(path.at(-1).key === merge[0].key, 'the path ends at the position asked for');
  ok(pathTo(T.nodes, ROOT_KEY, ROOT_KEY).length === 0, 'the root needs no path');

  // The card set under a node is what "practice this variant" drills, and it has to
  // agree with the deck exactly or the button would drill the wrong thing.
  const D = buildDeck(SRC, 'w');
  const under = cardKeysUnder(T.nodes, ROOT_KEY, 'w');
  const cards = new Set(D.cards.map(c => c.key));
  ok(under.size === cards.size && [...cards].every(k => under.has(k)),
     `the whole map drills exactly the deck (${under.size} vs ${cards.size})`);
  const deeper = cardKeysUnder(T.nodes, d6.firstKey, 'w');
  ok(deeper.size < under.size && [...deeper].every(k => under.has(k)),
     'a node lower down drills a subset');
}
{
  // A conflict — two repertoire moves at one position, the known shape of a
  // repertoire inconsistency. Two rows, flagged; never collapsed into a warning.
  const T = buildTree([
    { path: 'Ruy.pgn',    text: '1. e4 e5 2. Nf3 Nc6 3. Bb5 *' },
    { path: 'Italian.pgn', text: '1. e4 e5 2. Nf3 Nc6 3. Bc4 *' }
  ], 'w');
  const split = [...T.nodes.values()].find(n => n.moves.size > 1 && n.turn === 'w');
  ok(!!split && isConflict(split, 'w'), 'two files disagreeing at one position is a conflict');
  ok(rowsFor(T.nodes, split.key, { fileCount: 2 }).length === 2, 'it renders as two rows');
  ok(!isConflict(T.nodes.get(ROOT_KEY), 'w'), 'a position with one move is not a conflict');
}
{
  // posKey drops the move counters, so a repetition line closes a LOOP in the graph.
  // Every walk has to survive one; this line is the reason the visiting marks exist.
  const T = buildTree([{ path: 'Rep.pgn', text: '1. e4 e5 2. Nf3 Nf6 3. Ng1 Ng8 4. Nf3 *' }], 'w');
  const looped = [...T.nodes.values()].filter(n => n.cyclic);
  ok(looped.length > 0, 'a repetition is detected rather than followed for ever');
  ok(Number.isFinite(T.nodes.get(ROOT_KEY).leaves), 'the line count still terminates');
  ok(runFrom(T.nodes, ROOT_KEY).sans.length < 40, 'a forced run stops at the repetition');
}
{
  // A move marked `?!` is in the file and its line continues, so it is on the
  // map — but buildDeck records no card for it, and the practice set must agree.
  const SRC = [{ path: 'Dub.pgn', text: '1. e4 c5 2. Nc3 d6 (2... e6 3. f4 a6) 3. f4?! a6 *' }];
  const T = buildTree(SRC, 'w');
  const rows = rowsFor(T.nodes, runFrom(T.nodes, ROOT_KEY).endKey, { fileCount: 1 });
  ok(rows.length === 2 && rows[0].san === 'd6', 'the page still branches on the two replies');
  ok(runFrom(T.nodes, rows[0].firstKey).sans.join(' ') === 'f4?! a6',
     'the annotation glyph reaches the line view (rows are one ply)');
  const under = cardKeysUnder(T.nodes, ROOT_KEY, 'w');
  const cards = new Set(buildDeck(SRC, 'w').cards.map(c => c.key));
  ok(under.size === cards.size, `a dubious-only position is on the map but not drilled (${under.size} vs ${cards.size})`);
}
{
  // One file name on two rows of the same page names neither of them.
  const T = buildTree([
    { path: 'One.pgn', text: '1. e4 c5 2. Nc3 d6 (2... e6 3. f4) 3. f4 *' },
    { path: 'Two.pgn', text: '1. d4 d5 2. c4 *' }
  ], 'w');
  const after = runFrom(T.nodes, ROOT_KEY);
  // Two first moves now, so the root IS the branch point.
  ok(after.sans.length === 0, 'a deck with two first moves branches at the root');
  const e4 = T.nodes.get(ROOT_KEY).moves.get('e4');
  const rows = rowsFor(T.nodes, runFrom(T.nodes, e4.toKey).endKey);
  ok(rows.length === 2, 'two rows at the branch');
}

console.log('\npgnwrite.js — validated evals ([%tab ok …])');
{
  ok(PW.formatOkMarker('+0.12', 30, 'SF18') === '[%tab ok +0.12/30 SF18]', 'the marker formats');
  ok(PW.formatOkMarker('\u22120.35', 32, 'SF18') === '[%tab ok -0.35/32 SF18]',
     'the display minus is normalised on the way in, like the omit marker');

  const m = PW.parseTabMarkers(' prose [%tab ok +0.12/30 SF18] more ')[0];
  ok(m.kind === 'ok' && m.eval === '+0.12' && m.depth === 30 && m.engine === 'SF18',
     'and parses back');
  ok(PW.parseTabMarkers(' [%tab ok \u22120.35/32 SF18] ')[0].eval === '-0.35',
     'a hand-copied Unicode minus parses too');
  // It must not disturb the marker it is the mirror of.
  const both = PW.parseTabMarkers(' [%tab x Qe2 -0.17/22] [%tab ok +0.12/30 SF18] ');
  ok(both.length === 2 && both[0].kind === 'omit' && both[0].san === 'Qe2' && both[1].kind === 'ok',
     'an omission and a validation can share one comment');
  ok(PW.stripMachinery('Texto [%tab ok +0.12/30 SF18] mas') === 'Texto mas',
     'and it is machinery, so it never shows in the prose');

  // Which verdict counts.
  const mk = (depth, engine) => ({ depth, engine });
  ok(PW.okStands(mk(30, 'SF18'), 'SF18', 14), 'a deeper recorded search stands over a shallow live one');
  ok(PW.okStands(mk(30, 'SF18'), 'SF18', 30), 'an equal-depth live search does not supersede it');
  ok(!PW.okStands(mk(14, 'SF18'), 'SF18', 20), 'the SAME engine searching deeper does supersede it');
  ok(PW.okStands(mk(14, 'RECKLESS'), 'SF18', 20),
     'a DIFFERENT engine never supersedes, however deep — it is a second opinion');
  ok(PW.okStands(mk(null, 'SF18'), 'SF18', 20), 'a marker with no depth stands: unknowns keep the record');
  ok(!PW.okStands(mk(14, ''), 'SF18', 20),
     'a hand-written marker naming no engine is judged on depth alone');
  ok(!PW.okStands(null, 'SF18', 20), 'and no marker is not a validation');

  // Two Stockfish VERSIONS are the same engine a year apart, not two engines.
  // The newer one wins at equal depth or deeper; the older never overrules it.
  ok(!PW.okStands(mk(20, 'SF18'), 'SF19', 20),
     'a newer Stockfish supersedes at EQUAL depth — the versions are not the same quantity');
  ok(!PW.okStands(mk(20, 'SF18'), 'SF19', 26), 'and of course when it also searches deeper');
  ok(PW.okStands(mk(30, 'SF18'), 'SF19', 14),
     'but a shallow search by the newer engine leaves a deep recorded one standing');
  ok(PW.okStands(mk(20, 'SF19'), 'SF18', 30),
     'and an OLDER Stockfish never overrules a newer verdict, however deep it goes');
  ok(PW.okStands(mk(null, 'SF18'), 'SF19', 26),
     'a versionless depth still keeps the record: unknowns resolve for what is written');
  ok(PW.okStands(mk(20, 'SF18'), 'RECKLESS', 30),
     'the family rule is Stockfish-only — a real stranger is still a second opinion');
  ok(PW.okStands(mk(20, 'RECKLESS'), 'SF19', 30), 'in both directions');
  ok(!PW.okStands(mk(20, 'SF19'), 'SF19.1', 26),
     'a patch release shares its major version\u2019s token, so it counts as the same engine');

  // Collected off a real game, on the repertoire's own move, with prose in the same braces.
  const GAME = '[Event "x"]\n\n1. e4 c5 2. Nc3 { Ataque Grand Prix [%tab ok +0.12/30 SF18] } d6 *\n';
  const t = PW.collectTab(GAME);
  ok(t.oks.length === 1, 'collectTab finds it');
  ok(t.oks[0].san === 'Nc3', 'against the move it is written after — the move it validates');
  ok(t.oks[0].depth === 30 && t.oks[0].engine === 'SF18', 'carrying its depth and engine');
  ok(t.omits.length === 0 && t.stubs.length === 0, 'and nothing else is confused by it');

  // Writing one. Used by nothing in the app on purpose; this is the primitive the
  // desktop analysis and a by-hand session share.
  const PLAIN = '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 *\n';
  const key2 = posKey(new Chess('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2').fen());
  const w = PW.okEdits(PLAIN, [{ fenKey: key2, san: 'Nc3', marker: '[%tab ok +0.12/30 SF18]' }]);
  const written = PW.applyEdits(PLAIN, w.edits);
  ok(w.hits === 1 && written.includes('Nc3 { [%tab ok +0.12/30 SF18] }'),
     'the marker is written after the move it validates');
  ok(PW.collectTab(written).oks[0].san === 'Nc3', 'and reads back against that move');
  ok(buildDeck([{ path: 'a.pgn', text: written }], 'w').errors.length === 0,
     'and the file still builds');

  // Re-analyzed deeper: the old marker is replaced, never joined by a second one.
  const again = PW.applyEdits(written,
    PW.okEdits(written, [{ fenKey: key2, san: 'Nc3', marker: '[%tab ok +0.20/40 SF18]' }]).edits);
  ok((again.match(/%tab ok/g) || []).length === 1, 'a second validation replaces the first');
  ok(PW.collectTab(again).oks[0].depth === 40, 'and the deeper one is what stands');

  // It goes in beside prose without disturbing it.
  const PROSE = '[Event "x"]\n\n1. e4 c5 2. Nc3 { Ataque Grand Prix } d6 *\n';
  const withBoth = PW.applyEdits(PROSE,
    PW.okEdits(PROSE, [{ fenKey: key2, san: 'Nc3', marker: '[%tab ok +0.12/30 SF18]' }]).edits);
  ok(withBoth.includes('Ataque Grand Prix'), 'the user\'s prose is untouched');
  ok(PW.collectTab(withBoth).oks.length === 1, 'and the validation is there beside it');
}

console.log('\npgnwrite.js — comments');
{
  // A comment carrying an omit marker AND prose, at a position two files reach.
  const TXT = '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 { [%tab x Nf6 +0.2/20] Plan previo: Cc6 } 3. f4 *\n';
  const ck = posKey(new Chess('rnbqkbnr/pp1ppppp/8/2p5/4P3/2N5/PPPP1PPP/R1BQKBNR b KQkq - 1 2').fen());

  const found = PW.collectComments(TXT, new Set([ck]));
  ok(found.length === 1 && found[0].kind === 'plan' && found[0].san === 'd6',
     'a comment on the user\'s own move is a plan comment for the position before it');
  ok(found[0].text === 'Plan previo: Cc6', 'the marker is stripped from what is shown');
  ok(found[0].anchor === ck, 'the anchor is the position the move was played from');

  // Editing touches the prose and nothing else.
  const edited = PW.applyEdits(TXT, PW.commentEdits(TXT,
    { fenKey: ck, sans: ['d6'], oldProse: 'Plan previo: Cc6', newProse: 'Plan: Cc6 y Ad6' }).edits);
  ok(edited.includes('[%tab x Nf6 +0.2/20]'), 'the omit marker survives an edit');
  ok(edited.includes('Plan: Cc6 y Ad6') && !edited.includes('Plan previo'),
     'the prose is replaced');
  ok(PW.collectTab(edited).omits.length === 1, 'the omission is still readable after the edit');

  // Deleting the prose leaves the marker, and its braces.
  const cleared = PW.applyEdits(TXT, PW.commentEdits(TXT,
    { fenKey: ck, sans: ['d6'], oldProse: 'Plan previo: Cc6', newProse: '' }).edits);
  ok(cleared.includes('[%tab x Nf6 +0.2/20]'), 'deleting a comment never deletes the decision');
  ok(!PW.collectComments(cleared, new Set([ck])).length, 'and the comment is gone');

  // A comment that is nothing but prose goes braces and all.
  const PLAIN = '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 { Plan previo: Cc6 } 3. f4 *\n';
  const gone = PW.applyEdits(PLAIN, PW.commentEdits(PLAIN,
    { fenKey: ck, sans: ['d6'], oldProse: 'Plan previo: Cc6', newProse: '' }).edits);
  ok(!gone.includes('{') && !gone.includes('}'), 'a prose-only comment is removed entirely');
  ok(buildDeck([{ path: 'a.pgn', text: gone }], 'w').stats.errors === 0,
     'and what is left still parses');

  // Adding.
  const BARE = '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 3. f4 *\n';
  const added = PW.applyEdits(BARE, PW.commentEdits(BARE,
    { fenKey: ck, sans: ['d6'], oldProse: null, newProse: '  Ataque   Grand Prix ' }).edits);
  ok(added.includes('{ Ataque Grand Prix }'), 'a new comment is written after the move');
  const back = PW.collectComments(added, new Set([ck]));
  ok(back[0].text === 'Ataque Grand Prix',
     `prose round-trips through the file unchanged (got "${back[0]?.text}")`);

  // A brace typed into a note would truncate the file at the wrong place.
  ok(PW.cleanProse('a {b} c') === 'a (b) c', 'braces cannot reach a PGN comment');
  const risky = PW.applyEdits(BARE, PW.commentEdits(BARE,
    { fenKey: ck, sans: ['d6'], oldProse: null, newProse: 'see } here' }).edits);
  ok(buildDeck([{ path: 'a.pgn', text: risky }], 'w').stats.errors === 0,
     'so a comment containing one still leaves a file that parses');

  // Every occurrence in the file, not the first — the propagation rule.
  const TWICE = '[Event "x"]\n\n1. e4 c5 2. Nc3 d6 { Note } 3. f4 (3. Nf3 Nc6 4. d4 cxd4 5. Nxd4 a6) 3... a6 *\n';
  const r2 = PW.commentEdits(TWICE, { fenKey: ck, sans: ['d6'], oldProse: 'Note', newProse: 'Nueva' });
  ok(r2.hits === 1 && PW.applyEdits(TWICE, r2.edits).includes('{ Nueva }'), 'the edit lands');
  ok(PW.commentEdits(TWICE, { fenKey: ck, sans: ['d6'], oldProse: 'Otra', newProse: 'x' }).hits === 0,
     'a comment that is not there is not invented');

  // Telling the two failures apart. A save that finds nothing has to say WHY,
  // and "that move is not in your PGN files" is a lie when the move is right there and
  // it is the prose that has moved on — which is what a second press of Save produces.
  const stale = PW.commentEdits(TWICE, { fenKey: ck, sans: ['d6'], oldProse: 'Otra', newProse: 'x' });
  ok(stale.places === 1 && stale.edits.length === 0,
     'the move was found but its prose was not — the comment has changed underneath');
  const absent = PW.commentEdits(TWICE, { fenKey: ck, sans: ['h6'], oldProse: 'Note', newProse: 'x' });
  ok(absent.places === 0, 'a move that is not in the file reports no places at all');
  ok(PW.commentEdits(TWICE, { fenKey: ck, sans: ['d6'], oldProse: 'Note', newProse: 'x' }).places === 1,
     'and a successful edit reports its place too');
}

console.log('\nbookmarks.js — disagreements out of the [%tab e …] markers');
{
  ok(BM.pawnsOf('+0.5') === 0.5 && BM.pawnsOf('0.0') === 0, 'a plain eval reads as pawns');
  ok(BM.pawnsOf('−0.4') === -0.4, 'the U+2212 minus formatEval writes parses');
  ok(BM.pawnsOf('-0.4') === -0.4, 'and so does an ASCII minus typed by hand');
  ok(BM.pawnsOf('M3') === BM.MATE_PAWNS && BM.pawnsOf('−M3') === -BM.MATE_PAWNS,
     'a mate folds to a huge finite number, with its sign');
  ok(BM.pawnsOf('+M') === BM.MATE_PAWNS && BM.pawnsOf('#') === BM.MATE_PAWNS,
     'the folded forms read too');
  ok(BM.pawnsOf('') === null && BM.pawnsOf(undefined) === null && BM.pawnsOf('??') === null,
     'nothing readable is null, never 0');

  // A WHITE deck: the display is white-positive, so a bigger number is a better move.
  const w = (o) => ({ fenKey: 'k1', fen: 'f1', san: 'Nf3', eval: '+0.2', depth: 28,
                      engine: 'SF19', bestSan: 'c5', bestEval: '+0.5', bestKnown: true, ...o });

  ok(BM.disagreements([w()], 'w', 0.1).length === 1, 'a gap over the threshold is a finding');
  ok(BM.disagreements([w()], 'w', 0.5).length === 0, 'and under it, it is not');
  ok(BM.disagreements([w()], 'w', 0.1)[0].lossCp === 30, 'the loss is centipawns, an integer');

  // The float trap: 0.3 − 0.2 is 0.09999999999999998, so a
  // threshold of 0.1 compared in pawns drops exactly the gap it was set to catch.
  ok(BM.disagreements([w({ eval: '+0.2', bestEval: '+0.3' })], 'w', 0.1).length === 1,
     '0.2 → 0.3 clears a 0.10 threshold despite binary floating point');

  // THE SIGN TRAP, and the reason the color is a parameter. This is a real marker
  // out of a French repertoire: white-positive display, Black to move, so the engine's Nf6 at
  // +0.4 is 0.2 pawns BETTER for Black than the repertoire move at +0.6. Read the other way round
  // it is not a finding at all.
  const fr = { fenKey: 'k9', fen: 'f9', san: 'Be7', eval: '+0.6', depth: 28, engine: 'SF19',
               bestSan: 'Nf6', bestEval: '+0.4', bestKnown: true };
  ok(BM.disagreements([fr], 'b', 0.1).length === 1 &&
     BM.disagreements([fr], 'b', 0.1)[0].lossCp === 20,
     'in a Black deck the LOWER display number is the better move');
  ok(BM.disagreements([fr], 'w', 0).length === 0,
     'and the same marker read as White is not a finding at all');
  let threw = false;
  try { BM.disagreements([fr], 0.1); } catch { threw = true; }
  ok(threw, 'a missing color throws rather than guessing a sign');

  ok(BM.disagreements([w({ bestSan: '', bestKnown: true })], 'w', 0).length === 0,
     "the engine agreeing ('=') is not a disagreement");
  ok(BM.disagreements([w({ bestSan: '', bestEval: '', bestKnown: false })], 'w', 0).length === 0,
     'a marker that records no opinion is not one either');
  ok(BM.disagreements([w({ bestEval: '' })], 'w', 0).length === 0,
     'a named move with no number for it cannot be weighed, so it is skipped');

  // One entry per position, the costliest move at it — two prepared moves on one board
  // are one question, and the small loss must not bury the big one.
  const two = BM.disagreements([w({ san: 'Nf3', bestEval: '+0.3' }),
                                w({ san: 'd4',  bestEval: '+0.9' })], 'w', 0.1);
  ok(two.length === 1 && two[0].san === 'd4' && two[0].lossCp === 70,
     'one finding per position, and it is the worst move at it');

  const sorted = BM.disagreements([w({ fenKey: 'a', bestEval: '+0.4' }),
                                   w({ fenKey: 'b', bestEval: '+1.2' })], 'w', 0.1);
  ok(sorted.map(d => d.fenKey).join() === 'b,a', 'findings come back worst first');

  // A missed mate is a finding at any threshold, and never a NaN.
  ok(BM.disagreements([w({ eval: '+0.2', bestEval: 'M3' })], 'w', 0.5)[0].lossCp === 9980,
     'a mate the repertoire misses outranks every centipawn gap');
  ok(BM.disagreements([w({ eval: 'M5', bestEval: 'M3' })], 'w', 0.1).length === 0,
     'two mates are not a disagreement worth a bookmark');
  ok(BM.disagreements([{ fenKey: 'm', fen: 'f', san: 'Kg8', eval: '+0.3', depth: 28,
                         engine: 'SF19', bestSan: 'Qh4', bestEval: '−M4', bestKnown: true }],
                      'b', 0.5)[0].lossCp === 10030,
     'and a mate Black is missing reads the same way round');
}

console.log('\nbookmarks.js — lines that simply go badly');
{
  // The case the whole feature exists for, and the one `disagreements` CANNOT see.
  // A real Winawer line: a Black line reaching +1.0 for White where the engine agreed with
  // the move ('=' → bestSan ''). No disagreement anywhere, and the line is still bad.
  const winawer = { fenKey: 'k1', fen: 'f1', san: 'Qc7', eval: '+1.0', depth: 26,
                    engine: 'SF19', bestSan: '', bestEval: '+1.0', bestKnown: true };
  ok(BM.disagreements([winawer], 'b', 0.1).length === 0,
     'the engine agreeing means no disagreement — which is why this finding exists');
  const found = BM.weakPositions([winawer], 'b', 0.6);
  ok(found.length === 1 && found[0].positionCp === -100,
     'and the same marker is a weak position at −1.00 for Black');
  ok(found[0].bestSan === '' && found[0].lossCp === 0,
     'with no better move named and no loss invented for it');

  ok(BM.weakPositions([winawer], 'b', 1.5).length === 0,
     'a threshold past the eval finds nothing');

  // THE SIGN TRAP, the other way round from disagreements: +1.0 is Black's problem
  // and White's good day. The same marker read as a White deck is not a finding.
  ok(BM.weakPositions([winawer], 'w', 0.6).length === 0,
     'the same marker read as White is not a weak position at all');
  const wd = { fenKey: 'k2', fen: 'f2', san: 'Nf3', eval: '−0.8', depth: 26,
               engine: 'SF19', bestSan: '', bestEval: '', bestKnown: false };
  ok(BM.weakPositions([wd], 'w', 0.6).length === 1 &&
     BM.weakPositions([wd], 'w', 0.6)[0].positionCp === -80,
     'and a White deck reaching −0.8 is one');
  let threw = false;
  try { BM.weakPositions([wd], 0.6); } catch { threw = true; }
  ok(threw, 'a missing color throws rather than guessing a sign');

  // A marker that names a move and no number for it: unmeasurable as a LOSS, but the
  // position's own eval is right there and is the thing being asked about.
  const named = { fenKey: 'k3', fen: 'f3', san: 'Be7', eval: '+0.9', depth: 26,
                  engine: 'SF19', bestSan: 'Nf6', bestEval: '', bestKnown: true };
  const nf = BM.weakPositions([named], 'b', 0.6);
  ok(nf.length === 1 && nf[0].bestSan === 'Nf6' && nf[0].lossCp === 0,
     'a named move with no number is carried, and no loss is invented for it');

  // The better move, when the marker does record one: extra information on the card,
  // never the point of it.
  const both = { fenKey: 'k4', fen: 'f4', san: 'Be7', eval: '+0.9', depth: 26,
                 engine: 'SF19', bestSan: 'Nf6', bestEval: '+0.5', bestKnown: true };
  const bf = BM.weakPositions([both], 'b', 0.6)[0];
  ok(bf.lossCp === 40 && bf.positionCp === -90,
     'both numbers survive: how bad the position is, and what the better move gains');

  ok(BM.weakPositions([{ fenKey: 'k5', fen: 'f5', san: 'a6', eval: '', depth: 26,
                         engine: 'SF19', bestSan: '', bestEval: '', bestKnown: false }],
                      'b', 0.1).length === 0,
     'a marker with no readable eval is skipped, never read as 0.0');

  // One entry per position, and it is the WORST move at it — the same rule
  // disagreements follows, for the same reason: one board, one question.
  const two = BM.weakPositions([{ ...winawer, san: 'Qc7', eval: '+0.7' },
                                { ...winawer, san: 'Nc6', eval: '+1.4' }], 'b', 0.6);
  ok(two.length === 1 && two[0].san === 'Nc6' && two[0].positionCp === -140,
     'one finding per position, and it is the worst of them');

  const order = BM.weakPositions([{ ...winawer, fenKey: 'a', eval: '+0.7' },
                                  { ...winawer, fenKey: 'b', eval: '+1.4' }], 'b', 0.6);
  ok(order.map(d => d.fenKey).join() === 'b,a', 'findings come back worst first');

  // A mate against the repertoire side is a finding at any threshold, and never a NaN.
  ok(BM.weakPositions([{ ...winawer, eval: 'M4' }], 'b', 2)[0].positionCp === -10000,
     'a line that walks into mate outranks every centipawn');

  // ---- the bookmark it becomes ----
  const deck = { id: 'd1', opening: 'French', color: 'b' };
  const card = { key: 'k1', fen: 'f1' };
  const bm = BM.makeBookmark({ deck, card, repertoire: [{ san: 'Qc7', eval: '+1.0' }],
                               suggested: null, lossCp: 0, positionCp: -100, kind: 'weak',
                               places: [], when: '2026-09-11T10:00:00.000Z' });
  ok(BM.isWeak(bm), 'it reads as weak');
  ok(!BM.isManual(bm) && !BM.isPlayed(bm),
     'and NOT as manual, even with no suggested move — the whole card depends on it');
  ok(BM.severity(bm) === 1, 'its severity is how bad the position is, in pawns');
  ok(BM.suggestedSan(bm) === null,
     'it names no second move, and suggestedSan is the only honest way to ask');
  ok(BM.suggestedSan({ kind: 'weak', suggested: { san: 'Rg6' } }) === 'Rg6',
     'a weak finding whose marker DID name a better move still hands it over');
  ok(BM.suggestedSan({ kind: 'engine', suggested: { san: 'h3' } }) === 'h3'
     && BM.suggestedSan({ kind: 'manual', suggested: null }) === null
     && BM.suggestedSan(null) === null,
     'and the other flavours, including nothing at all, answer without throwing');
  // THE TRAP: isManual is not the test for "is there a move to name" — it is false for
  // this record, so a mark row using it would read .suggested.san off null, throw out of
  // onUserMove, and answering a card at a weak-bookmarked position would show
  // "Something went wrong" instead of the verdict.
  ok(!BM.isManual(bm) && BM.suggestedSan(bm) === null,
     'isManual is NOT that test: a weak finding is not manual AND names no move');

  ok(BM.severity({ kind: 'engine', lossPawns: 0.4 }) === 0.4,
     'and an ordinary bookmark still ranks by what its move gives up');

  // One list, one scale: a −1.00 line outranks a 0.40 loss, and both outrank a level one.
  const mixed = BM.sorted([{ kind: 'engine', opening: 'A', lossPawns: 0.4 },
                           bm,
                           { kind: 'engine', opening: 'B', lossPawns: 0 }]);
  ok(mixed[0] === bm && mixed[1].lossPawns === 0.4,
     'the two kinds sort against each other on one scale');

  const md = BM.toMarkdown([bm]);
  ok(md.includes('Your line reaches **−1.00** here'),
     'the markdown says how bad the position is');
  ok(md.includes('the move that costs it is earlier in the line'),
     'and points upstream rather than at a better move that is not there');
  ok(!md.includes('Gives up'), 'it never claims a loss nobody measured');
}

console.log('\nfoldersync.js — sync conflict copies');
{
  // The three schemes the detector knows. A conflict copy of a .pgn is still a .pgn,
  // so without this it lands in a deck and doubles every position it holds.
  ok(isConflictCopy('Black/French/2. d4.sync-conflict-20260907-142530-7KXPQ2A.pgn'),
     'Syncthing, with a device id');
  ok(isConflictCopy('Black/French/2. d4.sync-conflict-20260907-142530.pgn'),
     'Syncthing, older naming with no device id');
  ok(isConflictCopy('Black/French/2. d4 (conflicted copy 2026-09-07).pgn'), 'Dropbox');
  ok(isConflictCopy("Black/French/2. d4 (Alex's conflicted copy 2026-09-07).pgn"),
     'Dropbox, with the owner in the name');
  ok(isConflictCopy('Black/French/2. d4 (SFConflict user@x 2026-09-07-14-25-30).pgn'),
     'Seafile');
  ok(isConflictCopy('Black/French (conflicted copy 2026-09-07)/2. d4.pgn'),
     'a conflicted FOLDER takes every file under it');

  // The false positives that matter. A conflict copy is EXCLUDED from its deck, so
  // matching one of these would delete a variant from the drill — worse than the
  // duplicate the detector exists to catch.
  ok(!isConflictCopy('Black/French/2. d4 (2).pgn'), '"(2)" is a filename, not a verdict');
  ok(!isConflictCopy('Black/French/2. d4 2.pgn'), 'and so is a trailing number');
  ok(!isConflictCopy('Black/French/2. d4-DESKTOP-7KXPQ2A.pgn'),
     'a machine name in a filename is not enough either');
  ok(!isConflictCopy('Black/Sync-conflicts/2. d4.pgn'),
     'a folder merely NAMED after conflicts is not one');
  ok(!isConflictCopy('Black/French/2. d4.pgn'), 'and an ordinary file is left alone');

  const entries = [
    { path: 'Black/French/2. d4.pgn', size: 10, modified: 1 },
    { path: 'Black/French/2. d4.sync-conflict-20260907-142530-7KXPQ2A.pgn', size: 10, modified: 1 },
    { path: 'Black/French/3. Nc3 (conflicted copy 2026-09-07).pgn', size: 10, modified: 1 },
    { path: 'loose.pgn', size: 10, modified: 1 }
  ];
  const g = groupByDeck(entries);
  ok(g.conflicts.length === 2, 'both copies are reported');
  ok(g.decks.length === 1 && g.decks[0].files.length === 1,
     'and neither reaches the deck — one file, not three');
  ok(g.ignored.length === 1 && g.ignored[0].path === 'loose.pgn',
     'a conflict copy is reported as a conflict, not as a file in the wrong place');
  ok(g.conflicts[0].path < g.conflicts[1].path, 'the list is sorted, so it reads the same twice');
}

console.log('\nstats.js — the week in the streak tile');
{
  const back = n => new Date(Date.now() - n * 86400000);
  const days = {};
  days[S.dayKey(back(0))] = { n: 10, ok: 9, new: 2, lines: 0 };   // today, half a goal of 20
  days[S.dayKey(back(1))] = { n: 25, ok: 20, new: 5, lines: 1 };  // over the goal
  days[S.dayKey(back(3))] = { n: 20, ok: 18, new: 4, lines: 0 };  // exactly the goal
  days[S.dayKey(back(9))] = { n: 99, ok: 99, new: 9, lines: 0 };  // outside the window

  const w = S.goalDays(days, Date.now(), 7, 20);
  ok(w.length === 7, 'seven days, studied or not');
  ok(w[6].key === S.dayKey(back(0)) && w[0].key === S.dayKey(back(6)), 'oldest first');
  ok(w[6].pct === 50 && !w[6].met, 'half the goal is half a bar');
  ok(w[5].pct === 100 && w[5].met, 'over the goal is a full bar, and met');
  ok(w[3].met, 'exactly the goal counts as met');
  ok(w[2].n === 0 && w[2].pct === 0 && !w[2].met, 'a day with nothing in it is an empty bar');
  ok(!w.some(d => d.n === 99), 'a day outside the window is not in it');

  // No goal set: the bars scale to the busiest day instead, and nothing is ever "met".
  const none = S.goalDays(days, Date.now(), 7, 0);
  ok(none.find(d => d.n === 25).pct === 100, 'with no goal the busiest day is the full bar');
  ok(none.find(d => d.n === 10).pct === 40, 'and the rest are relative to it');
  ok(none.every(d => !d.met), 'with no goal nothing is met');
  // An empty history must not divide by zero.
  ok(S.goalDays({}, Date.now(), 7, 0).every(d => d.pct === 0), 'an empty week is all zeros');
}

console.log('\nstats.js — the history window');
{
  const back = n => new Date(Date.now() - n * 86400000);
  const days = {};
  days[S.dayKey(back(0))]   = { n: 5, ok: 4, new: 2, lines: 1 };
  days[S.dayKey(back(10))]  = { n: 7, ok: 7, new: 3, lines: 0 };
  days[S.dayKey(back(200))] = { n: 9, ok: 5, new: 1, lines: 2 };
  days['2019-01-01'] = { n: 0, ok: 0, new: 0, lines: 0 };   // a record with no reviews in it

  ok(S.recentDays(days, Date.now(), 7).length === 1, '7 days sees only today');
  ok(S.recentDays(days, Date.now(), 30).length === 2, '30 days sees today and day 10');
  const all = S.recentDays(days, Date.now(), 'all');
  ok(all.length === 3, `'all' sees every day that has a review (got ${all.length})`);
  ok(all[0].key === S.dayKey(back(0)) && all[2].key === S.dayKey(back(200)),
     "'all' is newest first");
  ok(all.every(r => r.n > 0), "'all' drops a day with no reviews");
  // The key is local-time; a date rebuilt from it must not slip a day either way.
  ok(all.every(r => S.dayKey(r.date) === r.key), "'all' round-trips the day key");
  ok(all.every(r => 'new' in r && 'lines' in r), "'all' fills in the fields old records lack");

  ok(S.historySpan('7') === 7 && S.historySpan('all') === 'all', 'historySpan passes its own through');
  ok(S.historySpan('rubbish') === 30 && S.historySpan(undefined) === 30,
     'historySpan falls back to 30 days for anything else');
  ok(S.HISTORY_RANGES.includes('30'), 'the default range is one the screen offers');
}

console.log('\nbookmarks.js — one bad-line card per DECISION, not one per ply');
{
  // The shape refreshTabState hands it: the Winawer, four findings all explained by the
  // same fall at 3...Bb4, and one unrelated line of its own.
  const win = k => `French-b|bb4key|Bb4`;
  const recs = [
    { id: 'na6',  key: win(), cp: -70, depth: 12 },
    { id: 'qa5',  key: win(), cp: -70, depth: 13 },
    { id: 'nb4',  key: win(), cp: -60, depth: 14 },
    { id: 'nbc6', key: win(), cp: -60, depth: 15 },
    { id: 'kg',   key: "King's Gambit-w|d4key|d4", cp: -110, depth: 10 }
  ];
  const drop = BM.collapseWeakFindings(recs);
  ok(drop.size === 3, `four findings on one decision become one (dropped ${drop.size})`);
  ok(!drop.has('na6'), 'the WORST position survives, and the earliest of a tie');
  ok(drop.has('qa5') && drop.has('nb4') && drop.has('nbc6'), 'the other three go');
  ok(!drop.has('kg'), 'a finding on another decision is untouched');

  // Worst first, THEN earliest — not earliest first, or a shallow -0.6 would beat a
  // deeper -1.1 and the card would understate the line.
  const deeperIsWorse = BM.collapseWeakFindings([
    { id: 'shallow', key: 'k', cp: -60,  depth: 4 },
    { id: 'deep',    key: 'k', cp: -110, depth: 9 }
  ]);
  ok(deeperIsWorse.has('shallow') && !deeperIsWorse.has('deep'),
     'a deeper position that is worse wins over a shallow one');

  // No key, no grouping. Losing a finding is much worse than showing two, so a
  // bookmark whose deck could not be loaded is never merged away.
  const noKey = BM.collapseWeakFindings([
    { id: 'a', key: null, cp: -70, depth: 3 },
    { id: 'b', key: null, cp: -70, depth: 4 }
  ]);
  ok(noKey.size === 0, 'findings with no decision key are all kept');
  ok(BM.collapseWeakFindings([]).size === 0 && BM.collapseWeakFindings(null).size === 0,
     'an empty or missing list drops nothing');
}

console.log('\nbookmark removals travel through the folder');
{
  const b = (id, added, extra = {}) => ({ id, added, ...extra });
  const ids = l => l.map(x => x.id).sort().join(',');
  // The real case: the desktop deleted B, the phone still holds it.
  let r = BM.mergeLists([b('A', 't1'), b('B', 't1')], [b('A', 't1')], {}, { B: 't2' });
  ok(ids(r.list) === 'A', "a removal in the folder deletes the phone's older copy");
  ok(r.removed.B === 't2', 'and the removal is kept, with its own time, to pass on');
  // The other direction: this device removed A; the folder still has an old copy.
  r = BM.mergeLists([], [b('A', 't1'), b('C', 't3')], { A: 't2' }, {});
  ok(ids(r.list) === 'C', "a local removal wins over the folder's older copy");
  // A genuine re-add after the removal survives it.
  r = BM.mergeLists([], [b('B', 't5')], { B: 't2' }, {});
  ok(ids(r.list) === 'B' && !('B' in r.removed), 'a bookmark added after its removal comes back');
  // An Undo puts back the OLD record, marked restored — later than the removal it answers.
  r = BM.mergeLists([b('B', 't1', { restored: 't4' })], [], {}, { B: 't2' });
  ok(ids(r.list) === 'B', 'an undone removal is not re-applied from the folder');
  r = BM.mergeLists([], [b('B', 't1', { restored: 't4' })], { B: 't2' }, {});
  ok(ids(r.list) === 'B', "and the other device takes the restored copy over its own removal");
  // Nothing removed anywhere: the plain union.
  r = BM.mergeLists([b('A', 't1')], [b('B', 't1')], {}, {});
  ok(ids(r.list) === 'A,B', 'with no removals the merge is the plain union');
  const text = BM.serialize([b('A', 't1', { deckId: 'd', repertoire: [{ san: 'e4' }] })], 'w', { B: 't2' });
  ok(BM.parseRemoved(text).B === 't2' && BM.parse(text).length === 1, 'removals round-trip through bookmarks.json');
  ok(Object.keys(BM.parseRemoved(JSON.stringify({ format: 'tabiya-bookmarks', bookmarks: [] }))).length === 0,
     'an older file has no removals');
}

// ---- unlock takes the [%tab ok] off exactly one move ----
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const t = '1. e4 e5 2. Nf3 { [%tab ok +0.30/20 SF19] } Nc6 3. Bb5 { hello [%tab ok +0.2/22 SF19] } *';
  let r = PW.removeOkEdits(t, [{ fenKey: key(['e4', 'e5']), san: 'Nf3' }]);
  const a = PW.applyEdits(t, r.edits);
  ok(r.hits === 1 && a === '1. e4 e5 2. Nf3 Nc6 3. Bb5 { hello [%tab ok +0.2/22 SF19] } *',
     'unlock: a comment holding only the lock goes, and the other lock stays');
  r = PW.removeOkEdits(t, [{ fenKey: key(['e4', 'e5', 'Nf3', 'Nc6']), san: 'Bb5' }]);
  ok(PW.applyEdits(t, r.edits).includes('Bb5 { hello }'), 'unlock: prose beside the lock survives');
  r = PW.removeOkEdits(t, [{ fenKey: key(['e4', 'e5']), san: 'Bc4' }]);
  ok(r.hits === 0 && !r.edits.length, 'unlock: a different move at the same position is untouched');
}

// ---- an equal-depth marker that adds the runner-up replaces one without ----
{
  const bare = '[Event "?"]\n\n1. e4 e6 2. d4 { [%tab e +1.2/28 SF19 =] } d5 *\n';
  const k = PW.collectTab(bare).evals[0].fenKey;
  const q = (depth, engine, best, alt) => [{ fenKey: k, san: 'd4', engine, depth,
    marker: PW.formatEvalMarker('+1.1', depth, engine, best, alt) }];
  const withAlt = q(28, 'SF19', '=', { san: 'Nc3', eval: '+0.9' });
  const r = PW.evalEdits(bare, withAlt);
  const out = PW.applyEdits(bare, r.edits);
  ok(r.replaced === 1 && r.kept === 0 && out.includes('= Nc3 +0.9]') && !out.includes('+1.2/28'),
     'runner-up: same depth, same engine, adds the runner-up → replaces');
  ok(PW.collectTab(out).evals[0].altKnown, 'runner-up: and the file now knows it');
  ok(PW.evalEdits(out, withAlt).kept === 1,
     'runner-up: once it is known, an equal-depth run is declined again');
  ok(PW.evalEdits(bare, q(28, 'SF19', '=', null)).kept === 1,
     'runner-up: an equal-depth marker that adds nothing is still declined');
  ok(PW.evalEdits(bare, q(26, 'SF19', '=', { san: 'Nc3', eval: '+0.9' })).kept === 1,
     'runner-up: a SHALLOWER search never replaces, runner-up or not');
  ok(PW.evalEdits(bare, q(28, 'SF18', '=', { san: 'Nc3', eval: '+0.9' })).kept === 1,
     'runner-up: an OLDER Stockfish never replaces, runner-up or not');
  ok(PW.evalEdits(bare, q(28, 'Lc0', '=', { san: 'Nc3', eval: '+0.9' })).kept === 1,
     'runner-up: another engine never replaces, runner-up or not');
  const dis = '[Event "?"]\n\n1. e4 e6 2. d4 { [%tab e +0.3/28 SF19 Bd7 +0.5] } d5 *\n';
  ok(PW.evalEdits(dis, q(28, 'SF19', '=', { san: 'Nc3', eval: '+0.9' })).kept === 1,
     'runner-up: a disagreement already knows its alternative — kept');
}

// ---- "the search stopped early" is a bookmark kind of its own ----
{
  const c = new Chess(); c.move('e4'); c.move('c5');
  const card = { key: posKey(c.fen()), fen: c.fen() };
  const deck = { id: 'Sic-w', opening: 'Sicilian', color: 'w' };
  const cap = BM.makeBookmark({ deck, card, kind: 'capped', capped: { reached: 22, target: 28 },
    repertoire: [{ san: 'Nf3', eval: '+0.4' }], places: [], when: '2026-10-04T21:00:00.000Z' });
  ok(BM.isCapped(cap) && BM.kindOf(cap) === 'capped' && !BM.isManual(cap) && !BM.isWeak(cap),
     'capped: its own kind, never read as manual');
  ok(cap.capped.reached === 22 && cap.capped.target === 28 && cap.suggested === null,
     'capped: carries both depths and names no second move');
  ok(BM.KIND_BADGE.capped.includes('Stopped early'), 'capped: its badge says so');
  const groups = BM.arranged([cap], 'kind');
  ok(groups.some(g => g.title === 'Stopped early' && g.items[0] === cap),
     'capped: a group of its own in the by-kind order');
  const md = BM.toMarkdown([cap], '2026-10-04T21:00:00.000Z');
  ok(md.includes('depth 22') && md.includes('of 28') && !md.includes('→'),
     'capped: the Markdown gives both depths and no arrow');
  const man = BM.makeBookmark({ deck, card, kind: 'manual', repertoire: [{ san: 'Nf3', eval: null }],
    places: [], when: '2026-10-04T21:00:00.000Z' });
  ok(!('capped' in man), 'capped: no other kind carries the field');
}

// ---- "your files disagree" is a bookmark kind of its own ----
{
  const c = new Chess(); c.move('e4'); c.move('c6');
  const card = { key: posKey(c.fen()), fen: c.fen() };
  const deck = { id: 'CK-w', opening: 'Caro-Kann', color: 'w' };
  const conf = BM.makeBookmark({ deck, card, kind: 'conflict', when: '2026-10-01T10:00:00.000Z',
    repertoire: [{ san: 'd4', eval: null }, { san: 'Nc3', eval: null }],
    places: [{ path: 'A.pgn', line: '1.e4 c6', inVariation: false, san: 'd4' },
             { path: 'A.pgn', line: '1.e4 c6', inVariation: true, san: 'Nc3' }] });
  const eng = BM.makeBookmark({ deck, card, repertoire: [{ san: 'd4', eval: '+0.3' }],
    suggested: { san: 'Nf3', eval: '+0.5' }, lossCp: 20, places: [], when: '2026-10-01T09:00:00.000Z' });
  ok(BM.isConflict(conf) && BM.kindOf(conf) === 'twomoves' && !BM.isManual(conf),
     'conflict: the Two moves type, never read as manual');
  ok(BM.severity(conf) > BM.severity(eng), 'conflict: ranks above any cost');
  const groups = BM.arranged([eng, conf], 'kind');
  ok(groups[0].title === 'Two moves' && groups[0].items[0] === conf,
     'conflict: first group in the by-kind order');
  const md = BM.toMarkdown([conf], '2026-10-01T10:00:00.000Z');
  ok(md.includes('### d4 vs Nc3') && md.includes('**Your files disagree**') && md.includes('→ **Nc3**'),
     'conflict: the Markdown names both replies and which place plays which');
}

// ---------- three stages, bookmarks by move number, analysis by percentage ----------
{
  ok(S.cardState({ stability: 2, state: 1 }) === 'seen', 'stages: a card in its learning steps is seen');
  ok(S.cardState({ stability: 2, state: 3 }) === 'seen', 'stages: a lapsed card is back to seen');
  ok(S.cardState({ stability: 5, state: 2 }) === 'learned', 'stages: a graduated card is learned');
  ok(S.cardState({ stability: 30, state: 2 }) === 'mastered', 'stages: mastery is unchanged');
  const card = k => ({ key: k, fen: '', expected: [], tags: [] });
  const deck = { cards: ['a', 'b', 'c', 'd'].map(card),
                 lines: [{ keys: ['a', 'b'] }, { keys: ['a', 'c'] }, { keys: ['a'] }] };
  const progress = { a: { stability: 30, state: 2 }, b: { stability: 4, state: 2 },
                     c: { stability: 1, state: 1 } };
  const b = S.deckBreakdown(deck, progress, Date.now());
  ok(b.mastered === 1 && b.learned === 1 && b.seenOnly === 1 && b.new === 1,
     'stages: the bar segments are each stage alone');
  ok(b.seen === 3 && b.learnedUp === 2, 'stages: the tiles count "at least"');
  const lb = S.lineBreakdown(deck, progress);
  ok(lb.seenLines === 3 && lb.learnedLines === 2 && lb.masteredLines === 1,
     'stages: a line is at a stage when every move in it is');

  const fenAt = (n, side) => `8/8/8/8/8/8/8/8 ${side} - - 0 ${n}`;
  const mk = (id, n, side, lossCp) => ({ id, deckId: 'd', opening: 'X', color: 'w', fenKey: id,
    fen: fenAt(n, side), kind: 'engine', lossCp, repertoire: [{ san: 'e4' }],
    suggested: { san: 'd4' }, places: [] });
  ok(BM.plyOf(mk('p', 9, 'w')) === 16 && BM.plyOf(mk('p', 9, 'b')) === 17, 'bookmarks: ply from the FEN');
  const list = [mk('late', 12, 'w', 300), mk('early', 9, 'w', 10), mk('early-b', 9, 'b', 50)];
  const ids = g => g.flatMap(x => x.items).map(x => x.id).join(',');
  ok(ids(BM.arranged(list, 'color')) === 'early,early-b,late', 'bookmarks: by opening, earliest move first');
  ok(ids(BM.arranged(list, 'kind')) === 'early,early-b,late', 'bookmarks: by kind, earliest move first');

  const row = (opening, analyzed) => ({ deck: { opening, color: 'w' }, b: { seenPct: 0 }, analyzed });
  const order = S.sortDecks([row('Done', { analyzed: true, pct: 100 }), row('Most', { analyzed: false, pct: 80 }),
                             row('Few', { analyzed: false, pct: 12 })], 'analysis').map(r => r.deck.opening);
  ok(order.join(',') === 'Few,Most,Done', 'analysis sort: least analyzed first');
  // Every deck 100% evaluated — then the second pass decides.
  const order2 = S.sortDecks([row('A', { analyzed: true, pct: 100, secondsPct: 100 }),
                              row('B', { analyzed: true, pct: 100, secondsPct: 96 }),
                              row('C', { analyzed: false, pct: 99, secondsPct: 100 })], 'analysis')
    .map(r => r.deck.opening);
  ok(order2.join(',') === 'C,B,A', 'analysis sort: evaluated first, then with 2nd best');
}

console.log('\npgnwrite.js — trimming: a line ended, a rare move deleted');
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const t = '[Event "x"]\n\n1. e4 e5 2. Nf3 Nc6 (2... d6 3. d4 exd4 4. Nxd4) (2... Nf6 3. Nxe5) 3. Bb5 a6 4. Ba4 *\n';
  const run = (fn, q) => { const r = fn(t, q); return { ...r, out: PW.applyEdits(t, r.edits) }; };
  let r = run(PW.deleteMoveEdits, { fenKey: key(['e4', 'e5', 'Nf3']), san: 'd6' });
  ok(r.out.includes('Nc6 (2... Nf6 3. Nxe5) 3. Bb5') && r.places === 1 && r.discarded === 4,
     'a rare move that opens a variation takes the whole ( … ) with it');
  r = run(PW.deleteMoveEdits, { fenKey: key(['e4', 'e5', 'Nf3', 'Nc6']), san: 'Bb5' });
  ok(r.out.includes('(2... Nf6 3. Nxe5) *') && r.discarded === 3, 'a main-line move goes from its number to the end');
  r = run(PW.deleteMoveEdits, { fenKey: key(['e4', 'e5', 'Nf3']), san: 'Nc6' });
  ok(r.skipped === 1 && r.places === 0 && r.out === t,
     'a main-line move with alternatives written after it is left alone');
  r = run(PW.cutAfterEdits, { fenKey: key(['e4', 'e5', 'Nf3', 'Nc6']), san: 'Bb5' });
  ok(r.out.includes('3. Bb5 *') && r.discarded === 2, 'cut: the line now ends on the move');
  r = run(PW.cutAfterEdits, { fenKey: key(['e4', 'e5', 'Nf3', 'd6']), san: 'd4' });
  ok(r.out.includes('(2... d6 3. d4) (2... Nf6'), 'cut inside a variation keeps its parenthesis');
  r = run(PW.cutAfterEdits, { fenKey: key(['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6']), san: 'Ba4' });
  ok(r.places === 0 && r.out === t, 'cutting after a move that already ends its line changes nothing');
}

console.log('\npgnwrite.js — deleting a main-line move by promoting its alternative');
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  // A real case: 6...Nh6 main, (6...e6 …) written after it, inside a variation.
  const t = '[Event "x"]\n\n1. e4 c6 2. d4 d5 (2... e6 3. Nc3) 3. e5 Bf5 4. Nf3 Nh6 (4... e6 5. Be3 Nh6 6. Bd3) '
          + '5. Bd3 Bxd3 6. Qxd3 (6. cxd3 e6) e6 *\n';
  const q = { fenKey: key(['e4', 'c6', 'd4', 'd5', 'e5', 'Bf5', 'Nf3']), san: 'Nh6' };
  const plain = PW.deleteMoveEdits(t, q);
  ok(plain.places === 0 && plain.skipped === 1 && plain.alternatives.join() === 'e6',
     'the plain delete leaves it alone and names the alternative');
  const r = PW.deletePromotingEdits(t, { ...q, promote: 'e6' });
  const out = PW.applyEdits(t, r.edits);
  ok(out.includes('4. Nf3 4...e6 5. Be3 Nh6 6. Bd3 *'),
     'the alternative is the main line, the old move and its line are gone');
  ok(r.places === 1 && r.promoted === 1 && r.discarded === 7 && out.includes('(2... e6 3. Nc3)'),
     'counts: one place, the whole old line discarded; other variations untouched');
  const tw = '[Event "x"]\n\n1. e4 c6 2. d4 d5 3. e5 Bf5 4. Nf3 e6 (4... Nh6 5. Bd3) 5. Be2 *\n';
  const r2 = PW.deletePromotingEdits(tw, { ...q, promote: 'e6' });
  ok(PW.applyEdits(tw, r2.edits).includes('4. Nf3 e6 5. Be2 *') && r2.promoted === 0,
     'where the move is already a variation, it just goes: nothing else is promoted');
}

console.log('\nbookmarks.js — a kind this version does not know is left alone');
{
  const deck = { id: 'D-w', sources: [{ path: 'a.pgn', text: '' }], cards: [{ key: 'k1', expected: [{ san: 'e4' }] }] };
  const list = [
    { id: 'x', deckId: 'D-w', fenKey: 'nowhere', kind: 'future-kind', repertoire: [{ san: 'Nf3' }] },
    { id: 'y', deckId: 'D-w', fenKey: 'nowhere', kind: 'engine', repertoire: [{ san: 'Nf3' }], suggested: { san: 'd4' } },
    { id: 'z', deckId: 'D-w', fenKey: 'opp', kind: 'trim', repertoire: [{ san: 'a6' }], trim: { afterKey: 'k1' } }
  ];
  const ids = BM.settledIn(list, deck, [], []).map(s => s.id).join(',');
  ok(ids === 'y', 'only the known kind whose position is gone is cleared; an unknown kind and a live Smart Trim stay');
}

console.log('\npgnwrite.js — a line added anywhere, a variation promoted (MCP)');
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const t = '[Event "x"]\n\n1. e4 e5 2. Nf3 Nc6 {note} (2... d6 3. d4 exd4 4. Nxd4) (2... Nf6 3. Nxe5) 3. Bb5 a6 4. Ba4 *\n';
  const out = r => PW.applyEdits(t, r.edits);
  const parses = text => buildDeck([{ path: 'a.pgn', text }], 'w').errors.length === 0;
  let r = PW.addLineEdits(t, { fenKey: key(['e4', 'e5', 'Nf3']), sans: ['Nc6', 'Bc4', 'Bc5'] });
  ok(r.at === 'variation' && r.followed.join() === 'Nc6' && out(r).includes('3. Bb5 (3.Bc4 Bc5) a6') && parses(out(r)),
     'add: the moves already there are followed, the rest goes in as a variation beside the file\'s move');
  r = PW.addLineEdits(t, { fenKey: key(['e4', 'e5', 'Nf3']), sans: ['f5', 'exf5'] });
  ok(out(r).includes('(2... Nf6 3. Nxe5) (2...f5 3.exf5) 3. Bb5') && parses(out(r)),
     'add: a new reply goes after the variations already written');
  r = PW.addLineEdits(t, { fenKey: key(['e4', 'e5', 'Nf3', 'd6', 'd4']), sans: ['Nf6'] });
  ok(out(r).includes('3. d4 exd4 (3...Nf6) 4. Nxd4') && parses(out(r)), 'add: inside a variation too');
  const stub = '1. e4 e5 2. Nf3 { [%tab x d4] [%tab stub] } *';
  r = PW.addLineEdits(stub, { fenKey: key(['e4', 'e5', 'Nf3']), sans: ['Nc6', 'Bb5'] });
  const s2 = PW.applyEdits(stub, r.edits);
  ok(r.at === 'continuation' && s2.includes('[%tab x d4]') && !s2.includes('stub') && s2.includes('Nc6 3.Bb5'),
     'add: where the line ends, it continues it and the stub marker comes down (the omission stays)');
  r = PW.addLineEdits(t, { fenKey: key([]), sans: ['e4', 'e5'] });
  ok(!r.edits.length && r.followed.length === 2, 'add: a line already there writes nothing');
  r = PW.addLineEdits(t, { fenKey: key(['d4']), sans: ['d5'] });
  ok(!r.edits.length && r.at === null, 'add: a position the file does not reach writes nothing');

  r = PW.promoteEdits(t, { fenKey: key(['e4', 'e5', 'Nf3']), san: 'd6' });
  const p1 = out(r);
  ok(r.places === 1 && p1.includes('2...d6 (2...Nc6 {note} 3. Bb5 a6 4. Ba4) (2... Nf6 3. Nxe5) 3. d4 exd4 4. Nxd4 *')
     && parses(p1), 'promote: the variation is the main line, the old line its first variation, nothing lost');
  const moves = text => { const m = []; walkMoves(text, ev => { m.push(posKey(ev.fen) + ev.san); return undefined; }); return m.sort().join(); };
  ok(moves(p1) === moves(t), 'promote: the same moves from the same positions, only reordered');
  const t2 = '1. e4 e5 2. Nf3 (2. f4 exf4 (2... d5) 3. Nf3) 2... Nc6 *';
  const a = PW.applyEdits(t2, PW.promoteEdits(t2, { fenKey: key(['e4', 'e5']), san: 'f4' }).edits);
  const b = PW.applyEdits(a, PW.promoteEdits(a, { fenKey: key(['e4', 'e5']), san: 'Nf3' }).edits);
  ok(a.startsWith('1. e4 e5 2.f4 (2.Nf3 2... Nc6) 2...exf4 (2... d5) 3. Nf3') && moves(b) === moves(t2) && parses(b),
     'promote: a variation\'s own alternatives stay with it, and promoting back restores the order');
  ok(!PW.promoteEdits(t, { fenKey: key(['e4', 'e5', 'Nf3']), san: 'Nc6' }).edits.length,
     'promote: the main line already is the main line');

  const rep = PW.replaceEdits('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', { fenKey: key(['e4', 'e5', 'Nf3']), oldSan: 'Nc6', newSan: 'd6', contSans: ['d4'] });
  ok(PW.applyEdits('1. e4 e5 2. Nf3 Nc6 3. Bb5 *', rep.edits) === '1. e4 e5 2. Nf3 d6 3.d4 *',
     'replace with no marker and a continuation writes no empty comment');
  const tv = '1. e4 e5 2. Nf3 Nc6 (2... d6 3. d4) 3. Bb5 *';
  const rv = PW.replaceEdits(tv, { fenKey: key(['e4', 'e5', 'Nf3']), oldSan: 'd6', newSan: 'd5', contSans: ['exd5'] });
  ok(PW.applyEdits(tv, rv.edits) === '1. e4 e5 2. Nf3 Nc6 (2... d5 3.exd5) 3. Bb5 *', '… and no stray space before the ")"');
}

console.log('\nside lines at your own move');
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const t = '1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. Bc4 Nf6 4. d3) (3. d4 { [%tab side] } exd4 4. Nxd4) a6 4. Ba4 *';
  const at = text => buildDeck([{ path: 'a.pgn', text }], 'w');
  const cardOf = (d, k) => d.cards.find(c => c.key === k);
  const K = key(['e4', 'e5', 'Nf3', 'Nc6']);
  let d = at(t), c = cardOf(d, K);
  ok(c.expected.map(e => e.san).join() === 'Bb5' && c.side?.map(e => e.san).join() === 'd4'
     && c.refs?.join() === 'Bc4' && d.conflicts.length === 0,
     'a marked variation is a side answer, an unmarked one a ref, and neither is a conflict');
  ok(!!cardOf(d, key(['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4'])), 'the side line\'s own positions are drilled');
  ok(!cardOf(d, key(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'])), 'an unmarked reference line still is not');
  const q = { fenKey: K, main: 'Bb5', side: 'Bc4' };
  const after = how => cardOf(at(PW.sideLineText(t, { ...q, how }).text), K);
  c = after('drop');
  ok(!c.refs && c.side.map(e => e.san).join() === 'd4' && !PW.sideLineText(t, { ...q, how: 'drop' }).text.includes('Bc4'), 'drop: the variation goes');
  c = after('keep');
  ok(c.side.map(e => e.san).join() === 'Bc4,d4' && !c.refs, 'keep: marked, drilled beside the main move');
  c = after('promote-drop');
  ok(c.expected[0].san === 'Bc4' && c.side.map(e => e.san).join() === 'd4'
     && !PW.sideLineText(t, { ...q, how: 'promote-drop' }).text.includes('Bb5'), 'promote-drop: main line, old one gone');
  c = after('promote-keep');
  ok(c.expected[0].san === 'Bc4' && c.side.map(e => e.san).join() === 'Bb5,d4', 'promote-keep: main line, old one a side line');
  ok(PW.parseTabMarkers(' [%tab side] [%tab x Nf6 +0.2/20] ').map(m => m.kind).join() === 'side,omit', 'the side marker parses beside others');
  const T = buildTree([{ path: 'a.pgn', text: t }], 'w');
  const n = T.nodes.get(K);
  ok(n.moves.get('d4')?.side === true && !n.moves.has('Bc4') && !isConflict(n, 'w'),
     'Explore: the side line is on the map, marked, and not a conflict');
  const bmDeck = { id: 'D-w', sources: [{ path: 'a.pgn', text: t }], cards: d.cards };
  const sb = { id: 's', deckId: 'D-w', fenKey: K, kind: 'sideline', repertoire: [{ san: 'Bb5' }], suggested: { san: 'Bc4' } };
  ok(BM.settledIn([sb], bmDeck, [], []).length === 0, 'a side-line bookmark stands while the variation is unmarked');
  const kept = at(PW.sideLineText(t, { ...q, how: 'keep' }).text);
  ok(BM.settledIn([sb], { ...bmDeck, cards: kept.cards }, [], []).length === 1, '… and is settled once it is decided');
}


// ---- a dubious mark goes when the move is kept
for(const [how, wantMain, wantSide] of [['keep', 'Bb5', 'Bc4'], ['promote-keep', 'Bc4', 'Bb5'], ['promote-drop', 'Bc4', '']]){
  for(const mark of ['Bc4 $2', 'Bc4?']){
    const t0 = `1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. ${mark} { a note } Bc5 4. c3) 3... a6 *\n`;
    const d0 = buildDeck([{ path: 'x.pgn', text: t0 }], 'w');
    const key = d0.cards.find(c => c.expected[0].san === 'Bb5').key;
    const t = PW.sideLineText(t0, { fenKey: key, main: 'Bb5', side: 'Bc4', how }).text;
    const c = buildDeck([{ path: 'x.pgn', text: t }], 'w').cards.find(x => x.key === key);
    ok(c.expected.map(e => e.san).join() === wantMain && (c.side || []).map(e => e.san).join() === wantSide
       && t.includes('{ a note }'), `side line "${how}" with ${mark}: main ${wantMain}, side ${wantSide || 'none'}`);
  }
}

// ---- a lock with no number
{
  const mk = PW.formatOkMarker(null);
  ok(mk === '[%tab ok]', 'a lock with no number writes the bare marker');
  const m = PW.parseTabMarkers(mk)[0];
  ok(m?.kind === 'ok' && !m.eval && m.depth === null, '… and it reads back as a lock');
  ok(PW.okStands(m, 'SF19', 40), '… and no analysis overrules it');
}

// ---- keeping both moves of two lines that disagree
{
  const a = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *\n', b = '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 *\n';
  const before = buildDeck([{path:'a.pgn',text:a},{path:'b.pgn',text:b}], 'w').cards.find(c => c.expected.length > 1);
  ok(before && before.expected.map(e => e.san).sort().join() === 'Bb5,Bc4', 'keepBoth: the two files disagree at move 3');
  const t = PW.keepBothText(b, { fenKey: before.key, main: 'Bb5', side: 'Bc4', cont: ['a6'] });
  ok(t.indexOf('Bb5') < t.indexOf('Bc4') && /\[%tab side\]/.test(t), 'keepBoth: main first, the other move marked side');
  const after = buildDeck([{path:'a.pgn',text:a},{path:'b.pgn',text:t}], 'w').cards.find(c => c.key === before.key);
  ok(after.expected.length === 1 && after.expected[0].san === 'Bb5', 'keepBoth: one main move left');
  ok((after.side || []).map(e => e.san).join() === 'Bc4', 'keepBoth: the other is a side line');
  ok(buildDeck([{path:'a.pgn',text:a},{path:'b.pgn',text:t}], 'w').cards.some(c => c.expected.some(e => e.san === 'Bb5')), 'keepBoth: nothing lost');
}

// ---- Unfinished lines ----
{
  const t = '[Event "x"]\n\n1. e4 e5 2. Nf3 (2. Bc4 Nf6) 2... Nc6 { [%tab stub] } *\n';
  const { ends, playedFrom } = PW.lineEnds(t);
  ok(ends.length === 2, 'lineEnds: one per line');
  const nc6 = ends.find(e => e.san === 'Nc6');
  ok(nc6 && !nc6.inVariation && nc6.sans.join(' ') === 'e4 e5 Nf3 Nc6', 'lineEnds: the main line, with its moves');
  ok(ends.find(e => e.san === 'Nf6')?.inVariation, 'lineEnds: the variation is marked');
  ok(playedFrom.has(nc6.fenKey) && !playedFrom.has(nc6.keyAfter), 'lineEnds: where a move is played from');
  const w = PW.addLineEdits(t, { fenKey: nc6.fenKey, sans: ['Nc6', 'Bb5', 'a6'] });
  ok(w.at === 'continuation' && w.added.join() === 'Bb5,a6', 'an unfinished line is continued, not branched');
  const ext = PW.applyEdits(t, PW.extendStubEdits(t, { fenKey: nc6.fenKey, san: 'Nc6', contSans: ['Bb5', 'a6'] }).edits);
  ok(/Nc6 3\.\s*Bb5 a6/.test(ext) && !/stub/.test(ext), 'extending writes the moves and takes the marker down');
  const b = { kind: 'short', fenKey: nc6.fenKey, repertoire: [{ san: 'Nc6', eval: null }] };
  const m = cp => ({ measured: { played: { cp } } }), sc = s => s.cp;
  ok(BM.rankOffList([m(-30), m(-21)], sc).join() === 'off,second', 'two moves off the ranking: only the better one is second');
  ok(BM.rankOffList([{}, m(-21)], sc).join() === ',second', 'one still being measured has no rank yet');
  ok(BM.isShort(b) && BM.kindOf(b) === 'short' && BM.KIND_BADGE.short && BM.KNOWN_KINDS.has('short'), 'the kind is known and has a badge');
  ok(BM.settledIn([{ ...b, deckId: 'd', id: 'x' }], { id: 'd', sources: [{}], cards: [{ key: 'other', expected: [] }] }, [], []).length === 0,
     'settledIn leaves a short card to the file scan');
}

// [%tab end]: a line that ends on purpose — marked, read, kept by a cut,
// taken down when the line goes on.
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const t = '[Event "x"]\n\n1. e4 e5 2. Nf3 (2. Bc4 Nf6) 2... Nc6 { Plan: d4 } *\n[Event "y"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 *\n';
  const q = { fenKey: key(['e4', 'e5', 'Nf3']), san: 'Nc6' };
  const r = PW.endMarkEdits(t, q);
  ok(r.places === 1 && r.already === 0, 'end: marked only where the line stops (not where it goes on)');
  const m = PW.applyEdits(t, r.edits);
  ok(m.includes('Nc6 { Plan: d4 } { [%tab end] } *') && m.includes('Nc6 3. Bb5 *'), 'end: the marker after the move\'s comment');
  ok(PW.parseTabMarkers('[%tab end]')[0]?.kind === 'end', 'end: parsed as its own kind');
  ok(PW.lineEnds(m).ends.find(e => e.san === 'Nc6' && !e.inVariation)?.ended === true
     && PW.lineEnds(m).ends.find(e => e.san === 'Nf6')?.ended === false, 'end: lineEnds says which ends are decided');
  const again = PW.endMarkEdits(m, q);
  ok(again.places === 0 && again.already === 1 && !again.edits.length, 'end: a second mark changes nothing');
  ok(!/end/.test(PW.stripMachinery('Plan: d4 [%tab end]')), 'end: never shown as comment text');
  const ext = PW.applyEdits(m, PW.extendStubEdits(m, { ...q, contSans: ['Bb5'] }).edits);
  ok(!/%tab end/.test(ext) && /Plan: d4 \} 3\. ?Bb5/.test(ext), 'end: continuing the line takes the marker down, keeps the comment');
  const c = '[Event "x"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *\n';
  const cq = { fenKey: key(['e4', 'e5', 'Nf3', 'Nc6']), san: 'Bb5' };
  const cut = PW.applyEdits(c, PW.cutAfterEdits(c, { ...cq, end: true }).edits);
  ok(cut.includes('3. Bb5 { [%tab end] } *'), 'end: a Trim cut marks the move');
  // A last move with a side line beside it: the line still ends there.
  const v = '[Event "x"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 { [%tab ok] } ( 3. Bc4 Bc5 { [%tab side] } ) { later } *\n';
  ok(PW.lineEnds(v).ends.map(e => e.san).sort().join() === 'Bb5,Bc5', 'end: a side line beside the last move is not a continuation');
  const vm = PW.applyEdits(v, PW.endMarkEdits(v, cq).edits);
  ok(vm.includes('3. Bb5 { [%tab ok] } { [%tab end] } ( 3. Bc4')
     && PW.lineEnds(vm).ends.find(e => e.san === 'Bb5').ended === true, 'end: and it can be marked, and read back');
  const vx = PW.applyEdits(vm, PW.extendStubEdits(vm, { ...cq, contSans: ['a6', 'Ba4'] }).edits);
  ok(/\) \{ later \} 3\.\.\.a6 4\.Ba4 \*/.test(vx) && !/%tab end/.test(vx)
     && PW.continuationAfter(vx, cq.fenKey, 'Bb5').join() === 'a6,Ba4', 'end: continuing it writes after the side line');
  const va = PW.applyEdits(v, PW.addLineEdits(v, { fenKey: cq.fenKey, sans: ['Bb5', 'a6'] }).edits);
  ok(PW.continuationAfter(va, cq.fenKey, 'Bb5').join() === 'a6' && va.includes('( 3. Bc4 Bc5'), 'end: so does adding a line there');
  ok(PW.lineEnds(c).ends.map(e => e.san).join() === 'a6', 'end: a line that goes on does not end');
  ok(PW.applyEdits(c, PW.cutAfterEdits(c, cq).edits).includes('3. Bb5 *'), 'end: a cut without `end` writes no marker');
  ok(buildDeck([{ path: 'a.pgn', text: cut }], 'w').cards.length === buildDeck([{ path: 'a.pgn', text: PW.applyEdits(c, PW.cutAfterEdits(c, cq).edits) }], 'w').cards.length,
     'end: the deck builds the same cards with the marker');
  // Cutting on a move with side lines beside it: they are alternatives to it, and stay.
  const s = '[Event "x"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bb5 { [%tab ok] } ( 3. Bc4 Bc5 { [%tab side] } ) ( 3. d4 exd4 ) 3... a6 4. Ba4 ( 4. Bxc6 dxc6 ) 4... Nf6 *\n';
  const sr = PW.cutAfterEdits(s, { ...cq, end: true }), so = PW.applyEdits(s, sr.edits);
  ok(so.includes('3. Bb5 { [%tab ok] } { [%tab end] } ( 3. Bc4 Bc5 { [%tab side] } ) ( 3. d4 exd4 ) *') && sr.places === 1 && sr.discarded === 5,
     'cut: the variations beside the move stay, the line after it goes');
  ok(PW.lineEnds(so).ends.map(e => e.san).sort().join() === 'Bb5,Bc5,exd4', 'cut: and every line still ends where it should');
  const sn = PW.cutAfterEdits(so, { ...cq, end: true });
  ok(!sn.places && !sn.edits.length, 'cut: a second cut there changes nothing');
  const si = '[Event "x"]\n\n1. e4 e5 (1... c5 2. Nf3 (2. c3 d5) 2... d6 3. d4) 2. Nf3 *\n';
  ok(PW.applyEdits(si, PW.cutAfterEdits(si, { fenKey: key(['e4', 'c5']), san: 'Nf3' }).edits).includes('(1... c5 2. Nf3 (2. c3 d5)) 2. Nf3 *'),
     'cut: the same inside a variation');
}

// Won lines: a kind of its own, with a badge, and never settled by settledIn — a
// lock on the move must not clear it (wonLineSync would raise it again on the next scan).
{
  const b = { kind: 'won', deckId: 'd', id: 'w1', fenKey: 'k', repertoire: [{ san: 'O-O', eval: '+1.6' }] };
  ok(BM.isWon(b) && BM.kindOf(b) === 'won' && BM.KIND_BADGE.won && BM.KNOWN_KINDS.has('won'), 'the won kind is known and has a badge');
  ok(BM.settledIn([b], { id: 'd', sources: [{}], cards: [{ key: 'other', expected: [] }] }, [], [{ fenKey: 'k', san: 'O-O' }]).length === 0,
     'settledIn leaves a won card to the scan, locked or gone from the files');
}


// PGN errors: "15.Qxf4*" kept Sicilian (White) at 1186/1187 through two runs.
{
  const key = sans => { const c = new Chess(); for(const x of sans) c.move(x); return posKey(c.fen()); };
  const g = '[Event "x"]\n\n1. e4 c5 2. Nf3 d6*\n';
  const k = key(['e4', 'c5', 'Nf3']);
  const r = PW.evalEdits(g, [{ fenKey: k, san: 'd6', marker: '[%tab e +0.30/20 SF18]' }]);
  ok(r.hits === 1 && r.found.has(0), 'glued result: the writer finds the move before "*"');
  ok(PW.applyEdits(g, r.edits).includes('d6 { [%tab e +0.30/20 SF18] }*'), 'glued result: the marker lands between the move and the result');
  ok(PW.evalEdits(g, [{ fenKey: k, san: 'Nc6', marker: '[%tab e +0.1/20]' }]).found.size === 0, 'evalEdits says which queries met no move');
  for(const res of ['1-0', '0-1', '1/2-1/2']){
    const t = g.replace('d6*', 'd6' + res);
    ok(PW.evalEdits(t, [{ fenKey: k, san: 'd6', marker: '[%tab e +0.30/20]' }]).hits === 1, `glued result: ${res} too`);
  }
  const L = LINT.lintPgn(g);
  ok(L.length === 1 && L[0].fix && /stuck/.test(L[0].message), 'lint: a glued result is one issue with a fix');
  ok(LINT.fixAll(g, L) === g.replace('d6*', 'd6 *'), 'lint: the fix adds the space');
  ok(LINT.lintPgn('[Event "x"]\n\n1. e4 c5 (1... e5 2. Nf3) 2. Nf3 *\n').length === 0, 'lint: a clean file has no issue');
  ok(LINT.lintPgn('1. e4 c5 2. Nf3 ) d6 *').some(x => /no "\("/.test(x.message) && x.fix), 'lint: a stray ) with a fix');
  ok(LINT.lintPgn('1. e4 c5 (1... e5 2. Nf3 *').some(x => /never closed/.test(x.message)), 'lint: an unclosed (');
  ok(LINT.lintPgn('1. e4 { a note c5 *').some(x => /comment is never closed/.test(x.message)), 'lint: an unclosed comment');
  ok(LINT.lintPgn('1. e4 c5 } 2. Nf3 *').some(x => /no "\{"/.test(x.message)), 'lint: a stray }');
  ok(LINT.lintPgn('1. e4 c5 2. Nf3 d6 *').length === 0 && LINT.lintPgn('1. e4 c5 2. Ke3 d6 3. Qh5 *', { play: true }).length === 1,
     'lint: full mode finds one bad move, not one per move after it');
  ok(LINT.lintPgn('1. e4 c5 (1... e5 2. Kxe8) 2. Nf3 *', { play: true }).length === 1, 'lint: a bad move in a variation leaves the main line alone');
  ok(LINT.lintPgn('[Event x]\n\n1. e4 *').some(x => /header/.test(x.message)), 'lint: a broken header line');
  const deck = { sources: [{ path: 'a.pgn', text: g }, { path: 'b.pgn', text: '1. e4 *' }],
                 problems: [['c.pgn', 'PARSE', 'Expected move']] };
  const fe = LINT.deckPgnErrors(deck);
  ok(fe.length === 2 && fe[0].path === 'a.pgn' && fe[1].path === 'c.pgn' && /cannot read/.test(fe[1].first), 'lint: one entry per file, the build\'s problems included');
  ok(LINT.deckPgnErrors({ sources: [{ path: 'x.pgn', text: '1. e4 ) *' }], problems: [['x.pgn', 'PARSE', 'Expected']] })[0].count === 1,
     'lint: a parse failure a slip explains is not counted twice');
  const b = { kind: 'pgnerror', id: 'd|pgnerror:a.pgn', deckId: 'd', opening: 'X', color: 'w', path: 'a.pgn', repertoire: [], places: [] };
  ok(BM.isPgnError(b) && BM.kindOf(b) === 'pgnerror' && BM.KIND_BADGE.pgnerror, 'the pgnerror kind has a badge');
  const arr = BM.arranged([{ kind: 'engine', opening: 'X', color: 'w', fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', repertoire: [{ san: 'e5' }] }, b], 'color');
  ok(arr[0].items[0] === b, 'a PGN errors card heads its deck');
}

console.log('\nbookmarks.js › rebaseBookmarks');
{
  const A = { id: 'a', kind: 'engine' }, B = { id: 'b', kind: 'long' }, C = { id: 'c', kind: 'short' };
  const base = [A, B];
  // nobody wrote meanwhile: exactly the caller's list, order included
  const next0 = [B, { ...A, opened: 't' }];
  ok(BM.rebaseBookmarks(base, next0, base) === next0, 'no concurrent write: the caller\'s list as is');
  // another writer ADDED C meanwhile; this writer removed A: C stays, A goes, B stays
  ok(JSON.stringify(BM.rebaseBookmarks(base, [B], [A, B, C]).map(x => x.id)) === '["b","c"]', 'a card added meanwhile survives a stale removal');
  // another writer REMOVED B meanwhile; this writer only marked A opened: B stays removed
  const r2 = BM.rebaseBookmarks(base, [{ ...A, opened: 't' }, B], [A]);
  ok(r2.length === 1 && r2[0].opened === 't', 'a card removed meanwhile is not resurrected by a stale copy');
  // another writer EDITED B meanwhile; this writer added C: both edits kept
  const r3 = BM.rebaseBookmarks(base, [A, B, C], [A, { ...B, extend: { until: 20 } }]);
  ok(r3.length === 3 && r3[1].extend?.until === 20 && r3[2].id === 'c', 'an edit made meanwhile survives an unrelated addition');
  // both changed the same card: this writer's version wins (the last writer)
  const r4 = BM.rebaseBookmarks(base, [{ ...A, opened: 'mine' }, B], [{ ...A, opened: 'theirs' }, B]);
  ok(r4[0].opened === 'mine', 'the same card changed by both: the later write wins');
  // a stale whole-list write must not drop a card it never touched
  const r5 = BM.rebaseBookmarks([A], [A, C], [A, B]);
  ok(r5.some(x => x.id === 'b') && r5.some(x => x.id === 'c'), 'a stale whole-list write keeps a card it never touched');
}

// A bookmark that REOPENED a lock is settled only by a lock at least as deep.
console.log('\nreopened locks');
{
  const deck = { id: 'd', sources: [{ path: 'a.pgn', text: '' }], cards: [{ key: 'k', expected: [{ san: 'e5' }] }] };
  const plain = { id: 'b1', deckId: 'd', fenKey: 'k', kind: 'engine', repertoire: [{ san: 'e5' }], suggested: { san: 'c5' } };
  const reop = { ...plain, id: 'b2', reopened: { depth: 30, engine: 'SF19' } };
  const at = depth => [{ fenKey: 'k', san: 'e5', depth }];
  const ids = oks => BM.settledIn([plain, reop], deck, [], oks).map(x => x.id).join(',');
  ok(ids(at(26)) === 'b1', 'the old lock at 26 settles a plain bookmark, not a reopened one');
  ok(ids(at(30)) === 'b1,b2', 'locked again at 30: the reopened one is settled too');
  ok(ids([]) === '', 'no lock: nothing settled');
}

// A side-line move ([%tab side]) replaced stays a side line.
{
  console.log('\nside-line moves: replaced as side lines');
  const text = '1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. f4 Bg7 5. Nf3 c5 6. e5 (6. Bc4 { [%tab side] } Nc6 7. O-O) 6... Nfd7 *';
  const c = new Chess(); for(const m of ['e4','d6','d4','Nf6','Nc3','g6','f4','Bg7','Nf3','c5']) c.move(m);
  const rep = PW.replaceEdits(text, { fenKey: posKey(c.fen()), oldSan: 'Bc4', newSan: 'Be2', contSans: [] });
  const out = PW.applyEdits(text, rep.edits);
  ok(rep.places.length === 1 && /\(6\. ?Be2 \{ \[%tab side\] \}\)/.test(out.replace(/\s+\)/, ')')),
     'a replaced side-line move keeps its [%tab side] mark: ' + out);
  const del = PW.deleteMoveEdits(text, { fenKey: posKey(c.fen()), san: 'Bc4', variationsOnly: true });
  const after = PW.applyEdits(text, del.edits);
  ok(del.places === 1 && !after.includes('Bc4') && after.includes('6. e5') && after.includes('Nfd7'),
     'dropping the side line leaves the main line whole: ' + after);
}

// Replacing the main move keeps the side line beside it.
{
  console.log('\nreplacing the main move keeps the side line');
  const text = '1. e4 d6 2. d4 Nf6 3. Nc3 g6 4. f4 Bg7 5. Nf3 c5 6. e5 { [%tab ok +1.2/26 SF19] } (6. Bc4 { [%tab side] } Nc6 7. O-O) (6. Be2 { a note } Qa5) 6... Nfd7 7. exd6 *';
  const c = new Chess(); for(const m of ['e4','d6','d4','Nf6','Nc3','g6','f4','Bg7','Nf3','c5']) c.move(m);
  const rep = PW.replaceEdits(text, { fenKey: posKey(c.fen()), oldSan: 'e5', newSan: 'dxc5', contSans: ['Qa5'] });
  const out = PW.applyEdits(text, rep.edits);
  ok(out.includes('(6. Bc4 { [%tab side] } Nc6 7. O-O)') && !out.includes('e5') && !out.includes('a note'),
     'the side line stays beside the new move; the old move and its line go: ' + out);
  ok(rep.discarded === 4, `the count (moves after the old one) leaves the kept side line out (${rep.discarded})`);
  const d = buildDeck([{ path: 'a.pgn', text: out }], 'w');
  const card = d.cards.find(k => k.key === posKey(c.fen()));
  ok(card && card.expected.map(e => e.san).join() === 'dxc5' && card.side?.map(e => e.san).join() === 'Bc4' && !d.errors.length,
     'and it still reads: dxc5 main, Bc4 side line');
  const same = PW.replaceEdits(text, { fenKey: posKey(c.fen()), oldSan: 'e5', newSan: 'Bc4', contSans: [] });
  ok(!/\(6\. Bc4/.test(PW.applyEdits(text, same.edits)), 'a side line that IS the new move is not kept twice');
}

console.log('\nfoldersync.js — the folder as Settings names it');
{
  const { folderLabel } = await import('../src/foldersync.js');
  const saf = 'content://com.android.externalstorage.documents/tree/';
  ok(folderLabel({ uri: saf + 'primary%3AChess%2FMy%20openings', name: 'My openings' }) === 'Chess/My openings', 'phone storage: the path');
  ok(folderLabel({ uri: saf + 'primary%3A', name: 'Pixel' }) === 'Pixel', 'the top of the storage: its name');
  ok(folderLabel({ uri: 'content://org.example.documents/tree/12%3A34', name: 'Openings' }) === 'Openings', 'another provider: the name');
  ok(folderLabel({ path: '/home/user/Openings', name: 'Openings' }) === '/home/user/Openings', 'a computer: the path');
}

console.log('\nencoding.js + pgnfiles.js — Windows-1252, ask to convert, changed on disk');
{
  // Every byte survives Windows-1252 both ways (the five undefined ones included).
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  const d = decodePgn(all);
  ok(d.enc === 'cp1252', 'bytes that are not UTF-8 read as Windows-1252');
  ok(Buffer.from(encodePgn(d.text, 'cp1252')).equals(Buffer.from(all)), 'all 256 bytes round-trip');
  const bom = decodePgn(Uint8Array.from([0xEF, 0xBB, 0xBF, 0x61]));
  ok(bom.enc === 'utf8' && bom.text === '﻿a', 'a UTF-8 BOM is kept in the text');
  ok(Buffer.from(encodePgn(bom.text, 'utf8')).equals(Buffer.from([0xEF, 0xBB, 0xBF, 0x61])), 'and written back');
  let threw = '';
  try { encode1252('Wojtaszek ą'); } catch(e){ threw = e.message; }
  ok(/^TABIYA_NOT_1252/.test(threw), 'a character Windows-1252 lacks is refused with TABIYA_NOT_1252');

  // A byte-level backend, like the real ones.
  const bytes = new Map();
  const be = {
    async readPgn(ref, p){ return bytes.has(p) ? decodePgn(bytes.get(p)) : null; },
    async readFile(ref, p){ return bytes.has(p) ? decodePgn(bytes.get(p)).text : null; },
    async writeFile(ref, p, text, enc){ bytes.set(p, encodePgn(text, enc)); },
    async deleteFile(ref, p){ bytes.delete(p); },
    async rename(ref, p, name){ const t = p.split('/').slice(0, -1).concat(name).join('/'); bytes.set(t, bytes.get(p)); bytes.delete(p); }
  };
  const P = 'White/Sicilian/Main.pgn';
  const OLD = '[White "Réti"]\n\n1. e4 c5 *\n';
  bytes.set(P, encode1252(OLD));
  let asked = 0, answer = false, keep = true;
  PF.setEncodingHooks({ keepCp1252: () => keep, askConvert: async () => (asked++, answer) });

  await PF.writeVerified(be, {}, P, OLD.replace('c5', 'c5 2. Nf3'), null, { expect: OLD });
  ok(bytes.get(P).includes(0xE9) && decodePgn(bytes.get(P)).enc === 'cp1252', 'Keep: a Windows-1252 file is written in Windows-1252');
  const T2 = decodePgn(bytes.get(P)).text;

  threw = '';
  try { await PF.writeVerified(be, {}, P, T2 + '{ ą }', null, { expect: T2 }); } catch(e){ threw = e.message; }
  ok(asked === 1 && /Nothing was written/.test(threw), 'a character it cannot hold asks; "No" writes nothing');
  ok(decodePgn(bytes.get(P)).text === T2 && !bytes.has(P + '.tmp'), 'the file is untouched and no .tmp is left');

  answer = true;
  await PF.writeVerified(be, {}, P, T2 + '{ ą }', null, { expect: T2 });
  ok(decodePgn(bytes.get(P)).enc === 'utf8' && decodePgn(bytes.get(P)).text === T2 + '{ ą }', '"Convert" saves that file as UTF-8');

  bytes.set(P, encode1252(OLD)); keep = false;
  await PF.writeVerified(be, {}, P, OLD + ' ', null, { expect: OLD });
  ok(decodePgn(bytes.get(P)).enc === 'utf8', 'Always convert to UTF-8: the write converts it');

  bytes.set(P, encode1252(OLD + '{ by another app }'));
  let changed = null;
  try { await PF.writeVerified(be, {}, P, OLD + ' ', null, { expect: OLD }); } catch(e){ changed = e; }
  ok(changed?.changedOnDisk === true, 'a file changed on disk since it was read: ChangedOnDiskError');
  ok(decodePgn(bytes.get(P)).text === OLD + '{ by another app }', 'and the other change is kept');
  PF.setEncodingHooks({ keepCp1252: () => true, askConvert: async () => false });

  // Converting: the write says UTF-8 itself, whatever the setting; other encodings are left alone.
  bytes.set(P, encode1252(OLD));
  await PF.writeVerified(be, {}, P, OLD, null, { expect: OLD, enc: 'utf8' });
  ok(decodePgn(bytes.get(P)).enc === 'utf8' && decodePgn(bytes.get(P)).text === OLD, 'the conversion saves UTF-8 with the setting on "Always ask"');
  const cp1251 = Uint8Array.from([...'1. e4 {'].map(c => c.charCodeAt(0)).concat([0xD5, 0xEE, 0xF0, 0xEE, 0xF8, 0xE8, 0xE9], [0x7D]));
  const cp1250 = Uint8Array.from([...'1. e4 {Bia'].map(c => c.charCodeAt(0)).concat([0xB3], [...'ystok}'].map(c => c.charCodeAt(0))));
  const mixed = Uint8Array.from([...new TextEncoder().encode('{Réti, Grünfeld} '), 0xE9]);
  const utf16 = Uint8Array.from([0xFF, 0xFE, ...[...'1. e4 *'].flatMap(c => [c.charCodeAt(0), 0])]);
  for(const [name, b] of Object.entries({ cp1251, cp1250, mixed, utf16 })){
    const d2 = decodePgn(b);
    ok(d2.enc === 'cp1252' && !looks1252(d2.text), `${name} is not taken for Windows-1252`);
    bytes.set(P, b); PF.setEncodingHooks({ keepCp1252: () => false, askConvert: async () => true });
    await PF.writeVerified(be, {}, P, d2.text + ' ', null, { expect: d2.text });
    ok(Buffer.from(bytes.get(P)).equals(Buffer.from([...b, 0x20])), `${name}: a write keeps its bytes, also with "Always convert"`);
    threw = '';
    try { await PF.writeVerified(be, {}, P, d2.text + ' ą', null, { expect: d2.text + ' ' }); } catch(e){ threw = e.message; }
    ok(/neither UTF-8 nor Windows-1252/.test(threw), `${name}: a character it cannot hold is refused, not garbled`);
  }
  for(const t of ['{Réti, Grünfeld, Sämisch}', '{¿Qué hacer? ¡Aquí!}', '{L’idée « à la Tal » – créée en 1960…}', '{Não é tão fácil: São Paulo, MANHÃ}', '{Süß, Öl, ½–½}', '{Malmö, Ærø, Håkansson}'])
    ok(looks1252(decodePgn(encode1252(t)).text), `Windows-1252: ${t}`);
  ok(sample1252('[White "Réti"]\n\n1. e4 *') === 'Réti', 'the question shows the text around the first accent');
  PF.setEncodingHooks({ keepCp1252: () => true, askConvert: async () => false });

  // A listing that stopped at the file cap says so, and the sync removes nothing on it.
  const list = [{ path: 'White/Sicilian/Main.pgn', size: 1, modified: 1 }];
  list.truncated = true;
  const part = await planSync({ list: async () => list, read: async () => [] }, {}, {}, async () => null);
  ok(part.complete === false, 'planSync: a capped listing is not complete');
  const full = await planSync({ list: async () => list.slice(), read: async () => [] }, {}, {}, async () => null);
  ok(full.complete === true, 'planSync: a full listing is');
}

// ---- move sounds ----
{
  const { samples } = await import('../src/sound.js');
  for(const kind of ['move', 'capture']){
    const s = samples(kind, 48000);
    const peak = s.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    ok(s.every(Number.isFinite) && peak > .55 && peak <= .601, `sound: ${kind} is audible and does not clip`);
    ok(Math.abs(s[0]) < .01 && Math.abs(s.at(-1)) < .01, `sound: ${kind} starts and ends in silence`);
  }
}

console.log('\npgnwrite.js — files with nothing of their own, and side lines beside a cut');
{
  const files = o => Object.entries(o).map(([path, text]) => ({ path, text }));
  const cut = (sources, moves, san) => {
    const c = new Chess(); for(const m of moves.split(' ')) c.move(m);
    const edited = new Map();
    for(const s of sources){
      const r = PW.cutAfterEdits(s.text, { fenKey: posKey(c.fen()), san, end: true });
      if(r.edits.length) edited.set(s.path, PW.applyEdits(s.text, r.edits));
    }
    return { edited, out: PW.redundantFiles(sources, edited) };
  };
  const two = files({ 'Berlin.pgn': '1. e4 e5 2. Nf3 Nc6 3. Bb5 Nf6 4. O-O *\n', 'Open.pgn': '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 *\n' });
  const a = cut(two, 'e4 e5 Nf3 Nc6', 'Bb5');
  ok(a.edited.size === 2 && a.out.length === 1, 'two files cut down to the same moves: one of them stays');
  const three = [...two, { path: 'All.pgn', text: '1. e4 e5 2. Nf3 Nc6 3. Bb5 d6 *\n' }];
  ok(cut(three, 'e4 e5 Nf3 Nc6', 'Bb5').out.length === 2, 'of three, one stays');
  const twins = files({ 'Notes.pgn': '1. e4 {the main line, with my notes} e5 2. Nf3 Nc6 *\n', 'Copy.pgn': '1. e4 e5 2. Nf3 Nc6 *\n' });
  ok(cut(twins, 'e4 e5', 'Nf3').out.join() === 'Copy.pgn', 'of two copies, the one with the comments stays');
  const other = files({ 'Rare.pgn': '1. e4 e5 2. Nf3 d6 3. d4 *\n', 'Main.pgn': '1. e4 e5 2. Nf3 Nc6 3. Bb5 *\n' });
  const c = new Chess(); for(const m of ['e4', 'e5', 'Nf3']) c.move(m);
  const del = PW.deleteMoveEdits(other[0].text, { fenKey: posKey(c.fen()), san: 'd6' });
  ok(PW.redundantFiles(other, new Map([['Rare.pgn', PW.applyEdits(other[0].text, del.edits)]])).join() === 'Rare.pgn',
     'a file emptied down to moves another file has still goes');

  const beside = files({ 'x.pgn': '1. e4 e5 2. Nf3 Nc6 3. Bb5 (3. Bc4 Bc5 4. c3) {Also good:} (3. d4 exd4 4. Nxd4) {or} (3. Nc3) 3... a6 4. Ba4 Nf6 *\n' });
  const text = cut(beside, 'e4 e5 Nf3 Nc6', 'Bb5').edited.get('x.pgn');
  ok(/3\. Bc4 Bc5 4\. c3/.test(text) && /3\. d4 exd4 4\. Nxd4/.test(text) && /3\. Nc3/.test(text) && !/a6|Ba4/.test(text),
     'End here keeps every variation beside the move, with comments between them');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

