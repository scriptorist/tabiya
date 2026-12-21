#!/usr/bin/env node
// tabiya-runner — Tabiya's analysis queue, run on another computer.
//
//   node tabiya-runner.mjs JOB.json RESULTS.jsonl [--stockfish PATH] [--threads N] [--hash MB]
//
// JOB.json is what Tabiya's export_analysis_job wrote (app/desktop/remote.js); RESULTS.jsonl is
// appended one line per search as it is found, so a stopped run loses at most the search in hand
// and running the same command again resumes (searches already in the file are not repeated).
// Tabiya's import_analysis_results reads it, partial or complete.
//
// 📌 WHY THIS IS TABIYA'S OWN CODE AND NOT A SCRIPT OF ITS OWN: a server result must be
// indistinguishable from a local one. So the searches are made by the same code the desktop
// app runs — electron/engine.js (one Stockfish on every core, half the RAM as hash, kept along
// the item, no ucinewgame, the isready liveness guard, the ±3.00-at-depth-20 early stop, the
// per-search time limit), electron/analyze.js (a deck's two-stage search: MultiPV 2, then a
// ranked search restricted to Stockfish's move and the user's) and src/prepwalk.js (the Analyze
// bookmarks walk, where each answer picks the next position). Bundled into one file by
// remote/vite.config.mjs (npm run runner); nothing to install but Node 18+ and Stockfish.
//
// Threads and hash are THIS computer's: all physical cores and the hash size nearest half the
// RAM (engine.js › strongOptions), unless --threads / --hash say otherwise.
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import engineMod from '../electron/engine.js';
import analyzeMod from '../electron/analyze.js';
import answersMod from '../electron/answers.js';
import { prepareWalk, searchFixedLine } from '../app/src/prepwalk.js';
import { toEngineResult } from '../app/desktop/prepared-core.js';

const { Pool, search, strongOptions, probe, physicalCores } = engineMod;
const { analyzeDeck } = analyzeMod;
const { keyOf } = answersMod;

const RESULTS_FORMAT = 'tabiya-results', RESULTS_VERSION = 1;
const die = (msg, code = 2) => { process.stderr.write(`tabiya-runner: ${msg}\n`); process.exit(code); };

