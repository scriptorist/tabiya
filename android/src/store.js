// store.js — everything that outlives the session.
//
// Deck records keep the PGN sources they were built from, so a deck can be updated
// later by merging in new/changed files without the originals being re-picked.
// Progress is stored separately, keyed by the same deck id, and survives a rebuild
// because cards are keyed by FEN.
//
// v3 adds two stores:
//   history — per-deck daily review tallies, the raw material for streak/accuracy.
//   sync    — the watched PGN folder: its handle and a fingerprint of what we last
//             read from it, so changes can be detected on the next launch.

import { openDB } from 'idb';
import { rebaseBookmarks } from './bookmarks.js';

export const DB_NAME = 'chessdrill';
export const DB_VERSION = 7;

const dbP = openDB(DB_NAME, DB_VERSION, {
  upgrade(db, oldVersion){
    if(oldVersion < 1){
      db.createObjectStore('decks');
      db.createObjectStore('progress');
    }
    if(oldVersion < 2) db.createObjectStore('settings');
    if(oldVersion < 3){
      db.createObjectStore('history');
      db.createObjectStore('sync');
    }
    // v4: lines the engine disagreed with, kept to fix later on a real keyboard.
    if(oldVersion < 4) db.createObjectStore('bookmarks');
    // v5: engine suggestions deliberately turned down — the other half of that answer.
    if(oldVersion < 5) db.createObjectStore('omitted');
    // v6: engine evaluations, so a position is never searched twice — see v7.
    if(oldVersion < 6){
      const evals = db.createObjectStore('evals');
      evals.createIndex('at', 'at');       // for evicting the least recently used
    }
    // v7: …and that store deleted. Deliberate: the PGN files are the only place Tabiya
    // saves moves, and analyzing a line should give the best analysis now, not a number
    // an earlier session stored. Deleting the store also frees the space it takes.
    if(oldVersion >= 6 && oldVersion < 7) db.deleteObjectStore('evals');
  }
});

export const deckId = (opening, color) => `${opening}-${color}`;

// Decks in the oldest record format have no id/sources/timestamps; fill them in on read so the
// rest of the app never has to special-case them. A record without `origin` was made
// by hand.
function normalize(rec, id){
  if(!rec) return null;
  return {
    id: rec.id || id,
    opening: rec.opening || id.replace(/-[wb]$/, ''),
    color: rec.color || (id.endsWith('-b') ? 'b' : 'w'),
    // A first move is never a card: you know what you open with. buildDeck enforces
    // that, but a deck is only rebuilt when its PGN files change, so a record written
    // by an older build can still carry one. Filtering on read fixes every such deck at once,
    // wherever it came from, and costs nothing on a deck that never had the problem.
    // The fullmove counter is the authority, the same test buildDeck uses.
    cards: (rec.cards || []).filter(c => c.fen?.split(' ')[5] !== '1'),
    lines: rec.lines || [],              // [] = an older record with no lines
    // Which shape of card this record holds (repertoire.js BUILD_V). 0 means "written
    // before the app started stamping it", which is exactly the case a rebuild is for.
    // It has to survive the read, or every launch would rebuild every deck.
    buildV: rec.buildV || 0,
    sources: rec.sources || null,        // null = predates source storage
    created: rec.created || null,
    updated: rec.updated || null,
    stats: rec.stats || null,
    // Files that would not parse, as [path, 'PARSE', why]. Kept on the record because a
    // dropped file is invisible otherwise: the deck still builds from the others and
    // nothing anywhere says a line is missing. See the Source block on the deck screen.
    problems: rec.problems || [],
    origin: rec.origin || 'manual',      // 'manual' | 'folder'
    folderPath: rec.folderPath || null,  // e.g. "White/Sicilian", when origin==='folder'
    // Where the deck's own files sit, and so where its progress file goes.
    // Equal to folderPath for every deck with an opening folder, which is why records
    // in the older format can simply fall back to it; a loose White/Italian.pgn is the
    // exception, and the next sync corrects it.
    folderDir: rec.folderDir || rec.folderPath || null
  };
}

// The decks are read out of IndexedDB once and shared: copying them all out (megabytes, on a
// phone's processor) nine times in one launch was a good part of the wait. Every write drops
// the copy. ⚠️ So a record read here belongs to everybody: never change one in place, make a
// new object and putDeck it. A dev build freezes them, and a write into one throws.
let decksP = null;
function deepFreeze(x){
  if(x && typeof x === 'object' && !Object.isFrozen(x)){ Object.freeze(x); Object.values(x).forEach(deepFreeze); }
  return x;
}
const shared = rec => import.meta.env?.DEV ? deepFreeze(rec) : rec;
async function readDecks(){
  const db = await dbP;
  const [keys, vals] = await Promise.all([db.getAllKeys('decks'), db.getAll('decks')]);
  return keys.map((k, i) => shared(normalize(vals[i], k)))
             .sort((a, b) => a.opening.localeCompare(b.opening));
}

