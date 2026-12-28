// Node test for the desktop filesystem backend. No Electron, no display.
//   node test/folder.test.mjs
//
// This is the half of the desktop app that can damage a repertoire, so it is the half
// with a test. The assertions are about matching the OTHER two backends' behavior —
// BOMs, dotfile exclusion, millisecond mtimes — rather than about Node's fs working.
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const folder = require('../electron/folder.js');

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

const root = await mkdtemp(path.join(tmpdir(), 'tabiya-folder-'));
const BOM = '﻿';

await mkdir(path.join(root, 'White/Sicilian/Open'), { recursive: true });
await mkdir(path.join(root, 'Black/French'), { recursive: true });
await mkdir(path.join(root, '.tabiya'), { recursive: true });
await writeFile(path.join(root, 'White/Sicilian/Open/Nf3.pgn'), BOM + '[Event "x"]\n\n1. e4 c5 2. Nf3 *\n');
await writeFile(path.join(root, 'Black/French/Advance.pgn'), '[Event "y"]\n\n1. e4 e6 *\n');
await writeFile(path.join(root, 'Black/French/notes.txt'), 'not a pgn');
await writeFile(path.join(root, '.tabiya/progress.json'), '{"a":1}');

console.log('\nlist()');
{
  const entries = await folder.list(root);
  const paths = entries.map(e => e.path).sort();
  ok(paths.length === 2, `finds both PGNs and nothing else (got ${paths.join(', ')})`);
  ok(paths[0] === 'Black/French/Advance.pgn', 'paths are relative to the root, forward-slashed');
  ok(!paths.some(p => p.includes('.tabiya')), 'the hidden .tabiya folder is not walked');
  ok(!paths.some(p => p.endsWith('.txt')), 'non-PGN files are ignored');
  const e = entries.find(x => x.path.endsWith('Nf3.pgn'));
  ok(typeof e.size === 'number' && e.size > 0, 'size is reported');
  const st = await stat(path.join(root, 'White/Sicilian/Open/Nf3.pgn'));
  ok(e.modified === Math.round(st.mtimeMs), 'modified is MILLISECONDS, as File.lastModified is');
  ok(e.modified > 1e12, 'and so is big enough not to be a seconds mtime in disguise');
}

console.log('\nlistHidden()');
{
  await writeFile(path.join(root, 'Black/French/.b-French.json'), '{}');
  await writeFile(path.join(root, 'Black/French/.b-French.sync-conflict-20261228-214200-7KXPQ2A.json'), '{}');
  const hidden = (await folder.listHidden(root)).sort();
  ok(hidden.length === 2 && hidden[0] === 'Black/French/.b-French.json', 'the hidden .json files beside the PGNs, .tabiya left out');
}

console.log('\nread() and the BOM');
{
  const [f] = await folder.read(root, ['White/Sicilian/Open/Nf3.pgn']);
  ok(f.text.startsWith(BOM), '⚠ the BOM survives the read — the whole write path depends on it');
  ok(f.text.includes('2. Nf3'), 'and the moves come through');
  const none = await folder.read(root, ['White/nope.pgn']);
  ok(none.length === 0, 'a file that vanished between scan and read is skipped, not thrown');
  ok((await folder.read(root, [])).length === 0, 'an empty request is an empty answer');
}

console.log('\nreadFile()');
{
  ok(await folder.readFile(root, '.tabiya/progress.json') === '{"a":1}', 'reads a hidden state file');
  ok(await folder.readFile(root, '.tabiya/missing.json') === null, 'missing is null, not a throw');
}

console.log('\nwriteFile()');
{
  await folder.writeFile(root, '.tabiya/new/deep.json', '{"b":2}');
  ok(await folder.readFile(root, '.tabiya/new/deep.json') === '{"b":2}', 'creates missing folders on the way');
  await folder.writeFile(root, 'White/Sicilian/Open/Nf3.pgn', BOM + '[Event "z"]\n\n1. d4 *\n');
  const back = await folder.readFile(root, 'White/Sicilian/Open/Nf3.pgn');
  ok(back.startsWith(BOM) && back.includes('1. d4'), 'a BOM written back is still there');
  const left = await readdir(path.join(root, 'White/Sicilian/Open'));
  ok(left.length === 1, `the temp file is gone after an atomic swap (found ${left.join(', ')})`);
  ok(!left.some(n => n.startsWith('.')), 'and it was dotted while it existed, so a racing scan skips it');
}

