// The stdio half of Tabiya's MCP server — what an assistant's client runs, as
// `<Tabiya> --mcp` (or, from this source tree, `electron desktop --mcp`).
//
// It is Tabiya's own binary in a second mode, so there is nothing extra to install and it
// is the same on Linux, Windows and macOS. It opens no window: it speaks MCP (JSON-RPC,
// one message per line) on stdin/stdout and forwards each tool call to the running app's
// loopback bridge (mcp-bridge.js), whose port and token it reads from the discovery file.
//
// The assistant must be able to open the app when it is closed. So a call that finds no
// app STARTS it — with its window, never a hidden copy (a headless instance can outlive
// its session and block the next launch) — and waits for the bridge to answer.
//
// ⚠️ Except when assistant access is OFF. The switch is the user's, it is off by default,
// and a launcher that started Tabiya only to be refused would be a window opening for
// nothing. It reads the same settings file the bridge does and says where to turn it on.
//
// ⚠️ stdout is the protocol. Nothing else may ever be written to it; diagnostics go to
// stderr, which MCP clients keep as a log.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { TOOLS, isWrite, modeOf } = require('./mcp-tools');
const { selfPath } = require('./self-path');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const START_TIMEOUT_MS = 45_000;

const INSTRUCTIONS =
  'Tabiya is a spaced-repetition trainer for a chess opening repertoire kept as PGN ' +
  'files, one folder per opening ("deck"), each for White or Black. Start with ' +
  'list_decks. Positions are drilled where it is the user\'s turn; learning_state says ' +
  'which moves they keep forgetting. Scores from evaluate are from White\'s point of view.';

const log = (...a) => process.stderr.write('[tabiya-mcp] ' + a.join(' ') + '\n');

