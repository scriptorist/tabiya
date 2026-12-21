// Server analysis: EXPORT a job for a rented server, IMPORT its results.
//
// The design: heavy engine runs (the analysis queue: decks and "Analyze bookmarks") go to a
// rented cloud server, created and driven from the laptop by an MCP client. Tabiya stays
// local-first: no network code, no keys, nothing but two files. ONLY POSITIONS LEAVE THE
// LAPTOP — FENs, the repertoire's move(s) at them (the search itself needs them: a deck run
// searches the repertoire move against Stockfish's), and the walk's settings; never a
// PGN, a file name, a deck name, a comment or a bookmark id. Task and group ids are opaque;
// which queue item a group is stays here (localStorage, LS_JOBS).
//
// EXPORT: what each queue item would search next, planned by the same functions a local run
// uses (analyze.js › segmentPlan, prepared.js › bookmarkPlan / keptAnswers, main.js ›
// walkEnv / trimLineFor), in the same order. The runner (remote/runner.mjs, bundled to
// remote/dist/tabiya-runner.mjs and copied beside the job) searches it with Tabiya's own
// engine code: electron/engine.js, electron/analyze.js and the shared walk (src/prepwalk.js).
//
// IMPORT: the items run again here through runSegment / runBookmarkJob, with the server's
// answers in place of Stockfish (electron/answers.js). So what is written is exactly what a
// local run writes; whatever changed since the export (drilling and editing on the phone
// meanwhile) asks a question the server never answered and simply stays open in the queue.
// Importing twice writes nothing the second time: what was written is measured now.
import * as E from '../src/engine.js';
import { bookmarkPlan, keptAnswers } from './prepared.js';
import { currentEngine, searchLimitMs, settleCap } from './engine-setting.js';

export const JOB_FORMAT = 'tabiya-job';
export const JOB_VERSION = 1;
const LS_JOBS = 'tabiya.desktop.remoteJobs';
const readJobs = () => { try { return JSON.parse(localStorage.getItem(LS_JOBS) || '{}') || {}; } catch { return {}; } };
const writeJobs = o => { try { localStorage.setItem(LS_JOBS, JSON.stringify(o)); } catch { /* private mode */ } };
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

// ONLY THE POSITIONS A WALK CAN REACH (not the whole deck for one bookmark). The walk asks "is
// this the repertoire's move?" (env.mineAt) only at positions it reaches by playing forward from the bookmark's
// position, so a position it can NEVER reach is dropped from the task's table. The test is
// necessary, never a guess, so dropping changes no search: castling rights only shrink, no
// color gains men or pawns, and pawns only go forward (for every rank r, the position's white
// pawns on ranks ≤ r are at most the bookmark's; black mirrored). Measured on a Sicilian
// (White) deck, 1,222 positions: 10–190 per bookmark (1,211 for one at move 5, where almost all can follow).
const grid = board => board.split('/').map(row => row.replace(/\d/g, d => '.'.repeat(+d)));   // rank 8 … rank 1
export function couldReach(fromKey, toKey){
  const [b1, , c1] = fromKey.split(' '), [b2, , c2] = toKey.split(' ');
  if(c2 && c2 !== '-' && [...c2].some(ch => !(c1 || '').includes(ch))) return false;
  const g1 = grid(b1), g2 = grid(b2);
  const count = (g, re) => [...g.join('')].filter(ch => re.test(ch)).length;
  if(count(g2, /[A-Z]/) > count(g1, /[A-Z]/) || count(g2, /[a-z]/) > count(g1, /[a-z]/)) return false;
  const on = (g, ch, rank) => [...g[8 - rank]].filter(x => x === ch).length;
  let w1 = 0, w2 = 0, k1 = 0, k2 = 0;
  for(let r = 1; r <= 8; r++){ w1 += on(g1, 'P', r); w2 += on(g2, 'P', r); if(w2 > w1) return false; }
  for(let r = 8; r >= 1; r--){ k1 += on(g1, 'p', r); k2 += on(g2, 'p', r); if(k2 > k1) return false; }
  return true;
}

// A pause stops the item in flight, but Stockfish takes a moment to let go (seconds with a big
// hash): an item that is only STOPPING is waited for, up to two minutes, not refused.
async function settled(Q){
  for(let i = 0; i < 240 && Q.running()?.stop; i++) await new Promise(r => setTimeout(r, 500));
  return Q.running();
}

