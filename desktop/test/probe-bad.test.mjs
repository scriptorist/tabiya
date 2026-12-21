// A file that is not an engine (it exits at once) must make probe() fail, never crash the
// process: an unheard EPIPE on stdin would take the whole app down.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { probe } = require('../electron/engine.js');
// A program that exits at once on every system: Windows has no /bin/true.
const QUITTER = process.platform === 'win32'
  ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\where.exe` : '/usr/bin/true';
let pass = 0, fail = 0;
const ok = (c, m) => { if(c){ pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m); } };
let msg = '';
try { await probe(QUITTER); } catch(e){ msg = e.message; }
await new Promise(r => setTimeout(r, 500));   // the late EPIPE would land here
ok(/not a chess engine/.test(msg), 'probe of a program that exits at once rejects with a plain reason');
ok(true, 'the process is still alive');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