function run({ app }){
  const userData = app.getPath('userData');
  const discoveryFile = path.join(userData, 'mcp.json');
  const settingsFile = path.join(userData, 'mcp-settings.json');
  const version = app.getVersion();

  const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
  const ok = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const mode = () => {
    try { return modeOf(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))); }
    catch { return 'off'; }
  };
  const discovery = () => {
    try { return JSON.parse(fs.readFileSync(discoveryFile, 'utf8')); } catch { return null; }
  };

  function request(d, method, url, body){
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1', port: d.port, method, path: url,
        headers: { authorization: 'Bearer ' + d.token,
                   ...(data ? { 'content-type': 'application/json',
                                'content-length': Buffer.byteLength(data) } : {}) }
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', c => { text += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
          catch { reject(new Error('bad reply from Tabiya')); }
        });
      });
      req.on('error', reject);
      if(data) req.write(data);
      req.end();
    });
  }

  async function alive(){
    const d = discovery();
    if(!d) return null;
    try {
      const r = await request(d, 'GET', '/ping');
      return r.status === 200 && r.body.ok ? { d, ready: r.body.ready } : null;
    } catch { return null; }
  }

  // Start the app the way its launcher would. From a source tree on Linux that is
  // tabiya.sh, which rebuilds the bundle first and logs; an explicit --user-data-dir (a
  // test profile) must reach the app too, so that case runs Electron directly.
  function launch(){
    const appPath = app.getAppPath();
    const udd = process.argv.find(a => a.startsWith('--user-data-dir='));
    const script = path.join(appPath, 'tabiya.sh');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.TABIYA_FROM_MCP = '1';          // see rememberSession(): do not save this session
    // The client gave us no desktop session; the app needs one to open its window. Use
    // the one Tabiya last ran in (mcp-bridge.js → rememberSession), and only for what is
    // missing — a client that does pass DISPLAY keeps its own.
    if(process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY){
      let saved = {};
      try { saved = JSON.parse(fs.readFileSync(path.join(userData, 'mcp-session.json'), 'utf8')); }
      catch { /* never run normally yet */ }
      const uid = process.getuid?.();
      const fallback = { DISPLAY: ':0', ...(uid !== undefined ? { XDG_RUNTIME_DIR: `/run/user/${uid}` } : {}) };
      for(const [k, v] of Object.entries({ ...fallback, ...saved })) if(!env[k]) env[k] = v;
      // ⚠️ X refuses a client with no authorization ("Authorization required"), and under
      // GNOME/Wayland the auth file is /run/user/<uid>/.mutter-Xwaylandauth.<random> — a
      // NEW name every login, so the remembered one goes stale at the next logout. Keep it
      // only if it still exists; otherwise take the newest mutter file, then ~/.Xauthority.
      if(!env.XAUTHORITY || !fs.existsSync(env.XAUTHORITY)){
        const dir = env.XDG_RUNTIME_DIR;
        const mutter = dir && fs.existsSync(dir)
          ? fs.readdirSync(dir).filter(f => f.startsWith('.mutter-Xwaylandauth.'))
              .map(f => path.join(dir, f))
              .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
          : [];
        const home = path.join(require('node:os').homedir(), '.Xauthority');
        const found = mutter[0] || (fs.existsSync(home) ? home : null);
        if(found) env.XAUTHORITY = found; else delete env.XAUTHORITY;
      }
      log('no display in the client environment; using', env.DISPLAY,
          env.XAUTHORITY ? 'with ' + env.XAUTHORITY : 'without X authorization');
    }
    const opts = { detached: true, stdio: 'ignore', env, cwd: appPath };
    const [cmd, args] = (!udd && process.platform === 'linux' && fs.existsSync(script))
      ? ['bash', [script]]
      : [selfPath(), app.isPackaged ? [...(udd ? [udd] : [])] : [appPath, ...(udd ? [udd] : [])]];
    // ⚠️⚠️ NOT A CHILD OF THIS PROCESS. An MCP client that stops or restarts this server
    // kills its whole process TREE — Claude Code's reaper signals every descendant,
    // `detached` or not — and Electron quits gracefully on SIGTERM. A child Tabiya would
    // close whenever the client reconnects the server. A shell that starts the
    // app in the background and exits at once leaves it orphaned (adopted by init or the
    // session's subreaper), so it lives on like an app opened from the menu.
    const child = process.platform === 'win32'
      ? spawn(cmd, args, opts)
      : spawn('/bin/sh', ['-c', '"$0" "$@" </dev/null >/dev/null 2>&1 &', cmd, ...args], opts);
    child.unref();
    log('started Tabiya (via pid', child.pid + ')');
  }

  let starting = null;
  async function connection(){
    const up = await alive();
    if(up) return up.d;
    if(!starting){
      starting = (async () => {
        launch();
        const until = Date.now() + START_TIMEOUT_MS;
        while(Date.now() < until){
          await new Promise(r => setTimeout(r, 400));
          const now = await alive();
          if(now) return now.d;
        }
        throw new Error(`Tabiya did not start within ${START_TIMEOUT_MS / 1000} s. Open it by hand and try again.`);
      })().finally(() => { starting = null; });
    }
    return starting;
  }

  async function callTool(id, name, args, retried = false){
    if(!TOOLS.some(t => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
    const text = t => ok(id, { content: [{ type: 'text', text: t }], isError: true });
    const m = mode();
    if(m === 'off')
      return text('Tabiya\'s MCP server is disabled. The user can enable it in ' +
                  'Tabiya → Settings → MCP server.');
    if(m === 'read' && isWrite(name))
      return text('Tabiya\'s MCP server is read-only. The user can allow changes in ' +
                  'Tabiya → Settings → MCP server → Enable (read/write).');
    try {
      const d = await connection();
      const r = await request(d, 'POST', '/call', { tool: name, args: args || {} });
      if(r.status !== 200) return text(r.body?.error || `Tabiya answered ${r.status}.`);
      // Tabiya closed while answering: a read is asked again of a fresh start,
      // once; a write is not — it may already be in the files, and undo_last says so.
      if(!r.body.ok && r.body.closed && !isWrite(name) && !retried){
        log('Tabiya closed during', name, '— starting it again and retrying once');
        return callTool(id, name, args, true);
      }
      if(!r.body.ok) return text(r.body.error || 'The call failed.');
      ok(id, { content: [{ type: 'text', text: JSON.stringify(r.body.result, null, 1) }] });
    } catch(e){
      text(e.message || String(e));
    }
  }

  function onMessage(msg){
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    switch(method){
      case 'initialize': {
        const asked = params?.protocolVersion;
        return ok(id, {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'tabiya', version },
          instructions: INSTRUCTIONS
        });
      }
      case 'ping': return ok(id, {});
      // Read-only mode lists only the read tools, so an assistant does not plan around
      // changes it will be refused. (Off still lists them all: each call then says how to
      // enable the server, which is more useful to the user than an empty list.)
      case 'tools/list':
        return ok(id, { tools: mode() === 'read' ? TOOLS.filter(t => !isWrite(t.name)) : TOOLS });
      case 'tools/call': return void callTool(id, params?.name, params?.arguments);
      default:
        if(isRequest) fail(id, -32601, `Method not found: ${method}`);
        // notifications (initialized, cancelled, …) need no answer
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    if(!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
    try { onMessage(msg); } catch(e){ log('error:', e.stack || e); if(msg.id != null) fail(msg.id, -32603, String(e.message || e)); }
  });
  rl.on('close', () => app.exit(0));
  log('ready');
}

// ⚠️ WINDOWS: Electron's main process there never receives what arrives on stdin, so a
// client's messages would go unanswered. The conversation runs instead in a second copy of
// this binary in Node mode (ELECTRON_RUN_AS_NODE), which reads stdin like any Node program
// and inherits this process's stdin and stdout. The command the client runs stays the same.
// TABIYA_MCP_VIA_NODE=1 takes this route on any system (for testing it off Windows).
function runViaNode({ app }){
  const context = { userData: app.getPath('userData'), version: app.getVersion(),
                    appPath: app.getAppPath(), isPackaged: app.isPackaged };
  const child = spawn(process.execPath, [__filename, ...process.argv.slice(1)], {
    stdio: 'inherit', windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TABIYA_MCP_CONTEXT: JSON.stringify(context) }
  });
  child.on('error', e => { log('could not start the MCP process:', e.message); app.exit(1); });
  child.on('exit', code => app.exit(code ?? 0));
}

// The Node-mode copy: no Electron `app` here, so the parent hands over what run() reads from it.
if(require.main === module){
  const context = JSON.parse(process.env.TABIYA_MCP_CONTEXT || '{}');
  delete process.env.TABIYA_MCP_CONTEXT;
  delete process.env.ELECTRON_RUN_AS_NODE;
  run({ app: { getPath: () => context.userData, getVersion: () => context.version,
               getAppPath: () => context.appPath, isPackaged: !!context.isPackaged,
               exit: code => process.exit(code) } });
}

const VIA_NODE = process.platform === 'win32' || process.env.TABIYA_MCP_VIA_NODE === '1';
module.exports = { run: VIA_NODE ? runViaNode : run };
