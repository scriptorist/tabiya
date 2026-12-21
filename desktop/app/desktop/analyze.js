// "Analyze this deck" — the desktop-only screen, and the point of the desktop app.
//
// Purpose: verify lines with a local engine and write the verdicts into the PGN files, where
// the Android app reads them.
//
// This module owns the UI and the decision about what to write. The searching is always in
// the main process (electron/analyze.js): there is no bundled engine, so analysis is
// DISABLED unless Settings names a Stockfish binary, and this dialog cannot be opened
// without one. The writing is the app's own writeEvalMarkers, which verifies every file
// and rolls the whole set back if one fails.
//
// WHICH engine is not asked here: it is a fact about the machine, not about one run, so it
// lives in Settings and this screen only reports what it is about to use.
//
// The screen writes as it goes and ends by MAKING the bookmarks, instead of printing a
// list the user would have to act on by hand. Two rules follow and both are load-bearing:
// **no [%tab ok …] is ever written by a run** (a judgement is a tap, and it lives on the
// bookmarks screen), and **nothing waits for a confirmation** (a long run must not be
// lost to a stray window close).
//
// The run does not live in the dialog. It belongs to a queue (below), so closing the
// dialog stops nothing and decks run one after another in the background. See "THE QUEUE".
import { Chess } from 'chess.js';
import * as E from '../src/engine.js';
import * as PW from '../src/pgnwrite.js';
import { currentEngine, engineOverrides, searchLimitMs, searchLimitMin, settleTo } from './engine-setting.js';
import { measuredKeys, plyOfFen, backwardOrder } from './measured.js';
import { walkMoves } from '../src/pgnlocate.js';
import { posKey } from '../src/repertoire.js';
import * as store from '../src/store.js';
import { installPrepared, runBookmarkJob, cancelBookmarkJob, bookmarkJobLines,
         afterBookmarkJob, bookmarkJobSeconds } from './prepared.js';
import { exportJob, importResults } from './remote.js';
import { ICONS, iconButton, inlineIcon } from '../src/icons.js';
import * as BM from '../src/bookmarks.js';
import './analyze.css';

const LS_DEPTH  = 'tabiya.desktop.depth';
const LS_SLOTS  = 'tabiya.desktop.slots';
const LS_THRESH = 'tabiya.desktop.bookmarkCp';
// A locked move is bookmarked again only when a search at the depth in Settings finds it costing
// this much, and the lock is shallower (main.js › promoteEvalBookmarks). 0 = never.
const LS_REOPEN = 'tabiya.desktop.reopenCp';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text !== undefined) n.textContent = text;
  return n;
};
const get = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const set = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } };

// The estimate.
//
// Two things make a modelled figure wrong, and both were measured rather than
// reasoned about. First, seconds per search grow steeply with depth. Second, parallel
// searches do NOT scale with the slot count — on a 4-physical-core machine four
// concurrent depth-24 searches gave 3.14x throughput and eight gave 2.45x, so past the
// core count more slots are slower, not faster.
//
// Even with both, a modelled estimate can be out by 3.7x on a real deck (18 s predicted,
// 67 s actual) — opening positions are cheap, middlegames are not, and a deck is mostly
// the latter. So the model is only ever the FIRST guess: every completed run records what
// it actually cost at that depth, and that measured figure is used from then on.
const SOLO_SEC = { 20: 1.2, 22: 2.0, 24: 6.3, 26: 9.5, 28: 15, 30: 23, 32: 36, 34: 56, 36: 86 };
const SPEEDUP  = { 1: 1, 2: 1.9, 3: 2.6, 4: 3.14, 5: 3.0, 6: 2.8, 7: 2.6, 8: 2.45 };
// The Analyze screen's depths start lower than a deck run's (16–26); a guess for those two.
const PREP_SOLO_SEC = { 16: 0.4, 18: 0.7, ...SOLO_SEC };
let defaultSlots = 4;
// The first search is MultiPV 2 (for the runner-up), measured at 2.09x a MultiPV 1
// search; the restricted second search on disagreements comes on top.
const RANKED_STAGE = 2.4;

// The key's prefix changes whenever learned figures stop being comparable, so keys under
// another prefix are simply never read. `strong` is one engine on every core.
const learnKey = d => `tabiya.desktop.secPerPos.strong.d${d}`;

// Seconds per position at this depth, ignoring parallelism: measured if we have ever
// finished a run at this depth WITH THIS ENGINE, modelled otherwise. The two engines
// learn separately — one number covering both would be whichever ran last.
function costPerPosition(depth){
  const learned = Number(get(learnKey(depth), 0));
  if(learned > 0) return { secs: learned, measured: true };
  return { secs: (SOLO_SEC[depth] ?? 15) * RANKED_STAGE, measured: false };
}
// Always 1: there is ONE engine (every core), however many "searches at once" a job in an
// older format carries. SPEEDUP is kept as the record of a measurement.
const speedup = () => 1;

const humanTime = s => s < 90 ? `${Math.round(s)} s`
  : s < 5400 ? `${Math.round(s / 60)} min`
  : `${(s / 3600).toFixed(1)} h`;

// `expected` holds only the repertoire's moves, so the engine's own choice (exactly the
// move a "better-exists" finding is about) must be converted here. The value goes into a
// [%tab e …] marker; without the fallback a raw UCI would be written into the PGN files.
const sanOf = (pos, uci) => {
  const hit = pos.expected.find(x => x.uci === uci);
  if(hit) return hit.san;
  try {
    return new Chess(pos.fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4),
                                     promotion: uci[4] || undefined }).san;
  } catch { return uci; }
};

export function installAnalyze(app){
  if(!window.tabiyaDesktop) return;          // not the desktop shell; nothing to add

  // No Analyze action on the deck page (registerDeckAction): the Analysis page analyzes one
  // deck or many.


  // The queue: what a previous session left (paused), the header button that follows it,
  // and the two watchers.
  APP = app;
  installPage(app);
  // The dialog belongs to the screen it was opened on: otherwise Alt+← or the
  // mouse's back button left it floating over the next page. Same rule as the phone's overlays
  // in main.js showOnly().
  app.onScreenShown?.(r => { if(dialogView && r.screen !== dialogView.screen) dialogView.close(); });
  load();
  // Journals whose item is no longer queued (removed, archived, finished while closed) go.
  window.tabiyaDesktop.engine.pruneJournals?.(Q.jobs.map(j => j.id)).catch(() => {});
  Q.listeners.add(redrawAll);
  watchScreens();
  watchWrites(app);
  redrawAll();

  // Prepared bookmark analysis: a second kind of job in this same queue.
  window.tabiyaDesktop.engine.defaults().then(d => { defaultSlots = d.slots; }).catch(() => {});
  installPrepared(app, {
    enqueueBookmarks, openQueue, speedup, soloSec: PREP_SOLO_SEC,
    slotsDefault: () => defaultSlots,
    // The bookmarks a waiting or running job has not finished yet.
    queuedIds: () => new Set(Q.jobs.filter(j => j.kind === 'bookmarks')
      .flatMap(j => j.bmIds.filter(id => !j.doneIds.includes(id))))
  }).catch(e => console.warn('prepared analysis:', e.message || e));

  // Deliberately no "Bookmark what the analysis already found" button and no phone-style
  // "Find lines that reach −X": a run with thresholds set makes those bookmarks itself, with
  // no confirmation. A new threshold stays cheap because a position whose files already
  // hold a search at least this deep is skipped (see measuredKeys), so a second run at a
  // new threshold searches nothing and goes straight to the bookmarks. Chosen over
  // re-searching every time.
}

// The two thresholds, as the dialog last left them.
//
// The second is the suboptimal-line scan's, kept on this screen with the first rather
// than in Settings. In PAWNS FROM THE REPERTOIRE'S SIDE, stored positive: 0.6 means
// "−0.6 or worse for the user" (see BM.weakPositions for the sign trap). The list stops
// at 1.0 by design: a line worse than that is not worth playing, so −1.0 or worse is the
// last question worth a menu entry. 0.1 is the floor because the markers record one
// decimal.
const LS_WEAK = 'tabiya.desktop.weakPawns';
const WEAK_CHOICES = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
const weakPawns = v => {
  const n = Number(v);
  return WEAK_CHOICES.includes(n) ? n : n > 1 ? 1 : 0.6;
};

// The promotion, reported where the user is looking.
function promotionLine(r, cp){
  if(!r) return '';
  const at = (cp / 100).toFixed(2);
  const scope = cp ? ` of ${at} or more` : '';
  if(!r.found)
    // A smaller gap is still counted in the queue's "better moves", so it is named here, or
    // the two lines read as a contradiction.
    return `No disagreement${scope} is recorded in this deck's files.`
      + (r.below ? ` ${r.below} smaller ${r.below === 1 ? 'one is' : 'ones are'} under ${at}.` : '');
  // Every skip is a different kind of "already answered", and saying which is what
  // stops "44 found, 0 bookmarked" reading as a broken button.
  const why = [];
  if(r.existing)  why.push(`${r.existing} already bookmarked`);
  if(r.validated) why.push(`${r.validated} locked in your files`);
  why.push(...notDrilledWhy(r));
  const tail = why.length ? ` (${why.join(', ')})` : '';
  const below = r.below
    ? ` ${r.below} more ${r.below === 1 ? 'is' : 'are'} under ${at}.` : '';
  // Locked moves a deeper search reopened: among the ones bookmarked, named.
  const reopened = r.reopened
    ? ` ${r.reopened} of them ${r.reopened === 1 ? 'is a locked move' : 'are locked moves'} a search at your depth reopened.` : '';
  return `🔖 ${r.added} bookmarked out of ${r.found} disagreement`
       + `${r.found === 1 ? '' : 's'}${scope}${tail}.${reopened}${below}`;
}

// Findings on moves the drill does not ask (main.js › notDrilled), split by reason. Not one
// count "on a move this deck no longer plays": that would read as stale leftovers, which they are not.
function notDrilledWhy(r){
  const out = [];
  if(r.firstMove) out.push(`${r.firstMove} on your first move, which is not drilled`);
  if(r.sideLine)  out.push(`${r.sideLine} on a side line (only your main move is compared)`);
  if(r.offTree)   out.push(`${r.offTree} on a move the drill does not ask (a reference variation or a move marked ?)`);
  return out;
}

// The suboptimal-line scan, in one sentence. Moved here from main.js with the scan itself.
function weakLine(r, pawns){
  if(!r) return '';
  const at = pawns.toFixed(1);
  if(!r.measured)
    return 'No evaluations are recorded in this deck\'s files, so no line could be judged.';
  if(!r.found)
    return `📉 No line in this deck reaches −${at} or worse for you, across `
         + `${r.measured} measured position${r.measured === 1 ? '' : 's'}.`;
  const why = [];
  if(r.existing)  why.push(`${r.existing} already bookmarked`);
  if(r.validated) why.push(`${r.validated} already validated in your files`);
  why.push(...notDrilledWhy(r));
  // One card per DECISION, not one per ply. Said out loud, because otherwise
  // "3 bookmarked out of 13" reads as ten findings silently lost: they are on the three
  // cards.
  if(r.merged)    why.push(`${r.merged} further along a line already flagged`);
  const tail = why.length ? ` (${why.join(', ')})` : '';
  return `📉 ${r.added} bookmarked out of ${r.found} position${r.found === 1 ? '' : 's'} `
       + `reaching −${at} or worse for you${tail}.`;
}

// What a run can skip lives in measured.js, pure, so the tests can reach it.

// ======================================================================
// THE QUEUE — the run lives here, not in the dialog
// ======================================================================
//
// Deck analyses run in the background, one after another, and the rest of the app stays
// usable (a large deck can take hours). The dialog only sets a run up; the run belongs to
// this queue, which outlives every screen. The rules:
//
//   * each queued deck keeps the settings it was added with (depth, searches at once,
//     both thresholds): changing the dialog later does not touch a deck already waiting;
//   * a queue left behind when Tabiya closed comes back PAUSED, and the CPU is not touched
//     until the user resumes it;
//   * a finished deck leaves a notice: a dot on the header button, and one line per deck
//     on the Analysis page (the full summary on hover) until the next visit. Seeing the
//     page is what clears them; no ✕, no per-deck Dismiss;
//   * one search fewer while the user is on a screen with its own engine.
//
// PAUSE IS A STOP THAT KEEPS ITS PLACE. The main process is cancelled after the
// searches already running (nothing half-searched is thrown away), and Resume starts the
// deck again. That costs nothing, because every result is already in the files and
// measuredKeys skips it; what the files cannot say — positions that capped or came back
// unscored, which carry no full-depth marker — is remembered in the job (`tried`), so a
// resumed run does not pay five more minutes for each of them.
//
// Writes are BACKGROUND writes (writeEvalMarkers' `background`): they queue behind
// the user's own writes, never become the operation Undo takes back, and a user write
// that was computed from an older copy of a file gets this run's markers put back
// (watchWrites below).
// The order a deck run searches in: see runSegment.
const SEARCH_BACKWARDS = true;

const LS_QUEUE = 'tabiya.desktop.analysisQueue';

const Q = {
  jobs: [],          // [job], the head is the one that runs
  notices: [],       // finished decks: unseen until the page shows them, gone the visit after
  running: null,     // the job whose search is in flight
  busy: false,       // the user is on a screen with its own engine
  listeners: new Set()
};
let jobSeq = 0;
const newId = () => `${Date.now().toString(36)}-${(jobSeq++).toString(36)}`;

