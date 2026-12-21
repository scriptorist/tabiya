// The MCP launcher (`electron . --mcp`), spoken to as a real client would — JSON-RPC over
// stdio — in a throwaway profile. Needs the Electron binary (./setup.sh), no display.
//   node test/mcp.test.mjs
//
// What it pins down is the part that must hold with the app CLOSED: the handshake, the
// tool list, and that with assistant access OFF (the default) a call is refused and the
// app is NOT started — the privacy claim depends on that. The tools themselves run inside
// the app and were verified end to end over CDP against a copy of the repertoire.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

// The modes, and the rule that makes read-only safe: only a tool that SAYS it is a read
// is one. A tool that forgets the annotation is a write.
const tools = createRequire(import.meta.url)('../electron/mcp-tools.js');
console.log('\nmodes');
ok(tools.modeOf(null) === 'off', 'no settings file → disabled');
ok(tools.modeOf({ enabled: true }) === 'read', 'the older {enabled:true} reads as read only, never write');
ok(tools.modeOf({ mode: 'write' }) === 'write' && tools.modeOf({ mode: 'bogus' }) === 'off',
   'a known mode is kept, an unknown one is disabled');
const READS = ['list_decks', 'get_deck', 'find_position', 'learning_state',
               'list_bookmarks', 'evaluate', 'list_training_sets'];
ok(READS.every(n => !tools.isWrite(n)), 'the eight read tools say so');
ok(tools.TOOLS.filter(t => tools.isWrite(t.name)).length === tools.TOOLS.length - READS.length,
   'and every other tool is a write');
ok(tools.isWrite('some_new_tool') === true, 'an unannotated tool counts as a WRITE');

const profile = await mkdtemp(path.join(tmpdir(), 'tabiya-mcp-'));
// The electron package's main export is the binary's path on this system
// (electron.exe on Windows, inside Electron.app on macOS).
const ELECTRON = createRequire(import.meta.url)('electron');
const NO_SANDBOX = !!process.env.TABIYA_NO_SANDBOX
  || (process.platform === 'linux' && spawnSync('unshare', ['-U', 'true'], { stdio: 'ignore' }).status !== 0);
// Windows cannot start a program without SystemRoot, and Electron wants its profile folders.
const STRIPPED_ENV = process.platform === 'win32'
  ? Object.fromEntries(['PATH', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']
      .filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]))
  : { PATH: '/usr/bin:/bin', HOME: process.env.HOME };
// TABIYA_MCP_VIA_NODE=1 tests the Windows route (mcp-shim.js › runViaNode) on any system.
if(process.env.TABIYA_MCP_VIA_NODE) STRIPPED_ENV.TABIYA_MCP_VIA_NODE = process.env.TABIYA_MCP_VIA_NODE;
// ⚠️ Spawned the way Claude Desktop spawns it: a STRIPPED environment (PATH and HOME, no
// DISPLAY, no Wayland, no D-Bus) and the args Settings shows. Electron needs a display
// unless told --ozone-platform=headless, and a test that inherited this shell's DISPLAY
// could never catch that.
const child = spawn(ELECTRON,
  // TABIYA_NO_SANDBOX=1: inside an outer sandbox (e.g. Claude Code's bubblewrap) Chromium's own
  // sandbox cannot start and Electron aborts; the outer sandbox is the isolation there.
  // ⚠️ It is detected, not asked for: a run that forgot the variable aborted at startup with
  // SIGTRAP ("The SUID sandbox helper binary was found, but is not configured correctly") and
  // left a core dump each time.
  // Chromium wants a user namespace; when one cannot be made (bubblewrap refuses it), it falls
  // back to the setuid helper, which is not root-owned in node_modules.
  [HERE, '--mcp', '--ozone-platform=headless', `--user-data-dir=${profile}`,
   ...(NO_SANDBOX ? ['--no-sandbox'] : [])],
  { stdio: ['pipe', 'pipe', 'pipe'], env: STRIPPED_ENV });