export async function listDecks(){
  const mine = decksP ||= readDecks();
  try { return [...await mine]; }
  catch(e){ if(decksP === mine) decksP = null; throw e; }
}

export async function getDeck(id){
  if(decksP) return (await listDecks()).find(d => d.id === id) || null;
  const db = await dbP;
  return shared(normalize(await db.get('decks', id), id));
}

// Dropped before the write and after it: a read that began in between may hold either version.
async function changingDecks(write){
  decksP = null;
  try { return await write(); } finally { decksP = null; }
}

export async function putDeck(deck){
  const db = await dbP;
  await changingDecks(() => db.put('decks', { ...deck, updated: new Date().toISOString() }, deck.id));
}

export async function deleteDeck(id){
  const db = await dbP;
  await changingDecks(() => Promise.all([
    db.delete('decks', id), db.delete('progress', id), db.delete('history', id)
  ]));
}

export async function getProgress(id){
  const db = await dbP;
  return (await db.get('progress', id)) || {};
}

export async function putProgress(id, progress){
  const db = await dbP;
  await db.put('progress', progress, id);
}

// ---------- review history ----------
// Shape: { days: { 'YYYY-MM-DD': { n, ok, … } }, erased? } per deck. A daily tally rather than a
// per-review log: it is all the stats need, and it stays small no matter how many
// years the deck is drilled.

export async function getHistory(id){
  const db = await dbP;
  return (await db.get('history', id)) || { days: {} };
}

export async function putHistory(id, hist){
  const db = await dbP;
  await db.put('history', hist, id);
}

export async function allHistories(){
  const db = await dbP;
  const [keys, vals] = await Promise.all([db.getAllKeys('history'), db.getAll('history')]);
  return keys.map((k, i) => [k, vals[i] || { days: {} }]);
}

// ---------- this device ----------
// A random name for this copy of the app, for the per-device day counts. It stays here and
// never goes into the folder's settings, which every device shares.
export async function deviceId(){
  const db = await dbP;
  let id = await db.get('settings', 'device');
  if(!id){
    id = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('');
    await db.put('settings', id, 'device');
  }
  return id;
}

// ---------- settings ----------
// dailyTarget: moves to answer per day, 0 = off. (introSeen, from older settings, is not
// used: the welcome screen shows whenever there is no folder.) engineOn: Stockfish following the board on the desktop's Analyze and
// Trim screens (engine-fold.js writes it), and it stays as you left it. engineDepth: how deep it looks
// (12–20, in twos). deckSort: how the home screen orders decks inside each color.
//
// engineDepthDesktop is the SAME question asked of a laptop, and it is a separate key
// on purpose. The file travels between devices, so one key would mean the phone
// and the desktop constantly overwriting each other's answer to a trade they do not
// share — a wait worth taking on one is dead time on the other. Both are portable: two
// phones should agree with each other, and so should two desktops. Which key a device
// reads is E.depthSetting(); a device only ever shows and writes its own, and carries
// the other through untouched.
//
// evalThreshold, an older setting, is not used. Deliberate: any move the engine prefers to yours is
// shown, so that every move can be reviewed. A copy left in a folder settings file is
// simply ignored.
export const DEFAULTS = {
  // theme is 'dark', 'light' or 'system', which is not a palette but a
  // question asked of the device (main.js resolveTheme). It exists because this file
  // travels in the repertoire folder: one setting, two devices, and 'system' is how a
  // phone on dark and a laptop on light can both be right without Tabiya keeping a list
  // of which device it is running on. Default stays 'dark'.
  theme: 'dark', dailyTarget: 20,
  // engineDepthDesktop null: until the user picks one, the desktop uses the depth it
  // RECOMMENDS for its own measured speed (engine-setting.js › recommendDepth).
  engineOn: true, engineDepth: 14, engineDepthDesktop: null, deckSort: 'alpha',
  // The sound of a move, on every board.
  sounds: true,
  // How loud, in percent: one for phones and one for computers, whose speakers differ. On top
  // of the device's own volume.
  soundVolume: 50, soundVolumeDesktop: 50,
  // The optional layer over position mode: same cards, same schedule, walked in line
  // order. Off by default — position mode is the model, and this is a way of meeting it.
  lineMode: false,
  // How many of every ten cards you answer should be moves you have never seen.
  // Deliberately NOT a daily quota (ruled out on purpose): a rate scales with the
  // session where a quota scales with the clock. 2 by default (1-2 new moves every 10).
  // 0 puts new moves strictly last.
  newMix: 2,
  // "Get best until move": the user's move + anaPlus, never short of move anaMin. Two steps: up to anaMin first, then
  // anaPlus more (main.js autoDefaultFor).
  anaMin: 15, anaPlus: 5,
  // Lines longer than this many moves get a "Long line" bookmark (20 by default,
  // user-adjustable). 0 turns it off.
  longLine: 20,
  // The "Winning lines" threshold the Analyze decks dialog offers, the last one the user
  // picked, in pawns: a line counts as won once your color is ahead by more than this.
  wonLine: 1.5,
  // Saving a line that stops before this move asks first. 0 turns it off.
  shortLine: 15,
  // The pawns behind ?! / ? / ?? in the move lists (as in Enodare's Verdicts); null =
  // 0.5 / 1.0 / 1.5 (main.js › MOVE_NAG_DEFAULTS).
  moveNags: null,
  // Files Tabiya moves to the folder's .trash/ are deleted after this many days.
  // 0 keeps them until the user empties it.
  trashDays: 30,
  // How the bookmarks screen orders its list — see BM.BOOKMARK_SORTS. Color and
  // opening by default, because a repertoire is worked on one opening at a time.
  bookmarkSort: 'color',
  // How far back the history screen totals — see S.HISTORY_RANGES. A string,
  // because 'all' is one of the choices. 30 days by default: long enough to show a habit,
  // short enough that a bad week is still visible in it.
  historyRange: '30',
  // First-run tips. Portable, both: deliberately one switch for every device.
  // `tipsSeen` lists the tours already shown ('home', 'deck'); once both are, showTips
  // goes false and the list empties, so switching it back on replays both.
  showTips: true, tipsSeen: []
  // weakEvalPawns, an older setting, is not used: the suboptimal-line threshold is set in the desktop's
  // "Analyze this deck" dialog. A copy left in a folder settings file is simply
  // ignored, like evalThreshold's.
};