// What survives a restart. Everything else in a job is rebuilt when it next runs.
const PERSIST = ['id', 'deckId', 'opening', 'color', 'depth', 'slots', 'threshCp', 'weakPawns', 'reopenCp', 'seconds', 'held',
                 'done', 'tried', 'cappedItems', 'tally', 'wrote', 'elapsedMs', 'unscoredN', 'slowN',
                 // a bookmarks job
                 'kind', 'bmIds', 'force', 'doneKeys', 'label', 'doneIds', 'prepared', 'cappedN', 'already', 'skipped', 'sharedN', 'reusedN', 'failedN', 'shortLines', 'longLines', 'wonPawns', 'resolvedN'];
function save(){
  try {
    localStorage.setItem(LS_QUEUE, JSON.stringify({
      jobs: Q.jobs.map(j => Object.fromEntries(PERSIST.map(k => [k, j[k]]))),
      notices: Q.notices
    }));
  } catch { /* private mode: the queue simply does not survive a restart */ }
}
function load(){
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(LS_QUEUE) || 'null'); } catch { raw = null; }
  if(!raw) return;
  Q.jobs = (raw.jobs || []).filter(j => j?.deckId || (j?.kind === 'bookmarks' && j.bmIds?.length))
    .map(j => freshJob(j));
  Q.notices = Array.isArray(raw.notices) ? raw.notices : [];
  // By design, a queue that outlived the app comes back paused, whatever it was.
  for(const j of Q.jobs) j.held = true;
}

function freshJob(j){
  return {
    done: 0, tried: [], cappedItems: [], elapsedMs: 0, unscoredN: 0,
    tally: { confirmed: 0, 'better-exists': 0, unscored: 0, capped: 0 },
    wrote: { places: 0, replaced: 0, kept: 0, unsaved: 0 },
    ...(j.kind === 'bookmarks' ? { doneIds: [], prepared: 0, cappedN: 0, already: 0, skipped: 0, failedN: 0 } : {}),
    ...j,
    // Never persisted: what the current segment is doing.
    // A bookmarks job knows its size up front; a deck's is counted when it next runs.
    total: j.kind === 'bookmarks' ? (j.bmIds?.length || 0) : (j.done || 0), left: null, writeErr: null, stop: null, error: null, written: []
  };
}

const notify = () => { for(const fn of Q.listeners) try { fn(); } catch(e){ console.warn(e); } };
const changed = () => { save(); notify(); };
// Like a browser's downloads manager whose items can also be moved: every item can be
// paused on its own (`held`) and moved anywhere. The one that runs is the FIRST item not
// held. "Paused" means one thing only: a held card.
const head = () => Q.jobs.find(j => !j.held) || null;
const allHeld = () => Q.jobs.length > 0 && Q.jobs.every(j => j.held);
const jobFor = deckId => Q.jobs.find(j => j.kind !== 'bookmarks' && j.deckId === deckId) || null;
const noticeFor = deckId => Q.notices.find(n => n.kind !== 'bookmarks' && n.deckId === deckId) || null;
// What a job is called on the banner, the page and its notice.
const jobName = j => j.kind === 'bookmarks' ? j.label : `${j.opening} (${sideName(j.color)})`;

let APP = null;

function enqueue(deck, opts){
  if(jobFor(deck.id)) return jobFor(deck.id);
  // A new run of the same deck replaces its old notice: that summary is about to be stale.
  Q.notices = Q.notices.filter(n => n.deckId !== deck.id);
  const job = freshJob({ id: newId(), deckId: deck.id, opening: deck.opening, color: deck.color,
                         ...opts });
  if(allHeld()) job.held = true;        // everything is paused: it waits with the rest
  Q.jobs.push(job);
  changed();
  pump();
  return job;
}

// Prepared bookmark analysis. A bookmark already waiting in another job is left
// to it, unless this one is a re-analysis (`force`), which goes in regardless.
// ONE ITEM PER DECK, never all bookmarks in one item, so a deck's bookmarks can be paused
// or moved on their own. A bookmark id
// starts with its deck id (BM.bookmarkId), which is how they are split.
const deckOfBm = id => String(id).split('|')[0];
const deckLabel = deckId => {
  const m = /^(.*)-([wb])$/.exec(deckId);
  return m ? `${m[1]} (${sideName(m[2])})` : deckId;
};
function enqueueBookmarks({ bmIds, depth, slots, force = false, label }){
  const waiting = new Set(Q.jobs.filter(j => j.kind === 'bookmarks' && !j.force && j.depth === depth)
    .flatMap(j => j.bmIds.filter(id => !j.doneIds.includes(id))));
  const ids = force ? [...bmIds] : bmIds.filter(id => !waiting.has(id));
  if(!ids.length) return null;
  const byDeck = new Map();
  for(const id of ids){
    const d = deckOfBm(id);
    if(!byDeck.has(d)) byDeck.set(d, []);
    byDeck.get(d).push(id);
  }
  // Analyze only ever uses the depth in Settings, so a waiting item at another depth would
  // spend hours on files nothing reads: it goes.
  Q.jobs = Q.jobs.filter(j => j === Q.running || j.kind !== 'bookmarks' || j.depth === depth);
  let first = null;
  for(const [d, list] of byDeck){
    const job = freshJob({ id: newId(), kind: 'bookmarks', bmIds: list, depth, slots, force,
                           label: byDeck.size === 1 && list.length === 1 && label ? label : `Bookmarks · ${deckLabel(d)}` });
    if(allHeld()) job.held = true;      // everything is paused: it waits with the rest
    // Ahead of the decks: minutes of work the user is waiting for, against hours they are not.
    const at = Q.jobs.findIndex(j => j.kind !== 'bookmarks');
    if(at < 0) Q.jobs.push(job); else Q.jobs.splice(at, 0, job);
    first = first || job;
  }
  changed();
  reconsider();
  pump();
  return first;
}
const cancelRun = job => job.kind === 'bookmarks' ? cancelBookmarkJob()
                                                  : window.tabiyaDesktop.engine.cancel();

// Pause all and Resume all: every card, so a card is only ever running, waiting or paused.
function pause(){
  if(allHeld()) return;
  for(const j of Q.jobs) j.held = true;
  if(Q.running && !Q.running.stop){ Q.running.stop = 'pause'; cancelRun(Q.running); }
  changed();
}
function resume(){
  if(!Q.jobs.some(j => j.held)) return;
  for(const j of Q.jobs){ j.held = false; j.error = null; }
  changed();
  reconsider();
  pump();
}
// Stop the HEAD: what it found stays in the files and is bookmarked, and the next deck
// starts (unless the queue is paused). A deck that is only waiting is just taken off.
// One item held or let go. Holding the one that runs pauses it the same way the
// whole queue pauses — after the searches already running — and the next item starts.
function holdJob(job){
  if(job.held) return;
  job.held = true;
  if(Q.running === job){ job.stop = 'pause'; cancelRun(job); }
  changed();
}
function releaseJob(job){
  if(!job.held) return;
  job.held = false;
  job.error = null;
  changed();
  reconsider();
  pump();
}
// After an item is let go or moved: when the item that should run is no longer the one
// running, the running one steps aside (kept, not held) and pump starts the right one.
function reconsider(){
  if(Q.running && head() !== Q.running && !Q.running.stop){
    Q.running.stop = 'pause';
    cancelRun(Q.running);
  }
}
async function stopJob(job){
  if(Q.running === job){ job.stop = 'stop'; cancelRun(job); changed(); return; }
  const i = Q.jobs.indexOf(job);
  if(i < 0) return;
  Q.jobs.splice(i, 1);
  changed();
  // A paused deck that had already searched something still earns its bookmarks.
  if(job.done){ await finish(job, { stopped: true }); changed(); }
}
// One deck at a time, in order, never while paused.
let pumping = false;
const jobArchived = job => !!APP?.deckArchived?.(job.kind === 'bookmarks' ? deckOfBm(job.bmIds[0]) : job.deckId);

async function pump(){
  if(pumping || Q.running) return;
  pumping = true;
  try {
    while(head()){
      const job = head();
      // An archived deck is read-only: its item leaves the queue unrun.
      if(jobArchived(job)){ Q.jobs.splice(Q.jobs.indexOf(job), 1); changed(); continue; }
      Q.running = job;
      // Cleared HERE, when the item starts, and nowhere later: a pause that lands while the item
      // is still planning (reading its deck, its bookmarks) must not be lost. Clearing it after
      // planning (in runSegment or runBookmarkJob) made the item run on.
      job.stop = null;
      notify();
      let outcome;
      try {
        // Saved on every bookmark: they are minutes apart, so a restart loses none of them.
        outcome = job.kind === 'bookmarks'
          ? await runBookmarkJob(job, APP, { busy: () => Q.busy, speedup, soloSec: PREP_SOLO_SEC,
                                             progress: () => { save(); notify(); } })
          : await runSegment(job);
      }
      catch(e){ outcome = { error: e.message || String(e) }; }
      Q.running = null;
      // Paused: the whole queue (stop here), or this item only — held, or stepping aside
      // for one moved above it — and the loop goes on with the next.
      if(outcome.paused){ changed(); continue; }
      // Archived while it ran: the write was refused; drop the item, do not pause the queue.
      if(outcome.error && jobArchived(job)){ Q.jobs.splice(Q.jobs.indexOf(job), 1); changed(); continue; }
      if(outcome.error){
        // A failure that is not about one position (no engine, the deck gone) would fail
        // the next deck the same way, so the queue pauses on it and says why.
        job.error = outcome.error;
        for(const j of Q.jobs) j.held = true;
        changed();
        break;
      }
      Q.jobs.splice(Q.jobs.indexOf(job), 1);
      await finish(job, { stopped: outcome.stopped, nothing: outcome.nothing });
      job.finishedRun = !outcome.stopped;   // Ctrl+Z never brings back what ran to its end
      changed();
    }
  } finally { pumping = false; }
}

// Searches the part of the deck the files do not already answer. Resolves with
// { paused } | { stopped } | { nothing } | {} when it ran to the end.
// Every position a deck run searches: the cards (a side line's move is a repertoire move
// too), and the repertoire's FIRST move (never drilled, so never a card), so every move of a
// line has a number from the files. Its marker raises no bookmark: off the tree for every
// promote.
// ONE list for the run, the deck's status and the dialog's estimate.
function searchPositions(deck){
  const positions = (deck.cards || []).map(c => ({ key: c.key, fen: c.fen, expected: [...c.expected, ...(c.side || [])] }));
  const cardKeys = new Set(positions.map(p => p.key));
  const firsts = new Map();
  for(const src of deck.sources || []){
    try {
      walkMoves(src.text, ev => {
        const [, turn, , , , full] = ev.fen.split(' ');
        if(turn !== deck.color || full !== '1') return undefined;
        const key = posKey(ev.fen);
        if(cardKeys.has(key)) return undefined;
        const m = new Chess(ev.fen).move(ev.san);
        const uci = m.from + m.to + (m.promotion || '');
        if(!firsts.has(key)) firsts.set(key, { key, fen: ev.fen, expected: [] });
        const f = firsts.get(key);
        if(!f.expected.some(x => x.uci === uci)) f.expected.push({ san: m.san, uci });
        return undefined;
      });
    } catch { /* a file that does not parse adds nothing */ }
  }
  positions.push(...firsts.values());
  return positions;
}

// What a deck item searches next, in the order it searches it (its own function, so the
// server export plans exactly what a local run would search).
function segmentPlan(job, deck, markerId){
  // A side line's move ([%tab side]) is a repertoire move too: measured, and written,
  // like a second reply where the files disagree (one search answers both).
  const positions = searchPositions(deck);
  const byKey = new Map(positions.map(p => [p.key, p]));
  // A job in an older format has no `seconds`, and keeps the rule it was queued under.
  // "Search again" (`force`): every position is searched, whatever the files hold
  // at this depth, and its result REPLACES an equal-depth marker (replaceEqual below).
  // What the files cannot then say is which positions this job has already re-searched,
  // so the job remembers them (`doneKeys`) and a resumed run goes on where it was.
  const skip = job.force ? new Set(job.doneKeys || [])
    : measuredKeys(deck, positions, markerId, job.depth, { seconds: job.seconds !== false });
  const tried = new Set(job.tried);
  // BACKWARDS along the lines (measured.js › backwardOrder): one engine keeps its hash, and
  // a position searched after the moves that follow it builds on them. Earliest-first is not
  // needed for a stopped run: every result is saved and a stopped run resumes where it was.
  const open = positions.filter(p => !skip.has(p.key) && !tried.has(p.key));
  const toSearch = SEARCH_BACKWARDS ? backwardOrder(deck.lines, open)
    : open.sort((a, b) => plyOfFen(a.fen) - plyOfFen(b.fen));
  return { positions, byKey, toSearch };
}

