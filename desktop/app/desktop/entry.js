// The desktop entry point. index.html loads this instead of src/main.js.
//
// Registration has to happen BEFORE main.js runs, because main.js resolves a backend
// during its own startup — hence the dynamic import at the foot rather than a static
// one at the top, which would be hoisted above the registration and defeat it.
import { registerBackend } from '../src/foldersync.js';
import { registerDepthProfile } from '../src/engine.js';
import { desktopBackend } from './backend.js';
import { NO_ENGINE_PROFILE } from './engine-setting.js';
import './wide.css';
import './keys.css';
import './topbar.css';

// The wide-screen layout's gate. Every rule in wide.css is scoped to this attribute as
// well as to a width, so a narrowed window is the phone layout and the file could move
// into the shared stylesheet one day without the phone matching any of it. Set before
// main.js draws its first screen, so nothing is ever painted in the wrong layout.
document.documentElement.dataset.shell = 'desktop';

// The detector is the preload bridge's own presence. An Electron window is also a
// Chromium and would otherwise be detected as 'web', picking the File System Access
// path — the folder picker with a permission grant to renew, which is exactly what
// having real filesystem access is for.
registerBackend('desktop', desktopBackend, () => !!globalThis.window?.tabiyaDesktop);

// The drill's search depth, which is a per-shell setting rather than one number every
// device shares through the folder. A phone's 14 is a stop-and-think beat paid on a phone
// processor; the same 14 on a laptop is a wait for nothing.
//
// The placeholder list goes up first, because main.js reads a depth during its own
// startup and the answer to "which engine" needs a round trip to the main process. If
// Settings names a Stockfish binary, applyEngine() below swaps in both the native
// transport and the deeper list it earns.
registerDepthProfile(NO_ENGINE_PROFILE);

// main.js runs the whole app on import, so it goes AFTER the backend registration and
// BEFORE anything that needs the app's own exports.
const app = await import('../src/main.js');

// The desktop's own tip texts and screens, before the first sync lets any tip run.
const { installDesktopTips } = await import('./desktop-tips.js');
installDesktopTips(app);

// Desktop-only features, which the phone app knows nothing about. They hang off the
// seams main.js exports rather than off edits to it, because this repo shares that file
// verbatim and cannot edit it.
const { installAnalyze } = await import('./analyze.js');
installAnalyze(app);

// The top bar: after Analyze, whose Analysis and Queue doors it moves up there.
const { installTopbar } = await import('./topbar.js');
installTopbar(app);

const { installEngineSetting, applyEngine } = await import('./engine-setting.js');
installEngineSetting(app);

// The half of the wide-screen layout a stylesheet cannot do: the two color columns on
// the deck and bookmark lists, and the sort selects that lose an option color no longer
// needs. Both undo themselves below 860px. See wide.js.
const { installWide } = await import('./wide.js');
installWide();

// The MCP server's app half: the Settings switch (off by default), the tool handlers and
// the "Assistant" pill. Installed after main.js so Settings and the store exist. See mcp.js.
const { installMcp } = await import('./mcp.js');
installMcp(app);

// The keyboard: Alt shows a letter on every control, Esc goes back, holding F1 shows the keys.
// Desktop only — it reads the screen off the DOM and needs nothing from main.js. See keys.js.

// Settings › This computer › Board size: every board's size, kept for this kind of device.
const { installBoardSize } = await import('./board-size.js');
installBoardSize(app);

// The Stockfish section's heading folds its lines away. See engine-fold.js.
const { installEngineFold } = await import('./engine-fold.js');
installEngineFold(app);
// Stockfish on/off on the Analyze and Trim screens.
const { installEngineSwitch } = await import('./engine-fold.js');
installEngineSwitch(app);

// The PGN editor: a PGN errors bookmark opens its file here. See pgn-editor.js.
const { installPgnEditor } = await import('./pgn-editor.js');
installPgnEditor(app);

await import('./freshkeys.js');            // window.FreshKeys: hold F1 (FreshAgent's copy)
const { installKeys } = await import('./keys.js');
installKeys();

// A board size stored under an earlier key is cleared; the size is a setting (board-size.js).
try { localStorage.removeItem('tabiya.desktop.boardSize'); } catch { /* private mode */ }

// ⚠️ ONE POINT OF TRUTH, AND IT IS THIS SHELL. Evaluations
// measured while drilling are written into the PGN files as [%tab e …], so the phone
// can show a number it did not compute and nobody has to reconcile two engines that
// disagree by half a pawn while both being right.
//
// It is opted into HERE and nowhere else: Android and the web never call this, so they
// read measurements and never write one. That asymmetry is the feature, not an
// oversight.
app.enableEvalRecording();

// And if Settings names a Stockfish binary, hand the whole app over to it: the drill's
// engine, and the depth list that goes with it. Deliberately not awaited before the app
// draws — it costs a process spawn and a UCI handshake, and a first card that arrives
// while that is still happening simply finds no engine registered yet, as on the phone.
void applyEngine();
