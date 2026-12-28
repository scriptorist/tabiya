// foldersync.js — watch a folder of PGN files and keep decks in step with it.
//
// The point of this is Syncthing: the user edits the repertoire on a computer, Syncthing
// drops the changed .pgn files onto the phone, and Tabiya notices on next launch
// without anything being re-picked or re-imported by hand.
//
// Expected layout, one deck per Opening folder:
//
//   <root>/White/Sicilian/Open/Nf3.pgn      -> deck "Sicilian" (White)
//   <root>/White/Sicilian/Closed/g3.pgn     -> same deck, second file
//   <root>/Black/Caro-Kann/Advance.pgn      -> deck "Caro-Kann" (Black)
//
// Two backends sit behind one interface:
//   android — a small native plugin over the Storage Access Framework. The tree URI
//             the user grants is persistable, so it survives reboots, and SAF needs
//             no manifest permission at all (which keeps Tabiya at zero).
//   web     — the File System Access API, so the same feature works in a desktop
//             browser and the sync logic can be tested without a phone.

import { Capacitor, registerPlugin } from '@capacitor/core';
import { decodePgn, encodePgn } from './encoding.js';

export const Native = registerPlugin('FolderSync');

// ================================================================
// Pure logic — no I/O, so this part is unit-testable in Node.
// ================================================================

const COLORS = { white: 'w', black: 'b' };

// Turn a flat list of { path, ... } into deck groups. `path` is relative to the
// picked root and uses forward slashes.
//
// Anything outside a White/ or Black/ top-level folder is returned in `ignored` with
// a reason, rather than silently dropped — a repertoire file that never appears is a
// much worse failure than one that is reported as misplaced.
// ---------- sync conflict copies ----------
//
// This matters more than it looks. A conflict copy
// of a .pgn is STILL a .pgn: it lands inside a deck, doubles every position it holds,
// and — since the desktop writes evaluations by itself — a marker can be written
// into the dead copy instead of the file the user is actually editing. Nothing fails, nothing
// says anything, and the file being drilled is simply not the file being written.
//
// NOT ONE TOOL. The progress-JSON merge was designed against Syncthing's naming, and
// Dropbox names its own differently; a detector that knows one scheme is a detector that
// silently misses the others.
//
// AND TIGHT ON PURPOSE. A conflict copy is EXCLUDED from its deck, so a false
// positive would delete a variant from the drill — which is worse than the duplicate
// this exists to catch. Only patterns that cannot plausibly be a filename a user chose:
// no "(1)", no " 2", no "-DESKTOP-ABC123", however common those are as conflict names
// elsewhere. Missing a scheme costs a warning; inventing one costs a line of the
// repertoire.
const CONFLICT_PATTERNS = [
  // Syncthing — "2. d4.sync-conflict-20260907-142530-7KXPQ2A.pgn"
  /\.sync-conflict-\d{8}-\d{6}(-[A-Za-z0-9]+)?\./,
  // Dropbox and Nextcloud — "2. d4 (conflicted copy 2026-09-07).pgn",
  // "2. d4 (Alex's conflicted copy 2026-09-07).pgn"
  /\([^)]*conflicted copy[^)]*\)/i,
  // Seafile — "2. d4 (SFConflict user@example2026-09-07-14-25-30).pgn"
  /\(SFConflict[^)]*\)/i
];

/** A conflict copy of a deck's hidden progress file: `list` reports these beside the PGNs,
 *  as `stateConflicts`, and the sync merges them (folderstore.js). */
export const isStateConflict = path =>
  /(^|\/)\.[wb]-[^/]*\.json$/.test(path) && isConflictCopy(path.split('/').pop());

/** True if this path is a sync tool's conflict copy — of the file itself, or of any
 *  folder above it, which is how Dropbox conflicts a whole directory. */
export const isConflictCopy = path => CONFLICT_PATTERNS.some(re => re.test(String(path)));