// `answers`: an import of a server run — the same segment, answered from the book
// (electron/answers.js) instead of Stockfish; a position the book cannot answer stays open.
async function runSegment(job, { answers = false } = {}){
  const engine = E.hasEngine() ? await currentEngine() : null;
  if(!engine?.path) throw new Error('No Stockfish is set up — Settings › Analysis.');
  const markerId = engine.id || E.ENGINE_ID;
  const deck = await currentDeck(job.deckId);
  if(!deck) throw new Error(`${job.opening} is no longer in your folder.`);
  const { byKey, toSearch } = segmentPlan(job, deck, markerId);
  job.total = job.done + toSearch.length;
  if(!toSearch.length) return { nothing: !job.done };
  // Paused while planning: nothing has started, nothing to throw away.
  if(job.stop) return job.stop === 'pause' ? { paused: true } : { stopped: true };

  // ---- writing as it goes, in the background ----
  // Batched, never per position: each write is a temp file, a read-back, a verify and a
  // swap PER FILE. A batch every BATCH results or every BATCH_MS, whichever comes first.
  // An import searches nothing, so nothing is lost by batching: its results go in batches of
  // 500 (each batch rolls back whole, as always). One write per result made the import of a
  // 1,435-position deck outlast the MCP call.
  // A LOCAL RUN BATCHES TOO: writing one result costs ~1 s of re-parsing the deck (measured:
  // 628 ms rebuilding the deck + 363 ms verifying the file; the disk itself 0.4 ms), so a
  // 1,435-position run spent ~21 of its 44 minutes writing. Every search goes first into the
  // item's JOURNAL (electron/answers.js › journaled, appended the moment it exists), so a crash
  // still loses nothing, and the PGNs are written every 2 minutes or 200 results, whichever
  // comes first, and at the end or a pause.
  const BATCH = answers ? 500 : 200, BATCH_MS = answers ? Infinity : 120000;
  let pending = [], lastFlush = Date.now(), flushing = Promise.resolve();
  const flush = (force) => {
    if(!pending.length) return flushing;
    if(!force && pending.length < BATCH && Date.now() - lastFlush < BATCH_MS) return flushing;
    const batch = pending;
    pending = [];
    lastFlush = Date.now();
    // Never rejects: a write that fails must not stop the searching.
    flushing = flushing.then(async () => {
      try {
        const r = await APP.writeEvalMarkers({ id: job.deckId, sources: [] }, batch,
                                             { background: true });
        job.wrote.places += r.places; job.wrote.replaced += r.replaced; job.wrote.kept += r.kept || 0;
        job.wrote.unsaved = (job.wrote.unsaved || 0) + (r.missed?.length || 0);   // moves in no file (see the summary)
        job.written.push(...batch);
        if(job.force) (job.doneKeys ||= []).push(...new Set(batch.map(q => q.fenKey)));
      } catch(e){ job.writeErr = e.message || String(e); }
    });
    return flushing;
  };

  // The measurements for one result (one per repertoire reply), or null when nothing was measured.
  const evalQuery = (c) => {
    if(c.status === 'unscored' || c.cp === undefined && c.mate === undefined) return null;
    const pos = byKey.get(c.key);
    if(!pos || !c.hisUci) return null;
    const ev = (cp, mate) => E.formatEval(cp, mate, deck.color);
    // '=' when the repertoire move IS the engine's choice; otherwise the move it wants and its worth.
    const best = c.bestUci && c.bestUci !== c.hisUci
      ? { san: sanOf(pos, c.bestUci), eval: ev(c.bestCp, c.bestMate) } : '=';
    // The runner-up on an agreement, and the depth the search REACHED.
    const alt = best === '=' && c.altUci
      ? { san: sanOf(pos, c.altUci), eval: ev(c.altCp, c.altMate) } : null;
    const d = c.depth || job.depth;
    const q = (uci, e, b, a) => ({ fenKey: c.key, san: sanOf(pos, uci), engine: markerId,
                                   depth: d, marker: PW.formatEvalMarker(e, d, markerId, b, a),
                                   ...(job.force ? { replaceEqual: true } : {}) });
    // The other repertoire replies where the files disagree, each against the engine's move
    // (or, in a tie at the top, against the best repertoire reply), from the same search.
    const others = (c.others || []).map(o => o.uci === c.bestUci
      ? q(o.uci, ev(o.cp, o.mate), '=', { san: sanOf(pos, c.hisUci), eval: ev(c.cp, c.mate) })
      : q(o.uci, ev(o.cp, o.mate), { san: sanOf(pos, c.bestUci), eval: ev(c.bestCp, c.bestMate) }, null));
    return [q(c.hisUci, ev(c.cp, c.mate), best, alt), ...others];
  };

  const planned = costPerPosition(job.depth).secs / speedup(job.slots);
  const startedDone = job.done;
  let saveTick = 0;
  const onProgress = ev => {
    // How deep the position in hand has got, so a long one shows progress
    // instead of looking stuck. Not saved: it means nothing after a restart.
    if(ev.type === 'searching'){
      job.searching = { depth: ev.depth, target: ev.target, sinceMs: ev.sinceMs };
      notify();
      return;
    }
    if(ev.type !== 'progress') return;
    job.searching = null;
    const c = ev.last;
    seen.add(c.key);
    job.tally[c.status] = (job.tally[c.status] || 0) + 1;
    if(c.status === 'unscored' && c.slow) job.slowN = (job.slowN || 0) + 1;
    else if(c.status === 'unscored') job.unscoredN++;
    if(c.capped){
      job.tally.capped = (job.tally.capped || 0) + 1;
      const pos = byKey.get(c.key);
      if(pos && c.hisUci)
        job.cappedItems.push({ fenKey: c.key, san: sanOf(pos, c.hisUci),
          eval: c.cp === undefined && c.mate === undefined ? null
                : E.formatEval(c.cp, c.mate, deck.color),
          reached: c.depth || 0, target: job.depth });
    }
    // No full-depth marker will say these were searched, so the job remembers them.
    if(c.capped || c.status === 'unscored') job.tried.push(c.key);
    const qs = evalQuery(c);
    // "Search again": a position counts as re-searched once its result is IN THE FILES
    // (writes are batched; see flush). One with nothing to write counts at once.
    if(job.force && !qs) (job.doneKeys ||= []).push(c.key);
    if(qs) pending.push(...qs);
    flush(false);

    job.done = startedDone + ev.done;
    // ONE figure while the run is going: the forecast leans on the measured rate
    // until it means something, and the measured rate takes over by 15% of the deck.
    const observed = ev.elapsedMs / 1000 / ev.done;
    const trust = Math.min(1, ev.done / Math.max(20, ev.total * 0.15));
    job.left = (ev.total - ev.done) * (trust * observed + (1 - trust) * planned);
    if(++saveTick % 10 === 0) save();
    notify();
  };

  // Which results came through a progress event. The run's own answer (`r`) and its
  // progress events travel on DIFFERENT Electron channels, with no order between them: the
  // answer can land first, `off()` runs, and the LAST event (the deck's first move, since the
  // search goes backwards) would never be written, leaving a missing eval and spurious Weak
  // line bookmarks. So every result in `r.results` that no event brought is handled the same way.
  const seen = new Set();
  const off = window.tabiyaDesktop.engine.onProgress(onProgress);
  let r;
  try {
    const run = window.tabiyaDesktop.engine.analyzeDeck({
      enginePath: engine.path, positions: toSearch, depth: job.depth, slots: job.slots,
      ...engineOverrides(),
      marginCp: 0,
      limitMs: searchLimitMs(),            // a search past it is skipped
      settleTo: settleTo(job.depth),       // deeper until the score holds
      ...(answers ? { answers: true } : { journalId: job.id, engineId: markerId })
    });
    // The user may be on a drill already, in which case the run starts one search down.
    setTimeout(applySlots, 300);
    r = await run;
    const late = (r.results || []).filter(c => !seen.has(c.key));
    for(const c of late) onProgress({ type: 'progress', last: c, done: seen.size + 1,
                                      total: toSearch.length, elapsedMs: r.elapsedMs });
  } finally {
    off();
    job.left = null;
    job.searching = null;
    await flush(true);
    await flushing;
  }
  job.elapsedMs += r.elapsedMs;
  // What it actually cost, per position, with parallelism divided back out — only from
  // a segment that finished, since a cancelled one has a truncated denominator.
  job.missingN = r.missing || 0;
  // (Not from an import: the server's speed is not this computer's.)
  if(!answers && !r.cancelled && r.results.length >= 5)
    set(learnKey(job.depth), ((r.elapsedMs / 1000) * speedup(job.slots) / r.results.length).toFixed(2));
  if(r.cancelled) return job.stop === 'pause' ? { paused: true } : { stopped: true };
  return {};
}

// The end of a deck: both thresholds and the capped positions become bookmarks, read back
// off the files (so this MUST come after the last write), and a notice is left.
async function finish(job, { stopped = false, nothing = false } = {}){
  // The item is over: its journal has nothing left to give.
  window.tabiyaDesktop.engine.dropJournal?.(job.id).catch(() => {});
  if(job.kind === 'bookmarks'){
    Q.notices.push({ id: job.id, kind: 'bookmarks', label: job.label, scope: job.scope || null,
                     lines: bookmarkJobLines(job, { stopped, nothing }), added: 0,
                     prepared: job.prepared, capped: job.cappedN, stopped, nothing,
                     ms: job.elapsedMs, seen: false, at: new Date().toISOString() });
    afterBookmarkJob(job);
    return;
  }
  const lines = [];
  const written = job.wrote.places + job.wrote.replaced;
  // "at least as deep", not "deeper": okStands keeps an existing marker at EQUAL depth.
  const keptLine = job.wrote.kept
    ? ` ${job.wrote.kept} left alone — your files already held a search at least as deep.` : '';
  lines.push(nothing
    ? 'Nothing needed searching — your files already hold every number at this depth.'
    // The time is the item's whole search, every run before a pause included.
    : (stopped ? `Stopped after ${humanTime(job.elapsedMs / 1000)} of searching. `
               : `Done in ${humanTime(job.elapsedMs / 1000)}. `)
      + (written ? `✓ ${written} evaluation${written === 1 ? '' : 's'} written`
                   + `${job.wrote.replaced ? ` (${job.wrote.replaced} replacing an older one)` : ''}.`
                 : 'Nothing new to write.')
      + keptLine);
  // A result whose move is in no file (e.g. a glued "15.Qxf4*" that otherwise kept a deck at
  // 1186/1187 through every run without a word). The file's PGN errors card names it.
  if(job.wrote.unsaved)
    lines.push(`⚠️ ${job.wrote.unsaved} result${job.wrote.unsaved === 1 ? '' : 's'} not saved: the move `
      + `${job.wrote.unsaved === 1 ? 'is' : 'are'} not in your files as Tabiya reads them. See PGN errors in this deck's bookmarks.`);
  if(job.writeErr)
    lines.push(`⚠️ A write failed: ${job.writeErr} Each batch rolls itself back whole, so `
      + 'nothing is half-written; running the deck again is safe and only searches what is missing.');

  let added = 0;
  try {
    const promo = await APP.promoteEvalBookmarks(await currentDeck(job.deckId),
                                                 { thresholdPawns: job.threshCp / 100,
                                                   // a job in an older format has none: the default
                                                   reopenPawns: (job.reopenCp ?? Number(get(LS_REOPEN, '50'))) / 100 });
    const weak = await APP.promoteWeakBookmarks(await currentDeck(job.deckId),
                                                { thresholdPawns: job.weakPawns });
    const cap = await APP.promoteCappedBookmarks(await currentDeck(job.deckId), job.cappedItems);
    const short = job.shortLines ? await APP.promoteShortBookmarks(await currentDeck(job.deckId)) : null;
    // Long and Winning lines: raised here, by the run, never by the scan.
    const long = job.longLines ? await APP.promoteLongBookmarks(await currentDeck(job.deckId), job.longLines) : null;
    const won = job.wonPawns ? await APP.promoteWonBookmarks(await currentDeck(job.deckId), job.wonPawns) : null;
    added = (promo?.added || 0) + (weak?.added || 0) + (cap?.added || 0) + (short?.added || 0)
          + (long?.added || 0) + (won?.added || 0);
    lines.push(promotionLine(promo, job.threshCp));
    lines.push(weakLine(weak, job.weakPawns));
    if(cap?.found) lines.push(cappedLine(cap, job.depth));
    if(short) lines.push(`\u{1F6A7} ${short.added} bookmarked out of ${short.found} line${short.found === 1 ? '' : 's'} `
      + `that end before move ${short.n}.`);
    if(long) lines.push(`\u{1F4CF} ${long.added} bookmarked out of ${long.found} line${long.found === 1 ? '' : 's'} `
      + `that go on past move ${long.n}.`);
    if(won) lines.push(`\u{1F3C6} ${won.added} bookmarked out of ${won.found} line${won.found === 1 ? '' : 's'} `
      + `that go on once you are ahead by ${Number(won.pawns).toFixed(1)}.`);
  } catch(e){
    lines.push('⚠️ The bookmarks could not be made — but every number is in your files, so '
      + `running this deck again searches nothing and makes them. (${e.message || e})`);
  }
  if(job.slowN)
    lines.push(`⏱ ${job.slowN} skipped: ${job.slowN === 1 ? 'its search took' : 'their searches took'} longer than `
      + `${searchLimitMin()} min (Settings › Analysis › Time limit per search). Re-run the deck to try them again.`);
  if(job.unscoredN)
    lines.push(`${job.unscoredN} could not be scored (a position already over, or a restricted `
      + 'search that returned no line — often a repetition rather than a refutation).');
  Q.notices.push({ id: job.id, deckId: job.deckId, opening: job.opening, color: job.color,
                   lines, added, stopped, nothing, ms: job.elapsedMs, written, seen: false,
                   at: new Date().toISOString() });
  APP.refreshAfterBackground?.().catch(() => {});
  // The page's per-deck numbers are a snapshot; a finished deck has just changed them.
  if(onPage()) APP.analysisOverview().then(o => { overview = o; queueView.draw(); }).catch(() => {});
}

function cappedLine(r, depth){
  const why = [];
  if(r.existing)  why.push(`${r.existing} already bookmarked`);
  if(r.validated) why.push(`${r.validated} already validated in your files`);
  why.push(...notDrilledWhy(r));
  return `⏱ ${r.added} bookmarked out of ${r.found} position${r.found === 1 ? '' : 's'} whose `
    + `search stopped early, before depth ${depth}`
    + (why.length ? ` (${why.join(', ')})` : '') + '.';
}

