// Node test for the analysis files (app/desktop/prepared-pgn.js): a record written as a
// PGN must read back to EXACTLY the searches it was written from — every move, its
// order, every score to the centipawn, mates, restricted searches — or the Analyze screen
// would open on numbers a live search would not give it.
//   node test/prepared-pgn.test.mjs
import { Chess } from 'chess.js';
import { recordToPgn, parseAnalysisPgn, metaOf, scoreText, scoreFrom, analysisFileName }
  from '../app/desktop/prepared-pgn.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

console.log('\nscores');
ok(scoreText(31, null, 'w') === '+0.31' && scoreText(31, null, 'b') === '-0.31', 'side to move → White-positive, hundredths');
ok(scoreText(0, null, 'w') === '0.00', 'zero');
ok(scoreText(99997, 3, 'b') === '-M3', 'Black mates in 3 → -M3');
for(const [cp, mate, stm] of [[31, null, 'w'], [-7, null, 'b'], [250, null, 'b'], [99999, 1, 'w'], [-99996, -4, 'b']]){
  const back = scoreFrom(scoreText(cp, mate, stm), stm);
  ok(back.cp === cp && back.mate === mate, `round trip ${cp}/${mate} (${stm})`);
}

console.log('\na record');
const root = new Chess(); root.move('e4'); root.move('e5');
const rootFen = root.fen();
const after = (fen, ...sans) => { const c = new Chess(fen); for(const s of sans) c.move(s); return c.fen(); };
const L = (uci, cp, mate = null) => ({ uci, cp, mate });
const R = lines => ({ cp: lines[0].cp, mate: lines[0].mate, depth: 26, best: lines[0].uci, pv: ['x'], lines });
const entries = [
  { fen: rootFen, k: 4, only: null, r: R([L('g1f3', 30), L('f2f4', 10), L('b1c3', 5), L('f1c4', 0)]) },
  { fen: rootFen, k: 3, only: ['g1f3', 'd2d4', 'b1c3'], r: R([L('g1f3', 31), L('b1c3', 4), L('d2d4', -12)]) },
  { fen: after(rootFen, 'Nf3'), k: 2, only: null, r: R([L('b8c6', -28), L('d7d6', -45)]) },
  { fen: after(rootFen, 'Nf3', 'Nc6'), k: 2, only: null, r: R([L('f1b5', 33), L('f1c4', 99997, 3)]) },
  { fen: after(rootFen, 'Nf3', 'Nc6', 'Bb5'), k: 2, only: null, r: R([L('a7a6', -30), L('g8f6', -35)]) },
  { fen: after(rootFen, 'f4'), k: 2, only: null, r: R([L('e5f4', 40), L('d7d5', 20)]) }
];
const rec = { bmId: 'bm-123abc', deckId: 'deck-1', fen: rootFen, mineSans: ['d4'], depth: 26,
              tag: 'nat-sf19', at: '2026-10-19T20:00:00.000Z', capped: false, searches: 6, ms: 1234,
              options: [{ san: 'Nf3', rank: 0 }, { san: 'f4', rank: 1 }], entries };
const text = recordToPgn(rec, { opening: "King's Gambit", color: 'w', engineId: 'SF19' });
console.log(text.replace(/^﻿/, '').split('\n').map(l => '      ' + l).join('\n'));
ok(text.startsWith('﻿[Event "Tabiya analysis"]'), 'BOM first, then the headers');
ok(/\n1\.\.\.|2\.Nf3|2\.f4/.test(text), 'ChessX move style');
ok(text.includes('[%tab e +0.31/26 SF19') || text.includes('[%tab e +0.30/26 SF19 = f4 +0.10]'), "the user's move carries a repertoire marker");
const m = metaOf(text);
ok(m.bmId === 'bm-123abc' && m.depth === 26 && m.tag === 'nat-sf19' && m.mineSans.join() === 'd4', 'headers read back');
const back = parseAnalysisPgn(text);
ok(back.entries.length === entries.length, `every search read back (${back.entries.length}/${entries.length})`);
const key = e => `${e.fen}|${e.k}|${e.only ? e.only.join(',') : ''}`;
const strip = r => JSON.stringify({ cp: r.cp, mate: r.mate, depth: r.depth, best: r.best, lines: r.lines });
for(const e of entries){
  const b = back.entries.find(x => key(x) === key(e));
  ok(b && strip(b.r) === strip(e.r), `same search back: ${e.only ? 'only ' + e.only.join(',') : 'k' + e.k} at ${e.fen.split(' ').slice(0, 2).join(' ')}`);
}

console.log('\nwhat an editor may do to it');
const mangled = text.replace(/ \(2\./g, '\n(2.').replace(/\} /g, '} $1 ').replace(/\n/g, '\r\n');
ok(parseAnalysisPgn(mangled).entries.length === entries.length, 'CRLF, NAGs and new line breaks still read');
ok(parseAnalysisPgn('[Event "?"]\n\n1.e4 *') === null, 'a PGN that is not ours: null');