export async function getSettings(){
  const db = await dbP;
  return { ...DEFAULTS, ...((await db.get('settings', 'app')) || {}) };
}

export async function putSettings(s){
  const db = await dbP;
  await db.put('settings', s, 'app');
}

// ---------- bookmarks ----------
// One flat list under a single key: there are tens of these, not thousands, and the
// whole list is read and written together every time (it is exported as one file).

export async function getBookmarks(){
  const db = await dbP;
  return (await db.get('bookmarks', 'all')) || [];
}

// EVERY REMOVAL IS REMEMBERED HERE, not at the call sites. The folder merge is a union,
// so without a record of what was deleted, a bookmark deleted on one device would come
// straight back from the other one's copy — and be written back into the folder,
// resurrecting it where it had been deleted. Diffing here catches every path that drops one (Delete, a
// settled sweep, a decision on the Analyze screen, a deck leaving the folder, the MCP
// server) without any of them having to remember to say so. A bookmark that comes BACK
// clears its record.
//
// ONE WRITER AT A TIME, AND ONLY YOUR OWN CHANGES. Many places
// read the list, work (some wait on files or searches), then write their whole copy back, so a
// write made meanwhile by another one would be overwritten; and two writes at once could also lose
// each other's removal records (both read `removed`, both write it). So every write of the list
// or its records goes through ONE queue (`serial`), and a caller passes the list it STARTED from
// (`base`): only what it changed (added, edited, removed) is applied to the list as it is NOW
// (rebaseBookmarks). With nothing written meanwhile, the result is exactly the caller's list.
// Returns the list written, which callers keep as theirs.
let chain = Promise.resolve();
const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

export function putBookmarks(list, base = null){
  return serial(async () => {
    const db = await dbP;
    const cur = (await db.get('bookmarks', 'all')) || [];
    const out = base ? rebaseBookmarks(base, list, cur) : list;
    await writeBookmarksNow(db, cur, out);
    return out;
  });
}

/** An edit of the CURRENT list, inside the queue: `change(cur)` returns the new list (or the same
 *  one for no change). `change` must not write bookmarks itself (it would wait on its own queue). */
export function editBookmarks(change){
  return serial(async () => {
    const db = await dbP;
    const cur = (await db.get('bookmarks', 'all')) || [];
    const out = await change(cur);
    if(!out || out === cur) return cur;
    await writeBookmarksNow(db, cur, out);
    return out;
  });
}

async function writeBookmarksNow(db, before, list){
  const ids = new Set(list.map(b => b.id));
  const removed = { ...((await db.get('bookmarks', 'removed')) || {}) };
  const now = new Date().toISOString();
  let changed = false;
  for(const b of before) if(!ids.has(b.id)){ removed[b.id] = now; changed = true; }
  for(const id of ids) if(id in removed){ delete removed[id]; changed = true; }
  if(changed) await db.put('bookmarks', removed, 'removed');
  await db.put('bookmarks', list, 'all');
  for(const fn of bookmarkListeners) try { fn(list); } catch { /* a listener must not break a write */ }
}

