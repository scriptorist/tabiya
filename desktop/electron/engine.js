// Native UCI engines, for the analysis the phone cannot do.
//
// ⚠️ STOCKFISH ONLY, by design. That is not a limitation of this file — it speaks plain
// UCI — but of what is allowed to write a marker: PW.okStands lets only the same engine
// supersede a validation, and ranking two DIFFERENT engines is a design question
// deliberately left unanswered. So probe() below refuses a binary that is not Stockfish rather than
// letting a Reckless verdict quietly claim to be one.
//
// ⚠️ It also reads WHICH Stockfish: never a fixed token, or a v19 number filed under
// SF18 is a wrong number with the right provenance. Versions rank against each other (the newer wins at equal depth) —
// that is PW.okStands's job, and it only works if the token is honest.
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

// Syzygy endgame tablebases: SYZYGY_PATH, else a folder named "Syzygy"
// beside the engine's own folder (…/Stockfish/stockfish → …/Syzygy), used only if it
// holds .rtbw tables. None found: Stockfish without tablebases. Sent right after every `uci`
// (Engine.send), so every pool slot, probe, speed test and drill engine gets it.
const syzygyCache = new Map();
function syzygyDir(enginePath){
  if(syzygyCache.has(enginePath)) return syzygyCache.get(enginePath);
  let found = '';
  for(const d of [process.env.SYZYGY_PATH, enginePath && path.join(path.dirname(path.dirname(enginePath)), 'Syzygy')]){
    try { if(d && fs.readdirSync(d).some(f => f.endsWith('.rtbw'))){ found = d; break; } } catch { /* not there */ }
  }
  syzygyCache.set(enginePath, found);
  return found;
}
function withSyzygy(cmds, enginePath){
  const dir = cmds.includes('uci') ? syzygyDir(enginePath) : '';
  return dir ? cmds.flatMap(c => c === 'uci' ? [c, `setoption name SyzygyPath value ${dir}`] : [c]) : cmds;
}

// One long-lived process per pool slot. Spawning is not free — the NNUE net has to be
// read and laid out — and a deck is hundreds of searches, so the cost is paid once.
class Engine {
  constructor(path){
    this.path = path;
    this.proc = spawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.buf = '';
    this.listeners = new Set();
    this.proc.stdout.on('data', d => {
      this.buf += d.toString('utf8');
      let i;
      while((i = this.buf.indexOf('\n')) >= 0){
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        for(const fn of [...this.listeners]) fn(line);
      }
    });
    this.dead = new Promise(res => this.proc.on('exit', res));
    // ⚠️ A binary that will not start must not be waited out. Without this, probing a
    // path that does not exist would sit on until()'s 20-second timeout with "Checking…" on
    // screen — a spawn error and a hung engine would look identical, and only one of them
    // is worth waiting for. Every until() races this, so a dead process fails at once.
    this.failure = new Promise((_, rej) => {
      this.proc.on('error', e => { this.broken = true;
        rej(new Error(`could not run ${path}: ${e.message}`)); });
      this.proc.on('exit', (code, sig) => { this.broken = true;
        rej(new Error(`the engine exited (${sig || 'code ' + code})`)); });
    });
    this.failure.catch(() => { /* a normal quit() rejects this too; nobody need care */ });
    // ⚠️ A binary that exits at once (not an engine at all) closes the pipe, and the next
    // write raises EPIPE on stdin. Unheard, that error would crash the whole app when Settings
    // probes such a file; `failure` above already reports the exit, so it is dropped here.
    this.proc.stdin.on('error', () => { this.broken = true; });
  }

  // ⚠️ Commands go out in ONE write, newline-separated. Dribbling them out one write at
  // a time is how UCI sessions have silently hung before, and it costs nothing to avoid.
  // ⚠️ One command per line, and never a line break inside one: a value that carried a
  // newline (a depth sent as "12\nsetoption name Debug Log File value …") would become a
  // second command, and Stockfish's Debug Log File overwrites any file it is given.
  send(...cmds){
    for(const c of cmds)
      if(typeof c !== 'string' || /[\r\n\0]/.test(c)) throw new Error('refused an engine command with a line break in it');
    this.proc.stdin.write(withSyzygy(cmds, this.path).join('\n') + '\n');
  }