// `Q` is analyze.js's queue and its internals, handed over by analyze.js (no import cycle).
export async function exportJob(Q, { items = null, file = null } = {}){
  const engine = E.hasEngine() ? await currentEngine() : null;
  if(!engine?.path || !engine.id) throw new Error('No Stockfish is set up in Tabiya (Settings › Analysis): the job names the Stockfish version the server must run.');
  const markerId = engine.id;
  const tag = E.engineTag();
  const app = Q.app();
  let jobs = items?.length ? items.map(id => Q.jobs.find(j => j.id === id || j.deckId === id) || (() => { throw new Error(`${id} is not in the analysis queue.`); })())
                           : [...Q.jobs];
  jobs = jobs.filter(j => !Q.archived(j));
  if(!jobs.length) throw new Error('The analysis queue is empty: nothing to export.');
  if(jobs.includes(await settled(Q))) throw new Error(`${Q.name(Q.running())} is running here now. Pause the queue first (analysis_queue pause), then export.`);

  const id = 'job-' + stamp();
  const groups = [], local = [];
  let tn = 0, positions = 0, bookmarks = 0, mineSent = 0;
  for(const [gi, job] of jobs.entries()){
    const gid = 'g' + (gi + 1);
    if(job.kind !== 'bookmarks'){
      const deck = await Q.deck(job.deckId);
      if(!deck) continue;
      const { toSearch } = Q.segmentPlan(job, deck, markerId);
      if(!toSearch.length){ local.push({ group: gid, queueId: job.id, label: Q.name(job), empty: true }); continue; }
      groups.push({ id: gid, kind: 'deck', depth: job.depth,
                    tasks: [{ id: 't' + (++tn), positions: toSearch.map(p => ({ fen: p.fen, moves: p.expected.map(x => x.uci) })) }] });
      positions += toSearch.length;
      local.push({ group: gid, queueId: job.id, label: Q.name(job), positions: toSearch.length });
      continue;
    }
    const { todo } = await bookmarkPlan(job, app, tag);
    const tasks = [];
    for(const { b, deck, target } of todo){
      if(target.trim){
        const line = await app.trimLineFor(target, deck);
        if(line?.fens?.length) tasks.push({ id: 't' + (++tn), kind: 'line', fens: line.fens });
        continue;
      }
      // The repertoire's first move at each deck position this walk could reach, and nothing else.
      const from = target.fen.split(' ').slice(0, 4).join(' ');
      const mine = {};
      for(const c of deck.cards || [])
        if(c.expected?.[0]?.san && !(c.key in mine) && couldReach(from, c.key)) mine[c.key] = c.expected[0].san;
      mineSent += Object.keys(mine).length;
      const env = app.walkEnv(target, deck);
      const ends = app.keepEndsOf ? app.keepEndsOf(target, deck) : [];   // the kept line's early end
      const kept = await keptAnswers(job, b, target, tag);
      tasks.push({ id: 't' + (++tn), kind: 'walk',
                   target: { fen: target.fen, color: target.color, mineSans: target.mineSans,
                             ...(target.line ? { line: true } : {}), ...(target.until != null ? { until: target.until } : {}),
                             ...(ends.length ? { keepEnds: ends } : {}) },
                   env: { anaMin: env.anaMin, anaPlus: env.anaPlus, approved: !!env.approved },
                   mine,
                   ...(kept.size ? { known: [...kept.entries()] } : {}) });
    }
    if(!tasks.length){ local.push({ group: gid, queueId: job.id, label: Q.name(job), empty: true }); continue; }
    groups.push({ id: gid, kind: 'bookmarks', depth: job.depth, tasks });
    bookmarks += tasks.length;
    local.push({ group: gid, queueId: job.id, label: Q.name(job), bookmarks: tasks.length });
  }
  if(!groups.length) throw new Error('Nothing in the queue needs a search: every item is already done.');

  const out = {
    format: JOB_FORMAT, version: JOB_VERSION, id, created: new Date().toISOString(),
    engine: { id: markerId,                       // the runner refuses another Stockfish version
              limitMs: searchLimitMs(),           // Settings › Time limit per search (0 = none)
              settleTo: settleCap(),              // Settings › Until it settles (0 = off; search() ignores it at or below a depth)
              marginCp: 0,
              rankK: Object.fromEntries([1, 2, 3, 4].map(n => [n, E.rankK(n)])) },
    groups
  };
  const dir = file ? null : await window.tabiyaDesktop.engine.remote.dir();
  // A `file` ending in "/" is a folder: the job goes to <folder>/<job id>/job.json (a runs/
  // layout, one folder per job), with the runner beside it.
  const path = !file ? `${dir}/${id}.json` : file.endsWith('/') ? `${file}${id}/job.json` : file;
  const w = await window.tabiyaDesktop.engine.remote.writeJob(path, JSON.stringify(out));
  const all = readJobs();
  all[id] = { file: w.file, created: out.created, groups: local };
  // Keep the last 20 jobs' maps.
  const keep = Object.keys(all).sort().slice(-20);
  writeJobs(Object.fromEntries(keep.map(k => [k, all[k]])));
  return { job: id, file: w.file, runner: w.runner, engine: engine.name, engineId: markerId,
           groups: local, positions, bookmarks, hisMovesForWalks: mineSent };
}

