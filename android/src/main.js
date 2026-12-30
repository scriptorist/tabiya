import { Chessground } from 'chessground';
import { Chess } from 'chess.js';
import { fsrs, generatorParameters, createEmptyCard, Rating } from 'ts-fsrs';
import { buildDeck, posKey, BUILD_V } from './repertoire.js';
import { ANA_RANK_K, nextMoveNoFor, anaScore, isBlunderBehind, prepareWalk, searchFixedLine } from './prepwalk.js';
import * as store from './store.js';
import * as S from './stats.js';
import * as fsync from './foldersync.js';
import * as FS from './folderstore.js';
import * as E from './engine.js';
import * as BM from './bookmarks.js';
import { findMove, findMoves } from './pgnlocate.js';
import { deckPgnErrors } from './pgnlint.js';
import * as TR from './tree.js';
import * as PW from './pgnwrite.js';
import * as PF from './pgnfiles.js';
import { looks1252, sample1252 } from './encoding.js';
import * as TIPS from './tips.js';
import { attachMaterial, setBoardLink } from './material.js';
import { ICONS, setIconLabel, iconButton, inlineIcon } from './icons.js';
import * as LE from './liveeval.js';
import { playMove, setSounds } from './sound.js';
import './vendor/chessground.base.css';
import './vendor/chessground.brown.css';
import './vendor/chessground.cburnett.css';
import './style.css';

const F = fsrs(generatorParameters({ enable_fuzz: true }));
const $ = id => document.getElementById(id);

// Small DOM helpers. Everything user-supplied (deck names, file paths) reaches the
// page through textContent, never innerHTML — a repertoire folder is user input.
function el(tag, cls, text){
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text !== undefined) n.textContent = text;
  return n;
}
const clear = node => { node.textContent = ''; return node; };

// ================================================================
// Router
// ================================================================
// Screens are history entries. That is what makes Android's back gesture work: the
// native side calls webView.goBack() (see MainActivity), the WebView pops an entry,
// and the popstate handler below redraws. Without real history entries there would be
// nothing to go back TO, so the gesture would fall straight through to "exit app".
const SCREENS = ['intro', 'home', 'deck', 'drill', 'settings', 'history', 'bookmarks',
                 'compare', 'tree', 'pick', 'trim'];

function showOnly(name){
  for(const s of SCREENS) $(s).hidden = (s !== name);
  // The comment overlay sits outside the sections, so nothing else would take it down:
  // leaving the drill with it open would leave it floating over the next screen. Any unsaved
  // draft goes with it — a half-written comment that survived a screen change would be
  // saved onto whatever card came back.
  if(name !== 'drill'){ $('commentoverlay').hidden = true; commentDraft = null; }
  // The same trap, and the same fix: a ? left open on Settings would float over the
  // home screen. It belongs to that screen only.
  if(name !== 'settings') $('helpoverlay').hidden = true;
  if(name !== 'drill') $('ringkey').hidden = true;
  if(name !== 'home' && !$('statsoverlay').hidden) closeStats();
  window.scrollTo(0, 0);
}

let route = { screen: 'home' };
// Desktop seam: told after every screen is drawn, with its route — the desktop's
// top bar redraws its breadcrumb trail from it. Nothing registers one on the phone.
const screenHooks = [];
export function onScreenShown(fn){ screenHooks.push(fn); }
export const homeNow = () => goHome();
// Screens a shell added with registerScreen: id -> async render(route). Declared up here,
// before anything can render, because render() asks it about every screen, home included.
const extraScreens = new Map();

async function render(r){
  TIPS.close();                                   // a tour is about the screen it was on
  // THE FOLDER GATE: with no folder, every route is the welcome screen — a back
  // step, a stale history entry. Nothing else is reachable.
  if(r.screen !== 'intro' && !(await store.getSync())){
    r = route = { screen: 'intro' };
    history.replaceState(r, '');
  }
  // ARCHIVED IS READ-ONLY: an archived deck is archived for good, and the only way to act on
  // it is to unarchive it. A route
  // that would drill, settle or edit one (a stale history entry, a deep link) lands on its
  // deck screen, where Restore is the one action. Explore stays, look-only (renderTree).
  let actsOn = { drill: r.id, compare: r.deckId, bookmarks: r.id }[r.screen];
  if(!actsOn && (r.screen === 'compare' || r.screen === 'trim') && r.id)     // a bookmark's own screen
    actsOn = (await store.getBookmarks()).find(b => b.id === r.id)?.deckId;
  if(actsOn && actsOn !== MIX_ID && isArchived(actsOn)){
    r = route = { screen: 'deck', id: actsOn, d: r.d || 0 };
    history.replaceState(r, '');
  }
  // A history entry for 'progress' (an earlier screen name) opens Learning, which shows that content.
  if(r.screen === 'progress'){ r = route = { screen: 'history' }; history.replaceState(r, ''); }
  switch(r.screen){
    case 'intro':    break;                       // static explainer, nothing to draw
    case 'deck':     await renderDeck(r.id);     break;
    case 'drill':
      await openDrill(r);
      if(route !== r) return;                     // you went somewhere else meanwhile
      break;
    case 'settings': await renderSettings();     break;
    case 'history':  await renderHistory(r.id);  break;
    case 'bookmarks': await renderBookmarks(r.id); break;   // r.id = scope to one deck
    case 'pick':     await renderPick(r);        break;   // r.set = edit one, r.add = add a line
    case 'compare':  await renderCompare(r);     break;
    case 'tree':     await renderTree(r);        break;
    case 'trim':     await renderTrim(r);        break;
    default:
      // A screen a shell added (registerScreen, below); anything else is home.
      if(extraScreens.has(r.screen)) await extraScreens.get(r.screen)(r);
      else await renderHome();
      break;
  }
  showOnly(r.screen);
  addHomeButton(r.screen);
  for(const fn of screenHooks){ try { fn({ ...route }); } catch(e){ console.warn('onScreenShown:', e.message || e); } }
  if(r.screen === 'drill') cg?.redrawAll();   // bounds are 0 while the section is hidden
  if(r.screen === 'compare') cgc?.redrawAll();
  if(r.screen === 'tree') cgt?.redrawAll();
  if(r.screen === 'trim') cgx?.redrawAll();
  scheduleTour();
}

// A tap on Train answers at once: past a fifth of a second it says so, and a second tap while
// the first is still opening does nothing (it would open the drill twice).
let drillOpening = false;
async function openDrill(r){
  drillOpening = true;
  const timer = setTimeout(() => showLoading(true, null, 'Opening the drill…'), 200);
  try {
    await folderRead;                             // see readingFolder
    if(route === r) await startSession(r.id, r.node, r.decks, r.set);
  } finally {
    drillOpening = false;
    clearTimeout(timer);
    if(!document.body.classList.contains('folderreading')) showLoading(false);
  }
}

// A redraw never swaps a button under a finger: the tap would land on nothing. The click comes
// right after the finger lifts, hence the short wait.
let fingerDown = false;
document.addEventListener('pointerdown', () => { fingerDown = true; }, true);
for(const type of ['pointerup', 'pointercancel'])
  document.addEventListener(type, () => setTimeout(() => { fingerDown = false; }, 60), true);
async function fingerUp(){
  for(let i = 0; fingerDown && i < 40; i++) await new Promise(done => setTimeout(done, 25));
}

// Forward navigation pushes; `replace` swaps the current entry instead (used when the
// thing the entry pointed at no longer exists, e.g. a stale entry for a gone deck).
async function go(r, replace = false){
  if(r.screen === 'drill'){
    if(drillOpening) return;
    drillOpening = true;                          // until openDrill is done, or render went elsewhere
  }
  if(route.screen === 'compare' && r.screen !== 'compare') leaveCompare();
  // Deliberately not awaited: leaving a drill must never wait on a disk write. A
  // failure is logged and the numbers are simply measured again next time.
  if(route.screen === 'drill' && r.screen !== 'drill') flushEvals();
  // `d` is how many entries sit above the first one, so ⌂ can go back to it in one step.
  r = { ...r, d: replace ? (route.d || 0) : (route.d || 0) + 1 };
  // `tb` is the explorer's first entry, carried along while you move inside it, so its ←
  // can leave in one step (see treeback).
  if(r.screen === 'tree') r.tb = route.screen === 'tree' && route.tb != null ? route.tb : r.d;
  history[replace ? 'replaceState' : 'pushState'](r, '');
  route = r;
  try { await render(r); }
  finally { if(r.screen === 'drill') drillOpening = false; }
}

// ⌂ Home, on every screen but home: one tap back to the home page from anywhere. It walks the history back to its first entry rather
// than pushing a new home, so the back gesture on home still leaves the app instead of
// returning into the screen ⌂ was pressed on. That first entry is home on every normal
// launch; when it is not, the popstate below lands there and swaps it for home.
let wantHome = false;
function goHome(){
  if(route.screen === 'home') return;
  if(route.d > 0){ wantHome = true; history.go(-route.d); }
  else go({ screen: 'home' }, true);
}

// Added by code, not written into every header, so a screen a shell registers gets one
// too. It sits beside the back arrow inside one wrapper, because .bar is a three-track
// grid and a fourth child would knock the title off center.
const HOME_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" '
  + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/></svg>';
function addHomeButton(screen){
  if(screen === 'home' || screen === 'intro') return;
  const back = document.querySelector(`#${screen} > header.bar > button.back`);
  if(!back || back.classList.contains('homebtn')) return;      // a `homeonly` header is done already
  const nav = document.createElement('span');
  nav.className = 'barnav';
  const home = document.createElement('button');
  home.type = 'button';
  home.className = 'ghost back homebtn';
  home.title = 'Home';
  home.setAttribute('aria-label', 'Home');
  home.innerHTML = HOME_ICON;
  home.addEventListener('click', goHome);
  // A screen that wants Home alone marks its arrow `homeonly` (the queue does).
  if(back.classList.contains('homeonly')){ back.replaceWith(home); return; }
  back.replaceWith(nav);
  nav.append(back, home);
}

// Every in-app back control goes through history so the software back button, the
// hardware/gesture back and the on-screen arrow all follow one stack.
const goBack = () => history.back();

window.addEventListener('popstate', async e => {
  const was = route.screen;
  route = e.state || { screen: 'home' };
  if(wantHome){
    wantHome = false;
    if(route.screen !== 'home'){ route = { screen: 'home', d: route.d || 0 }; history.replaceState(route, ''); }
  }
  if(was === 'compare' && route.screen !== 'compare') leaveCompare();
  if(was === 'drill' && route.screen !== 'drill') flushEvals();
  await render(route);
});

// ================================================================
// Settings
// ================================================================
let settings = { ...store.DEFAULTS };

// 'system' is not a palette, it is a question asked of the device — so it is resolved
// here, every time, rather than stored resolved. That is the whole point of it:
// the settings file travels in the repertoire folder, so a phone and a laptop share one
// theme, and 'system' is how they share it without agreeing on dark or light.
const systemDark = window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const resolveTheme = t =>
  t === 'system' ? (systemDark?.matches ? 'dark' : 'light')
                 : (t === 'light' ? 'light' : 'dark');

// The move sounds' volume is kept per KIND of device, as the board's size is.
const VOLUME_KEY = () => document.documentElement.dataset.shell === 'desktop' ? 'soundVolumeDesktop' : 'soundVolume';

function applySettings(){
  document.documentElement.setAttribute('data-theme', resolveTheme(settings.theme));
  // The engine reads its depth from here rather than holding its own copy, so a value
  // arriving from the folder on another device takes effect without a restart.
  E.setDepth(settings[E.depthSetting()] ?? E.defaultDepth());
  setBoardLink(settings.boardLink, openLichess);
  setSounds(settings.sounds, settings[VOLUME_KEY()]);
  for(const fn of settingsHooks){ try { fn(settings); } catch(e){ console.warn('settings hook:', e.message || e); } }
}
// A shell's own settings (the desktop's board size) ride in the same synced file:
// read, saved through the one funnel, and told when a value arrives from the folder.
const settingsHooks = [];
// "Open in Lichess" under the boards (Settings › Boards): the system browser, on
// the user's tap only (Tabiya itself stays offline). The desktop's and the phone's own door.
async function openLichess(url){
  try {
    if(window.tabiyaDesktop?.openLichess) return !!(await window.tabiyaDesktop.openLichess(url));
    if(fsync.Native && fsync.backendKind?.() === 'android'){ await fsync.Native.openLichess({ url }); return true; }
    return !!window.open(url, '_blank', 'noopener');
  } catch { return false; }
}
export function onSettingsApplied(fn){ settingsHooks.push(fn); try { fn(settings); } catch { /* not ready */ } }
export const getSetting = k => settings?.[k];
export const saveSetting = patch => saveSettings(patch);

// The folder layout, as a picture. ONE copy, drawn into every .folderexample
// on any screen — the welcome screen and the "folder is empty" card. One shared copy,
// because hand-written copies would drift. One row per folder or file, indented by its depth.
//
// Two openings under White on purpose: one opening per FOLDER is the rule that is easy
// to get wrong, and a single example cannot show a rule.
const FOLDER_EXAMPLE = [
  [0, '📁 Repertoire'], [1, '📁 White'],
  [2, '📁 Sicilian'], [3, '📄 Open.pgn'], [3, '📄 Closed.pgn'],
  [2, '📁 Italian'], [3, '📄 Giuoco Piano.pgn'],
  [1, '📁 Black'], [2, '📁 Caro-Kann'], [3, '📄 Advance.pgn']];

// The 📁 / 📄 in the folder pictures are markers, drawn as line icons.
const TREE_ICON = { '📁': 'folder', '📄': 'file' };
function treeIcons(text){
  const frag = document.createDocumentFragment();
  text.split(/(📁|📄)/u).forEach((part, i) => {
    if(i % 2 === 0){ if(part) frag.appendChild(document.createTextNode(part)); return; }
    const sp = document.createElement('span');
    sp.innerHTML = inlineIcon(TREE_ICON[part]);
    frag.appendChild(sp.firstChild);
  });
  return frag;
}
for(const box of document.querySelectorAll('.folderexample')) box.replaceChildren(...FOLDER_EXAMPLE.map(([depth, text]) => {
  const row = el('div', 't' + depth);
  row.appendChild(treeIcons(text));
  return row;
}));
for(const row of document.querySelectorAll('.helptree > div')){
  const t = row.firstChild;
  if(t?.nodeType === Node.TEXT_NODE) t.replaceWith(treeIcons(t.textContent));
}

// Settings that belong to THIS device and never travel in the folder file.
// writeFolderSettings already strips introSeen; this is the same fact stated where the
// timestamp is decided. ⚠️ introSeen is unused (the welcome screen is shown
// whenever there is no folder, so nothing remembers a visit), and it stays in this set
// only so a copy still sitting in an older device's settings never stamps or travels.
//
// ⚠️ A local-only change must not stamp `updated`, and must not mirror. `updated` is the
// only thing that decides which side of a sync is newer, so bumping it for a flag that
// is not even in the file makes a freshly installed device claim to hold newer settings
// than a folder full of real ones — and mergeFolderSettings then writes this device's
// DEFAULTS over them.
//
// The dailyTarget 100 -> 20 trap: introSeen stamping `updated` made a fresh install look
// newer than the folder on the first sync, so its defaults won.
const LOCAL_ONLY_SETTINGS = new Set(['introSeen']);

// Single funnel for changes: stamp `updated` (folder copies use it to decide which
// side is newer), persist locally, and mirror into the folder when one is writable.
async function saveSettings(patch){
  const portable = Object.keys(patch).some(k => !LOCAL_ONLY_SETTINGS.has(k));
  settings = { ...settings, ...patch,
               ...(portable ? { updated: new Date().toISOString() } : {}) };
  applySettings();
  await store.putSettings(settings);
  // A device that has changed nothing portable keeps `updated` undefined, which is what
  // makes mergeFolderSettings adopt the folder wholesale on a first sync.
  if(portable) settingsMirrored = mirrorSettingsToFolder();   // not awaited: the folder can be slow
}
let settingsMirrored = Promise.resolve();   // the last mirror, for a caller that must see it land (the MCP)

async function mirrorSettingsToFolder(){
  try {
    const rec = await store.getSync();
    if(!rec) return false;
    const backend = fsync.backendFor(rec.ref);
    if(!backend?.writeFile || !(await backend.canWrite(rec.ref))) return false;
    return await FS.writeFolderSettings(backend, rec.ref, settings, settings.updated);
  } catch { return false; /* the next sync will carry it */ }
}

// ================================================================
// Stats rendering
// ================================================================
const COLOR_LABEL = { w: 'White', b: 'Black' };
const OTHER = { w: 'b', b: 'w' };

function tile(num, lbl, cls){
  const t = el('div', 'tile' + (cls ? ' ' + cls : ''));
  t.appendChild(el('div', 'num', String(num)));
  t.appendChild(el('div', 'lbl', lbl));
  return t;
}

// The streak tile's companion: seven bars, one per day, against the daily goal. No
// numbers on it at all, deliberately. At a third of a phone's width nothing is readable, but a SHAPE is: which
// days you missed, and whether this week looks like last week.
//
// It stands where the other two tiles put their ring, so the three read as one row.
function sparkBars(days){
  const box = el('div', 'spark');
  box.title = `The last ${days.length} days against your daily goal.`;
  for(const d of days){
    const slot = el('div', 'spark-slot');
    // A day with nothing in it still gets a bar, at the height of a rule: an empty slot
    // and a missing slot look the same, and only one of them is true.
    const bar = el('div', 'spark-bar' + (d.met ? ' met' : d.n ? '' : ' empty'));
    bar.style.height = d.n ? Math.max(12, d.pct) + '%' : '3px';
    slot.appendChild(bar);
    box.appendChild(slot);
  }
  return box;
}

// Which side a deck trains. A wide strip down the card's edge in the
// piece's own color, with the pawn centered in it; see .sidestrip in style.css for why.
//
// The pawn is a drawn path, not ♙/♟: those render as a hairline outline on one device and a
// color emoji on the next, and a color-emoji pawn ignores `fill` — so the one thing the
// glyph is there to say is the one thing it would stop saying.
function pawnIcon(color){
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'pawn ' + color);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const head = document.createElementNS(SVG, 'circle');
  head.setAttribute('cx', '12'); head.setAttribute('cy', '6.1'); head.setAttribute('r', '3.4');
  svg.appendChild(head);
  const body = document.createElementNS(SVG, 'path');
  body.setAttribute('d', 'M8.4 9.5h7.2c-.35 1.2-1.05 2.2-2 2.95 1.85 1.5 3.15 4 3.5 6.75H6.9' +
                         'c.35-2.75 1.65-5.25 3.5-6.75-.95-.75-1.65-1.75-2-2.95Z');
  svg.appendChild(body);
  const base = document.createElementNS(SVG, 'rect');
  base.setAttribute('x', '5'); base.setAttribute('y', '19'); base.setAttribute('rx', '1.3');
  base.setAttribute('width', '14'); base.setAttribute('height', '2.7');
  svg.appendChild(base);
  return svg;
}

/** The pawn in a box of its own color: `sidestrip` down a deck card, `sidechip` in front
 *  of the deck screen's title. */
export function sideMark(color, cls){
  const box = el('span', cls + ' ' + color);
  box.title = COLOR_LABEL[color];
  box.setAttribute('aria-label', COLOR_LABEL[color]);
  box.appendChild(pawnIcon(color));
  return box;
}

/** The White / Black heading of a list grouped by color. `data-color` is what the
 *  desktop's two-column layout reads to recognize it. */
function sideHeading(color){
  const h = el('h2', 'sectionhead colorhead');
  h.dataset.color = color;
  h.appendChild(el('span', null, COLOR_LABEL[color] || color));
  return h;
}

// ⚠️ No "moves left" bar under deck cards: on a scale shared by every deck it EMPTIED as
// you studied. The stage bar carries "not started" as its bare track; the text keeps the count.

// Mastered / learned / seen / not started as one filling track — the three stages (see
// S.cardState) in green, blue and light gray. Only ever fills.
function masteryBar(b, cls = ''){
  const track = el('div', 'bar-track' + (cls ? ' ' + cls : ''));
  const seg = (cls, pct) => {
    if(pct <= 0) return;
    const s = el('div', 'bar-seg ' + cls);
    s.style.width = pct + '%';
    track.appendChild(s);
  };
  const total = b.total || 1;
  seg('mastered', b.mastered / total * 100);
  seg('learned', b.learned / total * 100);
  seg('seen', b.seenOnly / total * 100);
  track.title = `${b.mastered} mastered · ${b.learned} learned · ${b.seenOnly} seen · ${b.new} not started`;
  return track;
}

// The home card's analysis section: the deck's two passes in the learning bar's
// colors — GREEN where the second-best move is known too (done), BLUE where only the user's
// move is evaluated (on its way), bare track where nothing is. A position counted in `seconds`
// is also in `measured` (an alt marker is only written with an eval), so blue = the rest.
// Whether a deck is analyzed, in words: that is all this spot needs to say. Done: a quiet
// "✓ Analyzed". Not yet: the two passes as numbers. No bar, no color of its own: the learning bar keeps the palette to itself.
export const analysisDone = a => a.decisions > 0 && a.measured >= a.decisions && a.seconds >= a.decisions;
function analysisStatus(a){
  const n = a.decisions, pct = k => Math.floor(k / n * 100);
  const box = el('div', 'anastat' + (analysisDone(a) ? ' done' : ''),
    analysisDone(a) ? '\u2713 Analyzed'
    : !a.measured ? 'Not analyzed yet'
    : `Analysis ${pct(a.measured)}% \u00b7 2nd best ${pct(a.seconds)}%`);
  box.title = `${a.measured} of ${plural(n, 'position')} where it is your move carry an eval · `
            + `${a.seconds} also know Stockfish's second-best move`;
  return box;
}

// "222 moves: 8 mastered · 0 learned · 33 seen", then the same for lines.
// Each stage alone, in the bar's order.
function stageLines(b, lines){
  const box = el('div', 'deckmeta stagelines');
  box.appendChild(el('div', null, `${plural(b.total, 'move')}: ${b.mastered} mastered \u00b7 ${b.learned} learned \u00b7 ${b.seenOnly} seen`));
  if(lines?.total){
    const m = lines.masteredLines, l = lines.learnedLines - m, s = lines.learned - lines.learnedLines;
    box.appendChild(el('div', null, `${plural(lines.total, 'line')}: ${m} mastered \u00b7 ${l} learned \u00b7 ${s} seen`));
  }
  return box;
}

// ---------- Progress: the page and the deck popup ----------
// Readings, each answering one question:
//   the waffle — how much of it do I know? 100 squares, one per cent, filled in the bar's
//                order and colors, so the share of each stage can be counted, not guessed;
//   the weeks  — am I moving? New moves (or lines completed) in each of the last 12 weeks;
//   the decks  — where? One bar per deck, as LONG as the deck is big, so size and progress
//                read together;
//   analysis   — how much carries Stockfish's number, and how deep it was searched.
// The WHOLE repertoire is a page of its own (not an overlay: the wheel scrolled home behind
// it), opened by tapping anywhere
// on the Learning card. ONE deck's learning and analysis are on its deck page
// (deckStatsBody). The two never link to each other: all decks and one deck are kept apart.
// Analysis is drawn in the accent blues.
let homeStats = null;     // filled by renderHome: what the stats pages draw from
let statsDeck = null;     // the deck whose stats are on show
let statsUnit = 'moves';  // Moves | Lines, shared by the repertoire and deck stats
const fmtN = n => (n || 0).toLocaleString('en-US');
// Rounded DOWN, as everywhere in Tabiya: 3,957 of 3,959 must not read 100%.
const pctText = (k, n) => !n ? '0%' : k > 0 && k / n < .01 ? '<1%' : Math.floor(k / n * 100) + '%';
const STAGES = [['mastered', 'mastered'], ['learned', 'learned'], ['seen', 'seen'], ['new', 'not seen yet']];
// The gauge of the Analysis button and of the bookmarks' "d26" badge, drawn here too: the
// shared app cannot import the desktop's copy.
const GAUGE_SVG = '<svg class="prep-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
  + '<path fill="currentColor" d="M12 4a9 9 0 0 0-9 9 1 1 0 0 0 2 0 7 7 0 0 1 14 0 1 1 0 0 0 2 0 9 9 0 0 0-9-9Z"/>'
  + '<path fill="currentColor" d="M16.6 8.2a1 1 0 0 0-1.4-.1l-4.1 3.6a2 2 0 1 0 1.5 1.4l4-3.5a1 1 0 0 0 0-1.4Z"/>'
  + '<path fill="currentColor" d="M5 18h14a1 1 0 0 1 0 2H5a1 1 0 0 1 0-2Z"/></svg>';

function stageCounts(b, lines, unit){
  if(unit === 'lines'){
    const m = lines.masteredLines, l = lines.learnedLines - m, s = lines.learned - lines.learnedLines;
    return { total: lines.total, mastered: m, learned: l, seen: s, new: lines.total - lines.learned };
  }
  return { total: b.total, mastered: b.mastered, learned: b.learned, seen: b.seenOnly, new: b.new };
}

// Largest remainder to exactly 100, and a stage that has anything at all gets a square:
// 9 learned lines of 568 must not vanish into a rounding.
function waffleSquares(c){
  if(!c.total) return [0, 0, 0, 100];
  const raw = STAGES.map(([k]) => c[k] / c.total * 100);
  const sq = raw.map(r => r > 0 ? Math.max(1, Math.floor(r)) : 0);
  let left = 100 - sq.reduce((a, x) => a + x, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).filter(([, i]) => raw[i] > 0)
                   .sort((a, b) => b[0] - a[0]);
  for(let j = 0; left > 0 && order.length; j = (j + 1) % order.length){ sq[order[j][1]]++; left--; }
  while(left < 0){ sq[sq.indexOf(Math.max(...sq))]--; left++; }
  return sq;
}

function waffleBlock(c, unit){
  const box = el('div', 'pop-hero');
  const grid = el('div', 'waffle');
  waffleSquares(c).forEach((n, i) => {
    for(let k = 0; k < n; k++) grid.appendChild(el('i', 'wf ' + STAGES[i][0]));
  });
  grid.title = 'Each square is 1% of your ' + unit;
  box.appendChild(grid);
  const keys = el('div', 'pop-keys');
  keys.appendChild(el('div', 'pop-total', `${fmtN(c.total)} ${unit}`));
  for(const [k, label] of STAGES){
    const row = el('div', 'pop-key' + (k === 'new' ? ' quiet' : ''));
    row.appendChild(el('i', 'wf ' + k));
    row.appendChild(el('b', null, fmtN(c[k])));
    row.appendChild(el('span', null, label));
    row.appendChild(el('span', 'pop-pct', pctText(c[k], c.total)));
    keys.appendChild(row);
  }
  box.appendChild(keys);
  return box;
}

function unitSwitch(redraw){
  const seg = el('span', 'seg');
  for(const u of ['moves', 'lines']){
    const b = el('button', u === statsUnit ? 'on' : '', u[0].toUpperCase() + u.slice(1));
    b.type = 'button';
    b.addEventListener('click', e => { e.stopPropagation(); statsUnit = u; redraw(); });
    seg.appendChild(b);
  }
  return seg;
}

function sectHead(title, extra){
  const h = el('div', 'pop-sechead');
  h.appendChild(el('span', 'cardlbl', title));
  if(extra) h.appendChild(extra);
  return h;
}

// The last 12 weeks, each ending on a day 7·k before today, so this week is the last bar.
function weeksOf(days, field, weeks = 12, now = Date.now()){
  const out = [];
  for(let w = weeks - 1; w >= 0; w--){
    let n = 0;
    for(let d = 0; d < 7; d++) n += days[S.dayKey(S.addDays(now, -(w * 7 + d)))]?.[field] || 0;
    out.push({ n, from: S.addDays(now, -(w * 7 + 6)) });
  }
  return out;
}

function weeksBlock(days, unit){
  const field = unit === 'lines' ? 'lines' : 'new';
  const wk = weeksOf(days, field);
  const box = el('div', 'pop-sect');
  box.appendChild(el('div', 'pop-h', unit === 'lines' ? 'Lines completed, week by week' : 'New moves, week by week'));
  const max = Math.max(1, ...wk.map(w => w.n));
  const chart = el('div', 'weeks');
  const mon = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  wk.forEach((w, i) => {
    const col = el('div', 'wk' + (i === wk.length - 1 ? ' now' : ''));
    col.appendChild(el('span', 'wk-n', w.n ? fmtN(w.n) : ''));
    const bar = el('div', 'wk-bar' + (w.n ? '' : ' empty'));
    bar.style.height = w.n ? Math.max(4, w.n / max * 100) + '%' : '2px';
    col.appendChild(bar);
    col.title = `${mon(w.from)} – ${mon(S.addDays(w.from, 6))}: ${fmtN(w.n)}`;
    chart.appendChild(col);
  });
  box.appendChild(chart);
  const axis = el('div', 'wk-axis');
  axis.append(el('span', null, mon(wk[0].from)), el('span', null, 'this week'));
  box.appendChild(axis);
  const sum = wk.reduce((a, w) => a + w.n, 0), active = wk.filter(w => w.n).length;
  // ⚠️ No "N in 12 weeks" total: a card rebuilt after a file edit is new again, so the sum
  // can pass today's "seen" count (1,150 against 1,011 on one real repertoire), and two numbers that
  // disagree on one screen are worse than one.
  box.appendChild(el('div', 'pop-note', !sum ? 'Nothing new in the last 12 weeks.'
    : `${fmtN(Math.round(sum / wk.length))} a week on average` +
      (active < wk.length ? `, ${active} of the 12 weeks active` : '')));
  return box;
}

function deckLabel(deck){
  const name = el('span', 'pop-deck');
  name.appendChild(sideMark(deck.color, 'sidechip mini'));
  name.appendChild(el('span', null, deck.opening));
  return name;
}

// ---- analysis ----
// Deepest first, '?' last; the shade follows the depth, so a deck row and the bar above it
// paint depth 26 alike.
// 'D' is DECISIVE: a position already won or lost (±3, a mate) stands from depth 20 —
// no run searches it deeper — so its depth says nothing, and showing "Depth 20" would make decks
// look as if they needed analyzing again. Numbers deepest first, then
// decisive, then '?' (no depth written).
const depthRank = d => d === '?' ? -2 : d === 'D' ? -1 : +d;
const depthOrder = depths => Object.entries(depths || {}).filter(([, n]) => n > 0)
  .sort((a, b) => depthRank(b[0]) - depthRank(a[0]));
export const depthName = d => d === '?' ? 'no depth' : d === 'D' ? 'decisive' : 'd' + d;
// DONE is full blue, whatever the depth: every depth at or above the
// Settings depth, and decisive positions (no deeper search needed); a shallower depth, or none
// written, is pale blue; only the unevaluated part shows the bare track. Not by rank: that
// made a 100% evaluated repertoire look almost empty.
const depthIsDone = d => d === 'D' || (/^\d+$/.test(d) && +d >= (E.getDepth() || 0));
export const depthShades = depths => new Map(depthOrder(depths).map(([d]) => [d, depthIsDone(d) ? 'sh0' : 'sh2']));
export const mainDepth = a => depthOrder(a.depths).filter(([d]) => /^\d+$/.test(d))
  .sort((p, q) => q[1] - p[1])[0]?.[0];

export function sumAnalysis(list){
  const a = { decisions: 0, measured: 0, seconds: 0, depths: {}, lack2: {} };
  for(const x of list){
    a.decisions += x.decisions; a.measured += x.measured; a.seconds += x.seconds;
    for(const [d, n] of Object.entries(x.depths || {})) a.depths[d] = (a.depths[d] || 0) + n;
    for(const [d, n] of Object.entries(x.lack2 || {})) a.lack2[d] = (a.lack2[d] || 0) + n;
  }
  return a;
}

// The small badge on a deck card and on the Learning card, the gauge of
// the bookmarks' "d26" badge: blue with the depth once analyzed, goldenrod while not (the
// color that means "needs a look" everywhere else), muted when nothing is.
export function anaChip(a, decksDone, decksAll){
  const done = decksAll ? decksDone === decksAll : analysisDone(a);
  const chip = el('span', 'anachip ' + (done ? 'ok' : a.measured ? 'part' : 'none'));
  chip.innerHTML = GAUGE_SVG;
  const d = mainDepth(a);
  chip.appendChild(document.createTextNode(decksAll
    ? (done ? 'All analyzed' : `${decksDone} of ${decksAll} analyzed`)
    // Not done: the LOWER of the two passes, so 100% evaluated with 99% second best says 99%.
    : done ? (d && d !== '?' ? 'd' + d : '✓') : pctText(Math.min(a.measured, a.seconds), a.decisions)));
  chip.title = `Analysis: ${fmtN(a.measured)} of ${fmtN(a.decisions)} positions evaluated · `
    + `${fmtN(a.seconds)} with the second best` + (decksAll ? ` · ${decksDone} of ${decksAll} decks complete` : '')
    + (depthOrder(a.depths).length ? ' · ' + depthOrder(a.depths).map(([x, n]) => `depth ${x}: ${fmtN(n)}`).join(', ') : '');
  return chip;
}

function anaHero(a, shades){
  const box = el('div');
  const nums = el('div', 'ana-nums');
  for(const [label, k] of [['Evaluated', a.measured], ['Second best', a.seconds]]){
    const r = el('div', 'ana-num');
    r.appendChild(el('b', null, pctText(k, a.decisions)));
    r.appendChild(el('span', 'pop-h', label));
    nums.appendChild(r);
  }
  const top = mainDepth(a);
  if(top && top !== '?'){
    const r = el('div', 'ana-num');
    r.appendChild(el('b', null, 'd' + top));
    r.appendChild(el('span', 'pop-h', 'Mostly'));
    nums.appendChild(r);
  }
  box.appendChild(nums);
  box.appendChild(anaBar(a, shades, { big: true, labels: true }));
  box.appendChild(anaKeys(a, shades));
  return box;
}

// ONE bar for the three readings (first move, second move, depth): its length is every
// position where it is the user's move; each depth is a segment in its own shade, solid where
// the runner-up is known too and HATCHED where only the user's move has a number; what is not evaluated is bare track.
// The same bar for the whole repertoire and for one deck, always the full width of its column.
export function anaBar(a, shades, { big = false, labels = false } = {}){
  const bar = el('div', 'anabar' + (big ? ' big' : ''));
  const n = a.decisions || 1;
  // Neighbors of one shade are ONE stretch: "done" reads as one full bar, not a stack
  // of depths. Its label is its biggest depth; its tooltip lists them all.
  // The done part first (otherwise gaps appeared, e.g. in the Scotch Gambit), all of it, then what is left to do: a sliver of d28 sat between the
  // depths and the decisive positions and cut the blue in two. Without the second best is NOT
  // done (analysisDone needs it), so it is pale too, hatched.
  const runs = [], rank = c => c === 'dp sh0' ? 0 : / no2$/.test(c) ? 2 : 1;
  for(const [d, k] of depthOrder(a.depths)){
    const miss = Math.min(k, a.lack2?.[d] || 0);
    for(const [part, cls] of [[k - miss, ''], [miss, ' no2']]){
      if(part <= 0) continue;
      const c = 'dp ' + (cls ? 'sh2' : shades.get(d)) + cls;
      let r = runs.find(x => x.c === c);
      if(!r) runs.push(r = { c, n: 0, parts: [], no2: !!cls });
      r.n += part;
      r.parts.push([d, part]);
    }
  }
  runs.sort((x, y) => rank(x.c) - rank(y.c));
  const dname = d => d === '?' ? 'No depth written' : d === 'D' ? 'Decisive (won or lost: no deeper search needed)' : 'Depth ' + d;
  for(const r of runs){
    const s = el('div', r.c);
    s.style.width = r.n / n * 100 + '%';
    const big1 = r.parts.reduce((x, y) => y[1] > x[1] ? y : x)[0];
    if(labels && !r.no2 && r.n / n > .08) s.textContent = /^\d+$/.test(big1) ? big1 : depthName(big1);
    s.title = r.parts.map(([d, k]) => `${dname(d)}: ${fmtN(k)} positions`).join('\n')
            + (r.no2 ? '\n(without the second best yet)' : '');
    bar.appendChild(s);
  }
  bar.title ||= `${fmtN(a.measured)} of ${fmtN(a.decisions)} evaluated · ${fmtN(a.seconds)} with the second best`;
  return bar;
}

export function anaKeys(a, shades){
  const keys = el('div', 'depthkeys');
  const tot = a.decisions;
  for(const [d, k] of depthOrder(a.depths)){
    const s = el('span');
    s.appendChild(el('i', 'dp ' + shades.get(d)));
    // Short keys, one line (two lines made this card taller than Learning).
    s.appendChild(el('span', null, `${depthName(d)} ${fmtN(k)}` + (k / tot >= .01 ? ` (${pctText(k, tot)})` : '')));
    keys.appendChild(s);
  }
  const no2 = a.measured - Math.min(a.seconds, a.measured);
  if(no2 > 0){
    const s = el('span');
    s.appendChild(el('i', 'dp sh2 no2'));
    s.appendChild(el('span', null, `no 2nd best ${fmtN(no2)}`));
    keys.appendChild(s);
  }
  if(a.decisions > a.measured){
    const s = el('span');
    s.appendChild(el('i', 'dp none'));
    s.appendChild(el('span', null, `not evaluated ${fmtN(a.decisions - a.measured)}`));
    keys.appendChild(s);
  }
  evenRows(keys);
  return keys;
}

// EVEN ROWS (layout rules: centers, edges, even rows). A wrapping flex row
// split into lines of nearly equal count — 5+5 or 4+3+3, never 5+4+1 with one item alone —
// as few lines as the width allows. Line breaks are zero-height flex items; a ResizeObserver
// redoes it when the width changes. The box must be `display:flex; flex-wrap:wrap`.
export function evenRows(box){
  if(box._evenFit){ box._evenFit(); return box; }     // called again after its children changed
  const fit = box._evenFit = () => {
    for(const b of box.querySelectorAll(':scope > .evenbreak')) b.remove();
    const avail = box.clientWidth - parseFloat(getComputedStyle(box).paddingLeft || 0)
      - parseFloat(getComputedStyle(box).paddingRight || 0);
    const items = [...box.children].filter(k => k.getClientRects().length);
    const n = items.length;
    if(!avail || n < 3) return;
    const gap = parseFloat(getComputedStyle(box).columnGap) || 0;
    const w = items.map(k => k.getBoundingClientRect().width);
    for(let r = 1; r <= n; r++){
      const sizes = Array.from({ length: r }, (_, i) => Math.floor(n / r) + (i < n % r ? 1 : 0));
      let at = 0, ok = true;
      for(const c of sizes){
        const row = w.slice(at, at + c).reduce((x, y) => x + y, 0) + gap * (c - 1);
        if(row > avail + .5){ ok = false; break; }
        at += c;
      }
      if(!ok) continue;
      // A break is a line of its own, so it would add a second row gap: its margin takes one back.
      const rg = parseFloat(getComputedStyle(box).rowGap) || 0;
      at = 0;
      for(const c of sizes.slice(0, -1)){
        at += c;
        const br = el('i', 'evenbreak');
        br.style.marginTop = -rg + 'px';
        items[at - 1].after(br);
      }
      return;
    }
  };
  let last = -1;
  new ResizeObserver(() => { const cw = box.clientWidth; if(cw !== last){ last = cw; fit(); } }).observe(box);
  return box;
}

// The bookmarks waiting, by kind, as plain badges — not links: things stay separated, without
// extra noise. EVERY kind, the user's own flags ("manual analysis") included: the card sums up where the decks stand. Its heading on a line of
// its own, like Learning and Analysis; the badges spread across the width under it.
const FOUND_NAME = { manual: ['flagged', 'flagged'], twomoves: ['two moves', 'two moves'], branch: ['new line', 'new lines'],
  short: ['short line', 'short lines'], extend: ['line to extend', 'lines to extend'], weak: ['bad line', 'bad lines'],
  engine: ['better move', 'better moves'], played: ['same score', 'same scores'],
  capped: ['stopped early', 'stopped early'], long: ['long line', 'long lines'], won: ['winning line', 'winning lines'],
  trim: ['Smart Trim', 'Smart Trims'] };
function foundRow(marks){
  const counts = new Map();
  for(const b of marks){
    const k = BM.kindOf(b);
    if(FOUND_NAME[k]) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const box = el('div', 'found');
  const total = [...counts.values()].reduce((a, n) => a + n, 0);
  const head = el('div', 'foundhead');
  head.appendChild(el('span', 'cardlbl', 'Bookmarks'));
  if(total) head.appendChild(el('span', 'foundtotal', fmtN(total)));
  box.appendChild(head);
  const chips = el('div', 'foundchips');
  box.appendChild(chips);
  if(!counts.size){ chips.appendChild(el('span', 'foundnone', 'None waiting')); return box; }
  for(const k of Object.keys(FOUND_NAME)){
    const n = counts.get(k);
    if(!n) continue;
    const chip = el('span', 'foundchip');
    const ic = chip.appendChild(el('span', 'kicon'));
    ic.innerHTML = BM.KIND_ICON[k] || '';
    chip.appendChild(el('b', null, fmtN(n)));
    chip.appendChild(el('span', null, FOUND_NAME[k][n === 1 ? 0 : 1]));
    chips.appendChild(chip);
  }
  return box;
}

function analysisCard(rows, marks){
  const an = rows.map(x => x.analyzed).filter(a => a?.decisions);
  if(!an.length) return null;
  const a = sumAnalysis(an);
  const box = el('div', 'progcard');
  box.appendChild(sectHead('Analysis'));
  box.appendChild(anaHero(a, depthShades(a.depths)));
  if(marks){
    const ids = new Set(rows.map(x => x.deck.id));
    box.appendChild(foundRow(marks.filter(b => ids.has(b.deckId))));
  }
  return box;
}

// ---- the page: the whole repertoire ----
// The two summaries side by side, then the weeks, then ONE deck table where each row carries
// both bars, so a deck's learning and its analysis sit on the same line (two separate lists
// could never line up). Fixed columns, so every
// bar has the same length whatever the text beside it.
function deckTable(rows, unit, { analysis = true } = {}){
  const box = el('div', 'progcard wide' + (analysis ? '' : ' learnonly'));
  const head = el('div', 'dt-row dt-head');
  head.append(el('span', 'pop-h', 'Deck'), el('span', 'pop-h', 'Learning · the longer the bar, the bigger the deck'), el('span'));
  if(analysis) head.append(el('span', 'pop-h', 'Analysis · shaded by depth'), el('span'));
  box.appendChild(head);
  const an = rows.map(x => x.analyzed).filter(a => a?.decisions);
  const shades = depthShades(sumAnalysis(an).depths);
  const counted = rows.map(x => ({ x, c: stageCounts(x.b, x.lines, unit) })).sort((a, b) => b.c.total - a.c.total);
  const max = Math.max(1, ...counted.map(r => r.c.total));
  for(const { x, c } of counted){
    const row = el('div', 'dt-row');
    row.appendChild(deckLabel(x.deck));
    const lane = el('div', 'pop-lane');
    const track = el('div', 'bar-track');
    track.style.width = c.total / max * 100 + '%';
    for(const [k] of STAGES.slice(0, 3)) if(c[k] > 0){
      const sg = el('div', 'bar-seg ' + k); sg.style.width = c[k] / c.total * 100 + '%'; track.appendChild(sg);
    }
    lane.appendChild(track);
    row.append(lane, el('span', 'pop-num', `${fmtN(c.total - c.new)} / ${fmtN(c.total)}`));
    if(!analysis){ box.appendChild(row); continue; }
    const a = x.analyzed;
    const lane2 = el('div', 'pop-lane');
    if(a?.decisions) lane2.appendChild(anaBar(a, shades));
    row.appendChild(lane2);
    const top = a && mainDepth(a);
    row.appendChild(el('span', 'pop-num' + (a && analysisDone(a) ? ' done' : ' part'),
      !a?.decisions ? '' : analysisDone(a) ? `\u2713 ${top && top !== '?' ? 'mostly ' + top : ''}`.trim()
      : `${pctText(a.measured, a.decisions)} · 2nd ${pctText(a.seconds, a.decisions)}`));
    box.appendChild(row);
  }
  return box;
}

// The top of the Learning page: the waffle beside the
// days ahead, the weeks, then one deck table of learning only. Anything about analysis
// belongs on the Analysis page only.
async function renderLearnStats(){
  if(!homeStats) await renderHome();
  const body = clear($('learnstats'));
  if(!homeStats) return;
  const { perDeck, allDays } = homeStats;
  const learn = el('div', 'progcard');
  learn.appendChild(sectHead('Learning', unitSwitch(renderLearnStats)));
  learn.appendChild(waffleBlock(homeStats.sum[statsUnit], statsUnit));
  body.appendChild(learn);
  // The next 7 days: what comes back for review, summed over the decks.
  const now = Date.now();
  let buckets = null;
  for(const x of perDeck){
    const f = S.forecast(x.deck, x.progress, now, 7).buckets;
    if(!buckets) buckets = f.map(b => ({ ...b }));
    else f.forEach((b, i) => { buckets[i].count += b.count; });
  }
  const ahead = el('div', 'progcard');
  ahead.appendChild(sectHead('Coming up'));
  if(buckets) ahead.appendChild(forecastChart(buckets));
  ahead.appendChild(el('div', 'pop-note', 'Reviews due each day of the next week. New moves come on top, at your daily rate.'));
  body.appendChild(ahead);
  const wk = el('div', 'progcard wide');
  const w = weeksBlock(allDays, statsUnit); w.classList.remove('pop-sect'); wk.appendChild(w);
  body.appendChild(wk);
  if(perDeck.length > 1) body.appendChild(deckTable(perDeck, statsUnit, { analysis: false }));
}

// ---- one deck's stats (on its deck page) ----
// The weeks are left out here: a deck's own history misses what mixed sessions taught it
// (French: 13 new in 12 weeks beside 41 seen), so it would contradict the waffle above it.
// `redraw` is the deck page's own, for the Moves | Lines switch.
function deckStatsBody(one, marks, redraw){
  const out = [];
  const learn = el('div', 'progcard flat');
  learn.appendChild(sectHead('Learning', unitSwitch(redraw)));
  learn.appendChild(waffleBlock(stageCounts(one.b, one.lines, statsUnit), statsUnit));
  out.push(learn);
  const ana = analysisCard([one], marks);
  if(ana){ ana.classList.add('flat'); out.push(ana); }
  return out;
}

function closeStats(){
  $('statsoverlay').hidden = true;
  statsDeck = null;
  document.documentElement.classList.remove('poplock');
}
$('statsclose').addEventListener('click', closeStats);
$('statsoverlay').addEventListener('click', e => { if(e.target === $('statsoverlay')) closeStats(); });
document.addEventListener('keydown', e => {
  if(e.key === 'Escape' && !$('statsoverlay').hidden){ e.stopPropagation(); closeStats(); }
}, true);
// The home Learning card is not a link: the header's Learning button opens that page.

// ---------- the × of every modal ----------
// Every modal closes with an × in its top right corner; Esc still works and is named only in
// its tooltip. No Close button where the × closes. `onClose` is the modal's own close path.
export function closeX(onClose, title = 'Close (Esc)'){
  const x = el('button', 'ghost modal-x');
  x.innerHTML = ICONS.close;
  x.type = 'button';
  x.title = title;
  x.setAttribute('aria-label', 'Close');
  x.addEventListener('click', e => { e.stopPropagation(); onClose(); });
  return x;
}

// ---------- the in-app confirm ----------
// A styled modal, not the OS dialog: the app should look its best everywhere. Every
// question the app asks goes through this, never the system dialog. The message has one
// shape — the question, a blank line, then the explanation — so the first paragraph
// becomes the title.
// `cancel: null` = a message with OK alone (the × still closes it).
// `closed`: what the ×, Esc and a click outside answer (false unless told otherwise; a
// question with no safe "no" passes null, meaning "not answered").
export function askConfirm(message, { ok = 'OK', cancel = 'Cancel', danger = false, closed = false, check = null } = {}){
  return new Promise(resolve => {
    const [title, ...body] = String(message).split('\n\n');
    const wrap = el('div', 'overlay confirmoverlay');
    const card = el('div', 'overlaycard confirmcard');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');
    const head = el('div', 'overlayhead');
    head.appendChild(el('h3', 'confirmtitle', title));
    head.appendChild(closeX(() => done(closed)));
    card.appendChild(head);
    for(const p of body) card.appendChild(el('p', 'confirmbody', p));
    if(check){                       // { label, on }: a checkbox; `on` holds what was ticked
      const lab = el('label', 'confirmcheck'), box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!check.on;
      box.addEventListener('change', () => { check.on = box.checked; });
      lab.append(box, el('span', null, check.label));
      card.appendChild(lab);
    }
    const acts = el('div', 'confirmacts');
    const no = el('button', 'pill', cancel || '');
    const yes = el('button', danger ? 'pill confirmdanger' : 'pill confirmok', ok);
    no.type = yes.type = 'button';
    if(cancel) acts.append(no, yes); else acts.append(yes);
    card.appendChild(acts);
    wrap.appendChild(card);
    const done = v => {
      document.removeEventListener('keydown', onKey, true);
      document.documentElement.classList.remove('poplock');
      wrap.remove();
      resolve(v);
    };
    const onKey = e => {
      if(e.key === 'Escape'){ e.preventDefault(); e.stopImmediatePropagation(); done(closed); }
      else if(e.key === 'Enter'){ e.preventDefault(); e.stopImmediatePropagation(); done(true); }
    };
    no.addEventListener('click', () => done(false));
    yes.addEventListener('click', () => done(true));
    wrap.addEventListener('click', e => { if(e.target === wrap) done(closed); });
    document.addEventListener('keydown', onKey, true);
    document.documentElement.classList.add('poplock');
    document.body.appendChild(wrap);
    yes.focus();
  });
}

function analysisSection(a){
  const box = el('div', 'deckana');
  const n = a.decisions;
  const second = Math.min(a.seconds, a.measured), first = a.measured - second;
  const pct = k => Math.floor(k / n * 100);
  const line = el('div', 'deckana-line');
  line.appendChild(el('span', 'deckana-lbl', 'Analysis'));
  line.appendChild(el('span', null, !a.measured ? 'not analyzed'
    : `${pct(a.measured)}% evaluated · ${pct(a.seconds)}% with 2nd best`));
  box.appendChild(line);
  const track = el('div', 'bar-track thin');
  for(const [cls, k] of [['mastered', second], ['learned', first]]){
    if(k <= 0) continue;
    const s = el('div', 'bar-seg ' + cls);
    s.style.width = k / n * 100 + '%';
    track.appendChild(s);
  }
  track.title = `${a.measured} of ${plural(n, 'position')} where it is your move carry an eval · `
              + `${a.seconds} also know Stockfish's second-best move`;
  box.appendChild(track);
  return box;
}

function masteryLegend(b, { short = false } = {}){
  const leg = el('div', 'legend');
  // `short`: each label also carries an abbreviation, shown when the full ones do not fit on
  // one line (fitLegends; the deck card).
  const item = (cls, n, text, abbr) => {
    const s = el('span');
    s.appendChild(el('i', 'dot ' + cls));
    const t = s.appendChild(el('span', null, `${n} `));
    if(short && abbr !== text){
      t.appendChild(el('span', 'lg-full', text));
      t.appendChild(el('span', 'lg-short', abbr));
      s.title = `${n} ${text}`;
    } else t.appendChild(document.createTextNode(text));
    leg.appendChild(s);
  };
  item('mastered', b.mastered, 'mastered', 'mast.');
  item('learned', b.learned, 'learned', 'learn.');
  item('seen', b.seenOnly, 'seen', 'seen');
  item('new', b.new, 'not started', 'new');
  return leg;
}
// The deck card's four numbers, "not started" included (how many moves are still to
// learn): the full labels when they fit on one line,
// the abbreviations when they do not. Measured, not guessed: the card's width and the numbers'
// lengths both vary.
let legendFit = null;
function fitLegends(root){
  const fit = leg => {
    leg.classList.remove('short');
    if(leg.scrollWidth > leg.clientWidth + 1) leg.classList.add('short');
  };
  if(!legendFit && typeof ResizeObserver === 'function')
    legendFit = new ResizeObserver(es => { for(const e of es) fit(e.target); });
  for(const leg of root.querySelectorAll('.legend.fits')){ fit(leg); legendFit?.observe(leg); }
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

// A ring rather than another bar: the mastery bars answer "how much of the repertoire
// do I know", which is a months-long number. This one answers "am I done for today",
// which resets every night — a different question deserves a different shape.
const SVG = 'http://www.w3.org/2000/svg';
// `text` is what goes in the middle and `cls` what the ring is styled as, because the
// drill header wears the same ring at a third of the size. Both goal rings print the
// moves DONE today, so the two never show different numbers in the same ring. The arc already says how far along you are, and past the goal it simply stays full.
function goalRing(pct, { text, cls } = {}){
  const R = 26, C = 2 * Math.PI * R;
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', cls || 'ring');
  svg.setAttribute('viewBox', '0 0 64 64');
  for(const [cls, len] of [['ring-track', C], ['ring-fill', C * Math.min(1, pct / 100)]]){
    // A zero-length fill still DRAWS: the stroke is round-capped, so 0% put a dot at the
    // top of the ring that read as 1-or-2%.
    if(cls === 'ring-fill' && len <= 0) continue;
    const c = document.createElementNS(SVG, 'circle');
    c.setAttribute('class', cls);
    c.setAttribute('cx', '32'); c.setAttribute('cy', '32'); c.setAttribute('r', String(R));
    c.setAttribute('stroke-dasharray', `${len} ${C}`);
    svg.appendChild(c);
  }
  const t = document.createElementNS(SVG, 'text');
  // A goal over 99 leaves three digits to go, which at the mini ring's size runs out of
  // the circle. The type steps down by length rather than
  // the ring growing: the header slot it sits in is sized to balance the back button.
  const label = text == null ? pct + '%' : String(text);
  t.setAttribute('class', 'ring-num' + (label.length >= 4 ? ' xlong' : label.length === 3 ? ' long' : ''));
  t.setAttribute('x', '32'); t.setAttribute('y', '32');
  t.setAttribute('text-anchor', 'middle'); t.setAttribute('dominant-baseline', 'central');
  t.textContent = text == null ? pct + '%' : text;
  svg.appendChild(t);
  return svg;
}

// The goal ring's companion. The goal ring answers "am I
// done for today"; this one answers "am I getting them right". TODAY, deliberately:
// the same day scope as the ring beside it, so the two reset together and
// one word — "today" — covers both. The steadier seven-day and all-time figures already
// have a home in the overview tiles, where a number you compare across weeks belongs.
//
// Always green, never graded red at some threshold. The arc's LENGTH is already the
// whole verdict, and green is what a correct answer is everywhere else in this app; a
// ring that turned red at 74% would be the app telling the user off for a hard morning.
//
// `pct` is null before the first answer of the day. That is a dash, not a zero: nobody
// has got anything wrong yet.
function accuracyRing(acc, { cls } = {}){
  return goalRing(acc.pct ?? 0, {
    text: acc.pct === null ? '\u2014' : acc.pct + '%',
    cls: (cls || 'ring') + ' acc'
  });
}

const accuracyTitle = acc => acc.n
  ? `${acc.ok} of ${plural(acc.n, 'move')} right today.`
  : 'Nothing answered yet today.';

// The new-move ring. The NUMBER is a plain count, because that is the whole point: how many
// new moves were learned today. The arc behind it is the
// share of today's answers that were new, against the mix set in Settings.
//
// ⚠️ Deliberate: goldenrod (--learning), not accent/blue (it would read as a second goal
// ring beside it in the drill header) and not green (it would claim something was right).
// ⚠️ The digit-length stepping is goalRing's own job (`long` / `xlong`) — a repertoire
// day can run to three figures, and that is already handled there. Nothing to add here.
function newMixRing(mix, { cls } = {}){
  return goalRing(mix.pct, { text: String(mix.count), cls: (cls || 'ring') + ' fresh' });
}

// Said in words, because the arc is a ratio and a ratio is hard to read at a glance:
// the count alone never told whether a 40-move session had moved the user forward.
function newMixTitle(mix){
  if(!mix.done) return 'No new moves yet today.';
  const one = mix.count ? Math.round(mix.done / mix.count) : 0;
  return `${plural(mix.count, 'new move')} today`
    + (mix.count ? ` — about 1 in every ${one} you answered.` : ' — all reviews so far.');
}

// A ring with a word under it. Two unlabeled rings side by side are a riddle: one
// reads 68% and the other 91% and nothing on screen says which is which.
function ringWithCaption(svg, caption){
  const box = el('div', 'ringwrap');
  box.appendChild(svg);
  box.appendChild(el('div', 'ringcap', caption));
  return box;
}

// "about 5 weeks" reads better than "about 34 days" once the number gets big, and the
// precision was never real anyway — it is an average pace divided into a backlog.
function etaText(eta){
  if(!eta) return '';
  const d = eta.days;
  if(d <= 1) return 'about a day';
  if(d < 14) return `about ${d} days`;
  if(d < 60) return `about ${Math.round(d / 7)} weeks`;
  const m = Math.round(d / 30);
  return m < 24 ? `about ${m} months` : `over two years`;
}

// Where the estimate came from, in one clause — because a number like this is only
// trustworthy if you can see what it assumed.
function paceText(eta){
  const r = Math.round(eta.rate * 10) / 10;
  return eta.measured
    ? `at your recent pace of ${r} new ${r === 1 ? 'move' : 'moves'} a day`
    : `assuming your daily goal of ${r}`;
}

// The "Today" card. Hidden entirely when no goal is set, so someone who does not
// want to be nagged is not.
//
// Its shape: the two rings, then Goal, then the new moves, then
// the whole-repertoire estimate. Four things, one per line, and nothing that says the
// same thing twice (a "6 moves to go" would be arithmetic on the line directly above it).
function renderDailyCard(goal, eta, acc, days, hasDecks){
  const card = $('dailycard');
  clear(card);
  // Shown whenever there are decks: it holds the Learn buttons, which must not
  // vanish with a goal of 0. Only the goal's own parts — the rings, the "Goal" line — do.
  card.hidden = !hasDecks;
  card.classList.toggle('met', goal.on && goal.met);
  if(!hasDecks) return;
  // "Today" in the corner, like "Learning" on the card beside it.
  card.appendChild(el('div', 'cardlbl', 'Today'));
  const top = el('div', 'dailytop');

  // Both rings live on the goal card, so the accuracy ring goes when the goal does.
  // One rule rather than two: "Set it to 0 to hide it" has to keep meaning the whole
  // goal, or the setting stops matching what it says.
  if(goal.on){
    const rings = el('div', 'dailyrings');
    rings.appendChild(ringWithCaption(goalRing(goal.pct, { text: goal.done }), 'goal'));
    const accRing = ringWithCaption(accuracyRing(acc), 'accuracy');
    accRing.title = accuracyTitle(acc);
    rings.appendChild(accRing);
    // The drill header's third ring, in place of the "N new moves" line.
    const mix = S.newMixToday(days, Date.now(), settings.newMix);
    const mixRing = ringWithCaption(newMixRing(mix), 'new');
    mixRing.title = newMixTitle(mix);
    rings.appendChild(mixRing);
    top.appendChild(rings);
  }
  // ❌ No "Goal: N of M" (the goal ring says it). The estimate is at the card's foot.

  card.appendChild(top);
  // The two doors into a session across decks sit ABOVE the two cards: Train all and Custom training, the same size, centered.
  renderHomeGo(hasDecks);
  // The whole-repertoire estimate at the card's foot.
  if(eta){
    const head = el('div', 'etahead dailyeta');
    head.appendChild(el('span', null, 'Whole repertoire in '));
    head.appendChild(el('b', null, etaText(eta)));
    card.appendChild(head);
  }
}

// A bookmark's kind: its blue icon, then its name (one accent color for all kinds).
function kindBadge(cls, k){
  const sp = el('span', cls);
  sp.innerHTML = BM.KIND_ICON[k] || '';
  sp.appendChild(el('span', null, BM.kindName(k)));
  return sp;
}
// A pill (icons.js) with the screen's own classes (ghost, danger, cta, the ones the code queries).
function actPill(cls, icon, text){
  return iconButton('pill' + (cls ? ' ' + cls : ''), icon, text);
}
// The bookmark and Review screens' messages: each color emoji in the text is drawn as its
// line icon, so the source strings keep the emoji as markers and the UI shows none.
const MSG_ICON = { '\u{1F512}': 'lock', '\u{1F513}': 'unlock', '\u{1F5D1}': 'trash', '⚠': 'warn',
                   '\u{1F516}': 'bookmark', '✂': 'k:trim', '⏩': 'k:extend' };
const MSG_ICON_RE = /(\u{1F512}|\u{1F513}|\u{1F5D1}|⚠|\u{1F516}|✂|⏩)️?/u;
function iconText(text){
  const frag = document.createDocumentFragment();
  String(text ?? '').split(MSG_ICON_RE).forEach((part, i) => {
    if(!part) return;
    if(i % 2 === 0){ frag.appendChild(document.createTextNode(part)); return; }
    const name = MSG_ICON[part];
    const sp = document.createElement('span');
    sp.innerHTML = name.startsWith('k:')
      ? (BM.KIND_ICON[name.slice(2)] || '').replace('class="bi"', 'class="bi ico-inline"')
      : inlineIcon(name);
    frag.appendChild(sp.firstChild || document.createTextNode(''));
  });
  return frag;
}
function setMsg(node, text){
  if(node) node.replaceChildren(iconText(text));
  return node;
}
// A <tag class=cls> holding the text, its emoji drawn as icons.
function elIcons(tag, cls, text){
  const n = el(tag, cls);
  n.appendChild(iconText(text));
  return n;
}
// Train all · Custom training (no ellipsis), above the Today and
// Learning cards: on a wide screen the gap between them lines up with the gap between the cards.
function renderHomeGo(hasDecks){
  const box = clear($('homego'));
  box.hidden = !hasDecks;
  if(!hasDecks) return;
  const all = iconButton('cta learnall', 'play', 'Train all');  all.title = 'Every deck, in one session';
  all.addEventListener('click', () => go({ screen: 'drill', id: MIX_ID }));
  const pick = iconButton('ghostcta learnpick', 'sliders', 'Custom training');
  pick.addEventListener('click', () => go({ screen: 'pick' }));
  box.append(all, pick);
}

// The streak, made noticeable: a band, the number large, the week as labeled bars.
function streakBand(days, week){
  const band = el('div', 'streakband' + (days > 0 ? ' on' : ''));
  const num = el('div', 'streaknum');
  num.appendChild(el('b', null, String(days)));
  num.appendChild(el('span', null, 'day streak'));
  band.appendChild(num);
  const box = el('div', 'streakweek');
  box.appendChild(sparkBars(week));
  const labels = el('div', 'streakdays');
  for(const d of week) labels.appendChild(el('span', null, WEEKDAY[d.date.getDay()].slice(0, 2)));
  box.appendChild(labels);
  band.appendChild(box);
  return band;
}

function forecastChart(buckets){
  const wrap = el('div', 'forecast');
  const max = Math.max(1, ...buckets.map(b => b.count));
  buckets.forEach((b, i) => {
    const day = el('div', 'fc-day');
    day.appendChild(el('div', 'fc-num', b.count ? String(b.count) : ''));
    const bar = el('div', 'fc-bar' + (b.count ? '' : ' empty'));
    bar.style.height = b.count ? Math.round(b.count / max * 100) + '%' : '2px';
    day.appendChild(bar);
    day.appendChild(el('div', 'fc-lbl', i === 0 ? 'Today' : WEEKDAY[b.date.getDay()]));
    wrap.appendChild(day);
  });
  return wrap;
}

// "in 3 days" / "tomorrow" — so a deck with nothing due is not a dead end.
function nextDueText(deck, progress, now){
  let soonest = Infinity;
  for(const c of deck.cards){
    const p = progress[c.key];
    if(!p) continue;
    const t = new Date(p.due).getTime();
    if(t > now && t < soonest) soonest = t;
  }
  if(soonest === Infinity) return '';
  const days = Math.round((soonest - now) / 86400000);
  if(days <= 0) return 'More cards return later today.';
  if(days === 1) return 'Next cards return tomorrow.';
  return `Next cards return in ${days} days.`;
}

// ================================================================
// Home
// ================================================================

// ---------------------------------------------------------------
// Filters: a "Filter" button beside Sort by, a drop-down of checkboxes and
// a keyword, like a filter in a spreadsheet. On until cleared; kept per device, because what
// one screen is showing now is no business of the other device's.
// ---------------------------------------------------------------
const FILTER_KEY = which => `tabiya.filter.${which}`;
export function readFilter(which){
  try {
    const o = JSON.parse(localStorage.getItem(FILTER_KEY(which)) || '{}');
    return { off: new Set(o.off || []), q: o.q || '' };
  } catch { return { off: new Set(), q: '' }; }
}
function saveFilter(which, f){
  localStorage.setItem(FILTER_KEY(which), JSON.stringify({ off: [...f.off], q: f.q }));
}
export const hasWord = (text, q) => text.toLowerCase().includes(q.trim().toLowerCase());

// `groups`: [{ title, items: [{ id, label }] }]. `apply` redraws the list; the drop-down and
// the search box stay as they are through it, because they are not part of what is redrawn.
// Sort by stays in the exact middle of the bar, Filter on its left, Search on its right.
export function drawFilter(bar, which, groups, apply){
  let btn = bar.querySelector('.filterbtn');
  if(!btn){
    const left = el('span', 'sortleft');
    btn = el('button', 'pill sm filterbtn');
    btn.type = 'button';
    left.appendChild(btn);
    const label = bar.querySelector('label');
    bar.insertBefore(left, label);
    left.appendChild(label);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const pop = left.querySelector('.filterpop');
      if(pop){ pop.remove(); return; }
      openFilter(left, which, btn.filterGroups(), () => btn.filterApply());
    });
    const word = el('input', 'filtersearch');
    word.type = 'search';
    word.placeholder = 'Search';
    word.setAttribute('aria-label', 'Search');
    let wait = null;
    word.addEventListener('input', () => {
      clearTimeout(wait);
      wait = setTimeout(() => {
        const f = readFilter(which);
        f.q = word.value;
        saveFilter(which, f);
        void btn.filterApply();
      }, 200);
    });
    bar.appendChild(word);
  }
  btn.filterGroups = () => groups;
  btn.filterApply = apply;
  const f = readFilter(which);
  const word = bar.querySelector('.filtersearch');
  if(document.activeElement !== word) word.value = f.q;
  // Only what is on offer counts: a box ticked off for a kind no bookmark has today is
  // not filtering anything (the filters are dynamic).
  const offered = new Set(groups.flatMap(g => g.items.map(it => it.id)));
  const n = [...f.off].filter(id => offered.has(id)).length;
  setIconLabel(btn, 'funnel', n ? `Filter · ${n}` : 'Filter');
  btn.classList.toggle('on', n > 0);
}
function openFilter(host, which, groups, apply){
  const f = readFilter(which);
  const pop = el('div', 'filterpop');
  const changed = () => {
    saveFilter(which, f);
    void apply();
  };
  const boxes = [];
  // All / None on each group, like a spreadsheet's filter: None, then tick
  // the one you want. Per group, because None over every group would only empty the list.
  const setGroup = (g, gBoxes, on) => {
    for(const it of g.items) on ? f.off.delete(it.id) : f.off.add(it.id);
    for(const c of gBoxes) c.checked = on;
    changed();
  };
  for(const g of groups){
    const head = el('div', 'filtertitle');
    const gBoxes = [];
    const link = (label, on) => {
      const a = el('button', 'filterall', label);
      a.type = 'button';
      a.addEventListener('click', () => setGroup(g, gBoxes, on));
      return a;
    };
    const links = el('span', 'filterlinks');
    links.append(link('All', true), link('None', false));
    head.append(el('span', null, g.title), links);
    pop.appendChild(head);
    for(const it of g.items){
      const row = el('label', 'filterrow');
      const c = el('input');
      c.type = 'checkbox';
      c.checked = !f.off.has(it.id);
      c.addEventListener('change', () => { c.checked ? f.off.delete(it.id) : f.off.add(it.id); changed(); });
      boxes.push(c);
      gBoxes.push(c);
      row.append(c, document.createTextNode(' '));
      if(it.icon) row.appendChild(el('span', 'kicon')).innerHTML = it.icon;
      row.appendChild(document.createTextNode(it.icon ? ' ' + it.label : it.label));
      pop.appendChild(row);
    }
  }
  const clearBtn = el('button', 'ghost', 'Clear');
  clearBtn.type = 'button';
  clearBtn.addEventListener('click', () => {
    f.off.clear();
    for(const c of boxes) c.checked = true;
    changed();
  });
  pop.appendChild(clearBtn);
  pop.addEventListener('click', e => e.stopPropagation());
  host.appendChild(pop);
  const close = () => { pop.remove(); document.removeEventListener('click', close); };
  document.addEventListener('click', close);
}

// Ctrl+F: the search box of the list on screen.
document.addEventListener('keydown', e => {
  if(!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f') return;
  const box = [...document.querySelectorAll('.filtersearch')].find(x => x.offsetParent);
  if(box){ e.preventDefault(); box.focus(); box.select(); }
});

const COLOR_FILTER = { title: 'Color', items: [{ id: 'w', label: 'White' }, { id: 'b', label: 'Black' }] };
// The filters are DYNAMIC: with no new bookmarks there is no "new" filter, and the same for
// error types and every other filter. Each item
// carries how many it covers; one that covers nothing is not offered, and a group left with
// nothing goes. ⚠️ Hiding an item never strands a card: anything on the list has its own
// categories, so every category it could be filtered out by is on offer.
const colorGroup = things => ({ title: 'Color', items: COLOR_FILTER.items.map(it =>
  ({ ...it, n: things.filter(x => x.color === it.id).length })) });
export function dynamicGroups(groups){
  return groups
    .map(g => ({ title: g.title, items: g.items.filter(it => it.n === undefined || it.n > 0)
      .map(it => ({ id: it.id, icon: it.icon, label: it.n === undefined ? it.label : `${it.label} · ${it.n}` })) }))
    .filter(g => g.items.length);
}
// A Deck group on the bookmarks' Filter: one tick per deck that has bookmarks on the list, White's first, then by name.
function deckGroup(list, decksById){
  const n = new Map();
  for(const b of list) n.set(b.deckId, (n.get(b.deckId) || 0) + 1);
  const items = [...n.keys()].map(id => decksById.get(id)).filter(Boolean)
    .sort((a, b) => (a.color === b.color ? 0 : a.color === 'w' ? -1 : 1) || a.opening.localeCompare(b.opening))
    .map(d => ({ id: 'deck:' + d.id, label: `${d.opening} (${COLOR_LABEL[d.color]})`, n: n.get(d.id) }));
  return { title: 'Deck', items };
}
/** A list scoped to one deck has no Color or Deck group: what the whole list switched off there
 *  must not empty it with nothing on screen to switch it back. */
function unscopeFilter(f){
  for(const id of [...f.off]) if(id === 'w' || id === 'b' || id.startsWith('deck:')) f.off.delete(id);
}
// Home's deck Filter beyond Color: Analysis and Progress.
// Each row of perDeck ({ deck, b, analyzed }) falls in exactly one item of each group; a deck with
// no positions to analyze is in no Analysis item, so that group never hides it.
const deckAnaState = a => !a?.decisions ? null : analysisDone(a) ? 'ana:done' : a.measured ? 'ana:part' : 'ana:none';
const deckProgState = b => !b.seen ? 'prog:new' : b.total && b.mastered >= b.total ? 'prog:done' : 'prog:on';
function deckGroups(rows){
  const count = (fn, id) => rows.filter(x => fn(x) === id).length;
  const grp = (title, fn, items) => ({ title, items: items.map(([id, label]) => ({ id, label, n: count(fn, id) })) });
  return [
    colorGroup(rows.map(x => x.deck)),
    grp('Analysis', x => deckAnaState(x.analyzed), [['ana:done', 'Analyzed'], ['ana:part', 'Partly analyzed'], ['ana:none', 'Not analyzed']]),
    // ❌ No Training group: "moves due today" is not needed as a filter.
    grp('Progress', x => deckProgState(x.b), [['prog:new', 'Not started'], ['prog:on', 'In progress'], ['prog:done', 'All mastered']]),
  ];
}
const deckPasses = (x, f) => !f.off.has(x.deck.color)
  && !f.off.has(deckAnaState(x.analyzed)) && !f.off.has(deckProgState(x.b))
  && (!f.q || hasWord(x.deck.opening, f.q));

// Set by the desktop, which knows what has been analyzed ahead (prepared.js).
let bookmarkAnalyzed = null;
export function registerBookmarkAnalyzed(fn){ bookmarkAnalyzed = fn; }
function bookmarkPasses(b, f, deckRec){
  if(f.off.has(b.color) || f.off.has('kind:' + BM.kindOf(b)) || f.off.has('deck:' + b.deckId)) return false;
  if(f.off.has(BM.isNew(b) ? 'new' : 'old')) return false;
  // A card with nothing to prepare ahead (an Unfinished line, a Two moves branch: the search
  // follows what the user plays) is in neither group (otherwise 174 Unfinished lines would read
  // "Not analyzed" while the dialog says all 58 are done).
  if(bookmarkAnalyzed && analyzeTargetOf(b, deckRec)
     && f.off.has(bookmarkAnalyzed(b, deckRec) ? 'analyzed' : 'unanalyzed')) return false;
  if(!f.q) return true;
  return hasWord([b.opening, BM.KIND_BADGE[BM.kindOf(b)], b.suggested?.san, b.path, b.first,
                  ...(b.repertoire || []).map(r => r.san), ...(b.places || []).map(p => `${p.path} ${p.line}`)]
                 .filter(Boolean).join(' '), f.q);
}

// ---------------------------------------------------------------
// Settings' tabs. A fieldset says its tab;
// the desktop adds its own. Which tab is showing is remembered per device.
// ---------------------------------------------------------------
const SETTINGS_TABS = ['General', 'Training', 'Analysis', 'This computer'];
function drawSettingsTabs(){
  const sec = $('settings');
  let bar = $('settingstabs');
  if(!bar){
    bar = el('div', 'tabs');
    bar.id = 'settingstabs';
    sec.querySelector('header').after(bar);
  }
  const fields = [...sec.querySelectorAll('fieldset.field')];
  const tabOf = f => f.dataset.tab || 'General';
  const names = SETTINGS_TABS.filter(t => fields.some(f => tabOf(f) === t && !f.hidden));
  let on = localStorage.getItem('tabiya.settingsTab');
  if(!names.includes(on)) on = names[0];
  bar.replaceChildren(...names.map(t => {
    const b = el('button', t === on ? 'on' : '', t);
    b.type = 'button';
    b.addEventListener('click', () => { localStorage.setItem('tabiya.settingsTab', t); drawSettingsTabs(); });
    return b;
  }));
  evenRows(bar);                // so "This computer" is never alone on a second row
  for(const f of fields) f.classList.toggle('tabhid', tabOf(f) !== on);
}

// A checkbox shown as On | Off, its value and its change event untouched.
function segFor(input){
  let seg = input.parentNode.querySelector('.seg');
  if(!seg){
    seg = el('span', 'seg');
    input.hidden = true;
    input.after(seg);
    for(const [t, v] of [['On', true], ['Off', false]]){
      const b = el('button', '', t);
      b.type = 'button';
      b.addEventListener('click', e => {
        e.preventDefault();
        if(input.checked === v) return;
        input.checked = v;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        segFor(input);
      });
      seg.appendChild(b);
    }
  }
  const [on, off] = seg.children;
  on.classList.toggle('on', input.checked);
  off.classList.toggle('on', !input.checked);
}

function renderSortBar(count){
  const bar = $('decksort');
  bar.hidden = count < 2;              // one deck cannot be out of order
  $('decksortsel').value = S.DECK_SORTS.includes(settings.deckSort)
    ? settings.deckSort : 'alpha';
}

let homeScanned = '';           // the unlabeled decks' file versions a walk was started for

// ⚠️ The COUNT only — never the button's textContent, which would take the drawn icon and
// the label span with it. The count is on screen for everyone else; a label that says only
// "Bookmarks" would make a screen reader the one place it is missing.
// + the PGN errors cards, which are not in the stored list: worked out from the decks.
let countToken = 0;
// Any write of the bookmark list redraws the count at once, on every screen: a card
// settled, deleted, made or cleared by a scan never waits for the home screen.
let countTimer = null;
store.onBookmarksChanged(list => {
  clearTimeout(countTimer);
  countTimer = setTimeout(() => showBookmarkCount(shownBookmarks(list).length), 150);
});
function showBookmarkCount(n){
  const put = k => {
    $('bookmarkscount').textContent = String(k);
    $('bookmarksbtn').setAttribute('aria-label', `Bookmarks (${k})`);
  };
  put(n);
  const t = ++countToken;
  store.listDecks().then(ds => pgnErrorCards(ds.filter(d => !isArchived(d.id))))
    .then(errs => { if(t === countToken && errs.length) put(n + errs.length); })
    .catch(() => { /* the stored count stands */ });
}

// ONE home drawing at a time. renderHome clears its sections and then awaits
// the store before drawing into them, so two calls at once (a folder sync and an MCP call while
// the app is starting) would both clear, then both draw: every block of home twice. A second
// call waits for the first and then draws afresh.
let homeDrawing = Promise.resolve();
function renderHome(){
  homeDrawing = homeDrawing.then(renderHomeNow, renderHomeNow);
  return homeDrawing;
}
async function renderHomeNow(){
  // Archived decks are out of everything below — the totals, Today, the cards —
  // and listed in the folded "Archived" section at the foot instead.
  const allDecks = await store.listDecks();
  const decks = allDecks.filter(d => !isArchived(d.id));
  // The stored marker scan, so the analysis labels can be drawn on the first frame.
  if(tabScanCache === null) tabScanCache = await store.getTabScan();
  // Built off screen and swapped in at the end (a phone took seconds to show the decks):
  // clearing first left the list EMPTY through every await below, so each
  // redraw (the launch sync's included) blanked the cards and drew them again.
  const list = document.createDocumentFragment();
  const now = Date.now();
  const syncRec = await store.getSync();

  $('homeempty').hidden = !syncRec || allDecks.length > 0;
  // A warning about a folder nobody is watching any more is just litter: "Forget" takes
  // the problems with it. Anything else leaves the banner to the sync that set it.
  if(!syncRec){ $('homeproblems').textContent = ''; $('homeproblems').hidden = true; }

  // Losing progress silently is the worst failure this app has, so a read-only
  // folder is announced at the TOP of the screen, in warning colors — not as a
  // sentence at the tail of a sync summary. Tapping it goes straight to the fix.
  const warn = $('homewarn');
  warn.hidden = true;
  if(syncRec){
    const backend = fsync.backendFor(syncRec.ref);
    if(backend?.canWrite && !(await backend.canWrite(syncRec.ref))){
      setMsg(warn, folderGone
        ? '⚠️ Tabiya can no longer read your folder. Tap here and choose it again.'
        : '⚠️ Tabiya cannot save progress into the folder — it is ' +
        'read-only. Tap here and choose the folder again to fix it.');
      warn.hidden = false;
    }
  }

  renderProgressTrouble(syncRec ? allDecks : []);
  renderConflicts(syncRec?.conflicts || []);

  // ---- overview across every deck ----
  const histories = await store.allHistories();
  const allDays = S.mergeDays(histories.map(([, h]) => h.days));
  const daysByDeck = new Map(histories.map(([id, h]) => [id, h.days || {}]));
  let total = 0, seen = 0, due = 0;
  // Lines, summed the same way as moves: the second ring on the home screen.
  // A line is one complete path through the repertoire, and it counts as learned only
  // when every move in it has been seen — so this ring always trails the moves ring,
  // which is the honest picture of "how much of this can I actually play through".
  let linesTotal = 0, linesLearned = 0;
  let learnedUp = 0, mastered = 0, linesLearnedUp = 0, linesMastered = 0;   // the card stages
  const perDeck = [];

  for(const deck of decks){
    const progress = await store.getProgress(deck.id);
    const b = S.deckBreakdown(deck, progress, now, learnMode(deck.id));
    const lines = S.lineBreakdown(deck, progress);
    const days = daysByDeck.get(deck.id) || {};
    total += b.total; seen += b.seen; due += b.due;
    linesTotal += lines.total; linesLearned += lines.learned;
    learnedUp += b.learnedUp; mastered += b.mastered;
    linesLearnedUp += lines.learnedLines; linesMastered += lines.masteredLines;
    perDeck.push({ deck, progress, b, lines, lastPlayed: S.lastDirectDay(days),
                   analyzed: deckAnalysis(deck) });
  }

  // One pace, shared by every card below: new moves come out of one daily budget, so a
  // per-deck rate would report half the truth for a deck studied on alternate days —
  // and comparing decks is the whole point of putting the number here.
  const pace = S.newPace(allDays, now).perDay;

  // Today against the daily goal, above everything else — it is the one number that
  // answers "what should I do right now?".
  const goal = S.dailyGoal(allDays, now, settings.dailyTarget);
  const eta = S.timeToLearn(total - seen, pace, settings.dailyTarget);
  await fingerUp();
  renderDailyCard(goal, eta, S.accuracy(allDays, now, 1), allDays, decks.length > 0);

  // Lines waiting to be settled on a real keyboard — a standing button beside Statistics
  // with the number, not a banner. So it keeps its place at zero, and
  // opens a screen that says there are none, which is an answer rather than a silence.
  //
  // ⚠️ Deliberate: it says "Bookmarks" and a count and nothing else; the screen behind it
  // explains itself.
  // The two doors live in the header.
  showBookmarkCount(shownBookmarks(await store.getBookmarks()).length);
  $('bookmarksbtn').hidden = !allDecks.length;
  $('statsbtn').hidden = !allDecks.length;

  // The analysis labels ride on the same walk. A deck the stored scan does not
  // cover — a first launch, or files changed since — is labeled when the walk lands, by
  // drawing the screen again. Once per version of those files, so a deck the walk cannot
  // label never turns into a redraw loop.
  const unlabelled = perDeck.filter(x => x.analyzed === null)
    .map(x => x.deck.id + ':' + sourcesHash(x.deck.sources)).join('|');
  const rescan = unlabelled && unlabelled !== homeScanned;
  if(rescan) homeScanned = unlabelled;
  if(!tabState || rescan)
    walkForHome().then(async () => {
      if(route.screen !== 'home') return;
      if(rescan && tabState) renderHome();
      else {
        // The walk may have cleared settled bookmarks, and the count was drawn before it.
        showBookmarkCount(shownBookmarks(await store.getBookmarks()).length);
      }
    });

  // The repertoire at a glance: the two goals of the app as two bars, the deck cards' own
  // bars with global numbers. Each bar names its own
  // goal, so one never stands in for the other (a lowest-of-two figure would read 0% for 95%
  // and 0%).
  const ov = clear($('overview'));
  $('overview').hidden = !decks.length;
  if(decks.length){
    const sum = { total, mastered, learned: learnedUp - mastered, seenOnly: seen - learnedUp,
                  new: total - seen };
    const learn = el('div', 'ovsection');
    const lbl = el('div', 'cardrow');
    lbl.appendChild(el('div', 'cardlbl', 'Learning'));
    // The size of the repertoire in the heading, the four numbers under the bar (abbreviated
    // when narrow, as on the deck cards), and NO analysis here: anything about analysis
    // belongs on the Analysis page only.
    lbl.appendChild(el('div', 'ovsize', `${plural(total, 'move')} · ${plural(linesTotal, 'line')}`));
    learn.appendChild(lbl);
    const lineSum = { total: linesTotal, masteredLines: linesMastered,
                      learnedLines: linesLearnedUp, learned: linesLearned };
    homeStats = { perDeck, allDays, marks: shownBookmarks(await store.getBookmarks()),
                  sum: { moves: stageCounts(sum, lineSum, 'moves'), lines: stageCounts(sum, lineSum, 'lines') } };
    learn.appendChild(masteryBar(sum, 'big'));
    learn.appendChild(masteryLegend(sum, { short: true })).classList.add('fits');
    ov.appendChild(learn);
    // The streak and the last 10 days at the card's foot.
    ov.appendChild(streakBand(S.streak(allDays, now), S.goalDays(allDays, now, 10, settings.dailyTarget)));
    fitLegends(ov);
  }

  // ---- one tappable card per deck ----
  renderSortBar(decks.length);
  // Training sets have a section of their own above the decks, and above the decks' sort:
  // a different kind of thing, seen at a glance.
  // Off screen too, then swapped in whole (see `list` above).
  const setFrag = el('div');
  await renderSetCards(setFrag, allDecks);   // setScope skips an archived deck's lines
  if(setFrag.childElementCount)
    setFrag.prepend(el('h2', 'sectionhead', 'Custom training'));
  await fingerUp();
  const setBox = $('setlist');
  setBox.replaceChildren(...setFrag.childNodes);
  setBox.hidden = !setBox.childElementCount;
  fitLegends(setBox);

  // ONE list, whatever color a deck trains. The split into a White block and a Black
  // block is a SORT ('color'), and every other sort mixes the two freely. The color a
  // deck trains therefore has to be legible on the CARD rather than inferable from
  // which block it landed in — see sideMark and the strip down the card's edge.
  const deckFilter = readFilter('decks');
  drawFilter($('decksort'), 'decks', dynamicGroups(deckGroups(perDeck)), () => renderHome());
  const ordered = S.sortDecks(perDeck.filter(x => deckPasses(x, deckFilter)), settings.deckSort);
  if(!ordered.length && perDeck.length) list.appendChild(el('p', 'msg center', 'No deck matches the filter.'));
  // The only sort that groups is the one that sorts BY the grouping. Under any other,
  // a heading would be a lie about where the boundary is.
  const grouped = settings.deckSort === 'color';
  let headed = null;

  for(const { deck, b, lines, analyzed } of ordered){
    if(grouped && deck.color !== headed){
      headed = deck.color;
      list.appendChild(sideHeading(deck.color));
    }

    // A box, not a button: its buttons are the doors,
    // and a card that was a door too would be two doors to one screen.
    const card = el('div', 'deckcard side-' + deck.color);
    card.appendChild(sideMark(deck.color, 'sidestrip'));

    const head = el('div', 'deckhead');
    const name = el('div', 'deckname');
    name.appendChild(el('span', null, deck.opening));
    head.appendChild(name);
    // The badge in the card's middle on the desktop (elsewhere it would move with the name's
    // length); an empty slot keeps the due count on the right when there is no badge.
    head.appendChild(analyzed?.decisions ? anaChip(analyzed) : el('span', 'anachip-slot'));
    // The deck's size, not its due count (e.g. "1150 moves · 250 lines"). Due / Caught up is a
    // Filter.
    head.appendChild(el('div', 'deckdue', `${plural(b.total, 'move')} · ${plural(lines.total, 'line')}`));
    card.appendChild(head);

    // Two sections, one per goal of the app (analyzing and learning): LEARNING on
    // top and prominent (the taller bar), ANALYSIS under it, secondary, a thin bar in the
    // same color code. No badges beside the name ("Analyzed" / "2nd best 97%"): they would compete with "due".
    card.appendChild(masteryBar(b, 'big'));
    // The numbers under the bar (the deck page has no bar), and the card is no door: Train and
    // Details are. Four numbers, abbreviated when they do not fit (fitLegends).
    card.appendChild(masteryLegend(b, { short: true })).classList.add('fits');
    // ❌ No "N moves left · about 3 weeks on its own" (a simplification): the card says what is
    // seen, learned and mastered, and whether the deck is analyzed.
    // The analysis is a badge in the card's head; its detail is in the popup.

    // Train · Explore · Details, the same width; only Train is colored.
    const acts = el('div', 'deckacts three');
    const learnBtn = iconButton('decklearn', 'play', 'Train');
    learnBtn.addEventListener('click', () => go({ screen: 'drill', id: deck.id }));
    const explore = iconButton('deckexplorebtn', 'compass', 'Explore');
    explore.addEventListener('click', () => openTree(deck.id));
    const more = iconButton('deckdetails', 'details', 'Details');
    more.addEventListener('click', () => go({ screen: 'deck', id: deck.id }));
    acts.append(learnBtn, explore, more);
    card.appendChild(acts);
    list.appendChild(card);
  }
  await fingerUp();
  $('decklist').replaceChildren(list);
  fitLegends($('decklist'));
  renderArchived(allDecks.filter(d => isArchived(d.id)));
}

// ---------- archived decks ----------
// For decks no longer played but kept for an occasional surprise. Three parts: a FLAG (S.isArchived — the folder, its PGNs and its
// progress file stay where they are); a folded "Archived" section at the foot of Home, closed
// by default, each deck with Explore (to look a line up before a game) and Restore; and
// archive_deck / restore_deck for an assistant. An archived deck is not drilled and counts
// nowhere (Today, due, the bars, Train across decks, the analysis queue, the bookmark list);
// its progress and bookmarks are kept untouched, so Restore brings it back as it was (its
// reviews simply come back overdue). Archive also takes its lines out of the training sets
// (archived means archived everywhere), with a confirm only then; Restore has none.
const isArchived = id => S.isArchived(settings, id);
/** The bookmark list as the screens show it: none of an archived deck's. */
const shownBookmarks = list => list.filter(b => !isArchived(b.deckId));

/** Archives (on) or restores (off) a deck. Resolves once the settings file is written. */
async function setArchived(deckId, on){
  await saveSettings({ archived: S.withArchived(settings, deckId, on) });
  return settingsMirrored;
}

// Archived means archived everywhere, as if the training set were edited to remove the
// deck's lines. Archive takes
// the deck's lines out of every training set (after a confirm naming the sets, only when there
// are some); a set left empty is kept. Restore does not put them back.
/** The sets holding lines of this deck: [{ name, lines, empties }]. */
async function setsWithDeck(deckId){
  return S.dropDeckLines(await readSets(), deckId);     // on a copy just read: nothing written
}

/** Archive a deck: its lines out of the training sets first (the same write as editing a
 *  set), then the flag. Returns { written, sets: [{ name, lines, empties }] }. */
async function archiveDeck(deckId){
  let sets = [];
  if((await setsWithDeck(deckId)).length)
    sets = await editSets(all => S.dropDeckLines(all, deckId));
  return { written: await setArchived(deckId, true), sets };
}

/** "the training sets "A" and "B" (left empty)" — for the confirm and the messages. */
const setsText = sets => sets.map(x => `"${x.name}"` + (x.empties ? ' (it will be left empty)' : '')).join(', ');

function renderArchived(decks){
  const box = $('archived');
  box.hidden = !decks.length;
  $('archivedcount').textContent = String(decks.length);
  const list = clear($('archivedlist'));
  for(const deck of decks){
    const row = el('div', 'archrow side-' + deck.color);
    row.appendChild(sideMark(deck.color, 'sidechip'));
    const name = el('div', 'archname');
    name.appendChild(el('span', null, deck.opening));
    name.appendChild(el('span', 'archmeta', plural(deck.cards.length, 'move')));
    row.appendChild(name);
    const explore = iconButton('pill sm', 'compass', 'Explore');
    explore.addEventListener('click', () => openTree(deck.id));
    const restore = iconButton('pill sm', 'restore', 'Restore');
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      await setArchived(deck.id, false);
      await homeWithMessage(`${deck.opening} (${COLOR_LABEL[deck.color]}) is back, with its progress.`);
    });
    row.append(explore, restore);
    list.appendChild(row);
  }
}

// Decks whose progress file could not be read or saved on the last try, by name. Nothing to
// press: the answers are safe on this device and every sync tries again.
function renderProgressTrouble(decks){
  const names = what => decks.filter(d => progressTrouble.get(d.id) === what)
    .map(d => `${d.opening} (${COLOR_LABEL[d.color]})`).join(', ');
  const read = names('read'), save = names('save');
  const box = $('homeprogress');
  setMsg(box, [
    read && `⚠️ Tabiya could not read the progress saved in your folder for: ${read}.`,
    save && `⚠️ Tabiya could not save progress to your folder for: ${save}.`,
    (read || save) && 'Your answers are kept on this device, and Tabiya will try again.'
  ].filter(Boolean).join('\n'));
  box.hidden = !(read || save);
}

// Messages survive a re-render only if set after it, so callers use this.
//
// Two of them, and they are different in kind. `msg` is the foot of the
// screen and answers something you just did. `problems` is the banner at the TOP and
// interrupts you: it is what the folder holds that Tabiya could not use. Passing ''
// for either clears it, which is what a fresh sync with nothing wrong must do — a
// warning that outlives the thing it warned about is worse than none.
async function homeWithMessage(msg, problems){
  await renderHome();
  $('homemsg').textContent = msg;
  // Left exactly as it was when the caller has nothing to say about it: a tap that
  // migrated some markers knows nothing about whether a PGN still will not parse, and
  // must not clear that warning by not mentioning it. Only a sync passes this, and a
  // sync always passes it — '' included, which is how the banner goes away.
  if(problems === undefined) return;
  const box = $('homeproblems');
  setMsg(box, problems);
  box.hidden = !problems;
  scheduleTour();
}

// ================================================================
// Tips
// ================================================================
// The design: Home has a short tour, and every other screen one
// small card, shown the first time that screen opens. `tipsSeen` (screen keys) remembers
// which have been shown; `showTips` turns them all off. Both are portable settings shared
// by the phone and the desktop on purpose: the Android app is the same app, smaller, so a
// tip seen on one device is not shown again on the other.
//
// Closing a card (Done, × or Esc) marks THAT screen seen and nothing else; the card's
// "Don't show tips" switch is the one way to turn every tip off. Settings › Show tips turns
// them back on and clears `tipsSeen`, so every tip shows again.
// ❌ No "every tour seen → showTips off": the desktop's own screens (Analysis, the PGN
// editor) are never seen on the phone, so it would never come true there.
//
// The texts here are the PHONE's. The desktop replaces the ones that differ and adds its
// own screens with registerTips(), before the first sync, so no phone text ever shows there.
//
// ⚠️ Nothing runs before this session's first sync has finished: until then the folder's
// settings have not been read, and a folder that says "no tips" would show them anyway.
let tipsReady = false;

// UI names in <b> (bold, in the accent color: .tiptext b). A step whose target is not on
// screen is left out (no Analysis button on the phone, no deck yet).
const TIP_TOURS = {
  home: [
    // Lit around the two buttons themselves, not the row they sit in.
    { target: () => [...$('homego').querySelectorAll('button')], title: 'Training',
      html: '<b>Train all</b> mixes moves from all your decks. With <b>Custom training</b>, you can '
          + 'create customized sets to prepare against an opponent, to focus on a specific variation, etc.' },
    { target: () => $('statsbtn'), title: 'Learning',
      html: '<b>Learning</b> shows your progress history.' },
    { target: () => $('bookmarksbtn'), title: 'Bookmarks',
      html: '<b>Bookmarks</b> holds the positions worth a second look: the ones the desktop\'s analysis '
          + 'found and the ones you flagged while drilling. You settle them on the desktop, where Stockfish runs.' },
    { target: () => document.querySelector('#decklist .deckcard'), title: 'Your decks',
      html: 'Each card is a deck. <b>Train</b> drills only this deck, <b>Explore</b> shows its moves as a '
          + 'tree, and <b>Details</b> shows its stats, its files and the options to archive, reset or delete it.' }
  ],
  drill: [
    { target: () => $('board'), title: 'Drilling',
      html: 'Play the move from your repertoire on the board. After it, <b>Lock</b> keeps the move (so future '
          + 'analyses don\'t suggest other moves here), <b>Bookmark</b> saves the position for later, and '
          + '<b>Next</b> goes to the next position.' }
  ],
  tree: [
    // The moves and the two buttons below them, so the card sits beside both, not over them.
    { target: () => [$('treerows'), $('treeacts')], title: 'Explore',
      html: 'Your deck as a move tree. Click any move to see its position on the board. '
          + '<b>Practice this variant</b> drills the line you are on, and <b>Add to custom training</b> '
          + 'puts it in a training set.' }
  ],
  deck: [
    { target: () => $('deckstats'), title: 'Details',
      html: 'This deck\'s learning, analysis and bookmarks. Below them: its PGN files, and '
          + '<b>Archive</b>, <b>Reset progress</b> and <b>Delete</b>.' }
  ],
  history: [
    { target: () => $('historylist').firstElementChild || $('learnstats'), title: 'Learning',
      text: 'Your practice day by day.' }
  ],
  pick: [
    { target: () => $('pickbody'), title: 'Custom training',
      html: 'Pick the lines you want to drill on their own, from one deck or several. You\'ll find the set '
          + 'on Home, ready to <b>Train</b>.' }
  ],
  bookmarks: [
    { target: () => document.querySelector('#bookmarklist .bookmark'), title: 'Bookmarks',
      text: 'One card per position, grouped by deck. Open them on the desktop to settle them with Stockfish.' }
  ],
  compare: [
    { target: () => $('comparepicks').childElementCount ? $('comparepicks') : $('compareactions'), title: 'Review',
      text: 'Decide what to do: keep your move, take Stockfish\'s, add a side line, or end the line here. '
          + 'Your choice is written to the PGN and locks the move.' }
  ],
  trim: [
    { target: () => $('trimactions'), title: 'Trim',
      html: 'This line runs past your cut point. Choose the move where it should end: <b>End here</b> '
          + 'removes the moves after it from your PGN.' }
  ],
  settings: [
    { target: () => $('settingstabs'), title: 'Settings',
      text: 'Settings travel with your folder, so every device uses the same ones.' }
  ]
};

/** A shell's own tips: { screen: steps }, each replacing that screen's (or adding one).
 *  A function is given the current tours, so a shell can reuse the steps that do not change. */
export function registerTips(tours){
  Object.assign(TIP_TOURS, typeof tours === 'function' ? tours({ ...TIP_TOURS }) : tours);
}

function scheduleTour(){
  const which = route.screen;
  if(!TIP_TOURS[which]) return;
  // After the screen has settled: a sync redraw lands a moment after the first frame.
  setTimeout(() => void maybeTour(which), 350);
}

async function maybeTour(which){
  if(which !== route.screen || !TIP_TOURS[which] || !tipsReady || TIPS.running()) return;
  if(settings.showTips === false || (settings.tipsSeen || []).includes(which)) return;
  if(which === 'home' && !document.querySelector('#decklist .deckcard')) return;
  TIPS.runTour(TIP_TOURS[which], { onEnd: ({ dontShow }) => void tipClosed(which, dontShow) });
}

async function tipClosed(which, dontShow){
  if(dontShow){ await saveSettings({ showTips: false, tipsSeen: [] }); return; }
  await saveSettings({ tipsSeen: [...new Set([...(settings.tipsSeen || []), which])] });
}

// The device changing its mind — sunset on an Android that dims itself, or a laptop
// on a schedule. Nothing is saved: the stored value is still 'system'.
systemDark?.addEventListener?.('change', () => {
  if(settings.theme === 'system')
    document.documentElement.setAttribute('data-theme', resolveTheme('system'));
});

$('decksortsel').addEventListener('change', async e => {
  // Validated, because this value also arrives from the folder's settings file, which
  // another device (or a future version) may have written.
  const how = S.DECK_SORTS.includes(e.target.value) ? e.target.value : 'alpha';
  await saveSettings({ deckSort: how });
  await renderHome();
});

$('gosettings').addEventListener('click', () => go({ screen: 'settings' }));
$('homewarn').addEventListener('click', () => go({ screen: 'settings' }));
// A labeled door to the statistics: unlabeled number tiles are not read as a button.
$('statsbtn').addEventListener('click', () => go({ screen: 'history' }));

// The icons of index.html's own buttons (the label stays in the markup).
for(const [id, icon] of [['introchoose', 'folder'], ['deckexplore', 'compass'], ['deckarchive', 'archive'],
                         ['deckreset', 'reset'], ['deckdelete', 'trash'],
                         ['nagdefaults', 'reset']])
  setIconLabel($(id), icon, $(id).textContent.trim());
for(const id of ['statsclose', 'helpclose', 'commentclose']){
  $(id).classList.add('modal-x');
  $(id).innerHTML = ICONS.close;
}
for(const b of document.querySelectorAll('header.bar > button.back')){
  b.innerHTML = ICONS.back;
  b.setAttribute('aria-label', 'Back');
}

// ================================================================
// First-run intro
// ================================================================
// The picker opens from HERE, not from Settings: the only thing this screen asks is the
// only thing it needs. ⚠️ No settings are saved first — the folder's own settings have to
// win the first sync, which a local write stamped "now" would beat (the dailyTarget
// 100 → 20 trap described above LOCAL_ONLY_SETTINGS).
$('introchoose').addEventListener('click', async () => {
  const msg = $('intromsg');
  const backend = fsync.backendFor(null);
  if(!backend){ msg.textContent = 'Choosing a folder needs Android, the desktop app, '
                                 + 'or a desktop Chromium browser.'; return; }
  const btn = $('introchoose');
  try {
    btn.disabled = true;
    const { problems } = await pickAndRead(backend, msg);
    msg.textContent = '';
    route = { screen: 'home' };
    history.replaceState(route, '');
    await render(route);
    if(problems) await homeWithMessage('', problems);
  } catch(e){
    // Dismissing the picker throws AbortError, and that is not a failure.
    msg.textContent = e?.name === 'AbortError' ? ''
      : 'Could not read that folder: ' + (e.message || e);
  } finally { btn.disabled = false; }
});

// ================================================================
// Deck detail
// ================================================================
let viewing = null;      // the deck currently on the detail screen

// New moves' order is a Settings row (#learnmode), one for every deck.
async function renderDeck(id){
  const deck = await store.getDeck(id);
  if(!deck || !deck.cards.length && !deck.sources){
    // Deleted underneath us (or a stale history entry pointing at a gone deck).
    await go({ screen: 'home' }, true);
    return;
  }
  viewing = deck;

  // The deck page is only for exploring the deck, archiving, deleting or resetting it, and
  // its basic stats. Explore on top;
  // under it the deck's stats
  // (deckStatsBody: Learning as moves or lines, Analysis, Bookmarks); then Source and the
  // three actions. ❌ Not here, each in its one home: Train (Home), Analyze (the
  // Analysis page), the bookmarks button (Bookmarks, filtered by deck), New moves (Settings ›
  // Training, one order for every deck), the habit tiles (History) and Coming up.
  const title = clear($('decktitle'));
  title.appendChild(sideMark(deck.color, 'sidechip'));
  title.appendChild(el('span', null, deck.opening));
  $('deckmsg').textContent = '';

  // Archived: not trained until restored; Explore stays open for a look before a game.
  // An archived deck's screen is its figures and Restore, nothing else — the class
  // hides every other action in CSS (#deck.archived).
  const archived = isArchived(id);
  $('deck').classList.toggle('archived', archived);
  $('decknote').hidden = !archived;
  $('decknote').textContent = archived ? 'Archived: not trained, not counted, read-only.' : '';
  setIconLabel($('deckarchive'), archived ? 'restore' : 'archive', archived ? 'Restore' : 'Archive');
  $('deckarchive').title = archived ? 'Back on the home list and in training, with its progress.'
    : 'Out of training and off the home list. Its files and progress are kept.';

  // The map is derived, not stored, and walking the 40-file Sicilian takes a fifth of
  // a second. Doing it now, while this screen is being read, is what makes Explore
  // open at once instead of pausing.
  warmTree(id);

  if(tabScanCache === null) tabScanCache = await store.getTabScan();
  const progress = await store.getProgress(id);
  const now = Date.now();
  const one = { deck, progress, b: S.deckBreakdown(deck, progress, now, learnMode(id)),
                lines: S.lineBreakdown(deck, progress), analyzed: deckAnalysis(deck) };
  // Archived: nothing "to review" (its bookmarks are kept, not shown).
  const marks = archived ? [] : [...BM.inDeck(await store.getBookmarks(), id), ...await pgnErrorCards([deck])];
  const draw = () => {
    const box = el('div', 'statblock deckstatsbox');
    box.append(...deckStatsBody(one, marks, draw));
    clear($('deckstats')).appendChild(box);
    appendSource(deck);
  };
  draw();

  // The analysis labels need the marker scan of the deck's current files: when it does not
  // cover them yet, one walk, then the stats again — once per version of the files.
  const hash = sourcesHash(deck.sources);
  if(!validScan(deck) && deckStatusScanned.get(id) !== hash){
    deckStatusScanned.set(id, hash);
    refreshTabState().then(() => {
      if(route.screen === 'deck' && viewing?.id === id && validScan(deck)){
        one.analyzed = deckAnalysis(deck);
        draw();
      }
    });
  }
}
const deckStatusScanned = new Map();      // deckId -> the sourcesHash a walk was started for

function appendSource(deck){
  const src = el('div', 'statblock');
  src.appendChild(el('h3', null, 'Source'));
  src.appendChild(el('div', 'msg',
    `Synced from ${deck.folderPath || 'your folder'}/ — ${plural(deck.sources?.length || 0, 'PGN file')}. ` +
    'Changes in the folder are picked up whenever you open or return to Tabiya.'));
  // ⚠️ Files that could not be read and moves that could not be played are listed on
  // the Bookmarks list, as PGN errors cards with the other
  // slips (one home). One line here says they are there.
  const errs = lintedDeck(deck);
  if(errs.length)
    src.appendChild(elIcons('div', 'warntext',
      `⚠️ ${plural(errs.length, 'file')} with PGN errors: see this deck's bookmarks.`));
  $('deckstats').appendChild(src);
}

$('deckback').addEventListener('click', goBack);
$('deckexplore').addEventListener('click', () => openTree(viewing.id));

// ❌ No whole-deck actions from a shell on the deck page: analyzing is the Analysis page's job.

// A whole SCREEN from a shell, for the desktop's Analysis page (a whole page, like
// Bookmarks, rather than a dialog). The shell
// puts a <section id> inside #app and hands over its draw function; from then on it is
// a screen like any other — a history entry, so ← / Esc / the mouse's back button leave
// it the way they leave Bookmarks — and navigate({ screen: id }) opens it. Nothing
// registers one on Android, so the map stays empty there.
export function registerScreen(id, renderFn){
  if(SCREENS.includes(id) || !document.getElementById(id)){
    console.error(`registerScreen: "${id}" is already a screen, or has no <section> yet.`);
    return;
  }
  SCREENS.push(id);
  extraScreens.set(id, renderFn);
}
/** Which screen is showing — for a shell that redraws its own screen in place. */
export const currentScreen = () => route.screen;
/** The whole route: which deck a scoped bookmarks list is showing. A copy. */
export const currentRoute = () => ({ ...route });
/** The screen showing, drawn again from its route (e.g. Analyze after its prepared
 *  analysis was deleted, so it searches live). */
export const redrawScreen = () => render(route);

// Marks a shell adds to each bookmark card's heading. `fn(b, deckRec)` returns an
// element or null, synchronously: the list is drawn in one pass.
const bookmarkBadgeHooks = [];
export function registerBookmarkBadge(fn){ bookmarkBadgeHooks.push(fn); }


/** For a shell action that cannot run yet: say why, where the user is looking. */
export function sayEngineMissing(where = null){
  setMsg(where || $('deckmsg'), '⚠️ ' + ENGINE_MISSING);
}

/** The same line, for whatever else a shell action has to report. It exists so a shell
 *  does not reach into #deckmsg by hand: which element carries the deck screen's
 *  messages is this file's business, and a second writer of it is how the two get out
 *  of step. */
export function sayOnDeck(text){
  $('deckmsg').textContent = text;
}

/** Draw the deck screen again, for a shell action that has changed what it says — a
 *  batch of markers written, a handful of bookmarks made. The counts on that screen come
 *  from the deck record and the bookmark list, and an action that changes either leaves
 *  the screen behind it telling the old story. `renderDeck` itself is not exported:
 *  this is the seam, and it takes an id rather than a record so a caller cannot hand
 *  back the stale object it was holding. */
export async function refreshDeckScreen(id){
  await renderDeck(id);
}

// The same seam for Settings → Engine, and it exists for one row: WHICH Stockfish.
// Only the desktop can answer that — the phone has exactly one, bundled, and a picker
// there would be a control with nothing to pick — so the question is asked where it can
// be answered and does not exist where it cannot.
//
// It renders ABOVE the depth row deliberately: which engine you are using decides what
// the depths below it are worth, so it reads in that order.
//
// spec = { id, render(host, { refresh }) }. render() is called on every visit to
// Settings, with the host emptied first, so a shell draws from its own state and never
// has to be told the screen was reopened. `refresh` redraws the whole screen, which a
// shell needs when its choice changes something ELSE on it — picking a different engine
// changes which search depths are on offer, and a stale list under a new engine is a
// menu offering something that will not happen.
const extraEngineRows = [];

// Three states, not two, and every engine control in the app reads them the same way:
//
//   hasEngine()      an engine is registered and can be asked something.
//   engineOffered()  this SHELL can have one — it contributes an engine row. The desktop
//                    does; the phone never will.
//
// So the phone hides engine controls outright (a switch over nothing is worse than
// silence), while the desktop with no binary configured shows them GRAYED with a note
// saying how to add one.
export const engineOffered = () => E.hasEngine() || extraEngineRows.length > 0;

// Users do not know the app's history, they want to know how it works: what is missing and
// where to fix it, nothing more.
export const ENGINE_MISSING = 'Stockfish is not set up: do it in Settings.';

export function registerEngineRow(spec){
  extraEngineRows.push(spec);
}

function renderEngineExtras(){
  const host = clear($('engineextra'));
  for(const r of extraEngineRows){
    const box = el('div');
    box.id = r.id;
    host.appendChild(box);
    try { r.render(box, { refresh: () => { void renderSettings(); } }); }
    catch(e){ box.appendChild(el('p', 'hint', 'Engine settings failed: ' + (e.message || e))); }
  }
}

// ---------------------------------------------------------------
// Writing validations into the PGNs
// ---------------------------------------------------------------
// The exact twin of writeOmitMarkers, for [%tab ok …]. queries are okEdits() queries:
// { fenKey, san, marker }.
//
// The user's own Lock button calls it too (lockFromFiles), with the number the files
// hold or none: the user always decides. Otherwise the compare screen's "keep", through
// okQueryFor. (Not from the bookmarks LIST: validating a line without having seen it makes
// no sense.) The reason for the
// narrowness: a drill stamping its own depth-14 opinion into the files
// would fill the repertoire with weak validations and defeat the entire point of the
// marker. A verdict is written where a search was watched, or by the desktop
// mass-analysis, and nowhere else. It goes through applyPgnEdits like every other write:
// verified per file, rolled back as a set if any file fails.
export async function writeOkMarkers(deckRec, queries, onProgress){
  const fileEdits = [];
  let places = 0, replaced = 0, kept = 0;
  const srcs = deckRec.sources || [];
  let scanned = 0;
  for(const src of srcs){
    const r = PW.okEdits(src.text, queries);
    kept += r.kept;
    if(r.edits.length){
      fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
      places += r.hits; replaced += r.replaced;
    }
    onProgress?.({ phase: 'scan', done: ++scanned, total: srcs.length });
    await yieldToUI();
  }
  if(!fileEdits.length) return { deck: deckRec, places: 0, replaced: 0, kept, files: 0, rels: [] };
  const updated = await applyPgnEdits(deckRec, fileEdits, verifyMarkerWrite(deckRec, null),
    (done, total) => onProgress?.({ phase: 'write', done, total }));
  return { deck: updated, places, replaced, kept, files: fileEdits.length,
           rels: fileEdits.map(f => f.rel) };
}

// ---------------------------------------------------------------
// Writing measurements into the PGNs
// ---------------------------------------------------------------
// The same twin again, for [%tab e …]. Unlike writeOkMarkers this one IS called by the
// app — that is the point of it — but only by a shell that has opted in below.
//
// ⚠️ Computed INSIDE the write lock, from the deck as stored at that moment: the
// desktop's analysis calls this in the background, and edits computed from a copy taken
// before one of the user's own writes would put the old text back over it.
// `background: true` keeps the write out of Undo's reach (see applyPgnEditsNow).
export function writeEvalMarkers(deckRec, queries, { background = false } = {}){
  return withPgnLock(async () => {
    const cur = (await store.getDeck(deckRec.id)) || deckRec;
    const fileEdits = [];
    let places = 0, replaced = 0, kept = 0;
    const met = new Set();
    for(const src of cur.sources || []){
      const r = PW.evalEdits(src.text, queries);
      kept += r.kept;
      for(const qi of r.found || []) met.add(qi);
      if(r.edits.length){
        fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
        places += r.hits; replaced += r.replaced;
      }
      await yieldToUI();
    }
    // A result whose move is in no file (e.g. a glued "15.Qxf4*"): kept as a
    // "not saved" line on that file's PGN errors card instead of vanishing.
    const missed = queries.filter((q, i) => !met.has(i));
    await noteUnsaved(cur, missed, queries.filter((q, i) => met.has(i)));
    if(!fileEdits.length) return { deck: cur, places: 0, replaced: 0, kept, files: 0, missed };
    const updated = await applyPgnEditsNow(cur, fileEdits, verifyMarkerWrite(cur, null),
                                           undefined, { background });
    return { deck: updated, places, replaced, kept, files: fileEdits.length, missed };
  });
}

// ---------------------------------------------------------------
// PGN errors
// ---------------------------------------------------------------
// One card per FILE with something wrong in it, in the Bookmarks list: the cheap lint of
// its text, what the deck build could not read or play, and the results an analysis could
// not save there. Not stored with the bookmarks: worked out from the deck records each
// time, so the card goes the moment the file is right — no removal to remember, no sync.
// On the desktop the card opens the PGN editor (registerPgnEditor); the phone only lists it.
async function noteUnsaved(deckRec, missed, met){
  if(!missed.length && !met.length) return;
  const all = await store.getUnsaved();
  let list = all[deckRec.id] || [];
  const before = list.length;
  const keyOf = x => x.fenKey + '|' + x.san;
  const metKeys = new Set(met.map(keyOf));
  list = list.filter(x => !metKeys.has(keyOf(x)));
  const have = new Set(list.map(keyOf));
  const byTag = new Map((deckRec.sources || []).map(s => [fileLabel(s.path), s.path]));
  const when = new Date().toISOString();
  for(const q of missed){
    if(have.has(keyOf(q))) continue;
    have.add(keyOf(q));
    const card = (deckRec.cards || []).find(c => c.key === q.fenKey);
    const paths = [...new Set((card?.tags || []).map(t => byTag.get(t)).filter(Boolean))];
    list.push({ fenKey: q.fenKey, san: q.san, when, paths,
                label: card ? numberedSan(card.fen, q.san) : q.san });
  }
  if(list.length === before && !missed.length) return;
  if(list.length) all[deckRec.id] = list; else delete all[deckRec.id];
  await store.putUnsaved(all);
}

// The lint of a deck, kept until its record changes: the home count asks on every draw.
const lintCache = new Map();          // deckId -> { stamp, files }
function lintedDeck(d){
  const stamp = `${d.updated}|${(d.sources || []).length}|${(d.problems || []).length}`;
  const hit = lintCache.get(d.id);
  if(hit && hit.stamp === stamp) return hit.files;
  const files = deckPgnErrors(d);
  lintCache.set(d.id, { stamp, files });
  return files;
}

/** The PGN errors cards of these decks: [{ id, kind: 'pgnerror', deckId, opening, color,
 *  path, count, first, unsaved: [label] }]. Archived decks are the caller's business. */
export async function pgnErrorCards(decks){
  const unsaved = await store.getUnsaved();
  const out = [];
  for(const d of decks){
    const files = new Map(lintedDeck(d).map(f => [f.path, { ...f, unsaved: [] }]));
    for(const u of unsaved[d.id] || []){
      for(const path of u.paths.length ? u.paths : ['']){
        if(!files.has(path)) files.set(path, { path, count: 0, first: null, unsaved: [] });
        files.get(path).unsaved.push(u.label);
      }
    }
    for(const f of files.values()){
      const count = f.count + f.unsaved.length;
      out.push({ id: `${d.id}|pgnerror:${f.path}`, kind: 'pgnerror', deckId: d.id,
                 opening: d.opening, color: d.color, path: f.path, count,
                 first: f.first || `${f.unsaved.join(', ')}: an analysis could not save ${f.unsaved.length === 1 ? 'its result' : 'their results'} in this file`,
                 unsaved: f.unsaved, repertoire: [], places: [], added: d.updated || '' });
    }
  }
  return out;
}

/** After the user saved a file in the editor: its "not saved" lines start again from the next run. */
export async function clearUnsaved(deckId, path){
  const all = await store.getUnsaved();
  if(!all[deckId]) return;
  all[deckId] = all[deckId].filter(u => !u.paths.includes(path) && !(path === '' && !u.paths.length));
  if(!all[deckId].length) delete all[deckId];
  await store.putUnsaved(all);
}

// The desktop's editor. Nothing registers one on the phone, so the card has no button there.
let pgnEditor = null;
export function registerPgnEditor(fn){ pgnEditor = fn; }

// ⚠️ WHICH SHELL'S NUMBERS ARE WORTH KEEPING: one point of truth, and it is the desktop.
// A phone at depth 14 and a desktop at depth 20 disagree by half a pawn and both are
// correct; recording both would put that confusion into the files themselves,
// permanently and in every synced copy.
//
// So this is opt-in and the DESKTOP opts in. Nothing on Android or the web calls it, so
// the phone reads measurements and never writes one — which is the whole arrangement in
// a single flag.
let recordEvals = false;
// ---------------------------------------------------------------
// The MCP server's write seam — desktop only
// ---------------------------------------------------------------
// Read AND write: an MCP server that can only read leaves the work to the user. What keeps
// that safe is that an assistant's change goes down EXACTLY the
// path a tap does: applyPgnEdits (write, read back, verify, roll back all-or-nothing, set
// the undo) — never a raw file write. So this is not a second write path; it is the same
// one without the dialogs and the screen messages, which belong to a person at the board.
//
// The CALLER (app/desktop/mcp.js) plans the edits with the same pure builders in
// pgnwrite.js the screens use. Nothing on Android or the web calls this.
//
// verify: 'marker' — the drilled cards must be exactly what they were (comments, omissions)
//         'parses' — the tree may grow or shrink, but every file must parse and gain no
//                    illegal move (extending a stub, replacing a move)
// ⚠️ An unknown verify is REFUSED rather than defaulted: a write with the wrong verifier
// is one that could quietly lose cards.
function redrawAfterShellWrite(){
  // Only screens that list things. A drill or the compare board keep their state;
  // the deck record under them is already the new one (applyPgnEdits swaps it in).
  if(['home', 'deck', 'bookmarks', 'settings'].includes(route.screen))
    return render(route);
}

export const shellWrites = {
  async apply(deckId, fileEdits, { verify, mustContain = null } = {}){
    if(verify !== 'marker' && verify !== 'parses') throw new Error('unknown verify: ' + verify);
    const target = await store.getDeck(deckId);
    if(!target) throw new Error('No deck ' + deckId + '.');
    const v = verify === 'parses' ? verifyParses(target, mustContain)
                                  : verifyMarkerWrite(target, mustContain);
    const updated = await applyPgnEdits(target, fileEdits, v);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    await refreshTabState();
    await redrawAfterShellWrite();
    return updated;
  },
  // The desktop's PGN editor: the user's own text, saved as typed — the one write
  // that is not planned by a builder here. Not verified against the parser: the user saw
  // every error marked before pressing Save, and a half-fixed file must still be savable. The
  // usual temp file, read-back and Undo all apply. Its "not saved" lines start again.
  async saveFile(deckId, rel, text){
    const target = await store.getDeck(deckId);
    if(!target) throw new Error('No deck ' + deckId + '.');
    if(!(target.sources || []).some(s => s.path === rel)) throw new Error(`${rel} is not in ${deckId}.`);
    const updated = await applyPgnEdits(target, [{ rel, newText: text }], () => () => null);
    await clearUnsaved(deckId, rel);
    lintCache.delete(deckId);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    await refreshTabState();
    return updated;
  },
  computeReplace: (deckRec, opts) => computeReplace(deckRec, opts),
  // The MCP's replacements lock the move put in (no search: what the files hold).
  lockReplaced: (deckRec, planned, fenKey, san) => {
    const okq = okFromFiles(deckRec, fenKey, san);
    return { places: layerLock(deckRec, planned, okq), depth: okq?.depth || null, already: !okq };
  },
  // Side lines, for the MCP.
  raiseSideLines: ids => raiseSideLines(ids),
  // A NEW PGN file in a deck's folder, for the MCP only: every player splits a repertoire differently (one big PGN, a file per sub-variation…), so
  // there is no button; the user tells their assistant how. Never overwrites: a path that
  // exists is refused. `rel` is relative to the deck's folder, like every source path.
  async createFile(deckId, rel, text){
    const target = await store.getDeck(deckId);
    if(!target) throw new Error('No deck ' + deckId + '.');
    assertNotArchived(target);
    if((target.sources || []).some(s => s.path === rel)) throw new Error(`${rel} already exists in ${deckId}.`);
    const t = await writableTarget();
    if(!t) throw new Error('The folder is not writable.');
    const path = PF.rootPath(target, rel);
    let exists = false;
    // A backend answers null for "not there" (folder.js); some throw. Either is free.
    try { exists = (await t.backend.readFile(t.ref, path)) != null; } catch { /* free */ }
    if(exists) throw new Error(`${path} already exists.`);
    await t.backend.writeFile(t.ref, path, text);
    if((await t.backend.readFile(t.ref, path)) !== text) throw new Error(`${path} did not read back as written.`);
    await runSync();
    lastScanAt = Date.now();
    await refreshTabState();
    await redrawAfterShellWrite();
    const updated = await store.getDeck(deckId);
    return { path, positionsNow: updated?.cards?.length ?? null };
  },
  async settleSideline(deckId, q){
    const target = await store.getDeck(deckId);
    if(!target) throw new Error('No deck ' + deckId + '.');
    const r = await settleSidelineFiles(target, q);
    await refreshTabState();
    await redrawAfterShellWrite();
    return { files: r.files, positionsNow: r.updated.cards.length };
  },
  // Before an MCP call: the files as they are NOW, not as the cache last saw them.
  // Answered from the IndexedDB copy before the launch sync, a call misses a file another
  // process just edited, and a WRITE planned from that stale copy would put the old text
  // back over an edit made outside Tabiya. So: wait
  // for the launch sync, then read the folder again unless that was done moments ago. A
  // read leaves a drill alone (as pollFolder does); a write never skips it.
  async freshen({ write = false } = {}){
    try { await launchSync; } catch { /* reported on the home screen */ }
    // A write always reads the folder: an edit made a second ago is exactly what it must not undo.
    if(!write && Date.now() - lastScanAt < 1000) return;
    if(!write && !['home', 'deck', 'bookmarks', 'settings'].includes(route.screen)) return;
    if(!(await store.getSync())) return;
    for(let i = 0; resumeScanning && i < 100; i++) await new Promise(r => setTimeout(r, 100));
    resumeScanning = true;
    try {
      const { changed } = await runSync();
      lastScanAt = Date.now();
      if(changed) await redrawAfterShellWrite();
    } catch { /* the call goes on with what the cache holds */ }
    finally { resumeScanning = false; }
  },
  // Trim's two writes (for the MCP): 'cut' ends the line on the move, 'delete' takes
  // the move and its line out — at every place, as the Trim screen does, and a file left
  // with nothing of its own goes to .trash in the same Undo. No bookmark is involved.
  async trim(deckId, kind, q){
    const target = await store.getDeck(deckId);
    if(!target) throw new Error('No deck ' + deckId + '.');
    // A cut writes [%tab end] as the Trim screen does, unless the call says end: false.
    const plan = trimPlan(target, kind === 'cut' ? PW.cutAfterEdits
      : q.promote ? PW.deletePromotingEdits : PW.deleteMoveEdits,
      kind === 'cut' ? { ...q, end: q.end !== false } : q);
    const out = { places: plan.places, discarded: plan.discarded, skipped: plan.skipped,
                  alternatives: plan.alternatives,
                  files: plan.fileEdits.map(f => f.rel), trashed: [] };
    if(!plan.places) return out;
    PF.setLastOp(null);
    await applyPgnEdits(target, plan.fileEdits, verifyParsesEach(target));
    const op = PF.lastOp;
    if(plan.redundant.length){
      try {
        const trashed = await trashFiles(target, plan.redundant.map(rel =>
          ({ rel, text: target.sources.find(s => s.path === rel)?.text ?? '',
            expect: plan.fileEdits.find(e => e.rel === rel)?.newText })));
        PF.setLastOp(op ? { ...op, trashed } : op);
        await runSync();
        out.trashed = trashed.map(t => t.from);
      } catch(e){ out.trashError = e.message || String(e); out.redundant = plan.redundant; }
    }
    const updated = await store.getDeck(deckId);
    if(deck?.id === deckId && updated) refreshSessionMarks(updated);
    await refreshTabState();
    await redrawAfterShellWrite();
    return out;
  },
  // Archived decks, for the MCP: the ids, and archive (on) / restore (off).
  // `written` is false when the folder could not take the settings file (read-only).
  archived: () => S.archivedIds(settings),
  // Archive also takes the deck's lines out of the training sets: `sets` names them.
  async archive(deckId, on){
    const r = on ? await archiveDeck(deckId) : { written: await setArchived(deckId, false), sets: [] };
    await redrawAfterShellWrite();
    return r;
  },
  // Training sets, for the MCP tools.
  async listSets(){
    const decks = await store.listDecks();
    return (await readSets()).map(set => {
      const { scope, missing } = setScope(set, decks);
      return { name: set.name, mode: set.mode,
        lines: set.lines.map((l, i) => ({ deck: l.deck, moves: lineText(l.moves), sans: l.moves, found: !missing.includes(i) })),
        moves: Object.fromEntries([...scope].map(([id, keys]) => [id, keys.size])) };
    });
  },
  async saveSet(v){ const r = await saveSet(v); await redrawAfterShellWrite(); return r; },
  async addToSet(name, line){ const r = await addLineToSet(name, line); await redrawAfterShellWrite(); return r; },
  async removeSet(name){ const v = await removeSet(name); await redrawAfterShellWrite(); return v; },
  placesFor: (deckRec, fenKey, sans) => placesFor(deckRec, fenKey, sans),
  async saveBookmark(bm){
    assertNotArchived(await store.getDeck(bm.deckId));
    bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, bm));
    await exportBookmarks(bookmarkList);
    await redrawAfterShellWrite();
  },
  async removeBookmark(id){
    await unbookmarkQuiet(id);
    await redrawAfterShellWrite();
  },
  /** What undo would take back: { deckId, files: [{ rel }] }, or null. */
  lastOp: () => PF.lastOp ? { deckId: PF.lastOp.deckId, files: PF.lastOp.files.map(f => ({ rel: f.rel })) } : null,
  async undo(){
    const u = await undoLastPgnOp();
    await redrawAfterShellWrite();
    return u;
  }
};

export function enableEvalRecording(){ recordEvals = true; }

// Measurements from the card just answered, queued for the end of the session.
//
// ⚠️ NOT written here, because writing to PGNs must feel instant (no delays). A write is a temp file, a read-back, a parse-verify, an atomic swap and a
// second read-back — per file, and it rebuilds the deck afterwards. Doing that between
// two cards would put all of it in the gap where you are reading the answer, and
// replacing the deck object mid-session while the queue holds cards from the old one is
// how a session starts pointing at positions that no longer exist. One flush per deck,
// when the drill is over, costs the same disk work and none of the waiting.
// deckId -> Map(`fenKey|san` -> query), deduped by construction. Per deck: a
// session across decks measures positions of several, and each deck's files get their own.
let pendingEvals = new Map();

function queueEvals(deckId, fenKey, moves){
  if(!recordEvals) return;
  if(!pendingEvals.has(deckId)) pendingEvals.set(deckId, new Map());
  const into = pendingEvals.get(deckId);
  for(const { san, evalText, depth, engine, best, alt } of moves){
    if(!san || !evalText) continue;
    into.set(`${fenKey}|${san}`,
      { fenKey, san, engine, depth,
        marker: PW.formatEvalMarker(evalText, depth, engine, best, alt) });
  }
}

// Everything the session measured, in one write. Never throws at the caller: a failed
// eval write must not stop you leaving a drill, and the numbers are recomputable —
// which is exactly why they are the one thing in this app allowed to be lost.
export async function flushEvals(){
  const jobs = [...pendingEvals];
  pendingEvals = new Map();
  let last = null;
  for(const [deckId, byKey] of jobs){
    const queries = [...byKey.values()];
    if(!queries.length) continue;
    try {
      const target = await store.getDeck(deckId);
      if(target) last = await writeEvalMarkers(target, queries);
    } catch(e){
      console.warn('eval markers not written:', e.message || e);
    }
  }
  return last;
}

// Reset lives here, next to Delete — the two destructive actions together, on the
// screen you are on when you decide to do one, rather than in the drill toolbar.
$('deckreset').addEventListener('click', async () => {
  const deck = viewing;
  if(!await askConfirm(`Erase all scheduling progress for "${deck.opening}" (${COLOR_LABEL[deck.color]})?\n\n` +
      'Every move goes back to unseen and the deck starts over. Your review history — ' +
      'streak, accuracy, days studied — is kept.', { ok: 'Erase progress', danger: true })) return;
  // With the time it was done, which travels in the deck's file: without it the next merge
  // would bring every card back from the folder, or from another device.
  await progressTurn(async () => {
    const hist = await store.getHistory(deck.id);
    await store.putHistory(deck.id, { ...hist, erased: new Date().toISOString() });
    await store.putProgress(deck.id, {});
  });
  await flushFolderSave(deck.id);
  await renderDeck(deck.id);
  $('deckmsg').textContent = 'Progress erased — every move is unseen again.';
});

// Archive / Restore. A confirm only when training sets would lose lines.
$('deckarchive').addEventListener('click', async () => {
  const deck = viewing, on = !isArchived(deck.id);
  // A confirm only when training sets lose lines — the one part Restore does not undo.
  const affected = on ? await setsWithDeck(deck.id) : [];
  if(affected.length && !await askConfirm(`Archive "${deck.opening}" (${COLOR_LABEL[deck.color]})?\n\n` +
      `Its lines will also be removed from the training ${affected.length === 1 ? 'set' : 'sets'}: ` +
      `${setsText(affected)}. Restore does not put them back.`, { ok: 'Archive' })) return;
  $('deckarchive').disabled = true;
  try {
    if(on) await archiveDeck(deck.id); else await setArchived(deck.id, false);
    if(on){
      // Before going: home does not clear its message, and goHome lands asynchronously.
      $('homemsg').textContent = `${deck.opening} (${COLOR_LABEL[deck.color]}) is archived: `
        + 'it is under "Archived" at the foot of this screen.'
        + (affected.length ? ` Its lines left the training ${affected.length === 1 ? 'set' : 'sets'} ${affected.map(x => `"${x.name}"`).join(', ')}.` : '');
      goHome();
    } else {
      await renderDeck(deck.id);
      $('deckmsg').textContent = 'Restored: it is back on the home list and in training.';
    }
  } finally { $('deckarchive').disabled = false; }
});

$('deckdelete').addEventListener('click', async () => {
  const deck = viewing;
  if(!await askConfirm(`Delete "${deck.opening}" (${COLOR_LABEL[deck.color]}) and all its progress?\n\n` +
      'It is synced from your PGN folder, so it will come back next time you sync ' +
      'unless you remove it from the folder too.', { ok: 'Delete', danger: true })) return;
  await store.deleteDeck(deck.id);
  await forgetDeckFingerprint(deck.id);
  goBack();
});

// ================================================================
// Review history
// ================================================================
async function renderHistory(id){
  let days, filtered = false;
  // The page's top half is the whole repertoire's; a deck's own history has none.
  $('learnstats').hidden = !!id;
  $('historyhead').hidden = !!id;
  if(id){
    clear($('learnstats'));
    const deck = await store.getDeck(id);
    $('historytitle').textContent = deck ? deck.opening : 'Learning';
    days = (await store.getHistory(id)).days || {};
  } else await renderLearnStats();

  const now = Date.now();
  // The window is chosen and sticky. It governs the totals AND the
  // list: two ranges on one screen would mean the boxes and the rows below them were
  // answering about different fortnights, with nothing saying so.
  const sel = $('historyrangesel');
  sel.value = S.HISTORY_RANGES.includes(String(settings.historyRange))
    ? String(settings.historyRange) : '30';
  const span = S.historySpan(sel.value);
  if(!id){
    // Filter and Search, like Decks and Bookmarks: by color and by
    // deck (the decks with reviews in the window, with how many), and a word of the opening's
    // name. The totals and the days below are those of the decks left in.
    $('historytitle').textContent = 'Learning';
    const histories = await store.allHistories();
    const decksById = new Map((await store.listDecks()).map(d => [d.id, d]));
    const studied = histories.map(([did, h]) => ({ deck: decksById.get(did), days: h.days || {} }))
      .filter(x => x.deck)
      .map(x => ({ ...x, n: S.recentDays(x.days, now, span).reduce((k, r) => k + r.n, 0) }))
      .filter(x => x.n > 0);
    const f = readFilter('history');
    const deckItems = [...studied]
      .sort((a, b) => (a.deck.color === b.deck.color ? 0 : a.deck.color === 'w' ? -1 : 1) || a.deck.opening.localeCompare(b.deck.opening))
      .map(x => ({ id: 'deck:' + x.deck.id, label: `${x.deck.opening} (${COLOR_LABEL[x.deck.color]})`, n: x.n }));
    drawFilter($('historyrange'), 'history', dynamicGroups([
      { title: 'Color', items: COLOR_FILTER.items.map(it => ({ ...it, n: studied.filter(x => x.deck.color === it.id).reduce((k, x) => k + x.n, 0) })) },
      { title: 'Deck', items: deckItems }
    ]), () => renderHistory(route.id));
    const kept = studied.filter(x => !f.off.has(x.deck.color) && !f.off.has('deck:' + x.deck.id)
                                     && (!f.q || hasWord(x.deck.opening, f.q)));
    days = S.mergeDays(kept.map(x => x.days));
    filtered = kept.length < studied.length;
  }
  const rows = S.recentDays(days, now, span);
  $('historyempty').hidden = rows.length > 0;
  $('historyempty').textContent = filtered ? 'No day matches the filter.'
    : 'No reviews yet. The days you study will show up here.';

  // ---- totals over the window ----
  const sums = rows.reduce((a, r) => ({
    n: a.n + r.n, ok: a.ok + r.ok, new: a.new + r.new, lines: a.lines + r.lines
  }), { n: 0, ok: 0, new: 0, lines: 0 });
  const summary = clear($('historysummary'));
  // No "60d" suffix: the selector directly above says which window it is, and
  // a label that repeats the control is a label that can disagree with it.
  summary.appendChild(tile(sums.n, 'reviews'));
  summary.appendChild(tile(sums.n ? Math.round(sums.ok / sums.n * 100) + '%' : '—', 'accuracy'));
  summary.appendChild(tile(sums.new, 'new moves', 'ok'));
  summary.appendChild(tile(sums.lines, 'lines done', 'accent'));

  // ---- one row per studied day, newest first ----
  const list = clear($('historylist'));
  const todayKey = S.dayKey(now), yesterdayKey = S.dayKey(S.addDays(now, -1));
  for(const r of rows){
    const row = el('div', 'historyrow');
    const label = r.key === todayKey ? 'Today'
                : r.key === yesterdayKey ? 'Yesterday'
                : r.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    row.appendChild(el('div', 'hr-date', label));

    const stats = el('div', 'hr-stats');
    stats.appendChild(el('span', 'hr-n', plural(r.n, 'review')));
    stats.appendChild(el('span', 'hr-acc', r.n ? Math.round(r.ok / r.n * 100) + '%' : ''));
    if(r.new) stats.appendChild(el('span', 'hr-new', `+${plural(r.new, 'new move')}`));
    if(r.lines) stats.appendChild(el('span', 'hr-lines', `${plural(r.lines, 'line')} ✓`));
    row.appendChild(stats);
    evenRows(stats);              // 2+2 on a phone, not "13 lines ✓" alone
    list.appendChild(row);
  }
}

$('historyback').addEventListener('click', goBack);

// Validated on the way in, like every other sticky choice: the value also arrives from
// the folder's settings file, which another device or a later version may have written.
$('historyrangesel').addEventListener('change', async e => {
  const v = S.HISTORY_RANGES.includes(e.target.value) ? e.target.value : '30';
  await saveSettings({ historyRange: v });
  await renderHistory(route.id);
});

// ================================================================
// Drill
// ================================================================
// NB: never name a module-level binding `history` here — it would shadow
// window.history and silently break the router (and with it the back gesture).
let deckId, deck, progress, deckHistory, queue = [], current, cg, chess, colorWord, solved;
// A session across decks (see startMixSession): the route id that asks for one, and
// its per-deck contexts — { ctx: Map(deckId -> context), others: days }, null otherwise.
export const MIX_ID = '*';
let mix = null;
let thisDevice = '';           // store.deviceId(), read at launch: each device counts its own answers
let sessionDone = 0, sessionTotal = 0;
let answerShapes = [];        // the arrows currently explaining the answer
let replaying = false;        // a "last move" replay is running; the board is out of play
let prevTimer = 0;            // the hold before the replayed move starts
let pendingReplay = null;     // finishes that hold early when the board is touched
let evalToken = 0;            // invalidates in-flight engine verdicts on card change
let adoptable = null;         // the disagreement the Bookmark button acts on
let bookmarkList = [];        // held for the session so every card can be checked without a round trip
let lastVerdict = null;       // the analysis on screen, so a mark can redraw it in place
// posKey -> { san, eval, depth, engine }: the [%tab ok …] validations in this deck's
// files. A move checked by a stronger engine, or by the same one deeper, is not
// something the phone's depth-14 opinion gets to argue with. Filled by readDecisions.
let sessionOks = new Map();
// The measurements the FILES carry, keyed `fenKey|san`. Same source as sessionOks and
// filled in the same walk — what differs is that an `ok` is one per position (the
// verdict on the move that was checked) while an `e` is one per MOVE, because two moves
// from one position have two different numbers.
let sessionEvals = new Map();
// "Practice this variant" from the explore screen: the card keys under one node, or
// null for the whole deck. Held for the session, because buildQueue() refills mid-drill.
let sessionScope = null;
let sessionSeen = new Set();  // answered since this session started
// Line mode only: Map(cardKey -> { step, of, line }), so the prompt can say where in
// the walk you are. Null in position mode, and rebuilt with the queue on every refill.
let lineMarks = null;
// Today's answers from every OTHER deck, for the goal ring in the drill header. The
// daily goal is ONE budget shared by the whole repertoire (see renderDailyCard), so a
// ring fed by this deck alone would disagree with the home screen. Nothing outside this
// session can change it while the session runs, so it is read once at the start; this
// deck's own half comes from `deckHistory`, which every answer updates.
let goalElsewhere = {};

// ❌ No "Skip obvious recaptures" or "Start at move" (simplicity first, and where a
// position comes from matters, e.g. with Progressive): every move of a deck is drilled.

function eligible(){
  const now = Date.now();
  const dv = deck;
  if(!sessionScope) return dv.cards.filter(c => S.isDue(progress[c.key], now));
  // A variant you asked to practice is drilled WHOLE, due or not — asking for it is
  // the demand, and there is no separate non-scheduling mode: ts-fsrs counts the days
  // since the last review, so an early one simply earns less interval growth than an
  // on-time one. That is self-correcting, not schedule damage.
  //
  // The `sessionSeen` half is what makes the refill terminate. A card answered
  // correctly is not due again, so it does not come back; one answered wrong is due
  // immediately, so it does — which is exactly the behavior of an ordinary session.
  return dv.cards.filter(c => sessionScope.has(c.key)
    && (!sessionSeen.has(c.key) || S.isDue(progress[c.key], now)));
}

// Reviews not met today, then reviews already met today, then new moves — shuffled
// inside each group. See S.orderByFreshness for why the middle group exists.
//
// In line mode that order still decides which LINE comes next; the cards inside one are
// then met in move order. See S.orderByLines — it is a re-cut of this same queue, not a
// different set of cards and not a different schedule.
// ⚠️ A variant asked for by name is drilled in its own order, with no mix: "practice
// this line" is a request for THAT line, and quietly seeding it with unseen moves from
// elsewhere in the deck would answer a question the user did not ask.
const learnMode = id => S.learnModeOf(settings, id);

function buildQueue(){
  if(mix){ queue = mixQueue(); lineMarks = null; return; }
  let cards = eligible();
  const perTen = sessionScope ? 0 : (settings.newMix ?? 0);
  const mode = learnMode(deck.id);
  // Progressive: unseen moves only where the move before them is known. Not on a
  // variant asked for by name — that is a request for THAT line, the rule above.
  const dlines = deck.lines || [];
  if(mode === 'progressive' && !sessionScope) cards = S.progressiveGate(cards, progress, dlines);
  if(mode === 'line'){
    const r = S.orderByLines(cards, progress, dlines, Date.now(), perTen);
    queue = r.order;
    lineMarks = r.marks;
  } else {
    queue = S.orderByFreshness(cards, progress, Date.now(), perTen);
    lineMarks = null;
  }
}

async function startSession(id, nodeKey, deckIds, setName){
  if(id === MIX_ID) return startMixSession(deckIds, setName);
  let next = await store.getDeck(id);
  // A folder that cannot be read (or a launch where the sync has not finished) must
  // not cost the drill what a rebuild would have given it. One deck, one pass.
  if(next && next.buildV !== BUILD_V && (next.sources || []).length)
    next = await rebuildStored(next);
  const late = justRead();
  await progressTurn(async () => {
    if(!late) await readProgressOf([id]);
    const [cards, hist] = await Promise.all([store.getProgress(id), store.getHistory(id)]);
    // All in one step: a merge must never find this deck's id beside another one's progress.
    mix = null; deckId = id; deck = next; progress = cards; deckHistory = hist;
  });
  goalElsewhere = S.mergeDays((await store.allHistories())
    .filter(([hid]) => hid !== id).map(([, h]) => h.days));
  bookmarkList = await store.getBookmarks();
  // Synchronous on purpose: a card whose move is locked must NEVER show the argument
  // again, not even for the first verdict of the session.
  refreshSessionMarks(deck);
  loadSessionComments();

  colorWord = deck.color === 'w' ? 'white' : 'black';
  ensureBoard();

  // The scope, before the first queue is built. A route can outlive the graph it
  // pointed into (a file edited on the computer rebuilds the deck under it), and a
  // scope that matches nothing must fall back to the whole deck rather than open an
  // empty drill with no explanation.
  sessionScope = null;
  sessionSeen = new Set();
  if(nodeKey){
    try {
      const under = TR.cardKeysUnder(treeFor(deck).nodes, nodeKey, deck.color);
      if(under.size) sessionScope = under;
    } catch { /* no map, no restriction: the whole deck is the safe answer */ }
  }

  buildQueue();
  sessionDone = 0;
  sessionTotal = queue.length;
  renderGoalMini();
  nextCard();
  if(late) readProgressLate([id]);
}

function ensureBoard(){
  // ONE Chessground for the app's lifetime. Building a new one per session leaked the
  // previous instance: chessground never disconnects the ResizeObserver it installs,
  // so stale instances kept recomputing bounds against the same board element and it
  // could end up pinned to width 0 — an invisible, unclickable board on the second
  // and later sessions.
  if(!cg){
    cg = Chessground($('board'), {
      orientation: colorWord, viewOnly: false, coordinates: true,
      premovable: { enabled: false },
      // red / green / blue are chessground's own brushes and they carry exactly the
      // meanings the candidate list uses: what you played, your line, the engine's
      // improvement.
      // Chessground drops events with isTrusted === false, which makes the board
      // undrivable from a test harness. Off in production builds.
      trustAllEvents: import.meta.env.DEV
    });
    ownArrowheads(cg, 'd');
    attachMaterial(cg, $('board'), { topSlot: $('enginebar') });   // the material count, in the drill too
  } else {
    cg.set({ orientation: colorWord });
  }
}

// ---------- learning across decks ----------
// One button that shows moves from all decks at once, so home says what to do next, and
// refreshing a learned repertoire is not one deck at a time. A "random" position (with the
// right board orientation) also asks "which opening is this?", so the opening's name is
// hidden until the answer. New moves come in at the usual rate.
//
// How: the drill stays a one-deck machine. Every card in the queue carries its deck, and
// `useDeck` swaps the deck's context into the drill's globals before the card is shown —
// the same globals startSession fills, so grading, saving, omissions, bookmarks and
// comments all act on the card's own deck. Contexts load once, at the start; the
// expensive parts (the marker walk, the comments) the first time a deck comes up.

async function startMixSession(ids, setName){
  // A training set: only its lines, drawn from the decks that hold them.
  let scope = null, set = null;
  if(setName){
    set = (await readSets()).find(x => sameName(x.name, setName)) || null;
    scope = set ? setScope(set, await store.listDecks()).scope : new Map();
    ids = [...scope.keys()];
  }
  const wanted = ids?.length || scope ? new Set(ids || []) : null;
  const ctx = new Map();
  for(const d0 of await store.listDecks()){
    // Train across decks skips an archived one; a training set names its decks.
    if(wanted ? !wanted.has(d0.id) : isArchived(d0.id)) continue;
    let d = await store.getDeck(d0.id);
    if(d && d.buildV !== BUILD_V && (d.sources || []).length) d = await rebuildStored(d);
    if(!d?.cards?.length) continue;
    ctx.set(d.id, { deck: d, progress: {}, history: { days: {} }, loaded: false });
  }
  const others = S.mergeDays((await store.allHistories())
    .filter(([hid]) => !ctx.has(hid)).map(([, h]) => h.days));
  const late = justRead();
  await progressTurn(async () => {
    if(!late) await readProgressOf([...ctx.keys()]);
    for(const [id, c] of ctx)
      [c.progress, c.history] = await Promise.all([store.getProgress(id), store.getHistory(id)]);
    deckId = null;                    // in one step with `mix`, as in startSession
    mix = { ctx, scope, set: set?.name || null, every: set?.mode === 'all', others };
  });
  goalElsewhere = mix.others;
  bookmarkList = await store.getBookmarks();
  sessionScope = null;
  sessionSeen = new Set();
  if(ctx.size) useDeck(ctx.keys().next().value);
  ensureBoard();
  buildQueue();
  sessionDone = 0;
  sessionTotal = queue.length;
  renderGoalMini();
  nextCard();
  if(late) readProgressLate([...ctx.keys()]);
}

// ---------- training sets ----------
// A set uses the real decks but shows only the lines to learn fast, e.g. to prepare against
// an opponent. It IS Custom training. A training set is a list of LINES (a branch
// of a deck's Explore map, or the whole deck), never files: not everyone organizes lines
// by files and folders, and some keep one big PGN for the whole deck.
// Lines are added from Explore ("Add to custom training"); the Custom training page lists
// the sets, and Edit shows a set's lines, each removable.
//
//   .tabiya/training-sets.json
//   { "format": "tabiya-training-sets", "version": 1,
//     "sets": [ { "name": "Opponent prep", "mode": "due" | "all",
//                 "lines": [ { "deck": "French-b", "moves": ["e4", "e6", "d4", "d5", "exd5", "exd5"] } ] } ] }
//
// A line is its moves from the start, so it survives files being renamed, split or merged.
// It covers every position on the way to its last move and everything under it. No progress
// of its own: its cards are the decks' own, so every answer is a review of the real deck.
// `mode` is per set, like a deck's learning mode: the app provides the tools, the user
// decides. "due" = an ordinary session over the set's cards (the schedule, new
// moves at the user's rate); "all" = every move, due or not (preparing for a game).
const SETS_FILE = '.tabiya/training-sets.json';
const SET_MODES = { due: 'Due moves', all: 'Every move' };
const sameName = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
let pendingTreeNote = '';     // "✓ Added to …", shown by Explore when the page goes back to it

function normalizeSet(x){
  if(typeof x?.name !== 'string' || !x.name.trim()) return null;
  const lines = (Array.isArray(x.lines) ? x.lines : [])
    .filter(l => typeof l?.deck === 'string' && Array.isArray(l.moves))
    .map(l => ({ deck: l.deck, moves: l.moves.map(String) }));
  return { name: x.name.trim(), mode: x.mode === 'all' ? 'all' : 'due', lines };
}

async function readSets(){
  const rec = await store.getSync();
  const backend = rec && fsync.backendFor(rec.ref);
  if(!backend?.readFile) return [];
  try {
    const t = await backend.readFile(rec.ref, SETS_FILE);
    const obj = t ? JSON.parse(t.replace(/^﻿/, '')) : null;
    return (Array.isArray(obj?.sets) ? obj.sets : []).map(normalizeSet).filter(Boolean);
  } catch(e){ console.warn('training sets:', e); return []; }
}

// Every write reads the file fresh, so a set another device or an assistant wrote in the
// meantime is kept.
async function editSets(fn){
  const t = await writableTarget();
  if(!t) throw new Error('The folder is not writable.');
  let obj = {};
  const raw = await t.backend.readFile(t.ref, SETS_FILE);
  if(raw) obj = JSON.parse(raw.replace(/^﻿/, ''));
  const sets = (Array.isArray(obj.sets) ? obj.sets : []).map(normalizeSet).filter(Boolean);
  const out = await fn(sets, t);
  await t.backend.writeFile(t.ref, SETS_FILE,
    JSON.stringify({ format: 'tabiya-training-sets', version: 1, sets }, null, 1));
  return out;
}

const lineText = moves => moves.length ? TR.formatRun(TR.START_FEN, moves) : 'the whole deck';

/** The deck's card keys a line covers — the positions on the way and everything under its
 *  last move — or null when its moves are no longer in the deck's files. */
function lineKeys(deckRec, moves){
  const T = treeFor(deckRec);
  const own = new Set(deckRec.cards.map(c => c.key));
  const out = new Set();
  let key = T.root;
  for(const san of moves){
    if(own.has(key)) out.add(key);
    const mv = T.nodes.get(key)?.moves.get(san);
    if(!mv) return null;
    key = mv.toKey;
  }
  for(const k of TR.cardKeysUnder(T.nodes, key, deckRec.color)) if(own.has(k)) out.add(k);
  return out;
}

// lineKeys, remembered between launches: it needs the deck's move tree, and building the trees
// of a few big decks took a phone over a second before Home could show anything. A deck's
// `updated` changes whenever its record is written, so an old answer is never used.
let lineKeyCache = null, lineKeysUsed = null;
function knownLineKeys(deckRec, moves){
  const at = `${APP_VERSION}|${APP_BUILD}|${deckRec.id}|${deckRec.updated}|${moves.join(' ')}`;
  const keys = lineKeyCache?.[at] !== undefined ? lineKeyCache[at] : [...(lineKeys(deckRec, moves) || [])];
  if(lineKeyCache) lineKeyCache[at] = keys;
  if(lineKeysUsed) lineKeysUsed[at] = keys;
  return keys.length ? new Set(keys) : null;
}

/** { scope: Map(deckId -> Set of card keys), missing: [index of each line not found] }. */
function setScope(set, decks){
  const byId = new Map(decks.map(d => [d.id, d]));
  const scope = new Map(), missing = [];
  set.lines.forEach((l, i) => {
    // An archived deck's line is skipped, not "missing": Archive takes its lines out
    // of the sets, and this covers a deck archived on a device with an older version.
    if(isArchived(l.deck)) return;
    const d = byId.get(l.deck);
    const keys = d?.cards?.length ? knownLineKeys(d, l.moves) : null;
    if(!keys){ missing.push(i); return; }
    if(!scope.has(d.id)) scope.set(d.id, new Set());
    for(const k of keys) scope.get(d.id).add(k);
  });
  return { scope, missing };
}

/** Moves, due and the stage counts over a set's cards, the way a deck card shows them. */
async function setFigures(set, decks){
  const now = Date.now();
  const { scope, missing } = setScope(set, decks);
  const byId = new Map(decks.map(d => [d.id, d]));
  const sum = { total: 0, mastered: 0, learned: 0, seenOnly: 0, new: 0, due: 0 };
  let lines = 0;   // the deck lines the set covers: one whose LAST move is in the set
  for(const [id, keys] of scope){
    const d = byId.get(id), p = await store.getProgress(id);
    const dv = d;
    const b = S.deckBreakdown({ cards: dv.cards.filter(c => keys.has(c.key)), lines: dv.lines || [] },
                              p, now, set.mode === 'all' ? 'random' : learnMode(id));
    for(const k of Object.keys(sum)) sum[k] += b[k];
    for(const l of dv.lines || []) if(l.keys?.length && keys.has(l.keys[l.keys.length - 1])) lines++;
  }
  const openings = [...new Set([...scope.keys()].map(id => byId.get(id).opening))];
  const color = scope.size ? byId.get(scope.keys().next().value).color : null;
  return { b: sum, lines, openings, color, missing };
}

async function renderSetCards(list, decks){
  const sets = await readSets();
  if(!sets.length) return;
  lineKeyCache ||= await store.getLineKeys().catch(() => ({}));
  const had = new Set(Object.keys(lineKeyCache));
  lineKeysUsed = {};
  try { await drawSetCards(list, decks, sets); }
  finally {
    // Only what these sets use now is kept, so lines of older files do not pile up.
    const used = lineKeyCache = lineKeysUsed, now = Object.keys(used);
    lineKeysUsed = null;
    if(now.length !== had.size || now.some(k => !had.has(k)))
      store.putLineKeys(used).catch(() => {});       // best-effort: a miss costs one tree
  }
}

async function drawSetCards(list, decks, sets){
  for(const set of sets){
    const { b, lines, openings, color, missing } = await setFigures(set, decks);
    const card = el('div', 'deckcard setcard' + (color ? ' side-' + color : ''));
    card.appendChild(color ? sideMark(color, 'sidestrip') : el('div', 'sidestrip'));
    const head = el('div', 'deckhead');
    const name = el('div', 'deckname');
    name.appendChild(el('span', null, set.name));
    name.appendChild(el('span', 'settag', 'set'));
    head.appendChild(name);
    // The badge's empty slot, as on a deck card with no badge: the desktop's head is three columns,
    // and without it the size sat in the middle one instead of exactly where a deck card has it.
    head.appendChild(el('span', 'anachip-slot'));
    // Moves and lines, as on the deck cards; no "N due".
    head.appendChild(el('div', 'deckdue',
                        b.total ? `${plural(b.total, 'move')} · ${plural(lines, 'line')}` : 'empty'));
    card.appendChild(head);
    if(b.total){
      card.appendChild(masteryBar(b, 'big'));
      card.appendChild(masteryLegend(b, { short: true })).classList.add('fits');
      card.appendChild(elIcons('div', 'deckmeta', `${SET_MODES[set.mode]} · from ${openings.join(', ')}`
        + (missing.length ? ` · ⚠️ ${plural(missing.length, 'line')} no longer in your files` : '')));
    } else {
      card.appendChild(el('div', 'deckmeta', set.lines.length
        ? 'Its lines are no longer in your files. Edit it to see them.'
        : 'No lines yet: add some from a deck\'s Explore screen, with "Add to custom training".'));
    }
    // The deck cards' three columns, with Edit in Explore's place.
    const acts = el('div', 'deckacts three');
    const train = iconButton('decklearn', 'play', 'Train');
    train.disabled = !b.total || (set.mode === 'due' && !b.due);
    train.title = set.mode === 'all' ? 'Every move of this set, due or not.' : 'The moves of this set that are due.';
    train.addEventListener('click', () => go({ screen: 'drill', id: MIX_ID, set: set.name }));
    const edit = iconButton('deckdetails', 'edit', 'Edit');
    edit.addEventListener('click', () => go({ screen: 'pick', set: set.name }));
    const more = iconButton('deckdetails', 'details', 'Details');
    more.addEventListener('click', () => openSetStats(set.name));
    acts.append(train, edit, more);
    card.appendChild(acts);
    list.appendChild(card);
  }
}

/** The statistics popup of a training set: its Learning, as a deck's popup shows it, over
 *  the set's own moves (and the lines of its decks that run wholly inside it). */
async function openSetStats(name){
  const set = (await readSets()).find(x => sameName(x.name, name));
  if(!set) return;
  const decks = await activeDecks();
  const { scope } = setScope(set, decks);
  const byId = new Map(decks.map(d => [d.id, d]));
  const now = Date.now();
  const b = { total: 0, mastered: 0, learned: 0, seenOnly: 0, new: 0 };
  const lines = { total: 0, learned: 0, learnedLines: 0, masteredLines: 0 };
  for(const [id, keys] of scope){
    const d = byId.get(id), p = await store.getProgress(id);
    const dv = d;
    const cards = dv.cards.filter(c => keys.has(c.key));
    const own = (dv.lines || []).filter(l => l.keys?.length && l.keys.every(k => keys.has(k)));
    const x = S.deckBreakdown({ cards, lines: dv.lines || [] }, p, now, set.mode === 'all' ? 'random' : learnMode(id));
    for(const k of Object.keys(b)) b[k] += x[k] || 0;
    const y = S.lineBreakdown({ lines: own }, p);
    for(const k of Object.keys(lines)) lines[k] += y[k] || 0;
  }
  const draw = () => {
    statsDeck = null;
    const title = clear($('statstitle'));
    const t = el('span', 'pop-deck');
    const color = scope.size ? byId.get(scope.keys().next().value).color : null;
    if(color) t.appendChild(sideMark(color, 'sidechip mini'));
    t.appendChild(el('span', null, set.name));
    t.appendChild(el('span', 'settag', 'set'));
    title.appendChild(t);
    const body = clear($('statsbody'));
    const learn = el('div', 'progcard flat');
    learn.appendChild(sectHead('Learning', unitSwitch(draw)));
    learn.appendChild(waffleBlock(stageCounts(b, lines, statsUnit), statsUnit));
    body.appendChild(learn);
    const openings = [...new Set([...scope.keys()].map(id => byId.get(id).opening))];
    if(openings.length) body.appendChild(el('div', 'pop-note', `${SET_MODES[set.mode]} · from ${openings.join(', ')}`));
  };
  draw();
  if($('statsoverlay').hidden){
    $('statsoverlay').hidden = false;
    document.documentElement.classList.add('poplock');
  }
}

/** Creates a set, or replaces the one with that name (or `renameFrom`). */
async function saveSet({ name, mode = 'due', lines = [], renameFrom = null, create = false }){
  const set = normalizeSet({ name, mode, lines });
  if(!set) throw new Error('A training set needs a name.');
  return editSets(sets => {
    const at = create ? -1 : sets.findIndex(x => sameName(x.name, renameFrom || set.name));
    const clash = sets.findIndex(x => sameName(x.name, set.name));
    if(clash >= 0 && clash !== at) throw new Error(`There is already a training set called "${sets[clash].name}".`);
    if(at >= 0) sets[at] = set; else sets.push(set);
    return { name: set.name, replaced: at >= 0 };
  });
}

/** Adds one line to a set (made when there is none of that name). A line already covered by
 *  one in the set is not added twice; lines it covers are replaced by it. */
async function addLineToSet(name, { deck, moves }){
  const d = await store.getDeck(deck);
  if(!d) throw new Error(`No deck "${deck}".`);
  if(isArchived(deck)) throw new Error(`${d.opening} is archived: restore it to add its lines.`);
  if(!lineKeys(d, moves)) throw new Error('These moves are not a line of ' + d.opening + '.');
  return editSets(sets => {
    let set = sets.find(x => sameName(x.name, name));
    const made = !set;
    if(made){
      set = normalizeSet({ name, mode: 'due', lines: [] });
      if(!set) throw new Error('A training set needs a name.');
      sets.push(set);
    }
    const under = (a, b) => a.deck === b.deck && a.moves.length <= b.moves.length
                            && a.moves.every((m, i) => m === b.moves[i]);
    const line = { deck, moves: [...moves] };
    if(set.lines.some(l => under(l, line))) return { name: set.name, made, added: false };
    set.lines = set.lines.filter(l => !under(line, l));
    set.lines.push(line);
    return { name: set.name, made, added: true };
  });
}

/** Removes a set (a copy goes to Tabiya's .trash); the last one takes the file along. */
async function removeSet(name){
  const t = await writableTarget();
  if(!t) throw new Error('The folder is not writable.');
  let removed = null;
  await editSets(sets => {
    const at = sets.findIndex(x => sameName(x.name, name));
    if(at < 0) throw new Error(`No training set called "${name}".`);
    removed = sets.splice(at, 1)[0];
  });
  const day = new Date().toISOString().slice(0, 10);
  const to = `.trash/${day}/.tabiya/training-set ${removed.name.replace(/[\\/:*?"<>|]/g, '_')}.json`;
  await t.backend.writeFile(t.ref, to, JSON.stringify(removed, null, 1));
  await writeTrashList(t.backend, t.ref, [...(await readTrashList(t.backend, t.ref)),
    { path: to, from: SETS_FILE, deckId: null, at: new Date().toISOString() }]);
  if(!(await readSets()).length && t.backend.deleteFile) await t.backend.deleteFile(t.ref, SETS_FILE);
  return removed;
}

// ---- the Custom training page: the sets, one set's lines, or "add this line to…" ----
function setNameForm(label, onSave, value = '', icon = 'check'){
  const row = el('form', 'setnew');
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Name, e.g. your next opponent';
  input.value = value;
  input.maxLength = 80;
  const btn = iconButton('pill cta', icon, label);
  btn.type = 'submit';
  const sync = () => { btn.disabled = !input.value.trim() || input.value.trim() === value; };
  input.addEventListener('input', sync);
  row.addEventListener('submit', async e => {
    e.preventDefault();
    if(btn.disabled) return;
    btn.disabled = true;
    try { await onSave(input.value.trim()); }
    catch(err){ pickSay(err.message || String(err), true); btn.disabled = false; }
  });
  row.append(input, btn);
  sync();
  return row;
}
function pickSay(text, bad){
  const n = $('picknote');
  n.textContent = text || '';
  n.hidden = !text;
  n.classList.toggle('no', !!bad);
}

async function renderPick(r = {}){
  const body = clear($('pickbody'));
  pickSay('');
  const decks = await store.listDecks();
  const sets = await readSets();

  // ---- add a line from Explore ----
  if(r.add){
    $('picktitle').textContent = 'Add to custom training';
    const d = decks.find(x => x.id === r.add.deck);
    if(!d){ body.appendChild(el('p', 'muted', 'That deck is gone.')); return; }
    const keys = lineKeys(d, r.add.moves);
    body.appendChild(el('p', 'setline-what',
      `${d.opening} (${COLOR_LABEL[d.color]}) · ${lineText(r.add.moves)}` + (keys ? ` · ${plural(keys.size, 'move')}` : '')));
    const done = async name => {
      const res = await addLineToSet(name, r.add);
      pendingTreeNote = res.added ? `✓ Added to the training set "${res.name}".`
                                  : `Already in the training set "${res.name}".`;
      goBack();
    };
    if(sets.length){
      body.appendChild(el('div', 'setsub', 'Add it to'));
      const list = el('div', 'picklist');
      for(const set of sets){
        const b = el('button', 'pickrow setpick', set.name);
        b.type = 'button';
        b.addEventListener('click', () => done(set.name).catch(e => pickSay(e.message, true)));
        list.appendChild(b);
      }
      body.appendChild(list);
    }
    body.appendChild(el('div', 'setsub', sets.length ? 'Or a new training set' : 'A new training set'));
    body.appendChild(setNameForm('Create and add', done));
    return;
  }

  // ---- one set: its name, its mode, its lines ----
  if(r.set){
    const set = sets.find(x => sameName(x.name, r.set));
    if(!set){ await go({ screen: 'pick' }, true); return; }
    $('picktitle').textContent = set.name;
    const { b, missing } = await setFigures(set, decks);
    const train = iconButton('wide pill cta tall', 'play',
                             b.total ? `Train · ${plural(set.mode === 'all' ? b.total : b.due, 'move')}` : 'Train');
    train.id = 'pickgo';
    train.disabled = !b.total || (set.mode === 'due' && !b.due);
    train.addEventListener('click', () => go({ screen: 'drill', id: MIX_ID, set: set.name }));
    body.appendChild(train);

    const mode = el('label', 'setmode');
    mode.appendChild(el('span', null, 'Train '));
    const sel = document.createElement('select');
    for(const [v, label] of Object.entries(SET_MODES)){
      const o = document.createElement('option');
      o.value = v; o.textContent = label; o.selected = set.mode === v;
      sel.appendChild(o);
    }
    sel.addEventListener('change', async () => {
      try { await saveSet({ ...set, mode: sel.value }); renderPick(r); }
      catch(e){ pickSay(e.message, true); }
    });
    mode.appendChild(sel);
    body.appendChild(mode);
    body.appendChild(el('p', 'hint', 'Due moves follow the schedule; every move is for preparing a game.'));

    body.appendChild(el('div', 'setsub', set.lines.length ? plural(set.lines.length, 'line') : 'No lines yet'));
    const list = el('div', 'picklist');
    const byId = new Map(decks.map(x => [x.id, x]));
    set.lines.forEach((l, i) => {
      const row = el('div', 'pickrow setlinerow');
      const d = byId.get(l.deck);
      const text = el('span', 'pickname');
      text.appendChild(el('b', null, d ? d.opening : l.deck));
      text.appendChild(document.createTextNode(' · ' + lineText(l.moves)));
      row.appendChild(text);
      if(missing.includes(i)) row.appendChild(el('span', 'pickdue no', 'not in your files'));
      else row.appendChild(el('span', 'pickdue', plural(lineKeys(d, l.moves).size, 'move')));
      const del = el('button', 'pill sm setlinedel');
      del.type = 'button';
      del.innerHTML = ICONS.close;
      del.title = 'Remove this line from the set (your files are not touched)';
      del.setAttribute('aria-label', 'Remove this line');
      del.addEventListener('click', async () => {
        try { await saveSet({ ...set, lines: set.lines.filter((_, j) => j !== i) }); renderPick(r); }
        catch(e){ pickSay(e.message, true); }
      });
      row.appendChild(del);
      list.appendChild(row);
    });
    body.appendChild(list);
    if(!set.lines.length)
      body.appendChild(el('p', 'muted', 'Open a deck\'s Explore screen and press "Add to custom training" on any position: '
        + 'every line through it joins the set. At the first position, it adds the whole deck.'));

    body.appendChild(el('div', 'setsub', 'Rename'));
    body.appendChild(setNameForm('Rename', async name => {
      await saveSet({ ...set, name, renameFrom: set.name });
      await go({ screen: 'pick', set: name }, true);
    }, set.name, 'edit'));

    const del = iconButton('pill danger setdelete', 'trash', 'Delete this training set');
    del.addEventListener('click', async () => {
      if(!await askConfirm(`Delete the training set "${set.name}"?\n\nYour files and your progress stay as they are.`,
                           { ok: 'Delete', danger: true })) return;
      try { await removeSet(set.name); goBack(); }
      catch(e){ pickSay(e.message, true); }
    });
    body.appendChild(del);
    return;
  }

  // ---- the sets ----
  $('picktitle').textContent = 'Custom training';
  body.appendChild(el('p', 'muted setintro',
    'A training set is a few lines, or whole decks, that you train on their own — say, what your next '
    + 'opponent plays. Answers count in the real decks. Add lines from a deck\'s Explore screen.'));
  const list = el('div', 'picklist');
  for(const set of sets){
    const { b } = await setFigures(set, decks);
    const row = el('div', 'pickrow setrow');
    row.appendChild(el('span', 'pickname', set.name));
    row.appendChild(el('span', 'pickdue', b.total ? `${plural(b.total, 'move')} · ${b.due} due` : 'empty'));
    const train = iconButton('pill sm cta settrain', 'play', 'Train');
    train.disabled = !b.total || (set.mode === 'due' && !b.due);
    train.addEventListener('click', () => go({ screen: 'drill', id: MIX_ID, set: set.name }));
    const edit = iconButton('pill sm setedit', 'edit', 'Edit');
    edit.addEventListener('click', () => go({ screen: 'pick', set: set.name }));
    row.append(train, edit);
    list.appendChild(row);
  }
  body.appendChild(list);
  body.appendChild(el('div', 'setsub', 'New training set'));
  body.appendChild(setNameForm('Create', async name => {
    await saveSet({ name, mode: 'due', lines: [], create: true });
    await go({ screen: 'pick', set: name });
  }));
}
$('pickback').addEventListener('click', goBack);

/** Puts deck `id`'s context into the drill's globals, keeping the one it replaces. */
function useDeck(id){
  if(deckId === id) return;
  const prev = mix.ctx.get(deckId);
  if(prev) Object.assign(prev, { deck, progress, history: deckHistory,
                                 oks: sessionOks, evals: sessionEvals, pending: decisionsPending, comments: sessionComments });
  const c = mix.ctx.get(id);
  deckId = id;
  deck = c.deck;
  progress = c.progress;
  deckHistory = c.history;
  colorWord = deck.color === 'w' ? 'white' : 'black';
  if(c.loaded){
    sessionOks = c.oks; sessionEvals = c.evals; sessionComments = c.comments;
    decisionsPending = null;
    if(c.pending) refreshSessionMarks(c.pending);
  } else {
    c.loaded = true;
    refreshSessionMarks(deck);            // sessionOks, sessionEvals
    loadSessionComments();
  }
}

/** Every chosen deck's due cards, ordered as one session: reviews first, new moves at the
 *  usual rate, shuffled — S.orderByFreshness over all of them. Keys are made unique per
 *  deck for the ordering only (two decks can reach one position), then given back. */
function mixQueue(){
  const now = Date.now(), cards = [], prog = {};
  for(const [id, c] of mix.ctx){
    const p = id === deckId ? progress : c.progress;
    const dv = c.deck;
    // A training set on "Every move" is drilled WHOLE, due or not, like a variant asked for
    // by name: the seen-this-session half is what ends it (a miss is due again at once).
    // On "Due moves" it is an ordinary session over its cards (below, filtered by `only`).
    const only = mix.scope?.get(id);
    if(only && mix.every){
      for(const card of dv.cards){
        if(!only.has(card.key)) continue;
        if(sessionSeen.has(card.key) && !S.isDue(p[card.key], now)) continue;
        const key = `${id}\n${card.key}`;
        cards.push({ ...card, key, own: card.key, deckId: id });
        if(p[card.key]) prog[key] = p[card.key];
      }
      continue;
    }
    const open = learnMode(id) === 'progressive'
      ? new Set(S.progressiveGate(dv.cards, p, dv.lines || []).map(x => x.key)) : null;
    for(const card of dv.cards){
      if(mix.scope && !only?.has(card.key)) continue;
      if(!S.isDue(p[card.key], now)) continue;
      if(open && !open.has(card.key)) continue;
      const key = `${id}\n${card.key}`;
      cards.push({ ...card, key, own: card.key, deckId: id });
      if(p[card.key]) prog[key] = p[card.key];
    }
  }
  // A training set mixes its new moves in at the usual rate too: with none, all of
  // them waited behind every review, and the new-move ring sat at 0.
  return S.orderByFreshness(cards, prog, now, settings.newMix ?? 0)
    .map(({ own, ...c }) => ({ ...c, key: own }));
}

/** Today's tally in every deck of the session, or in this deck in a one-deck drill. */
function sessionDays(){
  if(!mix) return [deckHistory?.days || {}];
  return [...mix.ctx].map(([id, c]) => (id === deckId ? deckHistory : c.history)?.days || {});
}

function computeDests(ch){
  const d = new Map();
  for(const m of ch.moves({ verbose: true })){
    if(!d.has(m.from)) d.set(m.from, []);
    d.get(m.from).push(m.to);
  }
  return d;
}

// The daily goal in the drill header, redrawn after every answer. The number inside
// the ring is what is LEFT rather than the percentage the home card shows: mid-drill
// the useful form of "68%" is "9 to go". Once the goal is met "0 to go" would read like a
// failure, so the ring switches to what you have DONE — 230 against a goal of 200.
//
// Empty when no goal is set — the same rule the home card follows, and someone who does
// not want to be nagged is not. The span keeps its width either way, because it is also
// what balances the back button.
// What a tap on the rings opens: each ring again beside its tooltip sentence.
// Filled by renderGoalMini so the popup and the hover title are the same words.
let ringKey = [];

function renderGoalMini(){
  const holder = clear($('goalmini'));
  holder.removeAttribute('title');
  ringKey = [];
  const days = S.mergeDays([goalElsewhere, ...sessionDays()]);
  const now = Date.now();
  const goal = S.dailyGoal(days, now, settings.dailyTarget);
  // ⚠️ The new-move ring hangs off the GOAL being set, like the accuracy ring beside it:
  // three rings appearing one at a time as unrelated settings are switched on would make
  // the header a different shape on every device. One slot, one condition.
  if(!goal.on) return;
  // ⚠️ GOAL FIRST, THEN ACCURACY — the same order as the home card: two screens showing
  // the same pair in opposite orders is a reading tax paid on every glance.
  //
  // Accuracy moves as you answer, unlike the seven-day figure on the deck screen — which
  // is the point of putting TODAY's here rather than a steadier one: mid-drill, "how am
  // I doing right now" is a question you can act on, and "how was last Tuesday" is not.
  const left = Math.max(0, goal.target - goal.done);
  const goalText = goal.met
    ? `Today's goal of ${goal.target} reached — ${plural(goal.done, 'move')} so far.`
    : `${plural(goal.done, 'move')} of today's goal of ${goal.target}, ${left} to go.`;
  // ⚠️ MET SHOWS THE COUNT, NOT A TICK: with a goal of 200 and 230 done, the ring shows 230,
  // not a check mark: once the goal is met, the number worth seeing is how far past it you are.
  // 📌 The arc stays full (pct is capped at 100) and `.met` still recolors it, so "done"
  // is still said at a glance; goalRing's own `long`/`xlong` stepping handles three and
  // four digits, which a big day reaches.
  // 📌 And the count is shown BEFORE the goal is met too, not what is left:
  // the home card's ring says the same number (see goalRing).
  const gRing = goalRing(goal.pct, {
    text: String(goal.done),
    cls: 'ring mini' + (goal.met ? ' met' : '')
  });
  gRing.setAttribute('aria-label', goalText);
  holder.appendChild(gRing);
  const acc = S.accuracy(days, now, 1);
  const accRing = accuracyRing(acc, { cls: 'ring mini' });
  accRing.setAttribute('aria-label', accuracyTitle(acc));
  holder.appendChild(accRing);
  // Third and last — the order is goal,
  // then how it went, then what it was made of, which is the order you think in.
  const mix = S.newMixToday(days, now, settings.newMix);
  const mixRing = newMixRing(mix, { cls: 'ring mini' });
  mixRing.setAttribute('aria-label', newMixTitle(mix));
  holder.appendChild(mixRing);
  ringKey = [[gRing, goalText], [accRing, accuracyTitle(acc)], [mixRing, newMixTitle(mix)]];
  holder.title = ringKey.map(([, s]) => s).join('\n');
}

// A phone has no hover, so the title above never shows there, and on Android the numbers
// would go unexplained. Kept to the three sentences.
function openRingKey(){
  if(!ringKey.length) return;
  const list = clear($('ringkeylist'));
  for(const [ring, text] of ringKey){
    const li = document.createElement('li');
    li.appendChild(ring.cloneNode(true));
    li.appendChild(document.createTextNode(text));
    list.appendChild(li);
  }
  // ⚠️ The counter is not a ring, and it is the one number on this header with a DIFFERENT
  // SCOPE: the rings are today across every deck, this is today in this deck. Two numbers
  // about the same activity that appear to disagree send the user looking for a bug, so
  // the overlay says which is which.
  if(sessionTotal){
    const li = document.createElement('li');
    li.className = 'ringkey-count';
    // The count keeps its line and the sentence wraps beside it (otherwise "127 / 150" can break
    // into three lines on a phone).
    li.appendChild(el('b', 'ringkey-num', $('drillcount').textContent));
    li.appendChild(el('span', null,
      (mix ? 'Moves of the decks in this session you have answered today, and how many '
           + 'that leaves. The rings above count every deck; this one counts these decks.'
           : `Moves of ${deck.opening} you have answered today, and how many that leaves. ` +
             'The rings above count every deck; this one counts this deck.')));
    list.appendChild(li);
  }
  $('ringkey').hidden = false;
}
$('goalmini').addEventListener('click', openRingKey);
$('goalmini').addEventListener('keydown', e => {
  if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); openRingKey(); }
});
// Anywhere closes it: it is a glance, not a form.
$('ringkey').addEventListener('click', () => { $('ringkey').hidden = true; });
$('ringkey').querySelector('.overlayhead').appendChild(closeX(() => { $('ringkey').hidden = true; }));
for(const id of ['statsclose', 'helpclose', 'commentclose']){ $(id).title = 'Close (Esc)'; $(id).classList.add('modal-x'); }

// ⚠️⚠️ TODAY AND THIS DECK — not this session (a per-session count read 0 after 111 moves
// of that deck drilled the same day): it shows the moves seen in the current day.
//
// 📌 It does NOT duplicate the goal ring beside it: the user can work on several decks, and
// today's goal covers all of them. The ring is global across every deck; this is one deck. Different scopes, and the counter then
// answers something the ring cannot — how much of THIS opening you have done today.
//
// ⚠️ The denominator is the numerator PLUS what is left, never the queue on its own: the queue
// excludes the cards already answered today, so "111 / 246" would read as 111 of 246 done when
// the 246 is the other 246. 111 / 357 is the honest pair.
//
// It never goes backwards while you work:
//   right answer → +1 seen, −1 left: the denominator holds and the fraction rises.
//   wrong answer → +1 seen, and the card stays due, so the denominator rises with it.
//   a card falling due mid-day is the only dip, and that is honest — work appeared.
function updateProgressLabel(){
  if(!sessionTotal){ $('drillcount').textContent = `${deck.cards.length} moves`; return; }
  const seen = todaySeenHere();
  // The card on screen still counts as work left until it is answered RIGHT; a wrong answer
  // leaves it due, which is what keeps the pair honest rather than merely rising.
  const left = queue.length + (current && solved !== true ? 1 : 0);
  $('drillcount').textContent = `${seen} / ${seen + left}`;
}

/** Moves of THIS deck answered today, across every sitting — the day tally the history
 *  screen and the rings are already built from. ⚠️ No new field, and so no new merge rule:
 *  `deckHistory` is per deck and already syncs, each device's own count beside the others'. */
function todaySeenHere(){
  const day = S.dayKey(Date.now());
  return sessionDays().reduce((n, d) => n + (d[day]?.n || 0), 0);
}

function clearCandidates(){
  evalToken++;
  clear($('candidates'));
  clear($('markrow')).classList.add('invisible');
  adoptable = null;
  lastVerdict = null;
  showThinking(false);
  showStoredNote(false);
}

// "These numbers were already worked out." The slot the replay button and its note vacate
// the moment an answer lands; kept empty (see below).
// `display:none` when absent (the .gone class), never `visibility:hidden`: a reserved
// width in this line would truncate the last-move note to "no last mo…".
function showStoredNote(on, text = null){
  // No "from your files · SF19 depth 28" above the drill's board (confusing up there): the
  // row stays empty.
  on = false;
  const note = $('storednote');
  note.textContent = !on ? '' : (text || `stored eval · depth ${E.getDepth()}`);
  note.classList.toggle('gone', !on);
}

// Where the file's numbers came from, said once for the card rather than per move: the
// markers on one position are written by one search, so a single line is the honest
// summary and four repetitions of "SF18 depth 22" are not.
function fileEvalNote(){
  const m = fileMarks()[0];
  return m ? `from your files · ${m.engine || 'engine'}${m.depth ? ' depth ' + m.depth : ''}`
           : null;
}

const fileMarks = () => !current ? []
  : current.expected.map(e => sessionEvals.get(`${current.key}|${e.san}`)).filter(Boolean);

// Can the FILES answer this whole card, without asking the engine anything?
//
// A move already analyzed with exactly the same engine and depth needs no new search. The
// bar is a little kinder than that and it is
// the bar every other marker is read by — okStands: a recorded search stands unless the
// one about to run would beat it. Equal depth stands, deeper does not, and a Stockfish
// version counts for a depth of its own.
//
// ⚠️ Every expected move must be covered AND the engine's own choice must be recorded.
// A marker that knows only what the USER's move is worth cannot say whether the engine
// wanted something else, and skipping on one of those would silently stop the drill ever
// disagreeing with the user — which is the one thing it is for.
// Side moves too. By default every answer must be covered; with `sideOptional` (the
// drill's call), a side move without a number simply shows none: it must not cost the
// main move its number.
function fileAnswer({ sideOptional = false } = {}){
  if(!current?.expected?.length) return null;
  // No depth floor. The drill shows whatever the files hold — the deepest marker
  // is the one already chosen into sessionEvals — since there is no live search for
  // a shallower marker to lose to.
  const engine = E.engineId(), depth = null;
  const stands = m => m && m.bestKnown && PW.okStands(m, engine, depth);
  const marks = current.expected.map(e => sessionEvals.get(`${current.key}|${e.san}`));
  if(marks.some(m => !stands(m))) return null;
  const sideMarks = (current.side || []).map(e => sessionEvals.get(`${current.key}|${e.san}`));
  if(!sideOptional && sideMarks.some(m => !stands(m))) return null;

  // The files can disagree with each other across transpositions; the deepest is the one
  // already chosen into sessionEvals, so the best move named by the mark on the move the
  // card is actually asking about is the one to believe.
  const lead = marks[0];
  return {
    moves: [...current.expected.map((e, i) => ({ san: e.san, eval: marks[i].eval })),
            ...(current.side || []).map((e, i) => ({ san: e.san, eval: sideMarks[i]?.eval || '' }))],
    best: lead.bestSan ? { san: lead.bestSan, eval: lead.bestEval } : null,
    // Stockfish's second choice, known only when its first is the user's own move.
    second: !lead.bestSan && lead.altKnown ? { san: lead.altSan, eval: lead.altEval } : null,
    engine: lead.engine, depth: lead.depth
  };
}

// ---------- no engine switch ----------
// The drill runs no engine, so there is nothing to switch on or off.
// The row above the board holds the replay button; #enginegroup holds only the
// spinner, which nothing shows.

// The "it is working on it" sign. Only ever shown for a search the drill is actually
// waiting on — prefetches run constantly in the background and a spinner for those
// would be a spinner that is always on, which tells you nothing.
function showThinking(on){
  $('enginespin').hidden = !on;
}

// ---------- the comments under the board, and the editor for them ----------
// The user's PGN comments: one reserved line, shown WITH the feedback and never before the
// answer ("Plan de R.: Cc6, Ad6 y enroque largo" would give the card away — same logic
// as the engine bar). Tap opens an overlay with all of them, from every file that
// reaches the position, labeled by file. Machinery ([%tab], [%cal], [%csl], [#]) is
// stripped before anything is shown — and, on a write, lifted out and put back.
//
// **This is the first thing Tabiya writes that is the user's own words rather than its own
// decision**, and the first piece of the editor half of the app. Three rules hold it:
//
//   · only the prose is touched. A [%tab x …] omission in the same braces survives a
//     comment being rewritten or deleted, because they are two different decisions that
//     happen to share one set of braces.
//   · a comment is edited at every place its position occurs, in every file — the same
//     propagation rule as everything else that writes here, and the display forces it:
//     identical comments from several files are merged into one row, so editing "the"
//     comment has to mean all of them.
//   · a new comment hangs on the user's OWN move, the anchor [%tab x] uses, so that a later
//     move replacement takes it with it rather than leaving it behind describing
//     nothing.
//
// Collected once per session, one background pass per file — the same batching
// lesson as findMoves. A card answered before its file has been walked just shows
// nothing, and shows the comment on the next meeting.
let sessionComments = new Map();   // posKey -> [{ anchor, san, kind, text, files:[] }]

function loadSessionComments(){
  // Its own map, not whatever `sessionComments` holds by the next file: in a session across
  // decks the drill can move to another deck while this one is still loading.
  const map = sessionComments = new Map();
  const targets = new Set(deck.cards.map(c => c.key));
  const queue = [...(deck.sources || [])];
  const step = () => {
    const src = queue.shift();
    if(!src || sessionComments === null) return;
    try { addFileComments(map, src, targets); }
    catch { /* one unreadable file must not cost the rest their comments */ }
    setTimeout(step, 0);                  // yield between files; the board comes first
  };
  afterPaint(step);
}

// One entry per distinct comment, carrying EVERY file it is written in. The drill shows
// it once, so an edit has to reach all of them — otherwise saving would split one row
// into two, the edited copy and the copies that were left behind.
//
// `anchor` and `san` come from the file walk and are what identifies the comment for
// writing: the position its move was played from, and the move.
function addFileComments(map, src, targets, keep = null){
  const label = fileLabel(src.path);
  for(const c of PW.collectComments(src.text, targets)){
    if(keep && !keep(c)) continue;
    if(!map.has(c.key)) map.set(c.key, []);
    const list = map.get(c.key);
    const same = list.find(x =>
      x.text === c.text && x.anchor === c.anchor && x.san === c.san);
    if(same){ if(!same.files.includes(label)) same.files.push(label); }
    else list.push({ ...c, files: [label] });
  }
}

const cardComments = () => (current ? sessionComments.get(current.key) || [] : []);

// ---------- the comment overlay's context ----------
// The overlay serves two screens: the drill, where a card is always the user's turn and
// the anchor is the user's own move, and the explore map, where most pages are the OPPONENT's
// turn and there is no own move to hang anything on. `commentCtx` is everything the
// overlay needs that differs between them; nothing else in it is screen-specific.
//
//   deckId       whose files are written
//   list()       the comments to show
//   anchorKey    the position a NEW comment's move is played FROM
//   anchorSans   that move (or moves — a conflict has two, and both get the comment)
//   anchorLabel  what the overlay says a new comment will hang on
//   kind         'plan' when the anchor is the move played FROM here, 'reach' when it
//                is the move that reached here — only used to label the patched entry
//   patch(q, labels)  bring the screen's own in-memory list in line with the write
//   redraw()     the line under the board, after a write
let commentCtx = null;

const ctxComments = () => (commentCtx ? commentCtx.list() : []);

// The drill's context. Rebuilt on each open because `current` moves.
function drillCommentCtx(){
  return {
    deckId,
    list: cardComments,
    anchorKey: current ? current.key : null,
    anchorSans: current ? current.expected.map(e => e.san) : [],
    anchorLabel: current && current.expected.length
      ? `on your own move (${current.expected.map(e => e.san).join(' / ')})` : '',
    kind: 'plan',
    patch: (q, labels) => patchComments(sessionComments, q, labels,
                                        current ? current.key : null, 'plan'),
    redraw: showCommentLine
  };
}

// The line under the board. It is shown after the answer either way: with the
// comment on it when there is one, and as the way IN to writing one when there is not.
// The
// row's height is always reserved, so the door costs no space — and a position you
// have just got wrong is exactly when you want to write down why.
function showCommentLine(){
  const btn = $('commentline');
  const list = cardComments();
  btn.classList.toggle('empty', !list.length);
  setIconText(btn, 'comment', list.length
    ? list[0].text + (list.length > 1 ? `  +${list.length - 1}` : '')
    : 'Add a comment');
  btn.classList.remove('invisible');
}

// A line of text led by an inline icon (in place of an emoji). The text goes in as text.
function setIconText(node, icon, text){
  node.innerHTML = inlineIcon(icon);
  node.append(' ' + text);
}

function hideCommentLine(){
  $('commentline').classList.add('invisible');
  $('commentoverlay').hidden = true;
  commentDraft = null;
}

// Which row is being edited — an entry object, or 'new'. Only ever one at a time: two
// open editors on a phone is two half-written comments and no way to tell them apart.
let commentDraft = null;

function openCommentOverlay(ctx){
  commentCtx = ctx;
  // Straight into an empty editor when there is nothing to read: the only reason to
  // open this overlay on a position with no comments is to write one.
  commentDraft = ctx.list().length ? null : (ctx.anchorSans.length ? 'new' : null);
  $('commentmsg').textContent = '';
  renderCommentOverlay();
  $('commentoverlay').hidden = false;
}

function renderCommentOverlay(){
  const box = clear($('commentlist'));
  const list = ctxComments();
  const sans = commentCtx ? commentCtx.anchorSans : [];

  for(const c of list){
    const d = el('div', 'comment');
    d.appendChild(el('div', 'comment-file',
      // No file names: everything is move-based, not file-based.
      c.kind === 'plan' ? `On your ${c.san}` : `After ${c.san}`));
    if(commentDraft === c){
      d.appendChild(commentEditor(c.text, text => saveComment(c, text)));
    } else {
      d.appendChild(el('div', 'comment-text', c.text));
      const acts = el('div', 'comment-actions');
      const ed = iconButton('pill sm', 'edit', 'Edit');
      ed.addEventListener('click', () => { commentDraft = c; renderCommentOverlay(); });
      acts.appendChild(ed);
      const del = iconButton('pill sm danger', 'trash', 'Delete');
      // Prose is the one thing here with no undo past the session, and it is the
      // user's writing. Everything else this app does to a PGN is a marker it could put back.
      del.addEventListener('click', async () => {
        if(!await askConfirm('Delete this comment?\n\n' +
                    `"${c.text}"\n\n` +
                    'Any [%tab] decision in the same comment stays.', { ok: 'Delete', danger: true })) return;
        saveComment(c, '');
      });
      acts.appendChild(del);
      d.appendChild(acts);
    }
    box.appendChild(d);
  }

  if(commentDraft === 'new'){
    const d = el('div', 'comment');
    d.appendChild(el('div', 'comment-file', commentCtx.anchorLabel));
    d.appendChild(commentEditor('', text => saveComment(null, text)));
    box.appendChild(d);
  } else if(sans.length && !list.some(c => c.anchor === commentCtx.anchorKey && sans.includes(c.san))){
    // One comment per move: a move that has one is edited, not given a second.
    const add = iconButton('pill wide', 'comment', 'Add a comment');
    add.addEventListener('click', () => { commentDraft = 'new'; renderCommentOverlay(); });
    box.appendChild(add);
  }
}

// A shell may dress the comment box (e.g. the desktop's spelling marks and menus). The phone registers none and keeps its own spellchecker.
const commentEditorHooks = [];
export function registerCommentEditor(fn){ commentEditorHooks.push(fn); }

function commentEditor(initial, onSave){
  const wrap = el('div', 'comment-edit');
  const ta = el('textarea', 'comment-input');
  ta.value = initial || '';
  ta.rows = 3;
  ta.placeholder = 'What to remember about this position…';
  wrap.appendChild(ta);
  for(const fn of commentEditorHooks){
    try { fn(ta, wrap); } catch(e){ console.warn('comment box:', e.message || e); }
  }
  const acts = el('div', 'comment-actions');
  const save = iconButton('pill sm cta', 'check', 'Save');
  save.addEventListener('click', () => onSave(ta.value));
  acts.appendChild(save);
  const cancel = iconButton('pill sm', 'close', 'Cancel');
  cancel.addEventListener('click', () => { commentDraft = null; renderCommentOverlay(); });
  acts.appendChild(cancel);
  wrap.appendChild(acts);
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 0);
  return wrap;
}

// ⚠️ One comment write at a time.
//
// A write walks EVERY file in the deck (41 for the French, yielding between each) and
// then rewrites the ones that changed, which on a phone is a second or two with the
// Save button still live. A second press reads `entry.text` — still the OLD prose, because
// patchComments only runs when the first write lands — so it searches for a comment that
// no longer exists and reports "Nothing written".
//
// So: the entry point refuses to start a second write, and the buttons go dead while
// one is running, which is also the honest signal that something IS happening.
let commentWriting = false;

function setCommentBusy(on){
  commentWriting = on;
  for(const b of $('commentlist').querySelectorAll('button')) b.disabled = on;
}

// `entry` is the comment being changed, or null to add one. An empty `raw` deletes.
function saveComment(entry, raw){
  if(commentWriting) return;                  // a write is already in flight
  const text = PW.cleanProse(raw);
  if((entry && text === entry.text) || (!entry && !text)){
    commentDraft = null;
    renderCommentOverlay();
    return;
  }
  return writeComment({
    // Editing follows the comment to wherever it hangs — which for a comment ABOUT
    // this position ('reach') is one move earlier, so the position key alone would find
    // nothing. A NEW comment hangs wherever the screen's context says: the user's own move in
    // the drill and at the user's own turn on the map, the move that REACHED the position
    // everywhere else. See treeAnchor().
    fenKey: entry ? entry.anchor : commentCtx.anchorKey,
    sans: entry ? [entry.san] : commentCtx.anchorSans,
    oldProse: entry ? entry.text : null,
    newProse: text
  });
}

async function writeComment(q){
  const msg = $('commentmsg');
  const ctx = commentCtx;
  const busy = t => { msg.textContent = t; msg.className = 'msg'; };
  setCommentBusy(true);
  busy(q.oldProse == null ? 'Writing the comment into your files…' : 'Rewriting your files…');
  try {
    const target = await store.getDeck(ctx.deckId);
    const srcs = target.sources || [];
    const fileEdits = [];
    let places = 0, scanned = 0;
    for(const src of srcs){
      const r = PW.commentEdits(src.text, q);
      places += r.places;
      if(r.edits.length)
        fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
      // 41 files is a visible pause otherwise — and a pause with nothing on screen is
      // what made a second press look like the reasonable thing to do.
      busy(`Reading your files… ${++scanned} / ${srcs.length}`);
      await yieldToUI();
    }
    if(!fileEdits.length){
      // Two different failures, and only one of them is about the move. `places` says
      // whether the position and move are in the files at all; when they are, what has
      // gone is the PROSE — someone (or an earlier press of this very button) has
      // already changed it.
      setIconText(msg, 'warn', places
        ? 'Nothing written — this is not the comment that is in your files any ' +
          'more. Close and open it again to see what is there now.'
        : 'Nothing written — that move is not in your PGN files.');
      msg.className = 'msg warntext';
      setCommentBusy(false);
      return;
    }
    // The same verifier the omit marker uses: the file must still parse AND still hold
    // the same cards. A comment edit that changed a move would be caught here.
    const updated = await applyPgnEdits(target, fileEdits, verifyMarkerWrite(target, null),
      () => busy('Writing\u2026'));

    const labels = fileEdits.map(f => fileLabel(f.rel));
    ctx.patch(q, labels);
    commentDraft = null;
    commentWriting = false;              // renderCommentOverlay rebuilds the buttons
    renderCommentOverlay();
    ctx.redraw();
    msg.textContent = q.newProse ? (q.oldProse == null ? 'Comment added.' : 'Comment saved.') : 'Comment deleted.';
    msg.className = 'msg';
    // A delete closes the overlay. What you came here to do is done, the row you were
    // looking at is gone, and the confirmation you would have stayed to read is the
    // line under the board — which now says either the comments that are left or the
    // way back in. (Add and edit keep it open: there is still text on screen to check.)
    if(!q.newProse) $('commentoverlay').hidden = true;
    void updated;
    refreshTabState();                     // deliberately not awaited
  } catch(e){
    setIconText(msg, 'warn', String(e.message || e));
    msg.className = 'msg warntext';
    setCommentBusy(false);
  }
}

// The in-memory list, changed exactly the way the files just were rather than reloaded:
// re-walking every file would blank the overlay for a second on a big deck, and the
// rule that decided the write is the rule that decides this.
//
// It sweeps EVERY card, not this one: a single comment produces two entries when both
// the position before its move and the position after it are cards — a 'plan' note on
// one and a 'reach' comment on the other — and leaving the second stale would show the old
// text on the next card that reaches it.
function patchComments(map, q, labels, newKey, kind){
  if(!map) return;
  if(q.oldProse != null){
    for(const [, list] of map){
      for(let i = list.length - 1; i >= 0; i--){
        const x = list[i];
        if(x.anchor !== q.fenKey || !q.sans.includes(x.san) || x.text !== q.oldProse) continue;
        if(!q.newProse) list.splice(i, 1);
        else { x.text = q.newProse; x.files = [...labels]; }
      }
    }
    return;
  }
  if(!newKey) return;
  const list = map.get(newKey) || [];
  for(const san of q.sans)
    list.push({ key: newKey, anchor: q.fenKey, san, kind,
                text: q.newProse, files: [...labels] });
  map.set(newKey, list);
}

$('commentline').addEventListener('click', () => openCommentOverlay(drillCommentCtx()));
$('commentclose').addEventListener('click', () => { $('commentoverlay').hidden = true; });
$('commentoverlay').addEventListener('click', e => {
  if(e.target === $('commentoverlay')) $('commentoverlay').hidden = true;
});

// In the drill the FEN can only be copied after moving, not before: no Copy FEN while a card
// waits for the user's move; it comes back with the answer.
function drillFenCopy(on){
  const b = cg?.__material?.fenBtn;
  if(b) b.style.visibility = on ? "" : "hidden";   // not `hidden`: the row keeps its height
}

function nextCard(){
  solved = false;
  answerShapes = [];
  clearPrevMove();
  clearCandidates();
  $('feedback').textContent = ''; $('feedback').className = 'feedback';
  $('prompt').classList.remove('answered');
  $('deckline').textContent = '';
  $('afterrow').classList.add('invisible');
  hideCommentLine();
  if(!queue.length) buildQueue();
  if(!queue.length){
    $('prompt').textContent = sessionTotal
      ? `${sessionScope || mix?.every ? 'Variant' : 'Session'} done — ${plural(sessionDone, 'move')} reviewed.`
      : 'Nothing due right now — you are caught up.';
    cg.set({ movable: { color: undefined, dests: new Map() } });
    drillFenCopy(true);
    updateProgressLabel();
    return;
  }
  drillFenCopy(false);
  current = queue.shift();
  if(mix) useDeck(current.deckId);
  chess = new Chess(current.fen);
  // (No prefetch — the drill runs no search; its numbers come from the files.)
  updateProgressLabel();
  const at = lineMarks?.get(current.key);
  // In line mode the generic instruction is the least useful thing the line could say
  // by the third move of a walk; where you are in the variation is the useful thing.
  $('prompt').textContent = at
    ? `${COLOR_LABEL[deck.color]} to move · move ${at.step} of ${at.of} in this line.`
    : mix?.set ? `${mix.set} · ${COLOR_LABEL[deck.color]} to move`
    : mix ? `${COLOR_LABEL[deck.color]} to move — which opening is this?`
    : COLOR_LABEL[deck.color] + ' to move — play your line.';
  if(!mix || mix.set) showDeckName();
  drawClashNote(false);
  cg.set({
    fen: current.fen,
    turnColor: chess.turn() === 'w' ? 'white' : 'black',
    orientation: colorWord,
    lastMove: prevSquares(),
    movable: { free: false, color: colorWord, dests: computeDests(chess), showDests: true },
    draggable: { showGhost: true },
    drawable: { autoShapes: [] },
    events: { move: onUserMove }
  });
  showPrevMove();
  // Called here, in the same task as the set above, so the two land in one frame: the
  // board opens on the position BEFORE the opponent moved rather than flashing this one
  // first. See replayPrevMove().
  replayPrevMove(AUTO_HOLD);
}

// ---------- the move that reached this position ----------
// A card is a position, and a position alone leaves out the one thing that is not in
// the pieces: what the opponent has just done. En passant is the case that proves it —
// the capture is only legal for one move, and you cannot see the pawn arrived from two
// squares away by looking at where it stands. So the move into the card is highlighted
// like any last move, in its OWN color so it is never mistaken for your answer, and a
// button replays it for when the highlight was not enough (or was tapped past).
//
// Only when the position is reached one way in the whole deck — buildDeck drops `prev`
// for a transposition, because a highlight claiming "the opponent just played this" has
// to be true. Both disappear the moment you move: from then on the last move is yours.
//
// Where there IS no single last move, the row says so rather than going blank: nothing
// on screen is indistinguishable from a feature that has failed, and the number is the
// useful part ("three move orders reach this"). Note for the case that prompted all of
// this: a position where en passant is legal carries the target square in its key, and
// only one double step can produce that — so an e.p. card is never one of these.
function prevSquares(){
  const uci = current?.prev?.uci;
  return uci ? [uci.slice(0, 2), uci.slice(2, 4)] : undefined;
}

function showPrevMove(){
  const unanswered = solved === false;
  const on = !!current?.prev?.uci && unanswered;
  const ways = current?.prevWays || 0;
  $('board').classList.toggle('prevmove', on);
  $('replaylast').classList.toggle('gone', !on);

  const note = $('prevnote');
  const say = !on && unanswered && ways > 1;
  // Short enough to stay on ONE line beside the (reserved, invisible) engine switch at
  // 412px: this row is what keeps the board from moving, and a note that wraps defeats
  // the whole arrangement.
  note.textContent = say ? `Reached ${ways} ways · no move to replay` : '';
  note.classList.toggle('gone', !say);
}

function clearPrevMove(){
  cancelReplay();
  $('board').classList.remove('prevmove');
  $('replaylast').classList.add('gone');
  $('prevnote').classList.add('gone');
}

// Back to the position before the opponent moved, then forward again with chessground's
// own animation doing the explaining. The board is a view here — `chess` is never wound
// back — and it is taken out of play for the half second it takes, so a drag that lands
// mid-replay cannot be graded against a position that is not on screen.
//
// This runs BY ITSELF as every card arrives, and the button is the second look. A
// highlight is a claim you have to decode; a move you watch happen is not, and the case
// the whole feature exists for — the double pawn step that made en passant legal — is
// exactly the one where the pieces alone cannot tell you. Waiting for a press would mean the
// explanation only reaches whoever already suspects it is needed.
const AUTO_HOLD = 500;   // the position registers first, then the move plays into it
const TAP_HOLD  = 380;   // the button: you asked for it, so it starts sooner

function replayPrevMove(hold = TAP_HOLD){
  const card = current;
  if(!card?.prev?.uci || replaying || solved !== false) return;
  replaying = true;
  cg.set({ fen: card.prev.fen, lastMove: undefined,
           animation: { enabled: false },
           movable: { color: undefined, dests: new Map() } });
  const forward = () => {
    if(!replaying) return;                             // already finished, or canceled
    cancelReplay();
    if(current !== card || solved !== false) return;   // moved on, or answered meanwhile
    moveSound(card.prev.fen, card.prev.uci);
    cg.set({ fen: card.fen, animation: { enabled: true },
             turnColor: chess.turn() === 'w' ? 'white' : 'black',
             lastMove: prevSquares(),
             movable: { free: false, color: colorWord, dests: computeDests(chess), showDests: true } });
  };
  pendingReplay = forward;
  prevTimer = setTimeout(forward, hold);
}

function cancelReplay(){
  if(prevTimer) clearTimeout(prevTimer);
  prevTimer = 0; pendingReplay = null; replaying = false;
}

$('replaylast').addEventListener('click', () => replayPrevMove());

// Half a second is short, but a board that ignores your first touch is the kind of small
// wrongness that reads as a bug — and with the replay automatic, that touch arrives
// on cards where nothing was pressed. Touching the board during the hold plays the move
// at once and hands the board straight back. Capture phase, and the event stops here:
// chessground binds its own touchstart/mousedown on the element INSIDE #board, so this
// tap is spent on skipping the wait and does not also start a drag from a position that
// is still a frame away from being on screen.
for(const type of ['touchstart', 'mousedown']){
  $('board').addEventListener(type, e => {
    if(!pendingReplay) return;
    e.stopPropagation();
    pendingReplay();
  }, true);
}

// ---------- underpromotion ----------
// No auto-queen: a line whose point is 8=N+ could not be answered AT ALL — the move you
// meant would not be the move the board reported, and nothing on screen would say why.
//
// Queen first, then knight: those are the two that are ever meant. Rook and bishop are
// underneath because an underpromotion to either is a stalemate-avoidance trick, and
// putting them in the way of the queen every time would cost more than it saves.
const PROMO_PIECES = [['q', 'queen'], ['n', 'knight'], ['r', 'rook'], ['b', 'bishop']];

// The rank test first: this runs on every move played anywhere in the app, and all but
// a handful of them never touch the last rank at all.
const isPromotion = (fen, orig, dest) => {
  if(dest[1] !== '8' && dest[1] !== '1') return false;
  const p = new Chess(fen).get(orig);
  return !!p && p.type === 'p';
};

// The picker, drawn INSIDE the board so it can use chessground's own piece sprites
// (`.cg-wrap piece.queen.white`) rather than a second set of images: the pieces you
// choose from are then the pieces you have been looking at.
//
// It hangs off the destination file and runs away from the edge it is on, which is what
// every chess interface does and what the thumb expects. The board underneath is
// veiled, so the pawn chessground has already parked on the last rank is not showing a
// move that has not been decided yet. Tapping the veil cancels — resolves null, and the
// caller puts the position back.
function askPromotion(wrapEl, dest, side, orientation){
  return new Promise(resolve => {
    const file = dest.charCodeAt(0) - 97;                    // 0..7, from the a-file
    const rank = Number(dest[1]) - 1;                        // 0..7, from rank 1
    const col = orientation === 'white' ? file : 7 - file;
    const row = orientation === 'white' ? 7 - rank : rank;   // 0 is the top of the board
    const fromTop = row === 0;

    const veil = el('div', 'promo');
    const strip = el('div', 'promo-strip');
    strip.style.left = (col * 12.5) + '%';
    if(fromTop) strip.style.top = '0';
    else { strip.style.bottom = '0'; strip.style.flexDirection = 'column-reverse'; }

    const done = choice => { veil.remove(); resolve(choice); };
    for(const [letter, name] of PROMO_PIECES){
      const b = el('button', 'promo-opt');
      b.type = 'button';
      b.title = name[0].toUpperCase() + name.slice(1);
      const p = el('piece');
      p.className = `${name} ${side === 'w' ? 'white' : 'black'}`;
      b.appendChild(p);
      b.addEventListener('click', e => { e.stopPropagation(); done(letter); });
      strip.appendChild(b);
    }
    veil.appendChild(strip);
    veil.addEventListener('click', () => done(null));
    wrapEl.appendChild(veil);
  });
}

const sanOf = (fen, uci) => {
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }).san;
  } catch { return uci; }
};

function moveSound(fen, uci){
  let capture = false;
  try { capture = !!new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }).captured; }
  catch { /* the plain sound */ }
  playMove(capture);
}

const uciOf = (fen, san) => {
  try { const m = new Chess(fen).move(san); return m.from + m.to + (m.promotion || ''); }
  catch { return null; }                          // a marker naming a move that is not legal here
};

const arrow = (uci, brush) => ({ orig: uci.slice(0, 2), dest: uci.slice(2, 4), brush });
// Every board draws its arrowheads from markers named after the brush's key, and an SVG
// `url(#id)` takes the FIRST element with that id in the document. With the same keys on
// all four boards, Explore's arrows pointed at the drill's markers, inside a hidden screen,
// and a marker in a hidden screen does not draw: arrows with no heads.
// So each board gets keys of its own.
function ownArrowheads(board, prefix){
  const brushes = board.state.drawable.brushes;
  for(const [name, b] of Object.entries(brushes)) brushes[name] = { ...b, key: prefix + b.key };
  leanArrows(board);
}

// Leaner arrows, the same on the phone and the desktop: 15% thinner, and a slimmer head. Chessground draws its head at a fixed multiple of the line's width, as the path
// 'M0,0 V4 L3,2 Z', so its markers are reshaped as they appear.
const LEAN_HEAD = 'M0,0.5 L3.3,2 L0,3.5 Z';
function leanArrows(board){
  for(const b of Object.values(board.state.drawable.brushes))
    if((b.lineWidth || 10) > 2) b.lineWidth = (b.lineWidth || 10) * 0.85;
  const head = m => m.querySelector('path')?.setAttribute('d', LEAN_HEAD);
  const wrap = board.state.dom?.elements?.wrap;
  if(wrap) new MutationObserver(recs => {
    for(const r of recs) for(const n of r.addedNodes){
      if(n.nodeName === 'marker') head(n);
      else if(n.querySelectorAll) n.querySelectorAll('marker').forEach(head);
    }
  }).observe(wrap, { childList: true, subtree: true });
}

// A move WITH its number, as it is read — `12.Qd2`, `12...Bxf4`, everywhere a move is shown.
// `fen` is the position BEFORE the move, and must carry its move counters — a fenKey
// does not, so a caller holding only one gets the bare SAN back rather than a wrong "1.".
function numberedSan(fen, san){
  if(!san) return san;
  if(!fen || fen.trim().split(/\s+/).length < 6) return san;
  // `4...d5` from the writer → `4. … d5` on screen (TR.blackNo).
  return (PW.formatContinuation(fen, [san]) || san).replace(/^(\d+)\.\.\./, (_, n) => TR.blackNo(n));
}

// One row of the candidate list: color, move, evaluation, and what the color means.
function candRow(cls, san, evalText, note){
  const row = el('div', 'cand ' + cls);
  row.appendChild(el('span', 'cand-san', san));
  row.appendChild(el('span', 'cand-eval', evalText));
  const n = row.appendChild(el('span', 'cand-note', note?.text ?? note));
  // A locked move: "your line · [lock] locked".
  if(note?.locked){ n.append(' · '); n.insertAdjacentHTML('beforeend', inlineIcon('lock')); n.append(' locked'); }
  return row;
}

// The 🔒 goes on the row of the move it locks, so nobody has to guess which move is locked.
// Both render paths use it; the phone only ever takes the files one.
// Clicking the move unlocks it: the 🔒 row is the Unlock button.
function lockRow(row, lock, san){
  // The row only SHOWS the lock; 🔓 Unlock is a button under the list (one place).
  return row;
}
function lockedNote(note, lock, san){
  return lock?.san === san ? { text: note, locked: true } : note;
}

// The moves that matter in this position, worst first:
//
//   red   — what you played, when it was not your line
//   green — your repertoire's move (all of them, if a transposition gives it several)
//   blue  — Stockfish's move, whenever it is not already one of yours
//
// No margin to clear (no threshold hides the engine's move): no distance is worth hiding,
// so every move can be reviewed. The judgment lives in what you DO about the
// disagreement: ignore it, bookmark it to fix on the computer, or omit it for good
// because your move suits you better. Those are decisions a number cannot make.
//
// Evaluations are White-positive throughout, the convention every chess player reads.
// The drill's list comes from the files, so it shows at once: no search, no waiting.
// Side lines: a second move at the user's turn, kept on purpose ([%tab side]). `expected`
// stays the MAIN moves only, so every "files disagree" test (expected.length > 1) is
// untouched; the side moves live in `card.side` and count as right answers too.
const answersOf = card => [...(card?.expected || []), ...(card?.side || [])];
// The drill's rows carry their move numbers: 12.cxd5, 12. … h5.
const cn = san => current ? numberedSan(current.fen, san) : san;

function showCandidates(playedUci, wasCorrect){
  drillFenCopy(true);
  needDecisions();
  const token = ++evalToken;
  const beforeFen = current.fen;
  lastVerdict = { playedUci, wasCorrect, beforeFen, a: null };
  showCommentLine();          // with the feedback, never before the answer

  // ⚠️ THE FILES ONLY, ALWAYS. The drill runs no engine of its own: the results
  // must always be the same, and the best ones. A different result while drilling would
  // lead to a bookmark that shows yet another result when checked; a capped engine
  // disagrees with the deep analysis; and drilling must be fast. So the card shows what the deck's pre-analysis wrote into the PGN — the
  // same numbers the explorer and the bookmarks show — and a position or a move nothing
  // has measured yet simply has no number. Analyzing the deck first is how they come.
  //
  // (No live search for a wrong answer either: it disagreed with the files. The move you
  // played is shown without a number.)
  showThinking(false);
  renderFromFiles(fileAnswer({ sideOptional: true }), playedUci, wasCorrect, beforeFen);
}

// A card drawn from the PGN markers. The only way the drill draws a card.
//
// `ans` may be null — that is a position nothing has measured yet, and the moves are
// laid out without numbers. An empty box after an answer reads as a failure, and the
// moves themselves are worth seeing: they are the repertoire.
function renderFromFiles(ans, playedUci, wasCorrect, beforeFen){
  const box = clear($('candidates'));
  const evalOf = san => ans?.moves.find(m => m.san === san)?.eval || '';
  const fmt = v => (v || '').replace(/-/g, '\u2212');

  // The move you played has no eval unless it happens to be one of yours: a blunder is
  // not in the repertoire, so no marker in the files describes it. That is the agreed
  // cost of keeping evaluations in the PGN — and a second or two of
  // engine time on the desktop is the right price for a bad move anyway.
  const playedSan = wasCorrect ? null : sanOf(beforeFen, playedUci);
  // What the engine wanted, when the marker recorded that it wanted something else.
  const best = ans?.best;
  const disagrees = !!best && !answersOf(current).some(e => e.san === best.san);
  // ⚠️ The live path's rule — and the phone, with no engine, ONLY ever takes this path: the
  // move you played IS the engine's → the red row absorbs the blue one. (No omissions:
  // moves are locked or not.)
  const playedIsBest = disagrees && playedSan === best.san;
  if(!wasCorrect){
    // Stockfish's own choice is not a bad move, only not the user's line: amber, not red.
    box.appendChild(candRow(playedIsBest ? 'bad enginebest' : 'bad', cn(playedSan), fmt(evalOf(playedSan) || (playedIsBest ? best.eval : '')),
      playedIsBest ? "you played — the engine's choice too" : 'you played'));
  }
  const lock = cardValidation();
  const hasSide = !!current.side?.length;
  // A move of the user's without a number says why, in the number's place.
  const mine = (e, note) => {
    const ev = fmt(evalOf(e.san)), row = candRow('good', cn(e.san), ev || 'not analyzed yet', note);
    if(!ev) row.querySelector('.cand-eval').classList.add('none');
    return row;
  };
  for(const e of current.expected)
    box.appendChild(lockRow(mine(e,
      lockedNote(hasSide ? 'your main line' : 'your line', lock, e.san)), lock, e.san));
  for(const e of current.side || [])
    box.appendChild(mine(e, 'your side line'));

  if(disagrees && !playedIsBest){
    // A lock grays every other move, as the computer's path does. Only the locked move carries
    // the 🔒; the others are just gray.
    box.appendChild(candRow(lock ? 'better overruled' : 'better', cn(best.san), fmt(best.eval), "Stockfish's choice"));
  }
  // After a right answer that is Stockfish's choice too: its second one.
  const second = wasCorrect && !disagrees && ans?.second
    && !answersOf(current).some(e => e.san === ans.second.san) ? ans.second : null;
  if(second)
    box.appendChild(candRow(lock ? 'better overruled' : 'better', cn(second.san), fmt(second.eval), "Stockfish's second choice"));
  drawAnswerArrows(playedUci, wasCorrect, playedIsBest, playedIsBest ? null : disagrees ? best : second, !!lock);

  // With no live search, "nothing measured yet" is said rather than left blank —
  // the way to get the numbers is to analyze the deck first.
  showStoredNote(true, ans ? `from your files · ${ans.engine || 'engine'}` +
                             `${ans.depth ? ' depth ' + ans.depth : ''}`
                           : 'not analyzed yet · analyze this deck to see the numbers');
  offerMarks(null, disagrees, beforeFen, disagrees ? best.san : null,
             null, cardValidation(),
             disagrees ? { san: best.san, eval: fmt(best.eval) } : null);
}

// The rows' moves as arrows, each in its row's color. After a right answer too, over the board
// as it stands once the move is played.
function drawAnswerArrows(playedUci, wasCorrect, playedIsBest, engineMove, locked){
  const shapes = [];
  const engineUci = engineMove && uciOf(current.fen, engineMove.san);
  if(engineUci) shapes.push(arrow(engineUci, locked ? 'paleGrey' : 'blue'));
  if(!wasCorrect) shapes.push(arrow(playedUci, playedIsBest ? 'yellow' : 'red'));
  for(const e of answersOf(current)) shapes.push(arrow(e.uci, 'green'));
  answerShapes = shapes;
  cg.set({ drawable: { autoShapes: shapes } });
}

function renderCandidates(a, playedUci, wasCorrect, beforeFen, { stored = false } = {}){
  const box = clear($('candidates'));
  // Where the numbers came from, when it is not a search you just watched happen.
  showStoredNote(stored);
  const fmt = s => s && s.cp !== undefined ? E.formatEval(s.cp, s.mate, deck.color) : '—';

  // Is the engine's move worth a row of its own? Only one test survives: is it already
  // one of the repertoire's answers? If it is, the green row has said it.
  //
  // Not also "BETTER" (lossCp > 0): that hides the engine whenever the two moves come out
  // level, which reads like an engine that is not working, and two moves with the same
  // eval should still allow a bookmark. So the only question is whether Stockfish would
  // play something else; how much it is worth is what the two evaluations are for.
  // Already checked properly. The card still shows everything; it just stops arguing.
  const validated = cardValidation();

  const inRepertoire = answersOf(current).some(e => e.uci === a.best.uci);
  const disagrees = !inRepertoire;
  const bestSan = disagrees ? sanOf(beforeFen, a.best.uci) : null;

  // The move you played can BE the engine's, and with no threshold to hide it
  // that is the common shape of a wrong answer: you play the natural move, your
  // repertoire wants something sharper, and Stockfish agrees with your instinct. Two
  // rows and two arrows for one move read as a bug, so the red row absorbs the blue
  // one — the disagreement is still real, so the buttons below stay.
  const playedIsBest = disagrees && playedUci === a.best.uci;

  // The other shape of a wrong answer: Stockfish plays YOUR line — so there is no blue row and no
  // loss to report — and the move you played scores exactly the same
  // anyway. Two moves the user can apparently both play, and which of them belongs in
  // the repertoire is a question for a board with a database on it, not for a card at
  // 09:12. So the bookmark is offered here too, and it writes down the USER's move (see
  // offerMarks) — as does Omit, for the case where the question is not open at all and
  // the user simply knows which one to play.
  //
  // Judged on the printed numbers, like every other claim the card makes (E.playedStanding).
  // 'ahead' rides along because the fallback ruler can still put the user's move above the
  // line, and "yours actually scores better, and there is no button" would read as a bug.
  const playedSan = wasCorrect ? null : sanOf(beforeFen, playedUci);
  const levelPlayed = !wasCorrect && !disagrees &&
    ['level', 'ahead'].includes(E.playedStanding(a, deck.color));
  if(!wasCorrect){
    box.appendChild(candRow(playedIsBest ? 'bad enginebest' : 'bad', cn(playedSan), fmt(a.played),
      playedIsBest ? "you played — the engine's choice too" : 'you played'));
  }

  const hasSide = !!current.side?.length;
  const yours = hasSide ? 'your main line' : 'your line';
  for(const e of current.expected){
    const score = a.expected.find(x => x.uci === e.uci);
    const isEngine = e.uci === a.best.uci;
    box.appendChild(lockRow(candRow('good', cn(e.san), fmt(score),
      lockedNote(isEngine ? `${yours} — the engine's choice too` : yours, validated, e.san)), validated, e.san));
  }
  for(const e of current.side || []){
    const score = a.expected.find(x => x.uci === e.uci);
    box.appendChild(candRow('good', cn(e.san), fmt(score),
      e.uci === a.best.uci ? "your side line — the engine's choice" : 'your side line'));
  }

  if(disagrees && !playedIsBest){
    // "prefers" is a claim about the numbers, so it is only made when the numbers
    // support it — and the numbers that count are the two on screen, not the raw
    // centipawns (see E.bestStanding), so a difference the card does not print is not
    // announced either.
    //
    // The third state, `behind`, is the engine's move printing BELOW the repertoire's.
    // That cannot happen for the ordinary card: choice and numbers come out
    // of one ranked search, so the top row is the top number by construction. It stays
    // for the one case that outlives it — a move scored by the fallback search because
    // the ranked one could not be had — where the card must still say something true.
    //
    // "better", not "higher": evaluations print White-positive, so on a Black deck the
    // better move for you is the SMALLER number, and "higher" would be read off the
    // screen and found false.
    // A lock overrules this row, and the row is GRAYED rather than removed: a card that
    // quietly hides a disagreement leaves you no way to notice the day the lock is wrong.
    // What changes is which verdict counts, not whether you get to see the other one.
    const standing = E.bestStanding(a, deck.color);
    const row = candRow(validated ? 'better overruled' : 'better',
                        cn(bestSan), fmt(a.best),
                        validated ? "Stockfish's choice"
                                 : standing === 'ahead'  ? 'Stockfish prefers'
                                 : standing === 'behind' ? "Stockfish's choice — yours scores better"
                                                         : "Stockfish's choice");
    box.appendChild(row);
  }

  // Arrows only while the board still shows the card position — that is the wrong-answer
  // case. After a correct answer the board has moved on, and an arrow drawn from a square
  // the piece has already left explains nothing. A locked line gets no blue arrow.
  if(!wasCorrect){
    const shapes = [arrow(playedUci, 'red'), ...current.expected.map(e => arrow(e.uci, 'green'))];
    if(disagrees && !validated && !playedIsBest) shapes.push(arrow(a.best.uci, 'blue'));
    answerShapes = shapes;
    cg.set({ drawable: { autoShapes: shapes } });
  }

  offerMarks(a, disagrees, beforeFen, bestSan,
             levelPlayed ? { san: playedSan } : null, validated);
}

// What you can DO about the question the card leaves open, under the candidate list.
// Two questions can be open:
//
//   a disagreement — Stockfish would play something else.
//   a level move   — Stockfish plays your line and what you played scores the same.
//
// Both offer the same two answers, and the distinction between them is the USER's, not
// the app's: omit only when you know you prefer the other move; otherwise bookmark it to
// compare both lines.
//
// Deliberate: a level card offers both too. The marker records the user's judgment about
// a move, whatever suggested it, and two moves that score the same are the purest case.
//
// Either way, three states and only ever one of them:
//
//   nothing yet   — the buttons above
//   bookmarked    — a note saying so, and no button. Flagging the same position twice
//                   adds nothing to the to-do list, and the second visit is exactly
//                   when you would have forgotten you had already flagged it.
//   omitted       — a note pointing at the grayed row, which carries the undo
// `a` may be NULL. The phone has no engine, so this row has to work with no analysis at
// all — and the bookmark button is offered ALWAYS, not only when something disagreed. A card with no question open still gets
// one, because "I am not sure about this" is a thing you know without being told.
// `fileFlag` = { san, eval } when the move being weighed comes from a PGN marker rather
// than from a live search — the two paths need the same buttons and the same adoptable,
// and only the source of the numbers differs.
function offerMarks(a, disagrees, beforeFen, bestSan, levelPlayed, validated,
                    fileFlag = null){
  const row = clear($('markrow'));
  adoptable = null;
  row.classList.remove('invisible');

  // A move already checked by a stronger engine, or by this one deeper, is settled: the
  // question the buttons answer has been answered, and better than this search can
  // answer it. So the row carries the verdict instead of an argument — and it is shown
  // even when nothing disagreed, because "this one is done" is worth knowing on its own.
  //
  // ⚠️ Nothing here writes a validation. A drill that stamped its own depth-14 opinion
  // into the files would fill the repertoire with weak validations and defeat the whole
  // point; markers come from a deliberate act elsewhere. See PW.formatOkMarker.
  // A verdict is worth showing whatever else the row does, so this does not return:
  // the button below still follows it. Disagreeing with a recorded verdict is exactly
  // the kind of doubt worth writing down.
  // Two dynamic buttons at the bottom only: Lock ↔ Unlock and
  // Bookmark ↔ Delete bookmark, nothing else in this row and no notice under the board.
  if(isArchived(deckId)){ /* read-only: no buttons */ }
  else if(validated){
    const ul = iconButton('pill sm lockbtn locked', 'unlock', 'Unlock');
    ul.title = `Unlock ${validated.san}: Stockfish's suggestions here count again.`;
    ul.addEventListener('click', () => unlockMove(validated));
    row.appendChild(ul);
  } else if(current.expected.length === 1){
    const lk = iconButton('pill sm lockbtn', 'lock', 'Lock');
    lk.title = `Lock ${current.expected[0].san} as your line: Stockfish's suggestions here stop counting.`;
    lk.addEventListener('click', () => lockMove(current.expected[0].san));
    row.appendChild(lk);
  }
  if(isArchived(deckId)) return;

  // Which move the mark is about: the engine's when it wants one, the user's own when the two
  // score the same — and NOTHING at all when there is no engine to have an opinion, or
  // it simply had nothing to say. That last case is the manual bookmark.
  const flagged = !a ? (fileFlag ? { san: fileFlag.san, fileEval: fileFlag.eval,
                                     kind: 'engine', lossCp: 0 } : null)
    : disagrees
    ? { san: bestSan, score: a.best, kind: 'engine', lossCp: a.lossCp }
    : levelPlayed
    ? { san: levelPlayed.san, score: a.played, kind: 'played',
        // What the move played gives up against the user's line — nothing, by construction, but the
        // fallback ruler can put a centipawn or two either way and "gives up −0.02
        // pawns" is not a sentence. Same floor-at-zero meaning as a.lossCp.
        lossCp: Math.max(0, (a.topExpected?.cp ?? 0) - (a.played?.cp ?? 0)) }
    : null;

  // An eval is written down only when one was actually computed. With no engine every
  // move reads '—', which is the truth and is what the bookmark file then says.
  const evalOf = uci => {
    const x = a?.expected.find(e => e.uci === uci);
    return x ? E.formatEval(x.cp, x.mate, deck.color) : '—';
  };
  adoptable = {
    deckId,
    card: { key: current.key, fen: current.fen },
    repertoire: current.expected.map(e => ({ san: e.san, eval: evalOf(e.uci) })),
    suggested: flagged
      ? { san: flagged.san,
          eval: flagged.score
            ? E.formatEval(flagged.score.cp, flagged.score.mate, deck.color)
            : (flagged.fileEval || '—') }
      : null,
    lossCp: flagged ? flagged.lossCp : 0,
    kind: flagged ? flagged.kind : 'manual'
  };

  const existing = BM.findAt(bookmarkList, deckId, current.key);
  if(existing){
    const un = iconButton('pill sm danger', 'bookmarkOff', 'Delete bookmark');
    un.title = 'Take this position off the bookmarks';
    un.addEventListener('click', () => unbookmark(existing.id));
    row.appendChild(un);
    return;
  }

  const bm = iconButton('pill sm', 'bookmark', 'Bookmark');
  bm.title = !flagged
    ? 'Write this position down to look at on the computer'
    : disagrees
    ? 'Add this line to the to-do list in your repertoire folder'
    : 'Note your move down and compare the two lines later';
  bm.addEventListener('click', bookmarkMove);
  row.appendChild(bm);

  // ❌ No omissions at all: moves can only be locked or unlocked.
}

// Async: a promotion stops here and waits for the picker. Chessground does
// not await this handler and does not need to — the board is already showing the pawn
// on the last rank, and the veil sits over it until the choice is made.
async function onUserMove(orig, dest){
  if(solved || replaying) return;          // one answer per card, right or wrong
  clearPrevMove();
  let promo = '';
  if(isPromotion(current.fen, orig, dest)){
    const card = current;
    promo = await askPromotion($('board'), dest, deck.color, colorWord);
    // Canceled, or the card moved on underneath the picker (a Next tapped through the
    // veil cannot happen, but a session ending or a route change can). Put the position
    // back and grade nothing: no move was chosen, so no move was played.
    if(promo === null || current !== card || solved === true){
      if(current === card)
        cg.set({ fen: current.fen, turnColor: colorWord,
                 movable: { free: false, color: colorWord,
                            dests: computeDests(chess), showDests: true } });
      return;
    }
  }
  const uci = orig + dest + promo;
  const correct = answersOf(current).some(e => e.uci === uci);
  moveSound(current.fen, uci);
  if(correct){
    solved = true;
    chess.move({ from: orig, to: dest, promotion: promo || 'q' });
    cg.set({ fen: chess.fen(), movable: { color: undefined, dests: new Map() },
             lastMove: [orig, dest], drawable: { autoShapes: [] } });
    // No line of its own, right or wrong: the arrows and the rows below name the moves.
    $('prompt').classList.add('answered');
    sessionDone++; updateProgressLabel();
    grade(Rating.Good, true);
    showCandidates(uci, true);
    $('afterrow').classList.remove('invisible');
    revealOpening();
  } else {
    // Snap back and show the answer as an arrow. The board is there to be read now, not
    // played on: the way on is Next.
    solved = 'wrong';
    cg.set({ fen: current.fen, turnColor: colorWord,
             movable: { color: undefined, dests: new Map() } });      // arrows: renderFromFiles
    $('prompt').classList.add('answered');
    sessionDone++; updateProgressLabel();
    grade(Rating.Again, false);
    showCandidates(uci, false);
    $('afterrow').classList.remove('invisible');
    revealOpening();
  }
}

// The deck's name, above the board. "Deck:", because a deck can hold other openings too. Train
// all asks which opening it is, so there the name waits for the answer; its line keeps its place.
function showDeckName(){ $('deckline').textContent = `Deck: ${deck.opening}`; }
function revealOpening(){
  showDeckName();
  drawClashNote(true);
}

// Two transposing lines that answer the same position differently (a "Files disagree"
// bookmark) are a repertoire error until fixed. No message before the answer: the user just
// chooses a move. After it, the card shows that both moves count as correct, and which they are.
function drawClashNote(answered){
  const note = $('clashnote');
  const sans = current?.expected?.length > 1 ? current.expected.map(e => e.san) : null;
  note.hidden = !sans || !answered;
  if(note.hidden) return;
  // One line: the rows above name the moves.
  note.textContent = `${sans.length === 2 ? 'Both' : 'All'} green moves are correct.`;
}

// Progressive: a move seen for the first time opens the next move on its lines,
// and those join THIS session at random places further on, so a line grows while you
// train instead of waiting for tomorrow. One deck at a time; across decks the next queue
// picks them up.
function unlockNext(key){
  if(mix || sessionScope || learnMode(deck.id) !== 'progressive') return;
  const have = new Set(queue.map(c => c.key));
  for(const k of S.nextOnLines(deck.lines || [], key)){
    if(progress[k] || have.has(k) || sessionSeen.has(k)) continue;
    const c = deck.cards.find(x => x.key === k);
    if(!c) continue;
    const at = Math.floor(Math.random() * (queue.length + 1));
    queue.splice(at, 0, c);
    have.add(k);
  }
}

async function grade(rating, ok){
  const now = new Date();
  // Held before the await: in a session across decks "Next" can move `deckId` on
  // before the folder save below is scheduled.
  const id = deckId;
  const prior = progress[current.key];
  const isNew = !prior;

  // Completing a line means seeing its LAST unseen position — count it on the day it
  // happened, before this review is written into `progress`.
  let linesCompleted = 0;
  if(isNew){
    for(const l of deck.lines || []){
      if(!l.keys.includes(current.key)) continue;
      if(l.keys.every(k => k === current.key || progress[k])) linesCompleted++;
    }
  }

  sessionSeen.add(current.key);
  const card = prior ? reviveCard(prior) : createEmptyCard(now);
  const res = F.repeat(card, now)[rating].card;
  progress[current.key] = serializeCard(res);
  if(isNew) unlockNext(current.key);
  deckHistory = { ...deckHistory,
    days: S.recordReview(deckHistory.days || {}, now, ok, { isNew, linesCompleted, direct: !mix, device: thisDevice }) };
  renderGoalMini();                        // before the awaits: the ring is the count
                                           // that just changed, not a report from disk
  // ⚠️ And the counter beside the rings, for the same reason and in the same breath: it
  // reads TODAY's tally for this deck, which is the line above. Drawn from the callers
  // before this ran, it would always be one answer behind.
  updateProgressLabel();
  await Promise.all([
    store.putProgress(id, progress),
    store.putHistory(id, deckHistory)
  ]);
  scheduleFolderSave(id);
}
// ts-fsrs cards hold Date objects; persist as ISO strings and revive.
function serializeCard(c){ return { ...c, due: c.due.toISOString(), last_review: c.last_review ? c.last_review.toISOString() : undefined }; }
function reviveCard(c){ return { ...c, due: new Date(c.due), last_review: c.last_review ? new Date(c.last_review) : undefined }; }

// ================================================================
// Bookmarks — "fix this line later"
// ================================================================
// Bookmarks never write to a PGN (the PGN editor does that). A bookmark is a to-do list: this position, this
// move, this better move, and every file and move-order that reaches it. The files are
// only ever READ, and the list goes into .tabiya/ next to the progress files, so
// folder sync carries it to the computer where the repertoire is actually edited.
//
// Locating the position is the part worth doing properly. A card knows the basenames
// of the files it came from, but a repertoire reaches the same position through
// several move orders, and "Nf3.pgn" on its own still leaves you scanning the file.
// So each source is walked and every occurrence reported with the moves leading to it.

function placesFor(target, fenKey, sans){
  return placesForMany(target, sans.map(san => ({ fenKey, san })))
    .flat();
}

// Every query answered in one pass per file — see findMoves. Returns one place-list
// per query, in order.
function placesForMany(target, queries){
  const out = queries.map(() => []);
  if(!queries.length) return out;
  for(const src of target.sources || []){
    const hits = findMoves(src.text, queries);
    for(let i = 0; i < queries.length; i++)
      for(const h of hits[i])
        out[i].push({ path: src.path, line: h.line, inVariation: h.inVariation });
  }
  return out;
}

// Recompute where each bookmark's position lives. Two reasons to run it:
//
//  - repair. Early versions wrote every bookmark with an EMPTY places list, because
//    the PGN walker gave up on a file starting with a byte-order mark (see
//    pgnlocate.js). Such bookmarks say "position not located"; they are all
//    locatable, and none of them should have to be made again to say so.
//  - freshness. Once a line is actually fixed on the computer, the place stops
//    existing — and a to-do list that still points at it is worse than one that admits
//    it has lost the position.
//
// `onlyEmpty` is the repair pass: it is the one worth running when the bookmark screen
// opens, where the cost has to be paid while someone is looking at it.
async function refreshPlaces(list, { onlyEmpty = false } = {}){
  const targets = onlyEmpty ? list.filter(b => !b.places?.length) : list;
  if(!targets.length) return { list, changed: false };

  // Grouped by deck, and every bookmark in a deck answered in ONE pass over its PGN
  // files. Per-bookmark walking took about a second for a real list on a laptop, which
  // is several on a phone — and this runs while the user is looking at the screen.
  const wanted = new Set(targets);
  const byDeck = new Map();
  for(const b of list)
    if(wanted.has(b)){
      if(!byDeck.has(b.deckId)) byDeck.set(b.deckId, []);
      byDeck.get(b.deckId).push(b);
    }

  const places = new Map();          // bookmark -> its recomputed place list
  for(const [id, marks] of byDeck){
    const target = await store.getDeck(id);
    if(!target) continue;
    // One query per (bookmark, repertoire move); a bookmark's places are the union of
    // the hits for every move it flagged, which is almost always exactly one.
    const queries = [];
    const spans = [];
    for(const b of marks){
      const from = queries.length;
      for(const r of b.repertoire) queries.push({ fenKey: b.fenKey, san: r.san });
      spans.push([b, from, queries.length]);
    }
    const found = placesForMany(target, queries);
    // A place names its reply when the bookmark weighs more than one: on a
    // conflict, WHICH move order plays which reply is the whole point of the card.
    for(const [b, from, to] of spans) places.set(b, found.slice(from, to).flatMap((ps, i) =>
      b.repertoire.length > 1 ? ps.map(p => ({ ...p, san: b.repertoire[i].san })) : ps));
  }

  let changed = false;
  const out = list.map(b => {
    if(!places.has(b)) return b;
    const next = places.get(b);
    if(JSON.stringify(next) === JSON.stringify(b.places || [])) return b;
    changed = true;
    return { ...b, places: next };
  });
  return { list: out, changed };
}

// The mark row, while one of its buttons is working. A PGN write is not a save into a
// database: for every file of the deck the position is searched for, and every file
// that carries it is written to a temp, read back, verified and swapped into place.
// That is seconds on a phone, and a screen that says nothing for the duration leaves the
// user wondering what is happening. So the buttons give their row over to a message and a bar for as long as it takes.
//
// Returns a `step` to call as the work advances; the row is redrawn from the verdict
// (redrawVerdict) once it finishes, which is what puts the buttons back.
function markBusy(text){
  const row = clear($('markrow'));
  row.classList.remove('invisible');
  const note = el('span', 'marknote', text);
  const bar = el('progress', 'markbar');
  bar.max = 1;                       // no `value` yet: an indeterminate bar, which is
  row.appendChild(note);             // the honest picture until there is a count
  row.appendChild(bar);
  return (label, done, total) => {
    note.textContent = label;
    if(total){ bar.max = total; bar.value = done; }
    else bar.removeAttribute('value');
  };
}

async function bookmarkMove(){
  const plan = adoptable;
  if(!plan) return;

  // Locating the position across the deck's files is the slow part here, and it is not
  // interruptible — say so before starting it rather than after. No per-file count:
  // one bookmark searching for one position is a fraction of what an omit does, and an
  // indeterminate bar is the honest picture of it.
  markBusy('Looking for the position in your files…');
  await yieldToUI();
  const target = await store.getDeck(plan.deckId);
  const sans = plan.repertoire.map(r => r.san);
  const bm = BM.makeBookmark({
    deck: target, card: plan.card,
    repertoire: plan.repertoire, suggested: plan.suggested,
    lossCp: plan.lossCp, kind: plan.kind,
    places: placesFor(target, plan.card.key, sans),
    when: new Date().toISOString()
  });

  bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, bm));
  await exportBookmarks(bookmarkList);

  // Short enough to stay on ONE line at 412px: this sits directly above the candidate
  // rows, and a message that wraps pushes the board up mid-drill. Where the file lives
  // is the bookmark screen's job to explain, not this line's.
  // No "🔖 Bookmarked" line: the button turning into "Remove bookmark" says it.
  redrawVerdict();
}

// One tap, no confirm, Undo in the line that follows (the rule for writes with an Undo).
// One write: the ok markers out of every file. The bookmark is not part of it — the
// Bookmark button beside it does that, when the user wants one.
async function lockMove(san){
  if(!current) return;
  const fenKey = current.key, id = deckId;
  markBusy(`Locking ${san} in your files\u2026`);
  try {
    await yieldToUI();
    const r = await lockFromFiles(await store.getDeck(id), fenKey, san);
    if(deck?.id === r.deck.id) refreshSessionMarks(r.deck);
    refreshTabState();                     // deliberately not awaited
    redrawVerdict();                       // the button turns into 🔓 Unlock (no notice)
  } catch(e){
    setIconText($('feedback'), 'warn', String(e.message || e));
    $('feedback').className = 'feedback bad';
    redrawVerdict();
  }
}

async function unlockMove(ok){
  if(!current) return;
  const fenKey = current.key, id = deckId;
  markBusy(`Unlocking ${ok.san} in your files…`);
  try {
    await yieldToUI();
    let target = await store.getDeck(id);
    const fileEdits = [];
    for(const src of target?.sources || []){
      const r = PW.removeOkEdits(src.text, [{ fenKey, san: ok.san }]);
      if(r.edits.length) fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
    }
    if(!fileEdits.length){
      setIconText($('feedback'), 'warn', `The lock on ${ok.san} was not found in your files — nothing written.`);
      $('feedback').className = 'feedback bad';
      redrawVerdict();
      return;
    }
    target = await applyPgnEdits(target, fileEdits, verifyMarkerWrite(target, null));
    if(deck?.id === target.id) refreshSessionMarks(target);
    refreshTabState();                     // deliberately not awaited
    // No notice and no Undo line: the button turns into 🔒 Lock, which is the undo.
    redrawVerdict();
  } catch(e){
    setIconText($('feedback'), 'warn', String(e.message || e));
    $('feedback').className = 'feedback bad';
    redrawVerdict();
  }
}

// The decisions the drill reads out of the deck's files: the locks and the evals (there
// are no omissions: moves are locked or not).
// The board comes first: a big deck's files take a second to parse on a phone, and nothing
// needs them before the answer. They are parsed one by one behind the first card, and
// needDecisions() finishes whatever is left when an answer comes sooner.
let decisionsPending = null;
function refreshSessionMarks(deckRec){
  decisionsPending = deckRec;
  const todo = (deckRec.sources || []).filter(src => !tabCache.has(src));
  const step = () => {
    if(decisionsPending !== deckRec) return;
    const src = todo.shift();
    if(!src) return needDecisions();
    try { tabOf(src); } catch { /* readDecisions meets it again */ }
    setTimeout(step, 0);
  };
  afterPaint(step);
}
function needDecisions(){
  const d = decisionsPending;
  if(!d) return;
  decisionsPending = null;
  readDecisions(d);
}

async function unbookmark(id){
  bookmarkList = await store.editBookmarks(cur => BM.remove(cur, id));
  await exportBookmarks(bookmarkList);
  redrawVerdict();                         // the button turns back into 🔖 Bookmark
}

// Redraw the verdict already on screen after a mark changes, so the row grays (or
// un-grays) and the buttons become the note without the card moving underneath.
function redrawVerdict(){
  if(!lastVerdict) return;
  if(lastVerdict.a){
    renderCandidates(lastVerdict.a, lastVerdict.playedUci, lastVerdict.wasCorrect,
                     lastVerdict.beforeFen);
    return;
  }
  // No analysis to redraw — the engine is off, or missing. The row would otherwise be left
  // holding the "looking for the position…" message that markBusy put there, which
  // happens on EVERY manual bookmark. Lay the card out again from the
  // top: showCandidates is the one path that knows how to draw a card without numbers.
  showCandidates(lastVerdict.playedUci, lastVerdict.wasCorrect);
}

// ---------- promoting a deck's own measurements to bookmarks ----------
//
// Creates the bookmarks automatically from the threshold. It deliberately reads
// the FILES rather than a run's results — so it salvages every analysis already paid
// for, and re-runs at a different threshold in seconds. See bookmarks.js for the shape
// of the finding and why it is one per position.
//
// Four reasons a finding is NOT promoted, and each is a different kind of "already
// answered" rather than a failure:
//
//   not drilled — the marker sits on a move the drill does not ask (notDrilled below);
//               settledIn would call such a bookmark 'replaced' the moment it was made,
//               so making it is pure churn.
//   validated — a [%tab ok …] already stands on that move. The user has settled it with
//               a deliberate act, and a measurement does not get to reopen a judgment.
//   existing  — a bookmark already stands at that POSITION, whatever move it flagged.
//               BM.findAt and not the id, because a manual or played bookmark on the
//               same board carries different sans and so a different id — and the
//               second copy would be a duplicate of a question already written
//               down. Its kind and history are left exactly as they are.
//   below     — the gap is under the threshold. Counted, because "44 found, 6
//               bookmarked" is a sentence about the threshold and "6 bookmarked" is not.
//
// ⚠️ The whole list goes to putBookmarks and exportBookmarks, never the deck's slice:
// writing a filtered list to .tabiya/bookmarks.md deletes every other deck's bookmarks
// from the file. A deck scope is a VIEW, never a data boundary.
// The count is split by what the move really is, and none of them says "no longer" (that
// would read as leftovers Tabiya failed to clean; these are markers a deck run measured on purpose):
//   firstMove — the side's first move (never a card: `isFirstMove` in repertoire.js)
//   sideLine  — a side line ([%tab side]). 📌 The Better moves threshold compares the MAIN
//               move only; a side line is a choice already made at that position.
//               The position's card offers the side line instead.
//   offTree   — anything else the drill does not ask there: a reference variation at the
//               user's move, a move marked ? / ?!, or a position no longer in the deck
const FIRST_MOVE_KEYS = (() => {
  const c = new Chess(), keys = new Set([posKey(c.fen())]);
  for(const m of c.moves()){ const n = new Chess(); n.move(m); keys.add(posKey(n.fen())); }
  return keys;
})();
const NOT_DRILLED_0 = () => ({ firstMove: 0, sideLine: 0, offTree: 0 });
function notDrilled(card, d){
  if(card?.expected.some(e => e.san === d.san)) return null;
  if(!card && FIRST_MOVE_KEYS.has(d.fenKey)) return 'firstMove';
  if(card?.side?.some(e => e.san === d.san)) return 'sideLine';
  return 'offTree';
}

// `reopenPawns`: a decision is worth revisiting when a deeper search changes it notably, so a
// 🔒 locked move is never bookmarked, EXCEPT when a deeper (or newer-Stockfish) search than the
// lock's own finds it costing at least this much. 0 = never. Locking it again at the
// new depth closes the question until a deeper search.
export async function promoteEvalBookmarks(deckRec, { thresholdPawns = 0.1, reopenPawns = 0 } = {}){
  if(!deckRec) return null;

  // One walk per file for both kinds — the measurements and the validations that veto
  // them — because scanning the deck twice for two questions about the same comments
  // is the slow half of this function done twice.
  const evals = [];
  const validated = new Map();                // fenKey|san -> its lock marker(s)
  for(const src of deckRec.sources || []){
    const tab = PW.collectTab(src.text);
    evals.push(...tab.evals);
    for(const k of tab.oks){
      const id = `${k.fenKey}|${k.san}`;
      validated.set(id, [...(validated.get(id) || []), k]);
    }
    await yieldToUI();
  }
  const reopenCp = Math.round((Number(reopenPawns) || 0) * 100);
  // Reopened: the gap was measured at the depth in Settings (or deeper), and every lock on the move
  // is shallower than that depth (or from an older Stockfish). Measured against the SETTING, not the
  // depth a search happened to stop at: with "until it settles" one search stops at 30 and the next
  // at 33, and a lock made again at 30 must close the question, not reopen at every run.
  const minDepth = E.getDepth(), engineNow = E.engineId();
  const reopens = (d, locks) => reopenCp > 0 && d.lossCp >= reopenCp && (d.depth || 0) >= minDepth
    && locks.every(ok => !PW.okStands(ok, engineNow, minDepth));

  const found = BM.disagreements(evals, deckRec.color, thresholdPawns);
  const all = BM.disagreements(evals, deckRec.color, 0);
  const byKey = new Map((deckRec.cards || []).map(c => [c.key, c]));
  const list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)

  const skipped = { ...NOT_DRILLED_0(), validated: 0, existing: 0, below: all.length - found.length, reopened: 0 };
  const wanted = [];
  for(const d of found){
    const card = byKey.get(d.fenKey);
    const off = notDrilled(card, d);
    if(off){ skipped[off]++; continue; }
    const locks = validated.get(`${d.fenKey}|${d.san}`);
    if(locks && !reopens(d, locks)){ skipped.validated++; continue; }
    if(BM.findAt(list, deckRec.id, d.fenKey)){ skipped.existing++; continue; }
    if(locks) skipped.reopened++;
    wanted.push({ d, card, reopened: !!locks });
  }
  if(!wanted.length) return { added: 0, found: found.length, ...skipped, list };

  // One pass over every file for every new bookmark's places, the same batching
  // refreshPlaces uses: per-bookmark walking takes about a second for a real list
  // on a laptop, and this can be asked for forty at once.
  const places = placesForMany(deckRec, wanted.map(({ d }) => ({ fenKey: d.fenKey, san: d.san })));
  const when = new Date().toISOString();
  let out = list;
  wanted.forEach(({ d, card, reopened }, i) => {
    const b = BM.makeBookmark({
      deck: deckRec, card,
      repertoire: [{ san: d.san, eval: d.evalText }],
      suggested: { san: d.bestSan, eval: d.bestEval },
      lossCp: d.lossCp, kind: 'engine',
      places: places[i], when
    });
    // Reopened at the Settings depth: only a lock at least that deep settles it (BM.settledIn).
    out = BM.upsert(out, reopened ? { ...b, reopened: { depth: minDepth, engine: engineNow || null } } : b);
  });
  out = await store.putBookmarks(out, bmBase);
  bookmarkList = out;
  await exportBookmarks(out);
  return { added: wanted.length, found: found.length, ...skipped, list: out };
}

// ---------- the lines that simply go badly ----------
//
// Finds lines where the deck's side reaches a given negative eval, so suboptimal lines can
// be seen and pruned.
//
// The same salvage shape as promoteEvalBookmarks above — one walk of the deck's files,
// every number already on disk, no engine — asking the OTHER question. See
// BM.weakPositions for why the two are not the same question and must not be merged: a
// disagreement is "there is a better move HERE", a weak position is "this line goes
// badly", and the second can be true with no better move anywhere near it.
//
// ⚠️ It needs the deck to have been analyzed. Nothing else here can produce a [%tab e …]
// marker, so on a folder that has never been through "Analyze this deck with Stockfish"
// this finds nothing and says so — which is a different sentence from "your lines are
// fine", and it says the right one.
//
// The same four vetoes, and `existing` carries a consequence worth knowing: a finding
// deleted off the bookmarks screen comes back the next time this is run, because
// deleting a bookmark is not a record of a decision — the PGN files are, and they still
// say the same thing. Settling one for good means changing the line.
export async function promoteWeakBookmarks(deckRec, { thresholdPawns = 0.6 } = {}){
  if(!deckRec) return null;

  const evals = [];
  const validated = new Set();
  for(const src of deckRec.sources || []){
    const tab = PW.collectTab(src.text);
    evals.push(...tab.evals);
    for(const k of tab.oks) validated.add(`${k.fenKey}|${k.san}`);
    await yieldToUI();
  }

  const found = BM.weakPositions(evals, deckRec.color, thresholdPawns);
  const byKey = new Map((deckRec.cards || []).map(c => [c.key, c]));
  const list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)

  const skipped = { ...NOT_DRILLED_0(), validated: 0, existing: 0 };
  const wanted = [];
  for(const d of found){
    const card = byKey.get(d.fenKey);
    const off = notDrilled(card, d);
    if(off){ skipped[off]++; continue; }
    if(validated.has(`${d.fenKey}|${d.san}`)){ skipped.validated++; continue; }
    if(BM.findAt(list, deckRec.id, d.fenKey)){ skipped.existing++; continue; }
    wanted.push({ d, card });
  }
  // `measured` is what makes "0 found" readable: a deck with no markers at all has not
  // been analyzed, and a deck with 441 of them and no findings is in good shape. They
  // are very different answers and the caller says so.
  const measured = new Set(evals.map(e => e.fenKey)).size;
  if(!wanted.length)
    return { added: 0, found: found.length, measured, ...skipped, list };

  const places = placesForMany(deckRec, wanted.map(({ d }) => ({ fenKey: d.fenKey, san: d.san })));
  const when = new Date().toISOString();
  let out = list;
  wanted.forEach(({ d, card }, i) => {
    out = BM.upsert(out, BM.makeBookmark({
      deck: deckRec, card,
      repertoire: [{ san: d.san, eval: d.evalText }],
      // Only when the marker names one. A weak finding is about the position, and
      // inventing a second move for it would turn every one of them into a comparison
      // there is nothing to compare.
      suggested: d.bestSan ? { san: d.bestSan, eval: d.bestEval } : null,
      lossCp: d.lossCp, positionCp: d.positionCp, kind: 'weak',
      places: places[i], when
    }));
  });
  // ⚠️ TWO PASSES BEFORE THE WRITE, or the dialog would report thirteen added and the scan
  // would quietly remove most of them a moment later. Both run over the WHOLE list, not just
  // `wanted`: a new finding can legitimately supersede one already on the list, and an
  // acceptance made since the last run settles old cards as well as new ones.
  //
  // ⚠️ ACCEPTANCE FIRST, THEN THE COLLAPSE — the scan does the same and for the same reason.
  // An accepted finding that survived a collapse would keep exactly one card alive per
  // accepted line, which is the whole feature doing nothing visible.
  const decksById = new Map([[deckRec.id, deckRec]]);
  // What this run CREATED, captured before either pass removes anything: the counts below
  // have to describe `found`, and a pre-existing card cleared here was never part of it.
  const addedIds = new Set(wanted.map(({ d, card }) =>
    BM.bookmarkId(deckRec.id, card.key, [d.san])));
  let acceptedUp = 0;
  for(const b of out.filter(BM.isWeak)){
    if(!acceptedWeak(b, deckRec)) continue;
    out = BM.remove(out, b.id);
    if(addedIds.has(b.id)) acceptedUp++;
  }
  const merged = BM.collapseWeakFindings(weakFindingRecords(out, decksById));
  for(const id of merged) out = BM.remove(out, id);
  const added = [...addedIds].filter(id => out.some(b => b.id === id)).length;

  out = await store.putBookmarks(out, bmBase);
  bookmarkList = out;
  await exportBookmarks(out);
  // 📌 Folded into `validated` rather than given a fourth clause: "already validated in your
  // files" is exactly as true of a move validated UPSTREAM, and the dialog's one sentence is
  // long enough. `merged` counts only what this run's own findings collapsed onto.
  skipped.validated += acceptedUp;
  const mergedHere = [...addedIds].filter(id => merged.has(id)).length;
  return { added, found: found.length, measured, merged: mergedHere, ...skipped, list: out };
}

// ---------- the searches that stopped early ----------
//
// Bookmarks for "stopped early", to review later. A position whose search hit the analysis's five-minute cap is measured shallower than
// the rest of the deck, and nothing in the files says so except a smaller depth. These
// come from the RUN's results, not from the markers — a shallow marker alone cannot tell
// a capped search from an old run at a lower depth.
//
// items: [{ fenKey, san, eval, reached, target }]. The same vetoes as the two above, minus
// `validated`'s twin: a position already validated is settled, capped or not.
export async function promoteCappedBookmarks(deckRec, items){
  if(!deckRec || !items?.length) return { added: 0, found: 0, ...NOT_DRILLED_0(), validated: 0, existing: 0 };
  const validated = new Set();
  for(const src of deckRec.sources || []){
    for(const k of PW.collectTab(src.text).oks) validated.add(`${k.fenKey}|${k.san}`);
    await yieldToUI();
  }
  const byKey = new Map((deckRec.cards || []).map(c => [c.key, c]));
  const list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const skipped = { ...NOT_DRILLED_0(), validated: 0, existing: 0 };
  const wanted = [];
  for(const d of items){
    const card = byKey.get(d.fenKey);
    const off = notDrilled(card, d);
    if(off){ skipped[off]++; continue; }
    if(validated.has(`${d.fenKey}|${d.san}`)){ skipped.validated++; continue; }
    if(BM.findAt(list, deckRec.id, d.fenKey)){ skipped.existing++; continue; }
    wanted.push({ d, card });
  }
  if(!wanted.length) return { added: 0, found: items.length, ...skipped };
  const places = placesForMany(deckRec, wanted.map(({ d }) => ({ fenKey: d.fenKey, san: d.san })));
  const when = new Date().toISOString();
  let out = list;
  wanted.forEach(({ d, card }, i) => {
    out = BM.upsert(out, BM.makeBookmark({
      deck: deckRec, card, repertoire: [{ san: d.san, eval: d.eval || '\u2014' }],
      kind: 'capped', capped: { reached: d.reached, target: d.target },
      places: places[i], when
    }));
  });
  out = await store.putBookmarks(out, bmBase);
  bookmarkList = out;
  await exportBookmarks(out);
  return { added: wanted.length, found: items.length, ...skipped };
}

/** Desktop seam: open a screen from outside main.js, e.g. a deck's bookmarks. */
export const navigate = r => go(r);

/** Desktop seam: a background job has changed the counts. Only the two screens
 *  that show them are redrawn — redrawing a list the user is reading would scroll it away. */
export async function refreshAfterBackground(){
  if(route.screen === 'home' || route.screen === 'deck') await render(route);
}

// The search for lines that reach −X runs at the end of the
// desktop's "Analyze this deck", with its threshold in that dialog beside the other one
// (both things on one screen), and its sentence is
// there too (weakLine in app/desktop/analyze.js). promoteWeakBookmarks above is
// what that dialog calls.

// Written on every change, so "export" is never a step that can be forgotten and the
// file on the computer is never behind the phone. Silent when the folder is read-only:
// the list is safe in IndexedDB and the next writable sync will carry it out.
// ONE export at a time, and always of the list as it is NOW (the argument is kept for the
// callers, not used): two exports at once, or one handed a copy taken before another write,
// could put an older list into the folder over a newer one.
let exporting = Promise.resolve();
function exportBookmarks(_list){
  const run = exporting.then(exportBookmarksNow, exportBookmarksNow);
  exporting = run.catch(() => {});
  return run;
}
async function exportBookmarksNow(){
  try {
    const list = await store.getBookmarks();
    const rec = await store.getSync();
    if(!rec) return false;
    const backend = fsync.backendFor(rec.ref);
    if(!backend?.writeFile || !(await backend.canWrite(rec.ref))) return false;
    const when = new Date().toISOString();
    await backend.writeFile(rec.ref, FS.BOOKMARKS_MD_PATH, BM.toMarkdown(list, when));
    await backend.writeFile(rec.ref, FS.BOOKMARKS_JSON_PATH,
                            BM.serialize(list, when, await store.getBookmarkRemovals()));
    return true;
  } catch { return false; }
}


// ================================================================
// The PGN editor
// ================================================================
// Tabiya writes to the PGN files, on purpose, with the objection to that
// answered (see pgnwrite.js). Two invariants carry the whole safety
// story and must survive every future change here:
//
//   1. Tabiya NEVER writes to a PGN except as the direct result of a tap. No
//      sync-time writes, no background reconciliation. Drift and migration surface
//      as one-tap banners; the tap is the write.
//   2. A decision is made at a POSITION and propagates to EVERY place that position
//      occurs — omissions, replacements and extensions alike.

async function writableTarget(){
  const rec = await store.getSync();
  if(!rec) return null;
  const backend = fsync.backendFor(rec.ref);
  if(!backend?.writeFile || !(await backend.canWrite(rec.ref))) return null;
  return { backend, ref: rec.ref };
}

// ---------- the encoding of the PGN files ----------
// A PGN is read as UTF-8, or as Windows-1252 when it is not valid UTF-8 (older Windows
// chess tools). The folder's choice, `pgnEncoding` in .tabiya/settings.json (so every
// device follows it): 'ask' = "Always ask" (the default: Tabiya asks when it finds such
// files), 'utf8' = "Always convert to UTF-8" (the files there now and any found later),
// 'keep' = "Keep Windows-1252". Until a file is converted, a write keeps its encoding.
// `encodingKept` lists the files answered with Keep, so only new ones are asked about.
// Never a note in the PGN: the choice belongs to the folder.
const encodingMode = () => ['utf8', 'keep'].includes(settings?.pgnEncoding) ? settings.pgnEncoding : 'ask';
PF.setEncodingHooks({
  keepCp1252: () => encodingMode() !== 'utf8',
  askConvert: name => askConfirm(`Save ${name} as UTF-8?\n\n${name} uses Windows-1252, which cannot hold `
    + 'some of the new text. Saved as UTF-8, it can hold any character, and the rest of the file stays as it is.',
    { ok: 'Save as UTF-8' })
});
const LS_ENC_CHECKED = 'tabiya.encodingChecked';

/** Root paths of the PGN files in the folder that are Windows-1252. Reads every file. */
async function cp1252Files(backend, ref){
  const pgns = (await backend.list(ref)).map(e => e.path);
  const out = [];
  for(let i = 0; i < pgns.length; i += 50){
    const files = await backend.read(ref, pgns.slice(i, i + 50));
    for(const f of files) if(f.enc === 'cp1252') out.push(f.path);
  }
  return out;
}

/** Every Windows-1252 PGN (or only `only`) saved again as UTF-8, with the text unchanged (read back and
 *  compared, like every write). A file that is in some other encoding (looks1252) is left as it
 *  is: saved as UTF-8 it would be garbled for good. Returns { converted, failed, other: [names] }. */
async function convertToUtf8(only = null){
  return withPgnLock(async () => {
    const t = await writableTarget();
    if(!t) throw new Error('The repertoire folder is not writable — choose it again in Settings.');
    const paths = only || await cp1252Files(t.backend, t.ref);
    let converted = 0;
    const failed = [], other = [];
    for(const p of paths){
      try {
        const cur = await t.backend.readPgn(t.ref, p);
        if(!cur || cur.enc !== 'cp1252') continue;
        if(!looks1252(cur.text)){ other.push(p.split('/').pop()); continue; }
        await PF.writeVerified(t.backend, t.ref, p, cur.text, null, { expect: cur.text, enc: 'utf8' });
        converted++;
      } catch { failed.push(p.split('/').pop()); }
    }
    return { converted, failed, other };
  });
}

async function convertAndSay(only = null){
  try {
    const { converted, failed, other } = await convertToUtf8(only);
    if(converted) await runSync();
    await askConfirm((converted ? `${plural(converted, 'PGN file')} converted to UTF-8.`
        : failed.length || other.length ? 'No file was converted.' : 'Every PGN file is already UTF-8.')
      + (failed.length ? `\n\nNot converted: ${failed.join(', ')}. Try again later.` : '')
      + (other.length ? `\n\nLeft as they are, because they don't use Windows-1252: ${other.join(', ')}. `
        + 'To convert them, save them as UTF-8 in the program that made them.' : ''), { cancel: null });
  } catch(e){
    await askConfirm('The files could not be converted.\n\n' + (e.message || e), { cancel: null });
  }
}

// `found`: Windows-1252 files a scan has just read. What happens to them is the setting's
// call: nothing, a silent conversion, or the question.
let encodingAsking = false;
async function handleCp1252(backend, ref, found, readAll = false){
  const mode = encodingMode();
  if(mode === 'keep' || encodingAsking) return;
  let paths = found || [];
  if(mode === 'utf8'){
    if(paths.length && (await convertToUtf8(paths)).converted) await runSync();
    return;
  }
  // A device whose files were read without this check has never looked: one full
  // read, once per device, finds them (the first read of a folder is that read).
  let checked = false;
  try { checked = localStorage.getItem(LS_ENC_CHECKED) === '1'; } catch { /* private mode */ }
  if(!checked && !readAll) try { paths = await cp1252Files(backend, ref); } catch { return; }
  const kept = new Set(settings.encodingKept || []);
  paths = paths.filter(p => !kept.has(p));
  // Only the files that do look like Windows-1252 are asked about, with some of their text as it
  // will be saved: another encoding is not always recognized, but the user sees it at once.
  const samples = [];
  if(paths.length) try {
    const files = [];
    for(let i = 0; i < paths.length; i += 50) files.push(...await backend.read(ref, paths.slice(i, i + 50)));
    const good = files.filter(f => f.enc === 'cp1252' && looks1252(f.text));
    paths = good.map(f => f.path);
    for(const f of good.slice(0, 3)) samples.push(`${f.path.split('/').pop()}: “${sample1252(f.text)}”`);
  } catch { return; }
  const looked = done => {
    try { done ? localStorage.setItem(LS_ENC_CHECKED, '1') : localStorage.removeItem(LS_ENC_CHECKED); }
    catch { /* asks again next time */ }
  };
  if(!paths.length){ if(!checked) looked(true); return; }
  if(encodingAsking || encodingMode() !== 'ask') return;    // answered during the read
  encodingAsking = true;
  try {
    const n = paths.length, again = { label: 'Do the same next time, without asking', on: false };
    const yes = await askConfirm(`${plural(n, 'PGN file')} ${n === 1 ? 'uses' : 'use'} Windows-1252\n\n`
      + `Convert ${n === 1 ? 'it' : 'them'} to UTF-8? The games don't change.\n\n`
      + `If this text looks wrong, choose Keep:\n\n${samples.join('\n\n')}`,
      { ok: 'Convert', cancel: 'Keep', closed: null, check: again });
    looked(yes !== null);                             // closed: asked again next time
    if(yes === null) return;
    const patch = again.on ? { pgnEncoding: yes ? 'utf8' : 'keep' } : {};
    if(!yes && !again.on) patch.encodingKept = [...kept, ...paths].sort();
    if(Object.keys(patch).length) await saveSettings(patch);
    if(route.screen === 'settings') void renderSettings();
    if(yes) await convertAndSay(again.on ? null : paths);
  } finally { encodingAsking = false; }
}

// Every PGN write goes through here: temp-and-swap with verify (pgnfiles.js), then
// the stored deck follows the disk — sources updated, cards rebuilt — so the app
// never drills from text the folder no longer contains. Returns the updated deck.
//
// ⚠️⚠️ ONE WRITE AT A TIME. The desktop's deck analysis runs in the background, so a
// batch of measurements can land while the user settles a bookmark: every write
// queues behind the one before it (`withPgnLock`), and two things follow:
//   * the files NOT being edited are taken from the STORED deck, not the caller's copy —
//     a screen holding a deck from before the analysis's last batch would otherwise put
//     that older text back into the store for every file it did not touch;
//   * listeners (`onPgnWrite`) hear about every write, so the analysis can put back
//     markers that a write computed from an older copy of the same file has dropped.
let pgnLock = Promise.resolve();
function withPgnLock(fn){
  const run = pgnLock.then(fn, fn);
  pgnLock = run.catch(() => {});
  return run;
}
const pgnWriteListeners = new Set();
/** Desktop seam: fn({ deckId, files, background }) after every PGN write. */
export function onPgnWrite(fn){
  pgnWriteListeners.add(fn);
  return () => pgnWriteListeners.delete(fn);
}

function applyPgnEdits(deckRec, fileEdits, verifyFor, onProgress, opts){
  return withPgnLock(() => applyPgnEditsNow(deckRec, fileEdits, verifyFor, onProgress, opts));
}

// The body, for a caller that already holds the lock (writeEvalMarkers). `background`
// marks a write nobody tapped for: it is not the operation Undo takes back.
async function applyPgnEditsNow(deckRec, fileEdits, verifyFor, onProgress, { background = false } = {}){
  assertNotArchived(deckRec);          // the one door every PGN write goes through
  const t = await writableTarget();
  if(!t) throw new Error('The repertoire folder is not writable — choose it again in Settings.');
  const stored = (await store.getDeck(deckRec.id)) || deckRec;
  try {
    await PF.applyToFiles(t.backend, t.ref, deckRec, fileEdits, verifyFor, onProgress,
                          { undoable: !background });
  } catch(e){
    // The file changed outside Tabiya: read the folder again, so the next try plans
    // from what is really there.
    if(e?.changedOnDisk) void runSync().catch(() => {});
    throw e;
  }

  const sources = stored.sources.map(s => {
    const fe = fileEdits.find(f => f.rel === s.path);
    return fe ? { path: s.path, text: fe.newText } : s;
  });
  // A file the caller's copy has and the stored deck does not is kept.
  for(const fe of fileEdits)
    if(!sources.some(s => s.path === fe.rel) && deckRec.sources.some(s => s.path === fe.rel))
      sources.push({ path: fe.rel, text: fe.newText });
  const built = buildDeck(sources, deckRec.color);
  const updated = { ...deckRec, sources, cards: built.cards, lines: built.lines,
                    buildV: built.buildV,
                    stats: built.stats, problems: built.errors || [] };
  await store.putDeck(updated);
  // Keep whatever is on screen coherent with the new truth.
  if(deck?.id === updated.id) deck = updated;
  if(viewing?.id === updated.id) viewing = updated;
  for(const fn of pgnWriteListeners){
    try { fn({ deckId: updated.id, files: fileEdits.map(f => f.rel), background }); }
    catch(e){ console.warn('onPgnWrite listener:', e.message || e); }
  }
  return updated;
}

// Verify-after-write, per operation. Each returns fe -> (text -> reason|null); the
// text judged is what actually came back off the device.
function verifyMarkerWrite(deckRec, marker){
  return fe => text => {
    if(marker && !text.includes(marker)) return 'the marker is missing from what was written.';
    const prev = deckRec.sources.find(s => s.path === fe.rel)?.text;
    const before = buildDeck([{ path: fe.rel, text: prev }], deckRec.color);
    const after = buildDeck([{ path: fe.rel, text }], deckRec.color);
    const why = brokenBy(before, after);
    if(why) return why;
    if(after.cards.length !== before.cards.length)
      return `the card count changed (${before.cards.length} → ${after.cards.length}) for a comment-only edit.`;
    return null;
  };
}
// The same verifier, but each file says what IT must contain. One edit can carry two
// different markers into two different sets of files — the conflict's replacement goes
// where the loser was played, the validation goes everywhere the winner is — and a single
// `mustContain` would reject every file that got only the other one.
function verifyParsesEach(deckRec){
  return fe => verifyParses(deckRec, fe.mustContain)(fe);
}

function verifyParses(deckRec, mustContain){
  return fe => text => {
    if(mustContain && !text.includes(mustContain)) return 'the marker is missing from what was written.';
    const prev = deckRec.sources.find(s => s.path === fe.rel)?.text;
    const before = buildDeck([{ path: fe.rel, text: prev ?? '' }], deckRec.color);
    return brokenBy(before, buildDeck([{ path: fe.rel, text }], deckRec.color));
  };
}

// What the two verifiers agree counts as breaking the file: it stopped parsing, or it
// gained a move the position cannot play. The second is judged against what was there
// BEFORE — a file that already had a bad move somewhere must not block an unrelated
// edit elsewhere in it, and Tabiya is not in the business of refusing to write until
// you have tidied up. Only damage this write did.
function brokenBy(before, after){
  if(after.errors.some(e => e[1] === 'PARSE')) return 'the edited file no longer parses.';
  const was = before.errors.filter(e => e[1] !== 'PARSE').length;
  const now = after.errors.filter(e => e[1] !== 'PARSE').length;
  if(now > was) return 'the edit left a move that cannot be played.';
  return null;
}

// "Advance Variation - Botvinnik-Carls Defense.pgn" -> "Advance Variation -
// Botvinnik-Carls Defense": how a file is named to a human, everywhere the editor
// speaks about one.
const fileLabel = p => (p.split('/').pop() || p).replace(/\.pgn$/i, '');

// The decisions of ONE deck, read out of its PGNs: one walk, the locks and the evals.
// Synchronous: a card whose move has already been checked properly must NEVER show the
// argument again, not even for the first verdict of the session.
// A file's markers, parsed once: the drill and the bookmarks' index read the same ones.
const tabCache = new WeakMap();
function tabOf(src){
  let tab = tabCache.get(src);
  if(!tab) tabCache.set(src, tab = PW.collectTab(src.text));
  return tab;
}

function readDecisions(deckRec){
  const oks = new Map();
  const evals = new Map();
  for(const src of deckRec.sources || []){
    const tab = tabOf(src);
    // A position validated in several files keeps the DEEPEST verdict — the same
    // "stronger wins" rule the card applies, applied to the files among themselves.
    for(const k of tab.oks){
      const prev = oks.get(k.fenKey);
      if(!prev || (k.depth || 0) > (prev.depth || 0)) oks.set(k.fenKey, k);
    }
    // Same "strongest wins" rule, applied through okStands rather than by comparing
    // depths by hand: the files can disagree with each other after a partial sync, and
    // a Stockfish 19 measurement must not lose to an older one that happens to be
    // deeper by a ply. okStands(prev, its engine, its depth) asks exactly "does the one
    // I already have still stand against this new one?".
    for(const k of tab.evals){
      const id = `${k.fenKey}|${k.san}`;
      const prev = evals.get(id);
      if(!prev || !PW.okStands(prev, k.engine, k.depth)) evals.set(id, k);
    }
  }
  sessionOks = oks;
  sessionEvals = evals;
}

// The validation that applies to the card on screen, or null. It has to be for a move
// the card actually expects: a marker on some other move at this position says nothing
// about the answer being asked for.
function cardValidation(){
  needDecisions();
  const ok = current ? sessionOks.get(current.key) : null;
  if(!ok || !current.expected.some(e => e.san === ok.san)) return null;
  return PW.okStands(ok, E.engineId(), E.getDepth()) ? ok : null;
}

// "🔒 e5 is locked as your line · checked to depth 20 with SF19", any missing part left out.
// 🔒 "Locked" is the name for a validated move: a line you want to play even if there is a
// better move. The marker is the same [%tab ok …]; only its name changed.
//
// ⚠️ NAMES the move and prints NO eval: the lock's number is the move's at the moment it
// was kept, which a deeper [%tab e …] may have replaced — two numbers for one move. The
// rows carry the current number; the lock says only WHAT is locked and how it was checked.
function okCheck(ok){
  if(!ok.eval && !ok.depth && !ok.engine) return 'your own decision';
  return 'checked' + (ok.depth ? ` to depth ${ok.depth}` : '') +
         (ok.engine ? ` with ${ok.engine}` : '');
}

// A lock with no search: the number your files already hold for this move, or no number at
// all. Both apps, because the decision is the user's, analyzed or not.
/** The ok query a lock with no search writes for `san` (the eval and depth the files hold for
 *  it), or null when the files already lock that move there: a bare lock must never replace a
 *  deeper one. */
function okFromFiles(deckRec, fenKey, san){
  let best = null;
  for(const src of deckRec.sources || []){
    const tab = PW.collectTab(src.text);
    if(tab.oks.some(o => o.fenKey === fenKey && o.san === san)) return null;
    for(const e of tab.evals)
      if(e.fenKey === fenKey && e.san === san && (!best || (e.depth || 0) > (best.depth || 0))) best = e;
  }
  return { fenKey, san, engine: best?.engine, depth: best?.depth,
           marker: PW.formatOkMarker(best?.eval, best?.depth, best?.engine), eval: best?.eval || null };
}
async function lockFromFiles(deckRec, fenKey, san){
  const q = okFromFiles(deckRec, fenKey, san);
  if(!q) return { deck: deckRec, places: 0, replaced: 0, kept: 1, already: true, eval: null, depth: null };
  const r = await writeOkMarkers(deckRec, [q]);
  return { ...r, eval: q.eval, depth: q.depth || null };
}
function okText(ok){
  return `${ok.san} is locked as your line \u00b7 ` + okCheck(ok);
}

// ---------- tab state: what the markers across the whole folder add up to ----------
//
// READ-only: drift is detected here and fixed only by the banner's tap.
//
// Recomputed naively on every launch, this would freeze the phone for seconds on a 108-file
// repertoire. Three things keep it cheap, in order of how much they save:
//
//   1. Nothing is walked twice. collectTab already returns omissions AND stubs from
//      one pass, and omitEdits already takes a list of queries, so the drift check is
//      one walk per file for the whole deck rather than one per omission.
//   2. Nothing unchanged is walked at all. The scan is a pure function of a deck's
//      source text, so its result is cached against a hash of that text and survives
//      a restart. A launch after a quiet night does no walking whatsoever.
//   3. What must be walked yields between files, so the UI never blocks — this is
//      what a "scan" that runs by itself owes the person waiting to tap something.
//
// Automatic, but only for decks whose files actually moved. Settings has a
// button that forces the lot, for when you want to be certain rather than fast.

// scanDeck reports [%tab ok …] validations as entries, not a count, so a validation can
// settle the bookmark that asked the question it answers; `seconds`, the decisions whose
// markers also know the runner-up (a decisive position or a forced move counts without one);
// `depths`, measured decisions by search depth; `lack2`, those without a runner-up; 'D', decisive.
const SCAN_V = 'v11';    // bump when scanDeck's OUTPUT shape or meaning changes

// FNV-1a over the deck's source text. 106 KB of PGN hashes in about a millisecond;
// the walk it saves is closer to a second on a phone.
function sourcesHash(sources){
  let h = 0x811c9dc5;
  const feed = t => {
    for(let i = 0; i < t.length; i++){ h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  };
  feed(SCAN_V);
  for(const s of sources || []){ feed(s.path); feed('\u0000'); feed(s.text); feed('\u0000'); }
  return (h >>> 0).toString(36);
}

// Let the browser draw. A MessageChannel round trip rather than setTimeout(0), whose
// 4 ms clamp would cost more than the work between yields.
const WALK_LEFT = Symbol('home walk left for a drill');
// Runs `fn` once the screen being drawn is up. (A hidden window draws nothing: half a second.)
function afterPaint(fn){
  let ran = false;
  const once = () => { if(!ran){ ran = true; fn(); } };
  requestAnimationFrame(() => setTimeout(once, 0));
  setTimeout(once, 500);
}
const yieldToUI = () => new Promise(done => {
  const ch = new MessageChannel();
  ch.port1.onmessage = () => done();
  ch.port2.postMessage(0);
});

// One deck's markers: what they say, and where the folder disagrees with them.
async function scanDeck(deckRec, tick){
  const stubs = [];
  const okKeys = new Map();
  const evalKeys = new Set(), altKeys = new Set();
  const deepest = new Map();      // fenKey|san -> the deepest eval, for clashCards below
  for(const src of deckRec.sources || []){
    const tab = PW.collectTab(src.text);          // stubs, validations and evals, one walk
    for(const st of tab.stubs)
      stubs.push({ deckId: deckRec.id, opening: deckRec.opening, color: deckRec.color,
                   path: src.path, ...st });
    // Deduped by position AND move: the same validation written into four files that
    // transpose is one line checked, and four would be a flattering number.
    for(const k of tab.oks) okKeys.set(`${k.fenKey}|${k.san}`, { fenKey: k.fenKey, san: k.san });
    // Which of the side's moves carry a number at all, for "Analyzed". A validation
    // carries one too.
    for(const k of [...tab.evals, ...tab.oks]) evalKeys.add(`${k.fenKey}|${k.san}`);
    // …and which also name the runner-up, the second number the analysis fills in.
    // ⚠️ A DECISIVE position (±3 or a mate) counts as known without one: it needs no
    // runner-up. The analysis never searches a runner-up there, on purpose, so the bar
    // waited forever: after a full run, decks sat at 97–99%, the missing part being exactly those.
    for(const k of tab.evals) if(k.altKnown || PW.decisive(k.eval) || PW.forced(k.fenKey)) altKeys.add(`${k.fenKey}|${k.san}`);
    for(const k of tab.evals){
      const id = `${k.fenKey}|${k.san}`;
      if((k.depth || 0) >= (deepest.get(id)?.depth ?? -1)) deepest.set(id, k);
    }
    if(tick) await tick();
  }
  // A decision is measured when every move of the side at that position has a number. Counted
  // over the deck's cards, which are exactly the decisions a deck analysis searches.
  const decisions = (deckRec.cards || []).filter(c => c.expected?.length);
  // A side move is one of the side's moves too — "Analyzed" waits for its number.
  const measured = decisions.filter(c =>
    answersOf(c).every(x => evalKeys.has(`${c.key}|${x.san}`))).length;
  const seconds = decisions.filter(c =>
    answersOf(c).every(x => altKeys.has(`${c.key}|${x.san}`))).length;
  // How deep each measured decision was searched — the SHALLOWEST of its moves' deepest
  // marks, since that is the depth the decision as a whole is known to. A move with only a
  // validation and no eval mark has no depth; such a decision counts under '?'. For the
  // Analysis popup's depth bar.
  const depths = {}, lack2 = {};
  for(const c of decisions){
    const ans = answersOf(c);
    if(!ans.every(x => evalKeys.has(`${c.key}|${x.san}`))) continue;
    const ks = ans.map(x => deepest.get(`${c.key}|${x.san}`));
    const ds = ks.map(k => k?.depth);
    // Decisive, whatever the depth (see depthRank).
    const d = ks.length && ks.every(k => k && PW.decisive(k.eval)) ? 'D'
            : ds.some(v => !v) ? '?' : Math.min(...ds);
    depths[d] = (depths[d] || 0) + 1;
    // And of those, the ones whose runner-up is not known yet, by the same depth — so ONE
    // bar can say evaluated, second best and depth together.
    if(!ans.every(x => altKeys.has(`${c.key}|${x.san}`))) lack2[d] = (lack2[d] || 0) + 1;
  }
  // The number on each reply where the files disagree, for the "Files disagree"
  // bookmark ("Ne4 +0.7 vs c6 +0.4" decides at a glance). The desktop analysis writes one
  // per reply; older runs gave only the better reply one.
  const clashEvals = {};
  for(const c of decisions) if(c.expected.length > 1)
    for(const x of c.expected){
      const k = deepest.get(`${c.key}|${x.san}`);
      if(k?.eval) clashEvals[`${c.key}|${x.san}`] = k.eval;
    }
  return { stubs, oks: [...okKeys.values()],
           measured, seconds, depths, lack2, decisions: decisions.length, clashEvals };
}

let tabState = null;      // { stubs, walked }
let tabScanCache = null;  // { [deckId]: { hash, stubs, oks, … } }, mirrored to the store

// ---------- "Analyzed" ----------
// The rule, strict: a deck is analyzed when EVERY decision in it carries an eval on every
// move of the side there — any engine, any depth. Anything less reads "Not analyzed", so a run
// stopped part-way, or a file added since, says the deck still needs the engine. Read off
// the marker scan, which already walks every file and is cached by the files' own text,
// so the label costs nothing on screens that are drawn often. Null until a scan of the
// deck's CURRENT text exists — no label is better than a stale one.
function validScan(deckRec){
  const scan = tabScanCache?.[deckRec.id];
  return scan && scan.measured != null && scan.hash === sourcesHash(deckRec.sources) ? scan : null;
}

function deckAnalysis(deckRec){
  const scan = validScan(deckRec);
  if(!scan) return null;
  const pct = n => scan.decisions ? Math.floor(n / scan.decisions * 100) : 0;
  return { analyzed: scan.decisions > 0 && scan.measured === scan.decisions,
           measured: scan.measured, decisions: scan.decisions,
           pct: pct(scan.measured), seconds: scan.seconds ?? 0, secondsPct: pct(scan.seconds ?? 0),
           depths: scan.depths || {}, lack2: scan.lack2 || {} };
}

// A PERCENTAGE below 100, because all-or-nothing hid progress: one line not analyzed made
// the whole deck "not analyzed". Rounded DOWN, so 99.6% never reads "100% analyzed" beside
// a deck that still has a position to search. "Analyzed" stays the strict rule: every
// decision measured.
function analysisBadge(a){
  const text = a.analyzed ? 'Analyzed' : a.pct > 0 ? `${a.pct}% analyzed` : 'Not analyzed';
  const b = el('span', 'deckstate ' + (a.analyzed ? 'ok' : a.pct > 0 ? 'part' : 'no'), text);
  if(a.decisions) b.title = `${a.measured} of ${plural(a.decisions, 'position')} where it is your move carry an eval`;
  return b;
}

// Every deck with both passes, for the desktop's Analysis panel. The scan is
// brought up to date first, so a deck changed since the last walk is not reported stale.
export async function analysisOverview(){
  await refreshTabState();
  return (await activeDecks()).map(deck => ({ deck, a: deckAnalysis(deck) }));
}

/** Throws for an archived deck: it is read-only until restored. */
function assertNotArchived(deckRec){
  if(deckRec && isArchived(deckRec.id))
    throw new Error(`${deckRec.opening || deckRec.id} is archived: restore it first.`);
}

/** Is this deck archived (read-only)? For the desktop's queue and MCP. */
export const deckArchived = id => isArchived(id);

/** The decks in use: every one but the archived. For the desktop's "all decks". */
export async function activeDecks(){
  return (await store.listDecks()).filter(d => !isArchived(d.id));
}

// ---------- one card per bad-line DECISION ----------
//
// The records BM.collapseWeakFindings groups on, for every weak bookmark in `list` whose
// deck is in `decks`. The key is the move the card is ABOUT — "Fix it here" where the
// files name a better move, else "The line falls most here" — so two findings collapse
// exactly when the same decision explains both. See that function for the measurement
// this was designed against.
//
// ⚠️ `weakRepair` is the only thing that can produce the key, and it needs the deck. A
// bookmark whose deck is not loaded gets a null key and is therefore KEPT: a deck missing
// mid-sync must not quietly merge away findings from a deck that is present.
function weakFindingRecords(list, decks){
  const out = [];
  for(const b of list || []){
    if(!BM.isWeak(b)) continue;
    const deckRec = decks.get(b.deckId);
    const rep = deckRec ? weakRepair(b, deckRec) : null;
    const at = rep?.fix || rep?.worst || null;
    out.push({ id: b.id,
               key: at ? `${b.deckId}|${at.fenKey}|${at.san}` : null,
               cp: typeof b.positionCp === 'number' ? b.positionCp : 0,
               depth: rep?.moves.length ?? 0 });
  }
  return out;
}

// Has the user already accepted the price this bad line pays? One walk of the route, so it is
// the same answer `promoteWeakBookmarks` reaches before it creates one — the two doors must
// agree or a finding would be cleared on the scan and re-made by the next analysis, forever.
function acceptedWeak(b, deckRec){
  if(!deckRec) return false;                       // a deck mid-sync accepts nothing
  const rep = weakRepair(b, deckRec);
  if(!rep) return false;
  const cp = typeof b.positionCp === 'number' ? b.positionCp : 0;
  return underAcceptedPrice(rep, deckRec.color === 'w' ? 1 : -1, cp);
}

// The one guard on clearing a bookmark whose position has left its deck (see the call
// site below). Returns a predicate: TRUE when every file the bookmark names is still one
// of this deck's sources, so its absence from the cards is a real edit rather than a file
// that has not arrived yet.
//
// ⚠️ `places[].path` is DECK-RELATIVE, the same `rel` the sources are keyed on — the
// bookmark writer takes it from the deck group, not from the folder root. Comparing it
// against `folderPath`-prefixed paths would make every bookmark look unfiled and clear
// none of them, which is the failure this note exists to prevent.
//
// A bookmark with no places at all passes: nothing located it in the files when it was
// written, so there is no file whose absence could explain anything.
function bookmarkStillFiled(deckRec){
  const have = new Set((deckRec.sources || []).map(s => s.path));
  return bm => !!bm && (bm.places || []).every(p => have.has(p.path));
}

// `polite`: home's own walk, which a drill sends away. It is seconds of work on a phone, in the
// way of the board; home starts it again when it is next drawn, from the decks already scanned.
async function refreshTabState({ onProgress = null, force = false, polite = false } = {}){
  const rest = async () => {
    await yieldToUI();
    if(polite && (drillOpening || route.screen === 'drill')) throw WALK_LEFT;
  };
  const next = {};
  try {
    const decks = await store.listDecks();
    if(tabScanCache === null) tabScanCache = await store.getTabScan();

    const total = decks.reduce((n, d) => n + (d.sources?.length || 0), 0);
    const stubs = [], settled = [];
    let files = 0, walked = 0;

    // Read fresh rather than off `bookmarkList`: this runs unawaited from half a dozen
    // places, including before the drill has loaded the session copy.
    const marks = await store.getBookmarks();

    for(const d of decks){
      const hash = sourcesHash(d.sources);
      let scan = force ? null : tabScanCache[d.id];
      if(!scan || scan.hash !== hash){
        const counted = async (count = true) => {
          if(count){ files++; walked++; onProgress?.(files, total); }
          await rest();
        };
        scan = { hash, ...(await scanDeck(d, counted)) };
      } else {
        files += d.sources?.length || 0;
        onProgress?.(files, total);
      }
      next[d.id] = scan;
      stubs.push(...scan.stubs);

      // Deliberately OUTSIDE the cached scan. That cache is keyed on a hash of the
      // deck's source text alone, and bookmarks change without the text changing —
      // adding one mid-drill is the ordinary case. Folding this in would go stale in
      // exactly the situation it exists for, and would cost a SCAN_V bump on every
      // bookmark write. It is a set comparison over what the walk already produced, so
      // rule 2 above ("nothing unchanged is walked at all") is untouched.
      //
      // ⚠️⚠️ A bookmark whose POSITION HAS LEFT THE DECK IS CLEARED: there must be no
      // bookmarks without a live position in the existing PGN files: renderAnalyze finds no
      // card for one, and the tap bounces silently back to the list.
      // A bookmark you cannot open is worse than no bookmark.
      //
      // ⚠️ Proof by absence needs a guard, since an absent file looks the same as an edited
      // one: `bookmarkStillFiled`
      // below keeps any bookmark whose own PGN file is missing from the deck, which is what
      // a sync mid-flight actually looks like (a file not yet arrived, never a half-written
      // one: Syncthing renames atomically). What is
      // cleared is a bookmark whose file IS there and no longer holds the position.
      const filed = bookmarkStillFiled(d);
      const byId = new Map(marks.map(b => [b.id, b]));
      settled.push(...BM.settledIn(marks, d, [], scan.oks)
        .filter(s => s.why !== BM.SETTLED_REPLACED || filed(byId.get(s.id))));
    }

    tabScanCache = next;
    // Best-effort: a cache that failed to persist costs one walk next launch.
    store.putTabScan(next).catch(() => {});

    // ⚠️ CLEARED ON THE SCAN, WITH NO BANNER: the files already record the decision, so
    // there is nothing left to confirm. Store state and the exported list only — never a PGN write.
    // Re-read, not `marks`: the walk above yields, and a bookmark added meanwhile must
    // survive the write.
    //
    // ⚠️ THE SAME WRITE ALSO COLLAPSES BAD-LINE FINDINGS to one per decision. It
    // belongs here rather than only in promoteWeakBookmarks because that one skips a
    // position already bookmarked, so a list that ALREADY holds thirteen would never thin
    // out — and because a line edited at a keyboard can merge two findings into one
    // without the app running the analysis again. Same rule as the settled sweep: store
    // state and the exported list, never a PGN write.
    // Parsed file by file, with a tap let in between.
    for(const d of decks)
      if(marks.some(b => b.deckId === d.id && (BM.isWeak(b) || BM.isLong(b) || BM.isWon(b)))){
        for(const src of d.sources || []) if(!tabCache.has(src)){ await rest(); tabOf(src); }
        await rest();
        deckEvalIndex(d);
      }
    await rest();
    {
      const ids = new Set(settled.map(s => s.id));
      let list = await store.getBookmarks();
      const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
      const before = list.length;
      for(const id of ids) list = BM.remove(list, id);
      const decksById = new Map(decks.map(d => [d.id, d]));
      // ⚠️ ACCEPTANCE FIRST, THEN THE COLLAPSE. A finding the user has accepted must not be the
      // survivor a group collapses onto — that would keep one card alive per accepted line
      // and leave the whole feature doing nothing visible.
      for(const b of list.filter(BM.isWeak))
        if(acceptedWeak(b, decksById.get(b.deckId))) list = BM.remove(list, b.id);
      for(const id of BM.collapseWeakFindings(weakFindingRecords(list, decksById)))
        list = BM.remove(list, id);
      // ⚠️ "TWO MOVES" (files disagree, side lines) are NOT raised here — bookmarks are
      // created only on demand, or a user wonders why bookmarks appear unasked. The Analyze
      // decks dialog's "Two moves" row (findTwoMoves) raises them; `settledIn` above still
      // clears them once decided.
      // "LONG LINE": raised by a deck run (promoteLongBookmarks), cleared
      // here once the line is cut back or locked there (🔒, which `settledIn` reads as validated).
      const longs = await longLineSync(list, decks);
      for(const id of longs.drop) list = BM.remove(list, id);
      for(const b of longs.add) list = BM.upsert(list, b);
      // "WINNING LINE": raised by a deck run (promoteWonBookmarks), cleared here
      // once the line ends there or the evals no longer put the deck's side ahead.
      const wons = await wonLineSync(list, decks);
      for(const id of wons.drop) list = BM.remove(list, id);
      for(const b of wons.add) list = BM.upsert(list, b);
      // Unfinished lines: the stubs come and go with the files, like the long lines.
      const shorts = await shortLineSync(list, decks);
      for(const id of shorts.drop) list = BM.remove(list, id);
      for(const b of shorts.add) list = BM.upsert(list, b);
      // …and each reply's number, from the files, whenever it changes.
      let evalsChanged = 0;
      list = list.map(b => {
        if(!BM.isConflict(b)) return b;
        const known = next[b.deckId]?.clashEvals || {};
        const rep = (b.repertoire || []).map(r => ({ ...r, eval: known[`${b.fenKey}|${r.san}`] ?? r.eval ?? null }));
        if(rep.every((r, i) => r.eval === b.repertoire[i].eval)) return b;
        evalsChanged++;
        return { ...b, repertoire: rep };
      });
      if(list.length !== before || longs.add.length || longs.drop.length || wons.add.length || wons.drop.length || shorts.add.length || shorts.drop.length || evalsChanged){
        list = await store.putBookmarks(list, bmBase);   // only this pass's changes, onto the list as it is now
        bookmarkList = list;
        await store.forgetBookmarkRemovals([...longs.drop, ...wons.drop, ...shorts.drop]);
        await exportBookmarks(list);
      }
    }
    tabState = { stubs, walked };
  } catch(e) {
    tabState = tabState || null;          // recomputed on the next occasion
    if(e === WALK_LEFT){ tabScanCache = { ...tabScanCache, ...next }; homeScanned = null; }
  }
  return tabState;
}

// The conflict bookmarks the decks call for that `list` does not already hold: new ones,
// and manual ones upgraded to the kind. Same test as the deck screen's "Files disagree"
// block — a card with more than one expected move.
function conflictBookmarks(list, decks, removed = {}){
  const out = [];
  const when = new Date().toISOString();
  for(const d of decks){
    for(const c of d.cards || []){
      if((c.expected || []).length < 2) continue;
      const sans = c.expected.map(e => e.san);
      const at = (list || []).filter(b => b.deckId === d.id && b.fenKey === c.key);
      if(at.some(BM.isConflict)) continue;
      if(removed[BM.bookmarkId(d.id, c.key, sans)]) continue;     // deleted by the user
      const hand = at.find(b => BM.isManual(b)
        && sans.every(s => (b.repertoire || []).some(r => r.san === s)));
      if(hand){ out.push({ ...hand, kind: 'conflict', suggested: null }); continue; }
      if(at.length) continue;
      out.push(BM.makeBookmark({
        deck: d, card: c, repertoire: sans.map(san => ({ san, eval: null })), kind: 'conflict',
        places: placesForMany(d, sans.map(san => ({ fenKey: c.key, san })))
          .flatMap((ps, i) => ps.map(p => ({ ...p, san: sans[i] }))), when }));
    }
  }
  return out;
}

// The Long-line cards: on each recorded line, the first of the side's moves past move N. One
// card per position, any kind; a position the user has locked (🔒) means "keep it long".
// ⚠️ A deck RUN raises them (the dialog's "Long lines" row — the same rule as Winning lines),
// when that deck's run ends; the scan only clears them (longLineSync). N is the card's own (`long.n`), the dialog's
// last choice is settings.longLine.
function longCandidates(d, n){
  const out = new Map();                        // key -> card
  if(!(n > 0)) return out;
  const byKey = new Map((d.cards || []).map(c => [c.key, c]));
  const locked = new Set([...deckEvalIndex(d).settled].map(k => k.slice(0, k.lastIndexOf('|'))));
  for(const l of d.lines || []){
    for(const k of l.keys){
      const c = byKey.get(k);
      if(!c) continue;
      if((parseInt(c.fen.split(' ')[5], 10) || 0) <= n) continue;
      if(!locked.has(k)) out.set(k, c);
      break;
    }
  }
  return out;
}

export async function promoteLongBookmarks(deckRec, n){
  n = Math.max(0, parseInt(n, 10) || 0);
  if(!deckRec || !n || isArchived(deckRec.id)) return { added: 0, found: 0, n };
  const want = longCandidates(deckRec, n);
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const removed = await store.getBookmarkRemovals();
  const when = new Date().toISOString();
  let added = 0;
  for(const c of want.values()){
    const sans = c.expected.map(e => e.san);
    if(BM.findAt(list, deckRec.id, c.key) || removed[BM.bookmarkId(deckRec.id, c.key, sans)]) continue;
    list = BM.upsert(list, { ...BM.makeBookmark({ deck: deckRec, card: c, repertoire: sans.map(san => ({ san, eval: null })),
      kind: 'long', when,
      places: placesForMany(deckRec, sans.map(san => ({ fenKey: c.key, san })))
        .flatMap((ps, i) => ps.map(p => ({ ...p, san: sans[i] }))) }), long: { n } });
    added++;
  }
  if(added){ list = await store.putBookmarks(list, bmBase); bookmarkList = list; await exportBookmarks(list); }
  return { added, found: want.size, n };
}

// The scan's half: a Long-line card goes once its line no longer crosses its move N there (cut
// back, or locked). Older cards carry no `long.n`: the longLine setting stands in.
async function longLineSync(list, decks){
  const byId = new Map(decks.map(d => [d.id, d]));
  const memo = new Map();
  const drop = [];
  for(const b of list || []){
    if(!BM.isLong(b)) continue;
    const d = byId.get(b.deckId);
    if(!d || !d.cards?.length) continue;
    const n = b.long?.n ?? (parseInt(settings.longLine ?? 20, 10) || 20);
    const k = `${d.id}|${n}`;
    if(!memo.has(k)){
    // A deck's walk is one blocking chunk; let a tap in between (the phone would feel slow at launch, where this runs right after the decks are drawn).
      await yieldToUI();
      memo.set(k, longCandidates(d, n));
    }
    if(!memo.get(k).has(b.fenKey)) drop.push(b.id);
  }
  return { add: [], drop };
}

// The Winning-line cards: lines worth trimming once the deck's side is clearly ahead (e.g. by
// 1.0 or 1.5), shown as bookmarks with the Trim screen. ⚠️ Raised ONLY by a deck analysis with
// the dialog's "Winning lines" row on, when that deck's run ends, so they read its fresh evals.
// The scan only CLEARS them (wonLineSync), never raises one.
// On each recorded line: the first position where EVERY move of the side carries an eval at
// least `pawns` in its favor, when the line still has a decision of the side after it. Kind id stays 'won'.
function wonCandidates(d, pawns){
  const cp = Math.round((Number(pawns) || 0) * 100);
  const out = new Map();                        // key -> card
  if(cp <= 0) return out;
  const byKey = new Map((d.cards || []).map(c => [c.key, c]));
  const evals = deckEvalIndex(d).index;
  const sign = d.color === 'w' ? 1 : -1;
  const ahead = c => {
    const ms = answersOf(c);
    return ms.length > 0 && ms.every(m => {
      const p = BM.pawnsOf(evals.get(`${c.key}|${m.san}`)?.eval);
      return p !== null && Math.round(p * 100) * sign >= cp;
    });
  };
  for(const l of d.lines || []){
    for(let i = 0; i < l.keys.length; i++){
      const c = byKey.get(l.keys[i]);
      if(!c || !ahead(c)) continue;
      if(i < l.keys.length - 1) out.set(c.key, c);
      break;
    }
  }
  return out;
}

export async function promoteWonBookmarks(deckRec, pawns){
  if(!deckRec || !(pawns > 0) || isArchived(deckRec.id)) return { added: 0, found: 0, pawns };
  const want = wonCandidates(deckRec, pawns);
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const removed = await store.getBookmarkRemovals();
  const ev = deckEvalIndex(deckRec).index;
  const when = new Date().toISOString();
  let added = 0;
  for(const c of want.values()){
    const sans = c.expected.map(e => e.san);
    if(BM.findAt(list, deckRec.id, c.key) || removed[BM.bookmarkId(deckRec.id, c.key, sans)]) continue;
    list = BM.upsert(list, { ...BM.makeBookmark({ deck: deckRec, card: c,
      repertoire: sans.map(san => ({ san, eval: ev.get(`${c.key}|${san}`)?.eval ?? null })),
      kind: 'won', when,
      places: placesForMany(deckRec, sans.map(san => ({ fenKey: c.key, san })))
        .flatMap((ps, i) => ps.map(p => ({ ...p, san: sans[i] }))) }), won: { pawns } });
    added++;
  }
  if(added){ list = await store.putBookmarks(list, bmBase); bookmarkList = list; await exportBookmarks(list); }
  return { added, found: want.size, pawns };
}

// The scan's half: a Winning-line card goes once it is no longer called for at the threshold it
// was raised with (the line was ended there, or the evals changed). Its removal record is
// forgotten, so a later run may raise it again.
async function wonLineSync(list, decks){
  const byId = new Map(decks.map(d => [d.id, d]));
  const memo = new Map();
  const drop = [];
  for(const b of list || []){
    if(!BM.isWon(b)) continue;
    // Older cards that the scan raised itself carry no `won`: KEPT, and checked at 1.5,
    // the value they were raised with.
    const d = byId.get(b.deckId);
    if(!d || !d.cards?.length) continue;          // a deck that did not load says nothing
    const pawns = b.won?.pawns ?? 1.5;
    const k = `${d.id}|${pawns}`;
    if(!memo.has(k)){ await yieldToUI(); memo.set(k, wonCandidates(d, pawns)); }   // see longLineSync
    if(!memo.get(k).has(b.fenKey)) drop.push(b.id);
  }
  return { add: [], drop };
}

// The Unfinished-line cards: unfinished lines are bookmarks, editable in Tabiya. Every
// [%tab stub] still waiting gets one; a card goes once its line carries on.
// ⚠️ The scan only CLEARS them (bookmarks are created on demand, not automatically); a deck run's "Short lines" row raises them. A card goes once its
// line carries on; an older [%tab stub] card the same way.
async function shortLineSync(list, decks){
  const byId = new Map(decks.map(d => [d.id, d]));
  const endsOf = new Map();             // deck id -> Set of `${fenKey}|${san}`, walked once per deck
  // A place marked [%tab end] is decided: the card goes, as if the line went on.
  // A line that already wins there goes the same way, unless the card was raised for a
  // replaced move ([%tab stub]) or a target the user set (Extend the line).
  const stillEnds = (d, b) => {
    if(!endsOf.has(d.id)) endsOf.set(d.id, new Map((d.sources || [])
      .flatMap(s => PW.lineEnds(s.text).ends).sort((a, b) => !!b.ended - !!a.ended).map(e => [`${e.fenKey}|${e.san}`, e])));
    const e = endsOf.get(d.id).get(`${b.fenKey}|${b.repertoire[0].san}`);
    // One the user bookmarked in Explore stays until the line goes on.
    return !!e && (b.byHand || !e.ended && (b.stub || b.extend || !endWins(d, e)));
  };
  const drop = [];
  for(const b of list || []){
    if(!BM.isShort(b) || isArchived(b.deckId) || !byId.has(b.deckId)) continue;
    if(!endsOf.has(b.deckId)) await yieldToUI();                                  // see longLineSync
    if(!stillEnds(byId.get(b.deckId), b)) drop.push(b.id);
  }
  return { add: [], drop };
}

function shortBookmark(d, e, when, stub){
  return { ...BM.makeBookmark({ deck: d, card: { key: e.fenKey, fen: e.fen }, kind: 'short', when,
             repertoire: [{ san: e.san, eval: null }],
             places: placesForMany(d, [{ fenKey: e.fenKey, san: e.san }])[0] }),
           ...(stub ? { stub: true } : {}) };
}

// Move N of the setting; 0 = off.
// The dialog's last Long lines move and Winning lines threshold, kept with the settings (synced).
export const lineChoices = () => ({ longLine: parseInt(settings.longLine ?? 20, 10) || 20,
                                    wonLine: Number(settings.wonLine ?? 1.5) || 1.5 });
export async function saveLineChoices(patch){ await saveSettings(patch); }
export const shortLineMove = () => Math.max(0, parseInt(settings.shortLine ?? 15, 10) || 0);

// "END HERE": never green. Outlined while ending there would leave a short line; solid blue —
// the screen's call to action — once it makes a finished one: its last move at or past the
// Short line move (e.g. 15), or already at the Winning lines threshold (a winning line is
// never short). `done` is that verdict.
function endHereButton(done){
  return actPill('endhere ' + (done ? 'cta' : 'ghost'), 'stop', 'End here');
}
/** Would a line whose last move is `last` (with `prev` before it) be finished, not short? */
function endsFinished(last, prev = null, color = null){
  const n = shortLineMove();
  if(!n) return true;
  if(!last) return false;
  if((parseInt(String(last.fenBefore || '').split(' ')[5], 10) || 0) >= n) return true;
  const measured = [last, prev].find(a => a?.evalText);
  return !!(color && measured && wonAt(measured.evalText, color, lineChoices().wonLine));
}

// A winning line overrides the short-line trigger: a line that stops early but already stands
// at the Winning lines threshold (the deck dialog's, +1.5 by default) in the side's favor is
// finished, not short.
// What the end is worth: the position after the last move (its best move's number), else the
// last move's own number, else the move before it. White's view in the files, `sign` turns it the side's.
const wonAt = (text, color, pawns) => {
  const p = BM.pawnsOf(text);
  const cp = Math.round((Number(pawns) || 0) * 100);
  return cp > 0 && p !== null && Math.round(p * 100) * (color === 'w' ? 1 : -1) >= cp;
};
function endWins(deckRec, e, pawns = lineChoices().wonLine){
  const { index } = deckEvalIndex(deckRec);
  let text = index.pos?.get(e.keyAfter)?.eval ?? index.get(`${e.fenKey}|${e.san}`)?.eval ?? null;
  if(text == null && e.sans?.length > 1){
    try {
      const c = new Chess();
      for(const san of e.sans.slice(0, -2)) c.move(san);
      text = index.get(`${posKey(c.fen())}|${e.sans[e.sans.length - 2]}`)?.eval ?? null;
    } catch { /* a file with its own start position */ }
  }
  return wonAt(text, deckRec.color, pawns);
}

// The deck analysis's option: a card for each line of the deck that stops before move N.
// A line that stops where another file carries on is not short, and neither is a game that is over,
// nor one whose last move carries [%tab end] (the user decided it ends there).
export async function promoteShortBookmarks(deckRec, n = shortLineMove()){
  if(!deckRec || !n) return { added: 0, found: 0, n };
  const byKey = new Map((deckRec.cards || []).map(c => [c.key, c]));
  const walks = [];
  for(const src of deckRec.sources || []){ walks.push(PW.lineEnds(src.text)); await yieldToUI(); }
  const playedOn = new Set(walks.flatMap(w => [...w.playedFrom]));
  const isRepertoire = e => {
    // A reference variation at the side's own move is not drilled, so its end is no line of the deck.
    try {
      const c = new Chess();
      for(const san of e.sans){
        const card = c.turn() === deckRec.color ? byKey.get(posKey(c.fen())) : null;
        if(card && !card.expected.some(x => x.san === san) && !(card.side || []).some(x => x.san === san)) return false;
        c.move(san);
      }
    } catch { /* a file with its own start position: nothing to compare it against */ }
    return true;
  };
  const wanted = new Map();
  for(const w of walks)
    for(const e of w.ends){
      if((parseInt(e.fen.split(' ')[5], 10) || 0) >= n || playedOn.has(e.keyAfter)) continue;
      if(e.ended) continue;               // [%tab end]: the user decided it ends there
      if(new Chess(e.fenAfter).isGameOver() || !isRepertoire(e)) continue;
      if(endWins(deckRec, e)) continue;   // already winning: not short
      wanted.set(`${e.fenKey}|${e.san}`, e);
    }
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const removed = await store.getBookmarkRemovals();
  const when = new Date().toISOString();
  let added = 0;
  for(const e of wanted.values()){
    if(BM.findAt(list, deckRec.id, e.fenKey) || removed[BM.bookmarkId(deckRec.id, e.fenKey, [e.san])]) continue;
    list = BM.upsert(list, shortBookmark(deckRec, e, when, false));
    added++;
  }
  if(added){ list = await store.putBookmarks(list, bmBase); bookmarkList = list; await exportBookmarks(list); }
  return { added, found: wanted.size, n };
}

// What a bookmark says is wrong, in one sentence: the card's line under its moves, and the
// Analyze/Trim sidebar's (the information and type of error at the top). Says what is wrong
// and where each reply lives. A weak finding never claims a loss: the engine may be playing
// this very move.
// Where a Short-line card's line stops: the move number of its last move.
const shortStopsAt = b => parseInt(String(b.fen || '').split(' ')[5], 10) || '?';

// Where a Bad line's cost lies, by name: the side's moves that gave something
// up against Stockfish's choice, the three costliest, in the order played.
function weakCostSay(b, deckRec){
  let moves = [];
  try { moves = (deckRec && weakRepair(b, deckRec)?.moves) || []; } catch { moves = []; }
  const top = moves.filter(m => m.gainCp >= 5).sort((x, y) => y.gainCp - x.gainCp).slice(0, 3);
  if(!top.length) return 'the cost is earlier in the line';
  const say = moves.filter(m => top.includes(m))
    .map(m => `${m.label} (\u2212${(m.gainCp / 100).toFixed(2)})`);
  return `it went wrong at ${say.length > 1 ? say.slice(0, -1).join(', ') + ' and ' + say.at(-1) : say[0]}`;
}

function bookmarkSummary(b, deckRec){
  const played = BM.isPlayed(b), manual = BM.isManual(b), weak = BM.isWeak(b), conflict = BM.isConflict(b);
  const capped = BM.isCapped(b), long = BM.isLong(b), trim = BM.isTrim(b);
  return (BM.isSideline(b) ? 'a side line at your move, not drilled — keep it, drop it, or make it your main line'
       : conflict ? `two moves for one position: ${(b.repertoire || []).map(r => numberedSan(b.fen, r.san)).join(' or ')}`
       : weak ? `your line reaches ${BM.signedPawns(b.positionCp)} here`
              + (b.suggested ? ` · ${b.suggested.san} is better at this position`
                             : ' · nothing better here — ' + weakCostSay(b, deckRec))
       : long ? `your line goes on past move ${b.long?.n ?? settings.longLine ?? 20} — end it earlier, or lock it to keep it`
       : BM.isWon(b) ? `your line reaches ${String(b.repertoire[0]?.eval ?? '?').replace(/-/g, '−')} here and goes on — end it here, or keep it`
       : trim ? `played in ${b.trim?.sharePct ?? '?'}% of ${(b.trim?.total ?? 0).toLocaleString('en-US')} games `
              + `(${b.trim?.source || 'Lichess'}) — keep it, or delete it from your files`
       : capped ? `the analysis stopped early here, at depth ${b.capped?.reached ?? '?'}`
                + ` of ${b.capped?.target ?? '?'} — worth a proper search`
       : BM.isBranch(b) ? 'a move your files do not play yet — build the line on the desktop'
       : BM.isShort(b) ? (b.stub ? 'a move was replaced here and the line stops — continue it from here'
                                 : `your line stops at move ${shortStopsAt(b)}, before your cut point at move ${shortLineMove() || 15}`)
       : manual ? 'flagged while drilling'
       : played ? 'your own move, scoring the same as your line'
       : b.lossPawns > 0 ? `gives up ${b.lossPawns.toFixed(2)} pawns`
                         : 'no loss — Stockfish just chooses differently');
}

// One row per (position, move) on the stub screen, however many files hold it.
function groupStubs(stubs){
  const by = new Map();
  for(const s of stubs){
    if(isArchived(s.deckId)) continue;          // read-only: not offered
    const k = `${s.deckId}|${s.fenKey}|${s.san}`;
    // `fen` is the position BEFORE the side's move, which is what the screen that opens it replays
    // to get the board it starts from. Every stub record carries it.
    if(!by.has(k)) by.set(k, { deckId: s.deckId, opening: s.opening, color: s.color,
                               fenKey: s.fenKey, fen: s.fen, san: s.san, line: s.line,
                               places: [] });
    by.get(k).places.push({ path: s.path, extended: s.extended });
  }
  return [...by.values()];
}

// ---------- sync conflict copies ----------
//
// A warning and nothing else — Tabiya cannot resolve a
// conflict, because deciding which of two versions of a line is yours is exactly the
// judgment a repertoire is made of. What it CAN do is stop the copy being drilled and
// say where it is.
//
// ⚠️ The tap does not navigate, unlike every other banner here. A conflicts screen would
// be a screen with nothing to press: the whole content is a list of paths to go and deal
// with at a keyboard. So it expands in place, under the banner that opened it.
//
// The exclusion happens in foldersync.groupByDeck, which is also where the naming
// patterns and the reason they are tight are written down.
function renderConflicts(list){
  const btn = $('conflictsbtn'), box = $('conflictslist');
  btn.hidden = !list.length;
  if(!list.length){ box.hidden = true; return; }
  setMsg(btn, `⚠️ ${plural(list.length, 'sync conflict copy', 'sync conflict copies')} `
    + 'in your repertoire folder — tap to see which');
  // Collapsed again on every render: the home screen is redrawn after a sync, and a list
  // left open would silently become a list of the files that WERE in conflict.
  box.hidden = true;
  clear(box).appendChild(el('p', null,
    'Your sync tool could not merge these, so it kept both versions. Tabiya is NOT '
    + 'drilling them and NOT writing to them — but the copy holds edits that are missing '
    + 'from the file it copied, so open both on a computer, keep what you want, and '
    + 'delete the copy.'));
  for(const c of list) box.appendChild(el('code', null, c.path));
}

$('conflictsbtn').addEventListener('click', () => {
  const box = $('conflictslist');
  box.hidden = !box.hidden;
});

// The four home banners. Loud on purpose — the stub list especially: between a
// replacement and its extension every affected file ends one move after the change,
// and "lines quietly rot at one move deep" is the named failure mode.
// Settled bookmarks are cleared by the scan itself; see refreshTabState.

// The one writer of a stub's continuation, whether the moves came from a file that had
// already grown back (propagate) or from the board (extend). Both write the SAME thing
// to the SAME places, and two copies of that would be two chances to drift.
//
// extendStubEdits only touches places that are still stubs — a place that grew back by
// hand keeps what it has — and clearStubEdits takes down any marker left standing.
// Returns the number of files actually changed.
// Returns { files, deck } — the REBUILT deck, because a caller writes eval
// markers onto the moves it has just created and they do not exist in the old one.
async function writeStubContinuation(g, contSans){
  if(!contSans.length) throw new Error('There is no continuation to write.');
  const target = await store.getDeck(g.deckId);
  if(!target) throw new Error('That deck is not loaded any more.');
  const fileEdits = [];
  for(const src of target.sources || []){
    let text = PW.applyEdits(src.text, PW.extendStubEdits(src.text, { fenKey: g.fenKey, san: g.san, contSans }).edits);
    text = PW.applyEdits(text, PW.clearStubEdits(text, { fenKey: g.fenKey, san: g.san }).edits);
    if(text !== src.text) fileEdits.push({ rel: src.path, newText: text });
  }
  const deck = fileEdits.length
    ? await applyPgnEdits(target, fileEdits, verifyParses(target, null))
    : target;
  return { files: fileEdits.length, deck };
}

// One place went on by hand: the same moves for the others, from the bookmark card.
async function propagateStub(g, from, done){
  try {
    const target = await store.getDeck(g.deckId);
    const donor = target?.sources.find(s => s.path === from.path);
    if(!target || !donor) throw new Error('The file that has the continuation is not in the deck any more.');
    const contSans = PW.continuationAfter(donor.text, g.fenKey, g.san);
    if(!contSans.length) throw new Error('No continuation found after the move.');
    await writeStubContinuation(g, contSans);   // no markers: these numbers were never measured
    await refreshTabState();
    await done(`\u2713 Continuation written after ${g.san} everywhere.`);
  } catch(e){
    setMsg($('bookmarksmsg'), '\u26a0\ufe0f ' + (e.message || e));
  }
}

// A line of prose with the drill's own spinner turning beside it — every place the app
// is waiting on a search rather than on the user. A still sentence reading "Stockfish is thinking…" is indistinguishable
// from a screen that has given up, and a depth-26 search is long enough for that to
// matter. `role="status"` so a screen reader is told as well as shown.
function thinkingLine(text, cls = 'msg center'){
  const p = el('p', `${cls} thinkline`);
  const spin = el('span', 'enginespin');
  spin.setAttribute('role', 'status');
  spin.setAttribute('aria-label', 'Stockfish is thinking');
  p.appendChild(spin);
  p.appendChild(el('span', null, text));
  return p;
}

// What the [%tab e …] marker for one of the USER's plies says, built out of the ranking
// the move was chosen from. `null` when there is nothing honest to record — no engine, or a
// move the search never scored (see measureOffList).
//
//   evalText — what the user's move is worth, white-positive, like every other marker
//   best     — '=' when the user's move IS the engine's choice, else { san, eval }
//
// The color handed to formatEval is the USER's, and this only ever runs on the user's own plies, so
// side-to-move and player are the same thing here — exactly as they are on a drill card.
function markerFor(ctx, fenBefore, san, lines){
  if(!lines?.length) return null;
  const mine = lines.find(l => sanOf(fenBefore, l.uci) === san);
  if(!mine) return null;
  const top = lines[0];
  const bestSan = sanOf(fenBefore, top.uci);
  const bestEval = E.formatEval(top.cp, top.mate, ctx.g.color);
  return { evalText: E.formatEval(mine.cp, mine.mate, ctx.g.color),
           best: bestSan === san ? '=' : { san: bestSan, eval: bestEval } };
}

// ---------- best moves to move N ----------
// Auto-selects the best moves for both sides, always ending on the user's move, up to a
// given move number.
//
// It is the loop the user would otherwise click through, run automatically: the SAME
// searches, the same ruler (MultiPV, the green button's move on the user's turn, fetchExtendReply's on the
// opponent's), so every move it plays is one the screen would have offered and every
// marker it leaves is the one a click would have left. It only drives advanceExtend —
// a move played by hand while it runs simply becomes part of the run.
//
// Ends ON THE USER's MOVE, always: it stops with the opponent to move once the user's move N
// is played, and never starts move N+1. Nothing is written until the user finishes the line.

// nextMoveNoFor: prepwalk.js.
// The user's move + anaPlus, never short of move anaMin (two settings).
const clampAna = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const anaMin = () => clampAna(settings.anaMin, 2, 99, 15);
const anaPlus = () => clampAna(settings.anaPlus, 1, 40, 5);
// THE CUT POINT AND A CEILING. Not every line needs best moves to move 20: first save up to
// the cut point (e.g. 15), then 5 more moves. The goal: standardized lines up to around move
// 15, and nothing past 20 unless it is a well-known line. So, with L = the move the line ends
// on (the user's last move played), cut = anaMin, ceiling = anaMin + anaPlus:
//   · the box:  L < cut → cut · L < ceiling → ceiling · past it → L + anaPlus on an APPROVED
//     line (lineApproved), otherwise no button at all. An Extend the line card (`until`) offers
//     its own move.
//   · prepared ahead ("Analyze bookmarks", prepUntilFor): L ≤ cut − anaPlus → cut; L < ceiling
//     → ceiling, so the SECOND press (15 → 20) never waits; past it → L + anaPlus when approved,
//     otherwise only the decision itself: more analysis for shorter lines, less for longer ones.
function autoDefaultFor(chess, color, { approved = false, until = null } = {}){
  const n = nextMoveNoFor(chess, color), L = n - 1, cut = anaMin(), plus = anaPlus();
  if(until != null && n <= until) return until;
  if(L < cut) return cut;
  if(L < cut + plus) return cut + plus;
  return approved ? L + plus : null;
}
// prepUntilFor ("Analyze bookmarks"' end of the walk): prepwalk.js › prepUntil.
// A line approved to go past the ceiling: one of the user's moves past move anaMin + anaPlus on a
// line through `key` is 🔒 locked — Trim's Keep on a Long line, or any lock set there by hand.
function lineApproved(d, key){
  if(!d || !key) return false;
  const ceil = anaMin() + anaPlus();
  const byKey = new Map((d.cards || []).map(c => [c.key, c]));
  const locked = new Set([...deckEvalIndex(d).settled].map(k => k.slice(0, k.lastIndexOf('|'))));
  for(const l of d.lines || []){
    if(!l.keys.includes(key)) continue;
    for(const k of l.keys){
      const c = byKey.get(k);
      if(c && (parseInt(c.fen.split(' ')[5], 10) || 0) > ceil && locked.has(k)) return true;
    }
  }
  return false;
}
// The rule's inputs on the Analyze screen, worked out once per screen.
function anaRule(ctx){
  if(ctx.approved == null) ctx.approved = lineApproved(ctx.deckRec, ctx.card?.key);
  return { approved: ctx.approved, until: ctx.bm?.extend?.until ?? null };
}

// The auto-play button's face, on both line-building screens (Extend, Analyze), made easy
// to spot, with a drawn icon rather than `»`. The icon is DRAWN — skip-to-end, two triangles against a bar —
// for the pawn's reason above: a ⏭ character turns into an orange emoji on Android.
// While it runs the face is a filled square and "Stop".
function setAutoGoLabel(btn, running){
  btn.replaceChildren(autoIcon(running ? 'stop' : 'many'), document.createTextNode(running ? 'Stop' : 'Get next moves:'));
}
// One triangle for one move, two for several.
const AUTO_ICON = { stop: 'M6 6h12v12H6Z',
                    one:  'M6 5.5l9.5 6.5L6 18.5ZM15.8 5H18v14h-2.2Z',
                    many: 'M3 5.5l8.5 6.5L3 18.5ZM11.5 5.5l8.5 6.5-8.5 6.5ZM20 5h2.2v14H20Z' };
function autoIcon(kind){
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'autoicon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', AUTO_ICON[kind]);
  svg.appendChild(path);
  return svg;
}


// ================================================================
// Trim — a long line, or a rarely played one
// ================================================================
// Two bookmark kinds, one screen:
//   · LONG LINE — over-long lines bloat a repertoire (thousands of moves), yet some lines
//     really need to be long, so the decision where to cut needs the line from move 15 on.
//     The line is shown whole, the board starts at move 15, any of the user's moves can be
//     the new end ("✂ End the line here"), and 🔒 Keep locks the move where it crossed
//     move N, the same lock as for slightly worse moves.
//   · SMART TRIM — an opponent's move that is rarely played: the rare line with the eval of
//     the current move and the next 5 moves, with buttons to Keep or Delete.
// Nothing searches here, so it opens on any desktop, with or without a Stockfish chosen.
let cgx = null;
let trimCtx = null;     // { b, deckRec, steps, view, startView, focus, order, scope }

function ensureTrimBoard(orientation){
  if(!cgx){
    cgx = Chessground($('trimboard'), {
      orientation, viewOnly: true, coordinates: true,
      movable: { color: undefined, dests: new Map() },
      premovable: { enabled: false }, drawable: { enabled: false }
    });
    ownArrowheads(cgx, 'x');
    tintOnSet(cgx, $('trimboard'));
    // The Analyze screen's row above the board: live eval left, material right.
    attachMaterial(cgx, $('trimboard'), { topSlot: $('trimevalrow') });
  } else cgx.set({ orientation });
}

// The line as steps from the start: the moves that reach the bookmark, the bookmarked
// move, then the first continuation at every node to the end (a long line), or ten plies
// after the rare move (Smart Trim: "the next 5 moves").
function trimSteps(T, b){
  const path = TR.pathTo(T.nodes, T.root, b.fenKey);
  if(b.fenKey !== T.root && !path.length) return null;
  const steps = [];
  let key = T.root;
  for(const p of path){
    const n = T.nodes.get(key), mv = n?.moves.get(p.san);
    if(!mv) return null;
    steps.push({ san: mv.san, uci: mv.uci, fenBefore: n.fen, keyBefore: key, keyAfter: mv.toKey });
    key = mv.toKey;
  }
  const focus = steps.length;                    // index of the bookmarked move
  const first = T.nodes.get(key)?.moves.get(b.repertoire?.[0]?.san);
  if(!first) return null;
  steps.push({ san: first.san, uci: first.uci, fenBefore: T.nodes.get(key).fen, keyBefore: key, keyAfter: first.toKey });
  key = first.toKey;
  const cap = BM.isTrim(b) ? 10 : 400;
  for(let i = 0; i < cap; i++){
    const n = T.nodes.get(key);
    const mv = n && n.moves.values().next().value;
    if(!mv) break;
    steps.push({ san: mv.san, uci: mv.uci, fenBefore: n.fen, keyBefore: key, keyAfter: mv.toKey });
    key = mv.toKey;
  }
  // A node keeps the FEN of the first path that reached it, so after a transposition its
  // move counters are another line's. The FENs here are this line's own, played from the
  // root (otherwise the prepared record would key two positions by the other line's
  // counters, and the analysis PGN could not place them: "2 searches are not on the line").
  const c = new Chess(steps[0].fenBefore);
  for(const s of steps){ s.fenBefore = c.fen(); c.move(s.san); }
  return { steps, focus };
}

// Where the Trim screen's board starts, and the positions it can show from there: a long
// line from move 15 on, Smart Trim from the position before the rare move.
// ⚠️ The board starts AFTER the user's own move at the cut point (Settings' first number, not
// a fixed 15), the move a line ends on. One step short of it suggests ending the line one
// move early.
function trimStartView(long, steps, focus, color){
  if(!long) return focus + 1;
  const cut = anaMin();
  const at = steps.findIndex(s => {
    const [, turn, , , , no] = s.fenBefore.split(' ');
    return (parseInt(no, 10) || 0) >= cut && (!color || turn === color);
  });
  return at >= 0 ? Math.min(at + 1, focus) : focus;
}
function trimFenAt(steps, v){
  if(v === 0) return steps[0].fenBefore;
  const c = new Chess(steps[v - 1].fenBefore);
  c.move(steps[v - 1].san);
  return c.fen();
}

// "Analyze bookmarks" for a Long line or a Smart Trim card (otherwise most bookmarks could
// not be analyzed): every position the Trim screen
// shows, searched once (MultiPV 1, the live eval's own question), so the badge is instant
// and every move in the line, the opponent's included, gets its number.
// The positions, in order, and the line they make (also what the desktop exports for a
// server run, so it is its own function). Null when the bookmark or its line is gone.
export async function trimLineFor(target, deckRec){
  const b = (await store.getBookmarks()).find(x => x.id === target.bmId);
  const built = b && trimSteps(treeFor(deckRec), b);
  if(!built) return null;
  const { steps, focus } = built;
  const from = Math.min(trimStartView(BM.isLong(b), steps, focus, b.color), focus);
  const fens = [];
  for(let v = from; v <= steps.length; v++) fens.push(trimFenAt(steps, v));
  return { fens, lineFrom: trimFenAt(steps, from), lineSans: steps.slice(from).map(s => s.san) };
}
async function prepareTrimLines(target, deckRec, search){
  const line = await trimLineFor(target, deckRec);
  if(!line) return { entries: [], options: [], capped: false };
  const { entries, capped } = await searchFixedLine(line.fens, search);
  // The line itself travels with the record (the desktop writes it as the analysis PGN).
  return { entries, options: [], capped, lineFrom: line.lineFrom, lineSans: line.lineSans };
}

async function renderTrim(r){
  const list = await store.getBookmarks();
  const b = list.find(x => x.id === r.id);
  const deckRec = b && await store.getDeck(b.deckId);
  const built = deckRec && trimSteps(treeFor(deckRec), b);
  if(!b || !deckRec || !built){ await go({ screen: 'bookmarks', id: r.scope || undefined }, true); return; }
  const { steps, focus } = built;
  const long = BM.isLong(b), won = BM.isWon(b);
  // A long line opens at move 15; Smart Trim on
  // the position after the rare move, which is marked as the last move.
  const startView = trimStartView(long, steps, focus, deckRec.color);
  // A prepared analysis (Analyze bookmarks) goes back into the engine's memory first.
  await runAnalyzeOpenHooks({ bmId: b.id, fenKey: b.fenKey, fen: b.fen, color: deckRec.color,
                              mineSans: [b.repertoire?.[0]?.san].filter(Boolean) });
  trimCtx = { b, deckRec, steps, focus, view: startView, long, won,
              evals: deckEvalIndex(deckRec).index, scope: r.scope || null,
              order: bookmarkOrder(list, r.scope || null) };
  $('trimtitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  const rare = numberedSan(steps[focus].fenBefore, steps[focus].san);
  // A won line opens right after the side's move that wins it, so "End the line here" is one tap.
  $('trimsub').textContent = won
    ? `After ${rare} your side is ahead by ${Number(b.won?.pawns ?? 1.5).toFixed(1)} or more, and the line goes on. `
      + 'End it here, or keep it.'
    : long
    ? `This line goes on past move ${b.long?.n ?? settings.longLine ?? 20}. End it earlier, or keep it.`
    : `${rare} is played in ${b.trim?.sharePct ?? '?'}% of ${(b.trim?.total ?? 0).toLocaleString('en-US')} games`
      + ` from here (${b.trim?.source || 'Lichess'}). Keep it, or delete it and its line from your files.`;
  // The bookmark's name under the deck's, as on the Analyze screen.
  $('trimname').textContent = `${b.repertoire.map(x => numberedSan(b.fen, x.san)).join(' / ')} \u00b7 `;
  $('trimname').appendChild(kindBadge('kicon', BM.kindOf(b)));
  $('trimmsg').replaceChildren();
  ensureTrimBoard(deckRec.color === 'w' ? 'white' : 'black');
  drawTrim();
  void drawTrimNav(trimCtx);
}

// The badge never searches by itself (liveeval.js), and nothing else on this screen does,
// so it is fed here: from the numbers the files already hold when they answer for this
// position — after one of the user's moves, that move's eval; before one, the best move's — and
// otherwise from one search at the Analyze depth, for the position on show only.
let trimEvalToken = 0;
function trimFeedEval(ctx, fen, at, next){
  const color = ctx.deckRec.color;
  const white = fen.split(' ')[1] === 'w';
  const note = (text, depth) => {
    const p = BM.pawnsOf(text);
    if(p === null) return false;
    LE.noteEval(fen, { cp: Math.round((white ? p : -p) * 100) }, depth || null);
    return true;
  };
  const markOf = s => s && ctx.evals.get(`${s.keyBefore}|${s.san}`);
  if(at && at.fenBefore.split(' ')[1] === color){
    const e = markOf(at);
    if(e?.eval && note(e.eval, e.depth)) return;
  } else if(next && next.fenBefore.split(' ')[1] === color){
    const e = markOf(next);
    const best = e?.bestSan && e.bestSan !== '=' && e.bestSan !== next.san ? e.bestEval : e?.eval;
    if(best && note(best, e.depth)) return;
  }
  const token = ++trimEvalToken;
  if(!LE.followsBoard()) return;      // Stockfish off: the saved marks only
  const depth = E.compareDepth();
  E.topMoves(fen, 1, { depth }).then(lines => {
    if(token !== trimEvalToken || !lines?.length) return;
    LE.noteLines(fen, lines, depth);
  }).catch(() => {});
}

function trimEvalOf(ctx, s){
  const e = ctx.evals.get(`${s.keyBefore}|${s.san}`);
  return e?.eval ? String(e.eval).replace(/-/g, '−') : '';
}

function drawTrim(){
  const ctx = trimCtx;
  if(!ctx) return;
  const { steps, view } = ctx;
  const at = view === 0 ? null : steps[view - 1];
  let fen = steps[0]?.fenBefore;
  if(at){ const c = new Chess(at.fenBefore); c.move(at.san); fen = c.fen(); }
  cgx.set({ fen, lastMove: at ? [at.uci.slice(0, 2), at.uci.slice(2, 4)] : undefined });
  // The live eval, as on every Analyze screen.
  if(E.hasEngine()){
    trimFeedEval(ctx, fen, at, steps[view]);
    LE.showLiveEval($('trimeval'), fen, ctx.deckRec.color, { panel: $('trimengine'), k: 1 });
  } else LE.hideLiveEval($('trimeval'));

  // The line, in the right-hand sidebar like every board screen's; the user's moves carry
  // their eval, the others what the engine's memory holds. The moves in the files are
  // white, and red the ones "End here" on the move on show would remove (.mdel).
  const cutsHere = (ctx.won || ctx.long) && !!at && view < steps.length
    && at.fenBefore.split(' ')[1] === ctx.deckRec.color;
  const items = steps.map((s, i) => ({ san: s.san, fenBefore: s.fenBefore,
    cls: (i === ctx.focus ? 'tfocus' : '') + (cutsHere && i >= view ? ' mdel' : '') }));
  const goTo = n => { ctx.view = n; drawTrim(); };
  const spans = drawMoveList(clear($('trimline')), items, view, goTo);
  const token = ctx.lineToken = (ctx.lineToken || 0) + 1;
  const labels = numberedLabels(items);
  Promise.all(items.map(it => moveNumber(it, ctx.evals).catch(() => null))).then(nums => {
    if(trimCtx !== ctx || ctx.lineToken !== token) return;
    nums.forEach((x, i) => fillMoveEval(spans[i], x, ctx.deckRec.color));
    const marks = markMoveSymbols(spans, nums, items);
    markBoard(cgx, $('trimboard'), items, marks);
    drawEvalGraph('trimgraphbox', nums, labels, view, goTo,
      { items, marks, orientation: ctx.deckRec.color === 'w' ? 'white' : 'black' });
  });

  // What a tap here would do.
  const acts = clear($('trimactions'));
  const mineAt = at && at.fenBefore.split(' ')[1] === ctx.deckRec.color;
  if(ctx.won){
    $('trimsay').textContent = !at ? 'Pick one of your moves to end the line on.'
      : mineAt ? (view === steps.length ? 'This is where the line ends now.'
                 : `End the line on ${numberedSan(at.fenBefore, at.san)}: ${steps.length - view === 1 ? 'the move after it is removed' : `the ${steps.length - view} moves after it are removed`}.`)
      : 'Pick one of your moves to end the line on — a line ends on your own move.';
    // From the move where the line is already winning on, it is finished at any length.
    const finished = view - 1 >= ctx.focus || endsFinished(at);
    const cut = endHereButton(finished);
    cut.disabled = !mineAt || view === steps.length;
    cut.addEventListener('click', async () => {
      if((finished || await askShortEnd(shortLineMove())) && trimCtx === ctx) void trimCut(at);
    });
    const keep = actPill('ghost', 'check', 'Keep this line');
    keep.title = 'The card goes and does not come back; your files stay as they are';
    keep.addEventListener('click', () => trimAskShort(() => trimKeepWon()));
    acts.append(cut, keep);
  } else if(ctx.long){
    $('trimsay').textContent = !at ? 'Pick one of your moves to end the line on.'
      : mineAt ? (view === steps.length ? 'This is where the line ends now.'
                 : `End the line on ${numberedSan(at.fenBefore, at.san)}: ${steps.length - view === 1 ? 'the move after it is removed' : `the ${steps.length - view} moves after it are removed`}.`)
      : 'Pick one of your moves to end the line on — a line ends on your own move.';
    const cut = endHereButton(endsFinished(at));
    cut.disabled = !mineAt || view === steps.length;
    cut.addEventListener('click', async () => {
      if((endsFinished(at) || await askShortEnd(shortLineMove())) && trimCtx === ctx) void trimCut(at);
    });
    const keep = actPill('ghost', 'lock', 'Keep this line');
    keep.title = `Locks your ${numberedSan(steps[ctx.focus].fenBefore, steps[ctx.focus].san)}, where the line crosses move ${ctx.b.long?.n ?? settings.longLine ?? 20}`;
    keep.addEventListener('click', () => void trimKeepLong());
    acts.append(cut, keep);
  } else {
    const s = steps[ctx.focus];
    const was = numberedSan(s.fenBefore, s.san);
    // What a plain Delete would do, worked out once for this move.
    const probeKey = `${s.keyBefore}|${s.san}`;
    if(ctx.delProbe?.key !== probeKey){
      const p = trimPlan(ctx.deckRec, PW.deleteMoveEdits, { fenKey: s.keyBefore, san: s.san });
      ctx.delProbe = { key: probeKey, places: p.places, alternatives: p.alternatives };
    }
    const alts = ctx.delProbe.places ? [] : ctx.delProbe.alternatives;
    $('trimsay').textContent = alts.length
      ? `${was} is your main line here, with ${alts.map(a => numberedSan(s.fenBefore, a)).join(' and ')} `
        + `written as ${alts.length === 1 ? 'an alternative' : 'alternatives'} after it. Deleting it makes `
        + `${alts.length === 1 ? 'that move' : 'the one you pick'} the main line.`
      : '';
    const keep = actPill('ghost', 'check', `Keep ${was}`);
    keep.addEventListener('click', () => trimAskShort(() => trimKeepRare()));
    acts.append(keep);
    if(alts.length) for(const a of alts){
      const del = actPill('danger', 'trash', `Delete ${was}, make ${numberedSan(s.fenBefore, a)} the main line`);
      del.addEventListener('click', () => void trimDeletePromoting(a));
      acts.append(del);
    } else {
      const del = actPill('danger', 'trash', `Delete ${was} and its line`);
      del.addEventListener('click', () => void trimDelete());
      acts.append(del);
    }
  }
}

document.addEventListener('keydown', e => {
  if(route.screen !== 'trim' || !trimCtx) return;
  if(e.target.closest?.('input, textarea, [contenteditable]')) return;
  const d = BOARD_KEYS[e.key];
  if(d){ e.preventDefault(); trimStep(d); }
});
function trimStep(delta){
  const n = Math.min(trimCtx.steps.length, Math.max(0, trimCtx.view + delta));
  if(n !== trimCtx.view){ trimCtx.view = n; drawTrim(); }
}
$('trimback').addEventListener('click', goBack);

// ---------- Tabiya's trash ----------
// Files a Delete leaves holding nothing of their own go to a `.trash` folder, deleted
// after a number of days set by the user. Each goes to
// `.trash/YYYY-MM-DD/<its path in the folder>`, holding its text from BEFORE the Delete
// (the whole line, so it can be got back), and is listed in `.tabiya/trash.json`, which is
// what the clean-up reads: no device has to list a folder, Android's included. The deck
// scan skips dot folders, so nothing in .trash is ever drilled.
const TRASH_LIST = '.tabiya/trash.json';
async function readTrashList(backend, ref){
  try {
    const t = await backend.readFile(ref, TRASH_LIST);
    const obj = t ? JSON.parse(t) : null;
    return Array.isArray(obj?.items) ? obj.items : [];
  } catch { return []; }
}
const writeTrashList = (backend, ref, items) => backend.writeFile(ref, TRASH_LIST,
  JSON.stringify({ format: 'tabiya-trash', version: 1, items }, null, 1));

async function trashFiles(deckRec, files){
  const t = await writableTarget();
  if(!t || !t.backend.deleteFile) throw new Error('The folder is not writable.');
  const day = new Date().toISOString().slice(0, 10), at = new Date().toISOString();
  // 3.1: every file must still hold what Tabiya just wrote to it (`expect`); another app
  // or device may have changed it since, and that change must not go to the trash unseen.
  // All are checked before the first one moves, so a refusal leaves nothing half done.
  const found = [];
  for(const f of files){
    const from = PF.rootPath(deckRec, f.rel);
    const cur = await PF.onDisk(t.backend, t.ref, from);
    if(f.expect !== undefined && (cur?.text ?? null) !== f.expect){
      runSync().catch(() => {});           // the error says Tabiya reads it again
      throw new PF.ChangedOnDiskError(f.rel.split('/').pop());
    }
    found.push({ f, from, enc: cur?.enc === 'cp1252' ? 'cp1252' : 'utf8' });
  }
  const moved = [];
  try {
    for(const { f, from, enc } of found){
      const to = `.trash/${day}/${from}`;
      // The copy keeps the file's encoding; a text Windows-1252 cannot hold goes as UTF-8.
      try { await t.backend.writeFile(t.ref, to, f.text, enc); }
      catch(e){
        if(enc !== 'cp1252' || !/TABIYA_NOT_1252/.test(e?.message || '')) throw e;
        await t.backend.writeFile(t.ref, to, f.text, 'utf8');
      }
      if((await t.backend.readFile(t.ref, to)) !== f.text) throw new Error(`Could not copy ${f.rel} to the trash.`);
      await t.backend.deleteFile(t.ref, from);
      // The folders it leaves empty go too, where the shell can do it (the desktop).
      if(t.backend.pruneEmptyDirs) try { await t.backend.pruneEmptyDirs(t.ref, from); } catch {}
      moved.push({ path: to, from, deckId: deckRec.id, at });
    }
  } finally {
    // What did move is listed even when a later file failed, so the purge and Undo know it.
    if(moved.length) await writeTrashList(t.backend, t.ref, [...(await readTrashList(t.backend, t.ref)), ...moved]);
  }
  return moved;
}
// Undo of a trashing: the files are written back by the Undo itself; this drops the copies.
async function untrash(items){
  const t = await writableTarget();
  if(!t || !items?.length) return;
  for(const it of items){ try { await t.backend.deleteFile(t.ref, it.path); } catch {} }
  const gone = new Set(items.map(i => i.path));
  await writeTrashList(t.backend, t.ref, (await readTrashList(t.backend, t.ref)).filter(i => !gone.has(i.path)));
}
// On each sync: what has been in the trash longer than settings.trashDays goes for good.
async function purgeTrash(backend, ref){
  const days = Math.max(0, parseInt(settings.trashDays ?? 30, 10) || 0);
  // The dated folders a purge leaves empty go too, where the shell can do it: the desktop.
  // It clears what the phone leaves as well, since folder sync carries them.
  try { await purgeOldTrash(backend, ref, days); }
  finally { if(backend.pruneEmptyTrash) await backend.pruneEmptyTrash(ref).catch(() => {}); }
}
async function purgeOldTrash(backend, ref, days){
  if(!days || !backend.deleteFile) return;
  const items = await readTrashList(backend, ref);
  if(!items.length) return;
  const cutoff = Date.now() - days * 86400000;
  const keep = [];
  for(const it of items){
    if(Date.parse(it.at) > cutoff){ keep.push(it); continue; }
    try { await backend.deleteFile(ref, it.path); } catch { keep.push(it); }
  }
  if(keep.length !== items.length) await writeTrashList(backend, ref, keep);
}

// The edits for one writer over every file of the deck, and what they throw away.
function trimPlan(deckRec, fn, q){
  const fileEdits = [];
  let places = 0, discarded = 0, skipped = 0;
  const alternatives = [];
  for(const src of deckRec.sources || []){
    const r = fn(src.text, q);
    skipped += r.skipped || 0;
    for(const a of r.alternatives || []) if(!alternatives.includes(a)) alternatives.push(a);
    if(!r.edits.length) continue;
    fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
    places += r.places; discarded += r.discarded;
  }
  // A file left holding only moves the deck's OTHER files already play adds nothing any
  // more — decks split one opponent branch per file are common, so deleting a rare move
  // often empties its file down to the shared start. The caller moves these to .trash.
  const redundant = PW.redundantFiles(deckRec.sources, new Map(fileEdits.map(f => [f.rel, f.newText])));
  return { fileEdits, places, discarded, skipped, alternatives, redundant };
}

async function trimWrite(fn, q, said){
  const ctx = trimCtx;
  if(!ctx) return;
  for(const b of $('trimactions').querySelectorAll('button')) b.disabled = true;
  PF.setLastOp(null);
  try {
    const plan = trimPlan(ctx.deckRec, fn, q);
    if(!plan.places) throw new Error(plan.skipped
      ? 'This move is your main line here, with alternatives written after it, so deleting it means '
        + 'choosing which one becomes the main line.'
      : 'The move was not found in your files — nothing written.');
    await applyPgnEdits(ctx.deckRec, plan.fileEdits, verifyParsesEach(ctx.deckRec));
    const op = PF.lastOp;
    // Files left with nothing of their own go to the trash, with their text from
    // before the Delete. Undo writes them back (they are in this operation) and drops the copies.
    let trashed = [], trashErr = '';
    if(plan.redundant.length){
      try {
        trashed = await trashFiles(ctx.deckRec, plan.redundant.map(rel =>
          ({ rel, text: ctx.deckRec.sources.find(s => s.path === rel)?.text ?? '',
            expect: plan.fileEdits.find(e => e.rel === rel)?.newText })));
        PF.setLastOp(op ? { ...op, trashed } : op);
        await runSync();
      } catch(e){ trashErr = e.message || String(e); }
    }
    await unbookmarkQuiet(ctx.b.id);
    const n = plan.redundant.length;
    // Moves, not files or counts. A file emptied of moves of its own still goes to
    // .trash, said in one plain clause; a failure to move it is still said (it needs the user).
    trimDone(said(plan) + (plan.skipped ? ' Where it has alternatives written after it, it was left alone.' : '')
      + (!trashed.length && n && trashErr ? ` (A file left with nothing of its own could not go to .trash: ${trashErr})` : ''), ctx.b);
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('trimmsg'), '⚠️ ' + (e.message || e));
    drawTrim();
  }
}

function trimCut(at){
  return trimWrite(PW.cutAfterEdits, { fenKey: posKey(at.fenBefore), san: at.san, end: true },
    () => `✂ The line now ends on ${numberedSan(at.fenBefore, at.san)}.`);
}
function trimDelete(){
  const s = trimCtx.steps[trimCtx.focus];
  return trimWrite(PW.deleteMoveEdits, { fenKey: s.keyBefore, san: s.san },
    () => `\u{1F5D1} ${numberedSan(s.fenBefore, s.san)} deleted with its line.`);
}

// A main-line move with alternatives written after it cannot just
// go; one of them has to become the main line, and the button says which.
function trimDeletePromoting(alt){
  const s = trimCtx.steps[trimCtx.focus];
  const was = numberedSan(s.fenBefore, s.san), now = numberedSan(s.fenBefore, alt);
  return trimWrite(PW.deletePromotingEdits, { fenKey: s.keyBefore, san: s.san, promote: alt },
    () => `\u{1F5D1} ${was} deleted with its line, and ${now} is the main line now.`);
}

// Keep a long line: 🔒 on the user's move where it crosses move N, from the number the files
// already hold for it (no search needed); with none, Stockfish measures it first.
async function trimKeepLong(){
  const ctx = trimCtx;
  if(!ctx) return;
  const s = ctx.steps[ctx.focus];
  for(const b of $('trimactions').querySelectorAll('button')) b.disabled = true;
  PF.setLastOp(null);
  try {
    let e = ctx.evals.get(`${s.keyBefore}|${s.san}`);
    if(!e?.eval || !e.depth){
      if(!E.hasEngine()) throw new Error('Your files hold no evaluation for this move, and no Stockfish is set up to measure it.');
      $('trimmsg').textContent = `Stockfish is measuring ${s.san}…`;
      const depth = E.compareDepth();
      const a = await E.analyze(s.fenBefore, s.uci, [s.uci], { depth, strict: true });
      if(!a?.played) throw new Error(`Stockfish could not measure ${s.san}.`);
      e = { eval: E.formatEval(a.played.cp, a.played.mate, ctx.deckRec.color), depth, engine: E.engineId() };
    }
    const r = await writeOkMarkers(ctx.deckRec, [{ fenKey: s.keyBefore, san: s.san, engine: e.engine, depth: e.depth,
      marker: PW.formatOkMarker(e.eval, e.depth, e.engine) }]);
    if(!(r.places + r.replaced + (r.kept || 0))) throw new Error(`${s.san} was not found in your files — nothing written.`);
    await unbookmarkQuiet(ctx.b.id);
    trimDone(`\u{1F512} ${numberedSan(s.fenBefore, s.san)} locked — the line stays as it is.`, ctx.b);
    refreshTabState();
  } catch(err){
    setMsg($('trimmsg'), '⚠️ ' + (err.message || err));
    drawTrim();
  }
}

// Keep a won line: the card goes, the files stay as they are; the removal record keeps the
// scan from raising it again.
async function trimKeepWon(){
  const ctx = trimCtx;
  if(!ctx) return;
  PF.setLastOp(null);
  await unbookmarkQuiet(ctx.b.id);
  trimDone(`✓ The line after ${numberedSan(ctx.steps[ctx.focus].fenBefore, ctx.steps[ctx.focus].san)} kept as it is.`, ctx.b);
}

// Keep a rare move: the card goes, the files stay as they are.
// Keep on the Trim screen keeps the line through the move in focus; when it stops before move N,
// on to its end (e.g. a Smart Trim on 8.Qd3 whose line stopped at 13.Ngxe4).
function trimAskShort(keep){
  const ctx = trimCtx;
  if(!ctx) return;
  const s = ctx.steps[ctx.focus];
  void keepThenExtend({ deckRec: ctx.deckRec, fenKey: s.keyBefore, san: s.san, write: keep,
                        said: `\u2713 ${numberedSan(s.fenBefore, s.san)} kept.` });
}

async function trimKeepRare(){
  const ctx = trimCtx;
  if(!ctx) return;
  PF.setLastOp(null);
  await unbookmarkQuiet(ctx.b.id);
  trimDone(`✓ ${numberedSan(ctx.steps[ctx.focus].fenBefore, ctx.steps[ctx.focus].san)} kept.`, ctx.b);
}

// After a decision: what happened, Undo (files and card), and Next bookmark.
function trimDone(text, bm){
  const ctx = trimCtx;
  clear($('trimactions'));
  const msg = $('trimmsg');
  setMsg(msg, text);
  const row = el('div', 'afterwrite');
  const un = actPill('undo', 'undo', 'Undo');
  un.addEventListener('click', async () => {
    un.disabled = true;
    try {
      const trashed = PF.lastOp?.trashed || [];
      const back = PF.lastOp ? await undoLastPgnOp() : null;
      if(trashed.length){ await untrash(trashed); await runSync(); }
      if(!(await store.getBookmarks()).some(x => x.id === bm.id)){
        bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, { ...bm, restored: new Date().toISOString() }));
        await exportBookmarks(bookmarkList);
      }
      bookmarkUndone($('trimnavacts'));
      if(route.screen === 'trim') await renderTrim(route);
      $('trimmsg').textContent = '↩ Undone' + (back ? ' — the files are back as they were.' : '.');
    } catch(e){ setMsg(msg, '⚠️ Undo failed: ' + (e.message || e)); }
  });
  row.appendChild(un);
  msg.appendChild(row);
  bookmarkDone($('trimnavacts'), nextBookmarkRoute(ctx.order, bm.id, ctx.scope, null));
  trimCtx = null;
}

// ================================================================
// Explore — the repertoire as a map
// ================================================================
// The screen that lets Tabiya replace a database GUI such as ChessX for SEEING the
// repertoire rather than only drilling it.
//
// The model is the whole design: positions are FEN-keyed and merge, so the repertoire
// is a directed acyclic graph and this screen navigates it. **A page is a position,
// not a path.** Two move orders that reach the same position show this same page, and
// the page says so. One re-entrant screen, not a hierarchy: the route carries the path
// (for the breadcrumb and the back stack) and the node's identity is its FEN key, so
// the same code draws every depth.
//
// Structure comes from the merged graph and never from the file layout. Someone with
// one Italian.pgn and someone with 108 files get the same map; file names survive as
// LABELS on the rows, which is all they ever were.
//
// No engine, ever — not on entry, not on prefetch. Green means "in your repertoire",
// full stop. Tinting by engine agreement is a good second pass and it would have to be
// cache-only.

let cgt = null;                 // the explore board, one instance for the app's life
let treeCache = new Map();      // deckId -> { stamp, T }
let treeDeck = null, treeT = null, treeNode = null, treePath = [], treeProgress = {};
let treeConflicted = false;     // held so the background marker pass can redraw the rows
let treeWarm = 0;

// Derived on entering the screen from the sources already in IndexedDB, and cached for
// the session — not stored on the deck record. Storing it would mean a BUILD_V bump
// and a new field for store.normalize's read-time whitelist, which has silently eaten
// one twice. Measured on the real repertoire: 212 ms for the 40-file Sicilian.
//
// `updated` is the stamp putDeck writes, so a deck rebuilt by a sync invalidates its
// own map and nothing else.
function treeFor(deckRec){
  const stamp = deckRec.updated || '';
  const hit = treeCache.get(deckRec.id);
  if(hit && hit.stamp === stamp) return hit.T;
  const T = TR.buildTree(deckRec.sources || [], deckRec.color);
  treeCache.set(deckRec.id, { stamp, T });
  return T;
}

// A fifth of a second is not much, and it is the difference between Explore opening at
// once and Explore pausing. The deck screen is a tap away from this one and is idle
// while it is read, so the walk happens there.
function warmTree(id){
  clearTimeout(treeWarm);
  treeWarm = setTimeout(async () => {
    try { const d = await store.getDeck(id); if(d) treeFor(d); }
    catch { /* it will be built on demand */ }
  }, 400);
}

function ensureTreeBoard(orientation){
  // ONE Chessground for the app's lifetime, like the drill's and the compare screen's.
  // Chessground never disconnects the ResizeObserver it installs, so an instance per
  // render leaks and the board can end up pinned to width 0.
  if(!cgt){
    cgt = Chessground($('treeboard'), {
      orientation, coordinates: true,
      premovable: { enabled: false },
      // The arrows are ours; the user drawing their own on a map is not this screen's
      // job. `visible` is what renders autoShapes, `enabled` is what allows drawing.
      //
      // `violet` is a brush of ours, matching the drill's last-move highlight
      // (rgba(128,110,214,.42)) exactly, because it means the same thing there: the
      // OPPONENT moved. Chessground's own `blue` is spoken for — in the drill it is
      // the engine's improvement — and its `purple` is a magenta that reads as a
      // third meaning rather than as the highlight the eye already knows.
      drawable: { enabled: false, visible: true,
                  brushes: { violet: { key: 'v', color: '#806ed6', opacity: 1,
                                       lineWidth: 10 } } },
      trustAllEvents: import.meta.env.DEV
    });
    ownArrowheads(cgt, 't');
    attachMaterial(cgt, $('treeboard'));        // the material count, as in the drill
  } else {
    cgt.set({ orientation });
  }
}

const treeCountDue = keys => {
  const now = Date.now();
  let n = 0;
  for(const k of keys) if(S.isDue(treeProgress[k], now)) n++;
  return n;
};

// The board's own answer. It replaces the status line rather than being added under
// it: both are one line, so nothing below moves, and the board is above both.
function setTreeNote(text, bad, icon){
  const n = $('treenote');
  if(text && icon) setIconText(n, icon, text);
  else n.textContent = text || '';
  n.hidden = !text;
  n.classList.toggle('no', !!bad);
  $('treesay').hidden = !!text;
}

// Forced runs collapse, so the first page is the first real BRANCH point: a White deck
// that only ever plays 1.e4 opens on Black's replies rather than on a choice of one.
async function openTree(id){
  const deckRec = await store.getDeck(id);
  if(!deckRec) return;
  const T = treeFor(deckRec);
  await go({ screen: 'tree', id, path: TR.runFrom(T.nodes, T.root).steps });
}

let treeHeard = null;          // the page Explore last drew: { id, depth }
async function renderTree(r){
  const deckRec = await store.getDeck(r.id);
  if(!deckRec){ await go({ screen: 'home' }, true); return; }
  treeDeck = deckRec;
  const T = treeT = treeFor(deckRec);
  treeProgress = await store.getProgress(deckRec.id);

  // A stored route can outlive the graph it points into — a file edited on the computer
  // and carried in by Syncthing rebuilds the deck under it. Keep the longest prefix
  // that still exists instead of throwing the user back to the deck screen, and correct
  // the history entry so back does not walk into the same gap again.
  const wanted = r.path || [];
  const path = [];
  for(const step of wanted){
    if(!T.nodes.has(step.key)) break;
    path.push(step);
  }
  if(path.length !== wanted.length) history.replaceState({ ...r, path }, '');
  treePath = path;
  const node = treeNode = T.nodes.get(path.length ? path.at(-1).key : T.root);
  if(!node){ await go({ screen: 'deck', id: deckRec.id }, true); return; }

  $('treetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  // An archived deck's Explore is look-only — moves and the lines, no action
  // (Practice, Add to custom training, + More moves, lock, compare, comments: #tree.archived).
  $('tree').classList.toggle('archived', isArchived(deckRec.id));
  setTreeNote('');
  renderTreeCrumb(deckRec, path);
  if(pendingTreeNote){ setTreeNote(pendingTreeNote); pendingTreeNote = ''; }

  // ---- the board ----
  const orientation = deckRec.color === 'w' ? 'white' : 'black';
  ensureTreeBoard(orientation);
  const prevKey = path.length > 1 ? path.at(-2).key : (path.length ? T.root : null);
  const arrived = prevKey ? T.nodes.get(prevKey)?.moves.get(path.at(-1).san) : null;
  const turnColor = node.turn === 'w' ? 'white' : 'black';
  // A step forward sounds; going back, opening the screen and redrawing it do not.
  if(arrived && treeHeard?.id === deckRec.id && path.length > treeHeard.depth) playMove(/x/.test(path.at(-1).san));
  treeHeard = { id: deckRec.id, depth: path.length };
  cgt.set({
    fen: node.fen, orientation, turnColor,
    lastMove: arrived ? [arrived.uci.slice(0, 2), arrived.uci.slice(2, 4)] : undefined,
    movable: { free: false, color: turnColor,
               dests: computeDests(new Chess(node.fen)), showDests: true },
    // ⚠️ Colored by EVAL — see treeShapes.
    drawable: { autoShapes: treeShapes(deckRec, T, node) },
    events: { move: onTreeMove }
  });

  // A leaf says only whose move it is: the reason there is nothing to choose from is
  // the empty-state paragraph's job, and saying it twice reads as a fault.
  const info = clear($('treeinfo'));
  const nd = info.appendChild(el('div', 'navdeck'));
  nd.appendChild(el('span', 'navicon')).appendChild(el('span', 'navside' + (deckRec.color === 'b' ? ' black' : '')));
  nd.appendChild(document.createTextNode(`${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`));
  $('treesay').textContent = (isArchived(deckRec.id) ? 'Archived · look only · ' : '') + (node.moves.size
    ? `${COLOR_LABEL[node.turn]} to move · ${plural(node.leaves, 'line')} from here`
    : `${COLOR_LABEL[node.turn]} to move`);


  // The comments written at this position, and where a new one would go.
  loadTreeComments(deckRec, T);
  treeAnchorNow = treeAnchor(deckRec, node, path);
  renderTreeComment();

  // ---- a conflict: two of the user's OWN moves at one position ----
  // The same position reached any way is the same position, so exactly one continuation
  // can be right — this is an inconsistency already in the repertoire, not a choice.
  // Flagged, never collapsed into a warning, and it does not block navigation. The test
  // is the deck's own card rather than the graph's, so the compare screen it links to
  // is guaranteed to have the two candidates it needs.
  const card = (deckRec.cards || []).find(c => c.key === node.key);
  const conflicted = !!card && card.expected.length > 1;
  const cb = $('treeconflict');
  cb.hidden = !conflicted;
  if(conflicted){
    setIconText(cb, 'warn', `Your files disagree here — ${card.expected.map(e => e.san).join(' vs ')}. Compare them`);
    cb.insertAdjacentHTML('beforeend', ' ' + inlineIcon('next'));
  }

  treeConflicted = conflicted;
  renderTreeRows(deckRec, T, node, conflicted);

  // ---- practice, and where this position lives ----
  const under = TR.cardKeysUnder(T.nodes, node.key, deckRec.color);
  const due = treeCountDue(under);
  const pb = clear($('treepractice'));
  pb.disabled = under.size === 0;
  const pt = pb.appendChild(el('span', 'pt-title'));
  if(under.size) pt.innerHTML = ICONS.play;
  pt.appendChild(el('span', null, under.size ? 'Practice this variant' : 'Nothing to drill here'));
  if(under.size)
    pb.appendChild(el('small', null,
      `${plural(under.size, 'move')} · ${due ? due + ' due now' : 'none due — reviewing early costs nothing'}`));

  // ❌ No "In 14 files: White - Kings Gambit - …" line: nobody reads it, and it is not
  // useful.

  renderTreeLine(deckRec, T, node, path);
  renderTreeMore(deckRec, node);
}

// ---- the arrows, colored by what each move is worth to the user ----
// The row's eval tone, the same three as the number beside it — green ≥ −0.3, amber, red —
// so the board and the list say one thing. With no number: gray on the user's own moves,
// and violet on the opponent's (it still says "they moved").
// Stockfish's moves from "+ More moves" that are not the user's are blue — "the engine says", app-wide.
const TONE_BRUSH = { good: 'green', mid: 'yellow', bad: 'red' };
function treeMoveEval(T, node, san, color){
  const mv = node.moves.get(san);
  if(!mv) return null;
  return node.turn === color ? treeEvals.get(`${node.key}|${san}`) || null
                             : replyEval(T, mv.toKey, color);
}
function treeShapes(deckRec, T, node){
  const mine = node.turn === deckRec.color;
  const out = [...node.moves.values()].map(mv => {
    // The OPPONENT's moves are always violet: colored by how the USER's reply stands,
    // 2.g3 in red read as "a bad move" when it is White's best line.
    if(!mine) return arrow(mv.uci, 'violet');
    const ev = treeMoveEval(T, node, mv.san, deckRec.color);
    const tone = ev ? evalTone(ev.eval, deckRec.color) : '';
    return arrow(mv.uci, TONE_BRUSH[tone] || 'paleGrey');
  });
  for(const m of treeMore.get(node.key) || []) if(!node.moves.has(m.san)) out.push(arrow(m.uci, 'blue'));
  return out;
}

// What a move is worth to the USER, in centipawns, for sorting — null when there is no number.
function mineCp(ev, color){
  const p = BM.pawnsOf(ev?.eval);
  return p === null ? null : Math.round(p * 100) * (color === 'w' ? 1 : -1);
}

// ---- "+ More moves" (the drill's analysis) ----
// More moves for the user's color: the drill's candidate list (Tabiya helps make a decision,
// it does not add secondary lines): the best move, the user's move and, if the user's move is not the second best,
// Stockfish's second best. Asked for (never on entry: this screen runs no engine by
// itself), cached for the session per position. The rows are INFORMATION: the files hold
// one reply per position, and replacing the user's move is the Analyze screen's job.
const treeMore = new Map();     // posKey -> [{ san, uci, cp, mate, mine, rank }], best first
let treeMoreToken = 0;
function renderTreeMore(deckRec, node){
  const list = clear($('treemorelist'));
  const btn = $('treemore');
  const mine = node.turn === deckRec.color && node.moves.size > 0;
  btn.hidden = !mine || !engineOffered() || treeMore.has(node.key);
  if(!btn.firstChild) setIconLabel(btn, 'bulb', 'More moves');   // no "+" in the label
  btn.classList.toggle('disabled', !E.hasEngine());
  btn.title = E.hasEngine() ? '' : ENGINE_MISSING;
  if(!mine) return;
  const got = treeMore.get(node.key);
  if(!got) return;
  const box = el('div', 'candidates morecands');
  const RANK = { 1: "Stockfish's choice", 2: "Stockfish's second choice" };
  for(const m of got){
    const ev = E.formatEval(m.cp, m.mate, deckRec.color).replace(/-/g, '\u2212');
    const note = m.mine ? (m.rank ? 'your line \u00b7 ' + RANK[m.rank] : 'your line') : RANK[m.rank];
    box.appendChild(candRow(m.mine ? 'good' : 'better', numberedSan(node.fen, m.san), ev, note));
  }
  list.appendChild(box);
}
// The drill's own search (E.analyze): one ranking for Stockfish's move and the user's. The
// runner-up only comes from the UNRESTRICTED ranking; when the user's move fell outside it and
// analyze had to re-rank, the top-three search supplies it (usually the same cached one).
async function treeMoreRows(node){
  const ucis = [...node.moves.values()].map(mv => mv.uci);
  const a = await E.analyze(node.fen, null, ucis);
  if(!a?.best) throw new Error('Stockfish could not search this position.');
  const second = a.second || (await E.topMoves(node.fen, 3))[1] || null;
  const rows = [];
  const add = (l, rank) => {
    if(!l) return;
    const had = rows.find(r => r.uci === l.uci);
    if(had){ had.rank = had.rank || rank; return; }
    rows.push({ san: sanOf(node.fen, l.uci), uci: l.uci, cp: l.cp, mate: l.mate,
                mine: ucis.includes(l.uci), rank });
  };
  add(a.best, 1);
  for(const x of a.expected) add(x, x.uci === a.best.uci ? 1 : x.uci === second?.uci ? 2 : null);
  if(second && !ucis.includes(second.uci)) add(second, 2);
  return rows.sort((x, y) => (x.rank || 9) - (y.rank || 9) || y.cp - x.cp);
}
$('treemore').addEventListener('click', async () => {
  if(!E.hasEngine()){ setTreeNote(ENGINE_MISSING, true, 'warn'); return; }
  const node = treeNode, deckRec = treeDeck;
  if(!node || !deckRec) return;
  const token = ++treeMoreToken;
  const btn = $('treemore');
  btn.hidden = true;
  const list = clear($('treemorelist'));
  list.appendChild(thinkingLine('Stockfish is thinking…'));
  try {
    const rows = await treeMoreRows(node);
    if(token !== treeMoreToken || treeNode !== node) return;
    treeMore.set(node.key, rows);
  } catch(e){
    if(token !== treeMoreToken || treeNode !== node) return;
    setIconText(clear(list).appendChild(el('p', 'msg center')), 'warn', String(e.message || e));
    btn.hidden = false;
    return;
  }
  renderTreeMore(deckRec, node);
  cgt?.set({ drawable: { autoShapes: treeShapes(deckRec, treeT, node) } });
});

// The eval of the USER's reply at `key` (the position after an opponent's move), or null.
// Two replies is a conflict page: the worse one for the user, since that is the one to fix.
function replyEval(T, key, color){
  const n = T.nodes.get(key);
  if(!n || n.turn !== color) return null;
  let worst = null;
  for(const mv of n.moves.values()){
    const ev = treeEvals.get(`${key}|${mv.san}`);
    if(!ev) continue;
    const p = BM.pawnsOf(ev.eval);
    if(p === null) continue;
    const mine = color === 'w' ? p : -p;
    if(!worst || mine < worst.mine) worst = { ...ev, mine };
  }
  return worst;
}

// ---- a single line, walked with ‹ › ----
// A row with only one line
// under it lands on its FIRST move, and the page shows the whole line with that move
// highlighted and ‹ › to step (arrow keys on the desktop). A page is "on a line" when
// nothing below it branches (leaves === 1); the line starts at the first move of the
// path from which that holds, i.e. the move tapped on the last branching page.
let treeLine = null;            // { prev, next } paths, or null when not on a line
let treeHere = null;            // { deckRec, T, node, path }, for the arrow keys and the wheel
function renderTreeLine(deckRec, T, node, path){
  treeHere = { deckRec, T, node, path };
  const box = clear($('treeline'));
  treeLine = null;
  const on = path.length > 0 && node.leaves === 1;
  box.hidden = !on;
  $('treerows').hidden = on;
  if(!on) return;
  $('treeempty').hidden = true;

  let s = path.length - 1;
  while(s > 0 && T.nodes.get(path[s - 1].key)?.leaves === 1) s--;
  const startKey = s === 0 ? T.root : path[s - 1].key;
  const run = TR.runFrom(T.nodes, node.key, 400);
  const steps = [...path.slice(s), ...run.steps];
  const cur = path.length - 1 - s;

  // The labels carry their NAGs, as a row's do; formatRun numbers them from the start.
  const labels = [];
  let at = startKey;
  for(const st of steps){
    const mv = T.nodes.get(at)?.moves.get(st.san);
    labels.push(mv?.nag ? st.san + mv.nag : st.san);
    at = st.key;
  }
  const tokens = TR.formatRun(T.nodes.get(startKey).fen, labels).split(' ');

  const line = el('div', 'tl-moves');
  at = startKey;
  let turn = T.nodes.get(startKey).turn;
  const base = path.slice(0, s);
  tokens.forEach((tok, i) => {
    const st = steps[i];
    const b = el('button', 'tl-move' + (i === cur ? ' here' : ''), tok);
    b.type = 'button';
    if(i !== cur) b.addEventListener('click', () =>
      go({ screen: 'tree', id: deckRec.id, path: [...base, ...steps.slice(0, i + 1)] }, true));
    line.appendChild(b);
    const ev = turn === deckRec.color ? treeEvals.get(`${at}|${st.san}`) : null;
    if(ev) line.appendChild(el('span', 'tr-eval ' + evalTone(ev.eval, deckRec.color),
                               ev.eval.replace(/-/g, '\u2212')));
    at = st.key;
    turn = turn === 'w' ? 'b' : 'w';
  });
  box.appendChild(line);

  const nav = el('div', 'tl-nav');
  const prev = el('button', 'pill');
  const next = el('button', 'pill');
  prev.type = next.type = 'button';
  prev.innerHTML = ICONS.prev; next.innerHTML = ICONS.next;
  prev.title = 'Previous move'; next.title = 'Next move';
  prev.setAttribute('aria-label', prev.title); next.setAttribute('aria-label', next.title);
  // ‹ (and the wheel, the arrow key) one move back, also from the line's first move: to the
  // page before it. Not history.back(): after moving with the wheel (entries REPLACED) it left
  // the explorer for the deck page.
  // The explorer's own ← still leaves in one step.
  treeLine = {
    prev: () => go({ screen: 'tree', id: deckRec.id, path: path.slice(0, -1) }, true),
    next: cur < steps.length - 1
      ? () => go({ screen: 'tree', id: deckRec.id, path: [...path, steps[cur + 1]] }, true)
      : null
  };
  next.disabled = !treeLine.next;
  prev.addEventListener('click', () => treeLine?.prev());
  next.addEventListener('click', () => treeLine?.next?.());
  nav.append(prev, next);           // no "3 / 14" — see the Trim screen
  box.appendChild(nav);

  $('treesay').textContent = cur === steps.length - 1
    ? `${COLOR_LABEL[node.turn]} to move · end of the line`
    : `${COLOR_LABEL[node.turn]} to move · one line from here`;
}

document.addEventListener('keydown', e => {
  if(route.screen !== 'tree' || !treeHere) return;
  if(e.target.closest?.('input, textarea, [contenteditable]')) return;
  const d = BOARD_KEYS[e.key];
  if(d){ e.preventDefault(); treeStep(d); }
});

// One move along, on any page: a branching page goes on with its first move, the main line.
function treeStep(delta){
  const { deckRec, T, node, path } = treeHere;
  const to = p => go({ screen: 'tree', id: deckRec.id, path: p }, true);
  const mainAt = n => { const m = n && [...n.moves.values()][0]; return m ? { san: m.san, key: m.toKey } : null; };
  if(delta === -Infinity) return path.length ? void to([]) : undefined;
  if(delta === Infinity){
    const p = [...path];
    for(let s = mainAt(node); s && p.length < 400; s = mainAt(T.nodes.get(s.key))) p.push(s);
    return p.length > path.length ? void to(p) : undefined;
  }
  if(delta < 0){
    if(treeLine) return void treeLine.prev();
    return path.length ? void to(path.slice(0, -1)) : undefined;
  }
  if(treeLine) return void treeLine.next?.();
  const s = mainAt(node);
  if(s) to([...path, s]);
}

// The arrow keys and the wheel: with the pointer on the board, down = forward. A touchpad's small
// steps add up to one move.
const BOARD_KEYS = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
function boardStepper(){
  if(route.screen === 'compare' && anaCtx) return anaStep;
  if(route.screen === 'compare' && afterLive()) return afterStep;
  if(route.screen === 'trim' && trimCtx) return trimStep;
  if(route.screen === 'tree' && treeHere) return treeStep;
  return null;
}
let wheelSum = 0;
document.addEventListener('wheel', e => {
  if(!e.target.closest?.('#compareboard, #trimboard, #treeboard')) return;
  const step = boardStepper();
  if(!step) return;
  e.preventDefault();
  wheelSum = Math.abs(e.deltaY) >= 50 ? e.deltaY : wheelSum + e.deltaY;
  if(Math.abs(wheelSum) < 50) return;
  step(wheelSum > 0 ? 1 : -1);
  wheelSum = 0;
}, { passive: false });

// The path you took, each move tappable. The only part of this screen that is about a
// path rather than a position — and the reason a jump between transpositions can still
// say something true about how you got there.
function renderTreeCrumb(deckRec, path){
  const crumb = clear($('treecrumb'));
  // "Start", not ⌂: the header's ⌂ is Home.
  const home = el('button', null, 'Start');
  home.type = 'button';
  home.title = 'The start position';
  home.addEventListener('click', () => go({ screen: 'tree', id: deckRec.id, path: [] }));
  crumb.appendChild(home);
  // The desktop's move list shows each position's comment after its move, as chess GUIs do.
  // The phone's breadcrumb hides them (.crumbnote); the CURRENT
  // position's comment is #treecomment, which follows the list. A comment on the user's own move is
  // filed under two positions, the one before it and the one after; it is shown once, after
  // the move, where the PGN has it (the earlier copy is dropped when the next is the same).
  let lastNote = null;
  const note = key => {
    const list = treeComments?.get(key) || [];
    if(!list.length) { lastNote = null; return; }
    if(lastNote && lastNote.dataset.text === list[0].text) lastNote.remove();
    lastNote = crumb.appendChild(el('span', 'crumbnote',
      list[0].text + (list.length > 1 ? `  +${list.length - 1}` : '')));
    lastNote.dataset.text = list[0].text;
  };
  if(path.length) note(treeT?.root);

  // A deck's root is always the start of a game, so the numbering starts there.
  let turn = 'w', no = 1;
  path.forEach((step, i) => {
    const label = turn === 'w' ? `${no}.${step.san}`
                : i === 0 ? TR.blackNo(no) + step.san : step.san;
    if(turn === 'w') turn = 'b'; else { turn = 'w'; no++; }
    if(i === path.length - 1){
      // The current position's comment is #treecomment, so the same text before it goes.
      const cur = treeComments?.get(step.key)?.[0]?.text;
      if(lastNote && cur && lastNote.dataset.text === cur) lastNote.remove();
      crumb.appendChild(el('span', 'here', label));
      return;
    }
    const b = el('button', null, label);
    b.type = 'button';
    b.addEventListener('click', () =>
      go({ screen: 'tree', id: deckRec.id, path: path.slice(0, i + 1) }));
    crumb.appendChild(b);
    note(step.key);
  });
}

// A row's moves, with the eval a deck analysis wrote beside each of the USER's moves —
// inline: `4.Nf3 +0.3 d6 5.Bc4 +0.2 Nf6`. formatRun gives
// one token per move, so the tokens and the row's steps line up one for one, and the
// position BEFORE each step is what its marker is keyed on. White-positive, like every
// number in the app; the marker's ASCII minus becomes the display one.
// How an eval stands for the USER, as a color — the rule: green down to −0.3, amber at
// −0.4 and −0.5, red from −0.6. The goal is the best possible repertoire, and anything
// worse than −0.6 in the opening phase is gently penalized.
// Judged from the user's side, so +0.6 in a Black deck is red, and deliberately NOT tied to the
// Analyze dialog's "lines that reach" threshold, which changes per run. Whole centipawns,
// because −0.3 in floating point is not quite −0.3.
// ⚠️ In hundredths the tenths read literally: green from −0.30 up, red from −0.60
// down, amber everything between (−0.31 … −0.59). A one-decimal marker gets exactly the
// color it had before.
function evalTone(text, color){
  const p = BM.pawnsOf(text);
  if(p === null) return '';
  const cp = Math.round(p * 100) * (color === 'w' ? 1 : -1);
  return cp >= -30 ? 'good' : cp > -60 ? 'mid' : 'bad';
}

function treeRunLabel(node, row, color){
  const span = el('span', 'tr-moves');
  const tokens = TR.formatRun(node.fen, row.sans).split(' ');
  let at = node.key, turn = node.turn;
  tokens.forEach((tok, i) => {
    const st = row.steps?.[i];
    span.appendChild(document.createTextNode((i ? ' ' : '') + tok));
    const ev = st && turn === color ? treeEvals.get(`${at}|${st.san}`) : null;
    // ⚠️ The FIRST move's number is not printed here: it is the row's own evaluation and
    // it has a column of its own on the right, where it lines up with every other row's,
    // so the lines that need improving show at a glance. The later moves of a branchless tail keep theirs inline, because a tail
    // is one row carrying several moves and they have nowhere else to go.
    if(ev && i > 0) span.appendChild(el('span', 'tr-eval ' + evalTone(ev.eval, color),
                                        ' ' + ev.eval.replace(/-/g, '−')));
    // What the best alternative to this move costs — exactly the number needed to decide
    // whether to keep a line. Muted and untoned: it is context for the number beside it,
    // not a verdict of its own. Shown as move and number.
    const alt = ev ? treeAlts.get(`${at}|${st.san}`) : null;
    if(alt) span.appendChild(el('span', 'tr-alt',
                                ` (${alt.altSan} ${alt.altEval.replace(/-/g, '−')})`));
    at = st?.key;
    turn = turn === 'w' ? 'b' : 'w';
  });
  return span;
}

// One row per continuation, each carrying its collapsed forced run. Order is derived
// and never inherited from anyone's folder layout: lines under the branch descending,
// then the deepest line under it, then SAN. The branch carrying the most preparation
// IS the main line, and it says so by being at the top.
function renderTreeRows(deckRec, T, node, conflicted){
  const box = clear($('treerows'));
  const rows = TR.rowsFor(T.nodes, node.key);
  $('treeempty').hidden = rows.length > 0;
  // ⚠️ BEST FOR THE USER FIRST — by the number each row shows
  // (on the opponent's pages, the user's reply's). A row with no number keeps its place after
  // the measured ones; Array.sort is stable, so ties keep the tree's own order.
  const cpOf = new Map(rows.map(r => [r, mineCp(treeMoveEval(T, node, r.san, deckRec.color), deckRec.color)]));
  rows.sort((a, b) => {
    const x = cpOf.get(a), y = cpOf.get(b);
    return x === null ? (y === null ? 0 : 1) : y === null ? -1 : y - x;
  });
  // The marker pass redraws the rows when the numbers land, so the arrows follow here.
  if(cgt && treeNode === node) cgt.set({ drawable: { autoShapes: treeShapes(deckRec, T, node) } });

  for(const row of rows){
    const b = el('button', 'treerow' + (row.dubious ? ' dubious' : '') +
                            (conflicted ? ' conflict' : ''));
    b.type = 'button';
    const top = el('div', 'tr-top');
    top.appendChild(treeRunLabel(node, row, deckRec.color));

    // The row's own evaluation, in its own column beside the count so the numbers line
    // up down the page rather than sitting wherever the moves happen to end. It is the
    // number for the move THIS row offers — the decision — and the rows are one ply deep,
    // which is what makes them comparable at all. The two halves are one feature.
    //
    // ⚠️ On the OPPONENT's pages too — the number there is the user's REPLY's (2...exf4 →
    // the eval of the user's 3.Nf3), so every row on every page carries one, and it means
    // the same thing: how the user's line stands right after this row, so the lines to work
    // on show at a glance. A page the files disagree about has two replies; the worse of them is shown, because that is the one
    // to work on. Nothing under the move (the line stops on the opponent's move): blank.
    const own = node.turn === deckRec.color
      ? treeEvals.get(`${node.key}|${row.san}`) : replyEval(T, row.firstKey, deckRec.color);
    top.appendChild(own
      // ⚠️ Toned on the USER's pages only: on the opponent's the number (the user's
      // reply's) stays, in gray, so a red number never reads as "this move is bad".
      ? el('span', 'tr-ev ' + (node.turn === deckRec.color ? evalTone(own.eval, deckRec.color) : 'opp'),
           own.eval.replace(/-/g, '−'))
      : el('span', 'tr-ev'));

    // ⚠️ "1 line" is not what a finished line has to say: it tells the user what is
    // already visible. A row that has no branch left carries the whole line and says so.
    // Rows are one ply even at a tail, so an "end of line" there would read as
    // "the line ends at this move". A tail is 1 line.
    top.appendChild(el('span', 'tr-count', plural(row.leaves, 'line')));
    b.appendChild(top);
    // A second move kept on purpose at the user's turn — drilled, and said so.
    if(row.side) b.appendChild(el('div', 'tr-meta tr-side', 'side line'));

    const meta = el('div', 'tr-meta');
    // Checked properly, and which move. A row is a COLLAPSED RUN, so the validated
    // move is often not its first — badging only the first would hide every validation inside
    // a forced sequence, which is most of them. So the run is walked, and the badge
    // NAMES the move it found: "✓ Nc3 d30" claims exactly one move, which is what a
    // validation is a statement about. A bare tick on a three-move run would be
    // claiming the other two as well.
    let ok = null, at = node.key;
    for(const st of row.steps || []){
      const v = treeOks.get(at);
      if(v && v.san === st.san){ ok = v; break; }
      at = st.key;
    }
    if(ok){
      const badge = el('span', 'tr-ok');
      setIconText(badge, 'lock', ok.san + (ok.depth ? ' d' + ok.depth : ''));
      badge.title = okText(ok);
      meta.appendChild(badge);
    }
    const keys = TR.cardKeysUnder(T.nodes, row.firstKey, deckRec.color);
    if(keys.size) meta.appendChild(el('span', null, plural(keys.size, 'move')));
    const due = treeCountDue(keys);
    if(due) meta.appendChild(el('span', 'tr-due', `${due} due`));
    if(meta.children.length) b.appendChild(meta);

    b.addEventListener('click', () =>
      go({ screen: 'tree', id: deckRec.id, path: [...treePath, ...row.steps] }));
    box.appendChild(b);
  }
  renderTreeLock(deckRec, node);
  void renderTreeBookmark(deckRec, node);
}

// ---- Bookmark / Delete bookmark, on the map ----
// The drill's bookmark, for a line you want to change. It is about a move of YOURS: the one played
// from this page or, on a page where the other side moves, the one that led here. Where the files
// stop, it is the line itself ("Continue the line"). null = nothing here to bookmark.
function treeBookmarkTarget(deckRec, node){
  if(!node.moves.size && treePath.length){
    const from = treeT.nodes.get(treePath.length > 1 ? treePath.at(-2).key : treeT.root);
    const san = treePath.at(-1).san;
    const mine = from?.turn === deckRec.color && deckRec.cards.find(c => c.key === from.key && c.expected.length);
    if(mine) return { card: mine, san };
    return from ? { end: true, card: { key: from.key, fen: from.fen }, san } : null;
  }
  const at = node.turn === deckRec.color ? node.key
    : treePath.length > 1 ? treePath.at(-2).key : treePath.length ? treeT.root : null;
  const card = at && deckRec.cards.find(c => c.key === at && c.expected.length);
  return card ? { card, san: node.turn === deckRec.color ? null : treePath.at(-1).san } : null;
}

async function renderTreeBookmark(deckRec, node){
  const btn = $('treebookmark');
  const target = isArchived(deckRec.id) ? null : treeBookmarkTarget(deckRec, node);
  btn.hidden = true;
  if(!target) return;
  const { card, san, end } = target;
  const list = await store.getBookmarks();
  if(treeNode !== node) return;
  const have = BM.findAt(list, deckRec.id, card.key);
  setIconLabel(btn, have ? 'bookmarkOff' : 'bookmark',
    (have ? 'Delete bookmark' : 'Bookmark') + (san ? ' ' + numberedSan(card.fen, san) : ''));
  btn.title = have ? 'Take this position off the bookmarks'
    : end ? 'The line stops here: write it down to continue it later'
    : 'Write this position down to look at on the computer';
  btn.hidden = false;
  btn.disabled = false;
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      if(have) bookmarkList = await store.editBookmarks(cur => BM.remove(cur, have.id));
      else {
        const when = new Date().toISOString();
        const bm = end ? { ...shortBookmark(deckRec, { fenKey: card.key, fen: card.fen, san }, when), byHand: true }
          : BM.makeBookmark({ deck: deckRec, card: { key: card.key, fen: card.fen }, kind: 'manual', when,
              repertoire: card.expected.map(e => ({ san: e.san,
                eval: treeEvals.get(`${card.key}|${e.san}`)?.eval || '\u2014' })),
              suggested: null, places: placesFor(deckRec, card.key, card.expected.map(e => e.san)) });
        bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, bm));
      }
      await exportBookmarks(bookmarkList);
      showBookmarkCount(shownBookmarks(bookmarkList).length);
    } catch(e){ setTreeNote(String(e.message || e), true, 'warn'); }
    if(treeNode === node) await renderTreeBookmark(deckRec, node);
  };
}

// ---- 🔒 Lock / Unlock, on the map ----
// Validated lines are "locked" lines (a padlock beside lines you want to play even if
// there is a better move), and moves can be locked from the explorer too. It writes the
// very marker ✓ Keep writes. The rule on where a verdict may be made is kept: this page IS
// the position, on a board.
//
// One button per move of the user's at this page — normally one; two on a page the files
// disagree about, and each can be locked on its own terms.
function renderTreeLock(deckRec, node){
  const box = clear($('treelock'));
  const mine = node.turn === deckRec.color ? [...node.moves.values()] : [];
  box.hidden = !mine.length;
  if(box.hidden) return;
  const ok = treeOks.get(node.key);
  for(const mv of mine){
    const locked = ok?.san === mv.san;
    // The move is named only when there is more than one to choose: two answers of the
    // user's at one position.
    const label = mine.length > 1 ? ' ' + numberedSan(node.fen, mv.san) : '';
    const b = el('button', 'ghost tool lockbtn' + (locked ? ' locked' : ''));
    setIconLabel(b, locked ? 'unlock' : 'lock', (locked ? 'Unlock' : 'Lock') + label);
    b.type = 'button';
    b.title = locked ? okText(ok)
      : `Lock ${mv.san} in your files, with the number they hold for it, if any`;
    b.addEventListener('click', () => locked ? unlockTreeMove(mv, ok) : lockTreeMove(mv));
    box.appendChild(b);
  }
  // Any position of the user's can be analyzed from here, bookmark or no bookmark.
  if(engineOffered()){
    const an = el('button', 'ghost tool anabtn');
    // "Evaluate", so it does not share a word with the Analysis page's batch runs.
    setIconLabel(an, 'search', 'Evaluate');
    an.title = 'Evaluate this position with Stockfish';
    an.type = 'button';
    an.disabled = !E.hasEngine();
    if(!E.hasEngine()) an.title = ENGINE_MISSING;
    an.addEventListener('click', () => go(positionRoute(deckRec, node.key)));
    box.appendChild(an);
  }
}

async function lockTreeMove(mv){
  const deckRec = treeDeck, node = treeNode;
  if(!deckRec || !node) return;
  // No search, on either app: saying "I play 2.Nc3" needs no analysis. The number the files
  // hold goes in, or none.
  for(const b of $('treelock').querySelectorAll('button')) b.disabled = true;
  try {
    const r = await lockFromFiles(deckRec, node.key, mv.san);
    if(treeNode !== node) return;
    await renderTree(route);
    setTreeNote(`${mv.san} locked` + (r.eval ? ` at ${r.eval.replace(/-/g, '−')}` : '') + '.', false, 'lock');
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setTreeNote(String(e.message || e), true, 'warn');
    for(const b of $('treelock').querySelectorAll('button')) b.disabled = false;
  }
}

async function unlockTreeMove(mv, ok){
  const deckRec = treeDeck, node = treeNode;
  if(!deckRec || !node) return;
  if(!await askConfirm(`Unlock ${mv.san}?\n\nThe check recorded on it (${okCheck(ok)}) `
      + `is removed from your files, and Stockfish's suggestions at this position count again `
      + `in the drill.`, { ok: 'Unlock' })) return;
  try {
    const fileEdits = [];
    for(const src of deckRec.sources || []){
      const r = PW.removeOkEdits(src.text, [{ fenKey: node.key, san: mv.san }]);
      if(r.edits.length) fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
    }
    if(fileEdits.length) await applyPgnEdits(deckRec, fileEdits, verifyMarkerWrite(deckRec, null));
    await renderTree(route);
    setTreeNote(fileEdits.length ? `${mv.san} unlocked.` : `No lock on ${mv.san} was found.`,
      false, fileEdits.length ? 'unlock' : null);
    refreshTabState();                    // deliberately not awaited
  } catch(e){ setTreeNote(String(e.message || e), true, 'warn'); }
}

// The board is live. A move that is in the repertoire navigates to it; one that is not
// says so and snaps back. The rejection path is built deliberately rather than as an
// afterthought: it is exactly where "add this line to my repertoire" will hook in.
async function onTreeMove(orig, dest){
  const node = treeNode;
  if(!node) return;
  const board = new Chess(node.fen);
  const back = () => {
    // turnColor has to be reset too: chessground flipped it internally when the move was
    // played, and without this the board would be waiting for the other side.
    const who = node.turn === 'w' ? 'white' : 'black';
    cgt.set({ fen: node.fen, turnColor: who,
              movable: { color: who, dests: computeDests(board) } });
  };
  let promo = '';
  if(isPromotion(node.fen, orig, dest)){
    // The same picker as the drill, and it has to handle a board that is NOT oriented
    // to the side promoting: on this screen either color can be to move, so the strip
    // runs from whichever edge the last rank is on.
    promo = await askPromotion($('treeboard'), dest, node.turn,
                               treeDeck.color === 'w' ? 'white' : 'black');
    if(promo === null || treeNode !== node){ if(treeNode === node) back(); return; }
  }
  const uci = orig + dest + promo;

  const mv = [...node.moves.values()].find(m => m.uci === uci);
  if(mv){
    // Straight to the move's own position, not to the end of its forced run: the board
    // has just been told a piece moved there, and it has to be showing that. The row
    // for the same move is the shortcut past the run.
    go({ screen: 'tree', id: treeDeck.id, path: [...treePath, { san: mv.san, key: mv.toKey }] });
    return;
  }
  offerTreeBookmark(node, sanOf(node.fen, uci), uci);
  back();
}

// A move that is not in the files, kept for the desktop's Analyze screen.
// At the user's own move, against the move played there; anywhere else, a new branch ('branch').
function offerTreeBookmark(node, san, uci){
  setTreeNote(`${san} isn't in your repertoire yet.`, false);
  if(isArchived(treeDeck.id)) return;
  const b = iconButton('pill sm', 'bookmark', `Bookmark ${san}`);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const d = treeDeck;
      let list = await store.getBookmarks();
    const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
      const card = d.cards.find(c => c.key === node.key);
      const when = new Date().toISOString();
      const bm = card && card.expected.length
        ? BM.makeBookmark({ deck: d, card, repertoire: card.expected.map(e => ({ san: e.san, eval: '\u2014' })),
            suggested: { san, eval: '\u2014' }, places: placesFor(d, card.key, card.expected.map(e => e.san)), when })
        : { ...BM.makeBookmark({ deck: d, card: { key: node.key, fen: node.fen }, repertoire: [], kind: 'branch',
              suggested: { san, eval: '\u2014' }, places: [], when }), id: BM.branchId(d.id, node.key, san),
              after: posKey(new Chess(node.fen).move(san).after) };
      if(list.some(x => x.id === bm.id) || (card && BM.findAt(list, d.id, node.key))){
        setTreeNote(`This position is already bookmarked.`, false);
        return;
      }
      list = BM.upsert(list, bm);
      list = await store.putBookmarks(list, bmBase);   // only this pass's changes, onto the list as it is now
      bookmarkList = list;
      await exportBookmarks(list);
      showBookmarkCount(shownBookmarks(list).length);
      setTreeNote(`${san} bookmarked. Review it from Bookmarks on the desktop.`, false, 'bookmark');
    } catch(e){ setTreeNote(String(e.message || e), true, 'warn'); }
  });
  $('treenote').append(' ', b);
}

// ---------- comments on the map ----------
// The drill's comments, on the screen where the whole repertoire is. The overlay and
// the write path are shared exactly (see commentCtx); the ONE thing that had to be
// decided for this screen is where a NEW comment hangs.
//
// ── the second anchor rule ──────────────────────────────────────────────────────
// In the drill a card is always the user's turn, so a new comment hangs on the user's own move —
// the anchor [%tab x] uses, which means a later move replacement carries the comment
// with it instead of leaving it behind describing nothing. On the map most pages are
// the OPPONENT's turn and there is no own move to hang anything on. So:
//
//   the user's turn, and the repertoire plays a move here → the user's own move. Identical to the
//     drill, deliberately: the same position must get the same anchor from either
//     screen, or writing from the map would produce a SECOND comment beside the one
//     the drill wrote.
//   otherwise → the move that REACHED this position, on the route you are standing on.
//
// Three things make the second half the right answer rather than a fallback. It is what
// a comment after a move means in PGN — the braces describe the position the move
// produced, which is exactly this position. It is visible before you write: that move
// is the last one in the breadcrumb and the highlighted one on the board. And it shows
// on this page however you arrive later, because comments are collected against the
// position a move REACHES, not against the route — so the screen's promise that a page
// is a position and not a path survives.
//
// What is route-specific is only the WRITING, and only where a position genuinely has
// several routes: the comment lands in the files that play the move you came by. The
// overlay says which move that is before anything is written, which is the honest way
// to leave it — the alternative, writing it after every arriving move, would put one
// comment in the files under several different anchors, and an edit would then have to
// find them all or silently split the row in two.
let treeComments = null;        // Map(posKey -> [entry]) for the deck below
let treeOks = new Map();        // Map(posKey -> the [%tab ok …] validation there)
let treeEvals = new Map();      // Map(`${posKey}|${san}` -> the deepest eval on that move)
let treeAlts = new Map();       // …and the deepest `e` marker there that names a runner-up
let treeCommentsFor = null;     // `${deckId}@${stamp}` the map was collected for
let treeAnchorNow = null;       // where a new comment on THIS page would hang

// One background pass per file, exactly like the drill's loadSessionComments: 108 files
// is a visible pause if it is done in one go, and a page that has not been reached yet
// simply shows nothing until its file has been walked.
function loadTreeComments(deckRec, T){
  const tag = `${deckRec.id}@${deckRec.updated || ''}`;
  if(treeCommentsFor === tag) return;
  treeCommentsFor = tag;
  const map = treeComments = new Map();
  const oks = treeOks = new Map();
  const evs = treeEvals = new Map();
  const alts = treeAlts = new Map();
  const targets = new Set(T.nodes.keys());
  const queue = [...(deckRec.sources || [])];
  const step = () => {
    if(treeComments !== map) return;              // another deck was opened meanwhile
    const src = queue.shift();
    if(!src) return;
    // ⚠️ A 'plan' comment — one on a move played FROM this page — only where that move is
    // the USER's. collectComments files every comment under both positions because the
    // drill only ever asks about the user's own turns; this screen asks about every page, so
    // a comment on the opponent's 2...Bc5 would also show on the 2.f4 page, one page
    // before the position it talks about. A comment on the user's own move shows on both pages, exactly as
    // the drill shows it.
    try { addFileComments(map, src, targets,
                          c => c.kind !== 'plan' || T.nodes.get(c.key)?.turn === deckRec.color); }
    catch { /* one unreadable file must not cost the rest their comments */ }
    // The validations ride along on the same pass: the map is the answer to "which of
    // these lines have I actually checked?", which is a question about the whole
    // repertoire and so belongs on the screen that shows the whole repertoire.
    try {
      const tab = PW.collectTab(src.text);
      for(const k of tab.oks){
        const prev = oks.get(k.fenKey);
        if(!prev || (k.depth || 0) > (prev.depth || 0)) oks.set(k.fenKey, k);
      }
      // And the number on each of the USER's moves, for the rows: after a deck analysis
      // every one of them has an eval, shown next to the move in the explorer. A
      // validation carries a number too, so both kinds count; where the same move is
      // measured in several files, the deepest search wins, as it does everywhere else.
      for(const k of [...tab.evals, ...tab.oks]){
        if(!k.eval) continue;
        const id = `${k.fenKey}|${k.san}`, prev = evs.get(id);
        if(!prev || (k.depth || 0) > (prev.depth || 0)) evs.set(id, k);
      }
      // Kept apart, because a validation carries no runner-up and would otherwise win the
      // slot above by depth and hide the one an eval marker beside it recorded.
      for(const k of tab.evals){
        if(!k.altKnown || !k.altEval) continue;
        const id = `${k.fenKey}|${k.san}`, prev = alts.get(id);
        if(!prev || (k.depth || 0) > (prev.depth || 0)) alts.set(id, k);
      }
    } catch { /* same */ }
    if(route.screen === 'tree'){ renderTreeComment(); renderTreeRows(treeDeck, treeT, treeNode, treeConflicted);
                                 renderTreeCrumb(treeDeck, treePath); }
    setTimeout(step, 0);                          // yield between files; the board first
  };
  step();
}

function treeAnchor(deckRec, node, path){
  if(node.turn === deckRec.color && node.moves.size){
    const sans = [...node.moves.keys()];
    return { key: node.key, sans, kind: 'plan',
             label: `on your own move (${sans.join(' / ')})` };
  }
  if(path.length){
    const prevKey = path.length > 1 ? path.at(-2).key : treeT.root;
    return { key: prevKey, sans: [path.at(-1).san], kind: 'reach',
             label: `after ${path.at(-1).san}` };
  }
  return null;   // the first page of a deck whose opponent moves first: nothing to hang on
}

const treeCommentList = () =>
  (treeComments && treeNode) ? (treeComments.get(treeNode.key) || []) : [];

function renderTreeComment(){
  const btn = $('treecomment');
  const list = treeCommentList();
  // No comments AND nowhere to put one: the line would be a door onto nothing. Archived:
  // its comments are read here, never edited.
  const ro = !!treeDeck && isArchived(treeDeck.id);
  btn.disabled = ro;
  btn.hidden = !list.length && (ro || !treeAnchorNow);
  if(btn.hidden) return;
  btn.classList.toggle('empty', !list.length);
  setIconText(btn, 'comment', list.length
    ? list[0].text + (list.length > 1 ? `  +${list.length - 1}` : '')
    : 'Add a comment');
}

function treeCommentCtx(){
  const node = treeNode, anchor = treeAnchorNow;
  return {
    deckId: treeDeck.id,
    list: () => treeComments ? (treeComments.get(node.key) || []) : [],
    anchorKey: anchor ? anchor.key : null,
    anchorSans: anchor ? anchor.sans : [],
    anchorLabel: anchor ? anchor.label : '',
    kind: anchor ? anchor.kind : 'plan',
    patch: (q, labels) => {
      patchComments(treeComments, q, labels, node.key, anchor ? anchor.kind : 'plan');
      // A drill session open behind this screen holds the same comments for the same
      // positions. An edit or a delete has to reach its copy too, or the next card
      // would show text that is no longer in any file. (A new comment cannot: that map
      // is keyed by the deck's CARDS and is rebuilt at the start of every session.)
      patchComments(sessionComments, q, labels, null, 'plan');
    },
    redraw: renderTreeComment
  };
}

$('treecomment').addEventListener('click', () => openCommentOverlay(treeCommentCtx()));

// ← leaves the explorer for the screen that opened it, however many moves deep you are
// (otherwise, many moves in, there is no way back). Each move is still its own history entry, so the back gesture steps back one move.
$('treeback').addEventListener('click', () => {
  if(route.tb > 0 && route.d >= route.tb) history.go(-(route.d - route.tb + 1));
  else if(route.tb === 0) goHome();
  else goBack();
});
$('treeconflict').addEventListener('click', () => go({
  screen: 'compare', kind: 'conflict', deckId: treeDeck.id, fenKey: treeNode.key }));
$('treepractice').addEventListener('click', () => go({
  screen: 'drill', id: treeDeck.id, node: treeNode.key }));
// This position's lines into a training set, chosen (or made) on the Custom training page.
$('treeaddset').addEventListener('click', () => go({
  screen: 'pick', add: { deck: treeDeck.id, moves: treePath.map(st => st.san) } }));

// ================================================================
// The compare screen — one board, two move columns
// ================================================================
// Where a bookmark gets settled ("bookmark when you do not know and want the two
// lines compared") and where a file-vs-file conflict gets resolved: the same screen,
// because the two are the same shape — two candidate moves at one position wanting
// evals and a choice. ONE chessground, created once and view-only; both columns play
// on it. Each column carries its candidate, ONE eval at the root, and the engine's
// line — a PV is by construction the line that realises the root eval, so per-move
// numbers would cost ~20 searches to print the same figure twenty times.
//
// Analysis is on demand, never batched: entering this screen IS the demand, and the
// eval store means each (position, move, depth) is paid for exactly once ever.

let cgc = null;                 // the compare board, one instance for the app's life
let compareToken = 0;           // invalidates in-flight searches on leave/re-enter
let cmp = null;                 // everything the current comparison holds

function ensureCompareBoard(orientation){
  if(!cgc){
    // ⚠️⚠️ CREATED LIVE, then made view-only by setCompareBoard — never created view-only.
    // Chessground binds its DOCUMENT listeners (mousemove / mouseup / touchend, the half of
    // a drag that ends it) ONCE, at creation, and only when the board is not view-only then;
    // `redrawAll` never binds them again. Created view-only, the Analyze board would start a
    // drag on mousedown and never finish one: the piece hangs under the pointer and the
    // move is lost, while clicking the two squares works. `movable.color` undefined keeps
    // the board inert until a screen says otherwise, so creating it live lets nothing move by itself.
    cgc = Chessground($('compareboard'), {
      orientation, viewOnly: false, coordinates: true,
      movable: { color: undefined, dests: new Map() },
      premovable: { enabled: false }, drawable: { enabled: false }
    });
    ownArrowheads(cgc, 'c');
    tintOnSet(cgc, $('compareboard'));
    // The material joins the row above the board, where the live eval sits.
    attachMaterial(cgc, $('compareboard'), { topSlot: $('compareevalrow') });
  } else {
    cgc.set({ orientation });
  }
}

function setCompareBoard(fen, lastUci){
  LE.hideLiveEval($('compareeval'));           // the two-column view has numbers of its own
  // ⚠️ viewOnly and movable explicitly, because the ONE chessground instance is shared with
  // the analyze loop, which takes the board out of viewOnly and makes it movable. Without
  // putting both back, a conflict opened after a bookmark inherits a live board that
  // accepts moves nothing is listening for.
  cgc.set({ fen, viewOnly: true,
            movable: { color: undefined, dests: new Map() },
            drawable: { autoShapes: [] },
            lastMove: lastUci ? [lastUci.slice(0, 2), lastUci.slice(2, 4)] : undefined });
}

// [{san, fen, uci}] — the candidate move, then the engine's line after it, each with
// the position it leaves so a tap can put it on the board.
function buildLineChain(rootFen, firstUci, pvUcis, cap = 16){
  const c = new Chess(rootFen);
  const out = [];
  const push = uci => {
    const m = c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    out.push({ san: m.san, fen: c.fen(), uci });
  };
  try {
    push(firstUci);
    for(const u of (pvUcis || []).slice(0, cap)) push(u);
  } catch { /* an illegal tail truncates the display, never crashes it */ }
  return out;
}

// ================================================================
// The analyze board — a bookmark settled in front of the position
// ================================================================
// Bookmarks are analyzed on the computer, with the engine on and the evals in real time,
// as with unfinished lines: instead of pre-selected lines (the user's and the engine's),
// the same interactive screen with the two best moves for the user's color, where moves
// can be selected and new ones added.
//
// The colors come from the real-time analysis, not from the [%tab e …] markers already in
// the files. So this is the extend loop, seeded at the bookmarked position — one MultiPV 2 search a ply, the
// same cost — and NOT a walk over a recorded continuation.
//
// ⚠️ BOOKMARK MODE ONLY. The conflict half of this screen keeps its two columns: it asks a
// different question ("my files disagree with each other"), and its two-line comparison
// is the right shape for it.
//
// ---- the color language ----
//   GREEN  — always the engine's best
//   BLUE   — always the engine's second
//   ORANGE — always your line
//   matching → green, and said in words
//
// ⚠️ THE USER's LINE IS DRAWN ONCE, NEVER TWICE. Three cases, and the rule covers all of
// them: the user's move is shown green when it is the engine's best, orange otherwise, and the LABEL
// always names where the engine puts it — "Stockfish's choice" / "Stockfish's second
// choice" / "not in Stockfish's top two". Without that, a line matching the engine's
// SECOND choice renders the same move as two buttons.
//
// 📌 The merge is also what makes the scheme readable for a red-green color-blind eye.
// Green-vs-orange is as hard as green-vs-red, but because a matching line collapses into
// ONE button, "is my line the best?" is answered by whether a second button EXISTS. Do not
// "improve" this by always drawing two.
//
// ⚠️ EVERY candidate carries a word, not only the matching one — the reason above is why
// it is a requirement rather than a nicety.
let anaCtx = null;          // { bm, deckRec, card, color, baseFen, chess, added, lines,
                            //   mineSan, chosen, view }
let anaToken = 0;           // a search that lands after a move is discarded

const ANA_SUGGEST_STOP = 10;

// Where the engine puts a move, as a phrase. `null` when there is no ranking yet.
function anaRank(ctx, san){
  if(!ctx.lines?.length) return null;
  const i = ctx.lines.findIndex(l => sanOf(ctx.chess.fen(), l.uci) === san);
  return i === 0 ? "Stockfish's choice"
       : i === 1 ? "Stockfish's second choice"
       : 'not in Stockfish\u2019s top two';
}

function leaveAnalyze(){
  anaToken++;
  anaCtx = null;
}

// Chessground destinations for exactly these moves and no others — the board of the
// Analyze screen on the user's turn, where only what the arrows show may be
// played. Promotions collapse to their squares; the picker asks for the piece.
function destsOf(ucis){
  const dests = new Map();
  for(const u of ucis){
    if(!u) continue;
    const from = u.slice(0, 2), to = u.slice(2, 4);
    if(!dests.has(from)) dests.set(from, []);
    if(!dests.get(from).includes(to)) dests.get(from).push(to);
  }
  return dests;
}

// The board, live on the user's turn. It is the SAME
// chessground instance the conflict columns use — one per app lifetime — so it has to be
// taken out of viewOnly here and put back there.
function setAnalyzeBoard(){
  const ctx = anaCtx;
  if(ctx && (ctx.view ?? ctx.added.length) !== ctx.added.length) return;   // walking the line: a search landing leaves the board alone
  if(!ctx || !cgc) return;
  const turn = ctx.chess.turn();
  const turnColor = turn === 'w' ? 'white' : 'black';
  // ⚠️ Dead in keep mode. The board is still shown with the user's move made on it, but a reply dragged onto it there would build a line nothing writes: the
  // keep path records the move and the omission, never a continuation.
  const live = !ctx.keep && (turn === ctx.color || !E.hasEngine());
  // ⚠️ Any legal move at the user's turn can be added from the board, not
  // only the arrowed ones. With no engine the board stays free: nothing is being offered.
  const dests = !live ? new Map() : computeDests(ctx.chess);
  const last = ctx.added.at(-1);
  cgc.set({
    fen: ctx.chess.fen(),
    viewOnly: false,
    animation: { enabled: true },
    turnColor,
    lastMove: last ? [last.uci.slice(0, 2), last.uci.slice(2, 4)] : anaPrevMove(ctx),
    movable: { free: false, color: live ? turnColor : undefined,
               dests, showDests: true },
    drawable: { enabled: false, visible: true, autoShapes: anaShapes(ctx) },
    events: { move: onAnalyzeMove }
  });
}

// The engine lines this screen is willing to OFFER, which is not always the two it
// searched. Two reasons drop the runner-up, and they are different questions:
//
//   hideSecond — the user's own line already beats it, so it is not the alternative to that move
//   dropSecond — it is a blunder behind the best (isBlunderBehind), so it is not an
//                alternative to anything
//
// ⚠️ ONE FUNCTION, because the buttons, the arrows and the board's legal destinations all
// have to agree: a blue arrow for a button that is not on the screen, or a square you can
// drag to with nothing listening, is what splitting this produced before.
const anaOffered = ctx => (ctx.lines || []).slice(0, ctx.hideSecond || ctx.dropSecond ? 1 : 2);

// The arrows follow the buttons, and the user's line gets one of its own whenever it is not
// already one of the engine's two, so the initial view shows arrows for both moves, under
// the color rule above.
function anaShapes(ctx){
  if(!ctx.lines?.length) return [];
  const fen = ctx.chess.fen();
  const out = anaOffered(ctx).map((l, i) => {
    const san = sanOf(fen, l.uci);
    const isMine = ctx.chess.turn() === ctx.color && anaMineSansHere(ctx).includes(san);
    return arrow(l.uci, i === 0 ? 'green' : isMine ? 'yellow' : 'blue');
  }).filter(Boolean);
  for(const san of anaMineSansHere(ctx)){
    const mineUci = anaUciOf(ctx, san);
    if(mineUci && !anaOffered(ctx).some(l => l.uci === mineUci))
      out.push(arrow(mineUci, 'yellow'));
  }
  return out;
}

// The repertoire's move AT THE POSITION ON THE BOARD — the root's is the bookmark's, and
// deeper in it is whatever the deck records there, which is often nothing. Returning null
// is the normal case past the first ply and is what "you are off your own book" means.
// ⚠️ A CONFLICT HAS TWO: "your files disagree" opens this screen with both of the user's
// replies at the root, `ctx.mineSans`. Everything that asks "is this the user's move?" asks this
// one; `anaMineSanHere` stays for the sentences that name one move.
function anaMineSansHere(ctx){
  if(!ctx.added.length) return ctx.mineSans || (ctx.mineSan ? [ctx.mineSan] : []);
  const san = anaMineSanHere(ctx);
  return san ? [san] : [];
}
function anaUciOf(ctx, san){
  try { const m = new Chess(ctx.chess.fen()).move(san); return m.from + m.to + (m.promotion || ''); }
  catch { return null; }
}
function anaMineSanHere(ctx){
  if(!ctx.added.length) return ctx.mineSan;
  const card = (ctx.deckRec.cards || []).find(c => c.key === posKey(ctx.chess.fen()));
  return card?.expected?.[0]?.san || null;
}

// Everything on the screen except the candidates, which arrive with the search.
function drawAnalyze(){
  const ctx = anaCtx;
  if(!ctx) return;
  clear($('comparepicks'));
  setAnalyzeBoard();
  // The engine panel; `k` is the screen's next question here (askAnalyzePicks on the user's
  // turn, fetchAnalyzeReply's MultiPV 2 on the other side's), so the idle search is that search.
  if(E.hasEngine()) LE.showLiveEval($('compareeval'), ctx.chess.fen(), ctx.color,
    { panel: $('compareengine'),
      k: ctx.chess.turn() === ctx.color && anaMineSansHere(ctx).length ? ANA_RANK_K : 2 });
  else LE.hideLiveEval($('compareeval'));

  drawAnalyzeLine(ctx);

  // No position comment at all: the user should see at a glance the problem to solve, and
  // the bookmark's own line says it.
  $('comparesay').textContent = '';

  renderAnalyzeActions();
  void drawAnalyzeNav(ctx);
}

// The verdict button. Deliberately ONE (not a "Keep X" / "Take X" pair).
//
// It wears the color of what is selected, so the commitment and the thing being committed
// to read as one — green when you are taking the engine's best, blue its second, orange
// your own line.
//
// ⚠️ It says ONE OF TWO THINGS, because the screen has two modes (see advanceAnalyze).
// KEEPING the user's own move names the move — "✓ Keep Nc5" — because there the move IS
// the whole decision and the screen never goes past it. TAKING the engine's move starts a
// line, so the button says "✓ Finish the line":
// "Choose Ne7" would be confusing once the line has grown past that move.
// The color and the note below still name what is being written.
//
// ⚠️ NEITHER BUTTON EXISTS UNTIL A MOVE IS PICKED (no grayed placeholders): before a pick
// there is only the note saying what a pick will do, and the row appears with the choice.
function renderAnalyzeActions(){
  drawAnalyzeActions();
  drawCutHere(anaCtx, $('compareactions'));
}
function drawAnalyzeActions(){
  const ctx = anaCtx;
  const box = clear($('compareactions'));
  // A position of the line on show (a played move, a gray one, or the live end with gray
  // moves after it): the two cards at the user's turn, and End here for the move on show; the
  // moves that lead here too (cards only).
  const line = anaLineAt(ctx);
  anaLineCards(ctx, line);
  // An earlier move of the OTHER side has no cards (the cards are at the user's moves), so
  // rather than an empty, confusing space it says whose move it is instead of "Choose your move".
  if(line?.lead && line.lead.fenBefore.split(' ')[1] !== ctx.color){
    const who = ctx.color === 'b' ? 'White' : 'Black';
    box.appendChild(el('div', 'actq center muted',
      `${who} to move (${numberedSan(line.lead.fenBefore, line.lead.san)}). The cards are on your moves.`));
    return;
  }
  // Two moves of the user's at the root: the same four answers, wherever the moves sit. A new
  // move picked on the board goes on below, as on any other bookmark.
  if((ctx?.sideline || ctx?.conflict) && (!ctx.added.length || ctx.keep))
    return drawTwoMovesActions(ctx, box);
  const chosen = ctx.chosen;

  const title = t => { if(t) box.appendChild(el('div', 'acttitle', t)); };   // none on a Short line
  if(line && !line.lead && chosen && !(!ctx.branch && ctx.mineSan && !ctx.keep && !ctx.otherFate))
    return drawLineActions(ctx, box, line);
  anaAskNext(ctx, line);
  if(ctx.queueAsk){
    const { from, until } = ctx.queueAsk;
    box.appendChild(el('div', 'actq', from >= until
      ? `Move ${until} isn\u2019t analyzed yet.` : `Moves ${from}\u2013${until} aren\u2019t analyzed yet.`));
    // The two choices, add a bookmark or use the live analysis, the bookmark first. On a short line's own
    // first move nothing new is written: THIS card becomes the Extend the line card.
    const fresh = ctx.short && ctx.added.length < 2;
    const q = actPill('pick-mine', 'bookmark', 'Create a bookmark');
    q.title = (fresh ? '' : 'The line is saved as it is now. ')
      + `An Extend the line bookmark up to move ${until} waits for the next Analyze bookmarks, `
      + 'so you can continue it later, pre-analyzed.';
    q.addEventListener('click', () => {
      ctx.queueAsk = null;
      if(fresh) return void extendThisCard(ctx, until);
      ctx.queueUntil = until;
      void settleAnalyze();
    });
    box.appendChild(q);
    const now = actPill('ghost', 'search', 'Use the live analysis');
    now.title = 'Stockfish searches them now, one move after another.';
    now.addEventListener('click', () => startAnalyzeAuto(ctx, until));
    box.appendChild(now);
    const no = actPill('ghost', 'close', 'Cancel');
    no.addEventListener('click', () => { ctx.queueAsk = null; renderAnalyzeActions(); });
    box.appendChild(no);
    return;
  }
  // One decision at a time (one choice, then "what to do with the other line?"), at the
  // user's own move on any bookmark that is not a new or short line: 1) the cards are the
  // choice; 2a) the user's own move → Keep it (locked); 2b) another move → what happens to
  // the user's: a side line or deleted; then the
  // line is built and saved. No Lock button, no plain Delete, no hint text.
  const oneAtATime = !ctx.branch && !!ctx.mineSan;
  const nm = san => numberedSan(ctx.baseFen, san);
  if(oneAtATime && !chosen && !ctx.added.length){
    box.appendChild(el('div', 'actq center', 'Choose your move'));
    return;
  }
  if(oneAtATime && chosen && !ctx.keep && !ctx.otherFate){
    box.appendChild(el('div', 'actq', `And what do you want to do with ${nm(ctx.mineSan)}?`));
    const ask = (text, fate, cls, icon) => {
      const b = actPill(cls, icon, text);
      // The line in question lights up in the move list (red = goes, blue = stays).
      const mark = markOldLine('hov-' + fate);
      b.addEventListener('mouseenter', () => mark(true));
      b.addEventListener('mouseleave', () => mark(false));
      b.addEventListener('focus', () => mark(true));
      b.addEventListener('blur', () => mark(false));
      b.addEventListener('click', () => { mark(false); ctx.otherFate = fate; renderAnalyzeActions(); drawAnalyzeLine(ctx); });
      box.appendChild(b);
    };
    ask('Keep it as a side line', 'side', '', 'check');
    ask('Delete it', 'delete', 'danger', 'trash');
    // A summary first, in lines removed, never in files updated.
    const gone = linesAfter(ctx.deckRec, ctx.card.key, ctx.mineSan);
    if(gone > 0)
      box.appendChild(el('div', 'linemeta', `Deleting it removes ${gone === 1 ? 'the line' : `${gone} lines`} `
        + `after ${nm(ctx.mineSan)}.`));
    const no = actPill('ghost', 'close', 'Cancel');
    no.title = 'Back to choosing your move';
    no.addEventListener('click', () => anaCancelChoice(ctx));
    box.appendChild(no);
    return;
  }
  if(chosen){
    const n = san => numberedSan(ctx.baseFen, san);
    const join = anaJoin(ctx);
    if(join){
      const j = el('div', 'actq join', joinText(join) + ' End here, and the line carries on there.');
      box.appendChild(j);
    }
    if(!oneAtATime) title(ctx.short ? '' : ctx.branch ? 'New line' : `New move: ${n(chosen.san)}`);
    // One button name for every type of bookmark: whatever writes the line as it stands on the board is "End here"
    // (its look: endHereButton).
    const endHere = !ctx.keep && (ctx.short || oneAtATime);
    const btn = endHere
      ? endHereButton(!!anaJoin(ctx) || endsFinished(ctx.added.at(-1), ctx.added.at(-2), ctx.color))
      : actPill(`pick-${chosen.kind}`, 'check', ctx.keep ? `Keep ${n(ctx.mineSan)}` : ctx.branch ? 'Add this line'
          : `Make ${n(chosen.san)} the main line`);
    btn.addEventListener('click', async () => {
      if(await endsShortOk(ctx, shortStop(ctx, ctx.added, ctx.chess))) void settleAnalyze();
    });
    if(!(ctx.short && ctx.added.length < 2)){   // its last move alone: nothing new yet
      box.appendChild(btn);
    }
    // The other answer to a short line, "it ends here on purpose",
    // written into the files as [%tab end], so no deck run bookmarks it again.
    else {
      const end = endHereButton(false);   // short by definition here
      end.addEventListener('click', async () => {
        if(await endsShortOk(ctx, shortStop(ctx, ctx.added, ctx.chess))) void settleShortEnd(ctx);
      });
      box.appendChild(end);
    }
    // The same line, written beside the user's move instead of over it. Not where
    // the question was already asked (one decision at a time).
    if(!ctx.keep && !ctx.branch && !oneAtATime){
      const side = actPill('ghost', 'check', `Add ${n(chosen.san)} as a side line`);
      side.title = `${chosen.san} is drilled beside ${ctx.mineSan}, which stays your main line.`;
      side.addEventListener('click', async () => {
        if(!await endsShortOk(ctx, shortStop(ctx, ctx.added, ctx.chess))) return;
        if(!saveShortLine(ctx, () => settleAnalyzeSide(ctx))) settleAnalyzeSide(ctx);
      });
      box.appendChild(side);
    }
  }

  // The opponent's reply, on demand, and the rest of what builds a line. No "Build the line"
  // heading (beside Save it would read as if the line were not built).
  if(!ctx.keep && !ctx.auto && !ctx.chess.isGameOver() && E.hasEngine()
     && ctx.chess.turn() !== ctx.color && ctx.added.length){
    const rep = actPill('pick-reply', 'next', 'Next move');   // not "Get White move"
    rep.firstChild.replaceWith(autoIcon('one'));
    rep.disabled = !!ctx.replying;
    rep.addEventListener('click', () => void fetchAnalyzeReply(ctx));
    box.appendChild(rep);
  }

  if(chosen){

    // No "↶ Take back" button: the move list, the wheel and the
    // arrows go back; the cards at any of the user's moves choose again from there; End here writes
    // the line up to the move on show.
  }

  // "Get best until move [N]", on every analysis screen at
  // every move. Offered once a line is being BUILT — after the root choice, never in keep
  // mode — because the root move is the decision this screen exists for, and an automatic
  // run that picked it would be making the user's decision.
  if(!ctx.keep && ctx.added.length && E.hasEngine() && !ctx.chess.isGameOver()
     && (ctx.auto || (autoDefaultFor(ctx.chess, ctx.color, anaRule(ctx)) != null && !anaPrepCovers(ctx)))){
    if(ctx.autoUntil == null || (!ctx.auto && ctx.autoUntil < nextMoveNoFor(ctx.chess, ctx.color)))
      ctx.autoUntil = autoDefaultFor(ctx.chess, ctx.color, anaRule(ctx));
    const row = el('div', 'btnrow extendauto');
    const go = el('button', 'pill autogo');
    go.type = 'button';
    setAutoGoLabel(go, !!ctx.auto);
    const input = el('input');
    Object.assign(input, { type: 'number', min: 2, max: 200, step: 1,
                           value: String(ctx.autoUntil), disabled: !!ctx.auto });
    input.inputMode = 'numeric';
    input.setAttribute('aria-label', 'Play best moves up to this move number');
    input.addEventListener('change', () => {
      const n = parseInt(input.value, 10);
      if(Number.isFinite(n)) ctx.autoUntil = n;
    });
    go.addEventListener('click', async () => {
      if(ctx.auto) return stopAnalyzeAuto(ctx, 'Stopped.');
      go.disabled = true;
      await anaGetNext(ctx, parseInt(input.value, 10));
      go.disabled = false;
    });
    row.append(go, input);
    box.appendChild(row);
    // Getting the moves now means waiting, so a progress bar shows how far the run is.
    if(ctx.auto?.total){
      const bar = el('progress', 'autoprog');
      bar.max = ctx.auto.total;
      bar.value = Math.min(ctx.auto.total, ctx.added.length - ctx.auto.startLen);
      box.appendChild(bar);
    }
  }

  // The user's own move can be locked or go, on any Analyze screen at the user's own move.
  // Not where one decision at a time asks it: keeping locks, deleting is the answer to step 2b.
  if(!oneAtATime && !ctx.branch && ctx.mineSan && (!ctx.added.length || ctx.keep)){
    if(!chosen) title(`Your move: ${ctx.mineSan}`);
    box.appendChild(lockButton(ctx, ctx.mineSan));
    const del = actPill('danger', 'trash', `Delete ${ctx.mineSan} and its line`);
    del.title = 'It leaves every place it is played. Undo takes it back while Tabiya is open.';
    del.addEventListener('click', () => deleteAnalyzeMove(ctx));
    box.appendChild(del);
  }

  const mine = ctx.added.filter(m => m.mine).length;
  // No notes at all on a one-decision screen (such as "h6 replaces b5 in every place, and
  // the 5 moves of yours below go in with it.").
  if(oneAtATime) return;
  // Nor under "End here" on a new or short line (no "The line goes into your files as it
  // stands on the board"): the button says it.
  if(chosen && ctx.branch) return;
  box.appendChild(elIcons('div', 'linemeta', !chosen
    ? 'Pick a move to choose a line. Nothing is written to your files until you confirm '
      + 'the changes.'
    : ctx.branch ? ''
    : ctx.conflict ? anaConflictNote(ctx, mine)
    : ctx.keep
      // ⚠️ Two sentences, because there may be nothing to write off: on a move
      // the engine AGREES with, keeping it records the verdict and nothing else. See
      // anaRejected for which move that is — the files' recorded alternative when there is
      // one, otherwise whatever this search just put above the user's.
      ? `${ctx.mineSan} stands — \u{1F512} locked, so this line is not raised again `
            + `unless it falls further.`
        + ' Your continuation is left alone.'
      : `${chosen.san} replaces ${ctx.mineSan} in every place, `
        + (mine > 1 ? `and the ${plural(mine, 'move')} of yours below go in with it.`
                    : 'and the line below goes in with it.')));

  if(!ctx.keep && mine >= ANA_SUGGEST_STOP)
    box.appendChild(el('div', 'linemeta',
      `${plural(mine, 'move')} of your own — a good place to choose unless the line is still sharp.`));
}

// The gray moves reach as far as "Best until move" would go, or into the repertoire: the button
// would only replay them, so it is not offered. It comes back past their end.
function anaPrepCovers(ctx){
  if(!anaPrepAhead(ctx) || !ctx.prep.done || !ctx.prep.items.length) return false;
  if(ctx.prep.join) return true;
  const until = autoDefaultFor(ctx.chess, ctx.color, anaRule(ctx));
  try {
    const c = new Chess(fenAfter(ctx.prep.items.at(-1)));
    return c.isGameOver() || until == null || nextMoveNoFor(c, ctx.color) > until;
  } catch { return false; }
}

// After a move dragged on the board, Tabiya asks whether to pre-analyze or analyze that line,
// as with any other position: once the other side is to move and the fate of the old move is
// settled, nothing prepared after it → the
// "Create a bookmark / Use the live analysis" question, up to the line's usual cut point.
function anaAskNext(ctx, line){
  if(!ctx.askNext) return;
  if(line && line.v === ctx.added.length && !line.lead && ctx.chess.turn() !== ctx.color){ ctx.askNext = false; return; }   // gray moves follow: they are the answer
  if(line || ctx.keep || ctx.auto || ctx.queueAsk || !ctx.added.length) return;
  if(ctx.chess.turn() === ctx.color || ctx.chess.isGameOver()) return;
  if(!ctx.branch && ctx.mineSan && !ctx.otherFate) return;          // "what do you want to do with X?" first
  ctx.askNext = false;
  if(!bookmarkAnalyzed || !ctx.bm || !E.hasEngine()) return;
  const until = autoDefaultFor(ctx.chess, ctx.color, anaRule(ctx));
  if(until == null) return;
  const fen = ctx.chess.fen();
  (async () => {
    const gap = await firstUnprepared(ctx, until);
    if(anaCtx !== ctx || ctx.chess.fen() !== fen || ctx.auto || ctx.queueAsk) return;
    if(gap == null || gap !== parseInt(fen.split(' ')[5], 10)) return;   // prepared moves follow: they show in gray
    ctx.autoUntil = until;
    ctx.queueAsk = { from: gap, until };
    renderAnalyzeActions();
  })();
}

// "Get next moves: N": moves nobody prepared are a choice,
// not a wait — an Extend the line bookmark, or the live analysis now. Desktop only.
async function anaGetNext(ctx, n){
  const from = nextMoveNoFor(ctx.chess, ctx.color);
  if(!Number.isFinite(n) || n < from){
    setMsg($('comparemsg'), `⚠️ Choose a move number from ${from} on.`);
    return;
  }
  ctx.autoUntil = n;
  if(bookmarkAnalyzed && ctx.bm){
    const gap = await firstUnprepared(ctx, n);
    if(anaCtx !== ctx) return;
    if(gap != null){ ctx.queueAsk = { from: gap, until: n }; renderAnalyzeActions(); return; }
  }
  startAnalyzeAuto(ctx, n);
}

// The new move is dropped and the choice is open again. One picked at an earlier move opened a
// screen of its own there: back to the bookmark it came from.
function anaCancelChoice(ctx){
  if(ctx.fromEarlier) return goBack();
  ctx.askNext = false;
  ctx.prep = null;
  anaCutAt(ctx, 0);
  void advanceAnalyze();
}

// The buttons for a position of the line on show: End here writes the line up to it —
// played moves after it go, gray moves before it become the line's own. At the end of the gray
// moves, "Get next moves: N" goes on from there.
function drawLineActions(ctx, box, line){
  const n = anaPrepAhead(ctx) ? ctx.prep.items.length : 0;
  if(line.rep || (line.end && ctx.prep?.join))
    box.appendChild(el('div', 'actq join', '↪ Your repertoire goes on from here.'));
  const lock = () => { for(const b of box.querySelectorAll('button, input')) b.disabled = true; };
  if(line.v >= 1){
    const upto = [...ctx.added, ...(anaPrepAhead(ctx) ? ctx.prep.items : [])].slice(0, line.v);
    const end = endHereButton(endsFinished(upto.at(-1), upto.at(-2), ctx.color));
    end.title = 'The line is written up to this move.';
    // Asked before anything is cut: "No" leaves the line as it is.
    const okHere = () => endsShortOk(ctx, shortStop(ctx, upto, new Chess(fenAfter(upto.at(-1)))));
    end.addEventListener('click', async () => {
      if(!await okHere()) return;
      lock();
      anaCutAt(ctx, line.v);
      ctx.prep = { fen: ctx.chess.fen(), items: [], all: [], join: false, done: true };   // no new walk while it writes
      if(ctx.short && ctx.added.length < 2) void settleShortEnd(ctx);
      else void settleAnalyze();
    });
    box.appendChild(end);
    const oneAtATime = !ctx.branch && !!ctx.mineSan;
    if(!ctx.keep && !ctx.branch && !oneAtATime && ctx.chosen){
      const san = numberedSan(ctx.baseFen, ctx.chosen.san);
      const side = actPill('ghost', 'check', `Add ${san} as a side line`);
      side.title = `${ctx.chosen.san} is drilled beside ${ctx.mineSan}, which stays your main line, up to this move.`;
      side.addEventListener('click', async () => {
        if(!await okHere()) return;
        lock();
        anaCutAt(ctx, line.v);
        ctx.prep = { fen: ctx.chess.fen(), items: [], all: [], join: false, done: true };   // no new walk while it writes
        if(!saveShortLine(ctx, () => settleAnalyzeSide(ctx))) settleAnalyzeSide(ctx);
      });
      box.appendChild(side);
    }
  }
  if(!line.end || !E.hasEngine()) return;
  let after;
  try { after = new Chess(fenAfter(ctx.prep.items[n - 1])); } catch { return; }
  if(after.isGameOver()) return;
  const until = autoDefaultFor(after, ctx.color, anaRule(ctx));
  if(until == null) return;
  const row = el('div', 'btnrow extendauto');
  const go = el('button', 'pill autogo');
  go.type = 'button';
  setAutoGoLabel(go, false);
  const input = el('input');
  Object.assign(input, { type: 'number', min: 2, max: 200, step: 1, value: String(until) });
  input.inputMode = 'numeric';
  input.setAttribute('aria-label', 'Get the next moves up to this move number');
  go.addEventListener('click', async () => {
    const want = parseInt(input.value, 10);
    lock();
    anaCutAt(ctx, n + ctx.added.length);
    await anaGetNext(ctx, want);
    if(anaCtx === ctx && !ctx.auto && !ctx.queueAsk) renderAnalyzeActions();
  });
  row.append(go, input);
  box.appendChild(row);
}

// The line made to end at position `v` of [played moves, gray moves]: cut back, or the gray
// moves taken. Nothing is written; the screen goes on from there.
function anaCutAt(ctx, v){
  const n = anaPrepAhead(ctx) ? ctx.prep.items.length : 0;
  v = Math.min(v, ctx.added.length + n);
  if(v > ctx.added.length) return void (anaPrepTake(ctx, v - ctx.added.length), drawAnalyze());
  if(v < ctx.added.length){
    ctx.added.length = v;
    ctx.chess = new Chess(ctx.baseFen);
    for(const m of ctx.added) ctx.chess.move(m.san);
  }
  ctx.lines = [];
  ctx.cands = null;
  ctx.view = ctx.added.length;
  ctx.auto = null;
  ctx.replying = false;
  ctx.queueAsk = null;
  anaToken++;
  if(!ctx.added.length){ ctx.chosen = null; ctx.keep = false; ctx.otherFate = null; }
  $('comparemsg').textContent = '';
  drawAnalyze();
}

// Another card at position `v`: the line up to there, then that move, exactly as if it
// had been picked there live — the ranking asked again (from the engine's memory: the same
// search the cards came from), so its marker, keep and side-line rules are the screen's own.
async function anaChooseAt(ctx, v, uci){
  anaCutAt(ctx, v);
  // A spinner sets the user's expectations: the search behind the pick is on screen, not off it.
  const box = $('comparepicks');
  box.dataset.line = '1';            // the next draw replaces it, cards or the live picks
  clear(box).appendChild(thinkingLine(`Stockfish is checking ${sanOf(ctx.chess.fen(), uci) || 'the move'}\u2026`));
  await askAnalyzePicks();
  if(anaCtx !== ctx) return;
  const cand = (ctx.cands || []).find(c => c.uci === uci);
  if(cand) pickAnalyze(cand);
  else {
    if(!ctx.added.length){
      const san = sanOf(ctx.chess.fen(), uci);
      if(san){ ctx.chosen = { san, uci, kind: anaKindOf(ctx, san) }; anaSetKeep(ctx, san); }
    }
    playAnalyzeMove(uci);
  }
}

// 🔒 from the Analyze screen, with no search, beside everything else that can happen here.
function lockButton(ctx, san){
  const held = (ctx.deckRec.sources || []).some(src =>
    PW.collectTab(src.text).oks.some(k => k.fenKey === ctx.card.key && k.san === san));
  const label = numberedSan(ctx.card.fen, san);
  const b = actPill('ghost', held ? 'unlock' : 'lock', held ? `Unlock ${label}` : `Lock ${label}`);
  b.title = held ? 'Stockfish\'s suggestions here count again.'
    : 'Stockfish\'s suggestions here stop counting. No search: the number your files hold, if any.';
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      if(held){
        const fileEdits = [];
        for(const src of ctx.deckRec.sources || []){
          const r = PW.removeOkEdits(src.text, [{ fenKey: ctx.card.key, san }]);
          if(r.edits.length) fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
        }
        ctx.deckRec = await applyPgnEdits(ctx.deckRec, fileEdits, verifyMarkerWrite(ctx.deckRec, null));
      } else ctx.deckRec = (await lockFromFiles(ctx.deckRec, ctx.card.key, san)).deck;
      if(deck?.id === ctx.deckRec.id) refreshSessionMarks(ctx.deckRec);
      setMsg($('comparemsg'), held ? `\u{1F513} ${san} unlocked.` : `\u{1F512} ${san} locked.`);
      refreshTabState();                  // deliberately not awaited
    } catch(e){ setMsg($('comparemsg'), '⚠️ ' + (e.message || e)); }
    if(anaCtx === ctx) renderAnalyzeActions();
  });
  return b;
}

// What a choice on a "your files disagree" screen will write.
function anaConflictNote(ctx, mine){
  if(ctx.keep){
    const losers = ctx.mineSans.filter(x => x !== ctx.mineSan);
    const best = ctx.rootTop?.san;
    return `${ctx.mineSan} stands everywhere — ${losers.join(' and ')} is replaced in every place`
      + (best === ctx.mineSan ? `, and ${ctx.mineSan} is \u{1F512} locked at this depth.`
         : best ? `. Not locked: Stockfish prefers ${best}.` : '.');
  }
  return `${ctx.chosen.san} replaces ${ctx.mineSans.join(' and ')} in every place, `
    + (mine > 1 ? `and the ${plural(mine, 'move')} of yours below go in with it.`
                : 'and the line below goes in with it.');
}

// ---- the loop ----
//
// ⚠️ KEEPING YOUR OWN MOVE ENDS THE SCREEN. Playing the user's move and then letting
// STOCKFISH pick the reply would rarely give the reply in the file: one ply later the
// position is outside the repertoire, `anaMineSanHere` finds nothing, and the screen
// asks to rebuild a line already written — off a branch the user
// does not play. A line already verified must not be verified again.
//
// So a bookmark has two modes, and the root choice picks which: CHOOSE A MOVE (keep yours,
// write the engine's off as considered — nothing is built), or FILL AN UNFINISHED LINE,
// which is reached only when the choice CUTS one — taking the engine's move discards the
// continuation under yours, so a new one has to be built here. The other door into that
// mode is an unfinished-line bookmark, and it is the same loop.
async function advanceAnalyze(){
  const ctx = anaCtx;
  if(!ctx || ctx.chess.isGameOver()){ clear($('comparepicks')); return; }
  if(ctx.keep){ clear($('comparepicks')); return; }        // nothing below it is in question
  if(ctx.auto) return void autoAnalyzeStep(ctx);
  if(ctx.chess.turn() === ctx.color) return void askAnalyzePicks();
  offerAnalyzeReply(ctx);
}

function startAnalyzeAuto(ctx, n){
  ctx.queueAsk = null;
  ctx.autoUntil = n;
  const plies = (n - nextMoveNoFor(ctx.chess, ctx.color) + 1) * 2 - (ctx.chess.turn() === ctx.color ? 1 : 0);
  ctx.auto = { until: n, from: ctx.chess.fen(), startLen: ctx.added.length, total: Math.max(1, plies) };
  $('comparemsg').textContent = '';
  anaToken++;                     // the screen's own pending search is now stale
  drawAnalyze();
  void advanceAnalyze();
}

// The first move number on the way to the user's move `until` that the engine's memory does not hold
// (prepared ahead, or searched on this screen), or null when the whole run is there. The same
// searches as the run, asked cache-only: askAnalyzePicks' k at the user's turns, MultiPV 2 at the opponent's.
async function firstUnprepared(ctx, until){
  const c = new Chess(ctx.chess.fen());
  let first = true;
  while(!c.isGameOver() && nextMoveNoFor(c, ctx.color) <= until){
    const fen = c.fen();
    let k = 2;
    if(c.turn() === ctx.color){
      const mine = first ? anaMineSansHere(ctx)
        : (ctx.deckRec.cards.find(x => x.key === posKey(fen))?.expected || []).map(e => e.san);
      k = mine.length ? ANA_RANK_K : 2;
    }
    first = false;
    const ls = await E.topMoves(fen, k, { cacheOnly: true });
    if(!ls?.length) return parseInt(fen.split(' ')[5], 10) || nextMoveNoFor(c, ctx.color);
    const u = ls[0].uci;
    try { c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); }
    catch { return nextMoveNoFor(c, ctx.color); }
  }
  return null;
}

// "Create a bookmark" on a short line with nothing new built: no write; the card on
// screen gets `extend.until`, so the next Analyze bookmarks prepares its moves.
async function extendThisCard(ctx, until){
  const msg = $('comparemsg');
  let was;
  try {
    const list = await store.getBookmarks();
    was = list.find(x => x.id === ctx.bm?.id);
    if(!was) throw new Error('this bookmark is gone \u2014 nothing was added.');
    ctx.bm = { ...was, extend: { until } };
    bookmarkList = await store.putBookmarks(BM.upsert(list, ctx.bm), list);
    await exportBookmarks(bookmarkList);
  } catch(e){ setMsg(msg, '\u26a0\ufe0f ' + (e.message || e)); renderAnalyzeActions(); return; }
  if(anaCtx !== ctx) return;
  void drawAnalyzeNav(ctx);
  // After creating the bookmark, offer the next bookmark (someone who wanted the live
  // analysis would have picked it): the decision is made, so the screen ends as after any
  // write — the message,
  // Undo (the card as it was) and Next bookmark; no line-building buttons under it.
  clear($('compareactions'));
  msg.replaceChildren(elIcons('p', 'msg center',
    `\u23E9 Bookmarked: the next Analyze bookmarks prepares the moves to move ${until}.`));
  const row = el('div', 'afterwrite');
  const un = actPill('undo', 'undo', 'Undo');
  un.addEventListener('click', async () => {
    un.disabled = true;
    bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, was));
    await exportBookmarks(bookmarkList);
    if(anaCtx !== ctx) return;
    ctx.bm = was;
    msg.textContent = '';
    bookmarkUndone($('comparenavacts'), ctx);
    void drawAnalyzeNav(ctx);
    renderAnalyzeActions();
  });
  row.appendChild(un);
  msg.appendChild(row);
  if(cmp?.order){
    const { order, bmId, scope } = cmp;
    bookmarkDone($('comparenavacts'),
      nextBookmarkRoute(order, bmId, scope, { deckId: ctx.deckRec.id, fenKey: ctx.card.key }), ctx);
  }
}

// "Add to the queue": the line is written as it stands (the screen's own save), then an Extend
// the line card goes where it now ends, holding the move to reach (`extend.until`).
async function queueExtendCard(ctx){
  const last = ctx.added[ctx.added.length - 1];
  const d = last && await store.getDeck(ctx.deckRec.id);
  const fk = last && posKey(last.fenBefore);
  const e = d && (d.sources || []).flatMap(src => PW.lineEnds(src.text).ends)
    .find(x => x.fenKey === fk && x.san === last.san && !x.ended);
  if(!e) throw new Error('the line\u2019s new end was not found \u2014 no Extend the line card.');
  const b = { ...shortBookmark(d, e, new Date().toISOString(), false), extend: { until: ctx.queueUntil } };
  bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, b));
  await exportBookmarks(bookmarkList);
  return b.id;
}

// One step of "best moves to move N" on this screen — Extend's autoExtendStep, on this
// screen's own searches (askAnalyzePicks, fetchAnalyzeReply), so the markers it leaves are
// the ones a click would. Ends on the USER's move N.
async function autoAnalyzeStep(ctx){
  const { until } = ctx.auto;
  if(ctx.chess.isGameOver()) return stopAnalyzeAuto(ctx, 'The game ends here.');
  // A run that walks into a position the files already go on from stops there.
  if(ctx.chess.fen() !== ctx.auto.from && anaJoin(ctx))
    return stopAnalyzeAuto(ctx, '\u21aa Stopped: a transposition into your other files.');
  if(nextMoveNoFor(ctx.chess, ctx.color) > until)
    return stopAnalyzeAuto(ctx, '');   // no "✓ Best moves played to move N.": the board says it
  if(ctx.chess.turn() === ctx.color){
    const fen = ctx.chess.fen();
    await askAnalyzePicks();
    if(anaCtx !== ctx || !ctx.auto || ctx.chess.fen() !== fen) return;
    if(!ctx.lines?.length) return stopAnalyzeAuto(ctx, '\u26a0\ufe0f Stockfish had no move to offer here.');
    ctx.pendingMeasure = null;
    playAnalyzeMove(ctx.lines[0].uci);
    return;
  }
  await fetchAnalyzeReply(ctx);
  // A failed reply hands the board back (letAnalyzeBoardThrough); the run ends there.
  if(anaCtx === ctx && ctx.auto && ctx.chess.turn() !== ctx.color){
    ctx.auto = null; ctx.autoUntil = null; renderAnalyzeActions();
  }
}

function stopAnalyzeAuto(ctx, said){
  if(!ctx.auto) return;
  ctx.auto = null;
  ctx.autoUntil = null;               // recomputed from where the line now stands
  anaToken++;
  ctx.replying = false;               // a reply in flight is now stale (see the undo)
  if(anaCtx !== ctx) return;
  drawAnalyze();
  setMsg($('comparemsg'), said || '');
  void advanceAnalyze();
}

// ⚠️ THE REPLY IS ASKED FOR, NOT TAKEN: a line should be finishable on the user's own last
// move. Starting the opponent's search the instant the user's move lands would make the
// screen busy at exactly the moment the user wants to stop ("Finish the line" while
// Stockfish is thinking gets stuck), and finishing on one's own last move would mean
// beating the engine to the button.
//
// So the user's move ends the turn: the screen sits still, with one button asking for the reply
// and "✓ Finish the line" waiting in the actions row.
// ⚠️ It lives in the ACTIONS ROW, not among the candidates, and carries nothing but its
// own name ("Get <White/Black> move"), with the same shape, font size and centering as
// "Finish the line", only a different color. The candidate
// cards are a different object — a move with a number and a rank — and it is not one.
function offerAnalyzeReply(ctx){
  if(!anaLineAt(ctx)) clear($('comparepicks'));
  if(!E.hasEngine())
    $('comparepicks').appendChild(el('p', 'msg center', ENGINE_MISSING));
  else {
    // A prepared answer gives the eval bar its number at once, instead of a
    // spinner waiting for a reply nobody has asked for yet. Never a new search.
    const fen = ctx.chess.fen();
    E.topMoves(fen, 2, { cacheOnly: true }).then(ls => {
      if(ls?.length && anaCtx === ctx && ctx.chess.fen() === fen) LE.noteLines(fen, ls, E.getDepth());
    }).catch(() => {});
  }
  renderAnalyzeActions();          // the button is drawn there
}

async function fetchAnalyzeReply(ctx){
  const token = ++anaToken;
  const box = clear($('comparepicks'));
  const them = COLOR_LABEL[OTHER[ctx.color]];
  if(!E.hasEngine()){ box.appendChild(el('p', 'msg center', ENGINE_MISSING)); return; }
  const fen = ctx.chess.fen();
  ctx.replying = true;
  renderAnalyzeActions();          // grays its own button while the search runs
  box.appendChild(thinkingLine(`Stockfish is choosing ${them}'s reply\u2026`));
  let lines = [];
  // ⚠️ MultiPV 2 for the reply as well, runner-up discarded, and
  // the reason for it: MultiPV is this app's ruler for "which move is best", so a reply
  // picked off a single-line search would be a move the deck analysis could later disagree
  // with for no visible reason. One ruler, everywhere.
  try { lines = await E.topMoves(fen, 2); LE.noteLines(fen, lines, E.getDepth()); }
  catch(e){
    if(token !== anaToken || anaCtx !== ctx) return;
    clear(box).appendChild(elIcons('p', 'msg center', '\u26a0\ufe0f ' + (e.message || e)
      + ` You can play ${them}'s reply on the board.`));
    letAnalyzeBoardThrough(ctx);
    return;
  }
  if(token !== anaToken || anaCtx !== ctx || ctx.chess.fen() !== fen) return;
  if(!lines.length){
    clear(box).appendChild(el('p', 'msg center',
      `Stockfish had nothing to say here — play ${them}'s reply on the board.`));
    letAnalyzeBoardThrough(ctx);
    return;
  }
  ctx.replying = false;
  playAnalyzeMove(lines[0].uci);
}

// The escape hatch when the engine cannot produce a reply.
function letAnalyzeBoardThrough(ctx){
  if(anaCtx !== ctx) return;
  ctx.replying = false;
  renderAnalyzeActions();
  if(!cgc) return;
  const turnColor = ctx.chess.turn() === 'w' ? 'white' : 'black';
  cgc.set({ movable: { free: false, color: turnColor,
                       dests: computeDests(ctx.chess), showDests: true } });
}

// The candidates. At most three, and the user's line is NEVER drawn twice.
// ANA_RANK_K (MultiPV 4): prepwalk.js.

async function askAnalyzePicks(){
  const ctx = anaCtx;
  const token = ++anaToken;
  // With the line's cards on show (anaLineCards), the search still runs, off screen.
  const box = anaLineAt(ctx) ? el('div') : clear($('comparepicks'));
  if(!ctx || ctx.chess.isGameOver()) return;
  if(!E.hasEngine()){ box.appendChild(el('p', 'msg center', ENGINE_MISSING)); return; }
  const fen = ctx.chess.fen();
  box.appendChild(thinkingLine('Stockfish is thinking\u2026'));

  let lines = [];
  // ⚠️ FOUR lines where the repertoire has a move here, two where it does not. With
  // MultiPV 2 for the buttons, a user's move outside the top two pays for a search of its own:
  // `analyze()` opens with MultiPV 4. Measured on one position, Stockfish 19,
  // depth 26, one thread: MultiPV 2 took 12 s, MultiPV 4 took 30 s, and the user's Bd6 was
  // third in it — so its number would arrive 42 s in, behind a bare "…". Asking for the search
  // `analyze()` opens with (the same request key, so measureAnalyzeOffList is answered
  // from the cache) brings every number on the screen at 30 s whenever the user's move is in
  // the top four. Deeper in a line the repertoire usually has no move at all, and there
  // nothing needs measuring, so those plies keep the 12-second search.
  const k = anaMineSansHere(ctx).length ? ANA_RANK_K : 2;
  try { lines = await E.topMoves(fen, k); LE.noteLines(fen, lines, E.getDepth()); }
  catch(e){
    if(token !== anaToken) return;
    // \u26a0\ufe0f No "play it on the board" at the root: the user's side of this board only takes
    // the moves the arrows show, and with no search there are none.
    clear(box).appendChild(elIcons('p', 'msg center', '\u26a0\ufe0f ' + (e.message || e)));
    return;
  }
  if(token !== anaToken || anaCtx !== ctx || ctx.chess.fen() !== fen) return;
  ctx.lines = lines;
  // The engine's own choice AT THE ROOT, captured once and kept while the board walks on.
  // It is what a keep writes off when the files recorded no alternative — see anaRejected,
  // and the warning there about reading the live ranking instead.
  // The user's own move's number at the root, when the ranking reached it — what a replace
  // writes into the omission marker when the bookmark recorded none (a manual one).
  if(!ctx.added.length && lines[0]) anaRootFrom(ctx, fen, lines);
  ctx.mineMeasures = {};
  ctx.secondMeasure = null;
  ctx.hideSecond = false;
  // Both lines come out of ONE MultiPV search, so they are on one ruler and the gap is
  // honest without a second search. See isBlunderBehind for why the test is a gap.
  ctx.dropSecond = isBlunderBehind(lines[0], lines[1]);
  clear(box);
  if(!lines.length){
    box.appendChild(el('p', 'msg center', 'Stockfish had nothing to say here.'));
    return;
  }
  drawAnalyzePicks(token);
}

// The buttons themselves, drawn from what the search already returned — a separate
// function because the list is drawn TWICE: once when the ranking lands, and again if
// the user's own move's search comes back better than the runner-up, which is the moment
// the runner-up stops being worth offering.
function drawAnalyzePicks(token){
  const ctx = anaCtx;
  if(!ctx || token !== anaToken) return;
  const box = clear($('comparepicks'));
  const fen = ctx.chess.fen();

  const mineSans = anaMineSansHere(ctx);
  // ⚠️ When the user's line is better than Stockfish's second choice, only two options show:
  // Stockfish's first choice and the user's line. The runner-up is there to be the
  // alternative to the user's move; a runner-up the user's own move already beats is not an
  // alternative, it is a distraction. `hideSecond` is set below, when that measurement lands, because a move the ranking never returned has no number
  // until then. `dropSecond` is the other reason the slot can be empty — a runner-up that
  // is a blunder behind the best, which is nobody's alternative; see anaOffered.
  const cands = anaOffered(ctx).map((ln, i) => {
    const san = sanOf(fen, ln.uci);
    const isMine = mineSans.includes(san);
    // ⚠️ The merge, and the asymmetry in it is deliberate. GREEN wins over orange at the
    // top — the rule is "if your line and the engine's match, the line is green" — so
    // the engine's best keeps `best` whether or not it is also the user's. At the SECOND slot
    // there is no such rule, and orange means "your line" everywhere, so the user's line takes
    // the color and the rank goes in the label. Either way it is ONE button.
    return { san, uci: ln.uci, ln,
             // ⚠️ The runner-up's number comes from the re-search when there is one, so
             // the two numbers on screen are measured by the same search. The RANK still
             // comes from the ranking — this re-measures, it does not re-rank.
             ln2: i === 1 && ctx.secondMeasure?.uci === ln.uci ? ctx.secondMeasure : null,
             kind: i === 0 ? 'best' : (isMine ? 'mine' : 'second'),
             isMine, rank: i === 0 ? "Stockfish's choice" : "Stockfish's second choice" };
  });
  // The user's line when the engine ranked it nowhere — often the most useful sentence on the screen.
  for(const mineSan of mineSans){
    if(cands.some(c => c.san === mineSan)) continue;
    const uci = anaUciOf(ctx, mineSan);
    if(uci) cands.push({ san: mineSan, uci, ln: null, kind: 'mine', isMine: true,
                         measured: ctx.mineMeasures?.[mineSan] || null,
                         // ⚠️ If the user's line beats Stockfish's "second option", the
                         // user's line IS the second option and the other is the third.
                         // So it says exactly what the ranked second
                         // slot says — the label a move earns by its number, not a
                         // comparison with another button.
                         rank: ctx.hideSecond ? "Stockfish's second choice"
                                              : 'not in Stockfish\u2019s top two' });
  }

  // Two of the user's moves off the ranking (otherwise two "second choices"): only the
  // better one by its number can be second, and one still being measured has no rank yet.
  if(ctx.hideSecond){
    const off = cands.filter(c => c.isMine && !c.ln);
    BM.rankOffList(off, anaScore).forEach((r, i) => {
      off[i].rank = r === 'second' ? "Stockfish's second choice" : r ? 'not in Stockfish\u2019s top two' : null;
    });
  }

  ctx.cands = cands;          // what a drag onto an arrow is matched against
  if(anaLineAt(ctx)){ setAnalyzeBoard(); return; }  // the line's own cards are on show (anaLineCards)
  for(const c of cands){
    const b = el('button', 'extendpick ' + c.kind);
    b.type = 'button';
    b.appendChild(el('span', 'ep-san', numberedSan(fen, c.san)));
    c.evalEl = el('span', 'ep-eval',
      c.ln2 ? E.formatEval(c.ln2.cp, c.ln2.mate, ctx.chess.turn())
           : c.ln ? E.formatEval(c.ln.cp, c.ln.mate, ctx.chess.turn())
           : c.measured?.played
             ? E.formatEval(c.measured.played.cp, c.measured.played.mate, ctx.chess.turn())
           : '');
    // Still being measured: the app's own spinner, not "\u2026". A bare ellipsis on a
    // 30-second search reads as a number that is never coming. measureAnalyzeOffList
    // replaces the element's text, which takes the spinner with it.
    if(!c.evalEl.textContent){
      const spin = el('span', 'enginespin');
      spin.setAttribute('role', 'status');
      spin.setAttribute('aria-label', `Stockfish is measuring ${c.san}`);
      c.evalEl.appendChild(spin);
    }
    b.appendChild(c.evalEl);
    // ⚠️ EVERY candidate carries a word, not only the matching one. Color is never the
    // only signal: green-vs-orange is as hard for a red-green color-blind reader as
    // green-vs-red.
    b.appendChild(el('span', 'ep-rank',
      c.isMine ? (c.rank ? `your line \u00b7 ${c.rank}` : 'your line') : c.rank));
    anaMarkCard(ctx, b, fen, c.san);
    b.addEventListener('click', () => pickAnalyze(c));
    b.dataset.san = c.san;
    box.appendChild(b);
  }
  markTwoMain(ctx);
  syncNavVersus(ctx);
  setAnalyzeBoard();          // the arrows follow the buttons
  if(!ctx.branch) $('comparesub').textContent = anaSubtitle(ctx.bm, E.compareDepth(), ctx.baseFen);

  // ⚠️ The one number this screen exists to show. The user's move is outside the engine's top two
  // precisely when the gap matters most — and a ranking search cannot say how big it is,
  // because a move it never returned was never scored. So it gets a search of its own, the
  // same `analyze()` the deck analysis writes its markers from, `strict` because the number
  // may end up in a file. Deliberately NOT awaited: the two ranked buttons are already on
  // screen and usable, and this is one more search queued behind them.
  // Every one of the user's moves the ranking missed — two on a conflict.
  for(const off of cands.filter(c => c.isMine && !c.ln && !c.measured))
    void measureAnalyzeOffList(ctx, token, off);
}

async function measureAnalyzeOffList(ctx, token, cand){
  const fen = ctx.chess.fen();
  try {
    // ⚠️ THE RUNNER-UP GOES INTO THE SEARCH, not just the user's own move, so Stockfish
    // really re-verifies all three moves. `analyze()` re-searches over `only` = the
    // engine's best plus everything named here, in ONE MultiPV search, and that search
    // becomes the ruler for every number it returns. Naming only the user's own move would leave
    // the runner-up's number behind in the FIRST ranking — so the one comparison this screen
    // makes, the user's line against the runner-up, would cross two searches.
    // Naming both makes the whole screen one ruler, which is the rule everywhere else in
    // this app, and costs no extra search: it widens the restricted one that already ran.
    const secondUci = ctx.lines?.[1]?.uci;
    const want = secondUci ? [cand.uci, secondUci] : [cand.uci];
    const a = await E.analyze(fen, cand.uci, want, { strict: true });
    if(a?.played) LE.noteAfter(fen, cand.uci, a.played, E.getDepth());
    if(token !== anaToken || anaCtx !== ctx || !cand.evalEl?.isConnected) return;
    if(!a?.played){ cand.evalEl.textContent = '\u2014'; return; }
    cand.evalEl.textContent = E.formatEval(a.played.cp, a.played.mate, ctx.chess.turn());
    // Kept on the candidate so a pick can carry it into the marker without a second search,
    // exactly as a ranked pick carries its own, and on the CONTEXT so the redraw below
    // reuses it instead of searching again.
    cand.measured = a;
    syncNavVersus(ctx);
    ctx.mineMeasures = { ...(ctx.mineMeasures || {}), [cand.san]: a };
    if(!ctx.added.length && cand.isMine){
      const t = E.formatEval(a.played.cp, a.played.mate, ctx.color);
      if(cand.san === ctx.mineSan) ctx.rootMineEval = t;
      ctx.rootMineEvals = { ...(ctx.rootMineEvals || {}), [cand.san]: t };
    }
    // The runner-up as THAT search scored it. Absent only if the search could not place
    // it, in which case there is no honest comparison to make and the button stays.
    const second = a.expected?.find(e => e.uci === secondUci);
    // The deeper, restricted search is a better ruler than the ranking that opened the
    // screen, so the blunder test is re-run on its numbers: a runner-up that only looked
    // playable at MultiPV 4 goes here.
    if(isBlunderBehind(a.best, second)) ctx.dropSecond = true;
    // ⚠️ Compared as SCORES, never as the formatted strings: both are raw side-to-move
    // centipawns here, so "bigger is better" holds for either color, while the text is
    // flipped to White's point of view and would reverse this test on every Black deck.
    if(second && anaScore(a.played) > anaScore(second)){
      ctx.hideSecond = true;
      drawAnalyzePicks(token);        // redraws the arrows too, through setAnalyzeBoard
    } else if(second){
      // Kept: then at least say its number off the same ruler as the user's move, so the two
      // numbers being weighed against each other were measured the same way.
      ctx.secondMeasure = second;
      drawAnalyzePicks(token);
    }
  } catch { if(cand.evalEl?.isConnected) cand.evalEl.textContent = '\u2014'; }
}

// anaScore: prepwalk.js.

// isBlunderBehind (a runner-up that is not an alternative, a 1.00 gap): prepwalk.js.

// The color a move earns at the position on the board, by the one rule: green if it is
// the engine's best, orange if it is the user's line, blue otherwise. Used for a move played
// by HAND, which arrives with no button to read the color off.
function anaKindOf(ctx, san){
  const fen = ctx.chess.fen();
  const top = ctx.lines?.[0] && sanOf(fen, ctx.lines[0].uci);
  if(top && san === top) return 'best';
  if(anaMineSansHere(ctx).includes(san)) return 'mine';
  return 'second';
}

// A pick at the ROOT is the choice the verdict button commits; deeper in, it just extends
// the line that was already chosen.
// Two moves: first only those two (green and orange), and the user chooses one; only then
// "what to do with the other move?". A tap on one of the USER's two cards picks the main move, plays nothing; the other
// card dims. Any other card still starts a new line, as before.
function isTwoMovesRoot(ctx){ return !!(ctx && (ctx.sideline || ctx.conflict) && !ctx.added.length && ctx.mineSans?.length === 2); }
function markTwoMain(ctx){
  if(!isTwoMovesRoot(ctx)) return;
  for(const b of $('comparepicks').querySelectorAll('.extendpick')){
    const mine = ctx.mineSans.includes(b.dataset.san);
    b.classList.toggle('twomain', mine && b.dataset.san === ctx.twoMain);
    b.classList.toggle('twoother', mine && !!ctx.twoMain && b.dataset.san !== ctx.twoMain);
  }
}
function pickAnalyze(c){
  const ctx = anaCtx;
  if(!ctx) return;
  if(isTwoMovesRoot(ctx) && ctx.mineSans.includes(c.san)){
    ctx.twoMain = c.san;
    markTwoMain(ctx);
    renderAnalyzeActions();
    return;
  }
  if(!ctx.added.length){
    ctx.chosen = { san: c.san, uci: c.uci, kind: c.isMine ? 'mine' : c.kind };
    anaSetKeep(ctx, c.san);
  }
  // An off-list move measured by its own search carries that number forward, so choosing it
  // costs no third search. Null when the measurement has not landed: the pick is never
  // blocked on it, the marker simply goes unwritten, which markerFor already allows.
  ctx.pendingMeasure = c.measured || null;
  playAnalyzeMove(c.uci);
}

// Keep = one of the USER's moves at the root. On a conflict the one picked becomes `mineSan`, the
// move every keep sentence names; picking anything else puts the first back.
function anaSetKeep(ctx, san){
  if(ctx.mineSans){
    ctx.keep = ctx.mineSans.includes(san);
    ctx.mineSan = ctx.keep ? san : ctx.mineSans[0];
  } else ctx.keep = san === ctx.mineSan;
}

function playAnalyzeMove(uci){
  const ctx = anaCtx;
  if(!ctx) return;
  const fenBefore = ctx.chess.fen();
  const mine = ctx.chess.turn() === ctx.color;
  let mv = null;
  try {
    mv = ctx.chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4),
                          promotion: uci.slice(4) || undefined });
  } catch { mv = null; }
  if(!mv){ setMsg($('comparemsg'), '\u26a0\ufe0f That move will not play here.'); return; }
  // The ranking it was chosen from goes with it: the cards at this move, later.
  const entry = { san: mv.san, uci, fenBefore, mine, evalText: null, best: null,
                  lines: mine && ctx.lines?.length ? ctx.lines : null };
  // The measurement is taken from the ranking the move was chosen out of, not from a later search —
  // markerFor builds the marker, as everywhere else.
  if(mine){
    const fromRank = markerFor({ g: { color: ctx.color } }, fenBefore, mv.san, ctx.lines);
    if(fromRank) Object.assign(entry, fromRank);
    else if(ctx.pendingMeasure?.played){
      // Off the ranking, but measured: the same marker, built from its own strict search.
      const a = ctx.pendingMeasure;
      const bestSan = a.best ? sanOf(fenBefore, a.best.uci) : null;
      entry.evalText = E.formatEval(a.played.cp, a.played.mate, ctx.color);
      entry.best = !bestSan ? null : bestSan === mv.san ? '='
        : { san: bestSan, eval: E.formatEval(a.best.cp, a.best.mate, ctx.color) };
    }
  }
  ctx.pendingMeasure = null;
  // Choosing a move means wanting it: picking the user's own move at the root of a one-decision-at-a-time screen IS the decision
  // (deliberately no "Keep X / Take back" step in between). Written at once;
  // a line that stops early still goes on to be extended (keepThenExtend), and Undo
  // on the result puts the files back.
  const keepNow = mine && !ctx.added.length && ctx.keep && !ctx.branch && !!ctx.mineSan
    && !ctx.sideline && !ctx.conflict && !ctx.mineSans;
  ctx.added.push(entry);
  ctx.lines = [];
  ctx.cands = null;           // they were the last position's; a drag must not match one
  ctx.view = ctx.added.length;
  anaToken++;
  $('comparemsg').textContent = '';
  drawAnalyze();
  if(keepNow){ ctx.keptAtOnce = true; clear($('compareactions')); void settleAnalyze(); }   // no Keep / Take back flashing while it writes
  else void advanceAnalyze();
}

async function onAnalyzeMove(orig, dest, captured){
  const ctx = anaCtx;
  if(!ctx) return;
  playMove(!!captured);
  // A move dragged on a walked position = a card picked there (another move → the line
  // from there; the line's own move → one step on). Then, with nothing prepared after it, the
  // queue-or-live question (anaAskNext).
  const line = (ctx.view ?? ctx.added.length) !== ctx.added.length ? anaLineAt(ctx) : null;
  if(line && (line.lead || line.item || line.end)){
    const at = line.lead || line.item;
    const wfen = at ? at.fenBefore : fenAfter(ctx.prep.items.at(-1));
    let m = null;
    try { m = new Chess(wfen).move({ from: orig, to: dest, promotion: 'q' }); } catch { m = null; }
    if(m && isPromotion(wfen, orig, dest)){
      const p = await askPromotion($('compareboard'), dest, wfen.split(' ')[1], ctx.color === 'w' ? 'white' : 'black');
      if(p === null || anaCtx !== ctx){ if(anaCtx === ctx) anaStep(0, true); return; }
      try { m = new Chess(wfen).move({ from: orig, to: dest, promotion: p }); } catch { m = null; }
    }
    if(!m){ anaStep(0, true); return; }
    const uci = m.from + m.to + (m.promotion || '');
    if(at && uci === at.uci) return void anaStep(1);
    const choose = () => {
      if(line.lead){ pendingAsk = true; return void anaChooseEarlier(ctx, line.lead, uci); }
      ctx.askNext = true;
      void anaChooseAt(ctx, line.v, uci);
    };
    return choose();
  }
  ctx.askNext = true;
  const fen = ctx.chess.fen();
  let promo = '';
  if(isPromotion(fen, orig, dest)){
    promo = await askPromotion($('compareboard'), dest, ctx.chess.turn(),
                               ctx.color === 'w' ? 'white' : 'black');
    if(promo === null || anaCtx !== ctx || ctx.chess.fen() !== fen){
      if(anaCtx === ctx) drawAnalyze();
      return;
    }
  }
  // A drag onto one of the arrowed moves IS that button: the same color, the same
  // label, and an off-list move's own measurement carried into its marker — which the
  // hand-played path below cannot know about.
  const cand = (ctx.cands || []).find(c => c.uci === orig + dest + promo);
  if(cand){ pickAnalyze(cand); return; }
  // A move played by hand at the root is still the choice being made.
  if(!ctx.added.length){
    let san = null;
    try { san = new Chess(fen).move({ from: orig, to: dest, promotion: promo || undefined }).san; }
    catch { /* drawAnalyze will put the board back */ }
    if(san){
      ctx.chosen = { san, uci: orig + dest + promo, kind: anaKindOf(ctx, san) };
      anaSetKeep(ctx, san);
    }
  }
  playAnalyzeMove(orig + dest + promo);
}

// One DECISION back, not one ply — strip whatever is not the user's, then take one of the
// user's, so the board always returns to the user's turn: undoing
// the reply alone would leave the engine to replay the very same move.
function undoAnalyzeMove(){
  const ctx = anaCtx;
  if(!ctx || !ctx.added.length) return;
  const firstMove = ctx.added[0];
  while(ctx.added.length && !ctx.added.at(-1).mine) ctx.added.pop();
  ctx.added.pop();
  if(ctx.branch && !ctx.added.length) ctx.added.push(firstMove);     // the bookmarked move stays
  ctx.chess = new Chess(ctx.baseFen);
  for(const m of ctx.added) ctx.chess.move(m.san);
  ctx.lines = [];
  ctx.cands = null;
  ctx.view = ctx.added.length;
  ctx.auto = null;                    // taking a move back is taking the wheel back
  // ⚠️ A reply still being searched is abandoned here, and so is its "searching" flag —
  // otherwise taking back during the reply's search would leave `replying` set, the stale
  // search would return without clearing it, and "Get Black move" would stay grayed for good.
  ctx.replying = false;
  anaToken++;                         // ...and its answer must not land on the new board
  if(!ctx.added.length){ ctx.chosen = null; ctx.keep = false; ctx.otherFate = null; }   // back at the root, nothing is chosen
  $('comparemsg').textContent = '';
  drawAnalyze();
  void advanceAnalyze();
}

// The move that led to the bookmark's position, marked on the board before anything is
// played — the drill's highlight. `card.prev` is one route in; on a
// position reached two ways it is still a true last move.
function anaPrevMove(ctx){
  const u = ctx.card?.prev?.uci;
  return u && ctx.card.fen === ctx.baseFen ? [u.slice(0, 2), u.slice(2, 4)] : undefined;
}

// ================================================================
// The board screens' move list and eval graph. The whole move list in the sidebar, steppable
// with the arrow keys, and the eval graph below the board (no time graph). One row per move
// number, White's move then Black's, each with its number when one is known; the graph is
// White's share (every number in Tabiya is White's).
// A tap, a click on the graph or an arrow key only MOVES THE BOARD (see anaStep).
// ================================================================
const SVGNS = 'http://www.w3.org/2000/svg';
const fenAfter = it => { const c = new Chess(it.fenBefore); c.move(it.san); return c.fen(); };
// An engine line's number as White's pawns, and its text.
function lineNumber(fen, l){
  const stm = fen.split(' ')[1];
  const s = stm === 'w' ? 1 : -1;
  const v = l.mate !== null && l.mate !== undefined
    ? (l.mate === 0 ? -10 * s : Math.sign(l.mate) * 10 * s)
    : Math.max(-10, Math.min(10, (l.cp * s) / 100));
  return { v, text: E.formatEval(l.cp, l.mate, stm) };
}
// What the engine's memory already holds for a position (a prepared analysis, or a search
// this screen ran): never a new search.
async function cachedNumber(fen){
  if(!E.hasEngine()) return null;
  for(const k of [1, 2, 4, 3, 5]){
    try {
      const ls = await E.topMoves(fen, k, { depth: E.compareDepth(), cacheOnly: true });
      if(ls?.[0]) return lineNumber(fen, ls[0]);
    } catch { /* nothing held */ }
  }
  return null;
}
// A move's number: the user's own moves carry a marker in the files; every other one, whatever
// the engine's memory holds for the position after it.
async function moveNumber(it, evals){
  const e = evals?.get(`${posKey(it.fenBefore)}|${it.san}`);
  const p = e?.eval ? BM.pawnsOf(e.eval) : null;
  if(p !== null) return { v: Math.max(-10, Math.min(10, p)), text: String(e.eval).replace(/-/g, '−') };
  // No marker on this move (an opponent's, or one of the user's never drilled): the position it
  // leads to, from the marker the files hold there (deckEvalIndex › pos).
  const after = evals?.pos?.get(posKey(fenAfter(it)));
  const q = after?.eval ? BM.pawnsOf(after.eval) : null;
  if(q !== null) return { v: Math.max(-10, Math.min(10, q)), text: String(after.eval).replace(/-/g, '−') };
  return cachedNumber(fenAfter(it));
}

// A move's number into its span, toned from the USER's side as the drill's eval is: gray
// while it is fine, amber from −0.31, red from −0.60 — evalTone's bands.
function fillMoveEval(span, x, color){
  if(!span || !x) return;
  span.textContent = x.text;
  const cp = Math.round(x.v * 100) * (color === 'b' ? -1 : 1);
  span.classList.remove('mid', 'bad');
  if(cp < -30) span.classList.add(cp > -60 ? 'mid' : 'bad');
}

// ?! / ? / ?? added automatically after a move, by the rule of the Enodare analysis app
// (core/annotate.js › judge): the pawns the
// mover lost against the number before the move (the best the engine saw there) — 0.5 / 1.0 /
// 1.5 — or, once the game is decided (+3 or more after the move, or −3 or less before it, for
// the mover), the win% those same values cost from an equal position, Lichess's curve.
// The three values are the user's, in Settings › Analysis › Move symbols.
export const MOVE_NAG_DEFAULTS = { inaccuracy: 0.5, mistake: 1.0, blunder: 1.5 };
export const moveNagPawns = () => ({ ...MOVE_NAG_DEFAULTS, ...(settings.moveNags || {}) });
const moveNags = () => { const t = moveNagPawns(); return [['??', t.blunder], ['?', t.mistake], ['?!', t.inaccuracy]]; };
const winPct = cp => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
/** `before`, `after`: pawns from the mover's side. */
function moveVerdict(before, after){
  if(after >= 3 || before <= -3){
    const drop = winPct(before * 100) - winPct(after * 100);
    return moveNags().find(([, t]) => drop >= winPct(0) - winPct(-t * 100) - 1e-9)?.[0] || null;
  }
  return moveNags().find(([, t]) => before - after >= t - 1e-9)?.[0] || null;
}
/** The symbols into drawMoveList's cells, once its numbers (White's side) are in. The first
 *  move has no number before it, so it gets none. */
function markMoveSymbols(spans, nums, items){
  return nums.map((x, i) => {
    const san = spans[i]?.parentElement?.querySelector('.msan');
    san?.querySelector('.mnag')?.remove();
    const prev = i > 0 ? nums[i - 1] : null;
    if(!x || !prev) return null;
    const s = items[i].fenBefore.split(' ')[1] === 'w' ? 1 : -1;
    const v = moveVerdict(prev.v * s, x.v * s);
    const cell = san?.parentElement;
    cell?.classList.remove('k-inacc', 'k-mistake', 'k-blunder');
    if(v && san){ san.appendChild(el('span', 'mnag', v)); cell.classList.add('k-' + NAG_KIND[v]); }
    return v;
  });
}
// What each of the user's moves gives up against Stockfish's choice, beside its number (for a
// Bad line: see where it went wrong without hunting). From the deck analysis's
// marker on a repertoire move, or from the ranking a move of this screen was chosen from. On a
// Bad line the costliest one is colored as a ?! when no symbol marks it already.
function moveLossCp(ctx, it){
  if(it.fenBefore.split(' ')[1] !== ctx.color) return null;
  const lm = leadMark(ctx, it);
  if(lm) return lm.lossCp;
  const ls = it.lines, mine = ls?.find(l => l.uci === it.uci);
  if(!mine || ls[0].mate != null || mine.mate != null) return null;
  return Math.max(0, Math.round(ls[0].cp - mine.cp));
}
function markLosses(ctx, spans, items, marks){
  let worst = -1, worstCp = 10;                    // from 0.10 on
  items.forEach((it, i) => {
    const cp = moveLossCp(ctx, it);
    if(!cp || !spans[i]) return;
    spans[i].appendChild(el('span', 'mloss', '\u2212' + (cp / 100).toFixed(2)));
    spans[i].parentElement.title = `${numberedSan(it.fenBefore, it.san)} gives up ${(cp / 100).toFixed(2)} against Stockfish\u2019s choice`;
    // A move the user has settled (locked, or its alternative omitted) is an accepted price, never the place
    // to look — weakRepair's rule; the later one on a tie, as its fix point.
    const fk = posKey(it.fenBefore), settled = deckEvalIndex(ctx.deckRec).settled;
    const lm = leadMark(ctx, it);
    if(!lm) return;                                 // a move of this screen, not of the files
    if(settled.has(`${fk}|${it.san}`)) return;
    if(cp >= worstCp){ worst = i; worstCp = cp; }
  });
  const badLine = !!(ctx.bm?.repairOf || BM.isWeak(ctx.bm || {}));
  if(badLine && worst >= 0 && !marks[worst]) spans[worst].parentElement.classList.add('k-inacc');
}

// The symbol colors: the move in the list and the last move's two squares on
// the board, yellow / orange / red by its symbol. Each board keeps the positions its list
// marked (placement → kind); every set() on it looks the new position up, so stepping, the
// keys and a hover preview all tint without each caller knowing.
const NAG_KIND = { '?!': 'inacc', '?': 'mistake', '??': 'blunder' };
const boardTints = new WeakMap();
function tintBoard(cg, wrap){
  const k = boardTints.get(cg)?.get(cg.getFen()) || '';
  if(wrap.dataset.last !== k) wrap.dataset.last = k;
  if(boardLocks.has(cg)) lockBadge(cg);
}
function tintOnSet(cg, wrap){
  const set = cg.set.bind(cg);
  cg.set = c => { set(c); tintBoard(cg, wrap); };
}
function markBoard(cg, wrap, items, marks){
  if(!cg) return;
  const m = new Map();
  marks.forEach((v, i) => { if(v) try { m.set(fenAfter(items[i]).split(' ')[0], NAG_KIND[v]); } catch { /* skipped */ } });
  boardTints.set(cg, m);
  tintBoard(cg, wrap);
}

/** `items`: [{ san, fenBefore, cls? }]; `at`: how many of them are on the board. Returns
 *  one empty <span> per move, for its number. */
// The move list's four looks: in the files white, unconfirmed (the prepared
// moves, .mprep) gray, additions green (.madd), deletions red (.mdel); all normal weight.
const filesIndex = new WeakMap();
/** Is this move already in the files? The user's move: the card here expects it. The opponent's: the user's card follows it. */
function moveInFiles(deckRec, fenBefore, san){
  if(!deckRec?.cards) return false;
  let byKey = filesIndex.get(deckRec);
  if(!byKey){ byKey = new Map(deckRec.cards.map(c => [c.key, c])); filesIndex.set(deckRec, byKey); }
  if(fenBefore.split(' ')[1] === deckRec.color)
    return !!byKey.get(posKey(fenBefore))?.expected?.some(e => e.san === san);
  try { const c = new Chess(fenBefore); c.move(san); return byKey.has(posKey(c.fen())); }
  catch { return false; }
}
function drawMoveList(box, items, at, onGo){
  const list = el('div', 'mlist');
  const spans = [];
  let row = null;
  items.forEach((it, i) => {
    const [, turn, , , , no] = it.fenBefore.split(' ');
    if(turn === 'w' || !row){
      row = el('div', 'mrow');
      row.appendChild(el('span', 'mnum', `${no}.`));   // Black's row: White's cell is the empty one
      if(turn !== 'w') row.appendChild(el('span', 'mcell empty'));
      list.appendChild(row);
    }
    const b = el('button', 'mcell' + (i + 1 === at ? ' here' : '') + (it.cls ? ' ' + it.cls : ''));
    b.type = 'button';
    b.appendChild(el('span', 'msan', it.san));
    const ev = el('span', 'mev');
    b.appendChild(ev);
    spans.push(ev);
    b.addEventListener('click', () => onGo(i + 1));
    row.appendChild(b);
    if(turn !== 'w') row = null;
  });
  box.appendChild(list);
  list.querySelector('.here')?.scrollIntoView({ block: 'nearest' });
  return spans;
}

// The graph's scale: the line's own biggest number (at least 1.5, at most 10 pawns) fills the
// height, through a log curve that keeps the first pawns wide.
function graphHeights(vals){
  const top = Math.max(1.5, ...vals.filter(v => v != null).map(Math.abs));
  const K = 0.5, f = a => Math.log(1 + a / K) / Math.log(1 + top / K);
  return vals.map(v => v == null ? null : Math.sign(v) * f(Math.abs(v)));
}
/** `nums`: one { v, text } or null per move; `labels`: each move's numbered SAN. */
// `opts.items`: the moves, so hovering the graph shows a mini board of the position after
// the one under the mouse; `opts.orientation` the deck's side.
function drawEvalGraph(boxId, nums, labels, at, onGo, opts = {}){
  const box = $(boxId);
  if(!box) return;
  const svg = box.querySelector(':scope > svg'), tip = box.querySelector('.egtip');
  svg.replaceChildren();
  const vals = nums.map(x => x ? x.v : null);
  box.hidden = !vals.some(v => v != null);
  if(box.hidden) return;
  const W = svg.clientWidth || 416, H = svg.clientHeight || 72, n = vals.length;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const x = i => ((i + 0.5) / n) * W, y = v => H / 2 - v * (H / 2 - 3);
  let last = 0;
  const pts = graphHeights(vals).map((p, i) => { if(p != null) last = p; return [x(i), y(last)]; });
  const mk = (tag, attrs) => { const e = document.createElementNS(SVGNS, tag); for(const k in attrs) e.setAttribute(k, attrs[k]); svg.appendChild(e); return e; };
  mk('rect', { x: 0, y: 0, width: W, height: H, class: 'g-bg' });
  mk('polygon', { points: [[0, H], [0, pts[0][1]], ...pts, [W, pts[n - 1][1]], [W, H]].map(p => p.join(',')).join(' '), class: 'g-area' });
  mk('line', { x1: 0, y1: H / 2, x2: W, y2: H / 2, class: 'g-mid' });
  if(at > 0) mk('line', { x1: x(at - 1), y1: 0, x2: x(at - 1), y2: H, class: 'g-cur' });
  // The dots: at each ?! / ? / ??, a dot in the color of the player who
  // made it, ringed yellow / orange / red by how bad it was (opts.marks, markMoveSymbols).
  const R = { '?!': 2.8, '?': 3.4, '??': 4 }, K = NAG_KIND;
  (opts.marks || []).forEach((m, i) => {
    if(!m || !pts[i]) return;
    const side = opts.items?.[i]?.fenBefore.split(' ')[1] || 'w';
    mk('circle', { cx: pts[i][0], cy: pts[i][1], r: R[m] + 2.4, class: `g-ring k-${K[m]}` });
    mk('circle', { cx: pts[i][0], cy: pts[i][1], r: R[m], class: `g-dot ${side}` });
  });
  const indexAt = ev => {
    const r = svg.getBoundingClientRect();
    return Math.max(0, Math.min(n - 1, Math.floor(((ev.clientX - r.left) / r.width) * n)));
  };
  // The eval in the mini window, in the move list's colors: fillMoveEval, from the deck's side.
  const tipText = (host, i) => {
    host.replaceChildren(el('span', null, labels[i] + '  '));
    const ev = el('span', 'egev');
    host.appendChild(ev);
    if(nums[i]) fillMoveEval(ev, nums[i], opts.orientation === 'black' ? 'b' : 'w');
  };
  svg.onmousemove = ev => {
    const i = indexAt(ev);
    const it = opts.items?.[i];
    tip.hidden = false;                    // shown first: a board made in a hidden box has no size
    if(it){
      if(!tip.__board){
        tip.replaceChildren();
        const b = el('div', 'egboard cg-wrap');
        tip.append(b, tip.__text = el('div', 'egtext'));
        tip.__board = Chessground(b, { viewOnly: true, coordinates: false, animation: { enabled: false } });
      }
      let fen = null, lastMove;
      try { const c = new Chess(it.fenBefore); const m = c.move(it.san); fen = c.fen(); lastMove = [m.from, m.to]; } catch { /* no board */ }
      tip.__board.set({ fen: fen || it.fenBefore, orientation: opts.orientation || 'white', lastMove });
      if(!tip.__drawn){ tip.__drawn = true; tip.__board.redrawAll(); }
      tipText(tip.__text, i);
    } else tipText(tip, i);
    tip.hidden = false;
    const r = box.getBoundingClientRect();
    tip.style.left = `${Math.min(r.width - tip.offsetWidth, Math.max(0, ev.clientX - r.left - tip.offsetWidth / 2))}px`;
  };
  svg.onmouseleave = () => { tip.hidden = true; };
  svg.onclick = ev => onGo(indexAt(ev) + 1);
}
const numberedLabels = items => items.map(it => numberedSan(it.fenBefore, it.san));

// The moves that lead to the Analyze screen's position, from the start of the deck (so a French bookmark from the
// Winawer file is not shown as 2.Nc3 d5 3.d4 Bb4): the bookmark's
// OWN line first — the file it was found in, outside a variation if it can — and the shortest
// route through the map only when that line no longer reaches the position.
function anaLead(ctx){
  if(ctx.lead) return ctx.lead;
  ctx.lead = [];
  const want = posKey(ctx.baseFen);
  const replay = sans => {
    const c = new Chess();
    const out = [];
    for(const san of sans){
      const before = c.fen();
      const m = c.move(san);
      out.push({ san: m.san, fenBefore: before, uci: m.from + m.to + (m.promotion || ''), cls: 'mlead' });
    }
    return posKey(c.fen()) === want ? out : null;
  };
  const sansOf = line => line.split(/\s+/).map(t => t.replace(/^\d+\.+/, '')).filter(Boolean);
  const places = [...(ctx.bm?.places || [])].sort((a, b) => !!a.inVariation - !!b.inVariation);
  const tries = places.filter(p => p.line).map(p => sansOf(p.line));
  for(const sans of tries){
    try { const out = replay(sans); if(out){ ctx.lead = out; return ctx.lead; } } catch { /* the next */ }
  }
  try {
    const T = treeFor(ctx.deckRec);
    const out = replay(TR.pathTo(T.nodes, T.root, want).map(st => st.san));
    if(out) ctx.lead = out;
  } catch { /* no route: the list starts at the position */ }
  return ctx.lead;
}

// Forward from the position, while nothing has been played on this screen: the main line in the
// files. View-only, like the lead. Through a transposition the line continues automatically:
// on a new line that has reached a position the repertoire goes on from (anaJoin), the
// repertoire's moves from there, after the new ones.
function walkAhead(deckRec, fen, firstSan){
  const out = [];
  try {
    const T = treeFor(deckRec);
    const c = new Chess(fen);
    const seen = new Set();
    let node = T.nodes.get(posKey(fen));
    while(node?.moves.size && out.length < 400 && !seen.has(node.key)){
      seen.add(node.key);
      const mv = (!out.length && firstSan && node.moves.get(firstSan)) || [...node.moves.values()][0];
      const before = c.fen();
      const m = c.move(mv.san);
      out.push({ san: m.san, fenBefore: before, uci: m.from + m.to + (m.promotion || ''), cls: 'mlead' });
      node = T.nodes.get(mv.toKey);
    }
  } catch { /* nothing to walk */ }
  return out;
}
function anaAhead(ctx){
  const prep = anaPrepAhead(ctx);
  if(prep) return prep;
  if(ctx.branch){
    if(!anaJoin(ctx)) return [];
    const fen = ctx.chess.fen();
    if(ctx.joinFen !== fen){ ctx.joinFen = fen; ctx.joinAhead = walkAhead(ctx.deckRec, fen, null); }
    return ctx.joinAhead;
  }
  if(ctx.added.length) return [];
  if(!ctx.ahead) ctx.ahead = walkAhead(ctx.deckRec, ctx.baseFen, ctx.mineSan);
  return ctx.ahead;
}

// ---- the prepared moves, gray, after the line ----
// Pre-analyzed moves are always loaded into the move list, grayed out: no guessing how many
// are prepared or where best to cut; the arrows or the wheel step through best moves already
// selected (side lines can still be chosen), and "Loading X moves" shows only when nothing
// is prepared. So once a line is being built,
// the walk "Best until move" would make is read from the engine's memory (prepared ahead, or
// searched on this screen; never a new search) and shown after the line, gray and view-only.
// "End here" on a gray move writes the line up to it; "Another move here" makes the line real up
// to that point, so the screen's own choices show there. Where the walk reaches a position the
// repertoire goes on from (a new line, anaJoin's rule), the repertoire's own moves follow in the
// lead's style, the first one marked ↪. Nothing gray is ever written by itself.
const PREP_MAX_PLIES = 160;
const anaPrepOn = ctx => !!(ctx && ctx === anaCtx && ctx.added?.length && !ctx.keep && !ctx.auto
  && !ctx.chess.isGameOver() && !(ctx.branch && anaJoin(ctx)));
function anaPrepAhead(ctx){
  if(!anaPrepOn(ctx) || ctx.prep?.fen !== ctx.chess.fen()) return null;
  return ctx.prep.all;
}
// How many of the gray moves are Stockfish's (the rest are the repertoire's, after a join).
const anaPrepCount = ctx => (anaPrepAhead(ctx) ? ctx.prep.items.length : 0);
// ---- locked and omitted moves on the Analyze screen ----
// Shown as in the drill: in the move list (padlock, grayed out), on the board (a small
// padlock beside the move) and on the move cards (padlock; grayed out for omitted). An
// omitted card stays clickable, as in the drill: it asks, takes the mark out of the files,
// and the line goes on with it.
const tabMarksCache = new Map();          // deckId -> { stamp, locks }
function tabMarks(deckRec){
  const stamp = deckRec.updated || '';
  const hit = tabMarksCache.get(deckRec.id);
  if(hit && hit.stamp === stamp) return hit;
  const locks = new Set();
  for(const src of deckRec.sources || []){
    const tab = PW.collectTab(src.text);
    for(const k of tab.oks) locks.add(`${k.fenKey}|${k.san}`);
  }
  const out = { stamp, locks };
  tabMarksCache.set(deckRec.id, out);
  return out;
}
const anaIsLocked = (ctx, fen, san) => tabMarks(ctx.deckRec).locks.has(`${posKey(fen)}|${san}`);
// The card's word for a locked move: "· <padlock> locked" after its rank.
function anaMarkCard(ctx, b, fen, san){
  const rank = b.querySelector('.ep-rank');
  if(rank && anaIsLocked(ctx, fen, san)) rank.append(rank.textContent ? ' · ' : '', iconText('\u{1F512} locked'));
}
// A padlock after each locked move in the list.
function markLocks(deckRec, spans, items){
  const { locks } = tabMarks(deckRec);
  items.forEach((it, i) => {
    if(!locks.has(`${posKey(it.fenBefore)}|${it.san}`)) return;
    const san = spans[i]?.parentElement?.querySelector('.msan');
    if(san && !san.querySelector('.mlock')) san.appendChild(el('span', 'mlock')).innerHTML = inlineIcon('lock');
  });
}
// …and on the board: a small padlock on the square a locked move went to, whenever the board shows
// the position right after it (each board keeps placement → square, as boardTints does).
const boardLocks = new WeakMap();
// The ICONS.lock padlock (24-unit box) in the square's top-right corner (a square is 100 units), on a disc.
const LOCK_SVG = '<g data-lock="1"><circle cx="76" cy="26" r="20" style="fill:var(--card);opacity:.92"/>'
  + '<g transform="translate(76 26) scale(1.35) translate(-12 -12.5)" style="fill:none;stroke:var(--accent);'
  + 'stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round"><rect x="5" y="11" width="14" height="10" rx="2"/>'
  + '<path d="M8 11V8a4 4 0 0 1 8 0v3"/></g></g>';
function lockBoard(cg, deckRec, items){
  if(!cg) return;
  const { locks } = tabMarks(deckRec);
  const m = new Map();
  for(const it of items)
    if(locks.has(`${posKey(it.fenBefore)}|${it.san}`))
      try { m.set(fenAfter(it).split(' ')[0], it.uci.slice(2, 4)); } catch { /* skipped */ }
  boardLocks.set(cg, m);
  lockBadge(cg);
}
function lockBadge(cg){
  const sq = boardLocks.get(cg)?.get(cg.getFen()) || null;
  const now = cg.state.drawable.autoShapes || [];
  const old = now.find(x => x.customSvg?.html === LOCK_SVG);
  if((old?.orig || null) === sq) return;
  const shapes = now.filter(x => x.customSvg?.html !== LOCK_SVG);
  if(sq) shapes.push({ orig: sq, customSvg: { html: LOCK_SVG } });
  cg.setAutoShapes(shapes);
}

// How many lines of the repertoire go on after `san` at `fenKey`: every end the files reach from
// there, a transposition counted once per way in (the summary before a Delete).
function linesAfter(deckRec, fenKey, san){
  let T;
  try { T = treeFor(deckRec); } catch { return 0; }
  const mv = T.nodes.get(fenKey)?.moves.get(san);
  if(!mv) return 0;
  const memo = new Map(), onPath = new Set();
  const count = key => {
    if(memo.has(key)) return memo.get(key);
    const node = T.nodes.get(key);
    if(!node?.moves.size || onPath.has(key)) return 1;
    onPath.add(key);
    let n = 0;
    for(const m of node.moves.values()) n += count(m.toKey);
    onPath.delete(key);
    memo.set(key, n);
    return n;
  };
  return count(mv.toKey);
}

// What the deck analysis recorded for the user's move `it` (a [%tab e …] marker): Stockfish's
// choice and its number, and the runner-up when that move IS the choice. `lossCp` = what the
// move gives up against the choice, from the user's side (0 when it is the choice). Null with no marker.
function leadMark(ctx, it){
  ctx.evIdx ??= deckEvalIndex(ctx.deckRec).index;
  const mark = ctx.evIdx.get(`${posKey(it.fenBefore)}|${it.san}`);
  if(!mark?.bestKnown) return null;
  const sign = ctx.color === 'w' ? 1 : -1;
  const mine = BM.pawnsOf(mark.eval), best = mark.bestSan ? BM.pawnsOf(mark.bestEval) : mine;
  const lossCp = mine !== null && best !== null ? Math.max(0, Math.round((best - mine) * 100) * sign) : 0;
  return { mark, lossCp };
}
const evText = e => String(e ?? '').replace(/-/g, '−');

// The cards at one of the user's moves BEFORE the screen's position: no search, the deck
// analysis's own record — Stockfish's choice, and the user's move beside it (its runner-up when
// that move is the choice). Another card opens the screen at that move, picked (anaChooseEarlier).
function anaLeadCards(ctx, it, box){
  const fen = it.fenBefore, turn = fen.split(' ')[1];
  if(turn !== ctx.color) return;
  const info = leadMark(ctx, it);
  const cards = [];
  const push = (san, ev, kind, rank, isMine) => {
    let m;
    try { m = new Chess(fen).move(san); } catch { return; }
    const uci = m.from + m.to + (m.promotion || '');
    if(!cards.some(c => c.uci === uci)) cards.push({ uci, san: m.san, ev: evText(ev), kind, rank, isMine });
  };
  const mk = info?.mark;
  if(mk && !mk.bestSan){
    push(it.san, mk.eval, 'best', "Stockfish's choice", true);
    if(mk.altSan) push(mk.altSan, mk.altEval, 'second', "Stockfish's second choice", false);
  } else if(mk){
    push(mk.bestSan, mk.bestEval, 'best', "Stockfish's choice", false);
    push(it.san, mk.eval, 'mine', '', true);
  } else push(it.san, '', 'mine', '', true);
  // The user's other moves here (a side line), as on the line's cards.
  for(const e of ctx.deckRec.cards.find(c => c.key === posKey(fen))?.expected || [])
    push(e.san, ctx.evIdx.get(`${posKey(fen)}|${e.san}`)?.eval || '', 'mine', '', true);
  const card = ctx.deckRec.cards.find(c => c.key === posKey(fen));
  const canPick = !!(cmp?.bmId && card && card.expected.some(e => e.san === it.san));
  const arrows = [];
  for(const c of cards){
    const sel = c.san === it.san;
    const b = el('button', 'extendpick ' + c.kind + (sel ? ' sel' : ''));
    b.type = 'button';
    b.appendChild(el('span', 'ep-san', (sel ? '✓ ' : '') + numberedSan(fen, c.san)));
    b.appendChild(el('span', 'ep-eval', c.ev || ''));
    b.appendChild(el('span', 'ep-rank', c.isMine ? (c.rank ? `your line · ${c.rank}` : 'your line') : c.rank));
    anaMarkCard(ctx, b, fen, c.san);
    if(sel) b.addEventListener('click', () => anaStep(1));
    else if(!canPick || c.isMine){ b.disabled = true; if(!canPick) b.title = 'Change it from the deck\u2019s own bookmark or in Explore.'; }
    else b.addEventListener('click', () => void anaChooseEarlier(ctx, it, c.uci));
    arrows.push(arrow(c.uci, c.kind === 'best' ? 'green' : c.kind === 'mine' ? 'yellow' : 'blue'));
    box.appendChild(b);
  }
  if(!mk) box.appendChild(el('p', 'msg center', 'Not analyzed here.'));
  if(cgc) cgc.set({ drawable: { autoShapes: arrows } });
}

// Another move at one of the user's earlier moves (a line wrong from move 6 is changed from
// move 6): the bookmark's screen opens again AT that move — the same fix point a Bad line opens
// at — with the card picked, so the line is built from there and the old move's fate (side
// line, or deleted with a summary of the lines that go) is asked as anywhere.
let pendingPick = null;
let pendingAsk = false;        // the pick was a move dragged on the board
// The deck marker as a ranking (side to move's centipawns, as topMoves gives them): Stockfish's
// choice, then the user's move or the runner-up. Null when a number is a mate or missing.
function leadLines(ctx, it, info){
  const mk = info?.mark;
  if(!mk) return null;
  const fen = it.fenBefore, s = fen.split(' ')[1] === 'w' ? 1 : -1;
  const one = (san, ev) => {
    const p = BM.pawnsOf(ev);
    if(p === null || Math.abs(p) >= 50 || /M|#/.test(String(ev))) return null;
    let m;
    try { m = new Chess(fen).move(san); } catch { return null; }
    return { uci: m.from + m.to + (m.promotion || ''), cp: Math.round(p * 100) * s, mate: null, pv: [] };
  };
  const ls = !mk.bestSan ? [one(it.san, mk.eval), mk.altSan && one(mk.altSan, mk.altEval)]
                         : [one(mk.bestSan, mk.bestEval), one(it.san, mk.eval)];
  if(!ls[0]) return null;
  return ls.filter(Boolean);
}
// The root's numbers from a ranking, as askAnalyzePicks keeps them once it lands.
function anaRootFrom(ctx, fen, lines){
  if(!lines[0]) return;
  const san = sanOf(fen, lines[0].uci);
  ctx.rootTop = san ? { san, eval: E.formatEval(lines[0].cp, lines[0].mate, ctx.color) } : null;
  const ml = lines.find(l => sanOf(fen, l.uci) === ctx.mineSan);
  ctx.rootMineEval = ml ? E.formatEval(ml.cp, ml.mate, ctx.color) : null;
  ctx.rootMineEvals = {};
  for(const s of anaMineSansHere(ctx)){
    const l = lines.find(x => sanOf(fen, x.uci) === s);
    if(l) ctx.rootMineEvals[s] = E.formatEval(l.cp, l.mate, ctx.color);
  }
}
async function anaChooseEarlier(ctx, it, uci){
  const fenKey = posKey(it.fenBefore);
  const info = leadMark(ctx, it);
  // No minute-long wait: the ranking the cards came from, from the files'
  // numbers, so the pick plays at once; only the new position after it is new territory.
  pendingPick = { bmId: cmp.bmId, fenKey, uci, lines: leadLines(ctx, it, info), ask: pendingAsk };
  pendingAsk = false;
  clear($('comparepicks')).appendChild(thinkingLine(`Going back to ${numberedSan(it.fenBefore, sanOf(it.fenBefore, uci) || it.san)}\u2026`));
  clear($('compareactions'));
  await go({ screen: 'compare', kind: 'bookmark', id: cmp.bmId, ...(cmp.scope ? { scope: cmp.scope } : {}),
             fix: { fenKey, san: it.san, eval: info?.mark.eval || '',
                    bestSan: info?.mark.bestSan || '', bestEval: info?.mark.bestEval || '' } });
}

// The position of the line on show, when the screen is not simply live at its end:
// { v, item } — `item` the move that follows it in [played moves, gray moves]; { v, end } at the
// end of the gray moves; { v, rep } on the repertoire's moves after them. Null = live.
function anaLineAt(ctx){
  if(!ctx || ctx !== anaCtx || ctx.keep || ctx.auto) return null;
  const v = ctx.view ?? ctx.added.length;
  // Going back, every one of the side's moves shows its best two, back to move 1: the moves
  // that lead here have their cards too, from
  // the deck analysis's markers (anaLeadCards). { v, lead: item }.
  if(v < 0){
    const lead = anaLead(ctx), item = lead[lead.length + v];
    return item ? { v, lead: item } : null;
  }
  if(!ctx.added.length) return null;
  const prep = anaPrepAhead(ctx) ? ctx.prep.items : [];
  const seq = ctx.added.length + prep.length;
  if(v < (ctx.branch ? 1 : 0)) return null;                 // the moves that lead here
  if(v < seq) return { v, item: v < ctx.added.length ? ctx.added[v] : prep[v - ctx.added.length] };
  if(!prep.length) return null;
  return v === seq ? { v, end: true } : { v, rep: true };
}
// The two cards at the user's move, wherever the line is on show (at the user's turn, always
// two moves, the first pre-selected): Stockfish's two from the ranking that move was chosen
// from, the repertoire's move beside them, the move the
// line plays marked ✓. Another card = the line from there (anaChooseAt); the marked one steps on.
function anaLineCards(ctx, line){
  const box = $('comparepicks');
  if(!line){
    if(box.dataset.line){            // back at the live end: the screen's own choices again
      delete box.dataset.line;
      clear(box);
      if(ctx && ctx.lines?.length && ctx.chess.turn() === ctx.color && !ctx.keep) drawAnalyzePicks(anaToken);
    }
    return;
  }
  box.dataset.line = '1';
  clear(box);
  if(line.lead) return anaLeadCards(ctx, line.lead, box);
  const it = line.item;
  if(!it) return;
  const fen = it.fenBefore, turn = fen.split(' ')[1];
  if(turn !== ctx.color) return;
  const lines = it.lines || [];
  const offered = lines.slice(0, isBlunderBehind(lines[0], lines[1]) ? 1 : 2);
  const mineSans = line.v === 0 ? (ctx.mineSans || (ctx.mineSan ? [ctx.mineSan] : []))
    : (ctx.deckRec.cards.find(c => c.key === posKey(fen))?.expected || []).map(e => e.san);
  const cards = offered.map((l, i) => {
    const san = sanOf(fen, l.uci), isMine = mineSans.includes(san);
    return { uci: l.uci, san, isMine, kind: i === 0 ? 'best' : isMine ? 'mine' : 'second',
             ev: E.formatEval(l.cp, l.mate, turn), rank: i ? "Stockfish's second choice" : "Stockfish's choice" };
  });
  const add = (san, ev, rank) => {
    let m;
    try { m = new Chess(fen).move(san); } catch { return; }
    const uci = m.from + m.to + (m.promotion || '');
    if(!cards.some(c => c.uci === uci)) cards.push({ uci, san: m.san, isMine: true, kind: 'mine', ev, rank });
  };
  for(const san of mineSans)
    add(san, (it.san === san && it.evalText) || (line.v === 0 && ctx.rootMineEvals?.[san]) || '',
        'not in Stockfish’s top two');
  add(it.san, it.evalText || '', '');
  const arrows = [];
  for(const c of cards){
    const sel = c.uci === it.uci;
    const b = el('button', 'extendpick ' + c.kind + (sel ? ' sel' : ''));
    b.type = 'button';
    b.appendChild(el('span', 'ep-san', (sel ? '✓ ' : '') + numberedSan(fen, c.san)));
    b.appendChild(el('span', 'ep-eval', c.ev || ''));
    b.appendChild(el('span', 'ep-rank', c.isMine ? (c.rank ? `your line · ${c.rank}` : 'your line') : c.rank));
    anaMarkCard(ctx, b, fen, c.san);
    b.addEventListener('click', () => sel ? anaStep(1) : void anaChooseAt(ctx, line.v, c.uci));
    arrows.push(arrow(c.uci, c.kind === 'best' ? 'green' : c.kind === 'mine' ? 'yellow' : 'blue'));
    box.appendChild(b);
  }
  if(cgc && (ctx.view ?? ctx.added.length) !== ctx.added.length)
    cgc.set({ drawable: { autoShapes: arrows } });
}
// Started from drawAnalyzeLine whenever the line's end moved; redraws once it is known.
function anaPrepRefresh(ctx){
  if(!anaPrepOn(ctx)) return;
  const fen = ctx.chess.fen();
  if(ctx.prep?.fen === fen) return;
  const rec = ctx.prep = { fen, items: [], all: [], join: false, done: false };
  (async () => {
    const c = new Chess(fen);
    let first = true;
    while(!c.isGameOver() && rec.items.length < PREP_MAX_PLIES){
      const at = c.fen();
      // A new line that walks into the repertoire stops there; the repertoire's own moves follow.
      if(!first && ctx.branch){
        let node = null;
        try { node = treeFor(ctx.deckRec).nodes.get(posKey(at)); } catch { /* no tree */ }
        if(node?.moves.size){ rec.join = true; break; }
      }
      // The same searches as the run (firstUnprepared): k at the user's turns, MultiPV 2 at the opponent's.
      const mineTurn = c.turn() === ctx.color;
      let k = 2;
      if(mineTurn){
        const mine = first ? anaMineSansHere(ctx)
          : (ctx.deckRec.cards.find(x => x.key === posKey(at))?.expected || []).map(e => e.san);
        k = mine.length ? ANA_RANK_K : 2;
      }
      first = false;
      let ls = null;
      try { ls = await E.topMoves(at, k, { cacheOnly: true }); } catch { ls = null; }
      if(ctx.prep !== rec || anaCtx !== ctx) return;
      if(!ls?.length) break;
      let m;
      try { const u = ls[0].uci; m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined }); }
      catch { break; }
      rec.items.push({ san: m.san, fenBefore: at, uci: m.from + m.to + (m.promotion || ''),
                       cls: 'mprep', mine: mineTurn, lines: ls });
    }
    const rep = rec.join ? walkAhead(ctx.deckRec, c.fen(), null) : [];
    if(rep[0]) rep[0] = { ...rep[0], cls: 'mlead mjoin' };
    rec.all = [...rec.items, ...rep];
    rec.done = true;
    if(ctx.prep !== rec || anaCtx !== ctx || !rec.all.length) return;
    drawAnalyzeLine(ctx);
    renderAnalyzeActions();
  })();
}
// The first `k` gray moves become the line's own, as if "Best until move" had played them: the
// user's moves carry the marker their ranking gives (markerFor), exactly what the run would write.
function anaPrepTake(ctx, k){
  const items = (anaPrepAhead(ctx) ? ctx.prep.items : []).slice(0, k);
  for(const it of items){
    const fenBefore = ctx.chess.fen();
    let mv;
    try { mv = ctx.chess.move({ from: it.uci.slice(0, 2), to: it.uci.slice(2, 4), promotion: it.uci[4] || undefined }); }
    catch { break; }
    const entry = { san: mv.san, uci: it.uci, fenBefore, mine: it.mine, evalText: null, best: null,
                    lines: it.mine ? it.lines : null };
    if(it.mine){
      const r = markerFor({ g: { color: ctx.color } }, fenBefore, mv.san, it.lines);
      if(r) Object.assign(entry, r);
    }
    ctx.added.push(entry);
  }
  ctx.queueAsk = null;
  ctx.lines = [];
  ctx.cands = null;
  ctx.pendingMeasure = null;
  ctx.view = ctx.added.length;
  anaToken++;
  $('comparemsg').textContent = '';
}

// The old line stays in the move list as a variation (indented, a bar, quieter): the old
// move and its main line in full, the other branches under it folded into
// "+N more lines". Hovering "Delete it" paints it red, "Keep it as a side line" highlights it; after
// the answer it stays, struck through when deleted. Hovering one of its moves shows that position
// on the board until the mouse leaves. Only on the one-decision-at-a-time screen, once a move
// other than the user's was picked.
function anaOldLine(ctx){
  if(ctx.oldLine !== undefined) return ctx.oldLine;
  ctx.oldLine = null;
  try {
    const T = treeFor(ctx.deckRec);
    const root = T.nodes.get(posKey(ctx.baseFen));
    const first = root?.moves.get(ctx.mineSan);
    if(!first) return null;
    const c = new Chess(ctx.baseFen);
    const items = [];
    let mv = first, node;
    while(mv && items.length < 400){
      const before = c.fen();
      const m = c.move(mv.san);
      items.push({ san: m.san, fenBefore: before, uci: m.from + m.to + (m.promotion || '') });
      node = T.nodes.get(mv.toKey);
      mv = node?.moves.size ? [...node.moves.values()][0] : null;
    }
    // Lines = the ends under the user's move (a transposition counted once).
    let ends = 0;
    const seen = new Set(), stack = [first.toKey];
    while(stack.length && seen.size < 20000){
      const k = stack.pop();
      if(seen.has(k)) continue;
      seen.add(k);
      const n = T.nodes.get(k);
      if(!n?.moves.size){ ends++; continue; }
      for(const x of n.moves.values()) stack.push(x.toKey);
    }
    ctx.oldLine = { items, more: Math.max(0, ends - 1) };
  } catch { ctx.oldLine = null; }
  return ctx.oldLine;
}
const showsOldLine = ctx => !!(ctx && !ctx.branch && !ctx.keep && !ctx.mineSans && ctx.mineSan
  && ctx.chosen && ctx.added.length && ctx.added[0].san !== ctx.mineSan);
function drawOldLine(ctx, box, row){
  if(!showsOldLine(ctx)) return;
  const old = anaOldLine(ctx);
  if(!old?.items.length) return;
  const v = el('div', 'mvar' + (ctx.otherFate ? ' fate-' + ctx.otherFate : ''));
  const line = el('div', 'mvline');
  old.items.forEach((it, i) => {
    const [, turn, , , , no] = it.fenBefore.split(' ');
    const label = turn === 'w' ? `${no}.${it.san}` : i === 0 ? TR.blackNo(no) + it.san : it.san;
    const b = el('button', 'vmove', label);
    b.type = 'button';
    b.tabIndex = -1;
    b.addEventListener('mouseenter', () => startOldLinePreview(it));
    b.addEventListener('mouseleave', endOldLinePreview);
    line.append(b, ' ');
  });
  v.appendChild(line);
  if(old.more) v.appendChild(el('div', 'mvmore', `+${old.more} more line${old.more === 1 ? '' : 's'}`));
  // Under the move it is the alternative to, however long the new line grows.
  if(row) row.after(v); else box.appendChild(v);
}
let oldLinePreview = null;
function startOldLinePreview(it){
  if(!cgc) return;
  if(!oldLinePreview){
    const st = cgc.state;
    oldLinePreview = { fen: cgc.getFen(), turnColor: st.turnColor, lastMove: st.lastMove,
                       movColor: st.movable.color, dests: st.movable.dests,
                       shapes: st.drawable.autoShapes, viewOnly: st.viewOnly };
  }
  let fen;
  try { fen = fenAfter(it); } catch { return; }
  cgc.set({ fen, turnColor: fen.split(' ')[1] === 'w' ? 'white' : 'black',
            lastMove: [it.uci.slice(0, 2), it.uci.slice(2, 4)],
            movable: { color: undefined, dests: new Map() }, drawable: { autoShapes: [] } });
}
function endOldLinePreview(){
  const p = oldLinePreview;
  if(!p || !cgc) return;
  oldLinePreview = null;
  cgc.set({ fen: p.fen, turnColor: p.turnColor, lastMove: p.lastMove, viewOnly: p.viewOnly,
            movable: { color: p.movColor, dests: p.dests }, drawable: { autoShapes: p.shapes } });
}
const markOldLine = cls => (on) => $('compareline')?.querySelector('.mvar')?.classList.toggle(cls, on);

// The line, in the right-hand sidebar: the moves that lead here (dimmed), then the ones
// played on this screen. `ctx.view` counts the moves played here on the board; below 0 it
// walks back into the lead (view-only).
function drawAnalyzeLine(ctx){
  endOldLinePreview();
  const box = clear($('compareline'));
  const lead = anaLead(ctx);
  const items = [...lead, ...ctx.added.map(m => moveInFiles(ctx.deckRec, m.fenBefore, m.san) ? m : { ...m, cls: 'madd' }),
                 ...cutMarked(ctx)];
  const view = ctx.view ?? ctx.added.length;
  const at = lead.length + view;
  const go = n => anaStep(n - lead.length - (ctx.view ?? ctx.added.length));
  const spans = items.length ? drawMoveList(box, items, at, go) : [];
  anaPrepRefresh(ctx);
  drawOldLine(ctx, box, spans[lead.length]?.closest('.mrow'));
  const token = ctx.lineToken = (ctx.lineToken || 0) + 1;
  ctx.evIdx ??= deckEvalIndex(ctx.deckRec).index;
  const labels = numberedLabels(items);
  // So the last move has an eval too: a move whose position after was never searched (the gray line's last one) takes its number from the ranking it came from.
  const fromRank = it => {
    const l = it.lines?.find(x => x.uci === it.uci);
    return l ? lineNumber(it.fenBefore, l) : null;
  };
  Promise.all(items.map(it => moveNumber(it, ctx.evIdx).catch(() => null)
    .then(x => x || fromRank(it)))).then(nums => {
    if(anaCtx !== ctx || ctx.lineToken !== token) return;
    nums.forEach((x, i) => fillMoveEval(spans[i], x, ctx.color));
    const marks = markMoveSymbols(spans, nums, items);
    markLosses(ctx, spans, items, marks);
    markLocks(ctx.deckRec, spans, items);
    lockBoard(cgc, ctx.deckRec, items);
    markBoard(cgc, $('compareboard'), items, marks);
    drawEvalGraph('comparegraphbox', nums, labels, at, go,
      { items, marks, orientation: ctx.color === 'b' ? 'black' : 'white' });
    // The moves before the position that nothing covers (the side's first moves are never
    // drilled, so never measured): searched once, behind the screen's own searches, then drawn.
    const gaps = lead.map((it, i) => nums[i] ? null : it).filter(Boolean).slice(0, 6);
    if(gaps.length && !ctx.gapsAsked && E.hasEngine()){
      ctx.gapsAsked = true;
      (async () => {
        for(const it of gaps){
          if(anaCtx !== ctx) return;
          try { await E.topMoves(fenAfter(it), 1, { depth: E.compareDepth(), urgent: false }); } catch { /* left blank */ }
        }
        if(anaCtx === ctx) drawAnalyzeLine(ctx);
      })();
    }
  });
}

// The line cut back to the position on show: every move after it goes, as if Take back
// had been pressed that many times.
function takeBackAnalyzeTo(n){
  const ctx = anaCtx;
  if(!ctx || n >= ctx.added.length) return;
  ctx.added.length = n;
  ctx.chess = new Chess(ctx.baseFen);
  for(const m of ctx.added) ctx.chess.move(m.san);
  ctx.lines = [];
  ctx.cands = null;
  ctx.view = n;
  ctx.auto = null;
  ctx.replying = false;
  anaToken++;
  if(!n){ ctx.chosen = null; ctx.keep = false; ctx.otherFate = null; }
  $('comparemsg').textContent = '';
  drawAnalyze();
  void advanceAnalyze();
}

// ---- walking the line with the arrow keys ----
// Once a line is selected, left and right step backward and forward. It moves the BOARD only — `view` is a viewing position, never
// the line itself, so stepping back and then picking cannot silently truncate what you
// built. Stepping forward to the end hands the board back live.
function anaStep(delta, redraw = false){
  const ctx = anaCtx;
  if(!ctx) return;
  const lead = anaLead(ctx);
  const ahead = anaAhead(ctx);
  if(!lead.length && !ctx.added.length && !ahead.length) return;
  const cur = ctx.view ?? ctx.added.length;
  const next = Math.min(ctx.added.length + ahead.length, Math.max(-lead.length, cur + delta));
  if(next === cur && !redraw) return;
  ctx.view = next;
  drawAnalyzeLine(ctx);
  // The cards and buttons belong to the position on show: drawn after the board.
  if(next === ctx.added.length){ setAnalyzeBoard(); renderAnalyzeActions(); return; }
  let fen, lastMove;
  if(next > ctx.added.length){
    const m = ahead[next - ctx.added.length - 1];
    fen = fenAfter(m);
    lastMove = [m.uci.slice(0, 2), m.uci.slice(2, 4)];
  } else if(next < 0){
    // Back in the moves that lead here: the position before lead move `q`.
    const q = lead.length + next;
    fen = lead[q].fenBefore;
    lastMove = q > 0 ? [lead[q - 1].uci.slice(0, 2), lead[q - 1].uci.slice(2, 4)] : undefined;
  } else {
    const at = ctx.added[next];                  // the position BEFORE that move
    const prev = next > 0 ? ctx.added[next - 1] : null;
    fen = at.fenBefore;
    lastMove = prev ? [prev.uci.slice(0, 2), prev.uci.slice(2, 4)] : anaPrevMove(ctx);
  }
  // At the user's move on a walked position (a played, gray or earlier move) any legal move can
  // be dragged; it is chosen there as a card would be (onAnalyzeMove).
  const line = anaLineAt(ctx);
  let mov = { color: undefined, dests: new Map() };
  if(line && (line.lead || line.item || line.end) && !ctx.keep && fen.split(' ')[1] === ctx.color){
    try { mov = { free: false, color: ctx.color === 'w' ? 'white' : 'black', dests: computeDests(new Chess(fen)), showDests: true }; }
    catch { /* stays inert */ }
  }
  cgc.set({ fen, viewOnly: false,
            animation: { enabled: true },
            lastMove,
            turnColor: fen.split(' ')[1] === 'w' ? 'white' : 'black',
            movable: mov,
            events: { move: onAnalyzeMove },
            drawable: { autoShapes: [] } });
  renderAnalyzeActions();
}

document.addEventListener('keydown', e => {
  if(route.screen !== 'compare') return;
  const step = anaCtx ? anaStep : afterLive() ? afterStep : null;
  if(!step) return;
  if(e.target.closest?.('input, textarea, [contenteditable]')) return;
  const d = BOARD_KEYS[e.key];
  if(d){ e.preventDefault(); step(d); }
});

// ---- after a write: the line still walks ----
// The mouse wheel on the board must still work after a write (e.g. to see how the line
// continues). A write ends the screen's own line
// (anaCtx goes); what is left is a view-only walk along the files as they are NOW: the moves
// that lead here, then the main line from the position, through the move just decided.
let afterView = null;
const afterLive = () => !!(afterView?.deckRec && afterView.cmp === cmp && !anaCtx && route.screen === 'compare');
function startAfterView(ctx){
  if(!ctx?.deckRec) return;
  const v = afterView = { cmp, deckId: ctx.deckRec.id, baseFen: ctx.baseFen, bm: ctx.bm,
                          mineSan: ctx.twoMain || ctx.mineSan || ctx.chosen?.san || null, added: [], view: 0 };
  store.getDeck(v.deckId).then(d => {
    if(afterView !== v || !d) return;
    v.deckRec = d;
    if(afterLive()) drawAfterLine(v);
  }).catch(() => {});
}
function drawAfterLine(v){
  const lead = anaLead(v);
  const items = [...lead, ...cutMarked(v)];
  drawCutHere(v, clear($('compareactions')));
  const at = lead.length + v.view;
  const go = n => afterStep(n - lead.length - v.view);
  const spans = items.length ? drawMoveList(clear($('compareline')), items, at, go) : [];
  const evIdx = deckEvalIndex(v.deckRec).index, labels = numberedLabels(items);
  Promise.all(items.map(it => moveNumber(it, evIdx).catch(() => null))).then(nums => {
    if(afterView !== v || !afterLive()) return;
    nums.forEach((x, i) => fillMoveEval(spans[i], x, v.deckRec.color));
    const marks = markMoveSymbols(spans, nums, items);
    markLocks(v.deckRec, spans, items);
    lockBoard(cgc, v.deckRec, items);
    markBoard(cgc, $('compareboard'), items, marks);
    drawEvalGraph('comparegraphbox', nums, labels, at, go,
      { items, marks, orientation: v.deckRec.color === 'b' ? 'black' : 'white' });
  });
}
function afterStep(delta){
  const v = afterView;
  if(!afterLive()) return;
  const lead = anaLead(v), ahead = anaAhead(v);
  const next = Math.min(ahead.length, Math.max(-lead.length, v.view + delta));
  if(next === v.view) return;
  v.view = next;
  drawAfterLine(v);
  let fen, lastMove;
  if(next > 0){
    const m = ahead[next - 1];
    fen = fenAfter(m);
    lastMove = [m.uci.slice(0, 2), m.uci.slice(2, 4)];
  } else {
    const q = lead.length + next;                       // the position before lead move q
    fen = q < lead.length ? lead[q].fenBefore : v.baseFen;
    const prev = q > 0 ? lead[q - 1] : null;
    lastMove = prev ? [prev.uci.slice(0, 2), prev.uci.slice(2, 4)] : undefined;
  }
  cgc.set({ fen, viewOnly: true, animation: { enabled: true }, lastMove,
            movable: { color: undefined, dests: new Map() }, drawable: { autoShapes: [] } });
}

// ---- End here, on the line as the files have it ----
// A review is about one move, but a line that is too long can be trimmed on the spot: walk
// past the bookmark to one of the user's moves, before or after deciding it, and End here
// removes what follows, as on a Long line. The bookmark itself is not decided by it.
// `v` is the open screen (anaCtx) or the walk left after a decision (afterView).
// { it, n }: the move on show and how many moves of the walk follow it; null = nothing to end.
function cutHere(v){
  if(!v?.deckRec || v.added.length || v.branch || !(v.view > 0)) return null;
  const ahead = anaAhead(v), it = ahead[v.view - 1], n = ahead.length - v.view;
  return it && n > 0 && it.fenBefore.split(' ')[1] === v.deckRec.color ? { it, n } : null;
}
// The moves ahead, the ones End here would remove in red (as on the Long line screen).
function cutMarked(v){
  const ahead = anaAhead(v);
  return cutHere(v) ? ahead.map((m, i) => i >= v.view ? { ...m, cls: `${m.cls || ''} mdel` } : m) : ahead;
}
function drawCutHere(v, box){
  const c = cutHere(v);
  if(!c) return;
  const { it } = c, fenKey = posKey(it.fenBefore);
  const evalText = deckEvalIndex(v.deckRec).index.get(`${fenKey}|${it.san}`)?.eval;
  const done = endsFinished({ fenBefore: it.fenBefore, evalText }, null, v.deckRec.color);
  const b = endHereButton(done);
  b.title = `Ends the line on ${numberedSan(it.fenBefore, it.san)}: the moves in red leave your files`;
  b.addEventListener('click', async () => {
    if((done || await askShortEnd(shortLineMove())) && cutLive(v)) void cutLineHere(v, it);
  });
  box.appendChild(b);
  // The list shows one line; say so when others branch off after this move and go too.
  const gone = linesAfter(v.deckRec, fenKey, it.san);
  if(gone > 1) box.appendChild(el('div', 'linemeta', `This removes ${gone} lines after ${numberedSan(it.fenBefore, it.san)}.`));
}
const cutLive = v => route.screen === 'compare' && (v === anaCtx || (v === afterView && afterLive()));
// The deck as it is after a write, on whichever of the two is on show.
function cutRedraw(v, deckRec, view){
  if(!cutLive(v)) return;
  v.deckRec = deckRec;
  v.ahead = v.oldLine = v.evIdx = undefined;
  if(v === anaCtx){
    v.card = deckRec.cards.find(c => c.key === v.card.key) || v.card;
    v.view = view;
    anaStep(0, true);
  } else { v.view = view; drawAfterLine(v); }
}
async function cutLineHere(v, it){
  const msg = $('comparemsg'), view = v.view, id = v.deckRec.id, bmId = cmp?.bmId;
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  // The decision before this one keeps its Undo, out of reach until this cut is undone:
  // Undo walks back one write at a time.
  const prior = PF.lastOp;
  const held = [...msg.querySelectorAll('button.undo')].filter(b => !b.disabled);
  for(const b of held) b.disabled = true;
  const release = () => { PF.setLastOp(prior); for(const b of held) b.disabled = false; };
  const bmRecord = bmId ? (await store.getBookmarks()).find(b => b.id === bmId) || null : null;
  const note = el('div', 'cutnote');
  let wrote = false;
  try {
    const plan = trimPlan(v.deckRec, PW.cutAfterEdits, { fenKey: posKey(it.fenBefore), san: it.san, end: true });
    if(!plan.places) throw new Error('The move was not found in your files — nothing written.');
    const before = v.deckRec;
    PF.setLastOp(null);
    await applyPgnEdits(before, plan.fileEdits, verifyParsesEach(before));
    wrote = true;
    const op = PF.lastOp;
    if(plan.redundant.length){
      try {
        const trashed = await trashFiles(before, plan.redundant.map(rel =>
          ({ rel, text: before.sources.find(s => s.path === rel)?.text ?? '',
             expect: plan.fileEdits.find(e => e.rel === rel)?.newText })));
        PF.setLastOp(op ? { ...op, trashed } : op);
        await runSync();
      } catch(e){ note.appendChild(elIcons('p', null, `⚠️ A file left with nothing of its own could not go to .trash: ${e.message || e}`)); }
    }
    await refreshTabState();
    const updated = await store.getDeck(id);
    if(deck?.id === id) refreshSessionMarks(updated);
    note.prepend(elIcons('div', null, `✂ The line now ends on ${numberedSan(it.fenBefore, it.san)}.`));
    const un = actPill('undo', 'undo', 'Undo');
    const row = el('div', 'afterwrite');
    row.appendChild(un);
    note.appendChild(row);
    un.addEventListener('click', async () => {
      un.disabled = true;
      try {
        const trashed = PF.lastOp?.trashed || [];
        await undoLastPgnOp();
        if(trashed.length){ await untrash(trashed); await runSync(); }
        // The scan drops a bookmark whose position the cut removed; it comes back with the moves.
        if(bmRecord && !(await store.getBookmarks()).some(b => b.id === bmRecord.id)){
          bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, { ...bmRecord, restored: new Date().toISOString() }));
          await exportBookmarks(bookmarkList);
        }
        const back = await store.getDeck(id);
        if(deck?.id === id) refreshSessionMarks(back);
        note.remove();
        release();
        cutRedraw(v, back, view);
      } catch(e){ setMsg(msg, '⚠️ Undo failed: ' + (e.message || e)); }
    });
    if(!cutLive(v)) return;
    msg.appendChild(note);
    cutRedraw(v, updated, view);
  } catch(e){
    if(!wrote) release();                  // written: an older Undo would put stale text back
    if(!cutLive(v)) return;
    msg.appendChild(elIcons('p', null, '⚠️ ' + (e.message || e)));
    cutRedraw(v, (await store.getDeck(id)) || v.deckRec, view);
  }
}

async function renderCompare(r){
  const token = ++compareToken;
  $('comparemsg').textContent = '';
  clear($('compareactions'));
  const cols = clear($('comparecols'));

  // ⚠️ A CONFLICT IS THE ANALYZE SCREEN TOO — exactly the same screen, only the heading
  // differs. No
  // route reaches the side-by-side columns below.
  const live = r.kind === 'bookmark' || r.kind === 'conflict' || r.kind === 'sideline' || r.kind === 'branch' || r.kind === 'position';
  $('comparelive').hidden = !live;
  $('comparecols').hidden = live;
  if(r.kind === 'bookmark') return void await renderAnalyze(r);
  if(r.kind === 'conflict') return void await renderAnalyzeConflict(r);
  if(r.kind === 'sideline') return void await renderAnalyzeSideline(r);
  if(r.kind === 'branch') return void await renderAnalyzeBranch(r);
  if(r.kind === 'position') return void await renderAnalyzePosition(r);
  anaCtx = null;

  // Resolve the deck, the position and the two candidates from the route.
  let deckRec, card, cands;
  if(r.kind === 'bookmark'){
    const bm = (await store.getBookmarks()).find(b => b.id === r.id);
    deckRec = bm && await store.getDeck(bm.deckId);
    card = deckRec?.cards.find(c => c.key === bm.fenKey);
    // The guard is on `suggested` itself, not on the flavour: a route can outlive the
    // list it came from, and a compare with one candidate would render half a screen.
    // Both flavours that can lack a second move end up here — 'manual' always, and
    // 'weak' whenever its marker named no better move.
    if(!bm || !deckRec || !card || !bm.suggested){
      await go({ screen: 'bookmarks', id: bm?.deckId }, true); return;
    }
    cands = [
      { san: bm.repertoire[0].san, role: 'your line', cls: 'yours' },
      { san: bm.suggested.san, cls: 'theirs',
        role: BM.isPlayed(bm) ? 'the move you played' : "the engine's move" }
    ];
    // A weak finding is about the position, so say so where the two moves are named —
    // otherwise this screen reads as "swap the move and you are fine", which is the one
    // conclusion it must not lead to.
    if(BM.isWeak(bm)) cands[0].role = `your line — ${BM.signedPawns(bm.positionCp)} for you`;
    cmp = { kind: 'bookmark', bmId: bm.id, deckId: deckRec.id };
  } else {
    deckRec = await store.getDeck(r.deckId);
    card = deckRec?.cards.find(c => c.key === r.fenKey);
    if(!deckRec || !card || card.expected.length < 2){
      await go(deckRec ? { screen: 'deck', id: deckRec.id } : { screen: 'home' }, true);
      return;
    }
    cands = card.expected.slice(0, 2).map((e, i) =>
      ({ san: e.san, role: '', cls: i ? 'theirs' : 'yours' }));
    cmp = { kind: 'conflict', deckId: deckRec.id };
    // Opened from a bookmark card: Next follows the list, as it does for Analyze.
    if(r.bmId) Object.assign(cmp, { bmId: r.bmId, scope: r.scope || null,
                                    order: bookmarkOrder(await store.getBookmarks(), r.scope || null) });
  }
  cmp.card = card;
  cmp.cands = cands;

  // Each candidate's uci, its places in the files, and its recorded continuation.
  for(const cand of cands){
    try { const m = new Chess(card.fen).move(cand.san); cand.uci = m.from + m.to + (m.promotion || ''); }
    catch { cand.uci = null; }
    cand.files = (deckRec.sources || []).filter(s =>
      findMoves(s.text, [{ fenKey: card.key, san: cand.san }])[0].length);
    cand.cont = cand.files.length
      ? PW.continuationAfter(cand.files[0].text, card.key, cand.san) : [];
  }

  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = cmp.kind === 'bookmark'
    ? `${cands[0].san} vs ${cands[1].san} — searching both at depth ${E.compareDepth()}`
    : `Your files split here: ${cands[0].san} vs ${cands[1].san}`;

  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  setCompareBoard(card.fen, null);

  // Columns first, with a thinking row each; evals and lines fill in as the two
  // searches land. One engine, so they run one after the other.
  for(const cand of cands){
    cand.col = el('div', `cmp-col ${cand.cls}`);
    const head = el('button', 'cmp-head');
    head.type = 'button';
    const line1 = el('div');
    line1.appendChild(el('span', 'cmp-san', cand.san));
    cand.evalEl = el('span', 'cmp-eval', '');
    line1.appendChild(cand.evalEl);
    head.appendChild(line1);
    if(cand.role) head.appendChild(el('span', 'cmp-role', cand.role));
    head.addEventListener('click', () => selectCompareMove(cand, 0));
    cand.col.appendChild(head);
    // Built as a thinking line so the spinner turns beside it: a depth-26 search is long
    // enough that a still row reads as a screen that has stopped. Everything that later
    // replaces this row does it with `textContent`, which takes the spinner with it —
    // which is right, because by then nothing is being waited for.
    cand.waitEl = thinkingLine(`searching to depth ${E.compareDepth()}…`, 'cmp-wait');
    cand.col.appendChild(cand.waitEl);
    cols.appendChild(cand.col);
  }

  // No engine to ask — switched off, or it will not start. Only this session's own
  // searches can still answer (there is no on-disk eval store, see
  // engine.js), so in practice this shows the "switched off" row.
  if(!E.available()){
    const why = 'The engine is not available.';
    for(const cand of cands){
      cand.waitEl.classList.remove('thinking');
      cand.waitEl.textContent = why;
    }
    const d = E.compareDepth();
    for(const cand of cands){
      if(!cand.uci) continue;
      const a = await E.analyzeMove(card.fen, cand.uci, d, { cacheOnly: true });
      if(token !== compareToken) return;
      if(!a) continue;
      cand.analysis = a;
      cand.depth = d;
      fillCompareColumn(cand);            // removes the "switched off" row itself
      cand.col.appendChild(el('div', 'cmp-note stored', `Stored from an earlier search at depth ${d}.`));
    }
    renderCompareActions();               // conflicts can still be settled by eye
    return;
  }

  // Deliberately NOT awaited. The router only reveals a screen once its render
  // resolves, so awaiting the searches here would leave the whole comparison invisible until
  // both land — half a minute of dead-looking app on a phone, and a back gesture
  // that appears to do nothing, because the finishing render puts the screen straight
  // back up. The screen is painted at once and fills in as the engine answers.
  runCompareSearches(token, card, cands);
}

// One engine, one thread: the two candidates are searched in turn, each column filling
// in as its answer lands. `token` is the whole cancellation story — bumped on entering
// a comparison and on leaving one, so a result nobody is waiting for is dropped
// instead of drawn onto whatever screen is showing now.
async function runCompareSearches(token, card, cands){
  const d = E.compareDepth();
  for(const cand of cands){
    if(!cand.uci){ cand.waitEl.textContent = 'This move does not play here.'; continue; }
    const a = await E.analyzeMove(card.fen, cand.uci, d);
    if(token !== compareToken) return;    // the screen moved on mid-search
    cand.analysis = a;
    // The depth this decision was actually taken at, carried into the marker below.
    cand.depth = a ? d : null;
    fillCompareColumn(cand);
  }
  if(token !== compareToken) return;
  $('comparesub').textContent = cmp.kind === 'bookmark'
    ? `${cands[0].san} vs ${cands[1].san} at depth ${d}`
    : `Your files split here: ${cands[0].san} vs ${cands[1].san}`;
  renderCompareActions();
}

// Nobody is waiting for these any more, and on one thread they would hold up whatever
// the next screen asks the engine for.
function leaveCompare(){
  compareToken++;
  leaveAnalyze();
  E.abandonSearches();
}

function fillCompareColumn(cand){
  const a = cand.analysis;
  const deckColor = cmp.card.fen.split(' ')[1];
  cand.waitEl.remove();
  if(!a){
    cand.col.appendChild(el('div', 'cmp-wait', 'The search did not finish — reopen to retry.'));
    return;
  }
  cand.evalEl.textContent = E.formatEval(a.cp, a.mate, deckColor);

  cand.chain = buildLineChain(cmp.card.fen, cand.uci, a.pv);
  const lineBox = el('div', 'cmp-line');
  cand.moveEls = [];
  cand.chain.forEach((mv, i) => {
    const b = el('button', 'cmp-move', mv.san);
    b.type = 'button';
    b.addEventListener('click', () => selectCompareMove(cand, i));
    cand.moveEls.push(b);
    lineBox.appendChild(b);
  });
  if((a.pv || []).length > cand.chain.length - 1) lineBox.appendChild(el('span', 'cmp-move', '…'));
  cand.col.appendChild(lineBox);

  // Where the recorded line stops following the engine — often the actual answer to
  // why the engine disagrees.
  if(cand.cont.length){
    const pvSans = cand.chain.slice(1).map(x => x.san);
    let n = 0;
    while(n < cand.cont.length && n < pvSans.length && cand.cont[n] === pvSans[n]) n++;
    if(n === cand.cont.length)
      cand.col.appendChild(el('div', 'cmp-note agree',
        `Your file matches this line for all ${plural(n, 'recorded move')}.`));
    else
      cand.col.appendChild(el('div', 'cmp-note',
        `Your file follows for ${plural(n, 'move')}, then plays ${cand.cont[n]}` +
        (pvSans[n] ? ` where the engine plays ${pvSans[n]}.` : '.')));
  } else if(cmp.kind === 'conflict' || cand.cls === 'yours'){
    cand.col.appendChild(el('div', 'cmp-note', 'No continuation recorded after this move.'));
  }
}

function selectCompareMove(cand, i){
  for(const c of cmp.cands){
    c.col.classList.toggle('chosen', c === cand);
    (c.moveEls || []).forEach((b, j) => b.classList.toggle('sel', c === cand && j === i));
  }
  const mv = cand.chain?.[i];
  if(mv) setCompareBoard(mv.fen, mv.uci);
  else if(cand.uci){
    // No analysis yet: at least show the candidate move itself.
    try {
      const c = new Chess(cmp.card.fen);
      c.move(cand.san);
      setCompareBoard(c.fen(), cand.uci);
    } catch { /* leave the root position up */ }
  }
}

// The verdict buttons. Omitting writes at once (comment-only, harmless); replacing a
// move destroys real movetext with no undo past the session, so it says what it is
// about to drop and waits for a yes.
function renderCompareActions(){
  const box = clear($('compareactions'));
  const [A, B] = cmp.cands;

  const evalOf = c => c.analysis
    ? E.formatEval(c.analysis.cp, c.analysis.mate, cmp.card.fen.split(' ')[1]) : '';

  if(cmp.kind === 'bookmark'){
    const keep = actPill('cta', 'check', `Keep ${A.san} — write off ${B.san}`);
    keep.addEventListener('click', () => settleBookmark('keep'));
    box.appendChild(keep);

    const take = actPill('ghost', 'reset', `Take ${B.san} — replace ${A.san} everywhere`);
    take.addEventListener('click', () => settleBookmark('take'));
    box.appendChild(take);
  } else {
    for(const [win, lose] of [[A, B], [B, A]]){
      const btn = actPill(win === A ? 'cta' : 'ghost', 'check', `Keep ${win.san} everywhere`);
      btn.addEventListener('click', () => settleConflict(win, lose));
      box.appendChild(btn);
    }
  }

  // The undo note is honest about its scope: memory, this session, nothing more.
  box.appendChild(elIcons('div', 'linemeta',
    cmp.kind === 'bookmark'
      ? `Keeping records ${A.san} as checked${A.depth ? ` at depth ${A.depth}` : ''}  and \u{1F512} locks it, in every place. Taking replaces the move and discards the old continuation. Evals: ${A.san} ${evalOf(A)} · ${B.san} ${evalOf(B)}.`
      : `The winner's continuation is copied into the places that played the loser. The losing continuation is discarded — one position, one line.${E.hasEngine() && A.depth ? ` The move you keep is \u{1F512} locked at depth ${A.depth}, so this decision is not re-asked until a deeper or newer search.` : ''}`));
}

// The [%tab ok …] a "keep" writes on the user's own move, or null when there is nothing
// honest to claim. THIS SCREEN IS THE PLACE ONE IS WRITTEN from a comparison (never from a
// list: validating a line without having seen it makes no sense). Here the two lines are on
// screen, both searched, and keeping one is the act of having looked.
//
// ⚠️ The numbers come from the search THIS SCREEN just ran, not from the [%tab e …]
// markers already in the files: an `ok` is a claim that a search happened, and here it happened while the user was watching it. Depth
// and engine travel with it because okStands needs them — a depth-less marker can never
// be overruled by any later search, which is the one direction this must not fail in.
//
// ⚠️ `E.hasEngine()` and not merely "we have a number". The no-engine path fills these
// columns from the eval cache, which on a phone can hold old depth-14 answers — and stamping one of those as a verdict is precisely what the writeOkMarkers
// warning is about. One point of truth, and it is the desktop.
function okQueryFor(cand){
  if(!E.hasEngine() || !cand.analysis || !cand.depth) return null;
  const evalText = E.formatEval(cand.analysis.cp, cand.analysis.mate,
                                cmp.card.fen.split(' ')[1]);
  const engine = E.engineId();
  return { fenKey: cmp.card.key, san: cand.san, engine, depth: cand.depth,
           marker: PW.formatOkMarker(evalText, cand.depth, engine) };
}

async function settleBookmark(how){
  const [A, B] = cmp.cands;
  const deckRec = await store.getDeck(cmp.deckId);
  const evalText = c => c.analysis
    ? E.formatEval(c.analysis.cp, c.analysis.mate, cmp.card.fen.split(' ')[1]) : '';
  try {
    if(how === 'keep'){
      // The user's move stands; the engine's is recorded as considered and rejected.
      // The marker hangs on the user's move at EVERY place — a transposition can give the
      // position more than one recorded answer, and each carries the decision.
      // Lock only: no omission for B; A is locked below.
      const r = { deck: deckRec };
      // ⚠️ Against r.deck, never deckRec. writeOmitMarkers has already written and
      // rebuilt; a second pass over the STALE source text would splice the omission
      // straight back out of the file it just went into.
      //
      // And it is allowed to fail without taking the omission with it, the same rule
      // saveExtension follows: the decision is the thing that was just made, the
      // verdict is a number that can be measured again.
      let validated = 0;
      // The lock IS the decision: if it cannot be written, the bookmark stays.
      const okq = okQueryFor(A);
      const k = okq ? await writeOkMarkers(r.deck, [okq]) : await lockFromFiles(r.deck, cmp.card.key, A.san);
      validated = k.places + k.replaced; r.deck = k.deck;
      if(!validated && !k.kept && !k.already)
        throw new Error(`${A.san} was not found in your files — nothing locked, the bookmark stays.`);
      await unbookmarkQuiet(cmp.bmId);
      if(deck?.id === deckRec.id) refreshSessionMarks(r.deck);
      setMsg($('comparemsg'),
        `✓ ${A.san} stands`
        + (validated ? ` \u2014 \u{1F512} locked${okq ? ' at depth ' + okq.depth : ''}.`
            : okq ? '. Your repertoire already holds a deeper verdict on ' + A.san + '.' : '.'));
    } else {
      const planned = computeReplace(deckRec,
        { fenKey: cmp.card.key, oldSan: A.san, newSan: B.san });
      if(!planned.places)
        throw new Error('The position was not found in the files — nothing to replace.');
      // Take locks the move taken, in the same write.
      const okq = okQueryFor(B) || okFromFiles(deckRec, cmp.card.key, B.san);
      const locked = layerLock(deckRec, planned, okq);
      // ⚠️ No confirm: there is already an Undo button, and a confirm on every one of
      // dozens of bookmarks would be a nuisance.
      // What a confirm would say (places, files, moves discarded) is in the ✓ line instead.
      const updated = await applyPgnEdits(deckRec, planned.fileEdits, verifyParsesEach(deckRec));
      await unbookmarkQuiet(cmp.bmId);
      if(deck?.id === updated.id) refreshSessionMarks(updated);
      offerCompareUndo(`✓ ${B.san} now stands everywhere` +
        (locked ? `, and \u{1F512} locked${okq.depth ? ' at depth ' + okq.depth : ''}.` : '.'));
    }
    refreshTabState();                    // deliberately not awaited
    clear($('compareactions'));
  } catch(e){
    setMsg($('comparemsg'), '⚠️ ' + (e.message || e));
  }
}

// Resolving a file-vs-file split. This validates the winner too: once both options have
// been seen with Stockfish and a choice made, the decision is written, and with the same
// engine and depth it is taken only once.
//
// It passes the same test the bookmark's "keep" does and that is why it qualifies: both
// lines were on the board and both were searched. The question the screen asked is
// different — "my files disagree with each other" rather than "is my move right" — but
// the ACT is the same one, and so is what it is worth recording.
//
// The "only once" part is `okStands`, already: the same engine at the same
// depth leaves the marker alone, a deeper search of it replaces it, and a newer Stockfish
// supersedes at equal depth. The decision is taken once and re-asked only by a stronger
// question.
//
// ⚠️ ONE WRITE, not two — unlike the bookmark path, which offers no undo. This one does,
// and `undoLastPgnOp` walks back exactly ONE operation: a separate validation pass would
// leave Undo restoring the markers and keeping the replacement, which is the worst of both.
// So the `ok` is layered onto the planned texts before a single applyPgnEdits.
async function settleConflict(win, lose){
  const deckRec = await store.getDeck(cmp.deckId);
  const evalText = c => c.analysis
    ? E.formatEval(c.analysis.cp, c.analysis.mate, cmp.card.fen.split(' ')[1]) : '';
  try {
    const planned = computeReplace(deckRec, {
      fenKey: cmp.card.key, oldSan: lose.san, newSan: win.san, contSans: win.cont
    });   // lock only: no omission for the losing reply
    if(!planned.places)
      throw new Error('The position was not found in the files — nothing to patch.');

    // The verdict on the winner, onto the texts the replacement has already produced —
    // and onto the files that were playing the winner all along, which the replacement
    // never touches. A decision is made at a POSITION and propagates to every place it
    // occurs; that rule does not stop at the files that happened to be wrong.
    // Lock only: the move kept is locked even when Stockfish did not choose it.
    const okq = okQueryFor(win) || okFromFiles(deckRec, cmp.card.key, win.san);
    const validated = layerLock(deckRec, planned, okq);

    // ⚠️ No confirm: there is already an Undo button, and a confirm on every one of
    // dozens of bookmarks would be a nuisance.
    // What a confirm would say (places, files, moves discarded) is in the ✓ line instead.
    const updated = await applyPgnEdits(deckRec, planned.fileEdits, verifyParsesEach(deckRec));
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    offerCompareUndo(`✓ ${win.san} now stands everywhere` +
      (win.cont.length ? ', its continuation copied in' : '') +
      (validated ? `, and \u{1F512} locked${okq.depth ? ' at depth ' + okq.depth : ''}.` : '.'));
    refreshTabState();                    // deliberately not awaited
    clear($('compareactions'));
  } catch(e){
    setMsg($('comparemsg'), '⚠️ ' + (e.message || e));
  }
}

// The move a KEEP writes off as considered, or null when there is none.
//
// Two sources, in order. The bookmark's own `suggested` is what the FILES recorded, and it
// wins because a marker already naming that move is the claim being answered. Where the
// files recorded nothing — a line Stockfish agrees with, which is every Winawer-shaped
// bad line — the search this screen just ran is the honest second source: if its best is
// not the user's move, that best is a real alternative and rejecting it is a real decision.
//
// ⚠️ NULL IS A NORMAL ANSWER and every caller must cope. Stockfish's best IS the user's move
// on most of these positions, and there is then nothing to write off at all — the keep
// records a verdict and no omission. Inventing one would put a marker in the files saying
// the user rejected a move nobody offered.
// ⚠️ It reads `rootTop`, captured when the search at the ROOT landed, never `ctx.lines`.
// `lines` is whatever position the board has walked to, and a keep is a verdict on the
// move at the top of the screen — reading the live ranking would write off a move from
// three plies deeper, in the user's files, as the user's decision.
function anaRejected(ctx){
  if(ctx?.bm?.suggested?.san) return ctx.bm.suggested;
  const top = ctx?.rootTop;
  return top && top.san !== ctx.mineSan ? top : null;
}

// What the screen is about, in one line. Two forms, because it also opens at moves
// the files hold no alternative for: there the question is not "which of these two" but
// "is this move right at all", and saying "X vs undefined" would be wrong.
const anaSubtitle = (bm, depth, fen) => BM.isConflict(bm)
  // The heading for the conflict screen — the only line that differs from Analyze.
  ? `Your files split here: ${bm.repertoire.map(r => numberedSan(fen, r.san)).join(' vs ')}`
    + ` — searching at depth ${depth}`
  : bm.suggested
  ? `${numberedSan(fen, bm.repertoire[0].san)} vs ${numberedSan(fen, bm.suggested.san)} at depth ${depth}`
  : `${numberedSan(fen, bm.repertoire[0].san)}`
    + (anaRecordedEval(bm.repertoire[0].eval) ? ` ${minusSign(bm.repertoire[0].eval)}` : '')
    + ` — searching this position at depth ${depth} for anything better`;

// A bookmark's recorded number, or null when it recorded none — a manual bookmark stores
// the placeholder '—', which is a display dash and never a value to write into a file.
const anaRecordedEval = t => (t && t !== '\u2014' ? t : null);

// Seeding the loop at the bookmarked position.
// ================================================================
// Prepared analysis — the Analyze screen's searches, run ahead of time
// ================================================================
// Bookmarks batch-analyzed in advance, as decks are, because live searches at depth 26
// are slow. The desktop runs it (its queue, its engine pool) and keeps the answers; this
// half only knows WHAT to search, because that is this screen's knowledge and must not
// be copied into a second place that drifts from it. The spec: Stockfish's two moves (and
// the user's own when it is not one of them), then about five moves after each option, kept
// with the bookmark, never in the PGNs — the user still has to make the decision.

const analyzeOpenHooks = [];
/** Desktop seam: told whenever the Analyze screen opens on a position, after its search
 *  memory was emptied and before its first search — the moment to prime that memory and
 *  to say on screen that the analysis was prepared. `info` is null on screens with no
 *  bookmark behind them. */
export function onAnalyzeOpen(fn){ analyzeOpenHooks.push(fn); }
// A bookmark stops being new once its screen has been opened.
async function markBookmarkOpened(id){
  const list = await store.getBookmarks();
  const b = list.find(x => x.id === id);
  if(!BM.isNew(b)) return;
  const next = list.map(x => x.id === id ? { ...x, opened: new Date().toISOString() } : x);
  await store.putBookmarks(next, list);
  await exportBookmarks(next);
}

async function runAnalyzeOpenHooks(info){
  if(info?.bmId) markBookmarkOpened(info.bmId).catch(e => console.warn('opened:', e.message || e));
  for(const fn of analyzeOpenHooks){
    try { await fn(info); } catch(e){ console.warn('onAnalyzeOpen:', e.message || e); }
  }
}

/** The position a bookmark's Analyze button opens, and the user's move(s) there — what the
 *  screen is asked about. Null when the card has no Analyze button (analyzeRouteFor). A
 *  bad-line card opens at its FIX point, which may be moves before its own position. */
export function analyzeTargetOf(b, deckRec){
  if(!b || !deckRec || BM.isPgnError(b)) return null;      // a file, not a position
  // An Unfinished line or a New line: what is prepared is the walk the screen's "Get best
  // until move" makes from the line's last move, Stockfish's best for both sides. Where the user
  // leaves that walk, the screen searches live.
  if(BM.isBranch(b) || BM.isShort(b)){
    const san = BM.isShort(b) ? b.repertoire?.[0]?.san : b.suggested?.san;
    return b.fen && san ? { bmId: b.id, fenKey: b.fenKey, fen: b.fen, color: deckRec.color,
                            mineSans: [san], line: true,
                            ...(b.extend?.until ? { until: b.extend.until } : {}) } : null;
  }
  if(BM.isConflict(b)){
    const card = deckRec.cards.find(c => c.key === b.fenKey);
    if(!card || card.expected.length < 2) return null;
    return { bmId: b.id, fenKey: card.key, fen: card.fen, color: deckRec.color,
             mineSans: card.expected.map(e => e.san) };
  }
  // Long lines and Smart Trim: what is prepared is the Trim screen's line, one
  // position at a time (prepareTrimLines), asked about the bookmark's own position.
  if(BM.isLong(b) || BM.isWon(b) || BM.isTrim(b))
    return b.fen ? { bmId: b.id, fenKey: b.fenKey, fen: b.fen, color: deckRec.color,
                     mineSans: [b.repertoire?.[0]?.san].filter(Boolean), trim: true } : null;
  // A side line is asked with BOTH moves, exactly as renderAnalyzeSideline opens it.
  // ⚠️ Through the path below it would be prepared for the main move
  // alone: the screen's [main, side] would never match the record, so every side line
  // would search live while the dialog and the card count them as analyzed.
  if(BM.isSideline(b)){
    const side = BM.suggestedSan(b);
    const card = deckRec.cards.find(c => c.key === b.fenKey);
    if(!side || !card || !card.expected.length || !(card.refs || []).includes(side)) return null;
    return { bmId: b.id, fenKey: card.key, fen: card.fen, color: deckRec.color,
             mineSans: [card.expected[0].san, side] };
  }
  const repair = BM.isWeak(b) ? weakRepair(b, deckRec) : null;
  const ar = analyzeRouteFor(b, repair);
  if(!ar) return null;
  const fix = ar.route.fix;
  const fenKey = fix ? fix.fenKey : b.fenKey;
  const san = fix ? fix.san : b.repertoire?.[0]?.san;
  const card = deckRec.cards.find(c => c.key === fenKey);
  if(!card || !san || (fix && !card.expected.some(e => e.san === san))) return null;
  return { bmId: b.id, fenKey, fen: card.fen, color: deckRec.color, mineSans: [san] };
}

/** The bookmarks in the order the list shows them (its sort), one deck's or all. */
export async function bookmarksInOrder(scope = null){
  const list = await store.getBookmarks();
  const byId = new Map(list.map(b => [b.id, b]));
  return bookmarkOrder(list, scope, { all: true }).map(id => byId.get(id)).filter(Boolean);
}

// A Better move card whose question is gone, closed automatically: found by a shallower
// search, and a full-depth one now ranks the USER's move first.
// The desktop's "Analyze bookmarks" calls this with the root's best move; the card goes, as a
// Delete would, and a later analysis that disagrees again simply finds it again.
export async function closeIfResolved(b, bestUci){
  if(!b || BM.kindOf(b) !== 'engine' || (b.repertoire || []).length !== 1 || !bestUci) return false;
  let uci = null;
  try { const m = new Chess(b.fen).move(b.repertoire[0].san); uci = m.from + m.to + (m.promotion || ''); }
  catch { return false; }
  if(uci !== bestUci) return false;
  await unbookmarkQuiet(b.id);
  return true;
}

// "Analyze bookmarks": the questions the bookmark's screen asks, asked ahead of time. The walk
// itself is PURE (prepwalk.js › prepareWalk, which carries the "mirrors the screen,
// search for search" rule): the desktop's server runner walks with the same code. What it needs
// from the deck and the settings is `walkEnv`.
export function walkEnv(target, deckRec, { movesAfter = null } = {}){
  const byKey = new Map((deckRec?.cards || []).map(c => [c.key, c]));
  return { mineAt: key => byKey.get(key)?.expected?.[0]?.san || null,
           approved: lineApproved(deckRec, target.fenKey),
           anaMin: anaMin(), anaPlus: anaPlus(), rankK: E.rankK, movesAfter };
}

export async function prepareAnalyzeLines(target, deckRec, search, { movesAfter = null } = {}){
  if(target.trim) return prepareTrimLines(target, deckRec, search);
  return prepareWalk({ ...target, keepEnds: keepEndsOf(target, deckRec) },
                     walkEnv(target, deckRec, { movesAfter }), search);
}

/** Where the user's own move's line ends early, for each of the user's moves the bookmark asks
 *  about: the Short line screen a Keep jumps to (keepThenExtend), prepared with the rest. */
export function keepEndsOf(target, deckRec){
  if(!target || target.line || target.trim || !deckRec) return [];
  const out = [];
  for(const san of target.mineSans || []){
    const e = shortEndAfter(deckRec, target.fenKey, san);
    if(!e?.path || out.some(x => x.path.join(' ') === e.path.join(' '))) continue;
    out.push({ path: e.path });
  }
  return out;
}

async function renderAnalyze(r){
  const stored = (await store.getBookmarks()).find(b => b.id === r.id);
  const deckRec = stored && await store.getDeck(stored.deckId);
  // A line that goes badly, analyzed at its fix point: the same screen, asked
  // about the earlier move the card pointed at. `repairOf` is what the keep branch reads
  // to leave the bookmark standing — keeping the move settles THAT move, and the card then
  // points at the next place the line can be fixed, if there is one.
  // ⚠️⚠️ `suggested` MAY BE NULL HERE, and that is the point: the user must be able to pick
  // a move and say "this is the one to edit" or "I validate this move, don't ask again".
  // 📌 No recorded alternative is needed (on a line Stockfish AGREES with there is none):
  // this screen SEARCHES. `askAnalyzePicks` runs MultiPV at
  // full depth on the position and puts the engine's best, its second and the user's own move on
  // the board. A recorded alternative is only a headline; the search is the content.
  const bm = stored && r.fix
    ? { ...stored, fenKey: r.fix.fenKey, kind: 'engine', repairOf: stored.id,
        repertoire: [{ san: r.fix.san, eval: r.fix.eval }],
        suggested: r.fix.bestSan ? { san: r.fix.bestSan, eval: r.fix.bestEval } : null }
    : stored;
  const card = deckRec?.cards.find(c => c.key === bm.fenKey);
  // A route can outlive the list it came from. ⚠️ The `!bm.suggested` bail applies
  // only WITHOUT a fix point: a manual or weak bookmark opened at its own position still
  // has no question for this screen to put, while one opened at a named move always does.
  // A MANUAL bookmark is let through: its question is the worst point's —
  // "is this move right at all" — and the search supplies the alternative.
  if(!bm || !deckRec || !card || (!r.fix && !bm.suggested && !BM.isManual(bm) && !BM.isCapped(bm) && !BM.isLong(bm))
     || (r.fix && !card.expected.some(e => e.san === r.fix.san))){
    await go({ screen: 'bookmarks', id: r.scope || undefined }, true); return;
  }
  cmp = { kind: 'bookmark', bmId: bm.id, deckId: deckRec.id, card,
          scope: r.scope || null,
          order: bookmarkOrder(await store.getBookmarks(), r.scope || null) };
  E.forgetSearches();               // a new analysis searches afresh — see engine.js
  // …unless the desktop prepared it: its answers go back in here, before the first
  // search, under the screen's own keys. `stored.id` — a bad line's fix point is analyzed
  // under the bookmark it belongs to.
  await runAnalyzeOpenHooks({ bmId: stored.id, fenKey: card.key, fen: card.fen,
                              color: deckRec.color, mineSans: [bm.repertoire[0].san] });
  anaCtx = { bm, deckRec, card, color: deckRec.color, baseFen: card.fen,
             chess: new Chess(card.fen), added: [], lines: [],
             mineSan: bm.repertoire[0].san, chosen: null, keep: false, view: 0 };

  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = anaSubtitle(bm, E.compareDepth(), card.fen);
  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  $('comparemsg').textContent = '';
  drawAnalyze();
  // A card picked at an earlier move: picked here, as if on this screen.
  const pick = pendingPick;
  pendingPick = null;
  if(pick && pick.bmId === stored.id && pick.fenKey === card.key){
    const ctx = anaCtx;
    ctx.fromEarlier = true;             // Cancel goes back to the screen it was picked on
    if(pick.ask) ctx.askNext = true;
    if(!pick.lines?.length) return void anaChooseAt(ctx, 0, pick.uci);
    ctx.lines = pick.lines;
    anaRootFrom(ctx, card.fen, pick.lines);
    const san = sanOf(card.fen, pick.uci);
    if(!san) return void advanceAnalyze();
    return pickAnalyze({ san, uci: pick.uci, kind: anaKindOf(ctx, san), isMine: false });
  }
  void advanceAnalyze();
}

// ---- "your files disagree", on the Analyze screen ----
// The same loop with BOTH of the user's replies at the root (`mineSans`). Picking one of them
// keeps it everywhere and replaces the other, carrying the kept move's own continuation,
// and LOCKS it only when it is Stockfish's own
// choice: neither of two moves should be locked when Stockfish recommends a third. Picking
// Stockfish's move replaces BOTH and builds the line below it, exactly as Analyze's "Finish
// the line" does.
async function renderAnalyzeConflict(r){
  const deckRec = await store.getDeck(r.deckId);
  const card = deckRec?.cards.find(c => c.key === r.fenKey);
  if(!deckRec || !card || card.expected.length < 2){
    await go(deckRec ? { screen: 'deck', id: deckRec.id } : { screen: 'home' }, true); return;
  }
  const sans = card.expected.map(e => e.san);
  const bm = { id: r.bmId || null, deckId: deckRec.id, opening: deckRec.opening,
               color: deckRec.color, fenKey: card.key, fen: card.fen, kind: 'conflict',
               repertoire: sans.map(san => ({ san, eval: null })), suggested: null };
  cmp = { kind: 'bookmark', bmId: r.bmId || null, deckId: deckRec.id, card,
          scope: r.scope || null, from: r.from || null,
          order: r.bmId || r.from ? bookmarkOrder(await store.getBookmarks(), r.scope || null) : null };
  E.forgetSearches();               // a new analysis searches afresh — see engine.js
  await runAnalyzeOpenHooks(r.bmId ? { bmId: r.bmId, fenKey: card.key, fen: card.fen,
                                       color: deckRec.color, mineSans: sans } : null);
  anaCtx = { bm, deckRec, card, color: deckRec.color, baseFen: card.fen,
             chess: new Chess(card.fen), added: [], lines: [], conflict: true,
             mineSan: sans[0], mineSans: sans, rootMineEvals: {}, mineMeasures: {},
             chosen: null, keep: false, view: 0 };
  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = anaSubtitle(bm, E.compareDepth(), card.fen);
  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  $('comparemsg').textContent = '';
  drawAnalyze();
  void advanceAnalyze();
}

// ---------------------------------------------------------------
// Side lines
// ---------------------------------------------------------------
// A "Side lines" button on the Analysis page creates bookmarks where the user decides to drop
// the side line, keep it as a secondary line, or promote it to the main line (optionally
// dropping the main line or keeping it as a secondary one). When drilling, a position with
// two validated lines accepts both. The decision is made on THIS screen — the conflict screen
// with both moves searched side by side — never from the list.

// "Find two moves": every position of the chosen decks where the files play two moves — side
// lines and files that disagree — as cards again, deleted ones included. What the user DECIDED
// on the Review screen is written in the files (kept as a side line,
// dropped, made the main line, one move kept everywhere), so it is not found: only the
// undecided come back. Returns { added, already }.
export async function findTwoMoves(deckIds = null, onProgress = null){
  const side = await raiseSideLines(deckIds, onProgress);
  const decks = (await store.listDecks()).filter(d => deckIds ? deckIds.includes(d.id) : !isArchived(d.id));
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const conflicts = conflictBookmarks(list, decks);                  // removals NOT applied: on purpose
  const already = decks.reduce((n, d) => n + (d.cards || []).filter(c => (c.expected || []).length > 1).length, 0)
                  - conflicts.length;
  for(const b of conflicts) list = BM.upsert(list, b);
  if(conflicts.length){
    list = await store.putBookmarks(list, bmBase);   // only this pass's changes, onto the list as it is now
    bookmarkList = list;                                  // drops their removal records too
    await exportBookmarks(list);
  }
  return { added: side.added + conflicts.length, already: side.already + already };
}

/** Bookmark every unmarked variation at the user's own move, in every deck (or one).
 *  Returns { added, already, decks }. */
export async function raiseSideLines(deckIds = null, onProgress = null){
  // Every deck = every deck in use: an archived one is not offered.
  const decks = (await store.listDecks()).filter(d => deckIds ? deckIds.includes(d.id) : !isArchived(d.id));
  let done = 0;
  onProgress?.({ done, total: decks.length, found: 0 });
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const have = new Set(list.map(b => b.id));
  const when = new Date().toISOString();
  let added = 0, already = 0;
  for(const d of decks){
    for(const card of d.cards || [])
      for(const san of card.refs || []){
        const main = card.expected.map(e => e.san);
        const id = BM.sidelineId(d.id, card.key, main, san);
        if(have.has(id)){ already++; continue; }
        const bm = BM.makeBookmark({ deck: d, card, kind: 'sideline',
          repertoire: main.map(x => ({ san: x, eval: null })), suggested: { san, eval: '' },
          places: placesFor(d, card.key, [san]), when });
        bm.id = id;
        list = BM.upsert(list, bm);
        have.add(id);
        added++;
      }
    // A progress bar shows that Tabiya is searching.
    onProgress?.({ done: ++done, total: decks.length, found: added + already, deck: d.opening });
    await yieldToUI();
  }
  if(added){
    list = await store.putBookmarks(list, bmBase);   // only this pass's changes, onto the list as it is now
    bookmarkList = list;
    await exportBookmarks(list);
  }
  return { added, already, decks: decks.length };
}

// A new line from Explore: the bookmarked move on the board, and the screen's usual loop from
// there. Nothing to replace, so it has one way to finish.
async function renderAnalyzeBranch(r){
  const bm = (await store.getBookmarks()).find(b => b.id === r.id);
  const deckRec = bm && await store.getDeck(bm.deckId);
  if(!bm || !deckRec){ await go({ screen: 'bookmarks', id: r.scope || undefined }, true); return; }
  cmp = { kind: 'bookmark', bmId: bm.id, deckId: deckRec.id, card: { key: bm.fenKey, fen: bm.fen, expected: [] },
          scope: r.scope || null, order: bookmarkOrder(await store.getBookmarks(), r.scope || null) };
  if(Date.now() < carrySearchesUntil) carrySearchesUntil = 0;
  else E.forgetSearches();
  const chess = new Chess(bm.fen);
  const short = BM.isShort(bm), startSan = short ? bm.repertoire[0].san : bm.suggested.san;
  // Prepared ahead on the desktop: its searches go back in before the first one.
  await runAnalyzeOpenHooks({ bmId: bm.id, fenKey: bm.fenKey, fen: bm.fen, color: deckRec.color,
                              mineSans: [startSan] });
  const uci = (m => m.from + m.to + (m.promotion || ''))(new Chess(bm.fen).move(startSan));
  anaCtx = { bm, deckRec, card: cmp.card, color: deckRec.color, baseFen: bm.fen, chess, added: [], lines: [],
             branch: true, short, mineSan: null, rootMineEvals: {}, mineMeasures: {},
             chosen: { san: startSan, uci, kind: 'second' }, keep: false, view: 0 };
  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = bm.extend?.until
    ? `Extend the line to move ${bm.extend.until}, after ${numberedSan(bm.fen, startSan)}`
    : `${short ? 'Continue the line after' : 'New line:'} ${numberedSan(bm.fen, startSan)}`;
  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  $('comparemsg').textContent = '';
  playAnalyzeMove(uci);
  if(pendingAnaNote){ setMsg($('comparemsg'), pendingAnaNote); pendingAnaNote = null; }
}

async function settleBranch(ctx){
  const { deckRec, bm } = ctx, sans = ctx.added.map(m => m.san);
  const join = anaJoin(ctx);
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  PF.setLastOp(null);
  try {
    let updated;
    if(ctx.short){
      // Every place where the line stops gets the same moves, and the stub marker comes down.
      const w = await writeStubContinuation({ deckId: deckRec.id, fenKey: bm.fenKey, san: sans[0] }, sans.slice(1));
      if(!w.files) throw new Error('This line goes on already \u2014 nothing written.');
      updated = w.deck;
    } else {
      const src = (deckRec.sources || []).find(s => PW.addLineEdits(s.text, { fenKey: bm.fenKey, sans }).at);
      if(!src) throw new Error('No file reaches this position any more \u2014 nothing written.');
      const newText = PW.applyEdits(src.text, PW.addLineEdits(src.text, { fenKey: bm.fenKey, sans }).edits);
      updated = await applyPgnEdits(deckRec, [{ rel: src.path, newText }], verifyParsesEach(deckRec));
    }
    const lineOp = PF.lastOp;
    if(recordEvals && E.hasEngine()){
      const engine = E.engineId(), depth = E.compareDepth();
      const queries = ctx.added.filter(m => m.mine && m.evalText).map(m => ({
        fenKey: posKey(m.fenBefore), san: m.san, depth, engine,
        marker: PW.formatEvalMarker(m.evalText, depth, engine, m.best) }));
      if(queries.length){
        try { await writeEvalMarkers(updated, queries); }
        catch(e){ console.warn('branch: eval markers not written:', e.message || e); }
        foldLastOp(lineOp);
      }
    }
    await unbookmarkQuiet(bm.id);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    // No count (files and counts are not for the user): where it stands.
    const lastMv = ctx.added.at(-1);
    offerCompareUndo({ head: '\u2713 The line is saved',   // moves, not files
                       items: [join ? 'Your repertoire goes on from its last move'
                               : `Up to ${numberedSan(lastMv.fenBefore, lastMv.san)}`] }, bm);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// "✓ The line ends here" on a Short-line card: [%tab end] on every place the line stops
// on this move, then the card goes. Undo takes the marker out and puts the card back.
export async function endShortLine(deckId, fenKey, san){
  const target = await store.getDeck(deckId);
  if(!target) throw new Error('That deck is not loaded any more.');
  if(isArchived(deckId)) throw new Error('This deck is archived (read-only).');
  const fileEdits = [];
  let places = 0, already = 0;
  for(const src of target.sources || []){
    const r = PW.endMarkEdits(src.text, { fenKey, san });
    already += r.already;
    if(!r.edits.length) continue;
    places += r.places;
    fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
  }
  const deck = fileEdits.length ? await applyPgnEdits(target, fileEdits, verifyParsesEach(target)) : target;
  return { places, already, files: fileEdits.length, deck };
}

async function settleShortEnd(ctx){
  const { deckRec, bm } = ctx, san = bm.repertoire[0].san;
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  PF.setLastOp(null);
  try {
    const w = await endShortLine(deckRec.id, bm.fenKey, san);
    if(!w.places && !w.already) throw new Error('This line goes on already \u2014 nothing written.');
    await unbookmarkQuiet(bm.id);
    if(deck?.id === w.deck.id) refreshSessionMarks(w.deck);
    offerCompareUndo({ head: `\u2713 The line ends on ${numberedSan(bm.fen, san)}`,
                       items: ['A deck run will not bookmark it again'] }, bm);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// The Analyze screen at a position, with no bookmark behind it: Explore's button, and a Smart
// Trim card, whose own question is the opponent's move (any action on any position, whatever
// the type of bookmark). Two of the user's moves here open as Two moves.
function positionRoute(deckRec, fenKey, from = null, scope = null){
  const card = deckRec.cards.find(c => c.key === fenKey);
  const extra = { ...(from ? { from } : {}), ...(scope ? { scope } : {}) };
  if(card?.expected.length > 1) return { screen: 'compare', kind: 'conflict', deckId: deckRec.id, fenKey, ...extra };
  if(card?.refs?.length) return { screen: 'compare', kind: 'sideline', deckId: deckRec.id, fenKey, side: card.refs[0], ...extra };
  return { screen: 'compare', kind: 'position', deckId: deckRec.id, fenKey, ...extra };
}

async function renderAnalyzePosition(r){
  const deckRec = await store.getDeck(r.deckId);
  const card = deckRec?.cards.find(c => c.key === r.fenKey);
  if(!deckRec || !card?.expected.length){
    await go(deckRec ? { screen: 'bookmarks', id: r.scope || undefined } : { screen: 'home' }, true); return;
  }
  const san = card.expected[0].san;
  const bm = { id: null, deckId: deckRec.id, opening: deckRec.opening, color: deckRec.color,
               fenKey: card.key, fen: card.fen, kind: 'manual', repertoire: [{ san, eval: null }], suggested: null };
  cmp = { kind: 'bookmark', bmId: null, deckId: deckRec.id, card, scope: r.scope || null, from: r.from || null,
          order: r.from ? bookmarkOrder(await store.getBookmarks(), r.scope || null) : null };
  E.forgetSearches();
  await runAnalyzeOpenHooks(null);
  anaCtx = { bm, deckRec, card, color: deckRec.color, baseFen: card.fen, chess: new Chess(card.fen), added: [],
             lines: [], mineSan: san, rootMineEvals: {}, mineMeasures: {}, chosen: null, keep: false, view: 0 };
  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = anaSubtitle(bm, E.compareDepth(), card.fen);
  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  $('comparemsg').textContent = '';
  drawAnalyze();
  void advanceAnalyze();
}

// The left sidebar's way on, on any Analyze or Trim screen: the bookmark this came from.
// The same block on both (all bookmarks share the same features and design), in two parts,
// the information and type of error at the top, Next and Delete at the bottom: `box` says
// what it is (type, what is wrong, its files), `acts` holds the buttons.
// Every await comes FIRST, then the block is drawn in one synchronous go, and only by the
// latest call for this box (the Analyze screen redraws it several times in a row; with awaits between clear() and append() the calls interleaved and the
// summary and buttons came out five times over).
const navDraws = new WeakMap();
async function drawBookmarkNav(box, id, { acts, scope = null, order = null, msgId, isCurrent, screen, ctx = null }){
  const ticket = {};
  navDraws.set(box, ticket);
  const mine = () => navDraws.get(box) === ticket && isCurrent();
  // ⚠️ Not cleared before the awaits: the buttons would blink out for a moment on every
  // redraw. The old block stays until the new one is ready, or until there is none to draw.
  const none = () => { clear(box); if(acts) clear(acts); };
  if(!id){ none(); return; }
  const list = await store.getBookmarks();
  const stored = list.find(b => b.id === id);
  if(!mine()) return;
  if(!stored){ none(); return; }
  const deckRec = await store.getDeck(stored.deckId);
  if(!mine()) return;
  const listRoute = { screen: 'bookmarks', id: scope || undefined };
  const findNext = async () => nextBookmarkRoute(order || bookmarkOrder(await store.getBookmarks(), scope), id, scope, null);
  // Next only when the list (as filtered) has one; else the way back to it.
  const first = await findNext();
  if(!mine()) return;
  clear(box);
  // The deck and its side first (in the breadcrumb alone it is hard to find). Desktop only: the phone's title says it.
  if(deckRec){
    const deck = box.appendChild(el('div', 'navdeck'));
    deck.appendChild(el('span', 'navicon')).appendChild(el('span', 'navside' + (deckRec.color === 'b' ? ' black' : '')));
    deck.appendChild(document.createTextNode(`${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`));
  }
  const kind = BM.kindOf(stored);
  // The emoji in the same fixed column as the circle above, so the two line up.
  const kindRow = box.appendChild(el('div', 'navkind'));
  kindRow.appendChild(el('span', 'navicon')).innerHTML = BM.KIND_ICON[kind] || '';
  kindRow.appendChild(document.createTextNode(BM.kindName(kind)));
  if(acts) clear(acts);
  const versus = ['engine', 'played'].includes(kind) && navVersus(stored);
  // Better move / Same score: the two moves and the gap, colored as under the board, in place
  // of a sentence (such as "No loss — Stockfish just chooses differently").
  if(versus) box.appendChild(versus);
  // Two moves cards: the badge alone (the two moves under the board say the rest).
  else if(!BM.isConflict(stored) && !BM.isSideline(stored)){
    const say = bookmarkSummary(stored, deckRec);
    const div = el('div', 'navsay', say.charAt(0).toUpperCase() + say.slice(1) + '.');
    // Where the line stops in red, the cut point in green.
    // An Extend the line card says the same, no "Best until move plays it".
    if(BM.isShort(stored) && !stored.stub){
      const num = (n, cls) => el('span', cls, String(n));
      div.replaceChildren('Your line stops at move ', num(shortStopsAt(stored), 'stopat'),
        ', before your cut point at move ', num(shortLineMove() || 15, 'cutat'), '.');
    }
    box.appendChild(div);
  }
  // No file list: not needed here.
  const to = acts || box;
  const add = (text, fn, cls = 'ghost', icon = 'next') => {
    const b = actPill(cls, icon, text);
    b.addEventListener('click', fn);
    to.appendChild(b);
    return b;
  };
  const nextGo = async () => {
    const next = await findNext();
    go(next || listRoute, true);
  };
  // Gray while the bookmark is open (a click skips it); blue once it is decided, pointing
  // where the check after the decision says (bookmarkDone).
  if(first){
    const nb = add('Next bookmark', () => nb._route ? go(nb._route, true) : nextGo());
    nb.classList.add('navnext');
    nb.appendChild(nb.firstChild);          // the chevron after the label
  } else add('Back to bookmarks', () => go(listRoute, true), 'ghost', 'back').classList.add('navback');
  // Only Next and Delete here: analyzing the next moves is offered only once the user has made
  // a choice. One decision per page: the buttons under the board; a Keep that leaves the
  // line short goes on to its end by itself (keepThenExtend). Two moves cards too.
  add('Delete bookmark', async () => { await unbookmarkQuiet(id); await nextGo(); }, 'danger navdel', 'trash');
  const st = ctx && navDone.get(ctx);
  if(st && acts) applyNavDone(acts, st);
}
// "18.Qe2 vs 18.Bg2 — 0.02 difference": the bookmark's question in the sidebar, colored
// as the cards under the board. ⚠️ FROM THE CARDS, NOT THE BOOKMARK (otherwise a "no loss"
// card would have no number, and a card found at an older depth would say 4…Nh6 is better where the
// current depth-26 search has the user's 4…d5 first): the stored pair is only the stand-in until this
// screen's own search lands at the root; syncNavVersus then writes what the cards say and keeps it
// while moves are played further on.
function navVersus(b){
  const vs = cmp?.bmId === b.id && anaCtx?.rootVs;
  if(vs) return navVersusRow(b.fen, vs);
  const mine = b.repertoire?.[0], other = b.suggested;
  if(!mine?.san || !other?.san || mine.san === other.san) return null;
  return navVersusRow(b.fen, { mine: { san: mine.san, kind: 'mine' }, other: { san: other.san, kind: 'best' }, gap: null });
}
function navVersusRow(fen, vs){
  const row = el('div', 'navsay navvs');
  row.appendChild(el('span', 'vs-' + vs.mine.kind, numberedSan(fen, vs.mine.san)));
  row.appendChild(document.createTextNode(' vs '));
  row.appendChild(el('span', 'vs-' + vs.other.kind, numberedSan(fen, vs.other.san)));
  // (−0.10): the user's move against the other, from the USER's side — minus when it is worse.
  if(vs.gap !== null){
    const g = Math.round(vs.gap * 100);
    row.appendChild(el('span', 'vs-gap', g ? ` (${g > 0 ? '+' : '\u2212'}${(Math.abs(g) / 100).toFixed(2)})` : ' (=)'));
  }
  return row;
}
// The root's two cards → ctx.rootVs, and the sidebar's row redrawn. The user's move, and beside
// it Stockfish's choice — or, when the user's move IS that choice, the runner-up.
function syncNavVersus(ctx){
  if(!ctx?.cands || ctx.added.length || ctx.mineSans || ctx.chess.fen() !== ctx.baseFen) return;
  const mine = ctx.cands.find(c => c.isMine);
  const other = mine && (ctx.cands.find(c => !c.isMine && c.kind === 'best')
                      || ctx.cands.find(c => !c.isMine));
  if(!mine || !other) return;
  const num = c => c.ln2 || c.ln || c.measured?.played || null;
  const a = num(mine), o = num(other);
  const plain = s => s && !(s.mate != null && s.mate !== 0) && typeof s.cp === 'number';
  // Both side-to-move numbers at the user's own move, so a.cp − o.cp is from the user's side.
  const gap = plain(a) && plain(o) ? (a.cp - o.cp) / 100 : null;
  ctx.rootVs = { mine: { san: mine.san, kind: mine.kind }, other: { san: other.san, kind: other.kind }, gap };
  const old = $('comparenav')?.querySelector('.navvs');
  if(old && anaCtx === ctx) old.replaceWith(navVersusRow(ctx.baseFen, ctx.rootVs));
  // The user's move is Stockfish's choice at this screen's depth: a Better move card has nothing
  // left to fix, so it closes here too, and the sidebar says so in place of Delete.
  if(mine.kind === 'best' && cmp?.bmId && !ctx.resolveAsked){
    ctx.resolveAsked = true;
    (async () => {
      const b = (await store.getBookmarks()).find(x => x.id === cmp.bmId);
      if(!b || anaCtx !== ctx || !(await closeIfResolved(b, mine.uci))) return;
      // The user sees what happened and can overrule it or move on: the note says why, Undo
      // puts the card back (then the user decides with the screen's own buttons), and
      // Next bookmark turns blue as after any decision.
      const say = el('div', 'navsay navclosed',
        `\u2713 Closed: at depth ${E.compareDepth()}, your move ${numberedSan(b.fen, mine.san)} is now Stockfish\u2019s choice.`);
      const un = actPill('sm undo small', 'undo', 'Undo');
      say.appendChild(document.createTextNode(' '));
      say.appendChild(un);
      $('comparenav')?.appendChild(say);
      const acts = $('comparenavacts');
      const del = acts?.querySelector('.danger');
      if(del) del.hidden = true;
      if(cmp?.order) bookmarkDone(acts, nextBookmarkRoute(cmp.order, b.id, cmp.scope,
        { deckId: ctx.deckRec.id, fenKey: ctx.card.key }), ctx);
      un.addEventListener('click', async () => {
        un.disabled = true;
        bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, { ...b, restored: new Date().toISOString() }));
        await exportBookmarks(bookmarkList);
        say.replaceChildren('\u21ba The bookmark is back: decide it here, or leave it for later.');
        if(del) del.hidden = false;
        bookmarkUndone(acts, ctx);
      });
    })().catch(() => {});
  }
}
function drawAnalyzeNav(ctx){
  return drawBookmarkNav($('comparenav'), cmp?.bmId || cmp?.from,
    { acts: $('comparenavacts'), scope: cmp?.scope, order: cmp?.order, msgId: 'comparemsg', isCurrent: () => anaCtx === ctx, screen: 'compare', ctx });
}
function drawTrimNav(ctx){
  return drawBookmarkNav($('trimnav'), ctx.b.id,
    { acts: $('trimnavacts'), scope: ctx.scope, order: ctx.order, msgId: 'trimmsg', isCurrent: () => trimCtx === ctx, screen: 'trim' });
}

async function renderAnalyzeSideline(r){
  const deckRec = await store.getDeck(r.deckId);
  const card = deckRec?.cards.find(c => c.key === r.fenKey);
  if(!deckRec || !card || !card.expected.length || !(card.refs || []).includes(r.side)){
    await go(deckRec ? { screen: 'bookmarks', id: deckRec.id } : { screen: 'home' }, true); return;
  }
  const main = card.expected[0].san, sans = [main, r.side];
  const bm = { id: r.bmId || null, deckId: deckRec.id, opening: deckRec.opening,
               color: deckRec.color, fenKey: card.key, fen: card.fen, kind: 'sideline',
               repertoire: [{ san: main, eval: null }], suggested: { san: r.side, eval: '' } };
  cmp = { kind: 'bookmark', bmId: r.bmId || null, deckId: deckRec.id, card,
          scope: r.scope || null, from: r.from || null,
          order: r.bmId || r.from ? bookmarkOrder(await store.getBookmarks(), r.scope || null) : null };
  E.forgetSearches();
  await runAnalyzeOpenHooks(r.bmId ? { bmId: r.bmId, fenKey: card.key, fen: card.fen,
                                       color: deckRec.color, mineSans: sans } : null);
  anaCtx = { bm, deckRec, card, color: deckRec.color, baseFen: card.fen,
             chess: new Chess(card.fen), added: [], lines: [],
             sideline: { main, side: r.side },
             mineSan: main, mineSans: sans, rootMineEvals: {}, mineMeasures: {},
             chosen: null, keep: false, view: 0 };
  $('comparetitle').textContent = `${deckRec.opening} (${COLOR_LABEL[deckRec.color]})`;
  $('comparesub').textContent = `Side line: ${numberedSan(card.fen, r.side)} beside your `
    + `${numberedSan(card.fen, main)} — keep it, drop it, or make it your main line`;
  ensureCompareBoard(deckRec.color === 'w' ? 'white' : 'black');
  $('comparemsg').textContent = '';
  drawAnalyze();
  void advanceAnalyze();
}

// "Two moves here", for a side line and for two lines that disagree: TWO STEPS, so the user
// is not overwhelmed: first which move is the main one (Stockfish's choice first), then
// what happens to the other: a side line (drilled too) or deleted. ❌ No "for reference only"
// (a line is kept or deleted, never kept just for the sake of it), and no 🔒 Lock row.
function drawTwoMovesActions(ctx, box){
  const sans = ctx.mineSans;
  const n = san => numberedSan(ctx.baseFen, san);
  const btn = (text, title, fn, cls = 'ghost', icon = 'check') => {
    const b = actPill(cls, icon, text);
    if(title) b.title = title;
    b.addEventListener('click', fn);
    box.appendChild(b);
    return b;
  };
  const act = ctx.sideline
    ? { both: (a, b) => settleSideline(ctx, a === ctx.sideline.main ? 'keep' : 'promote-keep'),
        only: a => settleSideline(ctx, a === ctx.sideline.main ? 'drop' : 'promote-drop') }
    : { both: (a, b) => settleConflictBoth(ctx, a, b),
        only: a => {
          ctx.keep = true;
          ctx.mineSan = a;
          ctx.chosen = { san: a, uci: anaUciOf(ctx, a), kind: 'mine' };
          return settleAnalyzeConflict(ctx);
        } };
  const main = sans.length === 2 && sans.includes(ctx.twoMain) ? ctx.twoMain : null;
  if(!main){
    // Step 1: the two cards above ARE the choice; no button here.
    box.appendChild(el('div', 'actq center', 'Choose your main move'));
  } else {
    const other = sans.find(x => x !== main);
    box.appendChild(el('div', 'actq', `And what do you want to do with ${n(other)}?`));
    // A main line that stops early goes on to the extending screen after the answer.
    const then = fn => () => void keepThenExtend({ deckRec: ctx.deckRec, fenKey: ctx.card.key, san: main, write: fn });
    btn(`Keep it as a side line`, `Drilled beside ${n(main)}.`, then(() => act.both(main, other)), '');
    btn(`Delete it`, `${n(other)} and its line leave your files.`, then(() => act.only(main)), 'danger', 'trash');
  }
  if(ctx.added.length){
    const undo = actPill('undo', 'undo', 'Undo');
    undo.addEventListener('click', undoAnalyzeMove);
    box.appendChild(undo);
  }
}

// A move on the board that is not the user's yet, written beside the user's move.
async function settleAnalyzeSide(ctx, promote = false){
  const { deckRec, card } = ctx;
  ctx.auto = null;
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  const sans = ctx.added.map(m => m.san), fenKey = card.key;
  const lastMv = ctx.added.at(-1);
  const upTo = () => `Up to ${numberedSan(lastMv.fenBefore, lastMv.san)}`;
  const mains = ctx.mineSans || [ctx.mineSan];
  const bmRecord = cmp.bmId ? (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null : null;
  PF.setLastOp(null);
  try {
    const src = (deckRec.sources || []).find(s => mains.some(m => findMoves(s.text, [{ fenKey, san: m }])[0].length)
      && PW.addLineEdits(s.text, { fenKey, sans }).at === 'variation');
    if(!src) throw new Error('No file plays your move at this position — nothing to add beside it.');
    let text = PW.applyEdits(src.text, PW.addLineEdits(src.text, { fenKey, sans }).edits);
    text = PW.applyEdits(text, PW.sideMarkEdits(text, { fenKey, san: sans[0] }).edits);
    const updated = await applyPgnEdits(deckRec, [{ rel: src.path, newText: text }], verifyParsesEach(deckRec));
    const lineOp = PF.lastOp;
    if(recordEvals && E.hasEngine()){
      const engine = E.engineId(), depth = E.compareDepth();
      const queries = ctx.added.filter(m => m.mine && m.evalText).map(m => ({
        fenKey: posKey(m.fenBefore), san: m.san, depth, engine,
        marker: PW.formatEvalMarker(m.evalText, depth, engine, m.best) }));
      if(queries.length){
        try { await writeEvalMarkers(updated, queries); }
        catch(e){ console.warn('analyze: eval markers not written:', e.message || e); }
        foldLastOp(lineOp);
      }
    }
    // "Keep it as a side line" answered about the USER's move, so the new one is promoted over
    // it (the old one becomes the side line) and locked, in the same Undo.
    let said = null;
    if(promote){
      const op = PF.lastOp;
      const fresh = await store.getDeck(deckRec.id) || updated;
      const { updated: promoted } = await settleSidelineFiles(fresh, { fenKey, main: ctx.mineSan, side: sans[0], how: 'promote-keep' });
      foldLastOp(op);
      let locked = '';
      try {
        const op2 = PF.lastOp;
        const r = await lockFromFiles(promoted, fenKey, sans[0]);
        foldLastOp(op2);
        locked = '\u{1F512} Locked' + (r.depth ? ` at depth ${r.depth}` : '');
      } catch(e){ console.warn('analyze: lock not written:', e.message || e); }
      const ns = san => numberedSan(ctx.baseFen, san);
      said = { head: `\u2713 ${ns(sans[0])} is your main line now`,
               items: [`${ns(ctx.mineSan)} stays as a side line`,
                       sans.length > 1 && upTo(),     // where it ends, not how many
                       locked] };
    }
    // Two moves still open (a side line, a conflict): that question is not this one.
    if(cmp.bmId && !ctx.sideline && !ctx.conflict) await unbookmarkQuiet(cmp.bmId);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    offerCompareUndo(said || {
      head: `\u2713 ${numberedSan(ctx.baseFen, sans[0])} is a side line now`,
      items: [`Drilled beside ${ctx.sideline?.main || mains.join(' and ')}`,
              sans.length > 1 && upTo()] }, bmRecord);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// Two moves in two lines, both kept: each file that plays `side` here gets `main` beside it,
// with main's continuation, main first and `side` marked. A side mark means nothing on a
// lone main-line move, which is why `main` has to be written into those files.
async function settleConflictBoth(ctx, main, side){
  const { deckRec, card } = ctx, fenKey = card.key;
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  const bmRecord = cmp.bmId ? (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null : null;
  const has = (text, san) => findMoves(text, [{ fenKey, san }])[0].length > 0;
  PF.setLastOp(null);
  try {
    const home = (deckRec.sources || []).find(s => has(s.text, main));
    const cont = home ? PW.continuationAfter(home.text, fenKey, main) : [];
    const fileEdits = [];
    for(const src of deckRec.sources || []){
      if(!has(src.text, side)) continue;
      fileEdits.push({ rel: src.path, newText: PW.keepBothText(src.text, { fenKey, main, side, cont }) });
    }
    if(!fileEdits.length) throw new Error(`${side} was not found at this position \u2014 nothing to write.`);
    let updated = await applyPgnEdits(deckRec, fileEdits, verifyParsesEach(deckRec));
    // The main move locked from the files' number, as every Two moves answer.
    let locked = '';
    try {
      const op = PF.lastOp;
      const r = await lockFromFiles(updated, fenKey, main);
      foldLastOp(op);
      updated = r.deck || updated;
      locked = '\u{1F512} Locked' + (r.depth ? ` at depth ${r.depth}` : '');
    } catch(e){ console.warn('keep both: lock not written:', e.message || e); }
    if(cmp.bmId) await unbookmarkQuiet(cmp.bmId);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    offerCompareUndo({ head: `\u2713 ${numberedSan(ctx.baseFen, main)} is your main line now`,
                       items: [`${numberedSan(ctx.baseFen, side)} stays as a side line`, locked] }, bmRecord);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// The user's own move out of the files, from the Analyze screen; the Trim screen's write. With an
// alternative beside it, that one becomes the main line.
async function deleteAnalyzeMove(ctx){
  const { deckRec, card } = ctx, q = { fenKey: card.key, san: ctx.mineSan };
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  const bmRecord = cmp.bmId ? (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null : null;
  PF.setLastOp(null);
  try {
    let plan = trimPlan(deckRec, PW.deleteMoveEdits, q), promoted = null;
    if(!plan.places && plan.alternatives?.length){
      promoted = plan.alternatives[0];
      plan = trimPlan(deckRec, PW.deletePromotingEdits, { ...q, promote: promoted });
    }
    if(!plan.places) throw new Error(`${ctx.mineSan} could not be deleted from these files.`);
    const updated = await applyPgnEdits(deckRec, plan.fileEdits, verifyParsesEach(deckRec));
    const op = PF.lastOp;
    if(plan.redundant.length){
      const trashed = await trashFiles(updated, plan.redundant.map(rel =>
        ({ rel, text: updated.sources.find(s => s.path === rel)?.text ?? '',
            expect: plan.fileEdits.find(e => e.rel === rel)?.newText })));
      PF.setLastOp(op ? { ...op, trashed } : op);
      await runSync();
    }
    if(cmp.bmId) await unbookmarkQuiet(cmp.bmId);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    offerCompareUndo({
      head: `\u2713 ${numberedSan(ctx.baseFen, ctx.mineSan)} deleted`,
      items: [plan.discarded && 'With the moves after it',
              promoted && `${promoted} is the main line now`] }, bmRecord);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

/** One side-line decision over every file of a deck (the MCP calls this too). */
export async function settleSidelineFiles(deckRec, { fenKey, main, side, how }){
  const fileEdits = [];
  for(const src of deckRec.sources || []){
    const r = PW.sideLineText(src.text, { fenKey, main, side, how });
    if(r.changed) fileEdits.push({ rel: src.path, newText: r.text });
  }
  if(!fileEdits.length) throw new Error(`${side} is not a variation beside ${main} in these files — nothing to write.`);
  PF.setLastOp(null);
  const updated = await applyPgnEdits(deckRec, fileEdits, verifyParsesEach(deckRec));
  if(deck?.id === updated.id) refreshSessionMarks(updated);
  return { updated, files: fileEdits.map(f => f.rel) };
}

const SIDELINE_SAID = {
  keep: (m, s) => `${s} is kept as a side line — drilled beside ${m}`,
  drop: (m, s) => `${s} is dropped`,
  'promote-drop': (m, s) => `${s} is your main line now; ${m} is dropped`,
  'promote-keep': (m, s) => `${s} is your main line now; ${m} stays as a side line`
};

async function settleSideline(ctx, how){
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing…';
  const { main, side } = ctx.sideline;
  const bmRecord = cmp.bmId ? (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null : null;
  try {
    const { updated, files } = await settleSidelineFiles(ctx.deckRec, { fenKey: ctx.card.key, main, side, how });
    // The move chosen as main is locked automatically, from the number the files hold (no
    // search), as the files-disagree answers already did. One Undo takes both back.
    const kept = how.startsWith('promote') ? side : main;
    let locked = '';
    try {
      const op = PF.lastOp;
      const r = await lockFromFiles(updated, ctx.card.key, kept);
      foldLastOp(op);
      ctx.deckRec = r.deck || updated;
      locked = '\u{1F512} Locked' + (r.depth ? ` at depth ${r.depth}` : '');
    } catch(e){ console.warn('side line: lock not written:', e.message || e); }
    if(cmp.bmId) await unbookmarkQuiet(cmp.bmId);
    offerCompareUndo({ head: `\u2713 ${SIDELINE_SAID[how](main, side)}`, items: [locked] }, bmRecord);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '⚠️ ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// computeReplace, several times over, each step on the texts the last one produced.
function computeReplaceChain(deckRec, optsList){
  const texts = new Map((deckRec.sources || []).map(s => [s.path, s.text]));
  let places = 0, discarded = 0;
  for(const opts of optsList){
    const step = computeReplace({ sources: [...texts].map(([path, text]) => ({ path, text })) }, opts);
    for(const fe of step.fileEdits) texts.set(fe.rel, fe.newText);
    places += step.places; discarded += step.discarded;
  }
  const fileEdits = (deckRec.sources || []).filter(s => texts.get(s.path) !== s.text)
    .map(s => ({ rel: s.path, newText: texts.get(s.path) }));
  return { fileEdits, places, discarded };
}

async function settleAnalyzeConflict(ctx){
  const { deckRec, card } = ctx;
  for(const b of $('compareactions').querySelectorAll('button')) b.disabled = true;
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  const depth = E.compareDepth();
  const bmRecord = cmp.bmId ? (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null : null;
  PF.setLastOp(null);
  const markerFor = () => null;     // lock only: the moves dropped are not written down
  try {
    const newSan = ctx.keep ? ctx.mineSan : ctx.chosen.san;
    const losers = ctx.mineSans.filter(x => x !== newSan);
    let contSans;
    if(ctx.keep){
      const src = (deckRec.sources || []).find(s =>
        findMoves(s.text, [{ fenKey: card.key, san: newSan }])[0].length);
      contSans = src ? PW.continuationAfter(src.text, card.key, newSan) : [];
    } else contSans = ctx.added.slice(1).map(m => m.san);
    const markers = losers.map(markerFor);
    const planned = computeReplaceChain(deckRec, losers.map((l, i) =>
      ({ fenKey: card.key, oldSan: l, newSan, marker: markers[i], contSans })));
    if(!planned.places) throw new Error('The position was not found in the files — nothing to patch.');

    // 🔒 Only the move Stockfish itself chose, onto every place it now stands.
    const first = ctx.added[0];
    const okEval = first?.evalText || ctx.rootMineEvals?.[newSan];
    // Lock only: the move kept is locked even when Stockfish did not choose it (then
    // with the files' own eval, no search).
    const okq = (ctx.keep && E.hasEngine() && okEval && ctx.rootTop?.san === newSan
      ? { fenKey: card.key, san: newSan, engine: E.engineId(), depth,
          marker: PW.formatOkMarker(okEval, depth, E.engineId()) } : null)
      || okFromFiles(deckRec, card.key, newSan);
    let validated = 0;
    if(okq){
      for(const src of deckRec.sources || []){
        let fe = planned.fileEdits.find(f => f.rel === src.path);
        const r = PW.okEdits(fe ? fe.newText : src.text, [okq]);
        if(!r.edits.length) continue;
        const text = PW.applyEdits(fe ? fe.newText : src.text, r.edits);
        if(fe) fe.newText = text; else planned.fileEdits.push({ rel: src.path, newText: text });
        validated += r.hits + r.replaced;
      }
    }
    for(const fe of planned.fileEdits)
      fe.mustContain = [...markers, okq?.marker].find(m => m && fe.newText.includes(m));

    // ⚠️ No confirm: there is already an Undo button, and a confirm on every one of
    // dozens of bookmarks would be a nuisance.
    // What a confirm would say (places, files, moves discarded) is in the ✓ line instead.
    const updated = await applyPgnEdits(deckRec, planned.fileEdits, verifyParsesEach(deckRec));
    const lineOp = PF.lastOp;
    if(!ctx.keep && recordEvals && E.hasEngine()){
      const engine = E.engineId();
      const queries = ctx.added.filter(m => m.mine && m.evalText).map(m => ({
        fenKey: posKey(m.fenBefore), san: m.san, depth, engine,
        marker: PW.formatEvalMarker(m.evalText, depth, engine, m.best) }));
      if(queries.length){
        try { await writeEvalMarkers(updated, queries); }
        catch(e){ console.warn('conflict: eval markers not written:', e.message || e); }
        foldLastOp(lineOp);
      }
    }
    if(cmp.bmId) await unbookmarkQuiet(cmp.bmId);
    if(deck?.id === updated.id) refreshSessionMarks(updated);
    // No files, no counts: everything is move-based, so files and counts are not relevant
    // for the user. It stands everywhere.
    offerCompareUndo({
      head: `\u2713 ${numberedSan(ctx.baseFen, newSan)} now stands everywhere`,
      items: [`${losers.join(' and ')} replaced` + (planned.discarded ? `, with the moves after ${losers.length > 1 ? 'them' : 'it'}` : ''),
              validated && (okq?.depth ? `\u{1F512} Locked at depth ${okq.depth}` : '\u{1F512} Locked')] }, bmRecord);
    clear($('compareactions'));
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// "Choose line". One button, and what it writes depends on which line was chosen at the
// root: the choice is made on the board, not on the buttons.
//
// ⚠️ Taking the engine's move writes the WHOLE line built on screen, not a stub: a stub left
// a hole under "Unfinished lines" to fill in a second sitting, right after the search had
// been spent deciding.
// A new line (Short line, Explore's new line) that has walked into a position the repertoire
// already goes on from — a transposition, worth showing. { moves } (full moves still to come
// there), or null. Building on from here would be work already done. Move-based, not
// file-based: no file names, no routes — the next moves simply show (anaAhead).
function anaJoin(ctx, chess = ctx?.chess){
  if(!ctx?.branch || !ctx.added.length) return null;
  try {
    const node = treeFor(ctx.deckRec).nodes.get(posKey(chess.fen()));
    return node?.moves.size ? { moves: Math.max(1, Math.ceil((node.depth || 1) / 2)) } : null;
  } catch { return null; }
}
const joinText = j => `\u21aa Your repertoire goes on from here: ${plural(j.moves, 'more move')}, shown after yours.`;

// Would the line `moves`, standing at `chess`, stop before the move in Settings? { no, n } or null.
function shortStop(ctx, moves, chess){
  const n = shortLineMove(), last = moves.at(-1);
  if(!n || ctx.keep || !last) return null;
  const no = parseInt(last.fenBefore.split(' ')[5], 10) || 0;
  if(no >= n || chess.isGameOver()) return null;
  // Not short when another file carries the line on from where it stops.
  if(anaJoin(ctx, chess)) return null;
  // Already winning where it stops: the user's own last measured move says so.
  const measured = moves.slice(-2).reverse().find(a => a.evalText);
  if(measured && wonAt(measured.evalText, ctx.color, lineChoices().wonLine)) return null;
  return { no, n };
}

// Asked before a line is saved short, on every type of bookmark.
async function endsShortOk(ctx, stop){
  if(!stop) return true;
  return await askShortEnd(stop.n) && anaCtx === ctx;
}
const askShortEnd = n =>
  askConfirm(`This is shorter than your minimum of ${plural(n, 'move')} per line. End anyway?`, { ok: 'Yes', cancel: 'No' });

// A line saved short is short on purpose: write it, then [%tab end] on its last move, one Undo.
// False when the line is not short, and the caller saves it as usual.
function saveShortLine(ctx, save){
  if(ctx.shortOk || ctx.queueUntil || !shortStop(ctx, ctx.added, ctx.chess)) return false;
  void (async () => {
    const deckId = ctx.deckRec.id, last = ctx.added.at(-1);
    ctx.shortOk = true;                 // `save` comes back through here
    try {
      await save();
      const op = PF.lastOp;
      await endShortLine(deckId, posKey(last.fenBefore), last.san);
      foldLastOp(op);
    } catch(e){ setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e)); }
    finally { ctx.shortOk = false; }    // Undo brings this screen back: the next save is marked too
  })();
  return true;
}

// Where the main move's line ends first in the files, when that is before move N of Settings:
// { fenKey, fen, san, no } or null. Skips an end marked [%tab end], one where another file
// carries on (a transposition) and a game that is over, as a deck run's Short lines does.
function shortEndAfter(deckRec, fenKey, main){
  const n = shortLineMove();
  if(!n) return null;
  const walks = (deckRec.sources || []).map(src => PW.lineEnds(src.text));
  const playedOn = new Set(walks.flatMap(w => [...w.playedFrom]));
  let best = null;
  for(const w of walks)
    for(const e of w.ends){
      const no = parseInt(e.fen.split(' ')[5], 10) || 0;
      if(no >= n || e.ended || playedOn.has(e.keyAfter) || (best && best.no <= no)) continue;
      if(endWins(deckRec, e)) continue;                    // already winning
      let through = false, path = null;
      try {
        const c = new Chess();
        for(const [i, san] of e.sans.entries()){
          if(posKey(c.fen()) === fenKey && san === main){ through = true; path = e.sans.slice(i); break; }
          c.move(san);
        }
        if(through && new Chess(e.fenAfter).isGameOver()) through = false;
      } catch { through = false; }
      // `path`: the user's move and the rest of the line to its end (keepEndsOf).
      if(through) best = { fenKey: e.fenKey, fen: e.fen, san: e.san, no, path };
    }
  return best;
}

// After a decision that KEEPS a line (Two moves, Keep on the Analyze screen, Smart Trim's and
// Winning line's Keep): when the line through (fenKey, san) stops before move N of Settings, the
// board goes straight to its last move on the line-extending screen, with the usual extending
// options — no question in between. The write happens first; the end is found before it.
let pendingAnaNote = null;                 // a line for the screen that opens next (renderAnalyzeBranch)
// A Keep that jumps to the end of the user's line opens a new screen on the SAME analysis: the searches
// prepared for the bookmark just settled (its keepEnds walk above all) must not be forgotten there.
let carrySearchesUntil = 0;
async function keepThenExtend({ deckRec, fenKey, san, write, said = '' }){
  const end = shortEndAfter(deckRec, fenKey, san);
  await write();
  if(!end) return;
  const d = await store.getDeck(deckRec.id);
  const e = d && (d.sources || []).flatMap(src => PW.lineEnds(src.text).ends)
    .find(x => x.fenKey === end.fenKey && x.san === end.san && !x.ended);
  if(!e) return;                                     // the write failed, or the line goes on now
  let list = await store.getBookmarks();
  const bmBase = list;   // what this pass started from (store.putBookmarks rebases on it)
  const b = shortBookmark(d, e, new Date().toISOString(), false);
  list = BM.upsert(list, b);
  list = await store.putBookmarks(list, bmBase);   // only this pass's changes, onto the list as it is now
  bookmarkList = list;
  await exportBookmarks(list);
  pendingAnaNote = `${said ? said + ' ' : ''}The line stops at move ${end.no}: continue it, or end it here.`;
  carrySearchesUntil = Date.now() + 10000;   // the same analysis goes on: what it prepared stays
  go({ screen: 'compare', kind: 'branch', id: b.id }, true);
}

async function settleAnalyze(){
  const ctx = anaCtx;
  if(!ctx?.chosen) return;
  if(saveShortLine(ctx, settleAnalyze)) return;
  // Keeping the user's move keeps the line after it: on to its end when it stops early.
  if(ctx.keep && !ctx.shortOk && !ctx.conflict && ctx.mineSan){
    ctx.shortOk = true;
    return keepThenExtend({ deckRec: ctx.deckRec, fenKey: ctx.card.key, san: ctx.mineSan, write: () => settleAnalyze() });
  }
  ctx.auto = null;                    // finishing stops a run of best moves first
  if(ctx.conflict) return settleAnalyzeConflict(ctx);
  if(!ctx.keep && !ctx.branch && ctx.otherFate === 'side') return settleAnalyzeSide(ctx, true);
  if(ctx.branch) return settleBranch(ctx);
  const box = $('compareactions');
  for(const b of box.querySelectorAll('button')) b.disabled = true;
  // ⚠️ Void whatever the engine is doing and take its box down BEFORE writing. Pressing
  // the button mid-search would leave "Stockfish is thinking…" spinning over a line
  // that has already been written, so it would look stuck. Every search checks this
  // token before it touches anything, so the bump is the cancel. The reply being a button
  // makes this rarer; it does not make it impossible.
  anaToken++;
  clear($('comparepicks'));
  $('comparemsg').textContent = 'Writing\u2026';
  const { bm, deckRec, card } = ctx;
  const depth = E.compareDepth();
  // What Undo has to put back besides the files: the bookmark as it is STORED, which for
  // a bad-line card is not `bm` (that one is re-aimed at the fix point).
  const bmRecord = (await store.getBookmarks()).find(b => b.id === cmp.bmId) || null;
  // ⚠️ Cleared so that a write that turns out to touch nothing cannot leave an OLDER
  // operation behind for this screen's Undo to take back.
  PF.setLastOp(null);
  try {
    if(ctx.keep){
      // The user's line stands. The bookmark's other move is written off, and the user's own
      // is validated — this screen is the place that rule was made for.
      // ⚠️ On ctx.keep, never on the pick's COLOR: when the user's move is also the engine's
      // best the button is green and `chosen.kind` reads 'best', which would send a keep down
      // the replace path to swap a move for itself.
      const first = ctx.added[0];
      // Lock only: keeping the user's move LOCKS it, with the
      // screen's search when there is one, else with no search.
      const r = { deck: deckRec, places: 0 };
      const lockOp = PF.lastOp;
      let validated = 0;
      // ⚠️ Against r.deck, never deckRec — the stale-text trap.
      const okq = E.hasEngine() && first?.evalText
        ? { fenKey: card.key, san: ctx.chosen.san, engine: E.engineId(), depth,
            marker: PW.formatOkMarker(first.evalText, depth, E.engineId()) }
        : null;
      if(okq){
        const k = await writeOkMarkers(r.deck, [okq]); validated = k.places + k.replaced; r.deck = k.deck;
        if(!validated && !k.kept)
          throw new Error(`${ctx.chosen.san} was not found in your files — nothing locked, the bookmark stays.`);
        foldLastOp(lockOp);
      } else {
        // The lock is the decision: a failure stops here, before the bookmark goes.
        const k = await lockFromFiles(r.deck, card.key, ctx.chosen.san);
        validated = k.places + k.replaced; r.deck = k.deck;
        if(!validated && !k.already)
          throw new Error(`${ctx.chosen.san} was not found in your files — nothing locked, the bookmark stays.`);
      }
      // A fix point kept is one move settled, not the line: the bad-line bookmark stays and
      // its card moves on to the next fix point — or goes entirely, once the scan
      // sees the verdict covers what is left of the line (acceptedCover).
      if(!bm.repairOf) await unbookmarkQuiet(cmp.bmId);
      if(deck?.id === deckRec.id) refreshSessionMarks(r.deck);
      // ⚠️ Undo here too, as on the replace path.
      const nk = san => numberedSan(ctx.baseFen, san);
      offerCompareUndo({
        head: `\u2713 ${nk(ctx.chosen.san)} stays your move`,
        items: [
          validated && (okq ? `\u{1F512} Locked at depth ${depth}` : '\u{1F512} Locked'),
          bm.repairOf && `Every line under ${nk(ctx.chosen.san)} that stays around this evaluation is `
            + 'settled with it; one that falls further will still be raised'],
        }, bmRecord);
      clear($('compareactions'));
    } else {
      // Lock only: the move chosen is locked below.
      const contSans = ctx.added.slice(1).map(m => m.san);
      const planned = computeReplace(deckRec, {
        fenKey: card.key, oldSan: ctx.mineSan, newSan: ctx.chosen.san, contSans });
      if(!planned.places)
        throw new Error('The position was not found in the files — nothing to replace.');
      // ⚠️ NEVER "discards 0 moves", even when the count is right (the
      // move being replaced has nothing after it): the sentence counts the CONTINUATION
      // only, while the move itself is going too, so a zero reads as a false claim. The ✓
      // line below names a discard only when there is one.
      // ⚠️ No confirm: there is already an Undo button, and a confirm on every one of
      // dozens of bookmarks would be a nuisance.
      // What a confirm would say (places, files, moves discarded) is in the ✓ line instead.
      const updated = await applyPgnEdits(deckRec, planned.fileEdits, verifyParsesEach(deckRec));
      const lineOp = PF.lastOp;
      // The measurements for the user's own plies, onto the moves that now exist. Same shape as
      // saveExtension's, and allowed to fail without undoing the line.
      if(recordEvals && E.hasEngine()){
        const engine = E.engineId();
        const queries = ctx.added.filter(m => m.mine && m.evalText).map(m => ({
          fenKey: posKey(m.fenBefore), san: m.san, depth, engine,
          marker: PW.formatEvalMarker(m.evalText, depth, engine, m.best) }));
        if(queries.length){
          try { await writeEvalMarkers(updated, queries); }
          catch(e){ console.warn('analyze: eval markers not written:', e.message || e); }
          foldLastOp(lineOp);
        }
      }
      // The move chosen is locked (as every decision on this screen).
      let lockedNew = '';
      try {
        const op = PF.lastOp;
        const r = await lockFromFiles(await store.getDeck(deckRec.id) || updated, card.key, ctx.chosen.san);
        foldLastOp(op);
        lockedNew = '\u{1F512} Locked' + (r.depth ? ` at depth ${r.depth}` : '');
      } catch(e){ console.warn('analyze: lock not written:', e.message || e); }
      await unbookmarkQuiet(cmp.bmId);
      if(deck?.id === updated.id) refreshSessionMarks(updated);
      // The summary, structured.
      const nr = san => numberedSan(ctx.baseFen, san);
      offerCompareUndo({
        head: `\u2713 ${nr(ctx.chosen.san)} is your move now`,
        items: [
          `${nr(ctx.mineSan)} deleted` + (planned.discarded ? ', with the moves after it' : ''),
          contSans.length ? `Its line written after ${nr(ctx.chosen.san)}`
                          : `The line ends at ${nr(ctx.chosen.san)}`,
          lockedNew] }, bmRecord);
      clear($('compareactions'));
    }
    anaCtx = null;
    refreshTabState();                    // deliberately not awaited
  } catch(e){
    setMsg($('comparemsg'), '\u26a0\ufe0f ' + (e.message || e));
    for(const b of $('compareactions').querySelectorAll('button')) b.disabled = false;
  }
}

// Dry run of a replacement across every file: what would change, what it destroys.
// The confirm dialog reads from this, so it can never understate the damage.
function computeReplace(deckRec, opts){
  const fileEdits = [];
  let places = 0, discarded = 0;
  for(const src of deckRec.sources || []){
    const r = PW.replaceEdits(src.text, opts);
    if(!r.edits.length) continue;
    fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
    places += r.places.length;
    discarded += r.discarded;
  }
  if(fileEdits.length){
    // EVERY LOCK the deck holds, into every file this write rewrites (a copied continuation
    // keeps its locks too; there are no omissions). A lock is the user's move at a position, so a copied place that plays that move there takes it.
    // Only where the place has no lock yet (`onlyMissing`): a lock already standing is never
    // replaced. The deepest lock the deck holds for that move is the one carried.
    const locks = new Map();
    for(const src of deckRec.sources || [])
      for(const o of PW.collectTab(src.text).oks){
        const k = `${o.fenKey}|${o.san}`, was = locks.get(k);
        if(!was || (o.depth || 0) > (was.depth || 0))
          locks.set(k, { fenKey: o.fenKey, san: o.san, depth: o.depth, onlyMissing: true,
                         marker: PW.formatOkMarker(o.eval, o.depth, o.engine) });
      }
    const lq = [...locks.values()];
    if(lq.length) for(const fe of fileEdits){
      const r = PW.okEdits(fe.newText, lq);
      if(r.edits.length) fe.newText = PW.applyEdits(fe.newText, r.edits);
    }
  }
  return { fileEdits, places, discarded };
}

// The move a replacement puts in, locked: every decision in the tree decides where the
// repertoire goes, so a decision locks the chosen move. Layered onto the planned texts, and onto the files that already played it, so the
// replacement and its lock are ONE write and one Undo. `okq` null → nothing (already locked).
// Returns how many places took the lock.
function layerLock(deckRec, planned, okq){
  if(!okq) return 0;
  let n = 0;
  for(const fe of planned.fileEdits){
    const r = PW.okEdits(fe.newText, [okq]);
    if(!r.edits.length) continue;
    fe.newText = PW.applyEdits(fe.newText, r.edits);
    n += r.hits + r.replaced;
  }
  for(const src of deckRec.sources || []){
    if(planned.fileEdits.some(f => f.rel === src.path)) continue;
    const r = PW.okEdits(src.text, [okq]);
    if(!r.edits.length) continue;
    planned.fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits),
                             mustContain: okq.marker });
    n += r.hits + r.replaced;
  }
  return n;
}

async function unbookmarkQuiet(id){
  bookmarkList = await store.editBookmarks(cur => BM.remove(cur, id));
  await exportBookmarks(bookmarkList);
}

// `restoreBm` is the bookmark the write settled, put back with the files: undoing the
// decision while the question it answered stays gone would be half an undo.
//

// ONE Next bookmark: the sidebar's. A second one under Undo would pop up late — the next route
// waits for the scan after a write — and could only end in "there was none". So: the
// sidebar's button is found when the
// bookmark opens (gray: a click skips it); once the bookmark is decided, a check runs FIRST —
// a decision can settle other bookmarks too (a ✓ Keep clears its sibling cards) — and then the
// button turns blue and takes the focus, so Enter goes on. No next one left: it is grayed out
// and disabled (Enter does nothing). Undo puts it back to gray. "Back to bookmarks", there
// when the list had nothing after this one, just turns blue.
// `ctx` (the screen's own, when it lives on after the decision): a redraw of the sidebar, which
// draws the button gray again, puts the decided state back (applyNavDone).
const navDone = new WeakMap();
function applyNavDone(acts, st){
  const back = acts.querySelector('.navback');
  if(back){ back.classList.remove('ghost'); back.focus(); return; }
  const nb = acts.querySelector('.navnext');
  if(!nb) return;
  if(!st.next){ nb.disabled = true; return; }
  nb._route = st.next;
  nb.classList.remove('ghost');
  nb.focus();
}
function bookmarkDone(acts, pending, ctx = null){
  if(!acts) return;
  const tok = acts._doneTok = {};
  if(acts.querySelector('.navback')){
    if(ctx) navDone.set(ctx, { next: null });
    applyNavDone(acts, { next: null });
    return;
  }
  void pending.then(r => r, () => null).then(next => {
    if(acts._doneTok !== tok) return;
    if(ctx) navDone.set(ctx, { next });
    applyNavDone(acts, { next });
  });
}
function bookmarkUndone(acts, ctx = null){
  if(ctx) navDone.delete(ctx);
  if(!acts) return;
  acts._doneTok = null;
  const b = acts.querySelector('.navnext, .navback');
  if(!b) return;
  b._route = null;
  b.disabled = false;
  b.classList.add('ghost');
}

// ⚠️ A real button on its own line, not the tiny ghost inline with the sentence, so Undo is
// noticeable. ⚠️ But NOT full width: that is huge on the desktop. It sizes to its label,
// in a centered row it shares with "Next bookmark".
// The summary, structured: what a write did, as a heading (the decision), a list (what came with it) and, in gray, where.
function doneSummary({ head, items = [], foot = '' }){
  const box = el('div', 'donesum');
  box.appendChild(elIcons('div', 'ds-head', head));
  const rows = items.filter(Boolean);
  if(rows.length){
    const ul = el('ul', 'ds-list');
    for(const t of rows) ul.appendChild(elIcons('li', null, t));
    box.appendChild(ul);
  }
  if(foot) box.appendChild(elIcons('div', 'ds-foot', foot));
  return box;
}
function offerCompareUndo(msgText, restoreBm = null){
  const msg = $('comparemsg');
  // The line as it stood when it was written — read NOW, before the caller drops anaCtx —
  // so Undo can put it back on the board with its controls (see below).
  const undoCtx = anaCtx;
  startAfterView(undoCtx);           // the board keeps walking once the line is written
  // A write made by "Add to the queue" leaves an Extend the line card behind it.
  const queued = undoCtx?.queueUntil || null;
  if(queued && typeof msgText !== 'string')
    msgText = { ...msgText, items: [...(msgText.items || []),
      `\u23E9 Extend the line to move ${queued}: added to the queue`] };
  if(typeof msgText === 'string') setMsg(msg, msgText);
  else msg.replaceChildren(doneSummary(msgText));
  let queuedId = null;
  if(queued) queueExtendCard(undoCtx).then(id => { queuedId = id; }).catch(e => {
    msg.appendChild(elIcons('p', 'msg center', '\u26a0\ufe0f ' + (e.message || e)));
  });
  const row = el('div', 'afterwrite');
  const un = actPill('undo', 'undo', 'Undo');
  row.appendChild(un);
  // "Next bookmark": loads the next bookmark without going back, in the order selected on the
  // bookmarks list. Bookmark mode only: a conflict has no list to be next in.
  // It is the sidebar's own button, turned blue once the check below has run
  // (bookmarkDone); no second one under Undo.
  if(cmp?.order){
    const { order, bmId, scope } = cmp;
    // The position this write just decided \u2014 read NOW, before the caller drops anaCtx.
    const done = anaCtx ? { deckId: anaCtx.deckRec.id, fenKey: anaCtx.card.key } : null;
    // ⚠️ go(…, true) REPLACES: Back from the next one returns to the LIST, not to a bookmark
    // that was just settled. No next one: the button is grayed out.
    bookmarkDone($('comparenavacts'), nextBookmarkRoute(order, bmId, scope, done), undoCtx);
  }
  un.addEventListener('click', async () => {
    un.disabled = true;
    try {
      const back = await undoLastPgnOp();
      if(back && deck?.id === back.id) refreshSessionMarks(back);
      if(queuedId) await unbookmarkQuiet(queuedId);
      if(undoCtx) undoCtx.queueUntil = null;
      bookmarkUndone($('comparenavacts'), undoCtx);
      let restored = false;
      if(restoreBm && !(await store.getBookmarks()).some(b => b.id === restoreBm.id)){
        // `restored` outranks the removal this device already exported, which is older.
        bookmarkList = await store.editBookmarks(cur => BM.upsert(cur, { ...restoreBm, restored: new Date().toISOString() }));
        await exportBookmarks(bookmarkList);
        restored = true;
      }
      msg.textContent = back ? '↩ Undone — the files are back as they were'
                               + (restored ? ', and the bookmark is back in the list.' : '.')
                      : restored ? '↩ Undone — the bookmark is back in the list.'
                      : 'Nothing to undo.';
      // The line you played comes back with every control. The files are as
      // they were before the write, so the deck record from before it is right again;
      // `back` is the same deck read afresh.
      if((back || restored) && undoCtx && route.screen === 'compare' && !anaCtx){
        if(back && back.id === undoCtx.deckRec.id){
          undoCtx.deckRec = back;
          undoCtx.card = back.cards.find(c => c.key === undoCtx.card.key) || undoCtx.card;
        }
        undoCtx.auto = null;
        undoCtx.replying = null;
        // A keep made with ONE click comes back as the
        // choice it was, the two cards, never as the "Keep X / Take back" step it skipped.
        const backToPick = !!undoCtx.keptAtOnce;
        if(backToPick){
          undoCtx.keptAtOnce = false;
          undoCtx.added = [];
          undoCtx.chess = new Chess(undoCtx.baseFen);
          Object.assign(undoCtx, { chosen: null, keep: false, otherFate: null, shortOk: false,
                                   view: 0, lines: [], cands: null });
        }
        anaCtx = undoCtx;
        drawAnalyze();
        if(backToPick){ anaToken++; void advanceAnalyze(); }
        msg.textContent = '↩ Undone — the files are back as they were'
          + (restored ? ', and the bookmark is back in the list.' : '.')
          + (backToPick ? '' : ' Your line is still on the board.');
      }
      // Undo is spent; the sidebar's Next bookmark is gray again (bookmarkUndone).
      un.remove();
    } catch(e){ setMsg(msg, '⚠️ Undo failed: ' + (e.message || e)); }
  });
  msg.appendChild(row);
}

// Two writes that make ONE decision — the choice, then the measurement or verdict that
// rides on it — have to come back as one. `undoLastPgnOp` walks back exactly the last
// operation, so without this the second write would replace the first as "the last", and Undo
// would take back only the marker, leaving the move or the omission it belonged to in the files.
// `prior` is PF.lastOp as the first write left it; each file keeps its OLDEST text.
function foldLastOp(prior){
  const cur = PF.lastOp;
  if(!prior || cur === prior) return;
  if(!cur){ PF.setLastOp(prior); return; }
  if(cur.deckId !== prior.deckId) return;
  const files = [...prior.files];
  for(const f of cur.files) if(!files.some(p => p.rel === f.rel)) files.push(f);
  PF.setLastOp({ deckId: cur.deckId, files });
}

$('compareback').addEventListener('click', goBack);

// Undo, for the operation that just ran — in memory, this session only, exactly as
// advertised. It goes through applyPgnEdits like any write, so the stored deck
// follows the files here too.
async function undoLastPgnOp(){
  const op = PF.lastOp;
  if(!op) return null;
  const target = await store.getDeck(op.deckId);
  // Nothing can be written back, so the caller must not go on to drop the copies in .trash.
  if(!target && op.trashed?.length)
    throw new Error(`the deck is no longer in your folder. Its files are in ${op.trashed[0].path.split('/').slice(0, 2).join('/')}.`);
  if(!target) return null;
  const fileEdits = op.files.filter(f => f.prevText !== undefined)
                            .map(f => ({ rel: f.rel, newText: f.prevText }));
  const updated = await applyPgnEdits(target, fileEdits, null);
  PF.setLastOp(null);
  await refreshTabState();
  return updated;
}

// The [%tab ok …] marker is never written from the bookmarks LIST (validating a line
// without having seen it makes no sense): it is written by the compare screen's "keep" —
// see okQueryFor — where both lines are on the board, both searched, from that search.
//
// Neither the drill nor the batch run writes one: `ok` comes only from the bookmarks,
// never from the automatic analysis — a batch settling a judgment the user never looked
// at is harmless on an opening still in flux and wrong on one the user knows. The
// judgment is a tap taken in front of the position.

// ---------- the bookmarks screen ----------
// One screen, two scopes. `deckId` narrows it to a single deck — that is what the
// button on the deck screen opens — and without it you get the whole list, which is
// what the home banner opens. Deliberately not a second screen: the cards, the Analyze
// route and the Done button are the same in both, and a copy of them would drift.
//
// ⚠️ The scope is a VIEW, never a data boundary. The repair pass, the store and the
// exported .tabiya/bookmarks.md all still work on the whole list: writing out only the
// French bookmarks would delete every other one from the file.
// ---------- where a line that goes badly can be fixed ----------
//
// The 'weak' card's "the cost is earlier in the line" must show where the line goes wrong,
// so it can be fixed: a bookmark you cannot act on from the app is not helpful. After a deck
// analysis every one of the user's moves on the way carries a [%tab e …] marker, and where
// Stockfish wanted something else the marker names it and its number. So the card walks the
// line back: each of the user's moves with its eval, and "Fix it here" on the one where the
// recorded alternative gains the most.
//
// ⚠️ A move the user has already SETTLED is never the fix point: one validated with
// [%tab ok …], or one whose alternative was omitted with [%tab x …]. Otherwise a King's
// Gambit deck would point every bad line at 2.f4 — correct, and useless to someone who
// has chosen the gambit. Keeping a move on the Analyze screen writes exactly those
// markers, so the next time the list is drawn the card points at the next place.

// Every eval on a move of the user's in one deck, keyed `${fenKey}|${san}`, plus what the
// user has settled. Cached per deck version: the bookmarks screen draws often and the walk is
// one pass over every file.
const deckEvalCache = new Map();          // deckId -> { stamp, index, settled }
function deckEvalIndex(deckRec){
  const stamp = deckRec.updated || '';
  const hit = deckEvalCache.get(deckRec.id);
  if(hit && hit.stamp === stamp) return hit;
  const index = new Map(), settled = new Set();
  for(const src of deckRec.sources || []){
    const tab = tabOf(src);
    for(const k of [...tab.evals, ...tab.oks]){
      if(!k.eval) continue;
      const id = `${k.fenKey}|${k.san}`, prev = index.get(id);
      const deeper = !prev || (k.depth || 0) > (prev.depth || 0);
      const sameButKnows = prev && (k.depth || 0) === (prev.depth || 0) && k.bestKnown && !prev.bestKnown;
      if(deeper || sameButKnows) index.set(id, k);
    }
    for(const k of tab.oks) settled.add(`${k.fenKey}|${k.san}`);
  }
  // What a POSITION is worth: the engine's BEST move there, as the search of that position
  // recorded it — a move's number is the position after it with best play, so this is the
  // opponent's move's own number. ⚠️ Only from a marker that names the best move
  // (bestKnown): the user's own move's number is NOT the position's (one move can change the
  // whole eval, which would mislead); without it, no number.
  const pos = new Map();
  for(const k of index.values()){
    if(!k.bestKnown || !k.bestEval) continue;
    const ev = k.bestEval;
    const prev = pos.get(k.fenKey);
    if(ev && (!prev || (k.depth || 0) > (prev.depth || 0))) pos.set(k.fenKey, { eval: ev, depth: k.depth || 0 });
  }
  index.pos = pos;
  const out = { stamp, index, settled };
  deckEvalCache.set(deckRec.id, out);
  return out;
}

// The moves that reach a bookmark, as SAN from the start: the first recorded move order
// that is not inside a variation, or the shortest route through the map when the files
// no longer hold one. The user's own bookmarked move goes on the end — it is the last move of
// the line, and it can be the one to fix.
function weakRoute(b, deckRec){
  const place = (b.places || []).find(p => !p.inVariation) || b.places?.[0];
  let sans = place?.line
    ? place.line.split(/\s+/).map(t => t.replace(/^\d+\.+/, '')).filter(Boolean) : null;
  if(!sans){
    const T = treeFor(deckRec);
    const path = TR.pathTo(T.nodes, T.root, b.fenKey);
    // ⚠️ Same trap as in openLineAt: `pathTo` returns [] for NOT FOUND as well as for the
    // root, so `path ? …` would be true either way and a position the deck no longer holds
    // would produce a one-move "line" — the bookmark's own move, walked back to nothing.
    sans = path.length || b.fenKey === T.root ? path.map(s => s.san) : null;
  }
  return sans && b.repertoire?.[0]?.san ? [...sans, b.repertoire[0].san] : null;
}

function weakRepair(b, deckRec){
  const route = weakRoute(b, deckRec);
  if(!route) return null;
  const { index, settled } = deckEvalIndex(deckRec);
  const sign = deckRec.color === 'w' ? 1 : -1;
  const chess = new Chess();
  const moves = [];
  for(const san of route){
    const fen = chess.fen();
    const [, turn, , , , no] = fen.split(' ');
    let mv = null;
    try { mv = chess.move(san); } catch { mv = null; }
    if(!mv) return null;                           // the files changed under the bookmark
    if(turn !== deckRec.color) continue;
    const fenKey = posKey(fen);
    const mark = index.get(`${fenKey}|${mv.san}`) || null;
    const num = turn === 'w' ? `${no}.` : TR.blackNo(no);
    // ⚠️ `ok` is read out of `settled`, which holds BOTH validations (`fenKey|san`) and
    // omissions (`fenKey|x:rejSan`). Only a validation can ever match this key — the
    // omission form carries the `x:` prefix — so this is exactly "the user has said yes to
    // this move", which is what an accepted price is built from (acceptedCover).
    const m = { label: num + mv.san, san: mv.san, fenKey, mark, gainCp: 0, dropCp: 0,
                ok: settled.has(`${fenKey}|${mv.san}`),
                bestSan: '', bestEval: '', bestLabel: '' };
    if(mark?.bestKnown && mark.bestSan
       && !settled.has(`${fenKey}|${mv.san}`)){
      const mine = BM.pawnsOf(mark.eval), best = BM.pawnsOf(mark.bestEval);
      if(mine !== null && best !== null){
        m.gainCp = Math.round((best - mine) * 100) * sign;
        Object.assign(m, { bestSan: mark.bestSan, bestEval: mark.bestEval,
                           bestLabel: num + mark.bestSan });
      }
    }
    moves.push(m);
  }
  let fix = null;                                  // the biggest gain; the later one on a tie
  for(const m of moves) if(m.gainCp > 0 && (!fix || m.gainCp >= fix.gainCp)) fix = m;

  // ---------- where the line STARTS to go awry ----------
  //
  // A card that offers nothing but Delete is useless: besides the explanation, the user must
  // be able to open exactly the move where things start to go awry, instead of hunting for it
  // in the deck's variation tree.
  //
  // `fix` answers a different question and often has no answer at all: it needs a marker
  // that names a BETTER move not already settled, and on a line where Stockfish agreed with
  // every one of the user's moves there is none — exactly the card with nothing to press.
  // This one always has an answer wherever two of the user's moves carry numbers: the move
  // after which the user's OWN evaluation fell the most.
  //
  // ⚠️ The drop spans TWO plies, the user's move and the reply, because only the user's moves
  // are measured — the marker sits on such a move and records the position after it. That is
  // honest for "the line got worse around here" and would not be for "this move loses 0.2".
  // The card says "the line falls most here", never "this move costs".
  //
  // ⚠️⚠️ EARLIEST ON A TIE — the OPPOSITE of `fix`'s rule above, on purpose. A line ran
  // −0.4 → −0.6 → … → −0.7 from the user's side with three moves tied at 0.2; the answer is
  // 3…Bb4, where it first went wrong, not 12…Na6 at the end of it.
  // `fix` breaks a tie the other way because there later means less of the line to rewrite;
  // here the question is where the trouble STARTS. Do not "harmonize" the two.
  let worst = null, prev = null;
  for(const m of moves){
    const now = BM.pawnsOf(m.mark?.eval);
    if(now === null) continue;
    if(prev !== null){
      m.dropCp = Math.round((prev - now) * 100) * sign;
      if(m.dropCp > 0 && (!worst || m.dropCp > worst.dropCp)) worst = m;
    }
    prev = now;
  }

  // Only a DECISION can be missing its number: a first move is never a card, so no deck
  // analysis ever measures it, and counting it would ask for an analysis that can never
  // arrive.
  const cards = new Set((deckRec.cards || []).map(c => c.key));
  return { moves, fix, worst,
           missing: moves.filter(m => !m.mark && cards.has(m.fenKey)).length };
}

// ---------- a validation accepts a PRICE, not a position ----------
//
// Lines such as the Winawer or the King's Gambit are played ON PURPOSE, and Stockfish will
// never stop preferring something else. The user must be able to say "I really want to play
// the Winawer, even though it is not optimal": see and validate the line once ("3…Bb4 is a
// bit worse, but I like those lines"), and then the lines under that tree no longer fire.
//
// ⚠️⚠️ A `[%tab ok …]` does not silence ONLY the position it sits on (then a `✓ Bb4 d26`
// would do nothing for a finding at 12…Na6). It means **"after this move I accept about this price"**,
// and it covers everything downstream that stays around it.
//
// ⚠️ THE OTHER HALF IS WHAT MAKES ACCEPTING SAFE, and it must not be dropped for
// simplicity: a line that falls MATERIALLY FURTHER is still raised, because that is not
// the Winawer any more — it is a mistake inside the Winawer.
//
// 📌 MEASURED ON A REAL REPERTOIRE, which is why the tolerance is knowable rather than a guess.
// Accept the King's Gambit at 2.f4 (−0.5) and 3.Nf3 −0.6, 4.d4 −0.6, 5.h4 −0.7, 6.Ng1 −0.8,
// 7.Nc3 −0.7, 8.Nge2 −0.7, 7.Nd3 −0.8, 8.Bxf4 −0.8, 9.Qe2 −0.9, 11.Nd2 −0.8 and 12.Bg5 −0.9
// all go quiet, **while 6.d4 −1.0 and 10.c3 −1.1 still speak** — the one repair in that deck
// worth the time. Accept the Winawer at 3…Bb4 (−0.6) and all fourteen French positions go
// quiet; that line never leaves −0.5…−0.7. ⚠️ 0.30 gives the SAME answer on that repertoire,
// so the number is not delicate — do not treat a change to it as a free knob either.
//
// ❌ A CONSTANT, NOT A SETTING. The analyze dialog has three numbers already, and the
// settings rule is one sentence per option with everything else behind a `?`.
const WEAK_ACCEPT_TOLERANCE_CP = 40;

/**
 * The price the user has accepted on the way to a bad-line finding, from the USER's side in centipawns,
 * or null when nothing on the route is validated.
 *
 * ⚠️ The DEEPEST validated move on the route wins, not the first: accepting the King's
 * Gambit at 2.f4 and then accepting again at 6.d4 means the second acceptance is the live
 * one, and a finding below it is measured against the price most recently agreed to.
 *
 * ⚠️ `rep.moves` is ONE route — the first non-variation place, the same walk the card
 * prints. A position reachable by a second move order that does NOT pass through the
 * accepted move is judged by this one anyway. That is deliberate: the card shows this walk,
 * so the decision matches what the user is looking at. Revisit it only with a case in hand.
 */
function acceptedCover(rep, sign){
  let price = null;
  for(const m of rep?.moves || []){
    if(!m.ok) continue;
    const p = BM.pawnsOf(m.mark?.eval);
    if(p !== null) price = { at: m, cp: Math.round(p * 100) * sign };
  }
  return price;
}

/** Is this finding settled by a price already accepted upstream? `positionCp` is from
 *  the user's side, negative meaning worse for the user. */
function underAcceptedPrice(rep, sign, positionCp){
  const price = acceptedCover(rep, sign);
  return !!price && positionCp >= price.cp - WEAK_ACCEPT_TOLERANCE_CP;
}

const minusSign = t => String(t ?? '').replace(/-/g, '−');

// The Explore map, opened at one position of a bad line. The route is computed
// at CLICK time, not while the list is drawn: `pathTo` is a breadth-first walk of the
// whole deck graph, and a bookmarks screen with forty weak cards would run it four
// hundred times to build routes almost none of which are ever used.
//
// ⚠️ `fenKey` here is the position BEFORE the user's move — the node where the choice is
// made, which is the page that shows the alternatives. The move itself is the row on it.
async function openLineAt(deckId, fenKey){
  const deckRec = await store.getDeck(deckId);
  if(!deckRec) return;
  const T = treeFor(deckRec);
  const path = TR.pathTo(T.nodes, T.root, fenKey);
  // ⚠️⚠️ `pathTo` RETURNS [] FOR "NOT FOUND", not null — and [] is also the honest answer
  // for the root itself. Testing the array alone would send a tap on a position the deck
  // no longer holds to the FIRST page of the opening, which looks like it worked. The key
  // has to be compared with the root to tell the two apart.
  if(!path.length && fenKey !== T.root) return void go({ screen: 'deck', id: deckId });
  await go({ screen: 'tree', id: deckId, path });
}

function drawRepair(card, rep, deckId){
  if(!rep?.moves.length) return;
  // ⚠️ EVERY one of the user's moves on the way is a BUTTON, not a span, so the user can open
  // exactly the move where things start to go awry. Hunting a position
  // down the variant tree by hand is the whole cost, and the walk already knows every
  // position on the line. Styled as text with a dotted underline: a row of twelve buttons
  // reads as a toolbar, and this is a sentence you can tap.
  const walk = el('div', 'bm-walk');
  rep.moves.forEach((m, i) => {
    if(i) walk.appendChild(document.createTextNode(' · '));
    // ⚠️ ONE mark per card, and it is always the one the sentence below explains. A card
    // WITH a fix point still has a worst drop — a King's Gambit card marked 2.f4 to fix
    // and 3.Nf3 as the fall — and marking both put two highlights on the walk with only
    // one of them accounted for underneath.
    const mark = m === rep.fix ? 'fixmove' : (!rep.fix && m === rep.worst) ? 'dropmove' : '';
    const b = el('button', 'walkmove' + (mark ? ' ' + mark : ''),
                 m.label + (m.mark ? ' ' + minusSign(m.mark.eval) : ''));
    b.type = 'button';
    b.title = `Open ${m.label} in the repertoire map`;
    b.addEventListener('click', () => void openLineAt(deckId, m.fenKey));
    walk.appendChild(b);
  });
  card.appendChild(walk);
  const say = el('div', 'bm-fix');
  if(rep.fix){
    say.appendChild(el('b', null, 'Fix it here: '));
    say.appendChild(document.createTextNode(
      `${rep.fix.label} ${minusSign(rep.fix.mark.eval)} → Stockfish: `
      + `${rep.fix.bestLabel} ${minusSign(rep.fix.bestEval)}`));
  } else if(rep.missing){
    say.textContent = `${plural(rep.missing, 'move')} of yours on the way `
      + `${rep.missing === 1 ? 'has' : 'have'} no eval yet — analyze the deck on the computer `
      + 'and this card will point at the move to fix.';
  } else if(rep.worst){
    // ⚠️ The sentence says the LINE fell, never that the move cost it. Only the user's own moves
    // carry markers, so the drop spans the user's move and the reply to it, and naming one move
    // as the culprit would be a claim the measurement cannot support. Stockfish agrees
    // with every move on a line like this — what is wrong is the variation, which is why
    // the answer is the map rather than a search.
    say.className = 'bm-fix drop';
    say.appendChild(el('b', null, 'The line falls most here: '));
    say.appendChild(document.createTextNode(
      `${rep.worst.label} ${minusSign(rep.worst.mark.eval)}. `
      + 'Stockfish has nothing better to offer on the way, so what is worth changing is '
      + 'the variation itself.'));
  } else {
    say.textContent = 'No move of yours on the way has a better alternative you have not '
      + 'already settled — this is what the line is worth. Decide whether to keep it.';
  }
  card.appendChild(say);
}

// The ⚖️ Analyze route for one bookmark card, or null when the card offers none. ONE
// function, because the list's button and the Analyze screen's "Next bookmark" have to
// agree on which cards can be opened and where: a Next that landed on a card the list
// draws without a button would open a screen that bails straight back out.
//
// `repair` is weakRepair's answer for a weak card (null otherwise); `scope` is the deck
// the list was narrowed to, carried in the route so Next walks the list being read.
//
// 📌 MANUAL CARDS OPEN AT THEIR OWN POSITION. A manual bookmark — one move, no opinion —
// needs no second move: the screen searches, and "is Be2 right
// at all?" is exactly the question it answers for a bad line's worst move.
function analyzeRouteFor(b, repair, scope = null){
  // "Your files disagree" opens the side-by-side conflict screen, the same one the deck
  // screen's "Files disagree" rows open — carrying the bookmark so Next can follow it.
  if(BM.isConflict(b))
    return (b.repertoire || []).length > 1
      ? { fix: false, route: { screen: 'compare', kind: 'conflict', deckId: b.deckId,
                               fenKey: b.fenKey, bmId: b.id, ...(scope ? { scope } : {}) } }
      : null;
  if(BM.isBranch(b) || BM.isShort(b)) return { fix: false, route: { screen: 'compare', kind: 'branch', id: b.id, ...(scope ? { scope } : {}) } };
  // A side line opens the Analyze screen with both of the user's moves.
  if(BM.isSideline(b))
    return b.suggested?.san ? { fix: false, route: { screen: 'compare', kind: 'sideline',
      deckId: b.deckId, fenKey: b.fenKey, side: b.suggested.san, bmId: b.id, ...(scope ? { scope } : {}) } } : null;
  // Long lines and Smart Trim open the Trim screen.
  if(BM.isLong(b) || BM.isWon(b) || BM.isTrim(b))
    return { fix: false, trim: true, route: { screen: 'trim', id: b.id, ...(scope ? { scope } : {}) } };
  const base = { screen: 'compare', kind: 'bookmark', id: b.id,
                 ...(scope ? { scope } : {}) };
  if(BM.isWeak(b)){
    const point = repair?.fix || repair?.worst || null;
    if(!point) return null;
    // ⚠️ `bestSan`/`bestEval` are '' on a `worst` point, and renderAnalyze reads that as
    // "no alternative recorded" and lets the search supply one. They are NOT optional to
    // pass: a stored route is replayed on back-navigation, and a missing key would look
    // the same as a fix that had one.
    return { fixLabel: point.label, fix: true, route: { ...base,
      fix: { fenKey: point.fenKey, san: point.san, eval: point.mark.eval,
             bestSan: point.bestSan || '', bestEval: point.bestEval || '' } } };
  }
  // A position the files no longer hold has nothing to open (the next scan removes
  // those; until then the card says so and offers Delete only).
  if(!(b.places || []).length) return null;
  // A capped one too: like a manual one, its question is "search this properly".
  if(!b.suggested && !BM.isManual(b) && !BM.isCapped(b)) return null;
  return { fix: false, route: base };
}

// The bookmark after `currentId` in the order the list shows — the same sort, the same
// scope — for the Analyze screen's "Next bookmark": the next bookmark without going back,
// in the order selected on the bookmarks list. `order` is the list as it stood when this Analyze screen opened, because the
// write that just happened usually REMOVED the current card, and without the snapshot
// there would be no way to say where "after it" is. Wraps round to the top, and skips
// every card that has since gone or has no Analyze button. Null when there is none.
//
// ⚠️⚠️ "NEXT DOES NOTHING": two faults, one symptom. A list read BEFORE the scan that follows a write has
// cleared what that write settled (a ✓ Keep on a bad line covers its sibling cards too —
// acceptedCover) can name a card that is about to vanish; and a sibling
// bad-line card can point at the very position just decided, so Next would re-open the screen
// the user is already on. So: the scan runs first, and `done` — the position this write
// decided — is never offered again.
async function nextBookmarkRoute(order, currentId, scope, done = null){
  try { await refreshTabState(); } catch { /* the list as it stands is still usable */ }
  const live = new Map((await store.getBookmarks()).map(b => [b.id, b]));
  const at = order.indexOf(currentId);
  const rest = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))];
  // Anything added while this screen was open goes last, rather than being skipped — but only
  // what the list's filter shows (otherwise, with two bookmarks filtered, Next would go
  // on into the ones the filter hides, because every id missing from `order` counts as new).
  for(const id of bookmarkOrder([...live.values()], scope))
    if(!order.includes(id) && id !== currentId) rest.push(id);
  const decks = new Map();
  for(const id of rest){
    const b = live.get(id);
    if(!b || (scope ? b.deckId !== scope : isArchived(b.deckId))) continue;
    if(!decks.has(b.deckId)) decks.set(b.deckId, await store.getDeck(b.deckId));
    const deckRec = decks.get(b.deckId);
    if(!deckRec) continue;
    const r = analyzeRouteFor(b, BM.isWeak(b) ? weakRepair(b, deckRec) : null, scope);
    if(!r) continue;
    if(done && b.deckId === done.deckId
       && (r.route.fix?.fenKey || b.fenKey) === done.fenKey) continue;
    return r.route;
  }
  return null;
}

// The list's order as ids — BM.arranged flattened, under the sort the user picked.
// The decks the bookmarks list was last drawn with: "Next bookmark" must judge
// the filter exactly as the list does, and the Analyzed / Not analyzed test needs each card's
// deck — without it every card passed, so Next walked into bookmarks the filter had hidden.
let bmDecks = new Map();
function bookmarkOrder(list, scope, { all = false } = {}){
  const how = BM.BOOKMARK_SORTS.includes(settings.bookmarkSort) ? settings.bookmarkSort : 'color';
  const f = readFilter('bookmarks');
  // Scoped to one deck the list ignores the color switches (renderBookmarks); so does this.
  if(scope) unscopeFilter(f);
  // "Next bookmark" follows the list as it is showing; `all` is for what is not about the screen.
  const scoped = (scope ? BM.inDeck(list, scope) : shownBookmarks(list))   // archived decks left out
    .filter(b => all || bookmarkPasses(b, f, bmDecks.get(b.deckId)));
  return BM.arranged(scoped, how).flatMap(g => g.items.map(b => b.id));
}

async function renderBookmarks(deckId){
  let stored = await store.getBookmarks();
  const fixed = await refreshPlaces(stored, { onlyEmpty: true });
  if(fixed.changed){
    stored = await store.putBookmarks(fixed.list, stored);
    await exportBookmarks(stored);
  }
  bookmarkList = stored;
  const scopeDeck = deckId ? await store.getDeck(deckId) : null;
  const decksById = new Map((await store.listDecks()).map(d => [d.id, d]));
  bmDecks = decksById;
  // The whole list leaves an archived deck's out; its own screen still shows them.
  // PGN errors are worked out here from the decks, never stored: see pgnErrorCards.
  const errDecks = deckId ? (scopeDeck ? [scopeDeck] : [])
    : [...decksById.values()].filter(d => !isArchived(d.id));
  const list = [...(deckId ? BM.inDeck(stored, deckId) : shownBookmarks(stored)),
                ...await pgnErrorCards(errDecks)];

  // The title says which list you are looking at, because the way back out of a scoped
  // one is not obvious from the cards: they look identical either way.
  const scopeName = scopeDeck
    ? `${scopeDeck.opening} (${COLOR_LABEL[scopeDeck.color]})`
    : (list[0] ? `${list[0].opening} (${COLOR_LABEL[list[0].color]})` : 'this deck');
  // The count beside the title — the same number the home header's
  // button carries, so the two can be compared at a glance. Muted, so the name still leads.
  const titleEl = clear($('bookmarkstitle'));
  titleEl.append(deckId ? scopeName : 'Bookmarks');
  if(list.length) titleEl.append(' ', el('span', 'titlecount', String(list.length)));
  // ⚠️ No "Only this deck. N other bookmarks elsewhere. Show all" line: the Bookmarks button
  // in the home header is the way OUT of a scoped list. Such a line needs that button
  // somewhere else first.
  //
  // The attribute is for code: the desktop's wide.js has to know whether
  // this list is one deck's (one color ⇒ one column).
  $('bookmarks').dataset.scope = deckId ? 'deck' : '';

  // The list is files-based, exactly like the progress: written on every change, read
  // back and merged on every sync. There is no button to write it, because a button
  // that says "do the thing you already did" only ever means the automatic path is not
  // trusted. The one case a button would cover — a folder that cannot be written — is
  // said out loud instead.
  const warn = $('bookmarkswarn');
  warn.hidden = true;
  const rec = await store.getSync();
  if(rec){
    const backend = fsync.backendFor(rec.ref);
    if(backend?.canWrite && !(await backend.canWrite(rec.ref))){
      setIconText(warn, 'warn', 'The repertoire folder is read-only, so this list is not ' +
        'reaching .tabiya/bookmarks.md. It is safe on this device — choose the folder ' +
        'again in Settings and it will be written out.');
      warn.hidden = false;
    }
  }
  $('bookmarksempty').hidden = list.length > 0;
  $('bookmarksempty').textContent =
    (deckId ? 'Nothing bookmarked in this deck. ' : 'Nothing bookmarked yet. ') +
    'The Bookmark button under the board adds the position you are looking at.';
  $('bookmarksmsg').textContent = '';

  // ---- the order ----
  // Sortable like the decks: the deck list's sort bar with the bookmarks' own orders (BM.BOOKMARK_SORTS). The list is laid
  // out as a flat run of headings and cards so the card-drawing below is untouched.
  const how = BM.BOOKMARK_SORTS.includes(settings.bookmarkSort) ? settings.bookmarkSort : 'color';
  $('bookmarksort').hidden = list.length < 2;
  $('bookmarksortsel').value = how;
  const bmFilter = readFilter('bookmarks');
  // Scoped to one deck there is no Color group, so a color switched off on the whole list
  // must not empty this one with nothing on screen to switch it back.
  if(deckId) unscopeFilter(bmFilter);
  const kinds = [...new Set(list.map(BM.kindOf))];
  const nNew = list.filter(BM.isNew).length;
  const targeted = bookmarkAnalyzed ? list.filter(b => analyzeTargetOf(b, decksById.get(b.deckId))) : [];
  const nDone = targeted.filter(b => bookmarkAnalyzed(b, decksById.get(b.deckId))).length;
  drawFilter($('bookmarksort'), 'bookmarks', dynamicGroups([
    ...(nNew ? [{ title: 'New', items: [{ id: 'new', label: 'New', n: nNew },
                                        { id: 'old', label: 'Not new', n: list.length - nNew }] }] : []),
    ...(deckId ? [] : [colorGroup(list), deckGroup(list, decksById)]),
    ...(bookmarkAnalyzed ? [{ title: 'Analysis', items: [{ id: 'analyzed', label: 'Analyzed', n: nDone },
                                                         { id: 'unanalyzed', label: 'Not analyzed', n: targeted.length - nDone }] }] : []),
    { title: 'Type', items: kinds.map(k => ({ id: 'kind:' + k, label: BM.kindName(k), icon: BM.KIND_ICON[k],
                                              n: list.filter(b => BM.kindOf(b) === k).length })) }
  ]), () => renderBookmarks(deckId));
  const filtered = list.filter(b => bookmarkPasses(b, bmFilter, decksById.get(b.deckId)));
  if(filtered.length < list.length && list.length){
    titleEl.querySelector('.titlecount')?.remove();
    titleEl.append(' ', el('span', 'titlecount', `${filtered.length} of ${list.length}`));
  }
  const entries = [];
  let colorHead = null;
  for(const g of BM.arranged(filtered, how)){
    if(how === 'color'){
      // Scoped to one deck there is one color and one opening, and the title says both.
      if(deckId){ for(const b of g.items) entries.push({ b }); continue; }
      if(g.color !== colorHead){
        colorHead = g.color;
        entries.push({ head: sideHeading(g.color) });
      }
      const sub = el('h3', 'bmgroup', g.title);
      sub.appendChild(el('span', 'bmgroupcount', String(g.items.length)));
      entries.push({ head: sub });
    } else if(g.title){
      entries.push({ head: el('h2', 'sectionhead', `${g.title} · ${g.items.length}`) });
    }
    for(const b of g.items) entries.push({ b });
  }

  const box = clear($('bookmarklist'));
  for(const it of entries){
    if(it.head){ box.appendChild(it.head); continue; }
    const b = it.b;
    if(BM.isPgnError(b)){ box.appendChild(pgnErrorCard(b, deckId, how)); continue; }
    const card = el('div', 'bookmark');
    card.dataset.bm = b.id;          // the desktop redraws its badge in place
    // The deck cards' side strip: color on the left, as on the decks.
    card.appendChild(sideMark(b.color, 'sidestrip'));

    // Drill colors, so the card reads the same way here as it did on the board: the
    // engine's move is blue against a repertoire move in question, and the user's own move is
    // red against the green line it ties with.
    const played = BM.isPlayed(b);
    const manual = BM.isManual(b);
    const weak = BM.isWeak(b);
    const conflict = BM.isConflict(b);
    const capped = BM.isCapped(b);
    const long = BM.isLong(b), trim = BM.isTrim(b);
    const head = el('div', 'bm-head');
    // A manual bookmark is one move and a question mark: there is no second move to put
    // an arrow to, and drawing one to nothing would invent a disagreement. A weak one is
    // red because the LINE is the problem — and it only gets an arrow when the marker
    // happened to name a better move as well, which it often does not.
    // Numbered, from the FEN the bookmark stored (it carries the counters).
    head.appendChild(el('span', `bm-move ${weak || conflict ? 'bad' : manual || capped || played ? 'good' : 'bad'}`,
      b.repertoire.map(r => {
        const n = numberedSan(b.fen, r.san);
        return r.eval && r.eval !== '—' ? `${n} ${r.eval}` : n;
      }).join(conflict ? ' vs ' : ' / ')));
    if(!manual && b.suggested){
      head.appendChild(el('span', 'bm-arrow', played || BM.isSideline(b) ? '·' : '→'));
      head.appendChild(el('span', `bm-move ${played ? 'bad' : 'better'}`,
        `${numberedSan(b.fen, b.suggested.san)} ${b.suggested.eval}`));
    }
    // The type, icon and text — pushed to the right edge of the heading row.
    // The badges in one group: on a narrow card they wrap TOGETHER, so NEW never
    // drops alone onto a second line.
    const tags = el('span', 'bm-tags');
    head.appendChild(tags);
    tags.appendChild(kindBadge('bm-kind', BM.kindOf(b)));
    if(BM.isNew(b)) tags.appendChild(el('span', 'bm-new', 'New'));
    // A shell's own marks after it (e.g. the desktop's "analysis prepared").
    for(const fn of bookmarkBadgeHooks){
      try { const n = fn(b, decksById.get(b.deckId)); if(n) tags.appendChild(n); }
      catch(e){ console.warn('bookmark badge:', e.message || e); }
    }
    card.appendChild(head);

    // A bookmark does not imply a loss: since the engine's move is shown whenever it
    // differs, a level disagreement can be written down too — and "gives up 0.00 pawns"
    // would be a strange way to describe one. Nor is the second move always the
    // engine's: it can be the user's own, level with the line being drilled.
    card.appendChild(el('div', 'linemeta',
      // Not repeated under a heading that already names the opening.
      (deckId || how === 'color' ? '' : `${b.opening} (${COLOR_LABEL[b.color]}) · `) +
      bookmarkSummary(b, decksById.get(b.deckId))));

    // A line that goes badly, walked back to the move that can fix it.
    const repair = weak && decksById.has(b.deckId) ? weakRepair(b, decksById.get(b.deckId)) : null;
    drawRepair(card, repair, b.deckId);

    // Grouped by move order rather than one line per file. A position early in an
    // opening is reached by every file in the deck — bookmarking after 1.e4 e5 would produce
    // fourteen rows here, all saying "after 1.e4 e5", which would bury every other bookmark
    // on the screen. What you need HERE is what is on the list; the file-by-file detail
    // is what .tabiya/bookmarks.md is for, and that stays complete.
    const byLine = new Map();
    for(const pl of b.places || []){
      const key = pl.line + (pl.san ? ` \u2192 ${numberedSan(b.fen, pl.san)}` : '');
      if(!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push(pl.path);
    }
    // The line, not the files that hold it.
    for(const line of byLine.keys()) card.appendChild(el('div', 'bm-place', `after ${line}`));
    if(!byLine.size && !BM.isBranch(b))
      card.appendChild(el('div', 'bm-place', 'position not found in your repertoire'));

    const row = el('div', 'btnrow');
    if(BM.isShort(b) && b.stub){
      // One place was continued by hand: the same moves for the others, in one tap.
      const g = groupStubs(tabState?.stubs || []).find(x => x.deckId === b.deckId && x.fenKey === b.fenKey && x.san === b.repertoire[0].san);
      const from = g?.places.find(p => p.extended);
      if(from){
        const cp = actPill('ghost bm-done', 'copy', 'Copy the line you continued');
        cp.addEventListener('click', () => propagateStub(g, from, async msg => {
          await renderBookmarks(deckId);
          $('bookmarksmsg').textContent = msg;
        }));
        row.appendChild(cp);
      }
    }
    // The whole reason a bookmark exists — "bookmark when you do not know and want
    // the two lines compared": both candidates searched at depth 20, side by side,
    // and the choice written into the PGNs.
    // ⚠️ A MANUAL bookmark is analyzable too: a "flagged while drilling" card with no Analyze
    // button reads as a position cut off from its tree, and the screen SEARCHES for the
    // alternative instead of needing one recorded. See analyzeRouteFor.
    // ⚠️ A weak card analyzes its FIX POINT, which may be moves before the
    // bookmarked position — the route carries it, and renderAnalyze builds the question
    // at that move. With no fix point there is nothing to weigh, so no button.
    // ⚠️⚠️ THE POINT OF A BAD-LINE CARD IS THE MOVE IT NAMES — "Fix it here" where the files
    // record a better move, otherwise "The line falls most here". BOTH open the Analyze
    // screen there, because that screen SEARCHES: it needs no recorded alternative, and it is
    // the only place a verdict may be written. Both verbs — "this is the one to edit" and "I
    // validate this move, don't ask again" — live on that screen: ✓ Choose line rewrites the
    // branch, picking the user's own move keeps it and records the verdict.
    //
    // ❌ AND NEITHER VERB MAY MOVE ONTO THIS LIST. A line must be seen and validated at least
    // once, and a row on a list is not a position you have looked at.
    //
    // ⚠️ `engineOffered()` is FALSE on the phone, so no button is drawn there at all, and
    // that is deliberate rather than a gap — see the note below the block.
    const aroute = analyzeRouteFor(b, repair, deckId);
    if(aroute && engineOffered()){
      // One label on every card, a conflict included: it opens the Analyze screen, so it says
      // what every other card says.
      // No ⚖️ on the solid blue: the emoji's own blue-gray is barely visible on the
      // accent. Plain text, like Learn.
      // "Review", not "Analyze": the card's button opens the
      // bookmark to decide it; "Analyze bookmarks" at the top is what searches them ahead.
      const an = actPill('cta bm-done bm-analyze', 'gauge',
        aroute.fix ? `Review ${aroute.fixLabel}` : 'Review');
      an.title = E.hasEngine()
        ? `Search this position at depth ${E.compareDepth()} and settle it`
        : ENGINE_MISSING;
      // The Trim screen needs no engine.
      if(aroute.trim) an.title = 'See the line and decide';
      if(BM.isShort(b)) an.title = 'Continue this line and save it';
      an.addEventListener('click', () => E.hasEngine() || aroute.trim
        ? go(aroute.route)
        : setMsg($('bookmarksmsg'), '⚠️ ' + ENGINE_MISSING));
      an.classList.toggle('disabled', !E.hasEngine() && !aroute.trim);
      row.appendChild(an);
      // One button per card: the Trim screen's sidebar has the Analyze for these.
    }

    // ❌❌ NO MAP BUTTON, ON EITHER PLATFORM. Deliberate: the phone drills, the desktop
    // decides, so a phone card with only "Delete" is fine (as with the other bookmarks, which
    // have no Analyze button there because the phone has no engine). A button that only
    // navigates is not an action.
    //
    // ⚠️ The WALK above stays tappable on both. That is reading, not acting: the phone has
    // the repertoire map and Practice this variant, which is exactly learning on the go.

    // ⚠️ No "✓ Keep my move" or any verdict button on a list: validating a line
    // without having seen it makes no sense. The [%tab ok …] is written by the compare
    // screen's "keep", reached from the Review button just above.

    // No Delete on a conflict: the next scan would raise it again while the files still
    // disagree, so the button would visibly fail. The card goes when the files agree.
    // ❌ No "Keep one reply and this card goes." beside it.
    // A Long line or Smart Trim card HAS one (these bookmarks must be deletable from the UI):
    // the removal is recorded, and longLineSync does not raise a deleted card again.
    // A Delete on "your files disagree" too: the user always decides, and cannot be forced to
    // keep a bookmark forever — two moves in two files are the user's business, a main line
    // and a surprise line alike. It asks first, in the app's own modal, and the removal is remembered
    // (conflictBookmarks), so the card comes back only if the moves there change.
    const del = actPill('danger bm-done', 'trash', 'Delete bookmark');
    del.title = 'Remove this bookmark';
    del.addEventListener('click', async () => {
      if(conflict && !await askConfirm(`Delete this bookmark?\n\nYour files play `
          + `${(b.repertoire || []).map(r => numberedSan(b.fen, r.san)).join(' and ')} here. Both stay in your files, `
          + `and both count as right when you drill.\n\nThe bookmark comes back only if the moves `
          + `at this position change.`, { ok: 'Delete', danger: true })) return;
      bookmarkList = await store.editBookmarks(cur => BM.remove(cur, b.id));
      await exportBookmarks(bookmarkList);
      await renderBookmarks(deckId);
    });
    row.appendChild(del);
    card.appendChild(row);

    box.appendChild(card);
  }
}

// A PGN errors card: the file, how many errors, the first one. On the desktop
// "Fix in editor" opens the PGN editor; the phone lists it only (editing a PGN on a
// phone is clumsy, as the analysis screen would be). No Delete: the card goes when the file is
// right, and that is the only decision there is to make about an error.
function pgnErrorCard(b, deckId, how){
  const card = el('div', 'bookmark pgnerrorcard');
  card.dataset.bm = b.id;
  card.appendChild(sideMark(b.color, 'sidestrip'));
  const head = el('div', 'bm-head');
  head.appendChild(el('span', 'bm-move bad', b.path ? fileLabel(b.path) : 'Unknown file'));
  head.appendChild(kindBadge('bm-kind', 'pgnerror'));
  card.appendChild(head);
  card.appendChild(el('div', 'linemeta',
    (deckId || how === 'color' ? '' : `${b.opening} (${COLOR_LABEL[b.color]}) · `)
    + `${plural(b.count, 'error')} · ${b.first}`));
  if(b.path) card.appendChild(el('div', 'bm-place', b.path));
  const row = el('div', 'btnrow');
  if(pgnEditor && b.path){
    const ed = actPill('bm-done bm-analyze', 'edit', 'Fix in editor');
    ed.title = 'Open this file with its errors marked';
    ed.addEventListener('click', () => pgnEditor({ deckId: b.deckId, path: b.path }));
    row.appendChild(ed);
  } else if(!pgnEditor){
    row.appendChild(el('div', 'hint', 'Fix it in Tabiya on your computer.'));
  }
  card.appendChild(row);
  return card;
}

// omitted.json is never WRITTEN: the
// [%tab] markers in the PGNs are the single home. An older omitted.json is still READ and
// merged at sync, so nothing in it is lost; its entries surface
// in the migration banner and retire through it.

$('bookmarksback').addEventListener('click', goBack);
$('bookmarksbtn').addEventListener('click', () => go({ screen: 'bookmarks' }));
// Validated on the way in, like the deck sort: the value also arrives from the folder's
// settings file, which another device or a later version may have written.
$('bookmarksortsel').addEventListener('change', async e => {
  const how = BM.BOOKMARK_SORTS.includes(e.target.value) ? e.target.value : 'color';
  await saveSettings({ bookmarkSort: how });
  await renderBookmarks(route.id);
});

$('next').addEventListener('click', () => { cg.set({ drawable: { autoShapes: [] } }); nextCard(); });
$('back').addEventListener('click', goBack);
// ================================================================
// Progress -> folder (write-through, debounced)
// ================================================================
// IndexedDB is written on every review (grade() above); the folder copy follows a
// few seconds behind so a burst of answers is one file write, not twenty. Losing the
// tail on a hard kill costs nothing: the cache has it, and the next launch's merge
// writes it out.
const saveTimers = new Map();     // deckId -> timeout

function scheduleFolderSave(id){
  clearTimeout(saveTimers.get(id));
  saveTimers.set(id, setTimeout(() => flushFolderSave(id), 3000));
}

// ⚠️ The folder's copy is READ AND MERGED before it is written, every time. Another device may
// have saved the same deck since this one last looked, and writing this one's copy whole would
// take its answers out of the file.
function flushFolderSave(id){
  clearTimeout(saveTimers.get(id));
  saveTimers.delete(id);
  return progressTurn(async () => {
    try {
      const rec = await store.getSync();
      if(!rec) return;
      const backend = fsync.backendFor(rec.ref);
      if(!backend?.writeFile || !(await backend.canWrite(rec.ref))) return;
      const deck = await store.getDeck(id);
      if(!deck?.folderDir) return;
      const own = { id, dir: deck.folderDir };
      const texts = await FS.readStateTexts(backend, rec.ref, [own]);
      if(await mergeDeckProgress(backend, rec.ref, own, { canWrite: true, texts })) redrawDrillCount();
    } catch(e){ console.warn('progress not saved:', e); setProgressTrouble(id, 'save'); }
  });
}

// ---------- one deck's progress, in its three places ----------
// The deck's file in the folder, IndexedDB, and the copy a drill holds in memory (every answer
// writes that copy whole). Whatever merges, loads or erases progress takes its turn here, so
// none of them works from a copy another one is about to replace.
let progressQueue = Promise.resolve();
function progressTurn(fn){
  const p = progressQueue.then(fn);
  progressQueue = p.catch(() => {});
  return p;
}

// Decks whose progress file could not be read or saved: deckId -> 'read' | 'save'. Home says
// so (renderProgressTrouble) until a later try works.
const progressTrouble = new Map();
let troubleMoved = false;                // since the last sync asked: the poll redraws on it
function setProgressTrouble(id, what){
  if(progressTrouble.get(id) === what) return;
  if(what) progressTrouble.set(id, what); else if(!progressTrouble.delete(id)) return;
  troubleMoved = true;
}

/** The copy of a deck's progress the drill holds, or null: { cards, hist }. */
function drillCopy(id){
  if(id === deckId) return progress ? { cards: progress, hist: deckHistory } : null;
  const c = mix?.ctx.get(id);
  return c ? { cards: c.progress, hist: c.history } : null;
}

function putDrillCopy(id, merged){
  // In place: the drill keeps its reference to the cards.
  const { cards } = drillCopy(id);
  for(const k of Object.keys(cards)) if(!(k in merged.cards)) delete cards[k];
  Object.assign(cards, merged.cards);
  if(id === deckId) deckHistory = historyOf(merged);
  else mix.ctx.get(id).history = historyOf(merged);
}

const historyOf = s => ({ days: s.days, ...FS.eraseOf(s) });

/** Merges a deck's three copies and puts the result in all of them. True if this device
 *  learned something. Call it inside progressTurn. `conflicts`: every conflict copy of a
 *  progress file the scan saw. */
async function mergeDeckProgress(backend, ref, { id, dir }, { canWrite, texts = null, conflicts = [] }){
  const { state: folder, legacy, failed, damaged } = await FS.readDeckState(backend, ref, id, dir, texts);
  // Unreadable is not empty: leave the file alone.
  if(failed){ setProgressTrouble(id, 'read'); return false; }
  const copies = await FS.readConflictCopies(backend, ref, id, dir, conflicts);
  const [cards, hist] = await Promise.all([store.getProgress(id), store.getHistory(id)]);
  const local = { cards, ...historyOf({ ...hist, days: hist.days || {} }) };
  let merged = FS.mergeProgressFile(local, folder);
  for(const c of copies) merged = FS.mergeProgressFile(merged, c.state);
  // ⚠️ No await from here to the two puts: an answer given in between would be lost.
  const live = drillCopy(id);
  if(live){
    merged = FS.mergeProgressFile(merged, { cards: live.cards, days: live.hist?.days, ...FS.eraseOf(live.hist) });
    putDrillCopy(id, merged);
  }
  const changed = !FS.sameState(merged, local);
  if(changed) await Promise.all([
    store.putProgress(id, live ? live.cards : merged.cards),
    store.putHistory(id, historyOf(merged))
  ]);
  // Written only when the folder copy is missing or behind — otherwise every launch would
  // touch the file and give Syncthing pointless work. A copy still in an older location is
  // always rewritten (and the old file removed), so each migration happens exactly once.
  let saved = true;
  if(canWrite && (!folder || legacy || !FS.sameState(merged, folder)))
    saved = await FS.writeDeckState(backend, ref, id, dir, merged.cards, merged.days,
                                    { cleanLegacy: legacy, erase: merged, damaged });
  // A read alone says nothing about whether the last failed save would work now.
  if(canWrite || progressTrouble.get(id) !== 'save') setProgressTrouble(id, saved ? null : 'save');
  if(canWrite && saved) await FS.dropConflictCopies(backend, ref, id, dir, copies, merged);
  return changed;
}

// Answers from another device that arrive during a drill count at once.
function redrawDrillCount(){
  if(route.screen !== 'drill' || !deck) return;
  renderGoalMini();
  updateProgressLabel();
}

/** Before a drill loads: its decks' files as they are now. A launch or a resume reads the whole
 *  folder, but a drill can start long after either. Call it inside progressTurn. */
async function readProgressOf(ids){
  try {
    const rec = await store.getSync();
    const backend = rec && fsync.backendFor(rec.ref);
    if(!backend?.readFile) return;
    const decks = (await store.listDecks()).filter(d => ids.includes(d.id) && d.folderDir)
      .map(d => ({ id: d.id, dir: d.folderDir }));
    const texts = await FS.readStateTexts(backend, rec.ref, decks);
    // Reading only: what this device has and the folder lacks goes out with the next save.
    for(const d of decks) await mergeDeckProgress(backend, rec.ref, d, { canWrite: false, texts });
  } catch(e){ console.warn('progress not read before the drill:', e); for(const id of ids) setProgressTrouble(id, 'read'); }
}

// The folder read less than a minute ago (the launch, a resume, the 30-second check): a drill
// starts from it, and the files are looked at again once the board is up. What another device
// saved in that minute is merged into the drill, as with every save.
const justRead = () => Date.now() - lastScanAt < 60_000;
function readProgressLate(ids){
  setTimeout(() => progressTurn(() => readProgressOf(ids)).then(redrawDrillCount), 1000);
}

function flushAllSaves(){
  for(const id of [...saveTimers.keys()]) flushFolderSave(id);
  flushEvals();
}
window.addEventListener('pagehide', flushAllSaves);
document.addEventListener('visibilitychange', () => {
  if(document.visibilityState === 'hidden'){ flushAllSaves(); return; }
  syncOnResume();
});

// Coming back to Tabiya re-reads the folder, not just a cold launch.
//
// Android keeps the app in memory for days, so with a scan only in init() a PGN that
// folder sync delivered while Tabiya was in the background would be picked up only
// after a real restart.
//
// Debounced, because a folder scan is not free and switching apps twice in a minute
// must not scan twice. The window is generous on purpose: sync tools take their own time,
// so a scan seconds after the last one would find nothing new anyway.
const RESUME_RESCAN_MS = 90_000;
let lastScanAt = 0;
// The launch's folder read, kept so the MCP server can wait for it: a call that
// STARTS Tabiya must not be answered from the IndexedDB copy before this has read the files.
let launchSync = Promise.resolve();
let resumeScanning = false;

let syncFailures = 0;                    // folder reads failed in a row
async function sayFailed(e){
  syncFailures = Math.max(syncFailures, 2);           // said: the next good read takes it down
  if(route.screen === 'home') await homeWithMessage('', '⚠️ Folder sync failed: ' + (e.message || e));
}

async function syncOnResume(){
  if(resumeScanning || Date.now() - lastScanAt < RESUME_RESCAN_MS) return;
  if(!(await store.getSync())) return;               // no folder: nothing to re-read
  resumeScanning = true;
  try {
    await readingFolder(async () => {
    const { problems } = await runSync();
    lastScanAt = Date.now();
    syncFailures = 0;
    // Silent unless something is wrong — returning to the app must not print a status
    // line at you, and a sync that merely worked says nothing at all. The
    // deck screen is still redrawn, because its numbers may have moved under it.
    if(route.screen === 'home') await homeWithMessage('', problems);
    else if(route.screen === 'deck' && viewing) await renderDeck(viewing.id);
    });
  } catch(e){ await sayFailed(e); }     // the 30-second check tries again
  finally { resumeScanning = false; }
}

// …and while it sits open, the folder is checked every 30 seconds.
//
// Drilling on the phone with the desktop open left the desktop's daily goal unchanged. The
// resume re-read above cannot see that: a desktop window you Alt+Tab away from is never
// `hidden`, and a phone left on the home screen while you add a deck on the desktop is
// never resumed. The question is: did an external program change these files recently?
//
// That is what a sync already asks. The PGNs are compared by size and time against the
// last scan's fingerprint, unchanged ones are not read, and the small state files are
// written back only when they are behind — so a check that finds nothing writes nothing
// and redraws nothing. Measured on the desktop against a copy of a real folder (217 files,
// 15 decks): about 135 ms a check, no file touched.
//
// Only on the home and deck screens, which are where the folder's numbers are shown and
// which redraw cleanly. The other screens catch up on the next check once you are back on
// one of these two, and a drill merges its deck's file with every save.
const FOLDER_POLL_MS = 30_000;          // 60 s proved too slow

async function pollFolder(){
  if(document.hidden || resumeScanning) return;
  if(route.screen !== 'home' && route.screen !== 'deck') return;
  if(Date.now() - lastScanAt < FOLDER_POLL_MS / 2) return;   // a launch or resume just did it
  if(!(await store.getSync())) return;
  resumeScanning = true;
  try {
    const { problems, changed } = await runSync();
    lastScanAt = Date.now();
    const recovered = syncFailures > 1;
    syncFailures = 0;
    if(!changed && !recovered) return;
    // The screen may have changed during the scan; redraw only the one still showing.
    if(route.screen === 'home') await homeWithMessage('', problems);
    else if(route.screen === 'deck' && viewing) await renderDeck(viewing.id);
  } catch(e){
    lastScanAt = Date.now();
    // One failed check is usually a file being replaced under it; two in a row are not.
    if(++syncFailures === 2) await sayFailed(e);
  }
  finally { resumeScanning = false; }
}
setInterval(pollFolder, FOLDER_POLL_MS);

// ================================================================
// Folder sync
// ================================================================
async function forgetDeckFingerprint(id){
  const rec = await store.getSync();
  if(!rec?.fingerprints?.[id]) return;
  delete rec.fingerprints[id];
  await store.putSync(rec);
}

// Merge the folder's progress files with the local cache, both ways: newer review wins per
// card, day counts add up per device. Returns true if anything local changed.
// `decks` are plan entries: { id, dir }. The dir comes from the scan that just ran
// rather than from the stored record, so a deck whose opening folder was renamed is
// read and written in its new home on the very same launch.
function mergeFolderState(backend, rec, decks, canWrite, conflicts){
  return progressTurn(async () => {
    let changed = false;
    try {
      const texts = await FS.readStateTexts(backend, rec.ref, decks);
      for(const d of decks)
        if(await mergeDeckProgress(backend, rec.ref, d, { canWrite, texts, conflicts })) changed = true;
    } catch(e){
      console.warn('progress files not read:', e);
      for(const { id } of decks) setProgressTrouble(id, 'read');
    }
    if(changed) redrawDrillCount();
    return changed;
  });
}

async function mergeFolderSettings(backend, rec, canWrite){
  const folder = await FS.readFolderSettings(backend, rec.ref);
  if(folder && folder.updated && (!settings.updated || folder.updated > settings.updated)){
    // The folder has a newer copy (edited on another device): adopt it. introSeen is
    // per-device and is never in the file.
    settings = { ...settings, ...folder.settings, updated: folder.updated };
    applySettings();
    await store.putSettings(settings);
    return true;
  } else if(canWrite && settings.updated && (!folder || (folder.updated || '') < settings.updated)){
    await FS.writeFolderSettings(backend, rec.ref, settings, settings.updated);
  }
  return false;
}

// The bookmark list is shared through the folder like everything else. The merge is a
// UNION by id, with the later `added` winning: losing a bookmark you meant to fix is
// worse than one you already fixed reappearing, which costs one tap on Done. (Pressing
// Done writes the file immediately, so the only way one comes back is another device
// still holding it.)
//
// ⚠️ EXCEPT WHAT WAS DELETED. Without this, "another device still holding it" would be
// every device: a Delete on the desktop would come back from the phone's copy on the phone's
// next sync, and the phone would then write it back into the folder. Removals travel in the
// same file and win over any copy older than them — BM.mergeLists.
// Returns how many arrived and whether the list changed at all: a removal made on
// another device changes it too, and the folder poll redraws on either.
async function mergeFolderBookmarks(backend, rec, canWrite){
  const text = await backend.readFile(rec.ref, FS.BOOKMARKS_JSON_PATH);
  const folder = BM.parse(text);
  const local = await store.getBookmarks();
  if(!folder){
    if(canWrite && local.length) await exportBookmarks(local);
    return { added: 0, changed: false };
  }

  const localRemoved = await store.getBookmarkRemovals();
  const folderRemoved = BM.parseRemoved(text);
  const { list: merged, removed } = BM.mergeLists(local, folder, localRemoved, folderRemoved);
  const added = merged.filter(b => !local.some(x => x.id === b.id)).length;
  const sameIds = (a, b) => a.length === b.length && a.every(x => b.some(y => y.id === x.id
                              && y.added === x.added && y.restored === x.restored));
  const stored = sameIds(merged, local) ? merged : await store.putBookmarks(merged, local);
  // AFTER putBookmarks, which stamps whatever this merge dropped with THIS device's clock;
  // the removals keep the times they were made at. Only this merge's own changes to the
  // records: one made meanwhile by another write stays.
  await store.putBookmarkRemovals(removed, localRemoved);
  bookmarkList = stored;
  const folderRemovedSame = JSON.stringify(Object.keys(folderRemoved).sort())
                         === JSON.stringify(Object.keys(removed).sort());
  if(canWrite && (!sameIds(merged, folder) || !folderRemovedSame)) await exportBookmarks(merged);
  // The Markdown is the half a human reads, and it is written only when the list
  // changes — so a folder that has the JSON but no .md (an earlier file layout wrote it under a
  // name Android mangled) would never grow one. Restore it once, without touching the file
  // on every launch: pointless writes are what folder sync has to carry.
  else if(canWrite && merged.length
          && await backend.readFile(rec.ref, FS.BOOKMARKS_MD_PATH) === null)
    await exportBookmarks(merged);
  return { added, changed: !sameIds(merged, local) };
}

// Bookmarks belong to a deck; when the deck goes, so do they. Both files are rewritten
// so the exported to-do list stops pointing at PGNs that are no longer there.
async function dropBookmarksFor(deckIds, canWrite){
  const local = await store.getBookmarks();
  const kept = local.filter(b => !deckIds.has(b.deckId));
  if(kept.length === local.length) return;
  bookmarkList = await store.putBookmarks(kept, local);
  if(canWrite) await exportBookmarks(kept);
}

// Rebuild a stored deck from the sources it already holds — no folder read, no
// network. Used when the deck predates a change to what buildDeck puts on a card.
async function rebuildStored(deckRec){
  try {
    const built = buildDeck(deckRec.sources, deckRec.color);
    const updated = { ...deckRec, buildV: built.buildV, cards: built.cards,
                      lines: built.lines, stats: built.stats, problems: built.errors || [] };
    await store.putDeck(updated);
    if(deck?.id === updated.id) deck = updated;
    if(viewing?.id === updated.id) viewing = updated;
    return updated;
  } catch { return deckRec; }          // the next real sync rebuilds it properly
}

// Reads the folder, rebuilds whatever changed, and returns a one-line summary.
// Progress survives because cards are keyed by position; on top of that, the hidden
// .tabiya/ state in the folder is merged both ways here.
//
// One at a time. Two at once would both start from the fingerprints of before either, and
// read the whole folder twice; the second waits, and then finds nothing left to read.
let syncQueue = Promise.resolve();

// ---------- "Loading your repertoire…" ----------
// A pill over the screen: nothing moves when it comes or goes, so a tap never lands on a button
// that has just shifted. At the top on Home and a deck's screen, whose numbers are gray meanwhile
// (they are about to change); at the foot elsewhere, clear of the board. The bar slides while the
// folder is being listed (nobody knows yet how much there is), then fills (`part`, 0 to 1) as
// the changed files are read and their decks prepared.
function showLoading(on, part = null, text = null){
  const box = $('folderloading');
  box.hidden = !on;
  document.body.classList.toggle('folderbusy', on);
  if(!on) return;
  $('folderloadingtext').textContent = text ? text : part !== null ? 'Loading the changes…' : 'Loading your repertoire…';
  box.classList.toggle('sliding', part === null);
  $('folderloadingbar').style.width = part === null ? '' : `${Math.round(100 * part)}%`;
}

// At launch and on coming back to the app, no drill starts until the folder has been read: it
// would start from the progress of before another device's answers. The Train buttons are gray
// meanwhile, and render() waits here whatever opened the drill. A read that fails lets it start.
let folderRead = Promise.resolve();
// Home's walk through every PGN (refreshTabState) waits for the launch read: both at once share
// one processor, and the numbers on screen come from the read.
let launchReadDone;
const launchRead = new Promise(r => { launchReadDone = r; });
let homeWalk = null;                     // one at a time: a second drawing joins the first
const walkForHome = () => homeWalk ||= launchRead.then(() => folderRead)
  .then(() => refreshTabState({ polite: true })).finally(() => { homeWalk = null; });
const LOADING_AFTER_MS = 200;            // a quick read says nothing
function readingFolder(job){
  document.body.classList.add('folderreading');
  const timer = setTimeout(() => showLoading(true), LOADING_AFTER_MS);
  const p = job();
  const mine = folderRead = p.catch(() => {}).then(() => {
    clearTimeout(timer);
    showLoading(false);
    if(folderRead === mine) document.body.classList.remove('folderreading');
  });
  return p;
}
function runSync(opts){
  const run = syncQueue.then(async () => {
    try { return await runSyncOnce(opts); }
    // At launch and on resume the strip stays until home is drawn (readingFolder takes it down).
    finally { if(!document.body.classList.contains('folderreading')) showLoading(false); }
  });
  syncQueue = run.catch(() => {});
  return run;
}

// Choose a folder and read it for the first time, with a count in `line`. Throws AbortError
// when the picker is dismissed.
//
// ⚠️ The guard goes up BEFORE the picker opens: coming back from it is a resume, and a
// resume (or the 30-second check) would start a sync of its own, with no count to show.
async function sameFolder(a, b){
  if(a.handle && b.handle) try { return await a.handle.isSameEntry(b.handle); } catch { return false; }
  return a.kind === b.kind && (a.uri ?? a.path) === (b.uri ?? b.path);
}
async function pickAndRead(backend, line){
  resumeScanning = true;
  try {
    const old = (await store.getSync())?.ref;
    const ref = await backend.pick();
    line.textContent = 'Reading your folder…';
    // The bookmarks belong to the folder they were made in, and its bookmarks.json has them.
    // Kept here, they would go into the new folder's file; and when their decks are not in it,
    // they would be recorded as removed, which deletes them on every device once the first
    // folder is chosen again. A folder that could not be written may not have them all: kept.
    const other = old && !(await sameFolder(old, ref));
    const saved = other && await fsync.backendFor(old)?.canWrite(old).catch(() => false);
    // A different folder invalidates every fingerprint held.
    await store.putSync({ ref, fingerprints: {}, lastScan: null });
    if(saved) bookmarkList = await store.forgetBookmarks();
    // The access Android granted to the folder before goes back.
    if(old?.uri && old.uri !== ref.uri) try { await fsync.backendFor(old)?.release(old); } catch { /* harmless */ }
    const r = await runSync({ say: text => { line.textContent = text; } });
    lastScanAt = Date.now();
    return r;
  } finally { resumeScanning = false; }
}

// The folder could not be read at all on the last try (unmounted, moved, its access revoked).
let folderGone = false;
const tookTrouble = () => { const t = troubleMoved; troubleMoved = false; return t; };

// `say(text)`: where the first read of a folder shows how far it is.
async function runSyncOnce({ say } = {}){
  const rec = await store.getSync();
  if(!rec) return { text: 'No folder chosen yet.', problems: '', changed: false };

  const backend = fsync.backendFor(rec.ref);
  if(!backend) return { text: 'Folder syncing is not available on this device.', problems: '', changed: false };
  // Home says it at the top (renderHome), and a poll that finds it gone, or back, redraws.
  const wasGone = folderGone;
  folderGone = !(await backend.ok(rec.ref));
  if(folderGone)
    return { text: 'Tabiya can no longer read that folder. Choose it again in Settings.',
             problems: '', changed: !wasGone };

  const canWrite = backend.canWrite ? await backend.canWrite(rec.ref) : false;

  // ---- the small shared files FIRST ----
  //
  // Read after the whole folder has been listed through Android's document provider, which
  // is the slow part of every launch, settings, bookmarks and omissions would take 5-10 seconds
  // to show changes from the desktop on Android (e.g. the bookmarks count on home), even with
  // the files synced hours before and Tabiya opened cold. They are three direct reads and
  // depend on no deck, so they go first and the home screen is repainted at once; the
  // PGN scan follows. Per-deck progress still waits for the plan, which it needs.
  let bookmarksMerged = 0, sharedChanged = false;
  try {
    const ahead = await FS.readAhead(backend, rec.ref,
      [FS.SETTINGS_PATH, FS.BOOKMARKS_JSON_PATH, FS.BOOKMARKS_MD_PATH, TRASH_LIST]);
    sharedChanged = await mergeFolderSettings(ahead, rec, canWrite);
    const marks = await mergeFolderBookmarks(ahead, rec, canWrite);
    bookmarksMerged = marks.added;
    if(canWrite) void purgeTrash(ahead, rec.ref);   // best-effort, not awaited
    sharedChanged = sharedChanged || marks.changed;
    if(route.screen === 'home') showBookmarkCount(shownBookmarks(await store.getBookmarks()).length);
  } catch { /* state files are best-effort; the PGN sync below does not depend on them */ }
  tipsReady = true;                // the folder's settings have been read (see maybeTour)

  // "Loading the changes in your folder…": planSync calls back before the first CHANGED file
  // is read, so the 30-second check says nothing when there is nothing new.
  // Taken down by runSync's wrapper, whatever happens.
  //
  // 3.1: the scan reads the folder and stores what it read, so it runs inside the PGN write
  // lock: a write landing between the read and the store would otherwise be put back to the
  // text from before it, in the store, until the next scan.
  const created = [], updated = [], failed = [];
  const fingerprints = {};
  let plan, ignored, conflicts, stateConflicts, scanned, complete, cp1252, readAll, missing = {}, goneIds = [];
  await withPgnLock(async () => {
    ({ plan, ignored, conflicts, stateConflicts, scanned, complete, cp1252, readAll } = await fsync.planSync(
      backend, rec.ref, rec.fingerprints || {}, id => store.getDeck(id),
      { onChanged: () => { if(!say) showLoading(true); },
        onProgress: (done, total) => say ? say(`Reading your folder… ${done} / ${total}`)
                                         : showLoading(true, .6 * done / total) }));

    const toBuild = plan.filter(p => p.changed).length;
    let building = 0;
    for(const p of plan){
      fingerprints[p.id] = p.fingerprint;
      const existing = await store.getDeck(p.id);

      if(!p.changed){
        // Nothing to rebuild, but the folder may still have moved underneath a deck
        // stored in an older record (or one whose opening folder was renamed). Its progress
        // file is written from folderDir, so a stale one would put the file in the
        // wrong place — correct it without touching the cards.
        let rec = existing;
        if(rec && rec.folderDir !== p.dir){
          // Carried forward rather than only written: the rebuild below starts from this
          // record, and starting from the stale one would put the old path straight back.
          rec = { ...rec, folderDir: p.dir, folderPath: p.folderPath };
          await store.putDeck(rec);
        }
        // A deck is rebuilt when its FILES change, which is right for the repertoire and
        // wrong for the app: a version of Tabiya that puts something new on a card would
        // never show it for a deck the user had not happened to edit. The stored sources are
        // the same text the folder holds, so rebuilding from them costs one pass and no
        // reading — see BUILD_V in repertoire.js.
        if(rec && rec.buildV !== BUILD_V && (rec.sources || []).length){
          await yieldToUI();               // one deck's parse is one blocking chunk
          await rebuildStored(rec);
        }
        continue;
      }

      if(say){
        say(`Preparing your openings… ${++building} / ${toBuild}`);
      } else showLoading(true, .6 + .4 * building++ / toBuild);
      await yieldToUI();                 // one deck's parse is one blocking chunk
      let built;
      try { built = buildDeck(p.sources, p.color); }
      catch(e){ failed.push(`${p.opening}: ${e.message}`); continue; }

      await store.putDeck({
        id: p.id, opening: p.opening, color: p.color, buildV: built.buildV,
        cards: built.cards, lines: built.lines, sources: p.sources,
        created: existing?.created || new Date().toISOString(),
        stats: built.stats, problems: built.errors || [],
        origin: 'folder', folderPath: p.folderPath, folderDir: p.dir
      });
      (existing ? updated : created).push(p.opening);
    }

    // `conflicts` rides on the sync record because that is where the folder's own facts
    // live, and the home screen already reads it. Recomputed on every scan, so resolving
    // one at a keyboard clears the banner at the next sync with nothing else to press.
    //
    // 3.3: a deck goes only when TWO scans in a row miss it. The first miss is noted in the
    // sync record (`missing`: deck id → when) and a second scan follows shortly; a provider
    // that listed the folder short once (a slow SD card, a half-synced share) costs nothing.
    // A listing that found no PGN at all, or stopped at the file cap, removes nothing.
    const now = new Date().toISOString();
    const latest = (await store.getSync()) || rec;     // a write may have updated it meanwhile
    if(scanned > 0 && complete !== false){
      const present = new Set(plan.map(p => p.id));
      for(const d of await store.listDecks()){
        if(present.has(d.id)) continue;
        if(latest.missing?.[d.id]) goneIds.push(d.id);
        else missing[d.id] = now;
      }
    } else missing = { ...(latest.missing || {}) };    // nothing learned: keep the notes
    await store.putSync({ ...latest, fingerprints, conflicts, missing, lastScan: now });
  });
  if(Object.keys(missing).length && scanned > 0 && complete !== false)
    setTimeout(() => { void runSync().catch(() => {}); }, 15000);

  // ---- openings that have left the folder ----
  //
  // A deck whose PGNs have gone is removed from the app: the folder is the single source
  // of truth for what the repertoire contains.
  //
  // What must never happen is decks being deleted because a SCAN went wrong: an empty
  // folder and a provider having a bad morning look identical from here, so the choice
  // of what goes is made above, inside the lock (two scans in a row, a full listing),
  // and emptying the repertoire deliberately is already one tap per deck.
  const removed = [], removedIds = new Set();
  for(const id of goneIds){
    const deck = await store.getDeck(id);
    if(!deck) continue;
    // Only the copies in the older .tabiya/ locations: the deck's own file went with its
    // folder, or stays in it for the PGNs to come back to.
    if(canWrite) await FS.removeDeckState(backend, rec.ref, deck.id);
    await store.deleteDeck(deck.id);
    removed.push(deck.opening);
    removedIds.add(deck.id);
  }

  // ---- the per-deck progress files (the shared ones went first, above) ----
  const progressMerged = await mergeFolderState(backend, rec, plan, canWrite, stateConflicts);

  // Where each bookmark's position actually sits, recomputed against the PGN files as
  // they are NOW. Only worth doing when a deck was rebuilt — otherwise the answer
  // cannot have changed.
  if(created.length || updated.length){
    try {
      const marks = await store.getBookmarks();
      const fixed = await refreshPlaces(marks);
      if(fixed.changed){
        bookmarkList = await store.putBookmarks(fixed.list, marks);
        if(canWrite) await exportBookmarks(fixed.list);
      }
    } catch { /* the bookmark screen repairs what it can when it opens */ }
  }

  // A removed deck's bookmarks go with it. This has to run AFTER the merge above, which
  // unions the folder's copy back in and would otherwise restore them — and outside its
  // try, because a merge that failed part-way is exactly when a stale bookmark is left
  // behind, and this sync is the only one that knows which decks just went.
  if(removedIds.size){
    try {
      await dropBookmarksFor(removedIds, canWrite);
    }
    catch { /* the deck is gone either way; a stray mark is cosmetic */ }
  }

  // Decks changed under the markers: re-walk them for the home banners. Detection
  // only — a write still needs its tap. Deliberately not awaited; the summary line
  // should not wait for a full-folder walk.
  if(created.length || updated.length || removed.length)
    void refreshTabState();

  const bits = [];
  // `problemBits` is a subset of `bits`, in the same words: something the folder holds
  // that Tabiya could not use. A deck appearing or disappearing is NOT one — that is
  // the folder doing what you told it to, and the deck list below already shows it.
  const problemBits = [];
  const both = b => { bits.push(b); problemBits.push(b); };
  if(created.length) bits.push(`added ${created.join(', ')}`);
  if(updated.length) bits.push(`updated ${updated.join(', ')}`);
  if(removed.length) bits.push(`removed ${removed.join(', ')} (gone from the folder)`);
  if(failed.length)  both(`failed on ${failed.join('; ')}`);
  // Per-FILE problems, as opposed to a deck that would not build at all. Counted
  // rather than named: the deck screen names them, and this line has to stay one line.
  const built = await store.listDecks();
  const problems = kind => built.reduce(
    (n, d) => n + (d.problems || []).filter(kind).length, 0);
  const unreadable = problems(e => e[1] === 'PARSE');
  const unplayable = problems(e => e[1] !== 'PARSE');
  if(unreadable) both(`${plural(unreadable, 'PGN file')} could not be read`);
  if(unplayable) both(`${plural(unplayable, 'move')} could not be played`);
  if(ignored.length) both(`${plural(ignored.length, 'file')} outside White/ or Black/ ignored`);
  // Conflict copies are NOT repeated here: they have their own banner on the home
  // screen, with the paths in it, directly above this one. Saying it twice in two
  // different wordings is how a screen stops being read.
  if(conflicts.length)
    bits.push(`⚠️ ${plural(conflicts.length, 'sync conflict copy', 'sync conflict copies')} skipped`);
  if(progressMerged) bits.push('progress merged from the folder');
  // Windows-1252 files (not awaited: it can be a dialog).
  if(canWrite) void handleCp1252(backend, rec.ref, cp1252, readAll).catch(() => {});
  if(bookmarksMerged) bits.push(`${plural(bookmarksMerged, 'bookmark')} from the folder`);
  // A read-only folder is not in this summary: the home screen shows a warning banner
  // at the top, where it cannot be missed.

  // TWO answers, not one. `text` is the whole story, and it is only ever shown
  // where you asked for it — after choosing a folder. `problems` is the part that is
  // worth speaking up about unasked: a file that will not parse, a move that will not
  // play, a deck that failed. Everything else — decks added, progress merged — is the
  // app doing its job, and the rule for the home screen is that it says nothing then.
  //
  // `changed` is for the folder poll, which redraws only when the folder actually
  // brought something: a redraw every minute for nothing would reset the scroll under you.
  return {
    text: bits.length ? 'Folder sync: ' + bits.join(' · ') + '.' : 'Folder sync: no changes.',
    problems: problemBits.length ? '⚠️ ' + problemBits.join(' · ') + '.' : '',
    changed: sharedChanged || progressMerged || wasGone || tookTrouble()
             || !!(created.length || updated.length || removed.length)
  };
}

// Runs after the home screen is already on screen, so a slow folder never delays boot.
async function syncOnLaunch(){
  const rec = await store.getSync();
  if(!rec) return;
  try {
    await readingFolder(async () => {
      const { problems } = await runSync();
      lastScanAt = Date.now();        // a resume moments later must not scan again
      // Always redraw: a sync with nothing to report can still have found the folder
      // read-only, or moved a number the screen is showing. It just does so in silence, and
      // BEFORE the buttons come back: a redraw after that took the first tap with it.
      if(route.screen === 'home') await homeWithMessage('', problems);
    });
  } catch(e){ await sayFailed(e); }
}

// ================================================================
// Settings
// ================================================================
// Compile-time constants (see vite.config.js). Safe here and nowhere near safe in
// general: the Android build runs vite, cap sync and Gradle in one go, so the
// assets inside an APK are always from the same build as its versionName.
const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
const APP_BUILD   = typeof __APP_BUILD__   === 'string' ? __APP_BUILD__   : '0';

async function renderSettings(){
  // Both numbers, because they answer different questions: the name is what a user reads
  // in a release note, the build is what tells two APKs of the same name apart.
  $('versionname').textContent = 'Tabiya ' + APP_VERSION;
  $('versionbuild').textContent = `· build ${APP_BUILD}`;
  for(const r of document.querySelectorAll('input[name=theme]')) r.checked = r.value === settings.theme;
  $('movesounds').checked = settings.sounds !== false;
  segFor($('movesounds'));
  drawVolume();
  for(const r of document.querySelectorAll('input[name=boardlink]')) r.checked = r.value === (settings.boardLink || 'fen');
  $('dailytarget').value = String(settings.dailyTarget ?? 0);
  $('pgnencoding').value = encodingMode();
  $('shortline').value = String(shortLineMove());
  { const t = moveNagPawns(); for(const k of ['inaccuracy', 'mistake', 'blunder']) $('nag-' + k).value = t[k].toFixed(1); }
  $('trashdays').value = String(settings.trashDays ?? 30);
  $('anamin').value = String(anaMin());
  $('anaplus').value = String(anaPlus());
  // 0 to 5 — the label reads "in every 10", so anything above 5 would be asking for more
  // new moves than reviews, which is not a mix and is not what the words promise.
  const mixSel = clear($('newmix'));
  for(const n of [0, 1, 2, 3, 4, 5]) mixSel.appendChild(new Option(String(n), String(n)));
  mixSel.value = String(S.clampMix(settings.newMix));
  $('learnmode').value = S.learnModeOf(settings);
  $('showtips').checked = settings.showTips !== false;
  segFor($('showtips'));
  drawSettingsTabs();
  // The choices are the shell's, not this file's — a desktop offers depths a phone
  // would not, and reads them from a key of its own. Rebuilt on every visit because a
  // sync can change the value under the screen.
  const depthSel = clear($('enginedepth'));
  // The shell's default IS its recommendation (the desktop measures its speed).
  for(const d of E.depthChoices())
    depthSel.appendChild(new Option(d === E.defaultDepth() ? `${d} (recommended)` : String(d), String(d)));
  // From the ENGINE, not straight from the setting: a stored depth can be one this
  // engine does not offer (the desktop's list changes with the binary it is using), and
  // setDepth has already clamped it to the nearest. Showing the raw setting would leave
  // the box blank while the drill searched at something else.
  E.setDepth(settings[E.depthSetting()] ?? E.defaultDepth());
  depthSel.value = String(E.getDepth());
  renderEngineExtras();
  // The entire Engine fieldset is removed where nothing can ever answer — the switch,
  // the depth and the hints all describe a Stockfish that is not there and cannot be.
  // Where one COULD be set up, the controls stay and are grayed instead.
  const eng = E.hasEngine();
  $('enginefield').hidden = !engineOffered();
  $('enginedepth').disabled = !eng;
  $('enginedepth').closest('.acc').classList.toggle('disabled', !eng);
  // Not in Settings itself: "do it in Settings" read oddly there, and the
  // shell's own line above ("No engine — …") already says it.
  $('engineneeded').hidden = eng || !engineOffered() || !!$('engineextra').childElementCount;
  $('engineneeded').textContent = ENGINE_MISSING;
  // The engine hints are behind the ?, whether or not an engine exists.
  // No Bookmarks / Omitted suggestions buttons here: Bookmarks is a fixed button on the
  // home screen, and every deck screen links to its own omissions.
  $('settingsmsg').textContent = '';
  $('syncmsg').textContent = '';

  const kind = fsync.backendKind();
  const rec = await store.getSync();
  const avail = kind !== 'none';

  $('syncpick').disabled = !avail;

  const at = clear($('syncfolder'));
  if(rec) setIconLabel(at, 'folder', fsync.folderLabel(rec.ref));
  else at.textContent = 'No folder chosen';

  let status = avail ? '' : 'Choosing a folder needs Android, or a desktop Chromium browser.';
  if(rec){
    const backend = fsync.backendFor(rec.ref);
    if(backend?.canWrite && !(await backend.canWrite(rec.ref)))
      status = 'The folder is read-only, so progress cannot be saved into it yet — ' +
               'choose it again to grant write access.';
  }
  $('syncstatus').hidden = !status;
  $('syncstatus').textContent = status;
}

// ---------------- the ? buttons ----------------
// The rule for this screen: the control carries one sentence at most,
// and everything else waits behind a ?. So each ? names a hidden .helptext block next
// to its own control, and this copies it into the overlay. One handler, delegated, so
// adding a ? is adding markup — there is nothing to remember to wire up.
//
// The title comes from the fieldset's legend unless the button overrides it, which is
// what a second ? inside one fieldset (Engine / Search depth) needs.
function openHelp(btn){
  const src = $(btn.dataset.help);
  if(!src) return;                        // a typo in data-help must not blank the screen
  const legend = btn.closest('fieldset')?.querySelector('legend');
  // textContent would drag the ? itself into the title: the button is inside the legend.
  const fromLegend = legend
    ? [...legend.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim()
    : '';
  $('helptitle').textContent = btn.dataset.title || fromLegend || 'About this';
  const body = clear($('helpbody'));
  for(const node of src.children) body.appendChild(node.cloneNode(true));
  // A SHELL can add to a help text it does not own the markup for: anything marked
  // .helpextra[data-for="<this help id>"] is appended after it. The desktop's engine row
  // is why this exists — it explains a Stockfish only that shell knows about, in a
  // paragraph that changes with the binary chosen, and on screen it would be the longest
  // thing on the Settings screen by some distance, so it belongs behind the ?.
  for(const extra of document.querySelectorAll(`.helpextra[data-for="${btn.dataset.help}"]`))
    for(const node of extra.children) body.appendChild(node.cloneNode(true));
  $('helpoverlay').hidden = false;
}

$('settings').addEventListener('click', e => {
  const btn = e.target.closest('.qmark');
  if(btn) openHelp(btn);
});
// The notices of everything Tabiya is built on: their licenses ask for them to travel with
// the app. The text is loaded only when asked for.
$('licenses').addEventListener('click', async () => {
  const { default: text } = await import('../../THIRD-PARTY-NOTICES.txt?raw');
  $('helptitle').textContent = 'Open-source licenses';
  const pre = document.createElement('pre');
  pre.className = 'notices';
  pre.textContent = text;
  clear($('helpbody')).appendChild(pre);
  $('helpoverlay').hidden = false;
  $('helpoverlay').querySelector('.overlaycard').scrollTop = 0;
});
$('helpclose').addEventListener('click', () => { $('helpoverlay').hidden = true; });
$('helpoverlay').addEventListener('click', e => {
  if(e.target === $('helpoverlay')) $('helpoverlay').hidden = true;
});

$('settingsback').addEventListener('click', goBack);

for(const r of document.querySelectorAll('input[name=theme]')){
  r.addEventListener('change', () => saveSettings({ theme: r.value }));
}
$('movesounds').addEventListener('change', async e => {
  await saveSettings({ sounds: e.target.checked });
  drawVolume();
  playMove();
});
// Heard at every step of the slider; saved, and so synced, when it is let go.
function drawVolume(){
  const v = Math.min(100, Math.max(10, Number(settings[VOLUME_KEY()]) || 50));
  $('soundvolume').value = String(v);
  $('soundvolumeval').textContent = `${v}%`;
  $('soundvolume').disabled = settings.sounds === false;
  $('volumerow').classList.toggle('disabled', settings.sounds === false);
}
$('soundvolume').addEventListener('input', e => {
  $('soundvolumeval').textContent = `${e.target.value}%`;
  setSounds(settings.sounds, e.target.value);
  playMove();
});
$('soundvolume').addEventListener('change', e => saveSettings({ [VOLUME_KEY()]: Number(e.target.value) }));
for(const r of document.querySelectorAll('input[name=boardlink]')){
  r.addEventListener('change', () => saveSettings({ boardLink: r.value }));
}

$('trashdays').addEventListener('change', async e => {
  const v = clampAna(e.target.value, 0, 999, 30);
  e.target.value = String(v);
  await saveSettings({ trashDays: v });
});
$('shortline').addEventListener('change', async e => {
  const v = clampAna(e.target.value, 0, 99, 15);
  e.target.value = String(v);
  await saveSettings({ shortLine: v });
});
// Move symbols: each value above the one before, 0.1 to 10 pawns.
for(const k of ['inaccuracy', 'mistake', 'blunder']){
  $('nag-' + k).addEventListener('change', async e => {
    const next = { ...moveNagPawns(), [k]: Math.round(Number(e.target.value) * 100) / 100 };
    if(!(next.inaccuracy >= 0.1 && next.inaccuracy < next.mistake && next.mistake < next.blunder && next.blunder <= 10)){
      e.target.value = moveNagPawns()[k].toFixed(1);
      $('settingsmsg').textContent = 'Each value must be above the one before, from 0.1 to 10 pawns.';
      return;
    }
    $('settingsmsg').textContent = '';
    await saveSettings({ moveNags: next });
  });
}
$('nagdefaults').addEventListener('click', async () => {
  await saveSettings({ moveNags: { ...MOVE_NAG_DEFAULTS } });
  for(const k of ['inaccuracy', 'mistake', 'blunder']) $('nag-' + k).value = MOVE_NAG_DEFAULTS[k].toFixed(1);
});
$('anamin').addEventListener('change', async e => {
  const v = clampAna(e.target.value, 2, 99, 15);
  e.target.value = String(v);
  await saveSettings({ anaMin: v });
});
$('anaplus').addEventListener('change', async e => {
  const v = clampAna(e.target.value, 1, 40, 5);
  e.target.value = String(v);
  await saveSettings({ anaPlus: v });
});

$('dailytarget').addEventListener('change', async e => {
  let v = parseInt(e.target.value, 10);
  if(!isFinite(v) || v < 0) v = 0;
  v = Math.min(999, v);
  e.target.value = String(v);
  await saveSettings({ dailyTarget: v });
});

// Like the drill order below, this takes effect on the NEXT session: the queue is cut
// when a deck opens, and re-cutting it under someone mid-line would move them somewhere
// else in it with nothing on screen saying why. Settings is a screen you leave the drill
// to reach, so there is no case where the delay is a surprise.
// On = both tours again, from the start; the next visit to home or a deck shows its own.
$('showtips').addEventListener('change', async e => {
  await saveSettings({ showTips: e.target.checked, tipsSeen: [] });
});

// "Always convert to UTF-8" converts the folder's Windows-1252 files now (the choice is the
// tap). "Always ask" starts afresh: the files kept before are asked about again.
$('pgnencoding').addEventListener('change', async e => {
  const v = ['utf8', 'keep'].includes(e.target.value) ? e.target.value : 'ask';
  await saveSettings({ pgnEncoding: v, encodingKept: [] });
  if(v === 'utf8') await convertAndSay();
  if(v === 'ask'){
    try { localStorage.removeItem(LS_ENC_CHECKED); } catch { /* the next new file asks */ }
    await runSync().catch(() => {});
  }
});

$('learnmode').addEventListener('change', async e => {
  if(!S.LEARN_MODES.includes(e.target.value)) return;
  await saveSettings({ learnMode: e.target.value });
});
$('newmix').addEventListener('change', async e => {
  const v = S.clampMix(e.target.value);
  e.target.value = String(v);
  await saveSettings({ newMix: v });
});

// Depth is the one engine knob left, and it is a real trade: on one thread each step
// costs time the user waits for after a wrong answer. The user gets the choice rather than
// a number chosen for them — a fixed list, because anything finer is false precision.
$('enginedepth').addEventListener('change', async e => {
  const v = parseInt(e.target.value, 10);
  const key = E.depthSetting();
  await saveSettings({ [key]: E.depthChoices().includes(v) ? v : E.defaultDepth() });
  e.target.value = String(settings[key]);
});

// The same switch as the one above the board, mirrored here so it is findable when you
// are not mid-drill.

$('syncpick').addEventListener('click', async () => {
  const backend = fsync.backendFor(null);
  if(!backend){ $('syncmsg').textContent = 'Not available on this device.'; return; }
  try {
    // The one place the WHOLE summary is still shown: you just pointed the app at a
    // folder, so what it found in there is the answer to what you did.
    const { text } = await pickAndRead(backend, $('syncmsg'));
    await renderSettings();
    setMsg($('syncmsg'), text);
  } catch(e){
    // The picker throws AbortError when dismissed; that is not a failure worth shouting about.
    $('syncmsg').textContent = e?.name === 'AbortError' ? '' : 'Could not read that folder: ' + (e.message || e);
  }
});

// Deliberate: no "Sync now" or "Re-read my PGN files" button. The app already does that
// work on launch and on resume — runSync(), and refreshTabState() for any deck whose files changed.

// ================================================================
// Boot
// ================================================================
// There is no console on a phone: surface failures in whichever screen is open
// rather than letting a rejected promise disappear.
window.addEventListener('unhandledrejection', e => {
  const target = !$('settings').hidden ? 'settingsmsg'
               : !$('deck').hidden ? 'deckmsg'
               : !$('home').hidden ? 'homemsg' : null;
  const msg = 'Something went wrong: ' + (e.reason?.message || e.reason);
  // In the app's own dialog, never the system one.
  if(target) $(target).textContent = msg; else void askConfirm(msg, { cancel: null });
});

// The app is folder-only: decks made by hand (an older kind of deck) have no folder to live
// in and are removed once. Their progress goes with them; any position also present in a folder deck keeps its
// scheduling anyway, because progress is keyed by FEN.
async function wipeManualDecks(){
  for(const d of await store.listDecks()){
    if(d.origin !== 'folder'){
      await store.deleteDeck(d.id);
      await forgetDeckFingerprint(d.id);
    }
  }
}

// Dev-only handle so the browser test harness can drive a drill without a real
// pointer. `import.meta.env.DEV` is statically false in a production build, so this
// block is dropped from the shipped bundle entirely.
if(import.meta.env.DEV){
  window.__tabiya = {
    get current(){ return current; },
    get deck(){ return deck; },
    get progress(){ return progress; },
    get route(){ return route; },
    get cg(){ return cg; },
    get settings(){ return settings; },
    get mix(){ return mix; },
    get adoptable(){ return adoptable; },
    // Answer the current card without a pointer. Chessground can only be driven
    // through the board element, and the board has no layout at all in a browser pane
    // that never composites — so a harness that had to click would be unable to test
    // the one path that matters most.
    // The card's own last-move replay holds the board for half a second; a real answer
    // arrives as a touch, which skips that hold, so this does the same rather than
    // making every test sleep it out.
    play: uci => { pendingReplay?.(); return onUserMove(uci.slice(0, 2), uci.slice(2, 4)); },
    // The explore screen. `treeMove` exists for the same reason `play` does: the
    // board has no layout at all in a pane that never composites, so a harness that
    // had to click one could not test the live board.
    // The desktop's Settings engine rows, so a harness can empty them and see exactly
    // what ANDROID sees — engineOffered() is not `hasEngine()` and the difference matters.
    __engineRows: extraEngineRows,
    get anaCtx(){ return anaCtx; }, anaPlay: uci => playAnalyzeMove(uci),
    TR, openTree, treeFor, openLineAt, weakRepair, treeMove: uci => onTreeMove(uci.slice(0, 2), uci.slice(2, 4)),
    get treeNode(){ return treeNode; },
    get treeT(){ return treeT; },
    get cgt(){ return cgt; },
    // Chess itself, so a harness can compute legal moves — a fake engine transport has
    // to answer with real ones, and this module already has the only copy in the bundle.
    Chess,
    go, runSync, S, store, buildDeck, fsync, FS, E, BM, findMove, unbookmark,
    renderHome, renderDeck, renderBookmarks, flushFolderSave,
    engineOffered, sayEngineMissing, sayOnDeck, refreshDeckScreen, ENGINE_MISSING,
    bookmarkMove, exportBookmarks,
    refreshPlaces, PW, PF, refreshTabState, undoLastPgnOp,
    promoteEvalBookmarks, promoteWeakBookmarks, promoteCappedBookmarks, promoteShortBookmarks, promoteWonBookmarks, promoteLongBookmarks, saveLineChoices, lineChoices, shortLineMove, writeOkMarkers,
    get tabState(){ return tabState; },
    get sessionOks(){ needDecisions(); return sessionOks; },
    get sessionEvals(){ needDecisions(); return sessionEvals; },
    get treeOks(){ return treeOks; },
    get sessionComments(){ return sessionComments; },
    get treeComments(){ return treeComments; },
    treeCommentCtx,
    openCommentOverlay, saveComment,
    get commentDraft(){ return commentDraft; },
    set commentDraft(v){ commentDraft = v; },
    // The analyze board. Same reason as the three above: no layout in a pane that never
    // composites, so a harness cannot click a square.
    get anaCtx(){ return anaCtx; },
    get cgc(){ return cgc; },
    analyzeMove: uci => onAnalyzeMove(uci.slice(0, 2), uci.slice(2, 4)),
    analyzePick: (i = 0) => $('comparepicks').children[i]?.click(),
    anaStep, settleAnalyze, undoAnalyzeMove, askAnalyzePicks, advanceAnalyze,
    nextBookmarkRoute, analyzeRouteFor, bookmarkOrder,
    writeStubContinuation,
    // Drive the resume path without waiting out the debounce, which is the only part
    // of it a test cannot fake — visibilitychange itself is one dispatch away.
    resumeSync: async () => { lastScanAt = 0; await syncOnResume(); },
    // The same for the once-a-minute check.
    pollFolder: async () => { lastScanAt = 0; await pollFolder(); }
  };
}

(async function init(){
  settings = await store.getSettings();
  thisDevice = await store.deviceId();
  applySettings();
  await wipeManualDecks();
  if(!(await store.getSync())) route = { screen: 'intro' };
  history.replaceState(route, '');
  await render(route);
  launchSync = syncOnLaunch();                    // deliberately not awaited (shellWrites.freshen waits)
  launchSync.finally(launchReadDone);
})();
