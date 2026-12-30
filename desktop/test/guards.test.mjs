// The guards: what an MCP client or the renderer may put on a
// line of UCI, and the schema check every MCP call goes through.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkArgs } = require('../electron/mcp-tools.js');
const { Engine, search, drillAllowed } = require('../electron/engine.js');
let pass = 0, fail = 0;
const ok = (c, m) => { if(c){ pass++; console.log('  ok  ' + m); } else { fail++; console.log('  FAIL ' + m); } };
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

// --- MCP arguments
ok(/whole number/.test(checkArgs('evaluate', { fen: START, depth: '12\nsetoption name Debug Log File value /tmp/x' })),
   'evaluate: a string depth is refused');
ok(checkArgs('evaluate', { fen: START, depth: 20, lines: 3 }) === null, 'evaluate: good arguments pass');
ok(/at most 30/.test(checkArgs('evaluate', { fen: START, depth: 99 })), 'evaluate: depth over the maximum is refused');
ok(/unknown argument/.test(checkArgs('evaluate', { fen: START, extra: 1 })), 'an argument not in the schema is refused');
ok(/must be an object/.test(checkArgs('evaluate', [1])), 'arguments that are not an object are refused');
ok(/required/.test(checkArgs('get_deck', {})), 'a missing required argument is refused');
ok(/must be one of/.test(checkArgs('learning_state', { filter: 'nope' })), 'an enum value outside the list is refused');

// --- the drill's commands (they come straight from the renderer)
for(const c of ['uci', 'isready', 'stop', 'setoption name MultiPV value 3', 'setoption name Hash value 256',
                'position fen ' + START, 'position fen ' + START + ' moves e2e4 e7e5', 'go depth 20',
                'go depth 18 searchmoves e2e4 d2d4'])
  ok(drillAllowed(c), 'drill allows: ' + c);
for(const c of ['setoption name Debug Log File value /home/u/.bashrc', 'setoption name EvalFile value /x',
                'setoption name SyzygyPath value /x', 'go depth 12\nsetoption name Debug Log File value /x',
                'position fen x', 'go depth 12; quit', 42])
  ok(!drillAllowed(c), 'drill refuses: ' + JSON.stringify(c));

// --- Engine.send never writes a line break inside a command
const cat = new Engine(process.platform === 'win32' ? process.execPath : '/bin/cat');
let threw = false;
try { cat.send('go depth 12\nsetoption name Debug Log File value /tmp/x'); } catch { threw = true; }
ok(threw, 'Engine.send refuses a command with a newline in it');
cat.quit();

// --- search() checks its values before any UCI is written
const sent = [];
const fake = { send: (...c) => sent.push(...c) };
for(const [o, what] of [[{ fen: START, depth: '12\nx' }, 'a string depth'], [{ fen: 'garbage', depth: 12 }, 'a bad FEN'],
                        [{ fen: START, depth: 12, multipv: '3\nx' }, 'a string MultiPV'],
                        [{ fen: START, depth: 12, searchmoves: ['e2e4\nquit'] }, 'bad searchmoves']]){
  let refused = false;
  try { await search(fake, o); } catch { refused = true; }
  ok(refused && sent.length === 0, `search refuses ${what} before writing anything`);
}

// --- the engine list and the job file (guards.js)
{
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { engineList, writeJob } = require('../electron/guards.js');
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'tabiya-guards-'));
  const list = engineList(() => path.join(dir, 'engines.json'));
  ok(list.allowedEngine('/opt/sf/stockfish') === '/opt/sf/stockfish', 'no list yet: the first engine asked for is adopted');
  let refused = false;
  try { list.allowedEngine('/bin/sh'); } catch { refused = true; }
  ok(refused, 'then any other binary is refused');
  list.rememberEngine('/opt/sf/stockfish-18');
  ok(list.allowedEngine('/opt/sf/stockfish-18') === '/opt/sf/stockfish-18', 'an engine the user picked is allowed');
  refused = false;
  try { list.allowedEngine('relative/sf'); } catch { refused = true; }
  ok(refused, 'a relative path is refused');

  const job = JSON.stringify({ format: 'tabiya-job', id: 'j1' });
  const pgn = path.join(dir, 'main.pgn');
  fs.writeFileSync(pgn, '1. e4 *\n');
  const tries = [[pgn, 'a .pgn path'], [path.join(dir, 'x.json.pgn'), 'a name not ending in .json'], ['rel/job.json', 'a relative path']];
  for(const [f, what] of tries){
    refused = false;
    try { writeJob(f, job, null); } catch { refused = true; }
    ok(refused, `writeJob refuses ${what}`);
  }
  ok(fs.readFileSync(pgn, 'utf8') === '1. e4 *\n', 'the PGN is untouched');
  const other = path.join(dir, 'settings.json');
  fs.writeFileSync(other, '{"theme":"dark"}');
  refused = false;
  try { writeJob(other, job, null); } catch { refused = true; }
  ok(refused && fs.readFileSync(other, 'utf8') === '{"theme":"dark"}', 'writeJob never replaces a .json that is not a job');
  refused = false;
  try { writeJob(path.join(dir, 'y.json'), '{"format":"other"}', null); } catch { refused = true; }
  ok(refused, 'writeJob refuses text that is not a job');
  const target = path.join(dir, 'runs', 'job.json');
  ok(writeJob(target, job, null).file === target && fs.existsSync(target), 'a new job file is written');
  ok(writeJob(target, job, null).file === target, 'an earlier job file may be replaced');
  const runnerSrc = path.join(dir, 'src-runner.mjs');
  fs.writeFileSync(runnerSrc, '// tabiya-job runner');
  const mine = path.join(dir, 'mine', 'tabiya-runner.mjs');
  fs.mkdirSync(path.dirname(mine)); fs.writeFileSync(mine, 'my own script');
  const w = writeJob(path.join(dir, 'mine', 'job.json'), job, runnerSrc);
  ok(w.runner === null && fs.readFileSync(mine, 'utf8') === 'my own script', 'a tabiya-runner.mjs that is not ours is left alone');
}

// --- the command an MCP client is given
{
  const { selfPath } = require('../electron/self-path.js');
  const mount = '/tmp/.mount_TabiyaAb12Cd', file = '/home/user/Apps/Tabiya.AppImage';
  ok(selfPath({ APPIMAGE: file, APPDIR: mount }, mount + '/tabiya-desktop') === file, 'an AppImage gives its own file, not its mount');
  ok(selfPath({ APPIMAGE: '/x/Terminal.AppImage', APPDIR: '/tmp/.mount_TermXy' }, '/opt/Tabiya/tabiya-desktop') === '/opt/Tabiya/tabiya-desktop',
     "another AppImage's variables are ignored");
  ok(selfPath({}, 'C:\\Tabiya\\Tabiya.exe') === 'C:\\Tabiya\\Tabiya.exe', 'an installed app gives its binary');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
