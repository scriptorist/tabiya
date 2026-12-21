// "Analyze bookmarks" ("prepared analysis" in the code) — a bookmark's Analyze screen,
// searched ahead of time, so that deep searches do not have to be waited for live.
//
//   * a button on the Bookmarks page, all bookmarks or by deck, like the deck analysis
//     (it runs in THE SAME QUEUE — analyze.js — one engine at a time);
//   * Stockfish's two moves, the user's own when it is not one of them, and about five
//     moves after each option, the Analyze screen's own "Get best until move";
//   * kept with the bookmark, NOT in the PGNs: the user still has to make a decision;
//   * an icon on the bookmark card and on the Analyze screen (information only).
//
// HOW IT IS USED, and why it cannot drift from a live analysis: main.js ›
// prepareAnalyzeLines asks exactly the questions the screen asks, and when the screen
// opens (onAnalyzeOpen) the answers go back into the engine's memory under the screen's
// own keys (E.primeSearches). The screen then runs unchanged and finds them; a move
// outside what was prepared is searched live, as always. A live run on the same bookmark
// must give the same results, which is an easy check that this works.
//
// This is not the general eval cache that engine.js deliberately does not have: that kept
// tens of thousands of moves silently; this is per bookmark, shown on screen, and the user's
// to redo or delete.
//
// WHERE IT LIVES: ONE PGN PER BOOKMARK in `.tabiya/analysis/` (prepared-pgn.js has the
// format), in the synced folder, not in IndexedDB — syncing is the point. A run started
// here can be finished tomorrow on another computer, because a bookmark already analyzed at
// that depth is skipped. A file goes when its bookmark goes (Tabiya leaves no leftover
// files), behind the safeguards in prune().
import * as E from '../src/engine.js';
import * as store from '../src/store.js';
import { currentEngine, engineOverrides, searchLimitMs, searchLimitMin, settleTo } from './engine-setting.js';
import { toEngineResult, preparedState, answersTarget, modelSecondsPerBookmark, kindSeconds } from './prepared-core.js';
import * as BM from '../src/bookmarks.js';
import { recordToPgn, parseAnalysisPgn, metaOf, analysisFileName, ANALYSIS_DIR } from './prepared-pgn.js';
import { posKey } from '../src/repertoire.js';
import './prepared.css';
import { ICONS, iconButton } from '../src/icons.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text !== undefined) n.textContent = text;
  return n;
};
const btn = (text, cls, fn) => {
  const b = el('button', cls || null, text);
  b.type = 'button';
  b.addEventListener('click', e => { e.stopPropagation(); fn(); });
  return b;
};
// The app's pill with its line icon (icons.js); `cls` adds "cta", "danger" or "sm".
const pill = (icon, text, cls, fn) => {
  const b = iconButton('pill' + (cls ? ' ' + cls : ''), icon, text);
  b.addEventListener('click', e => { e.stopPropagation(); fn(); });
  return b;
};
const get =(k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const set = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const humanTime = s => s < 90 ? `${Math.round(s)} s`
  : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
const shortDate = iso => { try { return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); } catch { return ''; } };

// The Analysis gauge, the header button's own drawing: the same door, the same picture.
const GAUGE = '<svg class="prep-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
  + '<path fill="currentColor" d="M12 4a9 9 0 0 0-9 9 1 1 0 0 0 2 0 7 7 0 0 1 14 0 1 1 0 0 0 2 0 9 9 0 0 0-9-9Z"/>'
  + '<path fill="currentColor" d="M16.6 8.2a1 1 0 0 0-1.4-.1l-4.1 3.6a2 2 0 1 0 1.5 1.4l4-3.5a1 1 0 0 0 0-1.4Z"/>'
  + '<path fill="currentColor" d="M5 18h14a1 1 0 0 1 0 2H5a1 1 0 0 1 0-2Z"/></svg>';

const LS_SLOTS = 'tabiya.desktop.slots';          // shared with the deck dialog
const LS_DEPTH = 'tabiya.desktop.prepDepth';
// `strong` (one engine on every core): figures learned under another prefix are never read.
const learnKey = d => `tabiya.desktop.prepSecPerBm.strong.d${d}`;

// ======================================================================
// Storage — the analysis files in the repertoire folder
// ======================================================================
const native = window.tabiyaDesktop;
async function rootPath(){
  const rec = await store.getSync();
  return rec?.ref?.kind === 'desktop' ? rec.ref.path : null;
}
// What the cards and the dialog read at once: each file's headers, by bookmark id.
// { bmId, file, fenKey, fen, mineSans, depth, tag, at, capped, … }
const META = new Map();
let dupes = [];             // older files of a bookmark that has a newer one
const KINDS = new Map();    // bookmark id -> its kind, for the estimates (filled with META)

