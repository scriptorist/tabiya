// Settings → Engine → WHICH Stockfish. Desktop only, and it lives here rather than in
// the analysis dialog because it is a fact about this machine, not about one run.
//
// The path is DEVICE-LOCAL and never joins the settings file. Everything in that file
// travels through the folder to every device, and a path on this computer means nothing on
// the phone and less than nothing on another computer — it would name a binary that is
// not there. So it is localStorage, like the other desktop-only preferences, and it never
// touches saveSettings(), which is also what keeps it away from the `updated` stamp that
// decides which side of a sync is newer.
import * as E from '../src/engine.js';
import { getSettings } from '../src/store.js';
import { nativeTransport } from './drill-engine.js';
import { iconButton, setIconLabel } from '../src/icons.js';

const LS_ENGINE = 'tabiya.desktop.enginePath';

// Which depths Settings offers. There is no built-in engine: this is the
// PLACEHOLDER registered while no Stockfish is configured, so Settings has something to
// draw in its (grayed) depth control before there is anything to search with. Choosing a
// binary re-registers NATIVE_PROFILE over it.
export const NO_ENGINE_PROFILE = { key: 'engineDepthDesktop', depths: [14, 16, 18, 20, 22], fallback: 18 };
// ONE depth for every search (deck analyses, bookmarks analyzed ahead, the Analyze
// screen), up to 40. Deliberately not capped low: a much faster computer may warrant
// more. The fallback is replaced by the depth recommended for THIS machine once its
// speed is known (recommendDepth).
const ALL_DEPTHS = [16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40];
export const NATIVE_PROFILE  = { key: 'engineDepthDesktop', depths: ALL_DEPTHS, fallback: 26 };

// Settings' overrides of the automatic threads and hash, device-local like the
// path. Empty = Auto: every physical core, half the RAM for analyses.
const LS_THREADS = 'tabiya.desktop.threads';
const LS_HASH    = 'tabiya.desktop.hashMb';
// The time limit per search of an analysis run (deck or bookmarks), in minutes; 0 = none.
// Default 10: a search past it is stopped and its position skipped.
const LS_LIMIT   = 'tabiya.desktop.searchLimitMin';
export const searchLimitMin = () => { const v = get(LS_LIMIT); const n = v == null ? 10 : Number(v); return Number.isFinite(n) && n >= 0 ? n : 10; };
export const searchLimitMs = () => searchLimitMin() * 60000;
// "Until it settles": the depth in Settings is the MINIMUM; the same search goes deeper while
// the best move or its score still moves, up to this depth (electron/engine.js › search,
// settleTo). Device-local like the time limit. 0 = off. Default 36 (paired with a 30 minimum).
const LS_SETTLE  = 'tabiya.desktop.settleTo';
export const settleCap = () => { const v = get(LS_SETTLE); const n = v == null ? 36 : Number(v); return Number.isFinite(n) && n >= 0 ? n : 36; };
export const settleTo = depth => settleCap() > depth ? settleCap() : 0;
const LS_SPEED   = 'tabiya.desktop.speed';      // { path, nps } — the last measurement
export function engineOverrides(){
  const t = Number(get(LS_THREADS)), h = Number(get(LS_HASH));
  return { ...(t > 0 ? { threads: t } : {}), ...(h > 0 ? { hashMb: h } : {}) };
}

