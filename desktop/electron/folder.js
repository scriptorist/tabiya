// The repertoire folder, as real files.
//
// This is the desktop half of foldersync.js's backend contract — the same shape SAF
// implements on Android and the File System Access API implements in a browser tab.
// The contract is not written down anywhere except in those two implementations, so
// the notes here are about where this one has to MATCH them rather than about Node.
const fs = require('node:fs/promises');
const path = require('node:path');
const { within } = require('./paths');

// Encodings. A PGN is read as UTF-8 when it is valid UTF-8, else as Windows-1252 (the
// encoding of older Windows chess tools), exactly as the Android plugin does; a plain
// UTF-8 decode would turn every accented letter of such a file into "�", and the next
// write would save the "�" for good. `enc` says which one it was, so a write can keep
// it (the folder's Encoding setting decides; pgnfiles.js passes it down).
//
// ⚠️ The BOM must survive. Many PGN tools write one at the start of a file, the app
// writes back what it read, and a read that ate the BOM would strip it from every
// file the editor touched: ignoreBOM keeps it in the text.
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const cp1252 = new TextDecoder('windows-1252');
function decode(buf){
  try { return { text: utf8Strict.decode(buf), enc: 'utf8' }; }
  catch { return { text: cp1252.decode(buf), enc: 'cp1252' }; }
}
// Windows-1252 has one byte per character; a character outside it cannot be written in
// that encoding, and the write is refused with a message the app recognises.
let to1252 = null;
function encode1252(text){
  if(!to1252){
    to1252 = new Map();
    for(let b = 0; b < 256; b++) to1252.set(cp1252.decode(Uint8Array.of(b)), b);
  }
  const out = Buffer.alloc(text.length);
  let n = 0;
  for(const ch of text){
    const b = to1252.get(ch);
    if(b === undefined) throw new Error(`TABIYA_NOT_1252: "${ch}" cannot be saved in Windows-1252.`);
    out[n++] = b;
  }
  return out.subarray(0, n);
}
const readPgnText = async abs => decode(await fs.readFile(abs));
const readText = async abs => (await readPgnText(abs)).text;

async function walk(root, dir, prefix, out){
  let entries;
  // An unreadable subfolder fails the whole scan: skipping it would look exactly
  // like its openings having been deleted, and the sync would remove their decks.
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch(e){ throw new Error(`Could not read the folder "${prefix || '.'}": ${e.code || e.message}`); }
  for(const e of entries){
    // Same exclusions as the other two backends: dotfiles (which is how .tabiya/
    // stays out of the deck scan) and macOS zip litter.
    if(e.name.startsWith('.') || e.name === '__MACOSX') continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const abs = path.join(dir, e.name);
    if(e.isDirectory()) await walk(root, abs, rel, out);
    else if(e.isFile() && /\.pgn$/i.test(e.name)){
      const st = await fs.stat(abs);
      // `modified` is milliseconds, matching File.lastModified — fileStamp() builds
      // the change-detection fingerprint out of `size:modified`, so a seconds-based
      // mtime here would make every scan look like a change.
      out.push({ path: rel, size: st.size, modified: Math.round(st.mtimeMs) });
    }
  }
}

// The hidden .json files beside the PGNs. The app picks the sync tools' conflict copies of its
// progress files out of them; which names those are is decided there, for every platform.
async function hiddenJson(dir, prefix, depth, out){
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for(const e of entries){
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if(e.isDirectory() && !e.name.startsWith('.') && depth < 2)
      await hiddenJson(path.join(dir, e.name), rel, depth + 1, out);
    else if(e.isFile() && e.name.startsWith('.') && e.name.endsWith('.json')) out.push(rel);
  }
}