// The seconds the bookmarks `ids` should take at `depth`: each at its own kind's mean from
// the files (kindSeconds, the mean), else at what runs at that depth cost on average, else the model.
function plannedSeconds(ids, depth, soloSec){
  const per = kindSeconds([...META.values()], id => KINDS.get(id), depth, E.engineTag());
  const learned = Number(get(learnKey(depth), 0));
  const avg = learned > 0 ? learned : modelSecondsPerBookmark(depth, soloSec);
  let sum = 0;
  for(const id of ids) sum += per.get(KINDS.get(id)) ?? avg;
  return sum;
}

async function loadMeta(){
  const root = await rootPath();
  META.clear();
  dupes = [];
  KINDS.clear();
  for(const b of await store.getBookmarks().catch(() => [])) KINDS.set(b.id, BM.kindOf(b));
  if(!root) return;
  try {
    const paths = await native.listAnalysis(root);
    const files = paths.length ? await native.read(root, paths) : [];
    for(const f of files){
      const m = metaOf(f.text);
      if(!m) continue;
      const rec = { ...m, file: f.path, fenKey: posKey(m.fen) };
      const had = META.get(m.bmId);
      if(had && (had.at || '') >= (rec.at || '')){ dupes.push(rec.file); continue; }
      if(had) dupes.push(had.file);
      META.set(m.bmId, rec);
    }
  } catch(e){ console.warn('analysis files: not readable:', e.message || e); }
}

async function getRecord(id){
  const m = META.get(id);
  const root = await rootPath();
  if(!m || !root) return null;
  const text = await native.readFile(root, m.file);
  return text ? parseAnalysisPgn(text) : null;
}

// The move a file is named after: "11.g4", or "Nc6 vs c6" where the user's files disagree.
function moveLabel(fen, sans){
  const [, turn, , , , no] = fen.split(' ');
  const n = san => turn === 'w' ? `${no}.${san}` : `${no}...${san}`;
  return sans.map(n).join(' vs ');
}

async function putRecord(rec, { opening, color, engineId }){
  const root = await rootPath();
  if(!root) throw new Error('No repertoire folder is set up.');
  const file = analysisFileName({ opening, color, label: moveLabel(rec.fen, rec.mineSans), bmId: rec.bmId });
  await native.writeFile(root, file, recordToPgn(rec, { opening, color, engineId }));
  // The same bookmark under an older name (its fix point moved): the new file replaces it.
  const old = META.get(rec.bmId);
  if(old && old.file !== file) await removeFile(root, old.file);
  const { entries, ...m } = rec;
  META.set(rec.bmId, { ...m, file, fenKey: posKey(rec.fen) });
}

// THE SAFEGUARD on every delete, so that no file is deleted by mistake: only a .pgn directly
// inside .tabiya/analysis/, and only one that is ours by its headers.
// Anything else is left alone, whatever asked.
async function removeFile(root, file){
  if(!file.startsWith(ANALYSIS_DIR + '/') || file.slice(ANALYSIS_DIR.length + 1).includes('/')
     || !/\.pgn$/i.test(file)) return false;
  const text = await native.readFile(root, file).catch(() => null);
  if(text === null) return true;                 // already gone
  if(!metaOf(text)) return false;                // not an analysis file of Tabiya's
  await native.deleteFile(root, file);
  return true;
}

export async function deletePrepared(id){
  const m = META.get(id);
  const root = await rootPath();
  if(m && root) await removeFile(root, m.file);
  META.delete(id);
}

// A file outlives nothing: its bookmark deleted or settled, it goes. Never on an empty
// or unread list — a folder still syncing, or a store not yet filled, would otherwise
// look like "every bookmark is gone".
async function prune(){
  const [bms, decks] = await Promise.all([store.getBookmarks(), store.listDecks()]);
  if(!bms.length || !decks.length) return;
  const root = await rootPath();
  if(!root) return;
  const ids = new Set(bms.map(b => b.id));
  for(const file of dupes.splice(0)) await removeFile(root, file).catch(() => {});
  for(const [id, m] of [...META]){
    if(ids.has(id)) continue;
    if(await removeFile(root, m.file).catch(() => false)) META.delete(id);
  }
}

const screenState = (rec, target) =>
  preparedState(rec, target, { depth: E.compareDepth(), tag: E.engineTag() });

// What a waiting bookmark job has left, for the queue page.
export function bookmarkJobSeconds(job, soloSec){
  const tag = E.engineTag();
  const left = job.bmIds.filter(id => {
    if(job.doneIds.includes(id)) return false;
    const m = META.get(id);
    return job.force || !(m && m.depth === job.depth && m.tag === tag);
  });
  return plannedSeconds(left, job.depth, soloSec);
}

