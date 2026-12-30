// Tabiya on the desktop — the Electron main process.
//
// It does exactly two things the renderer cannot: it opens a native folder picker,
// and it reads and writes real files. Everything else on screen is the same web app
// that runs on the phone, loaded unchanged out of app/.
//
// It also spawns UCI engines. That is why this file talks to the
// renderer through a named channel list rather than a general "run anything" bridge —
// the engine work should extend the list, not widen the hole.
const { app, BrowserWindow, Menu, ipcMain, dialog, session, shell } = require('electron');
const path = require('node:path');
const folder = require('./folder');
const engine = require('./engine');
const analyze = require('./analyze');
const prepare = require('./prepare');
const mcp = require('./mcp-bridge');
const guards = require('./guards');
const { selfPath } = require('./self-path');

let mainWindow = null;

const DEV_URL = process.env.TABIYA_DEV_URL || '';

// ---------- a test copy beside the user's own ----------
// With --profile=<dir>, or on FreshAgent's invisible screen (FRESHAGENT_SCREEN_PROFILE, or
// its --user-data-dir={profile}), ALL of this copy's state goes in that folder: the page's
// IndexedDB and localStorage (decks, progress, settings and the repertoire folder it was
// given, so none until one is picked there), the MCP files, Chromium's caches
// and the single-instance lock, so it never hands off to a running Tabiya.
const argOf = name => {
  const a = process.argv.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : '';
};
const PROFILE = argOf('profile') || process.env.FRESHAGENT_SCREEN_PROFILE || argOf('user-data-dir');
if(PROFILE){
  const dir = path.resolve(PROFILE);
  require('node:fs').mkdirSync(dir, { recursive: true });
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  app.setPath('crashDumps', path.join(dir, 'crashes'));
}

// ---------- `--mcp`: the same binary as an MCP server's stdio launcher ----------
// An assistant's client runs `Tabiya --mcp`. That process opens no window and serves MCP
// on stdin/stdout, forwarding to the running app (starting it if needed) — see
// mcp-shim.js. It must return before anything below creates a window.
const MCP_MODE = process.argv.includes('--mcp');
if(MCP_MODE){
  // ⚠️⚠️ No display. MCP clients start servers with a stripped environment — Claude Desktop
  // passes PATH and little else, no DISPLAY or WAYLAND_DISPLAY — and Electron's browser
  // process then dies at platform init ("Missing X server or $DISPLAY") before it can
  // answer. The cure is headless Ozone,
  // and it MUST be a command-line argument (`--ozone-platform=headless`, which mcp:info
  // puts in the config it shows): Electron picks the platform before this file runs, so
  // app.commandLine.appendSwitch here is too late.
  app.disableHardwareAcceleration();
  app.dock?.hide();
  require('./mcp-shim').run({ app });
}

// A desktop window for the desktop layout (app/desktop/wide.css): wider than it is
// tall. The minimum stays narrow enough to reach the
// compact tier (< 860px), which is the phone's layout unchanged.
const OWN_TITLEBAR = !process.argv.some(a => a.startsWith('--ozone-platform=headless'))
  && !process.env.TABIYA_SYSTEM_TITLEBAR;
function createWindow(){
  const win = new BrowserWindow({
    width: 1200,
    height: 860,
    minWidth: 420,
    minHeight: 600,
    title: PROFILE ? 'Tabiya (test copy)' : 'Tabiya',
    backgroundColor: '#1b1b1b',        // dark is the app's default; avoids a white flash
    // The page draws the title bar: the system
    // bar goes, the window keeps its frame (so its edges still resize it), and Electron draws
    // the three window buttons over the page's bar, in Tabiya's colors (topbar.js sets them
    // from the theme). The bar's empty parts move the window (-webkit-app-region: drag).
    // 43, not the bar's 44: the overlay paints its whole height, and at 44 it covered the bar's
    // bottom line under the window buttons.
    // ⚠️ Not in a headless run (tests, the MCP shim): with no display, Electron crashes on the
    // overlay (SIGSEGV). TABIYA_SYSTEM_TITLEBAR=1 brings the system bar back.
    ...(OWN_TITLEBAR ? { titleBarStyle: 'hidden',
                         titleBarOverlay: { color: '#1b1b1f', symbolColor: '#e9e9ee', height: 43 } } : {}),
    // No menu bar, not even on Alt — see installAppKeys() below.
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,                   // the preload needs require() for ipcRenderer
      backgroundThrottling: false,      // an analysis goes on with the window hidden
      spellcheck: false                 // not enough by itself: see setSpellCheckerLanguages below
    }
  });

  win.setMenuBarVisibility(false);
  // The window buttons in the theme's colors (topbar.js, on every theme change).
  ipcMain.on('win:overlay', (e, color, symbolColor) => {
    if(e.sender !== win.webContents) return;
    if(!OWN_TITLEBAR) return;
    try { win.setTitleBarOverlay({ color, symbolColor, height: 43 }); } catch { /* not supported here */ }
  });
  installAppKeys(win);

  if(DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));

  // Nothing in this app should ever open a URL, and Tabiya is offline by design — so
  // a navigation away from the bundle is a bug or an injection, not a feature. Both
  // are refused rather than handed to the system browser.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if(!DEV_URL || !url.startsWith(DEV_URL)) e.preventDefault();
  });

  // A reload (dev HMR) or a renderer crash drops the MCP handler until it says ready again.
  // ⚠️ NOT 'did-start-loading': Electron fires that on in-app screen changes too, and the
  // bridge then waits forever for a "ready" that never comes. 'did-navigate' is main-frame,
  // cross-document only; in-page navigation has its own event and does not fire it.
  win.webContents.on('did-navigate', () => mcp.rendererGone());
  win.webContents.on('render-process-gone', () => mcp.rendererGone());

  mainWindow = win;
  return win;
}

