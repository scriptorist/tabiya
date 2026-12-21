// Whole-deck analysis: the reason the desktop version exists.
//
// A shallow search is not enough: depth 14 was measured wrong fourteen times out of
// sixteen on a real set of bookmarks. This runs a real search over every decision in one
// deck and reports which of the repertoire's moves the engine confirms. What is DONE with the answer
// — writing [%tab ok …] markers into the PGNs — happens in the renderer, because that is
// where the app's own verified, rolled-back write path lives.
//
// Per position, two stages, so the common case costs one search instead of five:
//
//   1. MultiPV 1, unrestricted. If the engine's own choice is already one of the
//      repertoire's moves, that is the whole answer — and in a well-tuned repertoire it
//      usually is.
//   2. Otherwise, ONE ranked search restricted to {engine's move} ∪ {repertoire moves}.
//      Both numbers then come out of the same method, which is the rule: a move given
//      its own full-window search is systematically flattered against one the root
//      already refuted, and comparing the two is how a verdict comes out backwards.
//
// ⚠️ A missing line is not a bad move. A restricted search can return nothing for a move
// whose main continuation is a repetition. Such a
// position is reported as unscored, never as refuted.
const { Pool, search, strongOptions } = require('./engine');
const answers = require('./answers');

// Mates as a comparable number, far outside any real centipawn score.
const toCp = l => l.mate !== null && l.mate !== undefined
  ? (l.mate > 0 ? 30000 - l.mate : -30000 - l.mate)
  : l.cp;

// ⚠️ No fixed per-search cap. The strong engine
// finishes the slow positions a cap would cut short, and a hung engine is caught by search()'s
// isready guard instead — see engine.js.

let cancelled = false;
let running = null;      // the pool, while a run is going
// ⚠️ Pause stops the search in flight too. With one engine a position can take
// many minutes at depth 28, and "after the searches already running" could be a long
// wait. The stopped search is thrown away (a partial search is never recorded) and the
// position is simply searched again on Resume.
function cancel(){ cancelled = true; running?.stopAll(); }

// How many of the run's searches may be going at once, changeable mid-run: the
// renderer drops it by one while the user is on a screen with its own engine (a drill,
// Analyze) and puts it back on leaving. A runner above the limit finishes the search
// it has and then waits — nothing is stopped half-way, so nothing is thrown away.
let allowed = Infinity;
function setSlots(n){ allowed = Math.max(1, Number(n) || 1); }
const nap = ms => new Promise(r => setTimeout(r, ms));