// ======================================================================
// The run — one job kind of analyze.js's queue
// ======================================================================
// `job`: { kind: 'bookmarks', bmIds, depth, slots, force, label, doneIds, prepared,
//          cappedN, already, skipped, failedN, done, total, elapsedMs, stop }
// `q`:   { busy: () => bool, progress: () => void, speedup: n => x, soloSec }
// Resolves like runSegment: { paused } | { stopped } | { nothing } | {}.
// What a bookmarks item will search, bookmark by bookmark, WITHOUT touching the job (the
// server export plans with it too): `todo` in run order, and the ids a run would set aside
// as gone (`skipped`) or already answered at this depth and engine (`already`).
export async function bookmarkPlan(job, app, tag){
  await loadMeta();             // another computer may have analyzed some since (synced)
  const byId = new Map((await store.getBookmarks()).map(b => [b.id, b]));
  const decks = new Map();
  const deckOf = async id => decks.has(id) ? decks.get(id)
    : (decks.set(id, await store.getDeck(id)), decks.get(id));
  const done = new Set(job.doneIds);
  const todo = [], skipped = [], already = [];
  for(const id of job.bmIds){
    if(done.has(id)) continue;
    const b = byId.get(id);
    const deck = b && await deckOf(b.deckId);
    const target = deck && app.analyzeTargetOf(b, deck);
    if(!target){ skipped.push(id); done.add(id); continue; }
    // Already prepared for this very question, depth and engine: skipped unless asked.
    const m = META.get(id);
    if(!job.force && answersTarget(m, target) && m.depth === job.depth && m.tag === tag){
      already.push(id); done.add(id); continue;
    }
    todo.push({ b, deck, target });
  }
  return { todo, skipped, already };
}

// What this bookmark's own file already answers, at this depth and with this engine, is not
// searched again (e.g. side lines prepared for one move of two: topping them up costs the few
// searches that are new, not hours). Re-analyze (`force`) still
// searches everything afresh. Keyed `fen|k|only`, as the run's search asks.
export async function keptAnswers(job, b, target, tag){
  const kept = new Map();
  const old = !job.force && META.get(b.id);
  if(old && old.fenKey === target.fenKey && old.depth === job.depth && old.tag === tag){
    const rec = await getRecord(b.id).catch(() => null);
    for(const e of rec?.entries || [])
      if(e.r) kept.set(`${e.fen}|${e.k || 1}|${e.only ? e.only.join(',') : ''}`, e.r);
  }
  return kept;
}

