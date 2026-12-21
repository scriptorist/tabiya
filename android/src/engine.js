// engine.js — UCI, a queue, a cache and a prefetch, in front of an engine this module
// does not own.
//
// ⚠️ NO ENGINE IS BUNDLED, on purpose: a user-installed Stockfish is stronger, and an
// embedded weaker one costs size and gives worse moves without the user knowing.
//
// So an engine arrives only through registerEngineTransport(), and a shell that
// registers none simply has no engine — which is the phone's permanent state. Android
// therefore ships NO Stockfish, NO engine settings and NO search: it reads the
// [%tab e …] measurements the desktop wrote into the PGN files (one point of truth).
//
// Everything below knows only UCI, never what is behind the Worker.

import { Chess } from 'chess.js';

// ⚠️ The engine VERSION is recorded. Stockfish 19 writes SF19, and PW.okStands
// knows SF19 is a newer Stockfish rather than a stranger — see the family rule there.
// This constant is the FALLBACK id for a transport that supplies none; a shell with a
// real binary reads the version out of it and registers its own token.
export const ENGINE_ID = 'SF18';

// Depth, not movetime: identical positions then always get identical verdicts.
// The best-move search on the card position is prefetched, so it can afford to be
// deeper than a fixed 12. The position AFTER the played move starts one ply
// further into the game, so depth-1 reaches the same horizon; it is also the one
// search the user actually waits on when their move was not the engine's.
//
// Settable (Settings → Engine, 12 to 20 in twos). Deeper is slower on one thread.
// The cache is keyed by depth as well as position, so switching back and forth reuses
// what each depth already found instead of throwing it away.
export const DEPTHS = [12, 14, 16, 18, 20];
export const DEFAULT_DEPTH = 14;

// ⚠️ The depth is a PER-SHELL setting, not one number for every device.
// A phone and a laptop are not making the same trade — 14 is a stop-and-think beat on
// one and a wasted wait on the other — and the settings file travels between them, so
// a single key would have each device dragging the other's answer around the folder.
//
// A shell that wants its own range says so by registering a profile BEFORE main.js
// runs, the same arrangement foldersync.registerBackend() and registerDeckAction() use,
// and for the same reason: a shared file that has to learn about every shell it might
// run in is a shared file on its way to being forked. Nothing registers one on Android
// or the web, so those keep `engineDepth` and this costs an object lookup.
const BUILT_IN_PROFILE = { key: 'engineDepth', depths: DEPTHS, fallback: DEFAULT_DEPTH };
let profile = BUILT_IN_PROFILE;

export function registerDepthProfile({ key, depths, fallback }){
  if(!key || !depths?.length || !depths.includes(fallback))
    throw new Error('depth profile needs a key and a fallback inside its own list');
  profile = { key, depths: [...depths], fallback };
  depth = fallback;
}

// The list to offer, the value to fall back to, and the settings key to read and write.
// Settings asks for all three rather than importing DEPTHS, so the screen shows the
// depths this device can actually use and saves them where only this kind of device
// looks.
export const depthChoices  = () => profile.depths;
export const defaultDepth  = () => profile.fallback;
export const depthSetting  = () => profile.key;

let depth = DEFAULT_DEPTH;

// A stored depth can fall outside the list — the desktop's list changes with the engine
// it is using, so a 26 chosen with one binary may not be on offer with another. The NEAREST depth is the honest answer there: it is the same request, met as
// closely as this engine can. Only a value that is not a number at all falls back.
export function setDepth(n){
  if(profile.depths.includes(n)){ depth = n; return; }
  if(!Number.isFinite(n)){ depth = profile.fallback; return; }
  depth = profile.depths.reduce((a, b) => Math.abs(b - n) < Math.abs(a - n) ? b : a,
                                profile.depths[0]);
}
export function getDepth(){ return depth; }
const afterDepth = (d = depth) => d - 1;

// Transposition table size for a registered engine whose spec names none. The desktop
// always names its own (drill-engine.js); this is only the fallback. Opening positions
// repeat constantly here (transpositions, retries, the prefetch handing its table
// straight to the search the user is waiting on), so even the fallback is not tiny.
const HASH_MB = 32;

// ---------- which Stockfish answers ----------
// Everything below talks UCI to a Worker. A desktop shell can hand it something else
// that speaks UCI — a real Stockfish process, through its own IPC — by registering a
// TRANSPORT: an object shaped like the half of Worker used here (postMessage, onmessage,
// onerror, terminate) and nothing more. That is the whole seam. This module still knows
// only UCI, and the shell still knows nothing about queues, caches or prefetching.
//
// ⚠️ `tag` is not decoration. It goes into the eval cache key, because two builds of the
// same Stockfish do NOT return the same number at the same depth — a small-net wasm and a
// native full-net build differ, and they differ most in exactly the positions worth
// arguing about. Serving one engine's stored answer as the other's would be a wrong
// number with a right-looking provenance, which is the failure this project keeps
// designing against.
//
// ⚠️ Every transport has a tag ('ext' unless the shell names its own). Never use '':
// keyOf leaves an empty tag out, so two engines without one would share keys.
// ⚠️ THERE IS NO BUILT-IN ENGINE (see the top of this file).
//
// `transport` therefore starts NULL and stays null until a shell registers one. Android
// registers none, so the phone has no engine at all — no toggle, no depth, no search —
// and reads the [%tab e …] measurements the desktop wrote instead. The desktop registers
// one only when Settings names a real Stockfish binary.
//
// Everything downstream asks hasEngine() or available(); nothing may assume a `transport`
// exists. Do not bundle an engine worker or its wasm.
let transport = null;