// The depth to recommend from the measured speed. The anchor is a reference laptop
// (i7-8550U, 4 cores): about 2.0 M positions a second with Stockfish 19, where depth 28
// takes 15–30 s a position on one engine. Each extra ply costs about 1.8×
// the time, so a machine 1.8× faster is recommended one ply more (rounded to the even
// depths on offer, 20–40).
export function recommendDepth(nps){
  if(!(nps > 0)) return NATIVE_PROFILE.fallback;
  // 26 at 2 million positions a second. Measured on 12 repertoire positions, 28
  // cost about 40% more than 26 for the same best move in all 12 and no eval 0.20 apart.
  const d = 26 + Math.log(nps / 2.0e6) / Math.log(1.8);
  return Math.min(40, Math.max(20, 2 * Math.round(d / 2)));
}
async function speedOf(path, { again = false } = {}){
  try {
    const s = JSON.parse(get(LS_SPEED) || 'null');
    if(!again && s?.path === path && s.nps > 0) return s;
  } catch { /* measured again below */ }
  try {
    const r = await window.tabiyaDesktop.engine.speed(path);
    const s = { path, nps: r.nps, at: new Date().toISOString() };
    if(r.nps > 0) set(LS_SPEED, JSON.stringify(s));
    return s;
  } catch { return null; }
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text !== undefined) n.textContent = text;
  return n;
};
const get = (k, d = null) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const set = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); }
                        catch { /* private mode */ } };

// What the probe last said about the configured path: { path, name, id, maxThreads } when
// it is a usable Stockfish, null when there is none or it did not check out. `id` is the
// token its verdicts are recorded under — SF19 for a Stockfish 19 — and it is read from
// the binary rather than assumed, because the one on this
// machine can be any version. Cached because probing spawns the binary, and Settings can be
// opened repeatedly.
let checked = null;
let checking = null;

export function configuredPath(){ return get(LS_ENGINE); }

// The engine the rest of the app should use, or null for "no engine".
// Callers must handle null — that is the default state, not an error.
export async function currentEngine(){
  const path = configuredPath();
  if(!path) return null;
  if(checked?.path === path) return checked;
  if(!checking) checking = probe(path).finally(() => { checking = null; });
  return checking;
}

async function probe(path){
  try {
    const r = await window.tabiyaDesktop.engine.probe(path);
    checked = r.ok ? { path, name: r.name, id: r.id, maxThreads: r.maxThreads } : null;
    if(!r.ok) lastWhy = r.why;
    return checked;
  } catch(e){
    checked = null;
    lastWhy = 'Could not use that file: ' + plainly(e);
    return null;
  }
}
let lastWhy = '';

// An error crossing the IPC boundary arrives wrapped: "Error invoking remote method
// 'engine:probe': Error: could not run …". The wrapper says where it was thrown, which is
// of no use to anyone reading Settings — the sentence underneath it is the answer.
const plainly = e => String(e?.message || e)
  .replace(/^.*?Error invoking remote method '[^']*':\s*/, '')
  .replace(/^Error:\s*/, '');

// Point the whole app at whatever Settings currently says, and put the matching depth
// list in front of it. Called once at startup and again whenever the choice changes —
// never on a plain redraw, because switching transport tears the running engine down.
//
// ⚠️ The stored depth is re-applied afterwards, because registering a profile resets the
// live depth to that profile's fallback. Without this, choosing your own Stockfish would
// silently drop a depth you had set to the new list's default.
export async function applyEngine(){
  const e = await currentEngine();
  // Every physical core and a big hash for the live engine too (the Analyze
  // screen), so a live search is the same strength as the pre-analysis it stands in for.
  let live = null;
  try { live = (await window.tabiyaDesktop.engine.defaults(engineOverrides())).live; } catch { /* defaults below */ }
  E.registerEngineTransport(e ? nativeTransport(e.path, e.id, live) : null);
  // The recommended depth is measured once per engine (three seconds on every core).
  const speed = e ? await speedOf(e.path) : null;
  E.registerDepthProfile(e ? { ...NATIVE_PROFILE, fallback: recommendDepth(speed?.nps) } : NO_ENGINE_PROFILE);
  try {
    const s = await getSettings();
    E.setDepth(s[E.depthSetting()] ?? E.defaultDepth());
  } catch { /* the default is already in place */ }
  return e;
}