// `answers`: an import of a server run — the same item, the server's answers standing
// in for Stockfish (electron/answers.js). A bookmark with a question the server did not answer
// is left unanalyzed and stays in the item (`job.missingN`).
export async function runBookmarkJob(job, app, q, { answers = false } = {}){
  const engine = E.hasEngine() ? await currentEngine() : null;
  if(!engine?.path) throw new Error('No Stockfish is set up — Settings › Analysis.');
  const tag = E.engineTag();
  const { todo, skipped, already } = await bookmarkPlan(job, app, tag);
  for(const id of skipped){ job.skipped++; job.doneIds.push(id); }
  for(const id of already){ job.already++; job.doneIds.push(id); }
  job.missingN = 0;
  job.total = job.bmIds.length;
  job.done = job.doneIds.length;
  q.progress();
  if(!todo.length) return { nothing: !job.prepared };

  // Per kind (plannedSeconds).
  const planned = items => plannedSeconds(items.map(t => t.b.id), job.depth, q.soloSec) / q.speedup(job.slots);
  // A figure from the first second (before Stockfish starts, which takes seconds with a big
  // hash), the plan alone until a bookmark has been measured.
  job.left = planned(todo);
  q.progress();

  const prep = window.tabiyaDesktop.engine.prep;
  await prep.open({ enginePath: engine.path, ...engineOverrides(), ...(answers ? { answers: true } : {}) });
  // How deep the search in hand has got, shown on the queue row.
  const offInfo = window.tabiyaDesktop.engine.onProgress(ev => {
    if(ev.type !== 'searching' || !ev.bookmark) return;
    job.searching = { depth: ev.depth, target: ev.target };
    q.progress();
  });
  const started = Date.now();
  let measuredN = 0, runServerMs = 0;
  // One run, one memory: related bookmarks reach
  // the same positions — a shared opening, the same best line — and the same question at
  // the same depth is searched once for all of them, a search in flight included. Only
  // for this run: what outlives it is each bookmark's own record.
  const shared = new Map();
  const one = async ({ b, deck, target }) => {
    const t0 = Date.now();
    let cancelled = false, searches = 0, missing = false, serverMs = 0;
    const kept = await keptAnswers(job, b, target, tag);
    const search = async ({ fen, k, only, extra = false }) => {
      if(job.stop){ cancelled = true; return null; }
      const key = `${fen}|${k}|${only ? only.join(',') : ''}`;
      if(kept.has(key)){ job.reusedN = (job.reusedN || 0) + 1; return kept.get(key); }
      let pending = shared.get(key), mine = false;
      if(pending) job.sharedN = (job.sharedN || 0) + 1;
      else {
        pending = prep.search({ fen, depth: job.depth, multipv: k, searchmoves: only || null, limitMs: searchLimitMs(), settleTo: settleTo(job.depth) });
        shared.set(key, pending);
        searches++;
        mine = true;
      }
      const p = await pending;
      if(mine && p?._ms) serverMs += p._ms;          // an import: what it cost on the server
      // An import: the server never asked this question (the bookmark changed since the export).
      // …unless it belongs to the walk after the user's kept line: a job exported before that
      // walk existed never asked those, and only that part of the walk stops.
      if(p?.missing && extra){ shared.delete(key); return null; }
      if(p?.missing){ shared.delete(key); missing = cancelled = true; return null; }
      // A cancelled answer must not be handed to the next bookmark that asks.
      if(p?.cancelled) shared.delete(key);
      if(p?.cancelled || job.stop){ cancelled = true; return null; }
      // Past the time limit: the line stops there, as at a cap, and the run says so.
      if(p?.timedOut){ job.slowN = (job.slowN || 0) + 1; return null; }
      return toEngineResult(p);
    };
    // The length is the screen's own (Settings › "Get best until move").
    const res = await app.prepareAnalyzeLines(target, deck, search);
    if(missing) job.missingN++;
    if(cancelled) return false;
    await putRecord({
      bmId: b.id, deckId: b.deckId, fen: target.fen, mineSans: target.mineSans,
      depth: job.depth, tag, at: new Date().toISOString(),
      ms: answers ? serverMs : Date.now() - t0, searches, options: res.options, capped: res.capped,
      entries: res.entries,
      ...(res.lineFrom ? { lineFrom: res.lineFrom, lineSans: res.lineSans } : {}),
      ...(res.keepPaths ? { keepPaths: res.keepPaths } : {})
    }, { opening: deck.opening, color: deck.color, engineId: engine.id || E.ENGINE_ID });
    job.prepared++;
    if(res.capped) job.cappedN++;
    // A Better move card whose move is now Stockfish's choice at this depth closes.
    const rootBest = res.entries?.find(e => e.fen === target.fen && !e.only)?.r?.best;
    if(rootBest && await app.closeIfResolved?.(b, rootBest).catch(() => false))
      job.resolvedN = (job.resolvedN || 0) + 1;
    job.doneIds.push(b.id);
    job.done++;
    measuredN++;
    runServerMs += serverMs;
    // What is left at its plan, scaled by how this run compares with its plan so far.
    const doneItems = todo.filter(t => job.doneIds.includes(t.b.id));
    const leftItems = todo.filter(t => !job.doneIds.includes(t.b.id));
    const ratio = ((Date.now() - started) / 1000) / Math.max(1, planned(doneItems));
    const trust = Math.min(1, measuredN / Math.max(4, todo.length * 0.15));
    job.left = planned(leftItems) * (trust * ratio + (1 - trust));
    refreshBadge(b.id);
    q.progress();
    return true;
  };

  // ONE bookmark at a time: one engine on every core, and its hash carries
  // from one search of a bookmark's line to the next, which interleaving would waste.
  const queue = [...todo];
  try {
    await Promise.all(Array.from({ length: 1 }, async () => {
      while(queue.length && !job.stop){
        const item = queue.shift();
        // One bookmark that cannot be saved is that bookmark's problem: it is counted,
        // named in the summary and left unanalyzed, and the run goes on. Pausing the whole
        // queue on it (e.g. "2 searches are not on the line") gave no clue why.
        try { await one(item); }
        catch(e){
          console.warn('analysis: bookmark not saved:', item.b.id, e.message || e);
          job.failedN = (job.failedN || 0) + 1;
          job.doneIds.push(item.b.id);
          job.done++;
          q.progress();
        }
      }
    }));
  } finally {
    offInfo();
    job.searching = null;
    await prep.close().catch(() => {});
    job.left = null;
  }
  const elapsed = answers ? runServerMs : Date.now() - started;
  job.elapsedMs += elapsed;
  // What a bookmark actually cost here, parallelism divided back out, from a run that
  // finished (a stopped one has a truncated denominator).
  if(!answers && !job.stop && measuredN >= 3)
    set(learnKey(job.depth), ((elapsed / 1000) * q.speedup(job.slots) / measuredN).toFixed(1));
  if(job.stop) return job.stop === 'pause' ? { paused: true } : { stopped: true };
  return {};
}

/** Pause/Stop of a running bookmark job: the searches in flight are abandoned. */
export function cancelBookmarkJob(){ return window.tabiyaDesktop.engine.prep.cancel(); }

/** The notice's lines for a finished bookmark job. A leading emoji names the line's kind and is
 *  never shown as such: analyze.js draws it as a line icon (iconLine) or drops it (plainLine). */