export function groupByDeck(entries){
  const decks = new Map();
  const ignored = [];
  const conflicts = [];

  for(const e of entries){
    const parts = e.path.split('/').filter(Boolean);

    if(!/\.pgn$/i.test(e.path)){ continue; }                    // not ours; no report
    if(parts.some(s => s === '__MACOSX' || s.startsWith('._') || s.startsWith('.'))){
      continue;                                                  // sync/editor junk
    }
    // Before the White/Black test, so a conflict copy is reported as what it is rather
    // than as a file in the wrong place.
    if(isConflictCopy(e.path)){ conflicts.push({ path: e.path }); continue; }
    if(parts.length < 2){
      ignored.push({ path: e.path, why: 'not inside a White or Black folder' });
      continue;
    }

    const color = COLORS[parts[0].toLowerCase()];
    if(!color){
      ignored.push({ path: e.path, why: `top folder "${parts[0]}" is not White or Black` });
      continue;
    }

    // White/Sicilian/Open/Nf3.pgn -> opening "Sicilian", relative "Open/Nf3.pgn".
    // White/Italian.pgn (no opening folder) -> a one-file deck named "Italian";
    // dropping it would lose a real repertoire file over a naming detail.
    //
    // `dir` is where the deck's own files actually sit, which is NOT always folderPath:
    // a loose White/Italian.pgn has no folder of its own, and its progress file must go
    // beside it in White/ rather than conjure a White/Italian/ directory that the next
    // scan would read as an empty deck.
    let opening, rel, dir;
    if(parts.length === 2){
      opening = parts[1].replace(/\.pgn$/i, '');
      rel = parts[1];
      dir = parts[0];
    } else {
      opening = parts[1];
      rel = parts.slice(2).join('/');
      dir = `${parts[0]}/${opening}`;
    }

    const id = `${opening}-${color}`;
    if(!decks.has(id))
      decks.set(id, { id, opening, color, folderPath: `${parts[0]}/${opening}`, dir, files: [] });
    decks.get(id).files.push({ ...e, rel });
  }

  for(const d of decks.values())
    d.files.sort((a, b) => a.rel.localeCompare(b.rel));

  return {
    decks: [...decks.values()].sort((a, b) => a.opening.localeCompare(b.opening)),
    ignored,
    conflicts: conflicts.sort((a, b) => a.path.localeCompare(b.path))
  };
}

// Cheap identity for "has this file changed?". Size and mtime are enough to pick
// candidates; the caller confirms against the stored text before rebuilding, so a
// provider with a useless mtime costs a read, never a wrong answer.
export const fileStamp = f => `${f.size ?? -1}:${f.modified ?? 0}`;

// Which files must be re-read: new ones, ones whose stamp moved, and ones whose
// provider gave no usable mtime (we cannot tell, so we look).
export function changedFiles(deckGroup, fingerprint){
  const prev = fingerprint || {};
  return deckGroup.files.filter(f =>
    !(f.rel in prev) || prev[f.rel] !== fileStamp(f) || !f.modified
  );
}

export function fingerprintOf(deckGroup){
  const out = {};
  for(const f of deckGroup.files) out[f.rel] = fileStamp(f);
  return out;
}

// Merge freshly-read text over the deck's stored sources and report whether the set
// actually differs. This is the authority on "did anything change" — stamps only
// decide what is worth reading.
export function mergeSources(storedSources, freshFiles, currentPaths){
  const stored = new Map((storedSources || []).map(s => [s.path, s.text]));
  const next = new Map();

  // Keep only paths the folder still has, so a deleted file leaves the deck too.
  for(const p of currentPaths)
    if(stored.has(p)) next.set(p, stored.get(p));
  for(const f of freshFiles) next.set(f.rel, f.text);

  let changed = next.size !== stored.size;
  if(!changed)
    for(const [p, t] of next)
      if(stored.get(p) !== t){ changed = true; break; }

  return {
    changed,
    sources: [...next].map(([path, text]) => ({ path, text }))
  };
}

// ================================================================
// Backends
// ================================================================

// A third kind of shell — the Electron desktop app — lives in desktop/ and shares
// this file verbatim, so it registers its backend here at startup, before main.js runs.
// Keeping a registry is what lets that stay true: teaching this module about every
// shell it might one day run in is how a shared file starts needing a fork.
const extraBackends = new Map();          // kind -> { impl, detect }

export function registerBackend(kind, impl, detect){
  extraBackends.set(kind, { impl, detect: detect || (() => false) });
}

