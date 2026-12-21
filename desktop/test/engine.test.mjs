// A real Stockfish, the way the app starts it: probe() must recognize it, and a short
// search must come back with legal moves and scores.
//   TABIYA_TEST_ENGINE=/path/to/stockfish node test/engine.test.mjs
// Without TABIYA_TEST_ENGINE the test is skipped (the continuous-integration workflow
// downloads Stockfish for each operating system and sets it).
import { createRequire } from 'node:module';
import { Chess } from 'chess.js';
const require = createRequire(import.meta.url);
const { Engine, probe, search } = require('../electron/engine.js');

const ENGINE = process.env.TABIYA_TEST_ENGINE;
if(!ENGINE){
  console.log('engine test skipped: TABIYA_TEST_ENGINE is not set');
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if(c){ pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m); } };

console.log('\nprobe');
const info = await probe(ENGINE);
ok(info.ok, `probe recognizes the engine (${info.name})`);
ok(/^SF\d+/.test(info.id || ''), `it is filed under a Stockfish version (${info.id})`);
ok(info.maxThreads >= 1, 'it reports a thread limit');

console.log('\nsearch');
const FEN = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const e = new Engine(ENGINE);
try {
  e.send('uci');
  await e.until(l => l === 'uciok', 20000);
  e.send('setoption name Threads value 1', 'setoption name Hash value 16');
  await e.ready();
  const r = await search(e, { fen: FEN, depth: 10, multipv: 2 });
  ok(r.lines.length === 2, 'MultiPV 2 gives two lines');
  const legal = new Set(new Chess(FEN).moves({ verbose: true }).map(m => m.from + m.to + (m.promotion || '')));
  ok(r.lines.every(l => legal.has(l.uci)), 'both first moves are legal: ' + r.lines.map(l => l.uci).join(', '));
  ok(r.lines.every(l => Number.isFinite(l.cp) || Number.isFinite(l.mate)), 'every line has a score');
  ok(r.depth >= 10, `the search reached depth 10 (${r.depth})`);
} finally { e.quit(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