export function bookmarkJobLines(job, { stopped = false, nothing = false } = {}){
  const lines = [];
  lines.push(nothing
    ? `Nothing to do — every bookmark picked was already analyzed at depth ${job.depth}.`
    : (stopped ? `Stopped after ${humanTime(job.elapsedMs / 1000)} of searching. `
               : `Done in ${humanTime(job.elapsedMs / 1000)}. `)
      + `✓ ${plural(job.prepared, 'bookmark')} analyzed at depth ${job.depth}.`);
  if(job.already) lines.push(`${job.already} already analyzed at this depth ${job.already === 1 ? 'was' : 'were'} skipped.`);
  if(job.slowN) lines.push(`⏱ ${job.slowN} search${job.slowN === 1 ? '' : 'es'} skipped: longer than ${searchLimitMin()} min `
    + '(Settings › Analysis › Time limit per search). Those lines end there, and the screen searches on from there.');
  if(job.resolvedN) lines.push(`✓ ${plural(job.resolvedN, 'Better move bookmark')} closed: your move is now Stockfish's choice.`);
  if(job.cappedN) lines.push(`⏱ ${job.cappedN} with a search that stopped early: those lines end where it stopped, and the screen searches on from there.`);
  if(job.reusedN) lines.push(`${job.reusedN} search${job.reusedN === 1 ? '' : 'es'} reused from the bookmarks' earlier analysis.`);
  if(job.sharedN) lines.push(`${job.sharedN} search${job.sharedN === 1 ? '' : 'es'} shared between bookmarks that reach the same position.`);
  if(job.failedN) lines.push(`⚠️ ${plural(job.failedN, 'bookmark')} could not be saved and ${job.failedN === 1 ? 'was' : 'were'} left unanalyzed.`);
  if(job.skipped) lines.push(`${job.skipped} had nothing to analyze (no Review button, or gone since).`);
  return lines;
}

// ======================================================================
// What the user sees
// ======================================================================
let APP = null;
let Q = null;           // analyze.js's queue seam: { enqueueBookmarks, queuedIds, slotsDefault, soloSec, speedup }

export async function installPrepared(app, queue){
  APP = app;
  Q = queue;
  // A pool left by a window that reloaded mid-run would go on searching for nobody; no
  // job can be running yet (a queue always comes back paused), so it is closed here.
  window.tabiyaDesktop.engine.prep.close().catch(() => {});
  // An earlier storage layout kept the analysis in IndexedDB; a leftover database is removed.
  try { indexedDB.deleteDatabase('tabiya-desktop'); } catch { /* never existed */ }
  await loadMeta();
  prune().catch(() => {});
  app.registerBookmarkBadge(badgeFor);
  app.registerBookmarkAnalyzed?.((b, deck) => {
    const m = META.get(b.id);
    if(!deck) return !!m && m.depth === E.compareDepth() && m.tag === E.engineTag();
    return !!m && screenState(m, APP.analyzeTargetOf(b, deck)) === 'ready';
  });
  watchBookmarksPage();
  app.onAnalyzeOpen(onAnalyzeOpen);
  installBookmarksButton();
}

// ---- the card ----
// The list is drawn again after every Delete on it, so that is when a file whose bookmark
// just went is cleaned up: once per drawing, a moment after it.
let pruneTimer = null;
const schedulePrune = () => {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(() => prune().catch(() => {}), 800);
};
function badgeFor(b, deck){
  schedulePrune();
  const m = META.get(b.id);
  if(!m || !deck) return null;
  const target = APP.analyzeTargetOf(b, deck);
  const state = screenState(m, target);
  // An analysis Analyze cannot use is no pre-analysis: no gray badge,
  // as the sidebar says "Not pre-analyzed."
  if(state !== 'ready') return null;
  const n = el('span', 'bm-prep');
  n.innerHTML = GAUGE;
  n.appendChild(document.createTextNode(`d${m.depth}`));
  n.title = `Analyzed ahead at depth ${m.depth} (${shortDate(m.at)}) — the Review screen opens with it.`
    + (m.capped ? ' One line stops early: a search there hit the time cap.' : '');
  return n;
}

// The files can change under us — another computer's run, synced in — so the list is read
// again whenever the Bookmarks page is shown, and the badges redrawn in place.
function watchBookmarksPage(){
  const sec = document.getElementById('bookmarks');
  if(!sec) return;
  new MutationObserver(async () => {
    if(sec.hidden) return;
    await loadMeta();
    prune().catch(() => {});
    for(const card of document.querySelectorAll('#bookmarklist .bookmark[data-bm]')) refreshBadge(card.dataset.bm);
  }).observe(sec, { attributes: true, attributeFilter: ['hidden'] });
}