export function backendKind(){
  // A registered shell wins over the built-in detection, deliberately: an Electron
  // window is also a Chromium with showDirectoryPicker, and the picker is precisely
  // what a real filesystem backend exists to replace.
  for(const [kind, b] of extraBackends){ if(b.detect()) return kind; }
  if(Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('FolderSync')) return 'android';
  if(typeof window !== 'undefined' && 'showDirectoryPicker' in window) return 'web';
  return 'none';
}

/** Where the folder is, as Settings shows it: the path on a computer or in the phone's own
 *  storage; only the name where the system gives no path (another provider, the web). */
export function folderLabel(ref){
  if(ref?.path) return ref.path;
  const m = /^content:\/\/com\.android\.externalstorage\.documents\/tree\/([^/]+)/.exec(ref?.uri || '');
  if(m) try {
    const path = decodeURIComponent(m[1]).split(':').slice(1).join(':');
    if(path) return path;
  } catch { /* the name, below */ }
  return ref?.name || '';
}

// ---------- android (SAF) ----------
const androidBackend = {
  async pick(){
    const { uri, name } = await Native.pick();
    return { kind: 'android', uri, name };
  },
  async list(ref){
    const { entries, truncated, hidden } = await Native.list({ uri: ref.uri });
    entries.stateConflicts = (hidden || []).filter(isStateConflict);
    if(truncated) entries.truncated = true;     // partial listing: planSync says so
    return entries;
  },
  async read(ref, paths){
    if(!paths.length) return [];
    const { files } = await Native.read({ uri: ref.uri, paths });
    return files;
  },
  // Arbitrary-path file I/O, used only for the hidden .tabiya/ state files. Returns
  // null when the file does not exist; throws on anything else.
  async readFile(ref, path){
    try {
      const r = await Native.readFile({ uri: ref.uri, path });
      return r.text ?? null;
    } catch(e){
      if(/NOT_FOUND/.test(e?.code || '') || /not found/i.test(e?.message || '')) return null;
      throw e;
    }
  },
  // Many small files in one call: a Map path -> text, null when the file is not there and
  // an Error when it is there but could not be read. Looking files up one by one lists every
  // folder on the way to each of them, which on a phone costs more than reading the PGNs.
  async readFiles(ref, paths){
    const { files, failed } = await Native.readFiles({ uri: ref.uri, paths });
    const out = new Map(paths.map(p => [p, null]));
    for(const f of files) out.set(f.path, f.text);
    for(const p of failed) out.set(p, new Error('Could not read ' + p));
    return out;
  },
  // A PGN with its encoding ({ text, enc }), or null when it is not there.
  async readPgn(ref, path){
    try {
      const r = await Native.readFile({ uri: ref.uri, path });
      return r.text == null ? null : { text: r.text, enc: r.enc === 'cp1252' ? 'cp1252' : 'utf8' };
    } catch(e){
      if(/NOT_FOUND/.test(e?.code || '') || /not found/i.test(e?.message || '')) return null;
      throw e;
    }
  },
  async writeFile(ref, path, text, enc){
    await Native.writeFile({ uri: ref.uri, path, text, ...(enc === 'cp1252' ? { enc } : {}) });
  },
  // Only used to clean up renamed .tabiya/ state files; missing is success.
  async deleteFile(ref, path){
    await Native.deleteFile({ uri: ref.uri, path });
  },
  // Same-directory rename — the swap half of the PGN write path. The caller
  // verifies the result by reading the target back, so a provider that lies here is
  // caught there.
  async rename(ref, path, newName){
    await Native.rename({ uri: ref.uri, path, newName });
  },
  // A folder granted read access only cannot be written; writing needs a fresh pick.
  async canWrite(ref){
    try { const r = await Native.check({ uri: ref.uri }); return !!r.write; }
    catch { return false; }
  },
  async release(ref){
    try { await Native.release({ uri: ref.uri }); } catch { /* already gone */ }
  },
  async ok(ref){
    try { const r = await Native.check({ uri: ref.uri }); return !!r.ok; }
    catch { return false; }
  }
};

// ---------- web (File System Access) ----------

// Blob.text() decodes UTF-8 and — per spec — STRIPS a leading byte-order mark.
// Many PGN tools write one, and what is read here
// gets written back: a read that eats the BOM would make the editor silently strip
// it from every file it touches. ignoreBOM means "leave it in the output" (the
// android backend decodes bytes itself and does not have the problem).
// Windows-1252 files are decoded as such (encoding.js), never into "�".
const filePgn = async f => decodePgn(await f.arrayBuffer());
const fileText = async f => (await filePgn(f)).text;

