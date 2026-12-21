// Node test for "until it settles" (electron/engine.js › search, settleTo).
//   node test/settle.test.mjs
// A scripted engine: it prints one completed iteration per depth (MultiPV lines), and answers
// `stop` (or the last depth) with a bestmove. No Stockfish needed.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { search } = require('../electron/engine.js');

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

/** iters: depth -> [[uci, cp], …] one per MultiPV line. `slowFrom`: from that depth on, each
 *  iteration takes 30 ms (for the time limit). */
function fake(iters, { slowFrom = Infinity } = {}){
  const sent = [];
  let listener = null, stopped = false, goTo = 0;
  const e = {
    sent,
    send(...cmds){
      for(const c of cmds){
        sent.push(c);
        const m = /^go depth (\d+)/.exec(c);
        if(m){ goTo = Number(m[1]); setTimeout(run, 0); }
        if(c === 'stop') stopped = true;
      }
    },
    untilAlive(test){ return new Promise(res => { listener = l => { const v = test(l, []); if(v) res(v); }; }); }
  };
  async function run(){
    for(let d = 1; d <= goTo; d++){
      if(stopped) break;
      if(d >= slowFrom) await new Promise(r => setTimeout(r, 30));
      if(stopped) break;
      const ls = iters(d);
      ls.forEach(([uci, cp], i) => listener?.(`info depth ${d} seldepth ${d + 4} multipv ${i + 1} score cp ${cp} nodes 1 pv ${uci} e7e5`));
    }
    listener?.('bestmove ' + iters(1)[0][0]);
  }
  return e;
}

// search() refuses anything that is not a FEN, so the fake engine gets a real one.
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

console.log('\nquiet position: stops at the minimum depth');
{
  const e = fake(() => [['e2e4', 30], ['d2d4', 25]]);
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36 });
  ok(e.sent.includes('go depth 36'), 'searches toward the cap');
  ok(r.settled && r.depth === 30, `stops at depth 30 (got ${r.depth})`);
  ok(r.lines.length === 2 && r.lines.every(l => l.depth === 30), 'both lines at depth 30');
}

console.log('\nsharp position: goes on until the score holds');
{
  // the score swings until depth 32, then holds from 32 on (32, 33, 34, 35)
  const e = fake(d => d < 32 ? [['e2e4', d % 2 ? 80 : 10], ['d2d4', 0]] : [['e2e4', 50], ['d2d4', 0]]);
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36 });
  ok(r.settled && r.depth === 35, `stops at 35, 4 depths after it settled (got ${r.depth})`);
}

console.log('\nbest move keeps changing: the cap');
{
  const e = fake(d => [[d % 2 ? 'e2e4' : 'd2d4', 20], [d % 2 ? 'd2d4' : 'e2e4', 10]]);
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36 });
  ok(!r.settled && r.depth === 36 && r.lines.length === 2, `searched to the cap, 36 (got ${r.depth})`);
}

console.log('\nthe time limit past the minimum keeps the deepest completed depth');
{
  const e = fake(d => [[d % 2 ? 'e2e4' : 'd2d4', 20], [d % 2 ? 'd2d4' : 'e2e4', 10]], { slowFrom: 31 });
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36, limitMs: 70 });
  ok(r.limited && !r.timedOut && r.depth >= 30 && r.depth < 36 && r.lines.length === 2, `kept depth ${r.depth}, not skipped`);
}

console.log('\nthe time limit before the minimum: skipped, as before');
{
  const e = fake(() => [['e2e4', 20], ['d2d4', 10]], { slowFrom: 5 });
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36, limitMs: 60 });
  ok(r.timedOut && !r.lines.length, 'timed out, no lines');
}

console.log('\nsettleTo off: a plain search');
{
  const e = fake(d => [[d % 2 ? 'e2e4' : 'd2d4', 20], [d % 2 ? 'd2d4' : 'e2e4', 10]]);
  const r = await search(e, { fen: START, depth: 26, multipv: 2 });
  ok(e.sent.includes('go depth 26') && r.depth === 26 && !r.settled && r.lines.length === 2, 'go depth 26, lines at 26');
}

console.log('\na decided (±3.00) position still stops early');
{
  const e = fake(() => [['e2e4', 450], ['d2d4', 400]]);
  const r = await search(e, { fen: START, depth: 30, multipv: 2, settleTo: 36 });
  ok(r.decisive && r.depth === 20, `decisive at 20 (got ${r.depth})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
