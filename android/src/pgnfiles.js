// pgnfiles.js — writing a PGN file without ever endangering it.
//
// The repertoire is the most valuable thing its owner has, and Tabiya edits it. The
// safety story is deliberately file-based — no database, no backup copies accumulating
// in the folder (moving the files to a new device and pointing Tabiya at that folder
// must behave exactly the same way). What stands instead:
//
//   temp-and-swap   — the new text goes to file.pgn.tmp; THAT file is read back and
//                     verified; only then is the original deleted and the temp
//                     renamed into place. The original is never opened for writing,
//                     so a failed write cannot damage it. Worst case (process dies
//                     mid-swap) leaves a visible .pgn.tmp holding good content, not
//                     a truncated .pgn.
//   verify-after-write — the caller says what must be true of the written text
//                     (parses, card count, marker present); a verification failure
//                     aborts before the original is touched, and fails LOUDLY.
//   rollback        — a batch touching N files that fails on file k restores the
//                     k−1 already swapped, from the sources held in memory.
//   session undo    — the pre-write text of every file edited since the app opened,
//                     in memory only, gone on close. Advertised as exactly that and
//                     nothing more.
//
// And the invariant that is the whole published safety story: Tabiya never writes
// to a PGN except as the direct result of a tap. Nothing here is called from sync.

import { looks1252 } from './encoding.js';

// ---------------------------------------------------------------
// Session undo
// ---------------------------------------------------------------
// `${deckId}|${rel}` -> the file's text before this session first edited it.
export const sessionUndo = new Map();

// The last operation's pre-write texts, for a one-tap undo of exactly that
// operation. Overwritten by the next one; session-scoped like everything else here.
export let lastOp = null;
export function setLastOp(op){ lastOp = op; }

// ---------------------------------------------------------------
// Paths
// ---------------------------------------------------------------
// Deck sources hold paths relative to the OPENING folder; backends address from the
// picked root. `folderDir` bridges them — it is the deck's real directory, which for
// a loose White/Italian.pgn is just "White" rather than an invented "White/Italian".
export const rootPath = (deck, rel) => `${deck.folderDir}/${rel}`;

const baseName = p => p.split('/').pop();

// ---------------------------------------------------------------
// One file, safely
// ---------------------------------------------------------------
// `verify(text)` returns null when the text is good, or a human-readable reason when
// it is not. It runs against what was actually read back from the device, not
// against what was sent — a provider that mangles the write is caught here.

// ---------------------------------------------------------------
// What is on disk now, and in which encoding
// ---------------------------------------------------------------
// A PGN is UTF-8 or Windows-1252 (the backends decode both). A write keeps a Windows-1252
// file in Windows-1252 unless the folder's Encoding setting says "Always convert to UTF-8";
// `keepCp1252` is main.js's reading of that setting. When the new text holds a character
// Windows-1252 cannot store, `askConvert(name)` asks the user whether to save that file as
// UTF-8 instead (true) or write nothing (false).
let hooks = { keepCp1252: () => true, askConvert: async () => false };
export function setEncodingHooks(h){ hooks = { ...hooks, ...h }; }

export async function onDisk(backend, ref, path){
  if(backend.readPgn) return backend.readPgn(ref, path);
  const text = await backend.readFile(ref, path);
  return text == null ? null : { text, enc: 'utf8' };
}

// Thrown when the file on disk is no longer the text an edit was planned from: another
// app, or a sync from another device, changed it since Tabiya last read it. Writing would
// throw that change away, so nothing is written; the caller re-reads the folder.
export class ChangedOnDiskError extends Error {
  constructor(name){
    super(`${name} was changed outside Tabiya since it was last read (another app or device). ` +
          'Nothing was written; Tabiya is reading it again, so try once more.');
    this.changedOnDisk = true;
  }
}
const NOT_1252 = /TABIYA_NOT_1252/;