// positions: [{ key, fen, expected: [{ san, uci }] }]
// onEvent:   ({ type: 'progress'|'result', … })
// Server analysis (answers.js): `answers: true` runs the same deck with the server's
// answers in place of Stockfish (an import), and the runner (remote/runner.mjs) passes
// `hooks.searchFn` to record every search it makes. Nothing else in here knows the difference.
async function analyzeDeck({ enginePath, positions, depth, slots, threads, hashMb, marginCp, limitMs = 0, settleTo = 0, answers: fromBook = false,
                             journal = null, engineId = null },
                           onEvent, hooks = {}){
  cancelled = false;
  // ONE engine on every physical core with half the RAM as hash, whatever the
  // renderer asked for: the rule is the best result, not the fastest. The hash is
  // kept from one position to the next — the order the renderer sends is what lets a
  // position build on its neighbors.
  slots = 1;
  allowed = 1;
  const pool = fromBook ? new answers.BookPool()
    : new Pool(enginePath, { slots: 1, ...strongOptions('batch', { threads, hashMb }) });
  // From the book, the time a search took is the SERVER's (`_ms`), so the job's figures stay true.
  let bookMs = 0, missing = 0;
  // A local run searches through its journal (answers.js › journaled): what a run of this
  // item already searched (before a crash or a pause) is answered from there, the rest is searched
  // and journaled at once, so the renderer can write the PGNs in batches without risking a result.
  const J = !fromBook && journal && engineId ? answers.journaled(journal, engineId, hooks.searchFn || search, () => cancelled) : null;
  const S = fromBook ? async (e, o) => { const r = await answers.lookup(e, o); bookMs += r._ms || 0; return r; }
                     : J ? J.search : (hooks.searchFn || search);
  running = pool;
  await pool.start();

  const results = [];
  let done = 0;
  const started = Date.now();

  // The line a result is judged from, and the runner-up beside the repertoire move when the
  // engine agreed with it — which is what the explorer shows as "what the best alternative
  // costs". A disagreement needs no runner-up: the engine's move is the alternative.
  const verdict = (pos, lines, hisUcis, s) => {
    const mine = lines.filter(l => hisUcis.includes(l.uci)).sort((a, b) => toCp(b) - toCp(a))[0];
    const top = lines[0];
    if(!mine || !top) return null;
    const gap = toCp(mine) - toCp(top);
    const out = { key: pos.key, status: gap >= -marginCp ? 'confirmed' : 'better-exists',
                  hisUci: mine.uci, bestUci: top.uci, cp: mine.cp, mate: mine.mate,
                  bestCp: top.cp, bestMate: top.mate, bestPv: top.pv.slice(0, 8),
                  gap, depth: s.depth };
    if(top.uci === mine.uci){
      const alt = lines.find(l => l.uci !== mine.uci);
      if(alt) Object.assign(out, { altUci: alt.uci, altCp: alt.cp, altMate: alt.mate });
    }
    // Where the files disagree (two replies at one position), every reply gets its own
    // number, not only the better one. Without it the other reply never carried an eval,
    // the deck could not reach 100% after a complete run, and the "Files disagree"
    // bookmark had nothing to decide with.
    const others = lines.filter(l => l.uci !== mine.uci && hisUcis.includes(l.uci))
      .map(l => ({ uci: l.uci, cp: l.cp, mate: l.mate }));
    if(others.length) out.others = others;
    return out;
  };

  const one = async (pos) => {
    let e = await pool.take();
    let out;
    try {
      const hisUcis = pos.expected.map(x => x.uci);
      // MultiPV 2, measured at 2.09x a MultiPV 1 search (16 French positions, depth 24).
      // It buys the runner-up on every agreement, and when the repertoire move IS the
      // engine's second choice both numbers are already in one search, so the restricted
      // search below is not needed at all.
      const startedAt = Date.now();
      const onInfo = d => onEvent({ type: 'searching', key: pos.key, depth: d, target: depth,
                                    sinceMs: Date.now() - startedAt });
      onInfo(0);
      const first = await S(e, { fen: pos.fen, depth, multipv: 2, onInfo, limitMs, settleTo });
      if(cancelled) return;                 // stopped by a pause: nothing is recorded
      // Past the time limit: skipped, nothing recorded, listed in the summary.
      const slow = r => ({ key: pos.key, status: 'unscored', slow: true, reached: r.reached || 0,
                           why: `it took longer than ${Math.round(limitMs / 60000)} min (stopped at depth ${r.reached || 0})` });

      if(first.timedOut) out = slow(first);
      else if(first.terminal || !first.lines.length){
        // Checkmate, stalemate, or a search that produced nothing usable.
        out = { key: pos.key, status: 'unscored',
                why: first.terminal ? 'the position is already over' : 'no line came back' };
      } else if(hisUcis.every(u => first.lines.some(l => l.uci === u))){
        // Every repertoire move is in the MultiPV 2 lines: one search answers them all.
        // (With two replies in the files, that is only when they are the engine's top two.)
        out = verdict(pos, first.lines, hisUcis, first);
      } else {
        // With two repertoire replies, the engine's runner-up joins the set too, or the
        // runner-up recorded beside the best reply would be the OTHER reply, only because
        // nothing else was searched. (One reply: unchanged, it never reaches here as best.)
        const set = [...new Set([first.lines[0].uci,
          ...(hisUcis.length > 1 && first.lines[1] ? [first.lines[1].uci] : []), ...hisUcis])];
        const ranked = await S(e, { fen: pos.fen, depth, multipv: set.length,
                                         searchmoves: set, onInfo, limitMs, settleTo });
        if(cancelled) return;
        out = ranked.timedOut ? slow(ranked) : verdict(pos, ranked.lines, hisUcis, ranked)
          || { key: pos.key, status: 'unscored', bestUci: first.lines[0].uci,
               why: 'the restricted search returned no line for your move — often a '
                  + 'repetition, not a refutation. Worth re-running unrestricted.' };
      }
    } catch(err){
      if(cancelled) return;
      // A question the server's run did not answer: this position stays open, nothing recorded.
      if(err.missing){ missing++; return; }
      // One position must never cost the run. The slot gets a fresh engine and the
      // position is reported, unscored, with the reason.
      out = { key: pos.key, status: 'unscored',
              why: `the engine stopped answering on this position (${err.message})` };
      e = await pool.renew(e);
    } finally { if(e) pool.give(e); }
    if(!out) return;
    results.push(out);
    onEvent({ type: 'progress', done: ++done, total: positions.length,
              elapsedMs: Date.now() - started, last: out });
  };

  try {
    // A sliding window rather than Promise.all over everything: the pool would serialise
    // it anyway, and this keeps the number of pending promises equal to the slot count.
    const queue = [...positions];
    const runners = Array.from({ length: slots }, async (_, i) => {
      while(queue.length && !cancelled){
        if(i >= allowed){ await nap(500); continue; }
        await one(queue.shift());
      }
    });
    await Promise.all(runners);
  } finally {
    running = null;
    pool.stopAll();
    pool.quit();
    J?.close();
  }

  return { results, cancelled, elapsedMs: fromBook ? bookMs : Date.now() - started, missing,
           ...(J ? { fromJournal: J.reused() } : {}) };
}

module.exports = { analyzeDeck, cancel, setSlots };