// Every write of the list tells whoever subscribed — the header's Bookmarks count — so the
// count stays live whatever screen is open.
const bookmarkListeners = new Set();
export function onBookmarksChanged(fn){ bookmarkListeners.add(fn); return () => bookmarkListeners.delete(fn); }

// ---------- results an analysis could not save ----------
// { [deckId]: [{ fenKey, san, label, paths, when }] }: a search whose move no file held, so
// its marker had nowhere to go. Shown on that file's PGN errors card; this device only
// (only the desktop analyzes). Gone when the move is saved later or the file is edited.
export async function getUnsaved(){
  const db = await dbP;
  return (await db.get('bookmarks', 'unsaved')) || {};
}
export async function putUnsaved(map){
  const db = await dbP;
  await db.put('bookmarks', map, 'unsaved');
}

// { id: ISO time of removal }. Kept for good: an expiring record lets a deleted bookmark
// come back. A record is a line
// of about a hundred bytes, and it goes the moment the bookmark is added again.

export async function getBookmarkRemovals(){
  const db = await dbP;
  return (await db.get('bookmarks', 'removed')) || {};
}

/** Another folder was chosen: this device forgets the list and its removal records, and records
 *  nothing as removed. Returns the empty list. */
export function forgetBookmarks(){
  return serial(async () => {
    const db = await dbP;
    await db.put('bookmarks', {}, 'removed');
    await db.put('bookmarks', [], 'all');
    for(const fn of bookmarkListeners) try { fn([]); } catch { /* a listener must not break a write */ }
    return [];
  });
}

// For the merge, which has to adopt the folder's removals with THEIR times — a record
// stamped "now" on this device would outrank a bookmark re-added on the other one.
// `base`: the records the caller started from; only its own changes are applied to the
// records as they are NOW, so a removal recorded meanwhile by another write is kept.
export function putBookmarkRemovals(removed, base = null){
  return serial(async () => {
    const db = await dbP;
    let out = removed;
    if(base){
      out = { ...((await db.get('bookmarks', 'removed')) || {}) };
      for(const id of Object.keys(base)) if(!(id in removed)) delete out[id];
      for(const [id, when] of Object.entries(removed)) if(base[id] !== when) out[id] = when;
    }
    await db.put('bookmarks', out, 'removed');
  });
}

// A card the app took away itself is not one the user deleted: when it is called for again, it
// may come back.
export function forgetBookmarkRemovals(ids){
  if(!ids.length) return Promise.resolve();
  return serial(async () => {
    const db = await dbP;
    const removed = { ...((await db.get('bookmarks', 'removed')) || {}) };
    for(const id of ids) delete removed[id];
    await db.put('bookmarks', removed, 'removed');
  });
}

// ---------- watched folder ----------
// { kind, name, handle?, uri?, fingerprint: { "White/Sicilian": { "a.pgn": "size:mtime" } } }
// `handle` is a FileSystemDirectoryHandle (web); `uri` is a SAF tree uri (Android).
// Both are stored as-is — handles are structured-cloneable, so IndexedDB keeps them
// across launches along with the permission the user granted.

export async function getSync(){
  const db = await dbP;
  return (await db.get('sync', 'folder')) || null;
}

export async function putSync(rec){
  const db = await dbP;
  await db.put('sync', rec, 'folder');
}

export async function clearSync(){
  const db = await dbP;
  await db.delete('sync', 'folder');
}

// ---------- the marker scan ----------
// What the last walk over the PGN markers found, per deck, beside a hash of the text
// it was computed from. Kept so that a launch which changed nothing does no walking at
// all: the walk is the one genuinely expensive thing the app does at startup. Staleness
// is decided by the hash and never by age, so a file edited on the computer and carried
// in by Syncthing invalidates exactly its own deck and nothing else.
//
// It lives in the `settings` store under its own key rather than in a store of its own:
// a cache does not deserve a database migration.

export async function getTabScan(){
  const db = await dbP;
  return (await db.get('settings', 'tabscan')) || {};
}

export async function putTabScan(rec){
  const db = await dbP;
  await db.put('settings', rec, 'tabscan');
}

// The card keys of the training sets' lines (main.js › setScope), so Home draws the sets
// without building a move tree for each of their decks at every launch.
export async function getLineKeys(){
  const db = await dbP;
  return (await db.get('settings', 'linekeys')) || {};
}

export async function putLineKeys(rec){
  const db = await dbP;
  await db.put('settings', rec, 'linekeys');
}

export async function clearTabScan(){
  const db = await dbP;
  await db.delete('settings', 'tabscan');
}

// (No JSON export/import backup: progress and settings
// live in the repertoire folder itself — see folderstore.js — so the folder IS the
// backup, and a file-sync tool such as Syncthing carries it between machines.)