// Pass nothing to say this shell has no engine. Either way the engine in flight is torn
// down: a half-finished search belongs to the transport that started it, and its answer
// must not arrive as this one's.
export function registerEngineTransport(spec){
  const next = spec ? { tag: 'ext', hashMb: HASH_MB, threads: 1, id: ENGINE_ID, ...spec }
                    : null;
  if(next === transport ||
     (next && transport && next.create === transport.create && next.tag === transport.tag))
    return;
  transport = next;
  bootFailures = 0;                 // a new engine deserves its own three chances
  teardown('Engine changed.');
}

/** Is there an engine to ask at all? False on the phone, always. */
export const hasEngine = () => !!transport;

export const engineTag = () => transport?.tag ?? '';

// ⚠️ Which Stockfish is answering RIGHT NOW — use this, never ENGINE_ID, wherever a
// verdict is recorded or a recorded one is ranked. A shell that puts its own binary
// behind the transport seam supplies its own token with it, and the whole point of
// reading it here is that a Stockfish 19 process must not have its numbers filed under
// the fallback ENGINE_ID.
export const engineId = () => transport?.id ?? '';

let worker = null;
let readyP = null;
let bootFailures = 0;
const MAX_BOOT_FAILURES = 3;

// Why a timeout TERMINATES the worker:
//
// A search that times out and merely sends `stop` leaves the worker alive and, quite
// possibly, still searching. The next job would then post `position`/`go` into an engine
// that has not finished the previous one. UCI is a conversation: a `go` arriving
// mid-search is a protocol error, after which no `bestmove` comes back, every later
// search times out in turn, and one slow position kills the engine for the session.
//
// So a timeout TERMINATES the worker rather than trying to talk it down. A fresh
// one costs about a second to boot and is certain to be listening; a wedged one is
// certain not to be. Anything else that can leave the worker in an unknown state — an
// onerror, a boot that never reached `readyok` — goes through the same door.
//
// `generation` is what makes that safe: a message or a timer from a worker that has
// already been torn down belongs to a previous generation and is ignored, so a dying
// worker cannot resolve or reject a job that a new one has since taken over.
let generation = 0;
let abortRunning = null;          // rejects the search in flight, set by search()

function teardown(reason = 'Engine restarted.'){
  generation++;
  if(worker){ try { worker.terminate(); } catch { /* already gone */ } }
  worker = null;
  readyP = null;
  // Whatever search was in flight belonged to that worker and will never answer. Fail
  // it now rather than letting it sit out its own timeout: an engine that crashed at
  // second one should not cost the drill a minute of silence before it retries.
  const abort = abortRunning;
  abortRunning = null;
  if(abort) abort(new Error(reason));
}

function boot(){
  if(readyP) return readyP;
  if(!transport) return Promise.reject(new Error('No engine is configured.'));
  const gen = generation;
  readyP = new Promise((resolve, reject) => {
    let w;
    try { w = transport.create(); }
    catch(e){ reject(e); return; }

    const fail = msg => {
      if(gen !== generation) return;
      clearTimeout(t);
      try { w.terminate(); } catch { /* already gone */ }
      reject(new Error(msg));
    };
    const t = setTimeout(() => fail('Engine start timed out.'), 20000);
    w.onerror = e => fail(e.message || 'Engine failed to load.');
    w.onmessage = ev => {
      if(gen !== generation) return;
      const line = String(ev.data);
      if(line === 'uciok'){
        // Threads is only sent when there is more than one to ask for: a single-threaded
        // build caps at one, and an option set to the value it already has is a line of UCI
        // that can only go wrong.
        if(transport.threads > 1)
          w.postMessage('setoption name Threads value ' + transport.threads);
        w.postMessage('setoption name Hash value ' + transport.hashMb);
        w.postMessage('isready');
      }
      else if(line === 'readyok'){
        clearTimeout(t);
        worker = w;
        // From here on the worker is live, and anything that goes wrong with it is a
        // crash rather than a failed load: drop it so the next request boots a fresh
        // one instead of posting into a corpse.
        w.onerror = () => { if(gen === generation) teardown('Engine crashed.'); };
        bootFailures = 0;
        resolve(w);
      }
    };
    w.postMessage('uci');
  });
  // A rejected promise must not be cached, or one bad start would be permanent: clear
  // it so the next request tries again. Only if it is still THIS attempt's promise —
  // a teardown may already have replaced it, and nulling that would strand a live boot.
  const mine = readyP;
  mine.catch(() => { bootFailures++; if(readyP === mine) readyP = null; });
  return mine;
}

// info-line scores are from the SIDE TO MOVE's point of view. Mate is folded into a
// huge cp value so callers can compare moves with plain arithmetic; `mate` is kept
// for display.
function parseScore(line){
  const m = line.match(/score (cp|mate) (-?\d+)/);
  if(!m) return null;
  if(m[1] === 'cp') return { cp: Number(m[2]), mate: null };
  const n = Number(m[2]);
  return { cp: (n > 0 ? 1 : -1) * (100000 - Math.abs(n)), mate: n };
}