  // Resolve when `test` returns truthy for a line. Every UCI exchange is this shape.
  until(test, timeoutMs = 120000){
    return Promise.race([this.failure, this.untilOnly(test, timeoutMs)]);
  }

  untilOnly(test, timeoutMs){
    return new Promise((res, rej) => {
      const lines = [];
      const done = v => { this.listeners.delete(fn); clearTimeout(t); res(v); };
      const fn = line => { lines.push(line); const v = test(line, lines); if(v) done(v); };
      const t = setTimeout(() => {
        this.listeners.delete(fn);
        rej(new Error(`engine did not answer in ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.listeners.add(fn);
    });
  }

  // Like until(), but with no time limit at all: the engine only has to stay ALIVE. Every
  // `pingMs` it is sent `isready`, which UCI requires an engine to answer even in the
  // middle of a search (measured on Stockfish 19: readyok in under 10 ms with
  // four threads searching). No readyok within `graceMs` means the process has hung.
  //
  // ⚠️ Not a silence timer: a searching Stockfish can print nothing for minutes (189 s
  // between depth 20 and 21 in one French line), so a silence guard kills working searches.
  untilAlive(test, { pingMs = 60000, graceMs = 120000 } = {}){
    return Promise.race([this.failure, new Promise((res, rej) => {
      const lines = [];
      let waitingSince = null;
      const done = (fn2, v) => { clearInterval(tick); this.listeners.delete(fn); fn2(v); };
      const fn = line => {
        if(line === 'readyok'){ waitingSince = null; return; }
        lines.push(line);
        const v = test(line, lines);
        if(v) done(res, v);
      };
      const tick = setInterval(() => {
        if(waitingSince !== null && Date.now() - waitingSince > graceMs)
          return done(rej, new Error(`the engine stopped answering (no reply to isready in ${graceMs / 1000}s)`));
        if(waitingSince === null){ waitingSince = Date.now(); try { this.send('isready'); } catch { /* exit reports it */ } }
      }, pingMs);
      this.listeners.add(fn);
    })]);
  }

  async ready(){ this.send('isready'); await this.until(l => l === 'readyok', 30000); }

  quit(){ try { this.send('quit'); } catch { /* already gone */ } this.proc.kill(); }
}

// The token a verdict from this binary is recorded under: the MAJOR version and nothing
// else. "Stockfish 19" and "Stockfish 19.1" are both SF19, the same way a wasm
// and a native AVX2 build of Stockfish 18 are both SF18 — the token names a version,
// not a build, because a token per build would make every desktop verdict "a different
// engine" and unable to supersede anything.
const idFrom = name => {
  const m = /stockfish\s+v?(\d+)/i.exec(name || '');
  return m ? 'SF' + m[1] : null;
};

// What is this binary? Also the gate, twice over: a non-Stockfish engine is refused here
// rather than allowed to produce verdicts recorded as Stockfish's, and so is a Stockfish
// whose version cannot be read — a dev build calls itself "Stockfish dev-20260905", and
// there is no honest token for that. Refusing is the conservative answer: nothing lands
// in a PGN under a name that is a guess.
async function probe(path){
  const e = new Engine(path);
  try {
    e.send('uci');
    const lines = await e.until((l, all) => l === 'uciok' && all, 20000).catch(err => {
      // A file that runs but quits at once is not a chess engine; say so, not "exited (code 0)".
      if(/the engine exited/.test(err.message)) throw new Error('it closed at once, so it is not a chess engine');
      throw err;
    });
    const name = lines.find(l => l.startsWith('id name '))?.slice(8).trim() || '';
    const maxThreads = Number(lines.find(l => l.includes('option name Threads'))
                                   ?.match(/max (\d+)/)?.[1] || 1);
    const isStockfish = /stockfish/i.test(name);
    const id = isStockfish ? idFrom(name) : null;
    const why = !isStockfish
      ? `"${name || 'that binary'}" is not Stockfish. Tabiya records every verdict under `
        + `the engine's own name, and a different engine's numbers must never be filed `
        + `under Stockfish's — so only Stockfish can be used here for now.`
      : !id
        ? `"${name}" is Stockfish, but Tabiya cannot tell which version from that name — `
          + `so it has no honest name to record its verdicts under. A numbered release `
          + `(Stockfish 18, Stockfish 19…) works; a dev build does not.`
        : null;
    return { ok: !!id, name, id, maxThreads, why };
  } finally { e.quit(); }
}

// One position. Returns { lines: [{ uci, cp, mate, pv }], depth } with `lines` ordered
// best-first and scores SIDE-TO-MOVE relative, exactly as UCI gives them — converting
// here would put the sign trap in two places instead of one. The renderer converts with
// the app's own E.formatEval, so a marker written from the desktop reads identically to
// one the phone would have written.
//
// ⚠️ A stopped search is never passed off as a full one. That is the project's oldest
// engine rule: a partial-depth number filed under the requested depth poisons a cache,
// and in a PGN marker it would poison the repertoire. Only lines that reached the
// requested depth come back.
//
// ⚠️ NO ucinewgame here, deliberately: the rule is the best result, always. The engine
// keeps its hash from one position to the next, so a deck's search builds on what it
// learned in the neighboring positions (the verdict does not depend on them, but it
// benefits from them). Measured: one position at depth 26 gave +1.64 from a cold
// one-thread engine and +2.23 from a warm four-thread one (the cold search missed 16.Qf2).
//
// ⚠️ NO fixed time cap either: deep winning attacks can legitimately need more than 15
// minutes at depth 28. What is guarded is an engine that
// has STOPPED, never one that is slow: Engine.untilAlive pings `isready` every minute and
// gives up only when the engine does not answer. A slow position just takes as long as it
// takes (every other result is already written, and a pause stops it at once), unless the
// user's `limitMs` below applies.
//
// `onInfo(depth)` is called whenever the search completes a deeper iteration, so a long
// position shows how far it has got instead of looking stuck.
const PING_MS  = Number(process.env.TABIYA_PING_MS)  || 60 * 1000;
const GRACE_MS = Number(process.env.TABIYA_GRACE_MS) || 2 * 60 * 1000;

// `limitMs` (a user setting, default 10 minutes, so a problematic move is skipped): past it
// the search is stopped and comes back `timedOut` with NO lines (a partial number is never
// kept, the rule above) and the depth it had reached. 0 = no limit. Why it exists: a
// depth-26 search in a position about +5 ran 10 minutes and was still at depth 24.
// `decisive` (a clearly winning position needs no deeper search, as long as one move keeps
// the winning eval): once EVERY line
// asked for has completed the same depth ≥ `minDepth` and the best one is ±`cp` or a mate, the
// search stops there and returns THOSE lines at THAT depth — the depth written is the one
// reached (/20, never /26), and the deck analysis already counts a decisive marker at depth 20
// as complete (measured.js). Lines are snapshotted at the decision: what Stockfish
// prints while stopping is a partial iteration and must not be kept.
const DECISIVE = { cp: 300, minDepth: 20 };
// `settleTo` ("until it settles": quiet positions keep their score as the search goes deeper,
// sharp ones do not): `depth` becomes the MINIMUM. The same search goes on (nothing is restarted,
// the hash is kept) and stops at the first completed depth ≥ `depth` where the best move has been
// the same, and its score within SETTLE.cp, over the last SETTLE.plies completed depths; at the
// latest at `settleTo`. The lines come back at the depth it stopped at (/30…/36), so a marker says
// how deep it really went. The time limit still holds, but past `depth` it no longer throws the
// search away: the deepest completed depth is kept (no move is analyzed forever).
// 0 (or ≤ depth) = off: a plain search to `depth`.
const SETTLE = { plies: 4, cp: 15 };
const FEN_RE = /^[1-8pnbrqkPNBRQK/]+ [wb] (-|[KQkq]{1,4}) (-|[a-h][36])( \d+ \d+)?$/;
const UCI_MOVE_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const intIn = (v, lo, hi, what) => {
  const n = Number(v);
  if(!Number.isInteger(n) || n < lo || n > hi) throw new Error(`bad ${what} for the engine: ${String(v).slice(0, 20)}`);
  return n;
};
async function search(e, opts){
  // The search's values come from the renderer (and, through it, from an MCP client):
  // each is checked for what it must be before it is put on a line of UCI.
  const fen = String(opts.fen ?? '').trim();
  if(!FEN_RE.test(fen)) throw new Error('bad FEN for the engine');
  const depth = intIn(opts.depth, 1, 99, 'depth');
  const multipv = intIn(opts.multipv ?? 1, 1, 50, 'MultiPV');
  const settleTo = intIn(opts.settleTo ?? 0, 0, 99, 'settle depth');
  const searchmoves = opts.searchmoves ?? null;
  if(searchmoves !== null && !(Array.isArray(searchmoves) && searchmoves.length && searchmoves.every(m => UCI_MOVE_RE.test(m))))
    throw new Error('bad searchmoves for the engine');
  const { onInfo = null, limitMs = 0, decisive = DECISIVE } = opts;
  return searchChecked(e, { fen, depth, multipv, searchmoves, onInfo, limitMs, decisive, settleTo });
}
async function searchChecked(e, { fen, depth, multipv, searchmoves, onInfo, limitMs, decisive, settleTo }){
  let timedOut = false, decided = null;
  const settling = settleTo > depth;
  const goTo = settling ? settleTo : depth;
  const timer = limitMs > 0 ? setTimeout(() => { timedOut = true; try { e.send('stop'); } catch { /* gone */ } }, limitMs) : null;
  e.send(`setoption name MultiPV value ${multipv}`,
         `position fen ${fen}`,
         `go depth ${goTo}${searchmoves ? ' searchmoves ' + searchmoves.join(' ') : ''}`);

  const best = new Map();                    // multipv index -> latest info line
  const byDepth = new Map();                 // depth -> Map(multipv index -> line), for settling
  const complete = [];                       // [depth, lines] of every depth all lines completed
  let maxDepth = 0;
  const bestmove = await e.untilAlive((line, all) => {
    // A fail-high or fail-low mid-iteration is a bound, not a score.
    if(/ (lower|upper)bound /.test(line)) return null;
    if(line.startsWith('info ') && line.includes(' pv ')){
      const d  = Number(line.match(/ depth (\d+)/)?.[1] || 0);
      const pv = Number(line.match(/ multipv (\d+)/)?.[1] || 1);
      const cp = line.match(/ score cp (-?\d+)/);
      const mt = line.match(/ score mate (-?\d+)/);
      const moves = line.split(' pv ')[1]?.trim().split(/\s+/) || [];
      if(moves.length && (cp || mt) && !decided){
        if(d > maxDepth){ maxDepth = d; try { onInfo?.(d); } catch { /* display only */ } }
        best.set(pv, { depth: d, uci: moves[0], pv: moves,
                       cp: cp ? Number(cp[1]) : null,
                       mate: mt ? Number(mt[1]) : null });
        if(settling){
          if(!byDepth.has(d)) byDepth.set(d, new Map());
          const at = byDepth.get(d);
          at.set(pv, { ...best.get(pv) });
          if(at.size === multipv && complete[complete.length - 1]?.[0] !== d){
            complete.push([d, [...at.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)]);
            if(d >= depth && d < goTo && settled(complete)){
              decided = { depth: d, lines: complete[complete.length - 1][1].map(l => ({ ...l })), settled: true };
              try { e.send('stop'); } catch { /* gone */ }
            }
          }
        }
        // Decided early? Every line asked for at one completed depth, the best one one-sided.
        if(decisive && d >= decisive.minDepth && d < depth){
          const ls = [...best.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
          const top = best.get(1);
          const at = Math.min(...ls.map(l => l.depth));
          if(ls.length >= multipv && at >= decisive.minDepth && top
             && (top.mate != null || Math.abs(top.cp) >= decisive.cp)){
            decided = { depth: at, lines: ls.map(l => ({ ...l })) };
            try { e.send('stop'); } catch { /* gone */ }
          }
        }
      }
    }
    return line.startsWith('bestmove') ? (all, line) : null;
  }, { pingMs: PING_MS, graceMs: GRACE_MS }).finally(() => { if(timer) clearTimeout(timer); });
  if(decided?.settled) return { lines: decided.lines, depth: decided.depth, terminal: false, stopped: false, settled: true };
  if(decided) return { lines: decided.lines, depth: decided.depth, terminal: false, stopped: false, decisive: true };
  if(timedOut && settling){
    // Stopped by the time limit after the minimum depth: the deepest completed depth stands.
    const last = [...complete].reverse().find(([d]) => d >= depth);
    if(last) return { lines: last[1].map(l => ({ ...l })), depth: last[0], terminal: false, stopped: false,
                      settled: false, limited: true };
  }
  if(timedOut) return { lines: [], depth, terminal: false, stopped: true, timedOut: true, reached: maxDepth };

  if(/^bestmove\s*\(none\)/.test(bestmove) || !best.size)
    return { lines: [], depth: 0, terminal: true };

  const lines = [...best.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  // Only lines that actually reached the requested depth count. A search that was
  // stopped (a pause) leaves shallower entries behind, and they must not be recorded.
  const full = lines.filter(l => l.depth >= goTo);
  return { lines: full, depth: goTo, terminal: false, stopped: full.length < lines.length };
}

/** Has the search settled? The best move the same, and its score within SETTLE.cp, over the
 *  last SETTLE.plies completed depths (a mate counts as one score per sign). */
function settled(complete){
  if(complete.length < SETTLE.plies) return false;
  const last = complete.slice(-SETTLE.plies).map(([, ls]) => ls[0]);
  if(!last.every(l => l && l.uci === last[0].uci)) return false;
  if(last.some(l => l.mate != null)) return last.every(l => l.mate != null && Math.sign(l.mate) === Math.sign(last[0].mate));
  const cps = last.map(l => l.cp);
  return Math.max(...cps) - Math.min(...cps) <= SETTLE.cp;
}

// ---------------------------------------------------------------
// The pool
// ---------------------------------------------------------------
// ⚠️ The analysis runs ONE strong engine, not N single-threaded ones: whatever the
// settings, the goal is the best outcome. At a fixed depth threads search WIDER rather
// than sooner, so N one-thread engines would give N× throughput.
// But wider is exactly what buys accuracy, and one engine is also the only way to keep a
// hash along a deck's lines. Speed is bought by running while the computer is idle, never
// by weakening the search. The Pool keeps its general shape with one slot, so its callers stay simple.
class Pool {
  constructor(path, { slots = 1, threads = 1, hashMb }){
    this.path = path;
    this.threads = threads;
    this.hashMb = hashMb;
    this.engines = [];
    for(let i = 0; i < slots; i++) this.engines.push(this.spawn());
    this.free = null;
  }
  spawn(){
    const e = new Engine(this.path);
    e.send('uci');
    return e.until(l => l === 'uciok', 20000)
      .then(async () => {
        e.send(`setoption name Threads value ${this.threads}`,
               `setoption name Hash value ${this.hashMb}`);
        await e.ready();
        return e;
      });
  }
  async start(){ this.ready = await Promise.all(this.engines); this.free = [...this.ready]; }
  async take(){
    while(!this.free.length){
      if(!this.ready.length) throw new Error('every engine in the pool stopped working');
      await new Promise(r => setTimeout(r, 15));
    }
    return this.free.pop();
  }
  give(e){ this.free.push(e); }
  // A slot whose engine stopped answering gets a fresh process. Without that, one such
  // position would reject the whole run and throw away every search still in flight. Returns
  // null, and the pool shrinks by one, if the binary will not start again either.
  async renew(e){
    const i = this.ready.indexOf(e);
    e.quit();
    try {
      const fresh = await this.spawn();
      if(i >= 0) this.ready[i] = fresh; else this.ready.push(fresh);
      return fresh;
    } catch {
      if(i >= 0) this.ready.splice(i, 1);
      return null;
    }
  }
  stopAll(){ for(const e of this.ready || []) { try { e.send('stop'); } catch {} } }
  quit(){ for(const e of this.ready || []) e.quit(); }
}

// ⚠️ PHYSICAL cores, not logical. Measured on an i7-8550U (4 cores / 8
// threads), one depth-24 search taking 6.3 s alone:
//
//     4 concurrent searches -> 8.1 s   = 3.14x throughput
//     8 concurrent searches -> 20.7 s  = 2.45x throughput
//
// So hyperthreads do not help a batch of Stockfish searches, they hurt it — past the
// physical core count each search slows down more than the extra slot gains. Defaulting
// to os.cpus().length (or that minus two) would quietly cost about 20% on a run measured
// in hours.
function physicalCores(){
  try {
    const txt = require('node:fs').readFileSync('/proc/cpuinfo', 'utf8');
    const cores = Number(txt.match(/^cpu cores\s*:\s*(\d+)/m)?.[1] || 0);
    const sibs  = Number(txt.match(/^siblings\s*:\s*(\d+)/m)?.[1] || 0);
    const pkgs  = new Set(txt.match(/^physical id\s*:\s*\d+/gm) || ['one']).size;
    if(cores > 0) return cores * pkgs;
    if(sibs > 0)  return Math.max(1, Math.floor(os.cpus().length / (sibs / (cores || 1))));
  } catch { /* not Linux, or an unusual /proc */ }
  // Windows and macOS: assume hyperthreading rather than assume its absence, because
  // guessing high is the expensive direction.
  return Math.max(1, Math.floor(os.cpus().length / 2));
}

// The strong engine's options: every PHYSICAL core, and a big hash (analyses usually run
// while the computer is idle, so a large share of the RAM is fair game). The split:
// half the RAM for a batch run (decks, bookmarks ahead of time), an eighth for the
// engine that answers live (the Analyze screen). Hash is in MB, a multiple of 256.
//
// These are the AUTO values, worked out from the CPU and RAM; Settings may override
// threads and the analyses' hash (`over`). The live engine never takes more hash than
// the analyses do.
//
// The recommended hash is one of the sizes Settings offers (HASH_GB), the one nearest
// half the RAM — 16 GB on a 31 GB machine —
// so the menu can show it as "16 GB (recommended)" and that is exactly what is used.
// Never within 4 GB of all the RAM. Threads never above the physical cores.
const HASH_GB = [1, 2, 4, 8, 12, 16, 20, 24, 32, 48, 64, 96, 128];
function hashChoicesGb(){
  const ramGb = os.totalmem() / 1073741824;
  const ok = HASH_GB.filter(g => g <= ramGb - 4);
  return ok.length ? ok : [1];
}
const nearestGb = target => hashChoicesGb()
  .reduce((a, b) => Math.abs(b - target) < Math.abs(a - target) ? b : a);
function strongOptions(role = 'batch', over = {}){
  const ramGb = os.totalmem() / 1073741824;
  const cores = physicalCores();
  const batch = Number(over.hashMb) > 0 ? Number(over.hashMb) : nearestGb(ramGb / 2) * 1024;
  const t = Number(over.threads);
  return { threads: t > 0 ? Math.min(t, cores) : cores,
           hashMb: role === 'batch' ? batch : Math.min(nearestGb(ramGb / 8) * 1024, batch) };
}

// How fast this machine runs this Stockfish, for the recommended depth: three
// seconds on every core from a fixed middlegame-ish opening position, small hash. The
// renderer turns the speed into a depth (engine-setting.js › recommendDepth).
async function measureSpeed(path){
  const e = new Engine(path);
  try {
    e.send('uci');
    await e.until(l => l === 'uciok', 20000);
    e.send(`setoption name Threads value ${physicalCores()}`, 'setoption name Hash value 256');
    await e.ready();
    let nps = 0;
    e.send('position fen rnbqkbnr/ppp2ppp/4p3/3p4/3PP3/8/PPP2PPP/RNBQKBNR w KQkq - 0 3',
           'go movetime 3000');
    await e.until(line => {
      const m = / nps (\d+)/.exec(line);
      if(m) nps = Number(m[1]);
      return line.startsWith('bestmove');
    }, 30000);
    return { nps, threads: physicalCores(), ramMb: Math.round(os.totalmem() / 1048576) };
  } finally { e.quit(); }
}

// ---------------------------------------------------------------
// The drill engine
// ---------------------------------------------------------------
// ONE long-lived process, kept apart from the pool above, that the renderer talks plain
// UCI to. It exists so the app's own engine.js — queue, cache, prefetch and all — can
// drive a native Stockfish without learning what
// Electron is: the renderer hands it something Worker-shaped, and this is the other end.
//
// It answers the Analyze screen (Stockfish following the board), never the drill, which
// runs no engine.
//
// ⚠️ Deliberately NOT the pool. This engine keeps its transposition table warm across
// searches (the prefetch hands its table straight to the search the user is waiting on).
// Sharing one process with the pool would have an analysis overwriting that table.
//
// Threads and hash are the renderer's to set (drill-engine.js: every physical core and an
// eighth of the RAM, the same strength as everywhere else).
let drill = null;

function drillOpen(path, onLine, onGone){
  drillClose();
  const e = drill = new Engine(path);
  e.listeners.add(onLine);
  // ⚠️ A process that dies has to say so. The renderer's engine.js is waiting for a
  // `bestmove` that is never coming, and its own timeout is generous by design (a deep
  // search is legitimately slow) — so a crashed Stockfish would cost a minute and a
  // half of silence before the screen gave up on it. This is the same door a
  // wasm worker's onerror goes through: tear it down, boot a fresh one.
  e.dead.then(() => { if(drill === e){ drill = null; onGone(); } });
  return true;
}

// Commands arrive as an ARRAY and go out in one write. ⚠️ That is the rule at the top of
// this file, and it matters more here than anywhere: the renderer sends `setoption`,
// `position` and `go` as three separate postMessage calls, and dribbling them out as
// three writes is how a UCI session can hang.
// The drill's commands come straight from the renderer, so only the UCI the app's
// engine.js really sends gets through; anything else (a `setoption` for Debug Log File,
// EvalFile, SyzygyPath…) is refused.
const MOVES = '( moves( [a-h][1-8][a-h][1-8][qrbn]?)+)?';
const DRILL_OK = [
  /^(uci|isready|ucinewgame|stop|quit)$/,
  /^setoption name (Threads|Hash|MultiPV) value \d{1,6}$/,
  new RegExp('^position (startpos|fen [1-8pnbrqkPNBRQK/]+ [wb] (-|[KQkq]{1,4}) (-|[a-h][36])( \\d+ \\d+)?)' + MOVES + '$'),
  /^go( (depth|movetime|nodes) \d{1,9}| infinite| searchmoves( [a-h][1-8][a-h][1-8][qrbn]?)+)*$/
];
const drillAllowed = c => typeof c === 'string' && DRILL_OK.some(re => re.test(c));
function drillSend(cmds){
  if(!drill) throw new Error('no drill engine is open');
  if(!Array.isArray(cmds) || !cmds.every(drillAllowed))
    throw new Error('refused a drill engine command Tabiya does not send');
  drill.send(...cmds);
}

function drillClose(){
  if(!drill) return;
  try { drill.quit(); } catch { /* already gone */ }
  drill = null;
}

module.exports = { Engine, Pool, probe, search, drillAllowed, physicalCores, strongOptions, measureSpeed, hashChoicesGb,
                   defaultSlots: () => physicalCores(),
                   drillOpen, drillSend, drillClose };
