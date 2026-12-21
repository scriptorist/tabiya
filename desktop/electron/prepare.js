// Prepared bookmark analysis: the Analyze screen's searches, run ahead of time in a batch,
// because at high depths (26 and up) running them live is slow. WHAT to search is the app's
// knowledge (main.js › prepareAnalyzeLines mirrors the Analyze screen search for search),
// because each question depends on the answer before it — the best reply is played, then the
// repertoire move is searched. So this side is only a pool and ONE search per call; the renderer
// drives a bookmark per slot and keeps the answers.
//
// The same strong engine and search() as the deck analysis: ONE engine on every
// physical core, half the RAM as hash, kept from one search to the next — a bookmark's
// searches walk down one line, so each builds on the one before. No fixed time cap;
// a hung engine is caught by search()'s isready guard. A search stopped by a pause comes
// back `stopped` and the renderer keeps nothing from it: a partial number filed under
// the requested depth is the cache poison every engine rule here exists to prevent.
const { Pool, search, strongOptions } = require('./engine');
const answers = require('./answers');

let pool = null;
// Bumped by cancel and close. A search that started under an older generation answers
// `cancelled`, so a paused run never starts another search on its way out.
let gen = 0;

// `answers: true` (answers.js): an import — the server's answers stand in for Stockfish.
let fromBook = false;
async function open({ enginePath, threads, hashMb, answers: book = false }){
  close();
  fromBook = !!book;
  const p = fromBook ? new answers.BookPool()
    : new Pool(enginePath, { slots: 1, ...strongOptions('batch', { threads, hashMb }) });
  pool = p;
  await p.start();
  return true;
}

async function one({ fen, depth, multipv = 1, searchmoves = null, limitMs = 0, settleTo = 0 }, onInfo = null){
  const p = pool;
  const g = gen;
  if(!p) return { cancelled: true };
  let e = await p.take();
  try {
    if(g !== gen) return { cancelled: true };
    const r = await (fromBook ? answers.lookup : search)(e, { fen, depth, multipv, searchmoves, onInfo, limitMs, settleTo });
    if(g === gen && r.timedOut) return { timedOut: true, reached: r.reached, ...(r._ms ? { _ms: r._ms } : {}) };   // skipped
    return g !== gen || r.stopped ? { cancelled: true } : r;
  } catch(err){
    if(g !== gen) return { cancelled: true };
    if(err.missing) return { missing: true };     // not answered by the server's run
    // One position must never cost the run: a fresh engine for the slot, and this search
    // reported as failed (the renderer stops that line, as for a cap).
    e = await p.renew(e);
    return { error: err.message || String(err) };
  } finally { if(e) p.give(e); }
}

// Stops the searches in flight; what they return is discarded.
function cancel(){
  gen++;
  pool?.stopAll();
}

function close(){
  gen++;
  if(!pool) return;
  pool.stopAll();
  pool.quit();
  pool = null;
}

module.exports = { open, one, cancel, close };