// ---------- cache ----------
// Keyed by position (plus the played move for after-searches). Opening positions
// repeat constantly — transpositions, retries, re-drills — so hits are the norm.
// Insertion-ordered Map as a cheap LRU: re-remembering moves a key to the back.
const cache = new Map();
const MAX_CACHE = 300;
// A prepared bookmark (below) can bring more answers than that (400 and more), and the cap
// would evict its ROOT before the screen asked for it, so that bookmark would search live.
// Priming raises the cap by what it put in; forgetSearches() lowers it again.
let cacheCap = MAX_CACHE;
// Depth is part of the key. Without it, lowering the depth setting would serve the
// deeper answers already cached (harmless), but RAISING it would serve the shallower
// ones forever (not harmless — the whole point of asking for more depth is a different
// answer). Keying by depth also means switching back reuses what that depth found.
//
// The leading version tag names the ruler: the day this app ships a different Stockfish —
// or changes how it asks the question — every remembered number becomes an answer to a
// question nobody asked. Bump `EVAL_V` then and those entries are simply never looked up.
export const EVAL_V = 'sf18.1';
// A ranked (MultiPV) search asks a different question from a plain one and gets a
// different answer, so it gets its own key; the plain key has no `k` part.
const keyOf = (fen, moves, d, k = 1, only = null) =>
  `${EVAL_V}${transport.tag ? '+' + transport.tag : ''} ` +
  `d${d}${k > 1 ? ` k${k}` : ''}${only ? ` s${only.join(',')}` : ''} ` +
  `${moves ? `${fen} m ${moves}` : fen}`;

function remember(key, val){
  if(cache.has(key)) cache.delete(key);
  cache.set(key, val);
  if(cache.size > cacheCap) cache.delete(cache.keys().next().value);
}

// ---------- no cache that outlives the session ----------
// ⚠️ Deliberate: no search result is kept across sessions (no IndexedDB cache).
// Analyzing a line should mean a fresh analysis of every move. The PGN markers are the only stored evaluations. The only
// cache is the in-memory LRU above, which lives for one screen at most: `forgetSearches()` empties it whenever an analysis screen opens.
export function forgetSearches(){ cache.clear(); cacheCap = MAX_CACHE; }

// ---------- prepared searches ----------
// Partly reverses the rule above ON PURPOSE: with many bookmarks, each taking minutes to
// analyze at depth 26, waiting live is too slow. The desktop searches a bookmark's Analyze
// screen ahead of time (its queue, its engine pool) and keeps the answers beside the
// bookmark. When that screen opens, right after forgetSearches(), the answers are put back
// here under the very keys the screen's own searches would use, so the screen runs
// unchanged and simply finds them. The difference from a silent cache: the screen and the
// card SAY the analysis was prepared, at which depth, and offer Re-analyze and Delete.
//
// ⚠️ `d` is the PREPARED depth, so a screen opened at another depth asks other keys and
// searches live. The transport tag goes in through keyOf too: the caller must only prime
// answers recorded with the engine now in use (engineTag()).
// The answers that came from a prepared analysis (the panel names them "Saved by the
// analysis"; an answer found earlier on this screen is not saved anywhere).
const primed = new WeakSet();
export const isPrimed = r => !!r && primed.has(r);
export function primeSearches(entries){
  if(!transport) return 0;
  let n = 0;
  cacheCap = MAX_CACHE + (entries || []).length;
  for(const e of entries || []){
    if(!e?.fen || !e.r) continue;
    remember(keyOf(e.fen, null, e.depth, e.k || 1, e.only || null), e.r);
    primed.add(e.r);
    n++;
  }
  return n;
}

/** How many lines `analyze()` ranks with for this many repertoire moves — exported so a
 *  caller that plans the same searches ahead of time asks the same question. */
export const rankK = n => RANK_K(n);

// How many searches this session actually ran (not answered from memory): a prepared
// Analyze screen should add none until the line leaves what was prepared.
let searchesRun = 0;
export const searchCount = () => searchesRun;

async function lookup(key){
  return cache.get(key);
}

// ---------- the queue ----------
// jobs: { key, fen, moves, depth, urgent, stopRequested, promise, resolve }
let pending = [];
let running = null;

// An urgent search must not sit behind a half-done prefetch: `stop` makes the
// current search return its bestmove immediately. The partial result is DISCARDED,
// never cached — a depth-6 eval remembered as if it were depth-14 would poison every
// later comparison. The prefetched position is simply asked for again next time.
function preempt(){
  if(running && !running.urgent && !running.stopRequested && worker){
    running.stopRequested = true;
    worker.postMessage('stop');
  }
}

// Give up on searches nobody is waiting for any more — the compare screen left
// mid-search above all. The running search is stopped (its partial result discarded,
// exactly as in preempt) and anything still queued resolves null, which every caller
// already handles as "no answer, ask again". Without this, backing out of a comparison
// would leave the engine chewing for another minute and a half, with the drill's next
// verdict queued behind it.
export function abandonSearches(){
  const dropped = pending;
  pending = [];
  for(const j of dropped) j.resolve(null);
  if(running && worker && !running.stopRequested){
    running.stopRequested = true;
    worker.postMessage('stop');
  }
}