async function walkWeb(dir, prefix, out){
  for await (const [name, handle] of dir.entries()){
    const path = prefix ? `${prefix}/${name}` : name;
    if(handle.kind === 'file' && isStateConflict(path)) (out.stateConflicts ||= []).push(path);
    if(name.startsWith('.') || name === '__MACOSX') continue;
    if(handle.kind === 'directory') await walkWeb(handle, path, out);
    else if(/\.pgn$/i.test(name)){
      const file = await handle.getFile();
      out.push({ path, size: file.size, modified: file.lastModified, handle });
    }
  }
}

// Walks `path` ("a/b/c.json") from the root handle. `create` makes missing folders
// on the way (write); without it a missing component returns null (read).
async function webResolve(root, path, create){
  const parts = path.split('/').filter(Boolean);
  let dir = root;
  for(const p of parts.slice(0, -1)){
    try { dir = await dir.getDirectoryHandle(p, { create }); }
    catch { return null; }
  }
  try { return await dir.getFileHandle(parts[parts.length - 1], { create }); }
  catch { return null; }
}

const webBackend = {
  async pick(){
    // readwrite: progress and settings are written back into the folder (.tabiya/).
    const handle = await window.showDirectoryPicker({ id: 'tabiya-repertoire', mode: 'readwrite' });
    return { kind: 'web', handle, name: handle.name };
  },
  async list(ref){
    const out = [];
    await walkWeb(ref.handle, '', out);
    // Handles are not persisted in the fingerprint; keep them for this scan only.
    ref._handles = new Map(out.map(e => [e.path, e.handle]));
    const entries = out.map(({ handle, ...rest }) => rest);
    entries.stateConflicts = out.stateConflicts;
    return entries;
  },
  async read(ref, paths){
    const files = [];
    for(const p of paths){
      const h = ref._handles?.get(p);
      if(!h) continue;
      const { text, enc } = await filePgn(await h.getFile());
      files.push({ path: p, text, enc });
    }
    return files;
  },
  async readFile(ref, path){
    const fh = await webResolve(ref.handle, path, false);
    if(!fh) return null;
    try { return await fileText(await fh.getFile()); }
    catch { return null; }
  },
  async readPgn(ref, path){
    const fh = await webResolve(ref.handle, path, false);
    if(!fh) return null;
    try { return await filePgn(await fh.getFile()); }
    catch { return null; }
  },
  async writeFile(ref, path, text, enc){
    const bytes = encodePgn(String(text), enc);      // throws before anything is created
    const fh = await webResolve(ref.handle, path, true);
    if(!fh) throw new Error(`Could not create "${path}" in the folder.`);
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
  },
  async deleteFile(ref, path){
    const parts = path.split('/').filter(Boolean);
    let dir = ref.handle;
    for(const p of parts.slice(0, -1)){
      try { dir = await dir.getDirectoryHandle(p); }
      catch { return; }                    // the folder is gone: nothing to delete
    }
    try { await dir.removeEntry(parts[parts.length - 1]); }
    catch { /* already absent */ }
  },
  // Same-directory rename. FileSystemFileHandle.move() where the browser has it
  // (OPFS always does — which is what the tests drive); copy-and-delete where it
  // does not. The caller reads the target back afterwards either way.
  async rename(ref, path, newName){
    const fh = await webResolve(ref.handle, path, false);
    if(!fh) throw new Error(`"${path}" is not there to rename.`);
    if(typeof fh.move === 'function'){
      await fh.move(newName);
      return;
    }
    const { text, enc } = await filePgn(await fh.getFile());
    const dir = path.split('/').slice(0, -1).join('/');
    await this.writeFile(ref, dir ? `${dir}/${newName}` : newName, text, enc);
    await this.deleteFile(ref, path);
  },
  async canWrite(ref){
    // No permission API on the handle (e.g. OPFS in tests): assume writable and let
    // the write itself be the judge — same leniency ok() shows for reads.
    if(!ref.handle?.queryPermission) return true;
    try { return (await ref.handle.queryPermission({ mode: 'readwrite' })) === 'granted'; }
    catch { return false; }
  },
  async release(){ /* nothing to release; the handle is simply forgotten */ },
  async ok(ref){
    if(!ref.handle?.queryPermission) return true;
    // Ask for readwrite so one prompt covers reading PGNs and writing .tabiya/; fall
    // back to read-only rather than failing the whole sync if write is refused.
    if((await ref.handle.queryPermission({ mode: 'readwrite' })) === 'granted') return true;
    // Chrome drops the grant between sessions; asking needs a user gesture, which the
    // caller supplies by only re-syncing from a button on a fresh launch.
    try { if((await ref.handle.requestPermission({ mode: 'readwrite' })) === 'granted') return true; }
    catch { /* fall through to read-only */ }
    if((await ref.handle.queryPermission({ mode: 'read' })) === 'granted') return true;
    try { return (await ref.handle.requestPermission({ mode: 'read' })) === 'granted'; }
    catch { return false; }
  }
};

