// Server analysis, the laptop's half: the ANSWER BOOK.
//
// The design: heavy engine runs go to a rented server driven from the laptop (by an MCP
// client); Tabiya stays offline and only positions leave it. Tabiya exports a job (app/desktop/
// remote.js), the server runs remote/runner.mjs over it, and the runner's results file
// (JSONL, one line per search, appended as found) comes back here.
//
// 📌 HOW AN IMPORT WRITES: it does not. The queue items run AGAIN, through the same code as a
// local run (analyze.js › analyzeDeck for a deck, prepare.js for bookmarks, and everything in
// the renderer after them), with this book standing in for Stockfish: every search is looked
// up by its exact question (position, depth, MultiPV, searchmoves) and answered with what the
// server's Stockfish returned for it. So a server result is written by the code that writes a
// local one — same markers, same analysis files, same bookmarks — and a position or bookmark
// edited since the export simply asks a question the book cannot answer: it stays open in the
// queue, nothing half-written. No Stockfish is started while the book is open.
const fs = require('node:fs');

/** The question a search answers. The runner keys its lines the same way. */
// "Until it settles" (settleTo) asks another question, so it is part of the key;
// without it the key has no settle part, and older results files still answer.
const keyOf = ({ fen, depth, multipv = 1, searchmoves = null, settleTo = 0 }) =>
  `${fen}|${depth}|${multipv}|${searchmoves && searchmoves.length ? searchmoves.join(',') : ''}`
  + (settleTo > depth ? `|s${settleTo}` : '');

let book = null;     // { map: Map<key, { r, ms }>, used: Set<key>, header, ends }

/** Read a results file. Torn last line (a run stopped mid-write) is ignored. */
function load(path){
  const text = fs.readFileSync(path, 'utf8');
  const map = new Map();
  let header = null, bad = 0, tasks = 0;
  for(const raw of text.split('\n')){
    const line = raw.trim();
    if(!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { bad++; continue; }
    if(o.type === 'header') header = o;
    else if(o.type === 'search' && o.fen && o.r) map.set(keyOf(o), { r: o.r, ms: Number(o.ms) || 0 });
    else if(o.type === 'task') tasks++;
  }
  if(!header || header.format !== 'tabiya-results')
    throw new Error(`${path} is not a Tabiya results file (no "tabiya-results" header line).`);
  book = { map, used: new Set(), header };
  return { searches: map.size, unreadable: bad, tasks, job: header.job || null,
           engine: header.engine || null, threads: header.threads, hashMb: header.hashMb };
}

function close(){ book = null; }
const isOpen = () => !!book;
const stats = () => book ? { searches: book.map.size, used: book.used.size } : null;

// A pool that starts no engine: the callers' take/give/renew rhythm, nothing behind it.
class BookPool {
  async start(){ this.ready = [{ book: true }]; }
  async take(){ return this.ready[0]; }
  give(){}
  async renew(e){ return e; }
  stopAll(){}
  quit(){}
}

class Missing extends Error {
  constructor(){ super('the server did not search this position'); this.missing = true; }
}

/** search()'s stand-in: the server's answer to exactly this question, with its time (`_ms`). */
async function lookup(_e, opts){
  const k = keyOf(opts);
  const hit = book?.map.get(k);
  if(!hit) throw new Missing();
  book.used.add(k);
  return { ...hit.r, _ms: hit.ms };
}

// ---------------------------------------------------------------- the local JOURNAL
// Writing every result straight into the PGNs made a deck run spend ~21 of its 44 minutes
// writing (measured: ~1 s of PGN re-parsing per result, 0.4 ms of disk). So a local deck run
// writes its PGNs in BATCHES, and every search goes first into this journal: one appended
// line per search (the runner's results format), written the moment it exists. A crash or power
// cut loses nothing: the resumed run finds the answers here and asks Stockfish only for the rest.
// One file per queue item, deleted when the item finishes (analyze.js › finish).
// `engineId`: lines written under another Stockfish version are never used.
function readJournal(file, engineId){
  const map = new Map();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return map; }
  let ok = false;
  for(const raw of text.split('\n')){
    if(!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { continue; }      // a torn last line
    if(o.type === 'header') ok = o.engine?.id === engineId;
    else if(ok && o.type === 'search' && o.fen && o.r) map.set(keyOf(o), o.r);
  }
  return map;
}

/** search() through the journal: answered from it when it holds the question, else searched and
 *  appended at once. `skip()` true = the search was cut short by a pause: never journaled. */
function journaled(file, engineId, searchFn, skip = () => false){
  const map = readJournal(file, engineId);
  fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  fs.writeSync(fd, JSON.stringify({ type: 'header', format: 'tabiya-results', version: 1, journal: true,
                                    engine: { id: engineId }, started: new Date().toISOString() }) + '\n');
  let reused = 0;
  const search = async (e, o) => {
    const q = { fen: o.fen, depth: o.depth, multipv: o.multipv || 1, searchmoves: o.searchmoves || null,
              ...(o.settleTo > o.depth ? { settleTo: o.settleTo } : {}) };   // part of the question (keyOf)
    const k = keyOf(q);
    if(map.has(k)){ reused++; return map.get(k); }
    const t0 = Date.now();
    const r = await searchFn(e, o);
    if(!skip()){
      map.set(k, r);
      fs.writeSync(fd, JSON.stringify({ type: 'search', ...q, r, ms: Date.now() - t0 }) + '\n');
    }
    return r;
  };
  return { search, reused: () => reused, close: () => { try { fs.closeSync(fd); } catch { /* closed */ } } };
}

module.exports = { keyOf, load, close, isOpen, stats, lookup, BookPool, Missing, readJournal, journaled };