// The same search may already be queued or running; share it rather than re-searching.
// If it is RUNNING as a prefetch, upgrading it to urgent just lets it finish (it is
// already doing exactly the work the caller wants).
function joinExisting(key, urgent){
  const dup = running?.key === key ? running : pending.find(j => j.key === key);
  if(!dup) return null;
  // The search started for the live panel IS the one the screen wants now: it goes
  // on, as the screen's own, and nothing stops it any more.
  if(dup.background) dup.background = false;
  if(urgent && !dup.urgent){
    dup.urgent = true;
    if(dup !== running){
      pending.splice(pending.indexOf(dup), 1);
      pending.unshift(dup);
      preempt();
    }
  }
  return dup.promise;
}

// `needPv`: some entries carry no principal variation — the drill never needs one. A
// caller that does (the compare screen) treats such a hit as a miss and re-searches;
// the fresh result overwrites the old entry, so the same position is only ever
// upgraded once. Bumping EVAL_V instead would throw away every eval already paid for.
const usable = (r, needPv) => r && !(needPv && !r.pv);

// `cacheOnly` is the whole "show the eval even with Stockfish switched off" feature:
// answer from memory (this session only), and otherwise say nothing.
// It never boots the worker, never queues, and never joins a running job — a search
// somebody else started is still a search, and the promise of the switch is a drill
// that does not wake the engine at all.
async function request(fen, moves, d, { urgent = false, needPv = false,
                                        multipv = 1, only = null,
                                        cacheOnly = false } = {}){
  const key = keyOf(fen, moves, d, multipv, only);

  const hit = cache.get(key);
  if(usable(hit, needPv)) return hit;
  if(cacheOnly){
    const kept = await lookup(key);
    return usable(kept, needPv) ? kept : null;
  }
  // A queued or running job is a FRESH search and will carry its pv, so a joiner
  // that needs one can join it like anyone else.
  const joined = joinExisting(key, urgent);
  if(joined) return joined;

  // Everything above is re-checked after the lookup: awaiting yields, and another
  // card's prefetch may have claimed this very key in the meantime.
  const stored = await lookup(key);
  if(usable(stored, needPv)) return stored;
  const hit2 = cache.get(key);
  if(usable(hit2, needPv)) return hit2;
  const joined2 = joinExisting(key, urgent);
  if(joined2) return joined2;

  const job = { key, fen, moves, depth: d, urgent, multipv, only,
                stopRequested: false, tries: 0 };
  job.promise = new Promise(res => { job.resolve = res; });
  dropBackground();                   // the screen's own question comes first
  if(urgent){ pending.unshift(job); preempt(); }
  else pending.push(job);
  pump();
  return job.promise;
}

function pump(){
  if(running || !pending.length) return;
  const job = running = pending.shift();
  lastProgress = null;
  searchesRun++;
  (async () => {
    try {
      await boot();
      const r = await search(job);
      if(job.stopRequested){
        job.resolve(null);              // partial — see preempt()
      } else {
        remember(job.key, r);
        job.resolve(r);
      }
    } catch(e){
      console.warn('engine:', e.message || e);
      // A search that failed took the worker down with it (see teardown). Give the
      // job exactly one more go on the fresh worker: the common cause is one position
      // the previous worker choked on, and the retry is what turns "the engine stopped
      // working" into a pause. A second failure resolves null — a missing verdict is a
      // quiet drill, an infinite retry is a hung one.
      if(++job.tries < 2 && bootFailures < MAX_BOOT_FAILURES){
        job.stopRequested = false;
        pending.unshift(job);
      } else {
        job.resolve(null);
      }
    }
    running = null;
    pump();
    if(!running) emitProgress({ idle: true });
  })();
}

// ⚠️ SILENCE, not total time: the timer starts again on every line the engine prints.
// And a native Stockfish (the desktop's, at full strength) is pinged with `isready`
// every 30 s while it searches — UCI makes it answer at once even mid-search — because
// Stockfish 19 can print NOTHING for minutes in a hard position (189 s measured between
// depth 20 and 21 in one French Defense middlegame). So a
// long search is never cut; only an engine that no longer answers is.
// Generous, and scaled to the depth asked for: this is a wedge detector, not a
// patience limit. One thread at depth 20 can legitimately think for a long time in a
// sharp middlegame, and cutting a search that was going to finish would cost a verdict
// for no reason. What it must catch is an engine that will never answer at all.
const timeoutFor = d => 15000 + 10000 * Math.max(0, d - 11);