console.log('\nthe name');
const nm = analysisFileName({ opening: "King's Gambit", color: 'w', label: '11.g4', bmId: "King's Gambit-w|fen|g4" });
ok(/^\.tabiya\/analysis\/King's Gambit \(White\) - 11\.g4 - [0-9a-f]{6}\.pgn$/.test(nm), `name: deck, side, move, a short hash (${nm})`);
ok(nm === analysisFileName({ opening: "King's Gambit", color: 'w', label: '11.g4', bmId: "King's Gambit-w|fen|g4" }), 'the same bookmark, the same name');
ok(nm !== analysisFileName({ opening: "King's Gambit", color: 'w', label: '11.g4', bmId: "King's Gambit-w|fen2|g4" }), 'two bookmarks on one move, two names');
ok(!/[:*?"<>|]/.test(analysisFileName({ opening: 'A/B: "x"', color: 'b', label: '3...e5?', bmId: 'q' }).slice(17)),
   'unsafe characters replaced');

console.log('\na Long line / Smart Trim record: the searches along the user\'s own line');
{
  const start = after(new Chess().fen(), 'e4', 'c6', 'd4', 'd5');
  const pos = after(start, 'e5');                     // the bookmark: Black to move, the rare move next
  const sans = ['e5', 'c5', 'dxc5', 'Nc6'];
  const fens = [start]; for(let i = 0; i < sans.length; i++) fens.push(after(start, ...sans.slice(0, i + 1)));
  const lent = fens.map((fen, i) => ({ fen, k: 1, only: null, r: R([L(['e4e5', 'c6c5', 'd4c5', 'b8c6', 'g1f3'][i], 20 - i * 7)]) }));
  const lrec = { bmId: 'Caro-Kann-w|x|c5', deckId: 'Caro-Kann-w', fen: pos, mineSans: ['c5'], depth: 26,
                 tag: 'sf19', at: '2026-10-25T00:00:00.000Z', entries: lent, lineFrom: start, lineSans: sans };
  const text = recordToPgn(lrec, { opening: 'Caro-Kann', color: 'w', engineId: 'SF19' });
  const m = metaOf(text);
  ok(m.fen === pos && m.startFen === start, 'the bookmark position is the identity; the moves start where the screen does');
  const back = parseAnalysisPgn(text);
  ok(back.entries.length === lent.length
     && lent.every(e => back.entries.some(b => b.fen === e.fen && b.k === 1 && b.r.lines[0].cp === e.r.lines[0].cp)),
     'every position of the line reads back with its score');
}

console.log('\na Short line record: Stockfish\'s second choice at the user\'s first decision');
{
  // Black's deck. The bookmark: the repertoire move Nc6; then White's reply and Black's first decision, where
  // prepwalk's `second` walk also follows the runner-up — and both branches transpose.
  const pos = after(new Chess().fen(), 'e4', 'e5', 'Nf3');
  const p1 = after(pos, 'Nc6'), p2 = after(p1, 'Bc4');
  const sent = [
    { fen: p1, k: 2, only: null, r: R([L('f1c4', 30), L('f1b5', 28)]) },
    { fen: p2, k: 2, only: null, r: R([L('g8f6', -20), L('f8c5', -22)]) },          // Black's first decision
    { fen: after(p2, 'Nf6'), k: 2, only: null, r: R([L('d2d3', 25), L('f3g5', 20)]) },
    { fen: after(p2, 'Nf6', 'd3'), k: 2, only: null, r: R([L('f8c5', -18), L('h7h6', -30)]) },
    { fen: after(p2, 'Bc5'), k: 2, only: null, r: R([L('d2d3', 24), L('c2c3', 20)]) },   // the second walk
    { fen: after(p2, 'Bc5', 'd3'), k: 2, only: null, r: R([L('g8f6', -18), L('d7d6', -25)]) }
  ];
  const srec = { bmId: 'Italian-b|x|Nc6', deckId: 'Italian-b', fen: pos, mineSans: ['Nc6'], depth: 26,
                 tag: 'sf19', at: '2026-12-08T00:00:00.000Z', options: [], entries: sent };
  let text = null;
  try { text = recordToPgn(srec, { opening: 'Italian', color: 'b', engineId: 'SF19' }); } catch(e){ console.log('      ' + e.message); }
  ok(!!text, 'saved: the second choice\'s searches are on the lines (was "N searches are not on the lines")');
  const back = text && parseAnalysisPgn(text);
  ok(back && back.entries.length === sent.length && sent.every(e => back.entries.some(b => b.fen === e.fen)),
     'every search reads back');
  const moves = text ? text.split('\n\n')[1].replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ') : '';
  ok(/3\.\.\.Nf6 \(3\.\.\.Bc5 /.test(moves), 'the runner-up is a variation on the user\'s move');
  ok(/\) 4\.d3 4\.\.\.Bc5/.test(moves), 'the main line goes on after it, transposition and all');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