// An import of a big queue takes minutes (every result is written to the PGNs), longer than an
// MCP call may last. So it runs on its own: the call waits up to WAIT_MS, then answers with the
// items done so far ("importing"); calling again with the same file waits again, and the last call
// gets the full report.
const WAIT_MS = 120000;
let active = null;          // { file, items, promise, result, error }
export async function importResults(Q, opts = {}){
  if(active && active.file !== opts.file)
    throw new Error(`Another import is running (${active.file}). Call import_analysis_results with that file to follow it.`);
  if(!active){
    const run = { file: opts.file, items: [] };
    run.promise = runImport(Q, opts, run).then(r => { run.result = r; }, e => { run.error = e; });
    active = run;
  }
  const st = active;
  await Promise.race([st.promise, new Promise(r => setTimeout(r, WAIT_MS))]);
  if(st.result || st.error){
    active = null;
    if(st.error) throw st.error;
    return st.result;
  }
  return { state: 'importing', results: st.file, items: st.items,
           note: 'Still writing. Call import_analysis_results again with the same file to wait for the rest.' };
}

async function runImport(Q, { file, job: jobId = null } = {}, st){
  if(!file) throw new Error('Give the results file (the runner\'s JSONL).');
  if(await settled(Q)) throw new Error(`${Q.name(Q.running())} is running here now. Pause the queue first (analysis_queue pause), then import.`);
  const engine = E.hasEngine() ? await currentEngine() : null;
  if(!engine?.id) throw new Error('No Stockfish is set up in Tabiya (Settings › Analysis).');
  const remote = window.tabiyaDesktop.engine.remote;
  const info = await remote.loadAnswers(file);
  try {
    if(info.engine?.id !== engine.id)
      throw new Error(`The results come from ${info.engine?.name || 'an unknown engine'} (${info.engine?.id || '?'}), and Tabiya here runs ${engine.name} (${engine.id}). A result is filed under the engine that found it, so they must match.`);
    const map = readJobs()[jobId || info.job];
    const items = map ? map.groups.map(g => Q.jobs.find(j => j.id === g.queueId)).filter(Boolean) : [...Q.jobs];
    const report = st.items;
    for(const job of items){
      if(Q.archived(job)){ report.push({ item: Q.name(job), archived: true }); continue; }
      const row = { item: Q.name(job), kind: job.kind === 'bookmarks' ? 'bookmarks' : 'deck' };
      let out;
      Q.setRunning(job);
      try {
        if(row.kind === 'deck'){
          const was = { done: job.done || 0, places: job.wrote.places, unscored: job.unscoredN, slow: job.slowN || 0, unsaved: job.wrote.unsaved || 0 };
          out = await Q.runSegment(job, { answers: true });
          const deck = await Q.deck(job.deckId);
          const left = deck ? Q.segmentPlan(job, deck, engine.id).toSearch.length : 0;
          Object.assign(row, { searched: (job.done || 0) - was.done, markersWritten: job.wrote.places - was.places,
                               unscored: job.unscoredN - was.unscored, overTimeLimit: (job.slowN || 0) - was.slow,
                               notWritten: (job.wrote.unsaved || 0) - was.unsaved,
                               notAnswered: job.missingN || 0, left, ...(job.writeErr ? { writeError: job.writeErr } : {}) });
        } else {
          const was = { prepared: job.prepared, skipped: job.skipped, already: job.already, failed: job.failedN || 0 };
          out = await Q.runBookmarkJob(job, { answers: true });
          Object.assign(row, { written: job.prepared - was.prepared, gone: job.skipped - was.skipped,
                               alreadyDone: job.already - was.already, failed: (job.failedN || 0) - was.failed,
                               notAnswered: job.missingN || 0, left: job.bmIds.length - job.doneIds.length });
        }
      } catch(e){ row.error = e.message || String(e); }
      finally { Q.setRunning(null); }
      // Done: off the queue, with the notice a local run leaves. Otherwise it stays as it was.
      if(!row.error && row.left === 0){ await Q.complete(job, out || {}); row.finished = true; }
      report.push(row);
    }
    const book = await remote.answerStats();
    Q.changed();
    return { results: file, job: info.job, engine: info.engine?.name, serverSearches: info.searches,
             used: book?.used ?? null, unused: book ? book.searches - book.used : null,
             note: 'Unused answers are positions that changed or were already measured here since the export.',
             items: report };
  } finally { await remote.closeAnswers(); }
}