function search(job){
  return new Promise((resolve, reject) => {
    const gen = generation;
    const w = worker;
    let last = null;
    let t;
    const arm = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        // Do not try to talk it down — see the note on teardown. The worker goes, and
        // teardown rejects this promise on the way out.
        teardown(`Engine search went silent at depth ${job.depth}.`);
      }, timeoutFor(job.depth));
    };
    arm();
    const ping = transport ? setInterval(() => { try { w.postMessage('isready'); } catch { /* teardown reports it */ } }, 30000) : null;
    abortRunning = err => { clearTimeout(t); clearInterval(ping); reject(err); };
    // One entry per MultiPV slot, each holding the deepest complete line seen for it.
    // A plain search is just the k = 1 case of the same bookkeeping.
    const slots = new Map();
    w.onmessage = ev => {
      if(gen !== generation) return;    // a previous worker's dying words
      arm();
      const line = String(ev.data);
      if(line.startsWith('info ') && line.includes(' pv ')){
        // Aspiration-window lines carry a bound, not a score: "at least this" and "at
        // most this" are not numbers to put on a card, and with MultiPV one of them can
        // be the last thing said about a slot before the search ends.
        if(/ (lowerbound|upperbound)\b/.test(line)) return;
        const score = parseScore(line);
        // The whole pv is kept, not just its head: the compare screen shows
        // the line the eval is FOR, and it is sitting in the same info string anyway.
        // ~20 UCI moves per entry is noise next to the FENs already in the keys.
        if(score){
          const pv = line.match(/ pv (.+)$/)?.[1];
          const idx = Number(line.match(/ multipv (\d+)/)?.[1] || 1);
          const d = Number(line.match(/^info depth (\d+)/)?.[1] || 0);
          const entry = { ...score, depth: d, best: pv ? pv.split(' ')[0] : null,
                          pv: pv ? pv.split(' ') : [] };
          slots.set(idx, entry);
          if(idx === 1) last = entry;
          if(listeners.size) progressOf(job, slots, line);
        }
      } else if(line.startsWith('bestmove')){
        if(listeners.size) emitProgress({ ...progressOf(job, slots, null, false), done: !job.stopRequested });
        clearTimeout(t);
        clearInterval(ping);
        abortRunning = null;
        w.onmessage = null;
        const best = line.split(' ')[1];
        // Only the last iteration counts: earlier ones are a different, shallower
        // ruler, and a slot left behind at depth 12 must not be compared with one at 14.
        const deepest = Math.max(0, ...[...slots.values()].map(e => e.depth));
        const lines = [...slots.entries()].sort((a, b) => a[0] - b[0])
          .map(([, e]) => e).filter(e => e.depth === deepest && e.best)
          // No pv per line: only the compare screen wants one, and it does its own
          // search. Five 20-move variations per position, cached, is weight
          // for nothing.
          .map(e => ({ uci: e.best, cp: e.cp, mate: e.mate }));
        // "(none)" after a played move: that move ended the game (mate/stalemate).
        resolve(last ? { ...last, best: best !== '(none)' ? best : last.best, lines }
                     : { cp: 0, mate: (job.moves && best === '(none)') ? 0 : null,
                         best: best !== '(none)' ? best : null, lines: [] });
      }
    };
    // MultiPV is a persistent option, so it is set on every search rather than only
    // when it changes: one ranked search would otherwise leave the next plain one
    // answering a question nobody asked.
    w.postMessage('setoption name MultiPV value ' + (job.multipv || 1));
    w.postMessage('position fen ' + job.fen + (job.moves ? ' moves ' + job.moves : ''));
    w.postMessage('go depth ' + job.depth +
                  (job.only ? ' searchmoves ' + job.only.join(' ') : ''));
  });
}

// ---------- what Stockfish is doing, live ----------
// The search progress, as other chess apps show it. Every search reports as it goes: the depth reached and the depth asked, speed, time,
// and its lines so far (each MultiPV slot's deepest line, with its whole pv). Display only:
// nothing here changes what is searched, kept or cached, and a listener that throws is ignored.
const listeners = new Set();
let lastProgress = null;
/** `fn(p)`: p = { fen, target, k, depth, seldepth, nodes, nps, ms, lines: [{ cp, mate, depth,
 *  pv: [uci…] }], background, done } while a search runs; { idle: true } when the engine has
 *  nothing left to do. Returns the unsubscribe. */
export function onProgress(fn){
  listeners.add(fn);
  return () => listeners.delete(fn);
}
/** The last report, so a panel drawn mid-search starts with what is known. */
export const currentProgress = () => (running ? lastProgress : null);
let progressTimer = null, progressDue = null;
function emitProgress(p){
  lastProgress = p.idle ? null : p;
  // At most ~6 draws a second: Stockfish prints dozens of lines a second at low depth.
  if(p.idle || p.done != null){ clearTimeout(progressTimer); progressTimer = null; progressDue = null; send(p); return; }
  progressDue = p;
  if(!progressTimer) progressTimer = setTimeout(() => { progressTimer = null; const q = progressDue; progressDue = null; if(q) send(q); }, 160);
}
function send(p){ for(const fn of listeners){ try { fn(p); } catch { /* display only */ } } }
const num = (line, word) => { const m = line && line.match(new RegExp(` ${word} (\\d+)`)); return m ? Number(m[1]) : null; };
function progressOf(job, slots, line, emit = true){
  const fen = job.moves ? fenAfterMoves(job.fen, job.moves) : job.fen;
  const deepest = Math.max(0, ...[...slots.values()].map(e => e.depth));
  const prev = lastProgress && lastProgress.job === job ? lastProgress : null;
  const p = { job, fen, target: job.depth, k: job.multipv || 1, depth: deepest,
              seldepth: num(line, 'seldepth') ?? prev?.seldepth ?? null,
              nodes: num(line, 'nodes') ?? prev?.nodes ?? null,
              nps: num(line, 'nps') ?? prev?.nps ?? null,
              ms: num(line, 'time') ?? prev?.ms ?? null,
              lines: [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e)
                       .filter(e => e.pv?.length),
              only: job.only || null,
              background: !!job.background };
  if(emit) emitProgress(p);
  return p;
}
// The position a search with `moves` is about (analyzeMove asks "position fen X moves m").
function fenAfterMoves(fen, moves){
  try {
    const c = new Chess(fen);
    for(const u of moves.split(' ')) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
    return c.fen();
  } catch { return fen; }
}