// ---- one search fewer while the user runs an engine on another screen ----
// The screens with an engine of their own: the drill and Analyze (compare).
const ENGINE_SCREENS = ['drill', 'compare'];
function applySlots(){
  const job = Q.running;
  if(!job) return;
  const n = Q.busy ? Math.max(1, job.slots - 1) : job.slots;
  window.tabiyaDesktop.engine.setSlots?.(n);
}
function watchScreens(){
  const check = () => {
    const busy = ENGINE_SCREENS.some(id => document.getElementById(id)?.hidden === false);
    if(busy !== Q.busy){ Q.busy = busy; applySlots(); notify(); }
  };
  const mo = new MutationObserver(check);
  for(const id of ENGINE_SCREENS){
    const n = document.getElementById(id);
    if(n) mo.observe(n, { attributes: true, attributeFilter: ['hidden'] });
  }
  check();
}

// ---- a user write that dropped this run's markers gets them back ----
// A screen can compute an edit from a copy of a file taken before the run's last batch;
// the write then lands without those markers. They are put back at once — evalEdits leaves
// every marker already there alone, so when nothing was dropped this writes nothing.
function watchWrites(app){
  app.onPgnWrite?.(({ deckId, background }) => {
    const job = Q.running;
    if(background || !job || job.deckId !== deckId || !job.written.length) return;
    app.writeEvalMarkers({ id: deckId, sources: [] }, job.written, { background: true })
      .catch(e => console.warn('analysis: markers not restored:', e.message || e));
  });
}

// ======================================================================
// What the user sees
// ======================================================================

const sideName = c => c === 'w' ? 'White' : 'Black';
// How far the position in hand has got. Past the target depth the search is going on
// until the score settles (settleTo), so "depth 32 of 30" would read as a bug.
const depthNow = s => s.depth > s.target
  ? `depth ${s.depth}, past ${s.target} until the score settles`
  : `depth ${s.depth} of ${s.target}`;
const summaryOf = job => {
  const pct = job.total ? Math.round(job.done / job.total * 100) : 0;
  const s = job.searching;
  return `${job.done} / ${job.total} (${pct}%)`
    + (job.left !== null && job.left !== undefined ? ` · about ${humanTime(job.left)} left` : '')
    // A long position says how far it has got rather than looking stuck.
    + (s && s.depth ? ` · this position: ${depthNow(s)}` : '');
};
const settingsOf = job => job.kind === 'bookmarks'
  ? `depth ${job.depth}` + (job.force ? ' · searched again' : '')
  : `depth ${job.depth} · bookmarks at `
  + `${job.threshCp ? (job.threshCp / 100).toFixed(2) : 'any gap'} and −${Number(job.weakPawns).toFixed(1)}`
  + (job.seconds === false ? ' · second-best moves not filled in' : '');

const cappedSpan = n => { const s = iconLine('span', null, `⏱ ${n} stopped early`); s.prepend('· '); return s; };
function countsRow(job){
  if(job.kind === 'bookmarks'){
    const row = el('div', 'an-counts');
    row.append(el('span', 'an-ok', `✓ ${job.prepared || 0} analyzed`),
      ...(job.already ? [el('span', null, `· ${job.already} already analyzed`)] : []),
      ...(job.cappedN ? [cappedSpan(job.cappedN)] : []),
      ...(job.skipped ? [el('span', null, `· ${job.skipped} nothing to analyze`)] : []));
    return row;
  }
  // The queue's words: "120/403 moves · 1.2 h", not the tallies.
  return el('div', 'an-counts', jobInfo(job));
}
function progressBar(job){
  const b = el('div', 'an-bar'); const f = el('i'); b.appendChild(f);
  f.style.width = (job.total ? job.done / job.total * 100 : 0) + '%';
  return b;
}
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

// A result line opens with an emoji that names its kind (notices saved in an older format do
// too). On screen it is drawn as a line icon; in a tooltip it is dropped.
const KIND_INLINE = k => BM.KIND_ICON[k].replace('class="bi', 'class="bi ico-inline');
const LEAD_ICONS = [['\u{1F516}', () => KIND_INLINE('engine')], ['\u{1F4C9}', () => KIND_INLINE('weak')],
  ['\u{1F6A7}', () => KIND_INLINE('short')], ['\u{1F4CF}', () => KIND_INLINE('long')],
  ['\u{1F3C6}', () => KIND_INLINE('won')], ['\u23F1', () => KIND_INLINE('capped')],
  ['\u26A0\uFE0F', () => inlineIcon('warn')], ['\u26A0', () => inlineIcon('warn')]];
function splitLead(text){
  for(const [emoji, icon] of LEAD_ICONS)
    if(text.startsWith(emoji)) return { icon: icon(), rest: text.slice(emoji.length).replace(/^\uFE0F?\s*/, '') };
  return { icon: '', rest: text };
}
const plainLine = text => splitLead(text).rest;
/** A line of text in `tag`, its leading emoji drawn as an icon. */
function iconLine(tag, cls, text){
  const n = el(tag, cls);
  const { icon, rest } = splitLead(text);
  if(icon) n.innerHTML = icon + ' ';
  n.appendChild(document.createTextNode(rest));
  return n;
}

// ---- the home banner: deliberately none ----
// The header button's count and pulse are enough. What a banner would say when a run
// FINISHED is a dot on that button (drawHeaderButton), until the queue has been seen.
// This only makes sure no #anbanners element is on the page.
function drawBanner(){
  document.getElementById('anbanners')?.remove();
}

// ---- the header door, after Bookmarks — ALWAYS there ----
// Not hidden with an empty queue: choosing the best moves is one of the app's two goals,
// so batch analysis and the status of every deck must be easy to find. Behind the door is
// the status of every deck as well as the queue.
function drawHeaderButton(){
  const bm = document.getElementById('bookmarksbtn');
  if(!bm) return;
  let b = document.getElementById('anqueuebtn');
  if(!b){
    b = el('button', 'ghost icon hdrbtn');
    b.id = 'anqueuebtn';
    b.type = 'button';
    b.title = 'Analysis';
    b.setAttribute('aria-label', 'Analysis');
    // A drawn gauge rather than an emoji, in currentColor like its neighbors.
    b.innerHTML = '<svg class="hdricon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
      + '<path fill="currentColor" d="M12 4a9 9 0 0 0-9 9 1 1 0 0 0 2 0 7 7 0 0 1 14 0 1 1 0 0 0 2 0 9 9 0 0 0-9-9Z"/>'
      + '<path fill="currentColor" d="M16.6 8.2a1 1 0 0 0-1.4-.1l-4.1 3.6a2 2 0 1 0 1.5 1.4l4-3.5a1 1 0 0 0 0-1.4Z"/>'
      + '<path fill="currentColor" d="M5 18h14a1 1 0 0 1 0 2H5a1 1 0 0 1 0-2Z"/></svg>'
      + '<span class="hdrtext">Analysis</span><span class="hdrcount"></span>';
    b.addEventListener('click', () => openAnalysis());
    bm.parentNode.insertBefore(b, bm.nextSibling);     // Learning · Bookmarks · Analysis
  }
  b.hidden = false;
  // No separate Queue button: this one pulses while something runs,
  // shows a dot when a run finished, and counts what is running or waiting.
  document.getElementById('anlistbtn')?.remove();
  const news = Q.notices.some(n => !n.seen);
  b.classList.toggle('an-running', !!Q.running && !allHeld());
  b.classList.toggle('an-news', news);
  b.title = news ? 'Analysis — a run has finished' : 'Analysis';
  b.querySelector('.hdrcount').textContent = Q.jobs.length ? String(Q.jobs.length) : '';
}

// ---- the queue view ----
let queueView = null;
// The wheel never reaches the screen behind an overlay (otherwise a wheel outside the
// modal, and sometimes on it, scrolled the home page). A wheel over something that can scroll that way scrolls it —
// `overscroll-behavior: contain` in analyze.css stops it chaining on at the end — and
// every other wheel is dropped.
function guardWheel(wrap){
  wrap.addEventListener('wheel', e => {
    for(let n = e.target; n && n !== wrap; n = n.parentElement){
      if(n.scrollHeight <= n.clientHeight + 1) continue;
      if(!/(auto|scroll)/.test(getComputedStyle(n).overflowY)) continue;
      const atTop = n.scrollTop <= 0, atEnd = n.scrollTop + n.clientHeight >= n.scrollHeight - 1;
      if((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atEnd)) return;
    }
    e.preventDefault();
  }, { passive: false });
}

let overview = null;          // [{ deck, a }] from APP.analysisOverview(), or null while loading

// A PAGE, not an overlay, like Bookmarks: a <section id="analysis"> registered with the
// shared router (registerScreen), so it is a history entry: ←, Esc, Alt+← and the mouse's
// back button leave it like any other screen, and a deck's Bookmarks opened from it come
// back to it. The window scrolls, so the deck list is not a box of its own with a
// scrollbar, and guardWheel is not needed here.
const PAGE = 'analysis';
let pageBody = null, qBody = null;
// The queue is a SECTION of the Analysis page, under the decks, with no page or top-bar
// button of its own. The keys go to the list clicked last (`zone`).
let qSect = null, zone = 'decks';
function installQueuePage(sec){
  qSect = el('div', 'an-qsect');
  qSect.appendChild(el('h2', 'sectionhead', 'Queue'));
  qBody = el('div', 'an-page an-qpage');
  qSect.appendChild(qBody);
  sec.appendChild(qSect);
  qSect.addEventListener('pointerdown', () => { zone = 'queue'; }, true);
  pageBody.addEventListener('pointerdown', () => { zone = 'decks'; }, true);
  window.addEventListener('keydown', onQueueKey, true);
  window.addEventListener('keydown', onAnalysisKey, true);
}
function installPage(app){
  const sec = el('section');
  sec.id = PAGE;
  sec.hidden = true;
  const bar = el('header', 'bar');
  const back = el('button', 'ghost back');
  back.type = 'button';
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back');
  back.addEventListener('click', () => history.back());
  bar.append(back, el('h2', null, 'Analysis'), el('span', 'spacer'));
  pageBody = el('div', 'an-page');
  sec.append(bar, pageBody);
  const host = document.getElementById('app');
  host.insertBefore(sec, document.getElementById('bookmarks'));
  app.registerScreen(PAGE, renderPage);
  installQueuePage(sec);
  queueView = { draw: () => {
    if(onPage()){ drawAnalysisPage(pageBody); drawQueue(qBody); }
  } };
}
const onPage = () => APP?.currentScreen?.() === PAGE;
// The queue's keys work on the Analysis page, once its list is the one clicked last.
const onQueue = () => onPage() && zone === 'queue';

// Every visit starts fresh: the numbers are read again and nothing is ticked.
async function renderPage(){
  overview = null;
  aClear();
  Q.notices = Q.notices.filter(n => !n.seen);
  drawAnalysisPage(pageBody);
  drawQueue(qBody);
  APP.analysisOverview().then(o => { overview = o; queueView.draw(); })
    .catch(e => { overview = []; console.warn(e); queueView.draw(); });
}

// A dialog left open would float over the page it leads to.
function openQueue(){
  dialogView?.close?.();
  zone = 'queue';
  const show = () => qSect?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  if(!onPage()){ APP.navigate({ screen: PAGE }); setTimeout(show, 300); } else show();
}
const openAnalysis = () => { dialogView?.close?.(); if(!onPage()) APP.navigate({ screen: PAGE }); };

// How long each item will take: the running item's own forecast, and for
// the others what is left to search at what a position costs at that depth. Worked out once
// per item and state, because a deck's markers have to be read; the page redraws when it has.
const ETA = new Map();          // job.id -> { stamp, secs }
const etaStamp = job => `${job.done}|${job.depth}|${(job.doneIds || []).length}`;
async function jobEstimate(job){
  if(job.kind === 'bookmarks') return { secs: bookmarkJobSeconds(job, PREP_SOLO_SEC), count: null };
  const deck = await store.getDeck(job.deckId);
  if(!deck) return { secs: 0, count: 0 };
  const engine = await currentEngine();
  const positions = searchPositions(deck);
  const skip = job.force ? new Set(job.doneKeys || [])
    : measuredKeys(deck, positions, engine.id || E.ENGINE_ID, job.depth, { seconds: job.seconds !== false });
  const tried = new Set(job.tried);
  const count = positions.filter(p => !skip.has(p.key) && !tried.has(p.key)).length;
  return { secs: count * costPerPosition(job.depth).secs, count };
}
let etaBusy = false;
async function fillEstimates(){
  if(etaBusy) return;
  etaBusy = true;
  let filled = false;
  try {
    for(const job of [...Q.jobs]){
      // The running item too, until its own run has a figure (an item started at
      // once has never been estimated while waiting, so its row would show no time at all).
      if((job === Q.running && job.left != null) || ETA.get(job.id)?.stamp === etaStamp(job)) continue;
      const stamp = etaStamp(job);
      try { ETA.set(job.id, { stamp, ...(await jobEstimate(job)) }); filled = true; }
      catch(e){ console.warn('queue estimate:', e.message || e); ETA.set(job.id, { stamp, secs: null, count: null }); }
    }
  } finally { etaBusy = false; }
  if(filled) notify();
}
// The running item keeps the estimate it had while waiting until its own run has measured
// something: a running row with no time at all is confusing.
const jobLeft = job => job === Q.running ? (job.left ?? ETA.get(job.id)?.secs ?? null) : (ETA.get(job.id)?.secs ?? null);

// ---- the queue section ----
// One card per item, selected like files (click, Ctrl, Shift, Ctrl+A) and moved by dragging or
// from the bar on top. The cards are kept and updated in place: a progress tick redraws this
// page several times a minute, and rebuilding it would drop a press or a drag halfway through.
const sel = new Set();          // job ids
let selAnchor = null;           // where a Shift range starts
let selCursor = null;           // the end of the range the keys are moving
let qDrag = null;               // { over, after } while cards are being dragged
const undoStack = [];
const qUi = { card: null, top: null, topKey: '', total: null, bar: null, list: null, empty: null, fin: null,
              finKey: null, els: new Map() };