// ---------- the folder bridge ----------
//
// Every handler takes the repertoire root as its first argument. The root is held by
// the RENDERER, in the same IndexedDB record the phone keeps its SAF uri in, so the
// two shells store the folder the same way and main.js needs no desktop special case.
ipcMain.handle('folder:pick', async (_e) => {
  const r = await dialog.showOpenDialog({
    title: 'Choose your repertoire folder',
    properties: ['openDirectory', 'createDirectory']
  });
  if(r.canceled || !r.filePaths.length) throw new Error('cancelled');
  const root = r.filePaths[0];
  return { path: root, name: path.basename(root) };
});

ipcMain.handle('folder:list',       (_e, root, ...a) => folder.list(root, ...a));
ipcMain.handle('folder:listHidden', (_e, root) => folder.listHidden(root));
ipcMain.handle('folder:read',       (_e, root, ...a) => folder.read(root, ...a));
ipcMain.handle('folder:readFile',   (_e, root, ...a) => folder.readFile(root, ...a));
ipcMain.handle('folder:readPgn',    (_e, root, ...a) => folder.readPgn(root, ...a));
ipcMain.handle('folder:writeFile',  (_e, root, ...a) => folder.writeFile(root, ...a));
ipcMain.handle('folder:deleteFile', (_e, root, ...a) => folder.deleteFile(root, ...a));
ipcMain.handle('folder:pruneEmptyTrash', (_e, root) => folder.pruneEmptyTrash(root));
ipcMain.handle('folder:pruneEmptyDirs', (_e, root, ...a) => folder.pruneEmptyDirs(root, ...a));
ipcMain.handle('folder:listAnalysis', (_e, root) => folder.listAnalysis(root));
ipcMain.handle('folder:rename',     (_e, root, ...a) => folder.rename(root, ...a));
ipcMain.handle('folder:check',      (_e, root, ...a) => folder.check(root, ...a));

// "Open in Lichess" (Settings › Boards): the one URL Tabiya hands to the system
// browser, only on the user's tap. Anything else is refused, as every other navigation is.
ipcMain.handle('lichess:open', (_e, url) => {
  if(typeof url !== 'string' || !/^https:\/\/lichess\.org\/analysis\/[\w\/\-]+(\?color=(white|black))?$/.test(url)) return false;
  return shell.openExternal(url).then(() => true, () => false);
});

// ---------- the engine bridge ----------
//
// A short list of named channels, not one general "run this binary": the surface a
// compromised renderer could reach stays readable in one screen. The binary is chosen by
// the user through a native dialog, every channel that starts one refuses any other path
// (allowedEngine, guards.js), and probe() refuses anything that is not a chess engine.
const { allowedEngine, rememberEngine } = guards.engineList(() => path.join(app.getPath('userData'), 'engines.json'));
ipcMain.handle('engine:pick', async () => {
  const r = await dialog.showOpenDialog({
    title: 'Choose a Stockfish binary',
    properties: ['openFile'],
    defaultPath: app.getPath('home')
  });
  if(r.canceled || !r.filePaths.length) throw new Error('cancelled');
  rememberEngine(r.filePaths[0]);
  return r.filePaths[0];
});