let buf = '', stray = [], answered = 0;
const waiters = new Map();
child.stdout.on('data', d => {
  buf += d;
  let i;
  while((i = buf.indexOf('\n')) >= 0){
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    try { const m = JSON.parse(line); answered++; waiters.get(m.id)?.(m); }
    catch {
      // ⚠️ On Windows, Electron itself writes one empty line ("\r") at startup, before the
      // launcher has answered anything. Clients skip it with a logged parse error, so a
      // whitespace-only line is tolerated; anything with content is a real leak.
      if(!line.trim()) continue;
      stray.push(`${JSON.stringify(line)} after ${answered} answers`);
    }
  }
});
let id = 0;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const n = ++id;
  const t = setTimeout(() => reject(new Error(method + ' timed out')), 20000);
  waiters.set(n, m => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
});

console.log('\nhandshake (stripped environment, no display)');
const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
                                        clientInfo: { name: 'test', version: '0' } });
ok(init.result?.serverInfo?.name === 'tabiya', 'serverInfo names tabiya');
ok(init.result?.protocolVersion === '2025-06-18', 'the asked protocol version is accepted');
ok(!!init.result?.capabilities?.tools, 'it declares tools');
const odd = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
ok(odd.result?.protocolVersion === '2025-06-18', 'an unknown version gets the newest supported');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

console.log('\ntools/list');
const list = await rpc('tools/list', {});
const names = (list.result?.tools || []).map(t => t.name);
for(const n of ['list_decks', 'get_deck', 'find_position', 'learning_state',
                'list_bookmarks', 'evaluate'])
  ok(names.includes(n), n);
ok((list.result?.tools || []).every(t => t.inputSchema?.type === 'object' && t.description),
   'every tool has a description and an object schema');

console.log('\nthe MCP server DISABLED (the default)');
const call = await rpc('tools/call', { name: 'list_decks', arguments: {} });
ok(call.result?.isError === true, 'the call is refused as a tool error');
ok(/disabled.*Settings → MCP server/.test(call.result?.content?.[0]?.text || ''), 'and says where to enable it');
const files = await readdir(profile);
ok(!files.includes('mcp.json'), 'nothing is listening (no discovery file)');
const unknown = await rpc('tools/call', { name: 'rm_rf', arguments: {} });
ok(unknown.error?.code === -32602, 'an unknown tool is a protocol error');
const nomethod = await rpc('resources/list', {});
ok(nomethod.error?.code === -32601, 'an unknown method is "method not found"');

console.log('\nread only');
const { writeFile } = await import('node:fs/promises');
await writeFile(path.join(profile, 'mcp-settings.json'), JSON.stringify({ mode: 'read' }));
const ro = await rpc('tools/list', {});
const roNames = (ro.result?.tools || []).map(t => t.name);
ok(roNames.length === READS.length && roNames.every(n => !tools.isWrite(n)), 'tools/list shows only the read tools');
const refused = await rpc('tools/call', { name: 'set_comment', arguments: { deck: 'x', move: 'e4', comment: 'y' } });
ok(refused.result?.isError && /read-only/.test(refused.result.content[0].text), 'a write tool is refused as read-only');
ok(!(await readdir(profile)).includes('mcp.json'), 'and refusing it started nothing');

console.log('\nread/write');
await writeFile(path.join(profile, 'mcp-settings.json'), JSON.stringify({ mode: 'write' }));
const rw = await rpc('tools/list', {});
const rwNames = (rw.result?.tools || []).map(t => t.name);
for(const n of ['set_comment', 'lock_move', 'extend_line', 'settle_bookmark',
                'add_bookmark', 'remove_bookmark', 'undo_last', 'archive_deck', 'restore_deck'])
  ok(rwNames.includes(n) && tools.isWrite(n), n + ' (a write)');

ok(stray.length === 0, 'nothing but JSON-RPC on stdout' + (stray.length ? ': ' + stray.slice(0, 3).join(', ') : ''));

child.stdin.end();
await new Promise(r => child.on('exit', r));
await rm(profile, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