const jobColor = job => job.color || /-([wb])$/.exec(deckOfBm(job.bmIds?.[0] ?? ''))?.[1] || null;
const jobType = job => job.kind === 'bookmarks' ? 'bookmarks' : 'decks';
// The filter's groups, dynamic as elsewhere: a group with one choice left filters nothing, so it
// goes, and a box switched off earlier for it no longer counts.
function queueGroups(){
  const count = pred => Q.jobs.filter(pred).length;
  return APP.dynamicGroups([
    { title: 'Color', items: [{ id: 'w', label: 'White', n: count(j => jobColor(j) === 'w') },
                              { id: 'b', label: 'Black', n: count(j => jobColor(j) === 'b') }] },
    { title: 'Type', items: [{ id: 'decks', label: 'Decks', n: count(j => jobType(j) === 'decks') },
                             { id: 'bookmarks', label: 'Bookmarks', n: count(j => jobType(j) === 'bookmarks') }] }
  ]).filter(g => g.items.length > 1);
}
function visibleJobs(){
  const f = APP.readFilter('queue');
  const offered = new Set(queueGroups().flatMap(g => g.items.map(it => it.id)));
  const off = id => offered.has(id) && f.off.has(id);
  return Q.jobs.filter(j => !off(jobColor(j)) && !off(jobType(j)) && (!f.q || APP.hasWord(jobName(j), f.q)));
}
const selectedJobs = () => Q.jobs.filter(j => sel.has(j.id));

// Before anything the user does here, for Ctrl+Z.
function remember(){
  undoStack.push({ order: [...Q.jobs], held: new Map(Q.jobs.map(j => [j, !!j.held])) });
  if(undoStack.length > 30) undoStack.shift();
}
function undoQueue(){
  const u = undoStack.pop();
  if(!u) return;
  const here = new Set(Q.jobs);
  const order = u.order.filter(j => !j.finishedRun);
  for(const j of order){
    if(!here.has(j)){ j.stop = null; Q.notices = Q.notices.filter(n => n.id !== j.id); }
    j.held = u.held.get(j);
  }
  Q.jobs = [...order, ...Q.jobs.filter(j => !u.order.includes(j))];
  changed();
  reconsider();
  pump();
}

// The selected cards at index `at` of the cards not selected, in their own relative order.
function placeSelected(at){
  const picked = selectedJobs();
  if(!picked.length) return;
  const rest = Q.jobs.filter(j => !sel.has(j.id));
  remember();
  Q.jobs = [...rest.slice(0, at), ...picked, ...rest.slice(at)];
  changed();
  reconsider();
}
const restBefore = i => Q.jobs.slice(0, i).filter(j => !sel.has(j.id)).length;
function nudgeSelected(by){
  const idx = Q.jobs.map((j, i) => sel.has(j.id) ? i : -1).filter(i => i >= 0);
  if(!idx.length) return;
  const at = by < 0 ? restBefore(idx[0]) - 1 : restBefore(idx[idx.length - 1]) + 1;
  if(at >= 0 && at <= Q.jobs.length - idx.length) placeSelected(at);
}
function togglePauseSelected(){
  const jobs = selectedJobs();
  if(!jobs.length) return;
  remember();
  if(jobs.some(j => !j.held)) jobs.forEach(holdJob);
  else jobs.forEach(releaseJob);
}
function deleteSelected(){
  const jobs = selectedJobs();
  if(!jobs.length) return;
  remember();
  sel.clear();
  jobs.forEach(j => void stopJob(j));
  queueView?.draw();
}
function quickestFirst(){
  remember();
  const left = j => jobLeft(j) ?? Infinity;
  Q.jobs = [...Q.jobs].sort((a, b) => left(a) - left(b));      // stable: ties keep their order
  changed();
  reconsider();
}

function selectOnly(id){ sel.clear(); sel.add(id); selAnchor = selCursor = id; }
function selectRange(toId){
  const vis = visibleJobs().map(j => j.id);
  const a = vis.indexOf(selAnchor), b = vis.indexOf(toId);
  if(a < 0 || b < 0) return selectOnly(toId);
  sel.clear();
  for(const id of vis.slice(Math.min(a, b), Math.max(a, b) + 1)) sel.add(id);
  selCursor = toId;
}
function clearSelection(){ sel.clear(); selAnchor = selCursor = null; }

function onQueueKey(e){
  if(!onQueue() || e.target.closest?.('input, textarea, select')) return;
  const done = () => { e.preventDefault(); e.stopImmediatePropagation(); queueView?.draw(); };
  const ctrl = e.ctrlKey || e.metaKey, k = e.key;
  if(ctrl && k.toLowerCase() === 'z' && undoStack.length){ undoQueue(); return done(); }
  if(ctrl && k.toLowerCase() === 'a'){
    visibleJobs().forEach(j => sel.add(j.id));
    return done();
  }
  if(k === 'Escape' && sel.size){ clearSelection(); return done(); }
  if(k === 'Delete' && sel.size){ deleteSelected(); return done(); }
  if(k === ' ' && sel.size){ togglePauseSelected(); return done(); }
  if(k !== 'ArrowUp' && k !== 'ArrowDown') return;
  const by = k === 'ArrowUp' ? -1 : 1;
  if(ctrl){ nudgeSelected(by); return done(); }
  const vis = visibleJobs().map(j => j.id);
  if(!vis.length) return;
  const at = vis.indexOf(selCursor);
  const to = vis[at < 0 ? 0 : Math.min(vis.length - 1, Math.max(0, at + by))];
  if(e.shiftKey && selAnchor) selectRange(to); else selectOnly(to);
  return done();
}

// "10/40 moves" and "36 min", from what each kind of item knows.
function jobInfo(job){
  const eta = ETA.get(job.id), books = job.kind === 'bookmarks';
  const done = books ? (job.doneIds || []).length : job.done;
  const total = books ? job.bmIds.length
    : job.total > done ? job.total
    : eta?.count != null ? done + eta.count : null;
  const left = jobLeft(job);
  const parts = [];
  if(total != null) parts.push(`${done}/${total} ${books ? 'bookmarks' : 'moves'}`);
  if(left === 0) parts.push('nothing to search');
  else if(left != null) parts.push(humanTime(left));
  return parts.join(' · ');
}

const QICONS = {
  top: '<path d="M5 4h14"/><path d="M12 20V9"/><path d="M7 14l5-5 5 5"/>',
  bottom: '<path d="M5 20h14"/><path d="M12 4v11"/><path d="M7 10l5 5 5-5"/>',
  play: '<path d="M7 5l12 7-12 7z" fill="currentColor"/>',
  pause: '<path d="M8 5v14"/><path d="M16 5v14"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>'
};
function qIcon(name){
  const s = el('span', 'an-ico');
  s.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" `
    + `stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${QICONS[name]}</svg>`;
  return s;
}
function qBtn(icon, text, cls, fn){
  const b = btn(text, cls, fn);
  b.prepend(qIcon(icon));
  return b;
}

function buildJobCard(job){
  const row = el('div', 'an-job');
  row.draggable = true;
  row.dataset.id = job.id;
  const color = jobColor(job);
  if(color) row.appendChild(APP.sideMark(color, 'sidestrip'));
  row.ui = { name: el('span', 'an-job-name'), info: el('span', 'an-job-info'), state: el('span', 'an-job-state'),
             err: el('div', 'an-job-err'), bar: el('div', 'an-bar'), fill: el('i'), stateKey: null };
  row.ui.err.hidden = row.ui.bar.hidden = true;
  row.ui.bar.appendChild(row.ui.fill);
  // Bookmarks items look different at a glance: a bookmark icon rather than a "Bookmarks ·" prefix,
  // and the card is a shade lighter.
  const title = el('span', 'an-job-title');
  if(job.kind === 'bookmarks'){
    row.classList.add('an-job-book');
    const mark = title.appendChild(el('span', 'an-job-bm'));
    mark.innerHTML = inlineIcon('bookmark');
  }
  title.appendChild(row.ui.name);
  row.append(title, row.ui.info, row.ui.state, row.ui.err, row.ui.bar);
  return row;
}
function updateJobCard(row, job){
  const { ui } = row, running = Q.running === job;
  row.classList.toggle('an-sel', sel.has(job.id));
  row.classList.toggle('an-job-run', running);
  row.classList.toggle('an-job-held', !!job.held && !running);
  ui.name.textContent = jobName(job).replace(/^Bookmarks · /, '');
  ui.info.textContent = jobInfo(job);
  const s = job.searching;
  row.title = settingsOf(job) + (running && s?.depth ? `\nThis position: ${depthNow(s)}` : '');
  const key = running ? (job.stop === 'pause' ? 'pausing' : job.stop === 'stop' ? 'stopping' : 'run') : job.held ? 'held' : '';
  if(key !== ui.stateKey){
    ui.stateKey = key;
    if(key === 'run') ui.state.replaceChildren(el('span', 'enginespin'));
    else if(key === 'held') ui.state.replaceChildren(qIcon('pause'), 'Paused');
    else ui.state.textContent = { pausing: 'Pausing…', stopping: 'Stopping…' }[key] || '';
  }
  ui.err.hidden = !job.error;
  if(job.error) ui.err.replaceChildren(iconLine('span', null, `⚠️ ${job.error}`));
  else ui.err.replaceChildren();
  ui.bar.hidden = !(running || job.done);
  ui.fill.style.width = (job.total ? job.done / job.total * 100 : 0) + '%';
}