ipcMain.handle('engine:probe', (_e, p) => engine.probe(allowedEngine(p)));
// `over` = Settings' overrides ({ threads, hashMb }); AUTO when empty.
ipcMain.handle('engine:defaults', (_e, over = {}) => ({ slots: engine.defaultSlots(),
  live: engine.strongOptions('live', over || {}), batch: engine.strongOptions('batch', over || {}),
  auto: engine.strongOptions('batch'), cores: engine.physicalCores(), hashGb: engine.hashChoicesGb(),
  ramMb: Math.round(require('node:os').totalmem() / 1048576) }));
ipcMain.handle('engine:speed', (_e, p) => engine.measureSpeed(allowedEngine(p)));

// Long-running. Progress goes back as events on the sender rather than as a resolved
// promise, because a deck is hundreds of searches and a bar that only moves at the end
// is not a bar. The renderer listens on 'engine:progress'.
// `journalId`: the queue item's id; its journal lives in userData/journal/ (answers.js).
const journalDir = () => path.join(app.getPath('userData'), 'journal');
const journalFile = id => path.join(journalDir(), String(id).replace(/[^\w.-]/g, '_') + '.jsonl');
ipcMain.handle('engine:analyzeDeck', async (e, opts) =>
  analyze.analyzeDeck({ ...opts, enginePath: allowedEngine(opts?.enginePath), journal: opts.journalId ? journalFile(opts.journalId) : null },
                      ev => { if(!e.sender.isDestroyed()) e.sender.send('engine:progress', ev); }));
// A finished item's journal goes; at start, every journal whose item is no longer queued goes too.
ipcMain.handle('engine:dropJournal', (_e, id) => { try { require('node:fs').unlinkSync(journalFile(id)); } catch { /* none */ } });
ipcMain.handle('engine:pruneJournals', (_e, keepIds = []) => {
  const fs = require('node:fs');
  const keep = new Set(keepIds.map(id => path.basename(journalFile(id))));
  let n = 0;
  try { for(const f of fs.readdirSync(journalDir()))
    if(f.endsWith('.jsonl') && !keep.has(f)){ fs.unlinkSync(path.join(journalDir(), f)); n++; } } catch { /* no folder */ }
  return n;
});

ipcMain.handle('engine:cancel', () => { analyze.cancel(); });
ipcMain.handle('engine:analyzeSlots', (_e, n) => { analyze.setSlots(n); });

// Prepared bookmark analysis: a pool of its own and one search per call — the
// renderer decides each next question from the last answer (electron/prepare.js).
ipcMain.handle('engine:prepOpen',   (_e, opts) => prepare.open({ ...opts, enginePath: allowedEngine(opts?.enginePath) }));
ipcMain.handle('engine:prepSearch', (e, opts) => prepare.one(opts,
  d => { if(!e.sender.isDestroyed()) e.sender.send('engine:progress', { type: 'searching', depth: d, target: opts.depth, bookmark: true }); }));
ipcMain.handle('engine:prepCancel', () => { prepare.cancel(); });
ipcMain.handle('engine:prepClose',  () => { prepare.close(); });

// ---------- server analysis ----------
// The job file goes where the caller says (default: userData/remote/), with the runner beside
// it so the two always travel together; the results file is read into the answer book, which
// the deck and bookmark runs read instead of Stockfish while an import is going (answers.js).
const answersBook = require('./answers');
const RUNNER = path.join(__dirname, '..', 'remote', 'dist', 'tabiya-runner.mjs');
ipcMain.handle('remote:dir', () => {
  const d = path.join(app.getPath('userData'), 'remote');
  require('node:fs').mkdirSync(d, { recursive: true });
  return d;
});
// The path can come from an MCP client: guards.writeJob holds it to what a job file is.
ipcMain.handle('remote:writeJob', (_e, file, text) => guards.writeJob(file, text, RUNNER));
ipcMain.handle('remote:loadAnswers', (_e, file) => answersBook.load(file));
ipcMain.handle('remote:answerStats', () => answersBook.stats());
ipcMain.handle('remote:closeAnswers', () => answersBook.close());

// ---------- the drill engine ----------
// A UCI conversation, not a request/response call: the renderer's own engine.js speaks
// UCI and expects lines back as they arrive, so 'engine:line' streams them exactly as
// the process prints them. Nothing here interprets a single one — parsing lives in the
// app, in one place, whichever engine produced them.
//
// ⚠️ The renderer cannot name a binary of its own choosing here either: allowedEngine()
// refuses any path the user did not pick in engine:pick.
ipcMain.handle('engine:drillOpen', (e, p) =>
  engine.drillOpen(allowedEngine(p),
    line => { if(!e.sender.isDestroyed()) e.sender.send('engine:line', line); },
    ()   => { if(!e.sender.isDestroyed()) e.sender.send('engine:gone'); }));