module.exports = {
  decode, encode1252,
  async list(root){
    const out = [];
    await walk(root, root, '', out);
    return out;
  },

  async listHidden(root){
    const out = [];
    await hiddenJson(root, '', 0, out);
    return out;
  },

  async read(root, paths){
    const files = [];
    for(const p of paths){
      try { const { text, enc } = await readPgnText(within(root, p)); files.push({ path: p, text, enc }); }
      catch { /* vanished between the scan and the read; the planner copes */ }
    }
    return files;
  },

  // null for "not there", which is how the caller distinguishes a first run from a
  // failure. Anything else throws.
  async readFile(root, rel){
    try { return await readText(within(root, rel)); }
    catch(e){ if(e.code === 'ENOENT') return null; throw e; }
  },

  // A PGN with its encoding: { text, enc } (enc 'utf8' | 'cp1252'), or null when missing.
  async readPgn(root, rel){
    try { return await readPgnText(within(root, rel)); }
    catch(e){ if(e.code === 'ENOENT') return null; throw e; }
  },

  // Write to a temp file in the same directory, then rename over the target.
  // `enc` 'cp1252' saves the text as Windows-1252 (refused if a character does not fit);
  // anything else is UTF-8.
  //
  // ⚠️ This folder is live under Syncthing. A plain write is visible half-finished,
  // and a half-written PGN that syncs to the phone is a deck that will not parse.
  // rename(2) within one filesystem is atomic, so a reader sees the old file or the
  // new one and never a partial one. The temp name is dotted so a scan racing the
  // write skips it (walk() drops dotfiles) rather than reporting a phantom deck.
  async writeFile(root, rel, text, enc){
    const abs = within(root, rel);
    const bytes = enc === 'cp1252' ? encode1252(String(text)) : Buffer.from(String(text), 'utf8');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.tabiya-tmp`);
    try {
      await fs.writeFile(tmp, bytes);
      await fs.rename(tmp, abs);
    } catch(e){
      await fs.rm(tmp, { force: true });
      throw e;
    }
  },

  // The analysis files of "Analyze bookmarks":`.tabiya/analysis/*.pgn`, and that
  // folder only — the deck scan skips every dot folder by design, so this is the one door
  // into it. Paths come back relative to the root, ready for read/deleteFile. Missing = [].
  async listAnalysis(root){
    const dir = within(root, '.tabiya/analysis');
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch(e){ if(e.code === 'ENOENT') return []; throw e; }
    return entries.filter(e => e.isFile() && !e.name.startsWith('.') && /\.pgn$/i.test(e.name))
      .map(e => `.tabiya/analysis/${e.name}`);
  },

  // Missing is success — a caller cleaning up a file need not check for it first.
  async deleteFile(root, rel){
    await fs.rm(within(root, rel), { force: true });
  },

  // After a PGN goes to Tabiya's .trash, the folders it leaves EMPTY go too, from
  // its own folder upwards, stopping at the first one that still holds anything (rmdir
  // refuses a folder that is not empty, which is the whole safety of it) and never
  // touching the root or a dot folder.
  async pruneEmptyDirs(root, rel){
    let dir = path.posix.dirname(rel);
    while(dir && dir !== '.' && !dir.split('/').some(p => p.startsWith('.'))){
      try { await fs.rmdir(within(root, dir)); } catch { return; }
      dir = path.posix.dirname(dir);
    }
  },

  // Every empty folder under .trash, deepest first. rmdir refuses a folder with anything in
  // it, so this cannot lose a file. .trash itself stays.
  async pruneEmptyTrash(root){
    const walk = async dir => {
      let ents;
      try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for(const e of ents) if(e.isDirectory()){
        const sub = path.join(dir, e.name);
        await walk(sub);
        await fs.rmdir(sub).catch(() => {});
      }
    };
    await walk(within(root, '.trash'));
  },

  // Same-directory rename, the swap half of the app's own PGN write path. The caller
  // verifies by reading the target back, so this only has to be honest about failing.
  async rename(root, rel, newName){
    if(newName.includes('/') || newName.includes('\\'))
      throw new Error('rename takes a bare filename, not a path');
    const abs = within(root, rel);
    await fs.rename(abs, path.join(path.dirname(abs), newName));
  },

  // { ok, write }. `ok` is "the folder is still there" — on Android that question is
  // real (a revoked SAF grant), and here it answers a folder that was unmounted or
  // deleted since it was chosen, which is the same failure with a different cause.
  async check(root){
    try {
      const st = await fs.stat(root);
      if(!st.isDirectory()) return { ok: false, write: false };
    } catch { return { ok: false, write: false }; }
    try { await fs.access(root, require('node:fs').constants.W_OK); return { ok: true, write: true }; }
    catch { return { ok: true, write: false }; }
  }
};