console.log('\nrename() and deleteFile()');
{
  await folder.writeFile(root, 'Black/French/tmp.pgn', 'x');
  await folder.rename(root, 'Black/French/tmp.pgn', 'renamed.pgn');
  ok(await folder.readFile(root, 'Black/French/renamed.pgn') === 'x', 'renames within the folder');
  let threw = false;
  try { await folder.rename(root, 'Black/French/renamed.pgn', '../escaped.pgn'); } catch { threw = true; }
  ok(threw, 'rename refuses a path where it wants a filename');
  await folder.deleteFile(root, 'Black/French/renamed.pgn');
  ok(await folder.readFile(root, 'Black/French/renamed.pgn') === null, 'deletes');
  let threw2 = false;
  try { await folder.deleteFile(root, 'Black/French/gone.pgn'); } catch { threw2 = true; }
  ok(!threw2, 'deleting something already absent is success');
}

console.log('\npath confinement');
{
  for(const bad of ['../outside.pgn', 'White/../../outside.pgn', '/etc/passwd']){
    let threw = false;
    try { await folder.readFile(root, bad); } catch(e){ threw = /escapes the repertoire folder/.test(e.message); }
    ok(threw, `refuses "${bad}"`);
  }
  ok(await folder.readFile(root, 'White/Sicilian/../Sicilian/Open/Nf3.pgn') !== null,
     'but a path that stays inside after resolving is fine');
}

console.log('\ncheck()');
{
  const c = await folder.check(root);
  ok(c.ok && c.write, 'a real writable folder is ok and writable');
  const gone = await folder.check(path.join(root, 'not-there'));
  ok(!gone.ok && !gone.write, 'a folder that is not there is neither');
  const file = await folder.check(path.join(root, 'Black/French/Advance.pgn'));
  ok(!file.ok, 'a FILE is not a folder — the ref points at something that changed underneath');
}

// Not the filesystem, but the other thing a run decides on its own: which positions it
// may skip. Wrong one way wastes an hour; wrong the other way never shows a number.
console.log('\nmeasured.js — what a deck analysis skips');
{
  const M = await import('../app/desktop/measured.js');
  const PW = await import('../app/src/pgnwrite.js');
  const mk = s => PW.parseTabMarkers(s)[0];
  ok(!M.measuredEnough(mk('[%tab e +0.2/28 SF19 =]'), 'SF19', 28),
     'an agreement with no runner-up is searched again');
  ok(M.measuredEnough(mk('[%tab e +0.2/28 SF19 = Nf6 +0.1]'), 'SF19', 28),
     'one that names the runner-up stands');
  ok(M.measuredEnough(mk('[%tab e -0.3/28 SF19 c3 +0.1]'), 'SF19', 28),
     'a disagreement stands — the engine\'s move is the alternative');
  ok(!M.measuredEnough(mk('[%tab e +0.2/26 SF19 = Nf6 +0.1]'), 'SF19', 28),
     'a shallower search does not stand');
  ok(M.measuredEnough(mk('[%tab e +6.0/22 SF19 =]'), 'SF19', 28),
     'a decisive position capped at depth 22 is not searched for five minutes again');
  ok(!M.measuredEnough(mk('[%tab e +6.0/16 SF19 =]'), 'SF19', 28), 'but not from depth 16');
  ok(!M.measuredEnough(mk('[%tab e +2.9/22 SF19 = a3 +2.5]'), 'SF19', 28), '+2.9 is not decisive');
  ok(M.measuredEnough(mk('[%tab e -M3/24 SF19 =]'), 'SF19', 28), 'a mate is');
  // One rule in both apps — the shared second-best count uses the same function.
  ok(M.decisive('-3.2') && M.decisive('M2') && M.decisive('−3.0') && !M.decisive('+2.9') && !M.decisive(null),
     'decisive: ±3 or a mate, read from the shared pgnwrite.js');
  // The runner-up is a second pass, chosen in the dialog.
  ok(M.measuredEnough(mk('[%tab e +0.2/28 SF19 =]'), 'SF19', 28, { seconds: false }),
     'with "fill in second-best moves" off, an agreement with no runner-up stands');
  ok(!M.measuredEnough(mk('[%tab e +0.2/26 SF19 =]'), 'SF19', 28, { seconds: false }),
     'but a shallower one is still searched');
  ok(M.plyOfFen('8/8/8/8/8/8/8/8 b - - 0 9') === 17 && M.plyOfFen('8/8/8/8 w') === Infinity,
     'runs search earliest move first: ply from the FEN');
  // Never search what the writer would decline anyway.
  ok(M.measuredEnough(mk('[%tab e +0.2/28 SF19 =]'), 'SF19', 20),
     'a deeper marker with no runner-up is not searched by a shallower run');
  ok(M.measuredEnough(mk('[%tab e +0.2/28 SF20 =]'), 'SF19', 28),
     'nor one from a newer Stockfish');
  ok(M.measuredEnough(mk('[%tab e +0.2/28 Lc0 =]'), 'SF19', 28),
     'nor one from another engine');
  ok(!M.measuredEnough(mk('[%tab e +0.2/28 SF18 =]'), 'SF19', 28),
     'an older Stockfish at equal depth is replaced, so it is searched');
}

await rm(root, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