ipcMain.handle('engine:drillSend', (_e, cmds) => engine.drillSend(cmds));
ipcMain.handle('engine:drillClose', () => engine.drillClose());


// The content-security policy is NOT set here. It is a meta tag, injected into
// index.html by sync-frontend.mjs — the packaged app loads over file://, where
// session.webRequest.onHeadersReceived never fires, so a header set in this file
// would be a no-op that reads like protection. Verified by probe: an inline script
// is refused and a fetch to a remote origin fails, while Stockfish still compiles
// under 'wasm-unsafe-eval'.
// What an assistant's client needs to start the launcher: this binary, and — from a
// source tree, where the binary is a stock Electron — the app folder in front of --mcp.
// An AppImage runs from a mount folder that is new at every start: self-path.js names the file.
ipcMain.handle('mcp:info', () => ({
  command: selfPath(),
  args: [...(app.isPackaged ? [] : [app.getAppPath()]), '--mcp',
         // see MCP_MODE above: without it the launcher cannot start under a client
         ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : [])]
}));

// ⚠️ NO APPLICATION MENU. Alt is the app's own key — held, it puts a
// letter on every control (app/desktop/keys.js) — and the default menu, auto-hidden, would drop
// down over the screen on every press. Without a menu there is no bar for Alt to show.
//
// The keys a menu would carry are handled here instead, in before-input-event, which sees
// every key before the page does — and so can be tested over CDP, which a hidden menu's
// accelerators cannot (a key sent over CDP never reaches them). Zoom everywhere, in
// Chromium's own half-level steps; reload and the DevTools only from a source tree. macOS keeps an Edit menu,
// because there copy and paste reach a text field only through one.
function installAppKeys(win){
  win.webContents.on('before-input-event', (e, i) => {
    if(i.type !== 'keyDown' || i.alt || i.meta) return;
    const wc = win.webContents, ctrl = i.control;
    const act =
        ctrl && (i.key === '=' || i.key === '+')  ? () => wc.setZoomLevel(Math.min(9, wc.getZoomLevel() + 0.5))
      : ctrl && (i.key === '-' || i.key === '_')  ? () => wc.setZoomLevel(Math.max(-8, wc.getZoomLevel() - 0.5))
      : ctrl && i.key === '0'                     ? () => wc.setZoomLevel(0)
      : !ctrl && i.key === 'F11'                  ? () => win.setFullScreen(!win.isFullScreen())
      : app.isPackaged                            ? null
      : ctrl && i.code === 'KeyR'                 ? () => (i.shift ? wc.reloadIgnoringCache() : wc.reload())
      : (ctrl && i.shift && i.code === 'KeyI') || i.key === 'F12' ? () => wc.toggleDevTools()
      : null;
    if(act){ e.preventDefault(); act(); }
  });
}

// One Tabiya at a time: starting it again brings up the open window instead of a second app
// writing to the same folder.
// Not from a source tree under the dev server, which runs beside the real app on purpose.
const FIRST = MCP_MODE || !!DEV_URL || app.requestSingleInstanceLock();
if(!FIRST) app.quit();
else if(!MCP_MODE && !DEV_URL) app.on('second-instance', () => { if(mainWindow){ mainWindow.show(); mainWindow.focus(); } });

if(!MCP_MODE && FIRST) app.whenReady().then(() => {
  // Electron downloads a spelling dictionary from Google's servers on Windows and Linux, even
  // with `spellcheck: false`. With no languages there is nothing to download, and Tabiya never
  // goes online by itself. Before the first window: that is what starts the download.
  session.defaultSession.setSpellCheckerLanguages([]);
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
  mcp.init({ userData: app.getPath('userData'), window: () => mainWindow, ipcMain });
  mcp.rememberSession();
  createWindow();
  app.on('activate', () => {           // macOS: dock click with no windows open
    if(BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Belt and braces on the way out. Killing the parent does close the pipe, and Stockfish
// exits on EOF — verified — but an orphaned engine would sit on a core unnoticed, and
// that is not a bug worth finding out about the hard way.
app.on('before-quit', () => {
  try { engine.drillClose(); } catch { /* already gone */ }
  try { prepare.close(); } catch { /* nothing open */ }
  if(!MCP_MODE) mcp.stop('quit');    // removes the discovery file: nothing is listening
});

app.on('window-all-closed', () => {
  if(!MCP_MODE && process.platform !== 'darwin') app.quit();
});