// A search of the position on the board when the engine has nothing else to do. Without it,
// the badge over the board would only show what the screen's own searches had found, and a
// screen waiting for the USER (the end of a line: "continue it, or end it here") would leave
// it spinning forever, as if Stockfish were broken. Rules:
//  • only when nothing is running or queued; a search started by anyone else stops it
//    (its partial result discarded, as any stopped search) — the screen never waits on it;
//  • the caller asks the screen's NEXT question (same k, same depth), so when the screen asks
//    it, it joins this search instead of starting over (joinExisting);
//  • a finished one is remembered like any search.
export function searchWhenIdle(fen, k = 1){
  if(!transport || !fen) return null;
  const d = depth;
  const key = keyOf(fen, null, d, k, null);
  const hit = cache.get(key);
  if(hit) return Promise.resolve(hit);
  if(running?.key === key || pending.some(j => j.key === key)) return (running?.key === key ? running : pending.find(j => j.key === key)).promise;
  if(running && !running.background) return null;
  if(pending.some(j => !j.background)) return null;
  dropBackground();
  const job = { key, fen, moves: null, depth: d, urgent: false, multipv: k, only: null,
                stopRequested: false, tries: 1, background: true };
  job.promise = new Promise(res => { job.resolve = res; });
  pending.push(job);
  pump();
  return job.promise;
}
/** What memory already holds for `fen` at the current depth (a prepared answer, or one found
 *  earlier on this screen), without searching: the panel's "saved" view with Stockfish off. */
export function peekSearch(fen, k = 1){
  if(!transport || !fen) return null;
  return cache.get(keyOf(fen, null, depth, k, null)) || null;
}
/** Stops the live-panel search, if one is running or waiting (another position on the board). */
export function stopIdleSearch(){ dropBackground(); }
function dropBackground(){
  for(const j of pending.filter(j => j.background)){ pending.splice(pending.indexOf(j), 1); j.resolve(null); }
  if(running?.background && !running.stopRequested && worker){
    running.stopRequested = true;
    worker.postMessage('stop');
  }
}

// ---------- public API ----------
// False only after the engine has failed to start several times running. A single bad
// start is not a verdict — the WebView can be short of memory for a moment — and a
// permanent `failed` flag would let one unlucky launch cost the engine for the session.
export function available(){ return !!transport && bootFailures < MAX_BOOT_FAILURES; }

// Warm the cache for a card about to be drilled: the position itself, and the
// after-positions of the moves the repertoire expects — unless an expected move IS
// the engine's best, in which case its verdict needs no second search at all.
// Everything here is low priority; an urgent request preempts it mid-search.
export function prefetchCard(fen, expectedUcis = []){
  if(!available() || !fen) return;
  const d = depth;                     // pinned: the setting can change mid-prefetch
  const need = [...new Set(expectedUcis.filter(Boolean))];
  request(fen, null, d, { multipv: RANK_K(need.length) }).then(r => {  // async: may answer from memory
    if(!r?.lines?.length) return;
    // The whole card usually comes out of that one search. Only when a repertoire move
    // ranks outside it is a second one needed, and prefetching it here is what keeps
    // that off the path the user waits on.
    const missing = need.filter(u => !lineFor(r, u));
    if(!missing.length) return;
    const only = [...new Set([r.lines[0].uci, ...need])];
    request(fen, null, d, { multipv: only.length, only });
  });
}

// The top `k` moves at a position, ranked by ONE MultiPV search — the whole question
// a line-building screen asks, and the one question `analyze()` cannot answer. That one is
// built around a move that was PLAYED and a repertoire to compare it with; here there
// is neither, because the line does not exist yet. This is the shape the drill's
// prefetch already uses, exposed.
//
// Values are RAW — centipawns from the side to move, exactly as Stockfish said them.
// The caller knows whose turn it is (it alternates on this screen, which is the point)
// and hands that color to formatEval, which flips once. Flipping here as well is how
// a Black suggestion ends up wearing White's sign.
//
// Returns [] rather than null when there is no engine or the search was preempted: an
// empty list of candidates is the same instruction to the caller as no engine at all,
// which is "offer nothing and say why".
// `urgent: false`: behind every search already asked for, as the move list's gap fill.
export async function topMoves(fen, k = 2, { depth: d = depth, cacheOnly = false, urgent = true } = {}){
  if(!available()) return [];
  const r = await request(fen, null, d, { urgent, multipv: Math.max(1, k), cacheOnly });
  return (r?.lines || []).slice(0, k);
}

// The compare screen's depth. Not pinned to the top of the range (a decision made once
// and written into the PGN deserves the deepest answer going): that would ignore what
// depth 20 costs on a phone: two searches, one thread, a 105-second
// timeout each, and nothing on screen until both land. The setting is where the user
// has already said how long they are willing to wait, so it governs here too — and
// since every marker records the depth its decision was taken at, a repertoire settled
// at mixed depths still says so on its face.
export const compareDepth = () => depth;

