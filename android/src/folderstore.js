// folderstore.js — progress and settings, saved INSIDE the repertoire folder.
//
// The watched folder is the single home of everything: the PGNs are the decks, and the
// app's state is written back beside them. Syncthing then moves the whole thing between
// machines.
//
//   <root>/Black/Horwitz Defense/.b-Horwitz Defense.json   scheduling + history, per deck
//   <root>/.tabiya/settings.json                            theme, engine threshold
//
// A deck's progress lives INSIDE its own opening folder, next to the PGNs
// it was built from, rather than in a shared .tabiya/progress/ directory. The point is
// that the two travel together: copy an opening folder to another machine and its
// scheduling goes with it, delete the folder and the progress goes with it too, and
// nothing has to be matched back up by name afterwards. It also makes the file
// findable — a deck you want to inspect by hand is where you would look for it.
//
// The name starts with a dot: an opening folder should still look like a folder of
// PGNs when you open it to edit one. It also keeps the file out of the deck scan by
// construction, since every layer already skips dot-names.
//
// Color first in the filename (w-French.json, not French-w.json) because you may play
// the French with both colors: the White and Black files then sort apart, and each
// says which side it is for without being opened.
//
// Two older layouts are read and migrated on the first write:
//   .tabiya/progress/w-French.json   the shared directory, color first
//   .tabiya/progress/French-w.json   the same, color last
//
// Plain JSON, deliberately: text diffs, and a Syncthing conflict copy can be merged
// by hand. Merging is card-by-card with the newer review winning, so two devices
// that both studied converge instead of one clobbering the other.
//
// IndexedDB stays as the on-device cache — reads at boot never wait for the folder,
// and everything still works if the folder is missing. The folder is the truth that
// travels; the cache is the truth that is fast.
//
// Pure merge logic first (unit-testable in Node), I/O at the bottom.

export const PROGRESS_FORMAT = 'tabiya-progress';
export const SETTINGS_FORMAT = 'tabiya-settings';
export const STATE_DIR = '.tabiya';

// "French-w" -> "w-French". Deck ids stay <opening>-<color> everywhere else; only
// the on-disk filename flips, purely for human-readable sorting.
export function progressFileName(deckId){
  const m = deckId.match(/^(.*)-([wb])$/);
  return m ? `${m[2]}-${m[1]}` : deckId;
}

// `dir` is the deck's own folder as the scan reported it ("Black/Horwitz Defense"), or
// the color folder alone for a loose White/Italian.pgn — a deck with no folder of its
// own must not have one invented for it, or SAF would create an empty directory that
// the next scan would then treat as a deck.
export const deckProgressPath = (dir, deckId) => `${dir}/.${progressFileName(deckId)}.json`;

// Every older home for the same file, newest first. Read, merged and removed on the
// first write; the order matters only for readability.
export const legacyProgressPaths = deckId => [
  `${STATE_DIR}/progress/${progressFileName(deckId)}.json`,   // shared directory, color first
  `${STATE_DIR}/progress/${deckId}.json`                      // shared directory, color last
];
const SETTINGS_PATH = `${STATE_DIR}/settings.json`;

// Bookmarks go out as a pair: the Markdown is for reading on the computer where the
// PGNs are edited, the JSON is what the app reads back so the list survives a reinstall
// and merges across devices. Both live in the folder, so Syncthing carries them.
export const BOOKMARKS_MD_PATH = `${STATE_DIR}/bookmarks.md`;
export const BOOKMARKS_JSON_PATH = `${STATE_DIR}/bookmarks.json`;

// Omitted suggestions are app state, not a to-do list, so there is no Markdown twin:
// nothing here is waiting to be done on the computer. It still lives in the folder,
// because a decision to keep your own move is exactly the kind of thing that must
// survive a reinstall and reach the other device.
export const OMITTED_JSON_PATH = `${STATE_DIR}/omitted.json`;

// ---------- pure merges ----------

// Later review wins. `last_review` is the honest clock — it moves only when you
// study. A record without one has never been reviewed, so it always loses to a
// reviewed record; `due` must NOT stand in for it (an unseen card's due is usually
// LATER than a studied card's last review, and would wrongly win). Between two
// unreviewed records, the later due is the more recently scheduled one.
const reviewTime = c => c?.last_review ? Date.parse(c.last_review) : 0;
const dueTime = c => c?.due ? Date.parse(c.due) : 0;

export function mergeCards(a, b){
  const out = { ...(a || {}) };
  for(const [key, rec] of Object.entries(b || {})){
    if(!(key in out)){ out[key] = rec; continue; }
    const mine = out[key];
    if(reviewTime(rec) > reviewTime(mine)
       || (reviewTime(rec) === reviewTime(mine) && dueTime(rec) > dueTime(mine)))
      out[key] = rec;
  }
  return out;
}

// Two sides of a day tally cannot be summed — after a round-trip both sides hold the
// merged copy and a sum would double-count. The larger n is the more complete record.
export function mergeDayTallies(a, b){
  const out = { ...(a || {}) };
  for(const [k, v] of Object.entries(b || {})){
    if(!(k in out) || (v.n || 0) > (out[k].n || 0)) out[k] = v;
  }
  return out;
}