// ---------------------------------------------------------------- arguments
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); if(i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const sfArg = opt('--stockfish'), thArg = opt('--threads'), hashArg = opt('--hash');
const [jobFile, outFile] = args;
if(!jobFile || !outFile) die('usage: node tabiya-runner.mjs JOB.json RESULTS.jsonl [--stockfish PATH] [--threads N] [--hash MB]');

let job;
try { job = JSON.parse(fs.readFileSync(jobFile, 'utf8')); } catch(e){ die(`cannot read the job: ${e.message}`); }
if(job.format !== 'tabiya-job' || job.version !== 1) die(`${jobFile} is not a version-1 Tabiya job.`);

function findStockfish(){
  if(sfArg) return sfArg;
  for(const p of ['/usr/games/stockfish', '/usr/local/bin/stockfish', '/usr/bin/stockfish'])
    if(fs.existsSync(p)) return p;
  try { return execFileSync('sh', ['-c', 'command -v stockfish'], { encoding: 'utf8' }).trim() || null; } catch { return null; }
}
const enginePath = findStockfish();
if(!enginePath) die('no Stockfish found: give --stockfish PATH.');
const probed = await probe(enginePath).catch(e => ({ ok: false, why: e.message }));
if(!probed.ok) die(probed.why || 'that binary is not a usable Stockfish.');
if(probed.id !== job.engine.id)
  die(`the job wants ${job.engine.id} (Tabiya files a result under the Stockfish version that found it), and ${enginePath} is ${probed.name} (${probed.id}).`);

const over = { ...(Number(thArg) > 0 ? { threads: Number(thArg) } : {}), ...(Number(hashArg) > 0 ? { hashMb: Number(hashArg) } : {}) };
const strong = strongOptions('batch', over);

// ---------------------------------------------------------------- the results file (resume)
const book = new Map();          // keyOf(question) -> raw search() result
const groupsDone = new Set();
if(fs.existsSync(outFile)){
  for(const raw of fs.readFileSync(outFile, 'utf8').split('\n')){
    if(!raw.trim()) continue;
    let o; try { o = JSON.parse(raw); } catch { continue; }      // a torn last line
    if(o.type === 'header' && o.job !== job.id) die(`${outFile} holds results of another job (${o.job}).`);
    if(o.type === 'search' && o.r) book.set(keyOf(o), o.r);
    if(o.type === 'group-done') groupsDone.add(o.group);
  }
}
const fd = fs.openSync(outFile, 'a');
const put = o => { fs.writeSync(fd, JSON.stringify(o) + '\n'); };
put({ type: 'header', format: RESULTS_FORMAT, version: RESULTS_VERSION, job: job.id,
      engine: { name: probed.name, id: probed.id }, threads: strong.threads, hashMb: strong.hashMb,
      cores: physicalCores(), ramMb: Math.round(os.totalmem() / 1048576),
      resumed: book.size || undefined, started: new Date().toISOString() });

// Every search goes through here: answered from the file if it was searched before (a resume),
// otherwise searched and written at once.
let searchedN = 0, reusedN = 0;
const runStart = Date.now();
const recorder = (group, task) => async (e, o) => {
  const q = { fen: o.fen, depth: o.depth, multipv: o.multipv || 1, searchmoves: o.searchmoves || null,
              ...(o.settleTo > o.depth ? { settleTo: o.settleTo } : {}) };   // part of the question (keyOf)
  const k = keyOf(q);
  if(book.has(k)){ reusedN++; return book.get(k); }
  const t0 = Date.now();
  const r = await search(e, o);
  const ms = Date.now() - t0;
  book.set(k, r);
  searchedN++;
  put({ type: 'search', group, task, ...q, r, ms });
  return r;
};

const hms = ms => { const s = Math.round(ms / 1000); return `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`; };
// ⚠️ The progress lines below are READ by the engine-server chat's progress.mjs (FreshAgent's banner):
// keep `group i/n (deck|bookmarks, depth D): a/b positions|bookmarks` as it is.
const say = msg => process.stderr.write(`[${hms(Date.now() - runStart)}] ${msg}\n`);
let quitting = false;
for(const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { quitting = true; say(`${sig}: stopping (the results so far are saved; run again to resume).`); process.exit(130); });

// ---------------------------------------------------------------- a deck item
async function runDeck(g, gi){
  const task = g.tasks[0];
  const positions = task.positions.map((p, i) => ({ key: String(i), fen: p.fen, expected: p.moves.map(uci => ({ uci })) }));
  const t0 = Date.now();
  const r = await analyzeDeck({ enginePath, positions, depth: g.depth, ...over,
                                marginCp: job.engine.marginCp ?? 0, limitMs: job.engine.limitMs || 0, settleTo: job.engine.settleTo || 0 },
    ev => { if(ev.type === 'progress') say(`group ${gi}/${job.groups.length} (deck, depth ${g.depth}): ${ev.done}/${ev.total} positions`); },
    { searchFn: recorder(g.id, task.id) });
  put({ type: 'task', group: g.id, task: task.id, positions: positions.length, results: r.results.length, ms: Date.now() - t0 });
}

// ---------------------------------------------------------------- a bookmarks item
// One engine for the whole item and one memory of questions (prepared.js › runBookmarkJob's
// `shared`), the bookmarks one after another; prepare.js's handling of each answer.
async function runBookmarks(g, gi){
  const pool = new Pool(enginePath, { slots: 1, ...strong });
  await pool.start();
  try {
    const shared = new Map();
    for(const [ti, task] of g.tasks.entries()){
      if(quitting) return;
      const t0 = Date.now();
      let asked = 0;
      const one = async q => {
        let e = await pool.take();
        try {
          const r = await recorder(g.id, task.id)(e, q);
          if(r.timedOut) return { timedOut: true, reached: r.reached };
          return r.stopped ? { cancelled: true } : r;
        } catch(err){ e = await pool.renew(e); return { error: err.message || String(err) }; }
        finally { if(e) pool.give(e); }
      };
      const kept = new Map(task.known || []);
      const ask = async ({ fen, k, only }) => {
        const key = `${fen}|${k}|${only ? only.join(',') : ''}`;
        if(kept.has(key)) return kept.get(key);
        let pending = shared.get(key);
        if(!pending){
          pending = one({ fen, depth: g.depth, multipv: k, searchmoves: only || null, limitMs: job.engine.limitMs || 0,
                          settleTo: job.engine.settleTo || 0 });
          shared.set(key, pending);
          asked++;
        }
        const p = await pending;
        if(p?.cancelled){ shared.delete(key); return null; }
        if(p?.timedOut) return null;
        return toEngineResult(p);
      };
      let res;
      if(task.kind === 'line') res = await searchFixedLine(task.fens, ask);
      else {
        // `mine`: the task's own table (only what this walk can reach); a table id is the older shape.
        const table = (typeof task.mine === 'string' ? job.tables?.[task.mine] : task.mine) || {};
        const env = { ...task.env, mineAt: key => table[key] || null,
                      rankK: n => job.engine.rankK?.[n] ?? Math.min(5, Math.max(3, n + 2)), movesAfter: null };
        res = await prepareWalk(task.target, env, ask);
      }
      put({ type: 'task', group: g.id, task: task.id, searches: asked, entries: res.entries.length, capped: !!res.capped, ms: Date.now() - t0 });
      say(`group ${gi}/${job.groups.length} (bookmarks, depth ${g.depth}): ${ti + 1}/${g.tasks.length} bookmarks`);
    }
  } finally { pool.stopAll(); pool.quit(); }
}

// ---------------------------------------------------------------- the job
say(`${probed.name}, ${strong.threads} threads, ${Math.round(strong.hashMb / 1024)} GB hash; ${job.groups.length} queue items`
    + (book.size ? `; resuming with ${book.size} searches already done` : ''));
for(const [i, g] of job.groups.entries()){
  if(groupsDone.has(g.id)) continue;
  const t0 = Date.now();
  put({ type: 'group', group: g.id, kind: g.kind, depth: g.depth, started: new Date().toISOString() });
  if(g.kind === 'deck') await runDeck(g, i + 1);
  else await runBookmarks(g, i + 1);
  put({ type: 'group-done', group: g.id, ms: Date.now() - t0 });
}
put({ type: 'end', searched: searchedN, reused: reusedN, ms: Date.now() - runStart, at: new Date().toISOString() });
say(`done: ${searchedN} searches (${reusedN} from an earlier run).`);
fs.closeSync(fd);
process.exit(0);
