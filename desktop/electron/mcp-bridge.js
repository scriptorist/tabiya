// The app half of the MCP server: a loopback-only listener that hands each tool call to
// the renderer, where the repertoire actually lives, and returns what it says.
//
// The app listens, and a small stdio launcher (mcp-shim.js, started by the assistant's client as
// `Tabiya --mcp`) proxies to it. The launcher reads the port and token from DISCOVERY.
//
// ⚠️⚠️ OFF BY DEFAULT, AND OFF MEANS NO LISTENER AT ALL. Tabiya's claim
// that nothing leaves the computer stays true until the user connects an assistant, and
// that is when they are warned. So the switch lives in SETTINGS_FILE, is false until the
// user turns it on in Settings (behind the warning), and while it is false nothing here
// binds a port. The launcher reads the same file, so it can say "turned off in Settings"
// without starting the app.
//
// ⚠️ Loopback plus a random token per start: the risk is not the assistant, it is anything
// else running as this user on this machine, and the token is what answers that.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { NAMES, MODES, isWrite, modeOf, checkArgs } = require('./mcp-tools');

const CALL_TIMEOUT_MS = 180_000;     // a deep `evaluate` is the slowest thing asked
const MAX_BODY = 1_000_000;

let server = null;
let token = null;
let files = null;                   // { discovery, settings } — set by init()
let getWindow = () => null;
let rendererReady = false;
const waitingForRenderer = [];
const pending = new Map();          // call id -> { resolve, timer }
let nextId = 1;

function init({ userData, window, ipcMain }){
  files = {
    discovery: path.join(userData, 'mcp.json'),
    settings: path.join(userData, 'mcp-settings.json')
  };
  getWindow = window;

  ipcMain.on('mcp:ready', () => {
    rendererReady = true;
    while(waitingForRenderer.length) waitingForRenderer.shift()();
  });
  ipcMain.on('mcp:result', (_e, msg) => {
    const p = pending.get(msg?.id);
    if(!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(msg);
  });
  ipcMain.handle('mcp:getMode', () => mode());
  ipcMain.handle('mcp:setMode', async (_e, m) => { await setMode(m); return mode(); });

  if(isEnabled()) start();
}

/** 'off' | 'read' | 'write' — read from the file every time, never cached, because the
 *  launcher reads the same file and the two must never disagree about what is allowed. */
function mode(){
  try { return modeOf(JSON.parse(fs.readFileSync(files.settings, 'utf8'))); }
  catch { return 'off'; }
}
const isEnabled = () => mode() !== 'off';

async function setMode(m){
  if(!MODES.includes(m)) throw new Error('unknown mode: ' + m);
  fs.writeFileSync(files.settings, JSON.stringify({ mode: m }, null, 2) + '\n');
  if(m === 'off') stop('off'); else await start();
}

/** A window reloaded (dev HMR, or a crash) has lost its handler until it says ready again. */
function rendererGone(){ rendererReady = false; }

function start(){
  if(server) return Promise.resolve();
  token = crypto.randomBytes(24).toString('hex');
  server = http.createServer(handle);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      // 0600: the token is the only thing between this port and any other local process.
      fs.writeFileSync(files.discovery,
        JSON.stringify({ port, token, pid: process.pid }, null, 2) + '\n', { mode: 0o600 });
      resolve();
    });
  });
}

// `why`: 'off' (the user chose Disable in Settings) or 'quit' (Tabiya is closing). When
// both said "turned off", a Tabiya that QUIT under a call read as a switch the user never
// touched. `closed` lets the launcher retry a read.
function stop(why = 'quit'){
  if(server){ server.close(); server = null; }
  token = null;
  try { fs.unlinkSync(files.discovery); } catch { /* already gone */ }
  for(const [id, p] of pending){
    clearTimeout(p.timer);
    p.resolve(why === 'off'
      ? { id, ok: false, error: 'The MCP server was turned off in Tabiya (Settings → MCP server).' }
      : { id, ok: false, closed: true,
          error: 'Tabiya was closed while answering this call (the MCP server was not turned off). ' +
                 'Call again: Tabiya is started when it is closed.' });
  }
  pending.clear();
}