export function backendFor(ref){
  const kind = ref?.kind || backendKind();
  if(extraBackends.has(kind)) return extraBackends.get(kind).impl;
  if(kind === 'android') return androidBackend;
  if(kind === 'web') return webBackend;
  return null;
}

// ================================================================
// The sync itself
// ================================================================

// Reads the folder and works out what each deck should now contain. Does not touch
// storage — the caller decides what to do with the plan, so the scan stays testable
// and a failure part-way through cannot leave decks half-written.
//
// The backend is passed in rather than resolved here: it is the only part that talks
// to a device, so injecting it lets the whole planner run against a fake in tests.
// deckLookup(id) -> stored deck record or null
// `onChanged` is called once, before the first changed file is read — the home screen's
// "Loading the changes…" line hangs on it, so a sync with nothing new says nothing.
// `onProgress(done, total)` counts the files read, for the first read of a folder.
const READ_BATCH = 32;       // files per read: small enough for the count to move

export async function planSync(backend, ref, fingerprints, deckLookup, { onChanged, onProgress } = {}){
  if(!backend) throw new Error('Folder syncing is not available on this device.');

  const entries = await backend.list(ref);
  const { decks, ignored, conflicts } = groupByDeck(entries);

  const plan = [];
  const cp1252 = [];                       // root paths of the files read as Windows-1252
  const work = [];
  for(const group of decks)
    work.push({ group, stored: await deckLookup(group.id),
                candidates: changedFiles(group, fingerprints?.[group.id]) });
  if(work.some(w => w.candidates.length || !w.stored)) onChanged?.();

  // Backends address files by the path they reported from list(), which is relative
  // to the picked ROOT ("White/Sicilian/Open/Nf3.pgn"). Decks store paths relative to
  // their own opening folder ("Open/Nf3.pgn"). Ask with the former, record the latter.
  // Read across the decks, not deck by deck: a backend reads a batch several files at a time.
  const wanted = work.flatMap(w => w.candidates.map(f => f.path));
  const read = new Map();
  for(let i = 0; i < wanted.length; i += READ_BATCH){
    onProgress?.(i, wanted.length);
    for(const f of await backend.read(ref, wanted.slice(i, i + READ_BATCH))) read.set(f.path, f);
  }
  if(wanted.length) onProgress?.(wanted.length, wanted.length);

  for(const { group, stored, candidates } of work){
    const fresh = candidates.map(f => read.get(f.path)).filter(Boolean);
    for(const f of fresh) if(f.enc === 'cp1252') cp1252.push(f.path);
    const relOf = new Map(candidates.map(f => [f.path, f.rel]));
    const freshFiles = fresh.map(f => ({ rel: relOf.get(f.path) ?? f.path, text: f.text }));
    const currentPaths = group.files.map(f => f.rel);
    const { changed, sources } = mergeSources(stored?.sources, freshFiles, currentPaths);

    plan.push({
      ...group,
      isNew: !stored,
      changed: !stored || changed,
      sources,
      fingerprint: fingerprintOf(group)
    });
  }

  // `complete`: false when the backend stopped at its file cap, so a deck missing from
  // this listing may still be there; the sync then removes nothing.
  // `readAll`: every file listed was read just now, so `cp1252` names all there are.
  return { plan, ignored, conflicts, stateConflicts: entries.stateConflicts || [], scanned: entries.length, complete: !entries.truncated, cp1252,
           readAll: !entries.truncated && read.size === entries.length };
}