export function mergeProgressFile(local, folder){
  return {
    cards: mergeCards(local?.cards, folder?.cards),
    days: mergeDayTallies(local?.days, folder?.days)
  };
}

// Key-order-independent equality, for "did the merge actually change anything?" —
// the two sides come from different stores, so insertion order proves nothing.
function canon(x){
  if(Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  if(x && typeof x === 'object')
    return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + canon(x[k])).join(',') + '}';
  return JSON.stringify(x) ?? 'null';   // undefined -> null, same as JSON round-trip
}
export const sameState = (a, b) => canon(a) === canon(b);

export function parseProgressFile(text){
  if(!text) return null;
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }   // a torn write is not fatal
  if(obj?.format !== PROGRESS_FORMAT || typeof obj.cards !== 'object') return null;
  return { cards: obj.cards || {}, days: obj.days || {} };
}

export function serializeProgressFile(deckId, cards, days){
  return JSON.stringify({
    format: PROGRESS_FORMAT, version: 1, deck: deckId,
    written: new Date().toISOString(), cards, days
  }, null, 1);
}

// ---------- I/O ----------
// All of it goes through the foldersync backend, so android/web stay symmetrical.
// Every function here is safe to call with a read-only grant: writes report `false`
// rather than throwing, and the caller surfaces "re-pick the folder" once.

// Returns { state, legacy }: `legacy` is true when any of the data came from a file in
// an older location, which tells the caller to write (and thereby move) it even if the
// content itself needs no update.
//
// EVERY known name is read, not new-with-fallback: Syncthing can deliver an
// older-location file from another device AFTER this one has already migrated (it
// studied offline on a build that writes the older layout, say). Fallback-only would leave those reviews
// sitting invisible in .tabiya/ forever; merging is already what these files know how
// to do, and the loser of a merge is only ever an older review of the same card.
//
// `failed` is true when a file could not be read. ⚠️ That is not "no file": a caller that
// took it for one would write this device's copy over progress it never saw.
//
// `texts` is what readStateTexts() returned, when the backend can read many files at once.
export async function readDeckState(backend, ref, deckId, dir, texts = null){
  const readFile = async path => {
    if(!texts?.has(path)) return backend.readFile(ref, path);
    const t = texts.get(path);
    if(t instanceof Error) throw t;
    return t;
  };
  try {
    let state = dir
      ? parseProgressFile(await readFile(deckProgressPath(dir, deckId)))
      : null;
    let legacy = false;
    for(const path of legacyProgressPaths(deckId)){
      const old = parseProgressFile(await readFile(path));
      if(!old) continue;
      legacy = true;
      state = state ? mergeProgressFile(state, old) : old;
    }
    return { state, legacy, failed: false };
  } catch { return { state: null, legacy: false, failed: true }; }
}

// The progress files of every deck in one read, or null when the backend has no such call.
export async function readStateTexts(backend, ref, decks){
  if(!backend.readFiles) return null;
  return backend.readFiles(ref, decks.flatMap(({ id, dir }) =>
    [...(dir ? [deckProgressPath(dir, id)] : []), ...legacyProgressPaths(id)]));
}

// `cleanLegacy` deletes the older copies after a successful write — asked for once per
// launch (the merge), not on every debounced save, so the migration does not cost a
// lookup per review burst.
export async function writeDeckState(backend, ref, deckId, dir, cards, days, { cleanLegacy = false } = {}){
  if(!dir) return false;              // no folder, nowhere to put it: the caller decides
  try {
    await backend.writeFile(ref, deckProgressPath(dir, deckId),
                            serializeProgressFile(deckId, cards, days));
    if(cleanLegacy && backend.deleteFile){
      for(const path of legacyProgressPaths(deckId)){
        try { await backend.deleteFile(ref, path); }
        catch { /* absent or undeletable — the new file already rules */ }
      }
    }
    return true;
  } catch { return false; }
}

// Removes a deck's progress file, wherever it lives. Used when the deck's folder has
// gone from the repertoire: the file inside it went with it, but a copy left in an older
// .tabiya/ location would otherwise resurrect the deck's scheduling if the opening ever
// came back under the same name.
export async function removeDeckState(backend, ref, deckId, dir){
  if(!backend.deleteFile) return;
  const paths = [...legacyProgressPaths(deckId)];
  if(dir) paths.unshift(deckProgressPath(dir, deckId));
  for(const path of paths){
    try { await backend.deleteFile(ref, path); }
    catch { /* already gone, or the folder went with it */ }
  }
}

export async function readFolderSettings(backend, ref){
  try {
    const obj = JSON.parse(await backend.readFile(ref, SETTINGS_PATH) || 'null');
    if(obj?.format !== SETTINGS_FORMAT || typeof obj.settings !== 'object') return null;
    return { updated: obj.updated || null, settings: obj.settings };
  } catch { return null; }
}

export async function writeFolderSettings(backend, ref, settings, updated){
  try {
    // introSeen stays out: an older per-device field ("this DEVICE showed the intro",
    // not "you know the app"), so it never travels. `updated` already travels at the
    // top level of the file.
    const { introSeen, updated: _u, ...portable } = settings;
    await backend.writeFile(ref, SETTINGS_PATH, JSON.stringify({
      format: SETTINGS_FORMAT, version: 1, updated, settings: portable
    }, null, 1));
    return true;
  } catch { return false; }
}