// Redraws one card's badge in place: redrawing the list would scroll it away.
async function refreshBadge(id){
  if(APP?.currentScreen?.() !== 'bookmarks') return;
  const card = document.querySelector(`#bookmarklist .bookmark[data-bm="${CSS.escape(id)}"]`);
  if(!card) return;
  const b = (await store.getBookmarks()).find(x => x.id === id);
  const deck = b && await store.getDeck(b.deckId);
  card.querySelector('.bm-prep')?.remove();
  const n = b && badgeFor(b, deck);
  if(n) (card.querySelector('.bm-tags') || card.querySelector('.bm-head'))?.appendChild(n);
}

// ---- the Analyze screen ----
let rowInfo = null;
// The row is in the markup on both bookmark screens (Analyze and Trim: the same features on
// every bookmark); the one on screen is the one drawn into.
function prepRow(){
  return document.getElementById(APP?.currentRoute?.().screen === 'trim' ? 'trimprep' : 'compareprep');
}

async function onAnalyzeOpen(info){
  const row = prepRow();
  rowInfo = info;
  row.replaceChildren();
  row.hidden = true;
  if(!info?.bmId) return;
  const m = META.get(info.bmId);
  const queued = Q.queuedIds().has(info.bmId);
  const state = screenState(m, info);
  if(!state && !queued) return;
  let used = 0;
  if(state === 'ready'){
    const rec = await getRecord(info.bmId).catch(() => null);
    if(rowInfo !== info) return;
    used = rec ? E.primeSearches(rec.entries.map(e => ({ ...e, depth: rec.depth }))) : 0;
  }
  if(state === 'ready' && !used) return;          // the record could not be read
  drawRow(row, info, m, state, queued);
}

// A section of its own in the left sidebar, apart from the screen's other controls (mixed in,
// it would be confusing): its heading, then one line of what there is.
function drawRow(row, info, m, state, queued){
  row.replaceChildren();
  row.hidden = false;
  // "Pre-analyzed", and no date: the depth is what matters.
  row.appendChild(el('div', 'sidetitle', 'Pre-analyzed'));
  // The gauge in the sidebar's icon column, "d26 Analyzed…" in line with the text above.
  const txt = el('span', 'prep-text prep-side');
  const icon = el('span', 'prep-badge' + (state === 'ready' ? '' : ' stale'));
  const gauge = el('span', 'navicon');
  gauge.innerHTML = GAUGE;
  // Pre-analyzed or not, nothing in between: an analysis this screen cannot use (another
  // depth, another Stockfish, or none set up) is no pre-analysis: no depth shown, one plain
  // line ("Not pre-analyzed.").
  const usable = state === 'ready';
  if(!usable && m) icon.hidden = true;
  if(m) icon.appendChild(document.createTextNode(`d${m.depth}`));
  else icon.innerHTML = BM.KIND_ICON.capped.replace('class="bi', 'class="bi ico-inline');   // the clock: not analyzed yet
  txt.appendChild(gauge);
  txt.appendChild(icon);
  txt.appendChild(document.createTextNode((icon.hidden ? '' : ' ') + (
    state === 'ready'
      ? `Analyzed at depth ${m.depth}`
        + (m.capped ? ' — one line stops early, the screen searches on from there.' : '.')
    : state === 'depth' || state === 'engine' ? 'Not pre-analyzed.'
    : '')
    + (queued ? (m ? ' A new analysis is in the queue.' : 'In the analysis queue.') : '')));
  row.appendChild(txt);
  // Deliberately no Re-analyze / Delete analysis here: those belong to the Analyze bookmarks
  // dialog, which already re-runs an analysis made at another depth or with another Stockfish,
  // and prune() drops the analysis of a bookmark that is gone. The row only says what there is.
}

/** A bookmark job finished: the screens that show its marks catch up. */
export function afterBookmarkJob(job){
  prune().catch(() => {});
  if(APP?.currentScreen?.() === 'bookmarks') for(const id of job.bmIds) refreshBadge(id);
  // The screen showing this bookmark takes the new answers at once (primed beside what it
  // already searched) and says so; a move already on the board stays where it is.
  if(rowInfo && job.bmIds.includes(rowInfo.bmId) && ['compare', 'trim'].includes(APP?.currentScreen?.()))
    onAnalyzeOpen(rowInfo).catch(() => {});
}

