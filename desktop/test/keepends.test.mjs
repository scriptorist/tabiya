// Node test: "Analyze bookmarks" also walks from the end of the REPERTOIRE line when the
// user keeps the repertoire move and that line stops early. The walk is prepareWalk's; the record must still write to a PGN and read back to every search.
//   node test/keepends.test.mjs
import { Chess } from 'chess.js';
import { prepareWalk } from '../app/src/prepwalk.js';
import { recordToPgn, parseAnalysisPgn } from '../app/desktop/prepared-pgn.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

// A real position: Caro-Kann (White) before 8.Qb3.
const rootFen = 'rn1qkb1r/pp3pp1/4p2n/3pPb1p/3P4/2N2N2/PP3PPP/R1BQKB1R w KQkq - 0 8';
const path = ['Qb3', 'Qc7', 'Bb5+', 'Nc6', 'O-O', 'a6', 'Bxh6', 'Rxh6', 'Bxc6+', 'bxc6', 'Na4'];
// A scripted engine: the legal moves in a fixed order, scores falling by 7 cp a line.
const search = async ({ fen, k, only }) => {
  const c = new Chess(fen);
  let ms = c.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || ''));
  if(only) ms = only.filter(u => ms.includes(u));
  ms.sort();
  const lines = ms.slice(0, k).map((uci, i) => ({ uci, cp: 40 - 7 * i, mate: null }));
  if(!lines.length) return { cp: 0, mate: null, depth: 30, best: null, pv: [], lines: [] };
  return { cp: lines[0].cp, mate: null, depth: 30, best: lines[0].uci, pv: [lines[0].uci], lines };
};
const env = { mineAt: () => null, approved: false, anaMin: 15, anaPlus: 3,
              rankK: n => Math.min(5, Math.max(3, n + 2)), movesAfter: null };
const target = { fen: rootFen, color: 'w', mineSans: ['Qb3'] };

const before = await prepareWalk(target, env, search);
const res = await prepareWalk({ ...target, keepEnds: [{ path }] }, env, search);
ok(!before.keepPaths, 'no keepEnds: nothing new walked, no keepPaths');
ok(res.keepPaths?.length === 1 && res.keepPaths[0].length === path.length, 'the path is kept as UCI');
const endFen = (() => { const c = new Chess(rootFen); for(const s of path) c.move(s); return c.fen(); })();
const extra = res.entries.filter(e => !before.entries.some(b => b.fen === e.fen && b.k === e.k));
ok(extra.length > 0, `new searches after the user's line's end (${extra.length})`);
ok(res.entries.some(e => e.fen === endFen), 'the position after 13.Na4 is searched');
const lastNo = Math.max(...extra.map(e => Number(e.fen.split(' ')[5])));
ok(lastNo >= 15, `the walk reaches move 15 (last searched position at move ${lastNo})`);
ok(before.entries.every(b => res.entries.some(e => e.fen === b.fen && e.k === b.k)), 'every earlier search is still there');

// Missing answers (a server job in an older format, without keepEnds) stop that part only, and no cap is said.
const gappy = async q => (q.extra ? null : search(q));
const g = await prepareWalk({ ...target, keepEnds: [{ path }] }, env, gappy);
ok(g.entries.length === before.entries.length && !g.capped, 'no answers after the user\'s line: the rest is as before, not capped');

// The analysis file: every search placed and read back.
const rec = { bmId: 'Caro-Kann-w|x|Qb3', deckId: 'Caro-Kann-w', fen: rootFen, mineSans: ['Qb3'], depth: 30,
              tag: 'nat-sf19', at: '2026-12-15T18:00:00.000Z', searches: res.entries.length, ms: 1,
              options: res.options, entries: res.entries, keepPaths: res.keepPaths };
let text = null;
try { text = recordToPgn(rec, { opening: 'Caro-Kann', color: 'w', engineId: 'SF19' }); }
catch(e){ console.log('      ' + e.message); }
ok(!!text, 'the record writes to a PGN (no "searches are not on the lines")');
if(text){
  console.log(text.replace(/^﻿/, '').split('\n').slice(19).map(l => '      ' + l).join('\n'));
  const back = parseAnalysisPgn(text);
  ok(back.entries.length === res.entries.length, `every search read back (${back.entries.length}/${res.entries.length})`);
  ok(/8\.Qb3[^(]*Qc7 9\.Bb5\+ Nc6 10\.O-O a6 11\.Bxh6 Rxh6 12\.Bxc6\+ bxc6 13\.Na4/.test(text.replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').replace(/\d+\.\.\./g, '')), 'the user\'s line is written as in the file');
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