function reply(res, status, obj){
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function handle(req, res){
  // Compared in constant time; a wrong or missing token gets nothing, not even a hint.
  const got = Buffer.from(String(req.headers.authorization || ''));
  const want = Buffer.from('Bearer ' + token);
  if(got.length !== want.length || !crypto.timingSafeEqual(got, want)) return reply(res, 401, { error: 'unauthorized' });

  if(req.method === 'GET' && req.url === '/ping') return reply(res, 200, { ok: true, ready: rendererReady });
  if(req.method !== 'POST' || req.url !== '/call') return reply(res, 404, { error: 'not found' });

  let body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => {
    body += chunk;
    if(body.length > MAX_BODY){ req.destroy(); }
  });
  req.on('end', async () => {
    let msg;
    try { msg = JSON.parse(body); } catch { return reply(res, 400, { error: 'bad json' }); }
    if(!NAMES.has(msg?.tool)) return reply(res, 400, { error: `unknown tool: ${msg?.tool}` });
    // Enforced here, not only hidden by the launcher: the bridge is the last thing between
    // a request and the repertoire, and a client can call a tool it was never listed.
    if(isWrite(msg.tool) && mode() !== 'write')
      return reply(res, 200, { ok: false, error: 'Tabiya\'s MCP server is read-only. The user can ' +
        'allow changes in Tabiya → Settings → MCP server → Enable (read/write).' });
    const args = msg.args ?? {};
    const bad = checkArgs(msg.tool, args);
    if(bad) return reply(res, 200, { ok: false, error: `${msg.tool}: ${bad}.` });
    reply(res, 200, await call(msg.tool, args));
  });
}

// Bounded: a call must never hang with no answer. The app that is still starting says
// ready within a few seconds; one that never does is a bug, and the assistant is told.
const READY_TIMEOUT_MS = 45_000;
function whenRendererReady(){
  if(rendererReady) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = ok => { clearTimeout(t); resolve(ok); };
    const t = setTimeout(() => {
      const i = waitingForRenderer.indexOf(ready);
      if(i >= 0) waitingForRenderer.splice(i, 1);
      resolve(false);
    }, READY_TIMEOUT_MS);
    const ready = () => done(true);
    waitingForRenderer.push(ready);
  });
}

async function call(tool, args){
  if(!await whenRendererReady())
    return { ok: false, error: 'Tabiya is open but not ready to answer — try again in a moment.' };
  const win = getWindow();
  if(!win || win.isDestroyed()) return { ok: false, error: 'Tabiya has no window open.' };
  const id = nextId++;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ id, ok: false, error: `${tool} did not answer within ${CALL_TIMEOUT_MS / 1000} s.` });
    }, CALL_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    win.webContents.send('mcp:call', { id, tool, args });
  });
}

// ⚠️ The desktop session this app was started in — display, Wayland socket, X auth, D-Bus.
// An MCP client starts the launcher WITHOUT them (Claude Desktop passes PATH and little
// else), so an app the launcher starts would have no screen to open on and die. Written
// on every normal start, read by the launcher when it has to start the app itself. Only
// names of sockets and files, nothing secret; the X auth file stays where it is.
const SESSION_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
                      'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS'];
function rememberSession(){
  if(process.platform !== 'linux') return;
  // An app the launcher started runs on a PATCHED-UP environment (no Wayland, D-Bus
  // "disabled:"); remembering that would overwrite the real session it was patched from.
  if(process.env.TABIYA_FROM_MCP) return;
  const env = {};
  for(const k of SESSION_VARS) if(process.env[k]) env[k] = process.env[k];
  if(!env.DISPLAY && !env.WAYLAND_DISPLAY) return;        // nothing worth remembering
  try {
    fs.writeFileSync(path.join(path.dirname(files.settings), 'mcp-session.json'),
      JSON.stringify(env, null, 2) + '\n', { mode: 0o600 });
  } catch { /* the launcher falls back to defaults */ }
}

module.exports = { init, stop, rendererGone, isEnabled, rememberSession, SESSION_VARS };