// `expect`: the text the edit was planned from. When given, the file on disk must still
// hold exactly that text, or ChangedOnDiskError. `null` = the file must not exist yet.
// `enc`: the encoding to save it in, whatever the setting says (the conversion's own write).
// A file in an encoding Tabiya doesn't know (looks1252) always keeps its bytes.
export async function writeVerified(backend, ref, path, newText, verify, { expect, enc: as = null } = {}){
  const tmp = path + '.tmp';

  const cur = await onDisk(backend, ref, path);
  if(expect !== undefined && (cur?.text ?? null) !== expect) throw new ChangedOnDiskError(baseName(path));
  const unknown = cur?.enc === 'cp1252' && !looks1252(cur.text);
  let enc = as || (cur?.enc === 'cp1252' && (unknown || hooks.keepCp1252()) ? 'cp1252' : 'utf8');

  try { await backend.writeFile(ref, tmp, newText, enc); }
  catch(e){
    if(!NOT_1252.test(e?.message || '')) throw e;
    try { await backend.deleteFile(ref, tmp); } catch { /* nothing was written */ }
    if(unknown)
      throw new Error(`${baseName(path)} is neither UTF-8 nor Windows-1252, so it cannot hold some of the new text. ` +
                      'Nothing was written. Save it as UTF-8 in the program that made it, and try again.');
    if(!(await hooks.askConvert(baseName(path))))
      throw new Error(`${baseName(path)} is saved as Windows-1252, which cannot hold some of the new text. ` +
                      'Nothing was written.');
    enc = 'utf8';
    await backend.writeFile(ref, tmp, newText, enc);
  }
  const back = await backend.readFile(ref, tmp);
  if(back !== newText){
    try { await backend.deleteFile(ref, tmp); } catch { /* leave the evidence */ }
    throw new Error(`The write to ${baseName(path)} did not read back intact — the file was NOT touched.`);
  }
  const why = verify ? verify(back) : null;
  if(why){
    try { await backend.deleteFile(ref, tmp); } catch { /* leave the evidence */ }
    throw new Error(`Refusing to write ${baseName(path)}: ${why} The file was NOT touched.`);
  }

  // The swap. Between the delete and the rename there is a moment with only the
  // .tmp on disk — it holds verified content, which is why the verify runs FIRST.
  if(backend.rename){
    await backend.deleteFile(ref, path);
    await backend.rename(ref, tmp, baseName(path));
  } else {
    // No rename on this backend: write-in-place is the fallback. The verified temp
    // stays until the target is confirmed, so the content always exists somewhere.
    await backend.writeFile(ref, path, newText, enc);
  }

  const finalText = await backend.readFile(ref, path);
  if(finalText !== newText)
    throw new Error(`${baseName(path)} did not verify after the swap — check the folder; a .pgn.tmp with the intended content may be present.`);
  if(!backend.rename){
    try { await backend.deleteFile(ref, tmp); } catch { /* stray temp, not data loss */ }
  }
}

// ---------------------------------------------------------------
// A batch of files, atomically-ish
// ---------------------------------------------------------------
// fileEdits: [{ rel, newText }] against `deck.sources`. Every file goes through
// writeVerified; a failure part-way rolls the finished ones back to the text still
// held in deck.sources (which the caller only updates after this returns). The
// error thrown names what happened, including a rollback that itself failed —
// silence is the one behavior this path must never have.

// `onProgress(done, total)` is called after each file is safely in place. A write
// touching several files takes seconds on a phone — temp, read back, verify, swap,
// each one — and the caller is expected to say so on screen rather than freeze.
//
// `undoable: false` leaves the last operation alone: the desktop's background
// analysis writes measurements every few minutes, and Undo must still take back what the
// user last did rather than the analysis's latest batch.
export async function applyToFiles(backend, ref, deck, fileEdits, verifyFor, onProgress,
                                   { undoable = true } = {}){
  const done = [];
  for(const fe of fileEdits){
    const key = `${deck.id}|${fe.rel}`;
    const prev = deck.sources.find(s => s.path === fe.rel)?.text;
    if(!sessionUndo.has(key)) sessionUndo.set(key, prev);
  }
  try {
    for(const fe of fileEdits){
      // Planned from deck.sources: the file must still be that text (a file the deck does
      // not know yet is not checked).
      const planned = deck.sources.find(s => s.path === fe.rel)?.text;
      await writeVerified(backend, ref, rootPath(deck, fe.rel), fe.newText,
                          verifyFor ? verifyFor(fe) : null, { expect: planned });
      done.push(fe);
      onProgress?.(done.length, fileEdits.length);
    }
  } catch(e){
    const failedRolls = [];
    for(const fe of done){
      const orig = deck.sources.find(s => s.path === fe.rel)?.text;
      if(orig === undefined) continue;
      try { await writeVerified(backend, ref, rootPath(deck, fe.rel), orig, null, { expect: fe.newText }); }
      catch { failedRolls.push(fe.rel); }
    }
    if(failedRolls.length)
      throw new Error(`${e.message} Rolling back also failed for: ${failedRolls.join(', ')} — ` +
                      'restore these from your sync history before drilling on.');
    const err = new Error(done.length
      ? `${e.message} The ${done.length} file(s) already written were rolled back — nothing changed.`
      : e.message);
    if(e?.changedOnDisk) err.changedOnDisk = true;
    throw err;
  }

  if(undoable) setLastOp({
    deckId: deck.id,
    files: fileEdits.map(fe => ({
      rel: fe.rel,
      prevText: deck.sources.find(s => s.path === fe.rel)?.text
    }))
  });
  return done.length;
}

// Put the last operation's files back exactly as they were. In-memory and
// session-scoped — this is a second thought, not a version history.
export async function undoLastOp(backend, ref, deck){
  if(!lastOp || lastOp.deckId !== deck.id) return 0;
  const op = lastOp;
  for(const f of op.files){
    if(f.prevText === undefined) continue;
    await writeVerified(backend, ref, rootPath(deck, f.rel), f.prevText, null);
  }
  lastOp = null;
  return op.files.length;
}