// One candidate line, analyzed for the compare screen: the position AFTER `uci`,
// searched at `d`, with the principal variation kept. Values are flipped to the
// PLAYER's point of view (the side to move in `fen`). Returns null when the engine
// is unavailable or the search was preempted — the caller asks again, it never
// invents a number.
export async function analyzeMove(fen, uci, d = depth, { cacheOnly = false } = {}){
  const r = await request(fen, uci, d, { urgent: true, needPv: true, cacheOnly });
  if(!r) return null;
  return { uci, cp: -r.cp, mate: r.mate === null ? null : -r.mate, pv: r.pv || [] };
}

// Score one candidate move in `beforeFen`, from the PLAYER's point of view, by
// searching the position after it. This is only the LAST RESORT — the card gets its
// numbers from one ranked search of the position itself (see analyze), and this runs
// when that search could not be had at all.
//
// Why it is not the main road: it is a fair method applied to every move equally, but
// it is not the method the ROOT search used to rank them. A root search proves its own
// move exact and refutes the others with reduced, null-window searches, so re-searching
// a rejected move on its own is systematically kind to it. The engine's choice could
// then print BELOW the repertoire move it had just beaten.
//
// The position AFTER the move; negate to flip back to the player.
// `position fen X moves Y` keeps castling/ep bookkeeping with the engine.
async function scoreMove(beforeFen, before, uci, cacheOnly = false, d = depth){
  if(!uci) return null;
  const after = await request(beforeFen, uci, afterDepth(d), { urgent: true, cacheOnly });
  if(!after) return null;
  return { uci, cp: -after.cp, mate: after.mate === null ? null : -after.mate };
}

// ---------- one search, one ranking ----------
// How many lines the ranked search asks for. The engine's own choice, every move the
// card has to show, and a little room so the repertoire's move is usually in the list
// without a second search. Wider costs real time on one thread — measured at depth 14,
// k=3 is about twice a plain search and k=5 about four times — so it is sized to the
// card, not set high and forgotten.
// Sized from the REPERTOIRE's moves alone — never from what was played. The prefetch
// runs before the answer exists, and a k it cannot predict would key a different
// search from the one the verdict then asks for: every card would be waited on twice.
const RANK_K = expectedCount => Math.min(5, Math.max(3, expectedCount + 2));

// The card position, searched once, with the top lines ranked BY THAT SEARCH.
// `only` restricts the root to named moves (see analyze) — everything else is the
// same search.
function ranked(fen, k, only, urgent, cacheOnly, d = depth){
  return request(fen, null, d, { urgent, multipv: k, only, cacheOnly });
}

const lineFor = (r, uci) => r?.lines?.find(l => l.uci === uci) || null;

// Everything the drill needs to lay the candidate moves out side by side:
//
//   beforeFen    — the card position (player to move)
//   playedUci    — what was actually played
//   expectedUcis — the repertoire's answer(s) for this position
//
// Returns null when the engine is unavailable (never throws at the caller), else
//   { best, played, expected: [...], topExpected, lossCp }
// where every entry is { uci, cp, mate } from the PLAYER's point of view, `best` is
// the engine's own choice, `topExpected` is the repertoire move the engine likes
// most, and `lossCp` is how much the repertoire gives up against the engine.
//
// Searches are shared and cached, so the common case — the played move IS the
// repertoire move and the repertoire move IS the engine's — costs ONE search, and
// that one was prefetched while the card was being read.
// `cacheOnly` asks the same question of the eval store alone. Everything below is
// unchanged by it — the searches simply come back null where nothing was stored, and
// every step already handles a search it could not have. So a position analyzed once,
// at this depth, reads back identically with Stockfish switched off; a position never
// analyzed returns null, and the card falls back to listing the moves with no numbers.
//
// `depth` overrides the drill's setting for one call, and `strict` turns off the
// last-resort scoreMove below. Both exist for the desktop's deck analysis, which
// searches deeper than any drill and writes what it finds into the PGN: a number off
// the wrong ruler is worth having on a card, which the reader can weigh, and is not
// worth having in a marker, which outlives the reason it was written. Under `strict` a
// move the ranked search never returned is simply absent from the result — unscored,
// which is not the same as refuted, and the caller must not treat it as one.
export async function analyze(beforeFen, playedUci, expectedUcis = [],
                              { cacheOnly = false, depth: d = depth,
                                strict = false } = {}){
  const want = [...new Set(expectedUcis.filter(Boolean))];         // the repertoire's
  const need = [...new Set([playedUci, ...want].filter(Boolean))]; // …plus what was played

  // ONE search decides both things: which move Stockfish plays, and what every move on
  // the card is worth. Taking every number off the same ruler is not enough if the
  // CHOICE comes from somewhere else: the two then disagree in public: a root search proves its own move exact and refutes the rest with reduced,
  // null-window searches, so re-searching a rejected move on its own is systematically
  // GENEROUS to it. That is how the engine's choice could end up printed below
  // the repertoire move it had just beaten. MultiPV searches each line properly inside one
  // search, so the ranking and the numbers cannot contradict each other.
  let r = await ranked(beforeFen, RANK_K(want.length), null, true, cacheOnly, d);
  if(!r || !r.lines?.length) return null;

  // A move the card must show can still fall outside the list. Then the ranking is
  // asked again over exactly the moves in play — the engine's own pick included, so it
  // is still being compared, not assumed — and that second search becomes the one
  // ruler for the whole card.
  const missing = need.filter(u => !lineFor(r, u));
  // The runner-up, for the marker's `= Nf6 +0.3` tail. Only from the UNRESTRICTED
  // ranking: a search restricted to the moves on the card names whatever else happens to
  // be on it — often the blunder just played — and that is not Stockfish's second choice.
  const second = !missing.length && r.lines[1] ? r.lines[1] : null;
  if(missing.length){
    const only = [...new Set([r.lines[0].uci, ...need])];
    const r2 = await ranked(beforeFen, only.length, only, true, cacheOnly, d);
    if(r2 && r2.lines?.length) r = r2;
  }

  const best = lineFor(r, r.lines[0].uci);
  // Only if the second search could not be had: a number off the wrong ruler beats no
  // number at all, and the card still says something true about the move.
  const fallback = async uci => lineFor(r, uci)
    || (strict ? null : await scoreMove(beforeFen, r, uci, cacheOnly, d));
  const played = playedUci ? await fallback(playedUci) : null;

  const expected = [];
  for(const uci of expectedUcis){
    const s = uci === playedUci ? played : await fallback(uci);
    if(s) expected.push(s);
  }

  // The repertoire's best shot at this position: what the blue "engine prefers" row
  // has to beat before it is worth showing at all.
  const topExpected = expected.reduce((a, b) => (a === null || b.cp > a.cp ? b : a), null);

  // Signed, so the card can tell the two ways of not being better apart: level, and
  // actually behind. `lossCp` stays floored at zero — it is what the
  // bookmark and omission records are written from, and "gives up −0.2 pawns" is not
  // a sentence.
  const deltaCp = topExpected ? best.cp - topExpected.cp : 0;

  return {
    best, played, expected, topExpected, deltaCp, second,
    lossCp: Math.max(0, deltaCp)
  };
}