// ---- the Bookmarks page: the button and its dialog ----
function installBookmarksButton(){
  const bar = document.querySelector('#bookmarks header.bar');
  if(!bar || document.getElementById('bmprepbtn')) return;
  const b = el('button', 'ghost icon hdrbtn');
  b.id = 'bmprepbtn';
  b.type = 'button';
  b.title = 'Analyze your bookmarks ahead of time, so their Review screen opens with the searches done';
  b.innerHTML = GAUGE.replace('prep-icon', 'hdricon') + '<span class="hdrtext">Analyze bookmarks</span>';
  b.addEventListener('click', () => E.hasEngine() ? openDialog() : APP.sayEngineMissing(document.getElementById('bookmarksmsg')));
  // No Stockfish: grayed out with the reason as its tooltip, checked each time the page shows.
  const look = () => { const no = !E.hasEngine(); b.classList.toggle('disabled', no);
    b.title = no ? APP.ENGINE_MISSING : 'Analyze your bookmarks ahead of time, so their Review screen opens with the searches done'; };
  look();
  new MutationObserver(look).observe(document.getElementById('bookmarks'), { attributes: true, attributeFilter: ['hidden'] });
  // Into the bar's right-hand cell: the bar is a three-column grid (back | title | spacer),
  // and a fourth child wraps onto a line of its own.
  const cell = bar.querySelector('.spacer') || bar;
  cell.classList.add('prep-cell');
  cell.appendChild(b);
}

// What the dialog's Analyze button does, for the MCP: every analyzable bookmark, or one deck's.
export async function queueBookmarks({ deckIds = null, again = false } = {}){
  await loadMeta();
  const [ordered, decks] = await Promise.all([APP.bookmarksInOrder(), store.listDecks()]);
  const byId = new Map(decks.map(d => [d.id, d]));
  const ids = ordered.filter(b => (!deckIds || deckIds.includes(b.deckId))
    && byId.get(b.deckId) && APP.analyzeTargetOf(b, byId.get(b.deckId))).map(b => b.id);
  if(ids.length) Q.enqueueBookmarks({ bmIds: ids, depth: E.getDepth(), slots: 1, force: again, label: 'All bookmarks' });
  return { bookmarks: ids.length, depth: E.getDepth() };
}

