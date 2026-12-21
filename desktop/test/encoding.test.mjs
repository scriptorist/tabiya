// Windows-1252 PGNs on the desktop and a folder the scan cannot read.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const folder = require('../electron/folder.js');
let pass = 0, fail = 0;
const ok = (c, m) => { if(c){ pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m); } };

const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'tabiya-enc-'));
await fs.mkdir(path.join(root, 'White/Sicilian'), { recursive: true });
const rel = 'White/Sicilian/Main.pgn';
await fs.writeFile(path.join(root, rel), Buffer.from('[White "R\xe9ti"]\n\n1. e4 c5 *\n', 'latin1'));

const r = await folder.readPgn(root, rel);
ok(r.enc === 'cp1252' && r.text.includes('Réti'), 'a Windows-1252 PGN reads as such (é, not �)');
const [item] = await folder.read(root, [rel]);
ok(item.enc === 'cp1252', 'read() reports its encoding too');

await folder.writeFile(root, rel, r.text + ' ', 'cp1252');
const raw = await fs.readFile(path.join(root, rel));
ok(raw.includes(0xe9) && !raw.includes(0xc3), 'written back in Windows-1252');
let threw = '';
try { await folder.writeFile(root, rel, r.text + '{ ą }', 'cp1252'); } catch(e){ threw = e.message; }
ok(/^TABIYA_NOT_1252/.test(threw), 'a character Windows-1252 lacks is refused');
ok((await fs.readFile(path.join(root, rel))).equals(raw), 'and the file is untouched');

await folder.writeFile(root, rel, r.text, 'utf8');
ok((await folder.readPgn(root, rel)).enc === 'utf8', 'converted to UTF-8 when asked');

const bom = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('1. d4 *\n')]);
await fs.writeFile(path.join(root, 'White/b.pgn'), bom);
const b = await folder.readPgn(root, 'White/b.pgn');
await folder.writeFile(root, 'White/b.pgn', b.text, b.enc);
ok((await fs.readFile(path.join(root, 'White/b.pgn'))).equals(bom), 'a BOM is kept as it was');

// A subfolder the scan cannot open fails the scan instead of being skipped.
// Windows ignores a folder's permission bits, so there is nothing to lock there.
if(process.platform !== 'win32' && process.getuid?.() !== 0){
  const locked = path.join(root, 'Black');
  await fs.mkdir(locked);
  await fs.chmod(locked, 0o000);
  threw = '';
  try { await folder.list(root); } catch(e){ threw = e.message; }
  await fs.chmod(locked, 0o755);
  ok(/Could not read the folder "Black"/.test(threw), 'an unreadable subfolder fails the scan');
}
ok((await folder.list(root)).length === 2, 'a readable folder lists its PGNs');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