// Which way the engine's own move really comes out against the repertoire's best —
// and judged on the numbers as they are PRINTED, not the centipawns behind them.
//
// Two searches, two answers. The root search says which move Stockfish plays; every
// number on the card may come from a separate full search of the position AFTER a move
// (the last-resort scoreMove). Those can disagree — the root reduces and prunes the moves it
// is not following, so a move it undervalued can come back ahead when searched on its
// own. When it does, a card still calling the root's move "Stockfish's choice" beside
// a repertoire move scoring higher would read as the engine recommending a worse move. The isolated search is the more trustworthy of the two, so it decides,
// and the card says which way it went.
//
// Printed, because a note is a claim about what is on screen: 3 centipawns apart is
// two identical numbers, and neither move can be said to be ahead of the other there.
// (The same lesson from both sides: rounding noise must not be sold as a loss, nor as
// a preference.)
export function bestStanding(a, color){
  if(!a || !a.topExpected || !a.best) return 'level';
  const shown = s => formatEval(s.cp, s.mate, color);
  if(shown(a.best) === shown(a.topExpected)) return 'level';
  return a.deltaCp > 0 ? 'ahead' : a.deltaCp < 0 ? 'behind' : 'level';
}

// The same question asked of the move you PLAYED, against the repertoire's best. Same
// ruler and the same printing rule as bestStanding: the numbers as the card SHOWS
// them, because the offer under the board is a claim about what is on screen, and
// three centipawns apart is twice the same number.
//
// It is the whole trigger for bookmarking your own move. Null when there is nothing to
// compare — engine unavailable, or a correct answer, where the move played IS the line.
export function playedStanding(a, color){
  if(!a || !a.topExpected || !a.played) return null;
  const shown = s => formatEval(s.cp, s.mate, color);
  if(shown(a.played) === shown(a.topExpected)) return 'level';
  return a.played.cp > a.topExpected.cp ? 'ahead' : 'behind';
}

// Dev-only, stripped from release builds along with the rest of the test scaffolding:
// pull the worker out from under whatever is running, exactly as a crash or a timeout
// does. The recovery path is the one thing here that cannot be proved by waiting for a
// real failure — a timeout at depth 20 is nearly two minutes.
export const __crash = import.meta.env.DEV
  ? (reason = 'Engine crashed (test).') => teardown(reason)
  : null;

// Display helper: "+0.4", "−1.2", "M3". White-positive, the convention every chess
// player already reads. Takes PLAYER-relative values (verdict's output) plus the
// player's color, and flips once.
export function formatEval(cp, mate, color){
  const sign = color === 'w' ? 1 : -1;
  if(mate !== null && mate !== undefined){
    const m = mate * sign;
    return m === 0 ? '#' : (m > 0 ? `M${m}` : `−M${-m}`);
  }
  const pawns = (cp * sign) / 100;
  if(Math.abs(pawns) >= 900) return pawns > 0 ? '+M' : '−M';   // folded mate score
  // HUNDREDTHS, deliberately: with one decimal, moves 3 centipawns apart printed as equal
  // and several moves often shared one eval (bestStanding still compares the PRINTED
  // numbers, so "level" means equal to the centipawn). This one function writes every
  // number on screen AND the text of every [%tab] marker, so the files get hundredths;
  // older markers keep their one decimal (deliberately no rewrite pass), and every
  // reader parses either.
  const s = Math.abs(pawns).toFixed(2);
  return pawns >= 0.005 ? `+${s}` : pawns <= -0.005 ? `−${s}` : '0.00';
}