async function openDialog(){
  await loadMeta();
  const route = APP.currentRoute();
  const scope = route.screen === 'bookmarks' ? route.id || null : null;
  const [ordered, decks] = await Promise.all([APP.bookmarksInOrder(), store.listDecks()]);
  const deckById = new Map(decks.map(d => [d.id, d]));
  // Only cards with an Analyze button can be prepared — what that button would open.
  const items = [];
  for(const b of ordered){
    const deck = deckById.get(b.deckId);
    const target = deck && APP.analyzeTargetOf(b, deck);
    if(target) items.push({ b, deck, target });
  }
  const groups = [];
  for(const it of items){
    let g = groups.find(x => x.deck.id === it.deck.id);
    if(!g) groups.push(g = { deck: it.deck, items: [] });
    g.items.push(it);
  }
  // All ticked unless the dialog was opened from one deck: what is ticked is
  // what runs, never "nothing ticked means everything".
  const picked = new Set(scope ? [scope] : groups.map(g => g.deck.id));

  const wrap = el('div', 'an-overlay');
  const card = el('div', 'an-card');
  wrap.appendChild(card);
  const head = el('div', 'an-head');
  head.appendChild(el('h3', null, 'Analyze bookmarks'));
  const close = el('button', 'ghost modal-x');
  close.innerHTML = ICONS.close;
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close (Esc)';   // the × of every modal
  head.appendChild(close);
  card.appendChild(head);
  card.appendChild(el('p', 'an-sub',
    'Each bookmark\'s Review screen, searched ahead of time so it opens with the work done: Stockfish\'s two best moves '
    + '(and yours when it is not one of them), then the best moves after each of Stockfish\'s, as far as '
    + '“Best until move” goes (Settings). For a Long line or a Smart Trim card, every position of '
    + 'the line its Review screen shows. It runs in the background '
    + 'with the deck analysis. Nothing is written to your PGN files — you still choose on the Review screen.'));

  const opts = el('div', 'an-row');
  // ONE depth for everything, set in one place (Settings → Engine). Shown here, not chosen; the select stays, unshown,
  // holding that one value, so the code around it keeps its shape.
  const depthSel = el('select');
  depthSel.appendChild(new Option(String(E.getDepth()), String(E.getDepth())));
  const depthTxt = el('span', 'an-sub', `Depth ${E.getDepth()} (Settings › Analysis)`);
  const slotsInp = el('input');
  slotsInp.type = 'number'; slotsInp.min = '1'; slotsInp.max = '16'; slotsInp.style.width = '4em';
  // No "Searches at once": one engine on every core (kept, unshown, at 1).
  slotsInp.value = '1';
  opts.append(depthTxt);
  card.appendChild(opts);
  const depthNote = el('p', 'an-note', '');
  card.appendChild(depthNote);

  const list = el('div', 'an-decks');
  card.appendChild(list);
  const estimate = el('p', 'an-note', '');
  card.appendChild(estimate);
  const actions = el('div', 'an-actions');
  card.appendChild(actions);
  document.body.appendChild(wrap);
  const teardown = () => wrap.remove();
  close.addEventListener('click', teardown);

  const tag = E.engineTag();
  const isDone = (it, d) => {
    const m = META.get(it.b.id);
    return answersTarget(m, it.target) && m.depth === d && m.tag === tag;
  };
  const chosenItems = () => groups.filter(g => picked.has(g.deck.id)).flatMap(g => g.items);

  const draw = () => {
    const d = Number(depthSel.value);
    depthNote.textContent = groups.some(g => g.items.some(it => {
      const m = META.get(it.b.id);
      return answersTarget(m, it.target) && !isDone(it, d);
    })) ? `The Review screen only opens with the work done when it was done at depth ${d}. The others keep their analysis, but they search live until they are analyzed again.` : '';
    list.replaceChildren();
    // The list's own switch: one box when all or none are ticked, both buttons in between.
    if(groups.length > 1){
      const top = el('div', 'an-deck an-all');
      const setAll = on => { picked.clear(); if(on) for(const g of groups) picked.add(g.deck.id); draw(); };
      if(picked.size === groups.length || !picked.size){
        const on = picked.size > 0;
        const box = el('label', 'an-all-box');
        const c = el('input');
        c.type = 'checkbox';
        c.checked = on;
        c.addEventListener('change', () => setAll(!on));
        box.append(c, document.createTextNode(on ? ' Unselect all' : ' Select all'));
        top.appendChild(box);
      } else {
        top.append(pill('check', 'Select all', 'sm', () => setAll(true)), pill('close', 'Unselect all', 'sm', () => setAll(false)));
      }
      list.appendChild(top);
    }
    for(const g of groups){
      const row = el('div', 'an-deck' + (picked.has(g.deck.id) ? ' an-picked' : ''));
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = picked.has(g.deck.id);
      chk.tabIndex = -1;
      const toggle = () => { picked.has(g.deck.id) ? picked.delete(g.deck.id) : picked.add(g.deck.id); draw(); };
      chk.addEventListener('click', e => { e.stopPropagation(); toggle(); });
      row.addEventListener('click', toggle);
      const ready = g.items.filter(it => isDone(it, d)).length;
      // Done at another depth (or with another Stockfish): kept, but not what Analyze uses,
      // so it is not "analyzed" here. Said, or the card's badge reads as a contradiction.
      const other = new Map();
      for(const it of g.items){
        const m = META.get(it.b.id);
        if(!answersTarget(m, it.target) || isDone(it, d)) continue;
        const name = m.tag === tag ? `d${m.depth}` : 'another Stockfish';
        other.set(name, (other.get(name) || 0) + 1);
      }
      const otherText = [...other].map(([name, n]) => `${n} at ${name}`).join(' · ');
      row.append(chk,
        el('span', 'an-deck-name', `${g.deck.opening} (${g.deck.color === 'w' ? 'White' : 'Black'})`),
        el('span', 'an-deck-pct', plural(g.items.length, 'bookmark')),
        el('span', 'an-deck-pct' + (ready === g.items.length ? ' an-done-pct' : ''),
           ready === g.items.length ? 'All analyzed'
             : `${ready} at d${d}${otherText ? ' · ' + otherText : ''}`));
      list.appendChild(row);
    }
    if(!groups.length) list.appendChild(el('p', 'an-sub', 'No bookmark has a Review button, so there is nothing to analyze.'));

    const chosen = chosenItems();
    const toRun = chosen.filter(it => !isDone(it, d));
    const slots = 1;
    const learned = Number(get(learnKey(d), 0));
    estimate.textContent = !chosen.length ? ''
      : !toRun.length ? `All ${plural(chosen.length, 'bookmark')} selected are already analyzed at depth ${d}.`
      : `${learned > 0 ? 'Estimate' : 'Rough estimate'}: ${humanTime(plannedSeconds(toRun.map(it => it.b.id), d, Q.soloSec) / Q.speedup(slots))} — `
        + `${plural(toRun.length, 'bookmark')} at depth ${d}, one engine on every core`
        + (chosen.length > toRun.length ? `; ${chosen.length - toRun.length} already analyzed are skipped.` : '.');

    actions.replaceChildren();
    const start = pill('play', toRun.length ? `Add ${plural(toRun.length, 'bookmark')} to the queue` : 'Nothing to analyze', 'cta', () => {
      set(LS_DEPTH, depthSel.value);
      Q.enqueueBookmarks({ bmIds: toRun.map(it => it.b.id), depth: d, slots, force: false,
                           label: picked.size === 1 ? `${groups.find(g => picked.has(g.deck.id)).deck.opening} bookmarks` : 'All bookmarks' });
      teardown();
      Q.openQueue();
    });
    start.disabled = !toRun.length;
    actions.appendChild(start);
  };
  for(const c of [depthSel, slotsInp]) c.addEventListener('change', draw);
  draw();
}
