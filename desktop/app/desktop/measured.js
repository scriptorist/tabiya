// Which positions a deck analysis can skip — pure, so test/ can import it without a
// window, a stylesheet or an engine.
import * as PW from '../src/pgnwrite.js';

// ±3.00 or a mate. Lives in the shared pgnwrite.js, because the
// second-best count there has to agree with the skip rule here.
export const decisive = PW.decisive;

// Does this [%tab e …] marker already answer a run by `engine` at `depth`?
//
// ⚠️ Two deliberate conditions on top of okStands:
//  - a marker that names no runner-up is NOT measured. Agreements written before the
//    explorer showed the best alternative say `=` and nothing else, and the next run
//    searches those again rather than never showing the number there. (A
//    disagreement always knows its alternative: the move the engine prefers.)
//  - a DECISIVE position stands at a shallower depth, as long as the search reached 20
//    (or the run's own depth, if lower) with an engine okStands would not overrule. That
//    is what the five-minute cap records for a winning attack, and without it every run
//    would pay the five minutes again for a number that decides nothing.
//
// `seconds: false` stops there: a marker that stands at this depth counts as measured
// with or without its runner-up. Only a job in an older format, queued with the second-best
// moves left out, asks for that.
export function measuredEnough(e, engine, depth, { seconds = true } = {}){
  if(decisive(e.eval) && (e.depth || 0) >= Math.min(20, depth) && PW.okStands(e, engine, 0))
    return true;
  if(!PW.okStands(e, engine, depth)) return false;
  // ⚠️ The runner-up is worth a second search ONLY when the result could be written. The
  // writer lets an equal-depth marker that adds the runner-up replace one without — and
  // nothing else: a run shallower than the marker, an older Stockfish or another engine is
  // still declined. Searching those again would cost the whole search every run and write nothing.
  // `okStands(depth + 1)` still holding is exactly "this run cannot replace it".
  // A forced move has no runner-up to find, so it is never searched again for one.
  return !!e.altKnown || !seconds || PW.forced(e.fenKey) || PW.okStands(e, engine, depth + 1);
}

// Which positions a run at `depth` can skip, because every repertoire move there already
// carries a measurement this run would not be allowed to replace.
//
// ⚠️ The test is `okStands`, the SAME rule writeEvalMarkers applies when a result comes
// back — the one that reports "left alone — your files already held a search at least as
// deep". So skipping changes nothing that ends up in the files; it only stops paying for
// searches whose answers would be thrown away.
//
// ⚠️ Counted per PLACE, not per position. A position reached in two files is written in
// both, and a file added after the last run can carry a move the markers do not cover
// yet; that position is searched again so the new place gets its number.
export function measuredKeys(deckRec, positions, engine, depth, opts = {}){
  const standing = new Map(), plays = new Map();
  for(const src of deckRec?.sources || []){
    for(const e of PW.collectTab(src.text).evals){
      if(!measuredEnough(e, engine, depth, opts)) continue;
      const id = `${e.fenKey}|${e.san}`;
      standing.set(id, (standing.get(id) || 0) + 1);
    }
    for(const [id, n] of PW.moveCounts(src.text)) plays.set(id, (plays.get(id) || 0) + n);
  }
  const skip = new Set();
  for(const p of positions){
    if(!p.expected.length) continue;
    if(p.expected.every(x => {
      const id = `${p.key}|${x.san}`;
      return (standing.get(id) || 0) >= Math.max(1, plays.get(id) || 0);
    })) skip.add(p.key);
  }
  return skip;
}

// How far into the game a position is, in plies, from its FEN's move counter — the order a
// run searches in, so a run stopped part-way has covered the opening's early
// moves, where a change matters most. A FEN without counters goes last.
export function plyOfFen(fen){
  const f = String(fen || '').trim().split(/\s+/);
  const n = parseInt(f[5], 10);
  return n > 0 ? (n - 1) * 2 + (f[1] === 'b' ? 1 : 0) : Infinity;
}

// The order a deck run searches its positions in. ONE engine keeps its hash from
// one position to the next, so the order decides what each search can build on.
// BACKWARDS along the lines, as ChessBase analyzes a game: each line from its
// last decision to its first, and a position only once EVERY line through it is done —
// so a branch point is searched after all of its branches, with what they found still
// in the table. `lines` are the deck's own ([{ keys: [posKey, …] }], root to leaf).
// Positions on no line (a deck stored in an older format, without lines) go last, earliest first.
// Chosen because a measurement on a real deck (a French) backed it.
export function backwardOrder(lines, positions){
  const want = new Map(positions.map(p => [p.key, p]));
  const last = new Map();
  (lines || []).forEach((l, i) => { for(const k of l.keys || []) last.set(k, i); });
  const out = [], done = new Set();
  (lines || []).forEach((l, i) => {
    const keys = l.keys || [];
    for(let j = keys.length - 1; j >= 0; j--){
      const k = keys[j];
      if(last.get(k) !== i || done.has(k) || !want.has(k)) continue;
      done.add(k);
      out.push(want.get(k));
    }
  });
  const rest = positions.filter(p => !done.has(p.key))
    .sort((a, b) => plyOfFen(a.fen) - plyOfFen(b.fen));
  return out.concat(rest);
}