function buildQueuePage(card){
  card.replaceChildren();
  qUi.card = card;
  qUi.els.clear();
  qUi.topKey = null;
  qUi.finKey = null;
  qUi.top = el('div', 'an-actions an-qtop');
  qUi.total = el('span', 'an-qtotal');
  qUi.bar = el('div', 'decksort an-qfilter');
  const label = el('label');                  // drawFilter sets its button beside the bar's label
  label.hidden = true;
  qUi.quick = qBtn('bolt', 'Quickest first', 'ghost an-qquick', () => { quickestFirst(); queueView?.draw(); });
  qUi.bar.append(label, qUi.quick);           // the middle of the bar, where the home screen has Sort by
  qUi.empty = el('p', 'an-sub', 'Nothing is running or waiting. Decks are added with Analyze all, above; '
    + 'bookmarks from Bookmarks › Analyze bookmarks.');
  qUi.list = el('div', 'an-qlist');
  qUi.fin = el('div');
  card.append(qUi.top, qUi.bar, qUi.empty, qUi.list, qUi.fin);

  qUi.list.addEventListener('click', e => {
    const row = e.target.closest('.an-job');
    if(!row) return;
    const id = row.dataset.id;
    if(e.shiftKey && selAnchor) selectRange(id);
    else if(e.ctrlKey || e.metaKey){
      sel.has(id) ? sel.delete(id) : sel.add(id);
      selAnchor = selCursor = id;
    } else if(sel.size === 1 && sel.has(id)) clearSelection();   // a second click takes it back
    else selectOnly(id);
    drawQueue(card);
  });
  card.addEventListener('click', e => {
    if(e.target.closest('.an-job, button, input, label, .filterpop') || !sel.size) return;
    clearSelection();
    drawQueue(card);
  });

  const clearDrop = () => { for(const n of qUi.list.querySelectorAll('.an-drop-before, .an-drop-after')) n.classList.remove('an-drop-before', 'an-drop-after'); };
  qUi.list.addEventListener('dragstart', e => {
    const row = e.target.closest('.an-job');
    if(!row) return;
    if(!sel.has(row.dataset.id)) selectOnly(row.dataset.id);
    qDrag = { over: null, after: false, badge: null };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', 'tabiya-queue');
    if(sel.size > 1){
      qDrag.badge = el('div', 'an-dragbadge', `${sel.size} items`);
      document.body.appendChild(qDrag.badge);
      e.dataTransfer.setDragImage(qDrag.badge, 12, 12);
    }
    for(const [id, n] of qUi.els){ n.classList.toggle('an-sel', sel.has(id)); n.classList.toggle('an-dragging', sel.has(id)); }
    updateQueueTop();
  });
  qUi.list.addEventListener('dragover', e => {
    if(!qDrag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rows = [...qUi.list.querySelectorAll('.an-job')];
    if(!rows.length) return;
    let over = rows.find(n => e.clientY < n.getBoundingClientRect().top + n.offsetHeight / 2);
    const after = !over;
    if(!over) over = rows[rows.length - 1];
    if(qDrag.over === over && qDrag.after === after) return;
    clearDrop();
    qDrag.over = over;
    qDrag.after = after;
    over.classList.add(after ? 'an-drop-after' : 'an-drop-before');
  });
  qUi.list.addEventListener('drop', e => {
    if(!qDrag?.over) return;
    e.preventDefault();
    const i = Q.jobs.findIndex(j => j.id === qDrag.over.dataset.id);
    if(i >= 0) placeSelected(restBefore(i + (qDrag.after ? 1 : 0)));
  });
  qUi.list.addEventListener('dragend', () => {
    qDrag?.badge?.remove();
    qDrag = null;
    clearDrop();
    for(const n of qUi.els.values()) n.classList.remove('an-dragging');
    drawQueue(card);
  });
}

function updateQueueTop(){
  const jobs = selectedJobs();
  const pausing = jobs.some(j => !j.held);
  const key = jobs.length ? `s${jobs.length}|${pausing}` : `n${Q.jobs.length ? 1 : 0}|${allHeld()}`;
  if(key === qUi.topKey) return;
  qUi.topKey = key;
  const act = fn => () => { fn(); queueView?.draw(); };
  const bits = [];
  if(jobs.length){
    bits.push(qBtn(pausing ? 'pause' : 'play', pausing ? 'Pause' : 'Resume', pausing ? 'ghost' : null, act(togglePauseSelected)),
      qBtn('top', 'Move to top', 'ghost', act(() => placeSelected(0))),
      qBtn('bottom', 'Move to bottom', 'ghost', act(() => placeSelected(Q.jobs.length - jobs.length))),
      qBtn('trash', 'Delete', 'ghost danger', act(deleteSelected)));
  } else if(Q.jobs.length){
    bits.push(qBtn(allHeld() ? 'play' : 'pause', allHeld() ? 'Resume all' : 'Pause all', allHeld() ? null : 'ghost',
                   act(() => { remember(); allHeld() ? resume() : pause(); })));
  }
  // Three tracks, so the buttons sit in the exact middle whatever is on either side of them.
  const center = el('div', 'an-qcenter');
  center.append(...bits);
  qUi.top.replaceChildren(el('span', 'an-qcount', jobs.length ? `${jobs.length} selected` : ''), center, qUi.total);
}

function drawQueue(card){
  fillEstimates();
  if(qDrag) return;
  // Shown = seen: the notice dot goes, and the next visit drops them. A deck that finishes
  // while the user is on the page is seen here too.
  if(Q.notices.some(n => !n.seen)){
    for(const n of Q.notices) n.seen = true;
    save();
    drawBanner();
    drawHeaderButton();     // the header dot goes too, or it stays lit after the visit
  }
  if(qUi.card !== card || !card.contains(qUi.list)) buildQueuePage(card);
  for(const id of [...sel]) if(!Q.jobs.some(j => j.id === id)) sel.delete(id);

  const groups = queueGroups();
  APP.drawFilter(qUi.bar, 'queue', groups, () => drawQueue(card));
  qUi.bar.querySelector('.filterbtn').hidden = !groups.length;
  // An empty left side takes no room, so the row starts at the card's edge.
  qUi.bar.querySelector('.sortleft').hidden = !groups.length;
  // One item: nothing to filter, search or reorder, so no bar at all (otherwise a lone
  // search box shows, wide and pushed right by the hidden button).
  qUi.bar.hidden = Q.jobs.length < 2;
  qUi.empty.hidden = Q.jobs.length > 0;

  updateQueueTop();
  const lefts = Q.jobs.map(jobLeft).filter(s => s !== null);
  qUi.total.textContent = !Q.jobs.length ? ''
    : `${Q.jobs.length} item${Q.jobs.length === 1 ? '' : 's'}`
      + (lefts.length ? ` · ${humanTime(lefts.reduce((t, s) => t + s, 0))}${lefts.length < Q.jobs.length ? '…' : ''}` : '');

  const vis = visibleJobs();
  vis.forEach((job, i) => {
    let row = qUi.els.get(job.id);
    if(!row){ row = buildJobCard(job); qUi.els.set(job.id, row); }
    updateJobCard(row, job);
    if(qUi.list.children[i] !== row) qUi.list.insertBefore(row, qUi.list.children[i] || null);
  });
  while(qUi.list.children.length > vis.length) qUi.list.lastChild.remove();
  for(const id of [...qUi.els.keys()]) if(!Q.jobs.some(j => j.id === id)) qUi.els.delete(id);

  const finKey = Q.notices.map(n => n.id).join();
  if(finKey !== qUi.finKey){
    qUi.finKey = finKey;
    const box = [];
    if(Q.notices.length){
      box.push(el('h4', 'an-section', 'Finished'));
      // One line per deck; the full summary is the row's tooltip.
      for(const n of Q.notices){
        const row = el('div', 'an-fin');
        row.title = n.lines.filter(Boolean).map(plainLine).join('\n');
        row.appendChild(el('span', 'an-fin-text', finishedLine(n)));
        if(n.added || n.prepared)
          row.appendChild(btn('Bookmarks', 'ghost', () => APP.navigate({ screen: 'bookmarks', id: n.deckId || undefined })));
        box.push(row);
      }
    }
    qUi.fin.replaceChildren(...box);
  }
}

// "French (Black) · 42 min · 450 written · 3 new bookmarks". A notice saved in an
// older format has no time or count, and says only what it can.
function finishedLine(n){
  if(n.kind === 'bookmarks'){
    const parts = [n.label];
    if(n.nothing) parts.push('nothing to do');
    else parts.push(humanTime(n.ms / 1000) + (n.stopped ? ' (stopped)' : ''));
    parts.push(`${n.prepared || 0} analyzed`);
    if(n.capped) parts.push(`${n.capped} stopped early`);
    return parts.join(' · ');
  }
  const parts = [`${n.opening} (${sideName(n.color)})`];
  if(n.nothing) parts.push('nothing to search');
  else if(n.ms != null){
    parts.push(humanTime(n.ms / 1000) + (n.stopped ? ' (stopped)' : ''));
    parts.push(`${n.written || 0} written`);
  } else if(n.stopped) parts.push('stopped');
  parts.push(`${n.added || 0} new bookmark${n.added === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

// The two passes for every deck, and the totals: "your moves evaluated" is the
// first pass, "second-best known" the second — the deck screen's two rings, for all decks.
// ---- the Analysis page (the queue's mechanics) ----
// One card per deck, selected like the queue's (click, Ctrl, Shift, Ctrl+A, Esc), no tick boxes;
// the buttons on TOP and changing with the selection (so they stay in reach when the decks fill
// the whole page); the same analysis bar and badge as the Learning page. Cards are
// kept and updated in place, as on the queue: a progress tick redraws this page.
const aSel = new Set();
let aAnchor = null, aCursor = null;
const aUi = { card: null, top: null, topKey: null, sum: null, bar: null, list: null, els: new Map() };

// The filter, dynamic like every other: a choice only when a deck has it,
// a group only when it has two. A deck carries one tag in Color and Analysis, and every tag
// that applies in Missing and Depth; it is hidden when ALL its tags in a group are switched off.
function deckTags(x){
  const a = x.a, t = { color: [x.deck.color], ana: [], miss: [], depth: [] };
  if(!a?.decisions) return t;
  t.ana.push(APP.analysisDone(a) ? 'done' : 'notdone');
  if(a.measured < a.decisions) t.miss.push('m1');
  if(a.seconds < a.decisions) t.miss.push('m2');
  for(const d of Object.keys(a.depths || {})) if(a.depths[d] > 0) t.depth.push('d' + d);
  return t;
}
function deckGroups(){
  const rows = (overview || []).map(deckTags);
  const n = (g, id) => rows.filter(t => t[g].includes(id)).length;
  const rank = x => x === 'd?' ? -2 : x === 'dD' ? -1 : +x.slice(1);
  const depths = [...new Set(rows.flatMap(t => t.depth))].sort((p, q) => rank(q) - rank(p));
  return APP.dynamicGroups([
    { title: 'Color', items: [{ id: 'w', label: 'White', n: n('color', 'w') },
                              { id: 'b', label: 'Black', n: n('color', 'b') }] },
    { title: 'Analysis', items: [{ id: 'done', label: 'Analyzed', n: n('ana', 'done') },
                                 { id: 'notdone', label: 'Not analyzed', n: n('ana', 'notdone') }] },
    { title: 'Missing', items: [{ id: 'm1', label: 'First move', n: n('miss', 'm1') },
                                { id: 'm2', label: 'Second move', n: n('miss', 'm2') }] },
    { title: 'Depth', items: depths.map(d => ({ id: d, label: d === 'd?' ? 'No depth' : d === 'dD' ? 'Decisive' : `Depth ${d.slice(1)}`,
                                                n: n('depth', d) })) }
  ]).filter(g => g.items.length > 1);
}
function visibleDecks(){
  const f = APP.readFilter('analysis');
  const offered = new Set(deckGroups().flatMap(g => g.items.map(it => it.id)));
  const hides = ids => ids.length && ids.every(id => offered.has(id) && f.off.has(id));
  const shown = (overview || []).filter(x => {
    const t = deckTags(x);
    return !hides(t.color) && !hides(t.ana) && !hides(t.miss) && !hides(t.depth)
      && (!f.q || APP.hasWord(x.deck.opening, f.q));
  });
  return sortDecks(shown);
}
// Sort by: Name, or Analyzed — the least analyzed first, the decks that need the
// engine on top. Remembered like the other desktop preferences.
const LS_ASORT = 'tabiya.desktop.analysisSort';
function sortDecks(rows){
  const byName = (p, q) => p.deck.opening.localeCompare(q.deck.opening) || p.deck.color.localeCompare(q.deck.color);
  if(get(LS_ASORT, 'name') !== 'analyzed') return [...rows].sort(byName);
  const score = x => !x.a?.decisions ? -1 : (Math.min(x.a.measured, x.a.decisions) + Math.min(x.a.seconds, x.a.decisions)) / (2 * x.a.decisions);
  return [...rows].sort((p, q) => score(p) - score(q) || byName(p, q));
}
function aSelectOnly(id){ aSel.clear(); aSel.add(id); aAnchor = aCursor = id; }
function aSelectRange(toId){
  const vis = visibleDecks().map(x => x.deck.id);
  const i = vis.indexOf(aAnchor), j = vis.indexOf(toId);
  if(i < 0 || j < 0) return aSelectOnly(toId);
  aSel.clear();
  for(const id of vis.slice(Math.min(i, j), Math.max(i, j) + 1)) aSel.add(id);
  aCursor = toId;
}
function aClear(){ aSel.clear(); aAnchor = aCursor = null; }

// The dialog for these decks (all of them when none is picked).
function analyzeDecks(ids){
  if(!E.hasEngine()) return APP.sayEngineMissing(aUi.msg);
  APP.activeDecks().then(ds => {      // every deck in use: archived ones are not offered
    const chosen = ids.size ? ds.filter(d => ids.has(d.id)) : ds;
    // One deck opens the one-deck dialog, which shows its run as it goes.
    if(chosen.length === 1) open(APP, chosen[0]);
    else if(chosen.length) open(APP, chosen[0], chosen, { subset: ids.size > 0 && chosen.length < ds.length });
  });
}

function onAnalysisKey(e){
  if(!onPage() || zone === 'queue' || dialogView || e.target.closest?.('input, textarea, select')) return;
  const done = () => { e.preventDefault(); e.stopImmediatePropagation(); queueView?.draw(); };
  const ctrl = e.ctrlKey || e.metaKey, k = e.key;
  if(ctrl && k.toLowerCase() === 'a'){ visibleDecks().forEach(x => aSel.add(x.deck.id)); return done(); }
  if(k === 'Escape' && aSel.size){ aClear(); return done(); }
  if(k === 'Enter' && !ctrl){ analyzeDecks(new Set(aSel)); e.preventDefault(); return; }
  if(k !== 'ArrowUp' && k !== 'ArrowDown') return;
  const vis = visibleDecks().map(x => x.deck.id);
  if(!vis.length) return;
  const at = vis.indexOf(aCursor);
  const to = vis[at < 0 ? 0 : Math.min(vis.length - 1, Math.max(0, at + (k === 'ArrowUp' ? -1 : 1)))];
  if(e.shiftKey && aAnchor) aSelectRange(to); else aSelectOnly(to);
  aUi.els.get(to)?.scrollIntoView({ block: 'nearest' });
  return done();
}

function buildAnalysisPage(card){
  card.replaceChildren();
  aUi.card = card;
  aUi.els.clear();
  aUi.topKey = null;
  aUi.top = el('div', 'an-actions an-qtop');
  aUi.sum = el('div', 'an-sum');
  aUi.bar = el('div', 'decksort an-qfilter');
  const label = el('label', null, 'Sort by');  // drawFilter sets its button beside the bar's label
  const sortSel = el('select');
  for(const [v, t] of [['name', 'Name'], ['analyzed', 'Analyzed']]) sortSel.appendChild(new Option(t, v));
  sortSel.value = get(LS_ASORT, 'name');
  sortSel.addEventListener('change', () => { set(LS_ASORT, sortSel.value); drawAnalysisPage(card); });
  label.htmlFor = sortSel.id = 'ansortsel';
  aUi.bar.append(label, sortSel);
  aUi.list = el('div', 'an-qlist');
  aUi.msg = el('p', 'msg center an-engmsg');
  card.append(aUi.top, aUi.msg, aUi.sum, aUi.bar, aUi.list);
  aUi.list.addEventListener('click', e => {
    const row = e.target.closest('.an-job');
    if(!row) return;
    const id = row.dataset.id;
    if(e.shiftKey && aAnchor) aSelectRange(id);
    else if(e.ctrlKey || e.metaKey){ aSel.has(id) ? aSel.delete(id) : aSel.add(id); aAnchor = aCursor = id; }
    else if(aSel.size === 1 && aSel.has(id)) aClear();        // a second click takes it back
    else aSelectOnly(id);
    drawAnalysisPage(card);
  });
  // A double click analyzes that deck alone, whatever else is picked.
  aUi.list.addEventListener('dblclick', e => {
    const row = e.target.closest('.an-job');
    if(row) analyzeDecks(new Set([row.dataset.id]));
  });
  card.addEventListener('click', e => {
    if(e.target.closest('.an-job, button, input, label, .filterpop') || !aSel.size) return;
    aClear();
    drawAnalysisPage(card);
  });
}

function updateAnalysisTop(){
  const n = aSel.size;
  const eng = E.hasEngine();
  const key = `${n}|${eng}`;          // a Stockfish chosen in Settings redraws it
  if(key === aUi.topKey) return;
  aUi.topKey = key;
  const bits = [];
  if(n){
    bits.push(qBtn('play', `Analyze ${n}…`, 'pill cta', () => analyzeDecks(new Set(aSel))),
              btn('Clear selection', 'ghost', () => { aClear(); queueView?.draw(); }));
  } else {
    // No "Select unfinished": the filter's "Not analyzed" does it.
    bits.push(qBtn('play', 'Analyze all…', 'pill cta', () => analyzeDecks(new Set())));
  }
  // No Queue button here (the header has one), and "Find two moves" is a row of the dialog,
  // so Analyze stands alone in the middle.
  // No Stockfish: grayed out, and the click says why on THIS page (a message sent to the
  // hidden deck page made the click look like it did nothing).
  if(!eng){ bits[0].classList.add('disabled'); bits[0].title = APP.ENGINE_MISSING; }
  const center = el('div', 'an-qcenter');
  center.append(...bits);
  aUi.top.replaceChildren(el('span', 'an-qcount', n ? `${n} selected` : ''), center, el('span'));
}

function buildDeckCard(x){
  const row = el('div', 'an-job an-deckcard');
  row.dataset.id = x.deck.id;
  row.appendChild(APP.sideMark(x.deck.color, 'sidestrip'));
  row.ui = { chip: el('span', 'an-job-info'), state: el('span', 'an-job-state'), bar: el('div', 'an-deckbar'),
             stateKey: null, barKey: null };
  const title = el('span', 'an-job-title');
  title.appendChild(el('span', 'an-job-name', x.deck.opening));
  row.append(title, row.ui.chip, row.ui.state, row.ui.bar);
  return row;
}
function updateDeckCard(row, x, shades){
  const { ui } = row, job = jobFor(x.deck.id);
  row.classList.toggle('an-sel', aSel.has(x.deck.id));
  const key = !job ? '' : Q.running === job ? 'run' : 'wait';
  if(key !== ui.stateKey){
    ui.stateKey = key;
    if(key === 'run') ui.state.replaceChildren(el('span', 'enginespin'));
    else if(key === 'wait') ui.state.replaceChildren(qIcon('pause'), 'Queued');
    else ui.state.replaceChildren();
  }
  const a = x.a;
  const barKey = a ? `${a.decisions}|${a.measured}|${a.seconds}|${JSON.stringify(a.depths)}|${JSON.stringify(a.lack2)}` : '-';
  if(barKey !== ui.barKey){
    ui.barKey = barKey;
    ui.chip.replaceChildren(...(a?.decisions ? [APP.anaChip(a)] : [el('span', 'an-sub', 'Not scanned yet')]));
    ui.bar.replaceChildren(...(a?.decisions ? [APP.anaBar(a, shades)] : []));
  }
}

function drawAnalysisPage(card){
  if(aUi.card !== card || !card.contains(aUi.list)) buildAnalysisPage(card);
  if(!overview){
    aUi.sum.replaceChildren(el('p', 'an-sub', 'Reading your files…'));
    // Forget what was drawn: the numbers that arrive are often the very ones of the last
    // visit, and the key check below would then keep "Reading your files…" on screen until
    // a restart.
    delete aUi.sum.dataset.key;
    aUi.top.replaceChildren();
    aUi.topKey = null;
    return;
  }
  for(const id of [...aSel]) if(!overview.some(x => x.deck.id === id)) aSel.delete(id);
  updateAnalysisTop();
  // The whole repertoire, as on the Learning page: three numbers, the one bar and its keys.
  const an = overview.map(x => x.a).filter(a => a?.decisions);
  const sum = APP.sumAnalysis(an);
  const shades = APP.depthShades(sum.depths);
  const sumKey = `${sum.decisions}|${sum.measured}|${sum.seconds}|${JSON.stringify(sum.depths)}|${JSON.stringify(sum.lack2)}`;
  if(aUi.sum.dataset.key !== sumKey){
    aUi.sum.dataset.key = sumKey;
    const pct = k => sum.decisions ? Math.floor(k / sum.decisions * 100) + '%' : '0%';
    const nums = el('div', 'ana-nums');
    for(const [label, v] of [['Evaluated', pct(sum.measured)], ['Second best', pct(sum.seconds)],
                             ['Decks analyzed', `${an.filter(APP.analysisDone).length} of ${an.length}`]]){
      const r = el('div', 'ana-num');
      r.append(el('b', null, v), el('span', 'pop-h', label));
      nums.appendChild(r);
    }
    // The keys in two even rows, so no key sits alone on a second line.
    const keys = APP.anaKeys(sum, shades);
    // The second-best bar under the depth bar: how much of the repertoire
    // also knows its runner-up, in the one accent.
    const second = el('div', 'an-second');
    second.appendChild(el('span', 'pop-h', 'Depth'));
    second.appendChild(APP.anaBar(sum, shades, { big: true, labels: true }));
    second.appendChild(el('span', 'pop-h', 'Second best'));
    const sb = el('div', 'anabar big an-secbar');
    const fill = el('div', 'dp sh0');
    fill.style.width = (sum.decisions ? sum.seconds / sum.decisions * 100 : 0) + '%';
    if(sum.decisions && sum.seconds / sum.decisions > .08) fill.textContent = pct(sum.seconds);
    sb.title = `${sum.seconds} of ${sum.decisions} positions with the second best`;
    sb.appendChild(fill);
    second.appendChild(sb);
    aUi.sum.replaceChildren(nums, second, keys);
  }
  const groups = deckGroups();
  APP.drawFilter(aUi.bar, 'analysis', groups, () => drawAnalysisPage(card));
  const fb = aUi.bar.querySelector('.filterbtn');
  if(fb) fb.hidden = !groups.length;
  const vis = visibleDecks();
  vis.forEach((x, i) => {
    let row = aUi.els.get(x.deck.id);
    if(!row){ row = buildDeckCard(x); aUi.els.set(x.deck.id, row); }
    updateDeckCard(row, x, shades);
    if(aUi.list.children[i] !== row) aUi.list.insertBefore(row, aUi.list.children[i] || null);
  });
  while(aUi.list.children.length > vis.length) aUi.list.lastChild.remove();
}

function redrawAll(){
  drawBanner();
  drawHeaderButton();
  queueView?.draw();
  dialogView?.draw();
}

// ======================================================================
// The dialog — sets a run up, shows it while it runs, then the summary
// ======================================================================
let dialogView = null;

// `allDecks`: the same dialog for every deck at once, from the Analysis panel's
// "Analyze all decks…". One estimate over all of them; Start queues each one.
function open(app, deck, allDecks = null, { subset = false } = {}){
  const allMode = !!allDecks;
  const posOf = d => searchPositions(d);
  let targets = (allDecks || [deck]).map(d => ({ deck: d, positions: posOf(d) }));
  let positions = targets.flatMap(t => t.positions);

  const wrap = el('div', 'an-overlay');
  guardWheel(wrap);
  const card = el('div', 'an-card');
  wrap.appendChild(card);

  const headRow = el('div', 'an-head');
  headRow.appendChild(el('h3', null, !allMode ? `Analyze ${deck.opening}`
    : subset ? `Analyze ${allDecks.length} deck${allDecks.length === 1 ? '' : 's'}` : 'Analyze all decks'));
  const close = el('button', 'ghost modal-x');
  close.innerHTML = ICONS.close;
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close (Esc)';   // the × of every modal
  headRow.appendChild(close);
  card.appendChild(headRow);
  const nFiles = targets.reduce((n, t) => n + (t.deck.sources || []).length, 0);
  card.appendChild(el('p', 'an-sub',
    `${positions.length} decisions · ` +
    (allMode ? `${targets.length} deck${targets.length === 1 ? '' : 's'} · ` : `${sideName(deck.color)} · `) +
    `${nFiles} file${nFiles === 1 ? '' : 's'}`));

  // ---- the settings, grouped: the engine in one gray line, then what becomes a bookmark,
  // then how to search. On/Off switches, never checkboxes. The second-best moves are always filled in.
  const engineRow = el('div', 'an-engline');
  const engineTxt = el('span', 'an-sub', 'Checking which engine to use…');
  const toSettings = pill('sliders', 'Settings', 'sm', () => { teardown(); APP.navigate({ screen: 'settings' }); });
  engineRow.append(engineTxt, toSettings);
  card.appendChild(engineRow);
  // ONE depth for everything, set in one place (Settings → Engine). Shown here, not chosen; the select stays, unshown,
  // holding that one value, so the code around it keeps its shape.
  const depthSel = el('select');
  depthSel.appendChild(new Option(String(E.getDepth()), String(E.getDepth())));
  const slotsInp = el('input');
  slotsInp.type = 'number'; slotsInp.value = '1';
  // Not a margin for `ok`: `ok` is never written by a run, so the question worth asking is
  // how bad a disagreement has to be before it is written down. 0.10 is the default, and the
  // finest gap the one-decimal markers can express.
  const threshSel = el('select');
  for(const [v, t] of [[0, 'any disagreement'], [10, '0.10 or more'],
                       [20, '0.20 or more'], [30, '0.30 or more'], [50, '0.50 or more']])
    threshSel.appendChild(new Option(t, v));
  threshSel.value = get(LS_THRESH, '10');
  const reopenSel = el('select');
  for(const [v, t] of [[0, 'never'], [30, '0.30 or more'], [50, '0.50 or more'], [100, '1.00 or more']])
    reopenSel.appendChild(new Option(t, v));
  reopenSel.value = get(LS_REOPEN, '50');
  // The second threshold: "is this line worth keeping at all".
  const weakSel = el('select');
  for(const v of WEAK_CHOICES) weakSel.appendChild(new Option(`−${v.toFixed(1)} or worse`, String(v)));
  weakSel.value = String(weakPawns(get(LS_WEAK, '0.6')));
  // On | Off, as in the app's other settings.
  const onOff = (on, onChange) => {
    const box = el('span', 'seg');
    const mk = (v, t) => {
      const b = el('button', null, t);
      b.type = 'button';
      b.addEventListener('click', () => { if(seg.value === v) return; seg.value = v; paint(); onChange?.(); });
      return b;
    };
    const seg = { node: box, value: on, buttons: [mk(true, 'On'), mk(false, 'Off')] };
    const paint = () => seg.buttons.forEach((b, i) => b.classList.toggle('on', (i === 0) === seg.value));
    box.append(...seg.buttons);
    paint();
    return seg;
  };
  const optRow = (label, ...ctl) => {
    const r = el('div', 'an-opt');
    const right = el('span', 'an-optctl');
    right.append(...ctl);
    r.append(el('span', 'an-optlbl', label), right);
    return r;
  };
  card.appendChild(el('div', 'an-group', 'Bookmark'));
  card.appendChild(optRow('Better moves', el('span', 'an-sub', 'when they cost'), threshSel));
  card.appendChild(optRow('Bad lines', el('span', 'an-sub', 'from'), weakSel));
  {
    const r = optRow('Locked moves', el('span', 'an-sub', 'when a deeper search finds they cost'), reopenSel);
    r.title = 'A locked move is not bookmarked again, unless a search at the depth in Settings, deeper than the lock, finds it costing this much. Lock it again to close it.';
    card.appendChild(r);
  }
  // Bookmarks for the lines that stop early. Asked each time (Off to start): a
  // repertoire can hold many short lines on purpose.
  const shortN = APP.shortLineMove();
  const shortSeg = onOff(false);
  if(shortN){
    const r = optRow('Short lines', el('span', 'an-sub', `ending before move ${shortN}`), shortSeg.node);
    r.title = 'Each becomes a Short line bookmark, which you can continue on the Review screen. The move is in Settings › Analysis.';
    card.appendChild(r);
  }
  // Long lines and Winning lines: made by the run when each deck ends, Off to
  // start; the move and the threshold are remembered (settings, so both devices agree).
  const lc = APP.lineChoices();
  const longSeg = onOff(false);
  const longInp = el('input');
  longInp.type = 'number'; longInp.min = '1'; longInp.max = '99'; longInp.step = '1';
  longInp.value = String(lc.longLine); longInp.className = 'an-num';
  longInp.addEventListener('change', () => {
    const v = Math.min(99, Math.max(1, parseInt(longInp.value, 10) || 20));
    longInp.value = String(v);
    void APP.saveLineChoices({ longLine: v });
  });
  const longRow = optRow('Long lines', el('span', 'an-sub', 'past move'), longInp, longSeg.node);
  longRow.title = 'Each line that goes on past this move gets a Long line bookmark: end it earlier on '
    + 'the Trim screen, or lock it to keep it.';
  card.appendChild(longRow);
  const wonSeg = onOff(false);
  const wonSel = el('select');
  for(const v of [1, 1.5, 2, 2.5, 3]) wonSel.appendChild(new Option(`+${v.toFixed(1)}`, String(v)));
  wonSel.value = String([1, 1.5, 2, 2.5, 3].includes(lc.wonLine) ? lc.wonLine : 1.5);
  wonSel.addEventListener('change', () => void APP.saveLineChoices({ wonLine: Number(wonSel.value) }));
  const wonRow = optRow('Winning lines', el('span', 'an-sub', 'once ahead by'), wonSel, wonSeg.node);
  wonRow.title = 'Each line that goes on once your side is ahead by this much gets a Winning line '
    + 'bookmark: end it there on the Trim screen, or keep it.';
  card.appendChild(wonRow);
  // "Find two moves" lives here: a kind of bookmark like the rows
  // above, and it works on the decks this dialog was opened for. No engine: it reads the files.
  const twoSeg = onOff(false);
  const twoRow = optRow('Two moves', el('span', 'an-sub', 'the cards you deleted included'), twoSeg.node);
  twoRow.title = 'Bring back a card for every position where your files play two moves and you have '
    + 'not decided yet. What you decided on the Review screen is in your files, so it stays out.';
  card.appendChild(twoRow);
  let twoSay = '';
  const runTwo = async () => {
    if(!twoSeg.value) return;
    twoSay = 'Finding two moves…';
    draw();
    try {
      const r = await APP.findTwoMoves((allDecks || [deck]).map(d => d.id));
      const n = r.added + r.already;
      twoSay = !n ? 'Two moves: none in these decks.'
        : `Two moves: ${n} position${n === 1 ? '' : 's'}` + (r.added ? ` · ${r.added} new card${r.added === 1 ? '' : 's'} in Bookmarks` : ' · all already in Bookmarks');
    } catch(e){ twoSay = `⚠️ ${e.message || e}`; }
    draw();
  };
  card.appendChild(el('div', 'an-group', 'Search'));
  // "Search again": for decks analyzed with a weaker setup (e.g. not one engine
  // on every core). Not remembered: a full re-analysis is
  // a deliberate choice each time.
  const againSeg = onOff(false, () => showEstimate());
  const againRow = optRow('Search again at this depth', againSeg.node);
  againRow.title = 'Every position is searched again, and the new number replaces the one in your '
    + 'files at the same depth.';
  card.appendChild(againRow);
  const ctrls = () => [threshSel, weakSel, ...shortSeg.buttons, longInp, ...longSeg.buttons, wonSel, ...wonSeg.buttons, ...twoSeg.buttons, ...againSeg.buttons];

  const estimate = el('p', 'an-note', '');
  card.appendChild(estimate);

  // ---- this deck's run, or its summary ----
  const live = el('div');
  card.appendChild(live);
  const actions = el('div', 'an-actions');
  card.appendChild(actions);
  document.body.appendChild(wrap);

  let markerId = E.ENGINE_ID, cores = 4, ready = false;
  // The deck the estimate reads. Refetched when this deck's run ends: the copy
  // the dialog opened with predates every marker the run wrote, and the estimate below
  // the summary would go on promising the whole search again.
  // Counts, summed over the decks (one deck outside the all-decks mode).
  let hadJob = false;
  let skipFor = { key: '', skip: 0, bare: 0 };
  const skipAt = d => {
    const key = `${markerId}@${d}`;
    if(skipFor.key !== key){
      let skip = 0, bare = 0;
      for(const t of targets){
        skip += measuredKeys(t.deck, t.positions, markerId, d).size;
        bare += measuredKeys(t.deck, t.positions, markerId, d, { seconds: false }).size;
      }
      skipFor = { key, skip, bare };
    }
    return skipFor;
  };
  const refetch = async () => {
    const fresh = await Promise.all(targets.map(t => store.getDeck(t.deck.id)));
    targets = targets.map((t, i) => fresh[i] ? { deck: fresh[i], positions: posOf(fresh[i]) } : t);
    positions = targets.flatMap(t => t.positions);
    skipFor = { key: '', skip: 0, bare: 0 };
    showEstimate();
  };
  const chosen = () => ({ depth: Number(depthSel.value), slots: 1,
                          threshCp: Number(threshSel.value), weakPawns: weakPawns(weakSel.value),
                          reopenCp: Number(reopenSel.value),
                          seconds: true, force: againSeg.value,
                          ...(shortSeg.value ? { shortLines: true } : {}),
                          ...(longSeg.value ? { longLines: Math.max(1, parseInt(longInp.value, 10) || 20) } : {}),
                          ...(wonSeg.value ? { wonPawns: Number(wonSel.value) } : {}) });

  const showEstimate = () => {
    if(!ready) return;
    const d = Number(depthSel.value);
    const c = costPerPosition(d);
    const sk = skipAt(d);
    // The second-best moves are always filled in, so a position that lacks one counts.
    const toSearch = againSeg.value ? positions.length : positions.length - sk.skip;
    const secs = toSearch * c.secs;
    // One line, the queue's words.
    estimate.textContent = !toSearch
      ? 'Nothing to search: every position is already searched at this depth or deeper. '
        + 'Adding it to the queue makes the bookmarks from your files.'
      : `${toSearch.toLocaleString('en-US')} position${toSearch === 1 ? '' : 's'} to search · `
        + `about ${humanTime(secs)}${c.measured ? '' : ' (a rough estimate)'}`;
    set(LS_THRESH, threshSel.value); set(LS_WEAK, weakSel.value); set(LS_REOPEN, reopenSel.value);
  };
  for(const c of [threshSel, weakSel]) c.addEventListener('change', showEstimate);

  const draw = () => {
    if(allMode) return drawAll();
    const job = jobFor(deck.id);
    if(job) hadJob = true;
    else if(hadJob){
      hadJob = false;
      refetch();
    }
    const notice = noticeFor(deck.id);
    for(const c of ctrls()) c.disabled = !!job;
    estimate.hidden = !!job;
    live.replaceChildren();
    actions.replaceChildren();
    if(twoSay) live.appendChild(iconLine('div', 'an-counts', twoSay));
    if(job){
      fillEstimates();               // a time for the live line before the run has measured one
      // The settings it was queued with, which the controls above may no longer show.
      live.appendChild(el('p', 'an-note', 'Queued with ' + settingsOf(job) + '.'));
      if(Q.running === job || job.done){
        live.appendChild(progressBar(job));
        live.appendChild(countsRow(job));
      }
      const pos = Q.jobs.indexOf(job);
      live.appendChild(iconLine('p', 'an-note',
        Q.running === job
          ? (job.stop ? 'Finishing the searches already running…'
             // The counts and the time are in the line above, in the queue's words; this
             // line keeps only how far the position in hand has got.
             : job.searching?.depth ? `This position: ${depthNow(job.searching)}.` : '')
            + '\nIt runs in the background: close this window and use Tabiya as usual.'
          : allHeld() ? (job.error ? `⚠️ ${job.error} ` : '') + `Paused at ${job.done} / ${job.total || '?'}.`
          : `Waiting — ${pos === 0 ? 'next' : `${pos} deck${pos === 1 ? '' : 's'} ahead of it`}.`));
      actions.appendChild(pill('details', 'Show the queue', null, () => { teardown(); openQueue(); }));
      // Both act on the whole queue, as on the Analysis page.
      if(allHeld()) actions.appendChild(pill('play', 'Resume all', 'cta', resume));
      else if(Q.running === job) actions.appendChild(pill('pause', 'Pause all', null, pause));
      actions.appendChild(Q.running === job || job.done ? pill('stop', 'Stop', null, () => stopJob(job))
                                                        : pill('close', 'Remove from the queue', null, () => stopJob(job)));
      return;
    }
    // THE SUMMARY ONLY, deliberately no per-position list (repertoire move, engine move,
    // line): the bookmarks screen is where those positions are acted on.
    if(notice){
      for(const line of notice.lines) if(line) live.appendChild(iconLine('p', 'an-note', line));
      if(notice.added) live.appendChild(el('p', 'an-note', 'They are on the bookmarks screen.'));
    }
    const start = pill('play', 'Add to the queue', 'cta', () => { enqueue(deck, chosen()); runTwo(); });
    start.disabled = !ready;
    actions.appendChild(start);
    const all = pill('play', 'Add all decks to the queue', null, async () => {
      all.disabled = true;
      for(const d of await APP.activeDecks()) enqueue(d, chosen());
    });
    all.title = 'Every deck, with these settings. Positions your files already hold at this '
      + 'depth are skipped, so a deck with nothing left to search takes seconds.';
    all.disabled = !ready;
    actions.appendChild(all);
    if(notice) actions.appendChild(pill('bookmark', 'Bookmarks', null, () => {
      teardown(); APP.navigate({ screen: 'bookmarks', id: deck.id });
    }));
  };

  // The all-decks mode: the settings stay live (each deck keeps the ones it was queued
  // with), and Start queues every deck not already waiting.
  const drawAll = () => {
    const queued = targets.filter(t => jobFor(t.deck.id)).length;
    if(queued) hadJob = true;
    else if(hadJob){ hadJob = false; refetch(); }
    live.replaceChildren();
    actions.replaceChildren();
    if(twoSay) live.appendChild(iconLine('div', 'an-counts', twoSay));
    if(queued){
      // Each deck of this batch in the queue, in the queue's words.
      for(const t of targets){
        const job = jobFor(t.deck.id);
        if(!job) continue;
        const r = el('div', 'an-counts');
        r.textContent = [`${t.deck.opening} (${sideName(t.deck.color)})`, jobInfo(job),
                         Q.running === job ? '' : job.held ? 'paused' : 'waiting'].filter(Boolean).join(' · ');
        live.appendChild(r);
      }
      live.appendChild(el('p', 'an-note', queued === targets.length
        ? 'Every deck is in the queue. It runs in the background: close this window and use Tabiya as usual.'
        : `${queued} of ${targets.length} decks are already in the queue, with their own settings.`));
      actions.appendChild(pill('details', 'Show the queue', null, () => { teardown(); openQueue(); }));
    }
    const rest = targets.filter(t => !jobFor(t.deck.id));
    estimate.hidden = !rest.length;
    if(!rest.length) return;
    const start = pill('play', queued ? `Add the other ${rest.length} to the queue` : 'Add to the queue', 'cta', () => {
      for(const t of rest) enqueue(t.deck, chosen());
      runTwo();
    });
    start.disabled = !ready;
    actions.appendChild(start);
  };

  // Closing never stops anything: the run belongs to the queue.
  const teardown = () => { wrap.remove(); dialogView = null; };
  close.addEventListener('click', teardown);
  dialogView = { draw, close: teardown, screen: APP?.currentScreen?.() };
  draw();

  (async () => {
    const d = await window.tabiyaDesktop.engine.defaults();
    cores = d.slots;
    slotsInp.value = get(LS_SLOTS, String(d.slots));
    const engine = await currentEngine();
    markerId = engine?.id || E.ENGINE_ID;
    engineTxt.textContent = engine?.path ? `${engine.name} · depth ${E.getDepth()}`
                                         : 'No Stockfish is set up — Settings › Analysis.';
    ready = !!engine?.path;
    showEstimate();
    draw();
  })();
}

// The deck record may have been rebuilt since anything here last read it (a sync, a
// write), so it is always fetched fresh.
const currentDeck = id => store.getDeck(id);

// ---------------------------------------------------------------- for the MCP server
// An assistant can do through MCP whatever the user can do through the UI.
// The Analyze button's queue, driven by an assistant: a deck goes in with the settings the
// dialog last used (the same localStorage keys it remembers them by), and the queue can be
// read, paused, resumed and stopped as on its page.
const DEPTHS = [20, 22, 24, 26, 28, 30, 32, 34, 36];
async function lastSettings(){
  const d = await window.tabiyaDesktop.engine.defaults();
  return { depth: E.getDepth(),                 // the one depth, Settings → Engine
           slots: Number(get(LS_SLOTS, String(d.slots))) || 1,
           threshCp: Number(get(LS_THRESH, '10')),
           weakPawns: weakPawns(get(LS_WEAK, '0.6')),
           reopenCp: Number(get(LS_REOPEN, '50')),
           seconds: true };                     // second-best moves: always filled in
}
const jobView = j => ({
  id: j.id, deck: j.kind === 'bookmarks' ? null : j.deckId, name: jobName(j),
  state: Q.running === j ? (j.stop ? 'stopping' : 'running') : j.held ? 'paused' : 'waiting',
  depth: j.depth, done: j.done || 0, total: j.total || null,
  found: { confirmed: j.tally?.confirmed || 0, betterExists: j.tally?.['better-exists'] || 0 },
  error: j.error || undefined
});
// Server analysis (remote.js): the queue's insides, lent to the export and the import.
const remoteQ = {
  get jobs(){ return Q.jobs; },
  app: () => APP,
  running: () => Q.running,
  setRunning(job){ Q.running = job; if(job) job.stop = null; notify(); },
  archived: job => jobArchived(job),
  name: job => jobName(job),
  deck: id => currentDeck(id),
  segmentPlan,
  runSegment,
  runBookmarkJob: (job, opts) => runBookmarkJob(job, APP, { busy: () => Q.busy, speedup, soloSec: PREP_SOLO_SEC,
                                                           progress: () => { save(); notify(); } }, opts),
  async complete(job, out){
    const i = Q.jobs.indexOf(job);
    if(i >= 0) Q.jobs.splice(i, 1);
    await finish(job, { nothing: !!out.nothing });
    job.finishedRun = true;
    changed();
  },
  changed
};
export const analysisApi = {
  depths: DEPTHS,
  exportJob: (opts) => exportJob(remoteQ, opts),
  importResults: (opts) => importResults(remoteQ, opts),
  async enqueue(deck, opts = {}){
    if(!E.hasEngine()) throw new Error('No Stockfish is configured in Tabiya (Settings › Analysis).');
    if(APP?.deckArchived?.(deck.id)) throw new Error(`${deck.id} is archived; restore_deck first.`);
    const was = jobFor(deck.id);
    const settings = { ...(await lastSettings()), ...opts };
    const job = enqueue(deck, settings);
    return { queued: !was, ...jobView(job), settings: was ? undefined : settings };
  },
  status: () => ({ paused: allHeld(), jobs: Q.jobs.map(jobView),
                   finished: Q.notices.filter(n => n.kind !== 'bookmarks')
                     .map(n => ({ deck: n.deckId, summary: (n.lines || []).filter(Boolean) })) }),
  pause(){ pause(); return this.status(); },
  resume(){ resume(); return this.status(); },
  async stop(deckId){
    const job = deckId ? jobFor(deckId) : head();
    if(!job) throw new Error(deckId ? `${deckId} is not in the analysis queue.` : 'The analysis queue is empty.');
    await stopJob(job);
    return this.status();
  }
};