export function installEngineSetting(app){
  if(!window.tabiyaDesktop) return;

  app.registerEngineRow({
    id: 'desktopengine',
    render(host, { refresh } = {}){
      const line = el('div', 'an-engine', 'Checking…');
      // The same pills as the folder's Choose folder / Forget above.
      const pick = iconButton('pill sm', 'file', 'Choose Stockfish…');
      const clear = iconButton('pill sm', 'close', 'Forget this engine');
      const row = el('div', 'hint');
      row.append(line);
      const btns = el('div', 'an-row');
      btns.append(pick, clear);
      host.append(row, btns);

      // TWO hints, and the difference is deliberate.
      //
      // `hint` is drawn on the screen and is only ever used for a PROBLEM you have to
      // act on: no engine chosen, or a binary that will not run. That is the same rule
      // the home screen follows — a screen stays quiet unless something is wrong.
      //
      const hint = el('p', 'hint');
      host.appendChild(hint);
      // What this computer can do, and the overrides: the recommended settings are
      // suggested, and the user can always override them.
      const tune = el('div');
      host.appendChild(tune);
      // No ? help for the Engine section on purpose: what an engine does needs no explaining.

      const gb = mb => (mb / 1024).toFixed(mb % 1024 ? 1 : 0) + ' GB';
      const drawTune = async (e) => {
        tune.replaceChildren();
        const d = await window.tabiyaDesktop.engine.defaults({});
        const speed = await speedOf(e.path);
        const rec = recommendDepth(speed?.nps);
        // The explanation goes behind a ?, like the depth's; on screen only
        // the controls, each with "<value> (recommended)".
        const info = el('div', 'helptext');
        info.id = 'help-hardware';
        info.hidden = true;
        info.append(
          el('p', null, `This computer: ${d.cores} cores, ${gb(d.ramMb)} of RAM`
            + (speed?.nps ? `; Stockfish runs at about ${(speed.nps / 1e6).toFixed(1)} million positions a second` : '')
            + `. Recommended: ${d.auto.threads} threads, ${gb(d.auto.hashMb)} of hash and depth ${rec}.`)
          // Deliberately no paragraph explaining what threads, hash and depth are.
        );
        const qm = () => { const b = el('button', 'qmark', '?'); b.type = 'button';
          b.dataset.help = 'help-hardware'; b.dataset.title = 'Threads, hash and depth';
          b.setAttribute('aria-label', 'About threads, hash and depth'); return b; };
        const again = iconButton('pill sm', 'gauge', 'Measure again');
        again.addEventListener('click', async () => {
          again.disabled = true; setIconLabel(again, 'gauge', 'Measuring…');
          await speedOf(e.path, { again: true });
          await applyEngine();
          if(refresh) refresh(); else await draw();
        });
        // The recommended value is stored as "" (follow the recommendation), so a better
        // machine or more RAM later moves it along; any other value is the user's override.
        const thr = el('select');
        for(let n = 1; n <= Math.min(e.maxThreads || 1, d.cores); n++)
          thr.appendChild(n === d.auto.threads ? new Option(`${n} (recommended)`, '')
                                               : new Option(String(n), String(n)));
        const tSaved = Number(get(LS_THREADS));
        thr.value = tSaved > 0 && tSaved !== d.auto.threads && tSaved <= d.cores ? String(tSaved) : '';
        const hash = el('select');
        for(const g of d.hashGb)
          hash.appendChild(g * 1024 === d.auto.hashMb ? new Option(`${g} GB (recommended)`, '')
                                                      : new Option(g + ' GB', String(g * 1024)));
        const hSaved = Number(get(LS_HASH));
        hash.value = hSaved > 0 && hSaved !== d.auto.hashMb && d.hashGb.includes(hSaved / 1024) ? String(hSaved) : '';
        const save = async () => {
          set(LS_THREADS, thr.value || null);
          set(LS_HASH, hash.value || null);
          await applyEngine();        // the Analyze screen's engine starts again with them
        };
        thr.addEventListener('change', save);
        hash.addEventListener('change', save);
        const nameOf = t => { const n = el('span', 'name', t); n.appendChild(qm()); return n; };
        const r1 = el('label', 'acc'); r1.append(nameOf('Threads'), thr);
        const r2 = el('label', 'acc'); r2.append(nameOf('Hash'), hash);
        const r3 = el('div', 'acc');
        r3.append(el('span', 'name', 'Speed of this computer'), again);
        // The time limit per search: a number of minutes, 0 = none.
        const lim = el('input');
        Object.assign(lim, { type: 'number', min: 0, max: 600, step: 1, value: String(searchLimitMin()) });
        lim.className = 'num';
        lim.addEventListener('change', () => {
          const n = Math.max(0, Math.min(600, parseInt(lim.value, 10) || 0));
          lim.value = String(n);
          set(LS_LIMIT, String(n));
        });
        const r4 = el('label', 'acc');
        r4.append(el('span', 'name', 'Time limit per search (minutes)'), lim);
        r4.title = 'In an analysis run, a search that takes longer is stopped and its position skipped (listed at the end). 0 = no limit.';
        // Until it settles: a depth, 0 = off.
        const st = el('input');
        Object.assign(st, { type: 'number', min: 0, max: 60, step: 1, value: String(settleCap()) });
        st.className = 'num';
        st.addEventListener('change', () => {
          const n = Math.max(0, Math.min(60, parseInt(st.value, 10) || 0));
          st.value = String(n);
          set(LS_SETTLE, String(n));
        });
        const r5 = el('label', 'acc');
        r5.append(el('span', 'name', 'Deeper until it settles, up to depth'), st);
        r5.title = 'In an analysis run, the depth above is the minimum: the search goes on while the best move or its score still changes, up to this depth. 0 = off.';
        tune.append(r1, r2, r4, r5, r3, info);
      };

      const draw = async () => {
        const path = configuredPath();
        clear.hidden = !path;
        tune.replaceChildren();
        if(!path){
          // There is no built-in engine on purpose. A bundled wasm Stockfish is WEAKER
          // than a downloaded native one, and an engine that quietly recommends worse
          // moves is worse than no engine at all.
          line.className = 'an-engine warntext';
          line.textContent = 'No engine — nothing can be analyzed yet';
          // Kept short on purpose: the drill does not use Stockfish, so say only where to get it.
          hint.textContent = 'Download Stockfish from stockfishchess.org (one file, no installer), '
            + 'then choose it above.';
          return;
        }
        line.textContent = 'Checking ' + path + ' …';
        const e = await currentEngine();
        if(e){
          line.className = 'an-engine an-ok';
          line.textContent = `Engine: ${e.name} — recorded as ${e.id}`;
          // Nothing is wrong, so nothing is said on the screen: the line above already
          // names the engine, and the rest waits behind the ?.
          hint.textContent = '';
          await drawTune(e);
        } else {
          line.className = 'an-engine an-bad';
          line.textContent = lastWhy || 'That binary could not be used.';
          // No fallback: there is no built-in engine, so nothing can be analyzed until it is fixed.
          hint.textContent = 'Nothing can be analyzed until this is fixed: choose the Stockfish file '
            + 'downloaded from stockfishchess.org for this computer.';
        }
      };

      // Both handlers redraw the WHOLE screen rather than just this row: the depth list
      // below belongs to the engine above it, and applyEngine has just changed which one
      // is on offer.
      const choose = async (path) => {
        set(LS_ENGINE, path);
        checked = null;
        await applyEngine();
        if(refresh) refresh(); else await draw();
      };
      pick.addEventListener('click', async () => {
        let path;
        try { path = await window.tabiyaDesktop.engine.pick(); }
        catch { return; }                      // dialog dismissed
        if(path) await choose(path);
      });
      clear.addEventListener('click', () => choose(null));

      void draw();
    }
  });
}
