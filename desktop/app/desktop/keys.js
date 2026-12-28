// Desktop-only: the keyboard. A settled design, do not reopen:
//
// 1. HOLD Alt and a small letter appears on every control of the screen in front of you;
//    Alt+letter presses it; letting go of Alt takes the letters away. A bare Alt does
//    nothing else (electron/main.js removes the Electron menu bar).
// 2. The letters are CHOSEN BY HAND, per screen, usually the label's first letter, and
//    they never change. They are the table below. A letter shows only while its control
//    exists, is visible and is not disabled.
// 3. Lists: ↑/↓ walk a focus ring through the cards and Enter opens the ringed one. Alt+1…9
//    only on the short lists (candidate moves, Explore's moves): never on a list that can run
//    past nine (decks, sets, bookmarks, the Analysis panel).
// 4. Plain keys: Esc is back (an open overlay closes first), Enter/Space is Next on the
//    drill. ←/→ on the Explorer and Analyze boards are main.js's own handlers, not here.
//    No plain key ever fires while you are typing in a field.
// 5. HOLD F1: the key sheet (freshkeys.js, the same as in FreshAgent): a badge with its key by
//    every control that has one, an arrow to it, and a card by each area for the keys with no
//    control. Letting go of F1 takes them away.
// 6. The top bar's doors work on every screen by letter (Learning, Bookmarks, Analysis; Settings is
//    Ctrl+,); where a screen's own letter is the same, the screen's wins.
//
// ⚠️ Nothing here imports the app. The screen in front of you is read off the DOM (the
// one <section> that is not hidden, or the overlay on top of it), so this file needs no
// seam in the shared main.js and can be unit-tested in Node: the top half is pure data
// and functions, and only installKeys() touches a document.

// ---------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------
// An entry is { key, label, sel, text?, all?, alts? }:
//   sel   a selector; the first visible match is the control.
//   text  a regex on the control's text, for buttons main.js builds without an id.
//   all   every visible match gets a letter: the first takes `key`, the next ones a
//         fallback (see assignKeys) — two 🔒 Lock buttons on a page the files disagree on.
//   alts  the fallbacks to try first, in order, before the label's own letters.
// Where two labels can share a slot but never the screen (Start / Stop in the analysis
// dialog), they are ONE entry with an alternation, so a key means one place on screen.

// ⚠️ Looked up in the whole page: the top bar moves these out of #home, so looking inside
// #home would leave them all dead. Added to every
// screen by resolve(), never to an overlay; a screen's own letter wins (headerFor).
const HEADER = [
  { key: 'L', label: 'Learning',       sel: '#statsbtn' },
  { key: 'B', label: 'Bookmarks',      sel: '#bookmarksbtn' },
  { key: 'A', label: 'Analysis',       sel: '#anqueuebtn' }
  // ⚠️ No Alt letter for Settings: Ctrl+, opens it, the common desktop convention (S is
  // taken by Sort). See onKeyDown.
];

export const SCOPES = {
  // ---- the screens ----
  intro: { title: 'Welcome', keys: [
    { key: 'C', label: 'Choose folder', sel: '#introchoose' }
  ] },
  home: { title: 'Home', keys: [
    { key: 'W', label: 'Warning banner',          sel: '#homewarn' },
    { key: 'C', label: 'Sync conflict copies',    sel: '#conflictsbtn' },
    { key: 'K', label: 'Finished analysis: open the queue', sel: '#anbanners .an-done' },
    { key: 'S', label: 'Sort the decks',          sel: '#decksortsel' },
    { key: 'F', label: 'Filter the decks',        sel: '#decksort .filterbtn' },
    { key: 'T', label: 'Train all (every deck)',      sel: '#homego .learnall' },
    { key: 'D', label: 'Custom training',         sel: '#homego .learnpick' }
  // ⚠️ No `list`: the arrows move between the buttons instead — see HOME_NAV.
  ] },
  // "Custom training": the training sets. ↑/↓ ring the sets (or, adding a line, the sets to add it to); Enter trains
  // the ringed set or adds to it. On one set's page Alt+T trains it.
  pick: { title: 'Custom training', keys: [
    { key: 'T', label: 'Train this set',          sel: '#pickgo' }
  ], list: { label: 'training sets', sel: '#pickbody .setrow, #pickbody .setpick',
             open: '.settrain', verb: 'Train', digits: false } },
  // Train, New moves, Bookmarks and Analyze are not on the deck page (deliberately).
  deck: { title: 'Deck', keys: [
    { key: 'E', label: 'Explore the repertoire',  sel: '#deckexplore' },
    { key: 'V', label: 'Archive / Restore',       sel: '#deckarchive' },
    { key: 'R', label: 'Reset progress',          sel: '#deckreset' },
    { key: 'D', label: 'Delete',                  sel: '#deckdelete' }
  ] },
  history: { title: 'Learning', keys: [
    { key: 'R', label: 'Range (Last …)',          sel: '#historyrangesel' }
  ] },
  bookmarks: { title: 'Bookmarks', keys: [
    { key: 'S', label: 'Sort by',                 sel: '#bookmarksortsel' },
    { key: 'F', label: 'Filter',                  sel: '#bookmarksort .filterbtn' },
    { key: 'P', label: 'Analyze bookmarks',       sel: '#bmprepbtn' }
  // ⚠️ No ringed-card letters here, deliberately: A/D answered only the ringed card, so after
  // Alt+2 they looked broken, and a bookmark must not be deleted by mistake. The keyboard
  // opens a bookmark; Delete stays a click.
  ], list: { label: 'bookmarks', sel: '#bookmarklist .bookmark', open: 'button.bm-done:not(.danger)', verb: 'Review',
             // No Alt+1…9: with dozens of bookmarks they reach only the first nine (deliberate).
             digits: false } },
  drill: { title: 'Drill', keys: [
    { key: 'N', label: 'Next',                    sel: '#next' },
    { key: 'L', label: 'Last move again',         sel: '#replaylast' },
    { key: 'E', label: 'Stockfish on / off',      sel: '#enginetoggle' },
    { key: 'B', label: 'Bookmark',                sel: '#markrow button', text: /Bookmark$/ },
    { key: 'R', label: 'Delete the bookmark',     sel: '#markrow button', text: /^Delete bookmark$/ },
    { key: 'U', label: 'Unlock',                  sel: '#markrow button', text: /Unlock$/ },
    { key: 'K', label: 'Lock',                    sel: '#markrow button', text: /Lock( instead)?$/ },
    { key: 'C', label: 'Comments',                sel: '#commentline' },
    { key: 'T', label: 'Today (the rings)',       sel: '#goalmini' }
  ] },
  compare: { title: 'Review', keys: [
    { key: 'G', label: 'Next move', sel: '#compareactions button', text: /^Next move$/ },
    { key: 'F', label: 'Make it the main line',   sel: '#compareactions button', text: /Make it the main line/ },
    { key: 'S', label: 'Add it as a side line',   sel: '#compareactions button', text: /Add it as a side line/ },
    { key: 'K', label: 'Keep',                    sel: '#compareactions button', text: /Keep/, all: true },
    { key: 'T', label: 'Undo the move',           sel: '#compareactions button', text: /^Undo$|^Take /, all: true },
    { key: 'B', label: 'Best until move / Stop', sel: '#compareactions button.autogo' },
    { key: 'M', label: 'Move number for “until”', sel: '#compareactions input[type=number]' },
    { key: 'U', label: 'Undo the write',          sel: '#comparemsg button.undo' },
    { key: 'N', label: 'Next bookmark',           sel: '#comparemsg button.nextbm' }
  ], list: { label: 'candidate moves', sel: '#comparepicks > button' } },
  tree: { title: 'Explorer', keys: [
    { key: 'C', label: 'Comments',                sel: '#treecomment' },
    { key: 'W', label: 'Other ways here',         sel: '#treeways' },
    { key: 'D', label: 'Your files disagree — compare', sel: '#treeconflict' },
    { key: 'M', label: '+ More moves',            sel: '#treemore' },
    { key: 'L', label: 'Lock / unlock your move', sel: '#treelock button', all: true, alts: ['K'] },
    { key: 'B', label: 'Bookmark / delete bookmark', sel: '#treebookmark' },
    { key: 'P', label: 'Practice this variant',   sel: '#treepractice' },
    { key: 'A', label: 'Add to custom training',  sel: '#treeaddset' }
  ], list: { label: 'moves', sel: '#treerows > .treerow' } },
  settings: { title: 'Settings', keys: [
    { key: 'C', label: 'Choose folder',           sel: '#syncpick' },
    { key: 'D', label: 'Theme: dark',             sel: 'input[name=theme][value=dark]' },
    { key: 'L', label: 'Theme: light',            sel: 'input[name=theme][value=light]' },
    { key: 'Y', label: 'Theme: system',           sel: 'input[name=theme][value=system]' },
    { key: 'G', label: 'Daily goal',              sel: '#dailytarget' },
    { key: 'N', label: 'New moves',               sel: '#newmix' },
    { key: 'T', label: 'Tips',                    sel: '#showtips' },
    { key: 'E', label: 'Engine on / off',         sel: '#engineonoff' },
    { key: 'S', label: 'Choose Stockfish',        sel: '#desktopengine button', text: /^Choose Stockfish/ },
    { key: 'O', label: 'Forget this engine',      sel: '#desktopengine button', text: /^Forget this engine/ },
    { key: 'P', label: 'Search depth',            sel: '#enginedepth' },
    { key: 'M', label: 'MCP server',              sel: '#mcpmode' }
  ] },

  // ---- the overlays, which take the keyboard while they are up ----
  analyze: { title: 'Analyze this deck', keys: [
    { key: 'S', label: 'Start / Add to the queue / Stop / Remove', sel: '.an-actions button',
      text: /^(Start|Add to the queue|Stop|Remove from the queue)$/ },
    { key: 'A', label: 'Add all decks to the queue', sel: '.an-actions button', text: /^Add all decks/ },
    { key: 'P', label: 'Pause all',               sel: '.an-actions button', text: /Pause/ },
    { key: 'R', label: 'Resume all',              sel: '.an-actions button', text: /Resume/ },
    { key: 'Q', label: 'Show the queue',          sel: '.an-actions button', text: /^Show the queue$/ },
    { key: 'K', label: 'Bookmarks',               sel: '.an-actions button', text: /^Bookmarks$/ },
    { key: 'D', label: 'Depth',                   sel: '.an-row select', nth: 0 },
    { key: 'N', label: 'Searches at once',        sel: '.an-row input[type=number]' },
    { key: 'C', label: 'Bookmark when it costs',  sel: '.an-row select', nth: 1 },
    { key: 'L', label: 'Find lines that reach',   sel: '.an-row select', nth: 2 },
    { key: 'F', label: 'Also fill in missing second-best moves', sel: '.an-check input[type=checkbox]' }
  ] },
  // The ring walks the deck rows first (Space ticks one, Enter = its Analyze), then the
  // queue's rows, whose ringed-row letters are below.
  // ⚠️ A SCREEN (#analysis), not an overlay scope; the analyze dialog's scope is `analyze`.
  analysis: { title: 'Analysis', keys: [
    { key: 'A', label: 'Analyze the selected decks (all when none is)', sel: '.an-page .an-qtop button',
      text: /^Analyze (all|\d+)…/ },
    { key: 'C', label: 'Clear selection',         sel: '.an-page .an-qtop button', text: /^Clear selection$/ },
    { key: 'S', label: 'Sort by',                 sel: '#ansortsel' },
    { key: 'F', label: 'Filter',                  sel: '.an-page .an-qfilter .filterbtn' },
    // The queue is a section of this page, not a page of its own.
    { key: 'P', label: 'Pause all / Resume all', sel: '.an-qpage > .an-actions button', text: /(Pause|Resume) all/ },
    { key: 'Q', label: 'Quickest first',         sel: '.an-qfilter .an-qquick' },
    { key: 'T', label: 'Move to the top',        sel: '.an-qpage > .an-actions button', text: /^Move to top$/ },
    { key: 'B', label: 'Move to the bottom',     sel: '.an-qpage > .an-actions button', text: /^Move to bottom$/ }
  ] },
  // A Long line or a Smart Trim bookmark. ← → walk the line (main.js).
  trim: { title: 'Trim', keys: [
    { key: 'E', label: 'End here',                sel: '#trimactions button', text: /^End here$/ },
    { key: 'K', label: 'Keep',                    sel: '#trimactions button', text: /Keep/ },
    { key: 'D', label: 'Delete the move and its line', sel: '#trimactions button', text: /^Delete / },
    { key: 'U', label: 'Undo',                    sel: '#trimmsg button.undo' },
    { key: 'N', label: 'Next bookmark',           sel: '#trimmsg button.nextbm' }
  ] },
  comments: { title: 'Comments', keys: [
    { key: 'A', label: 'Add a comment',           sel: '#commentlist button', text: /Add a comment/ },
    { key: 'E', label: 'Edit',                    sel: '#commentlist button', text: /^Edit$/, all: true },
    { key: 'D', label: 'Delete',                  sel: '#commentlist button', text: /^Delete$/, all: true },
    { key: 'S', label: 'Save',                    sel: '#commentlist button', text: /^Save$/ },
    { key: 'C', label: 'Cancel',                  sel: '#commentlist button', text: /^Cancel$/ }
  ] },
  help: { title: 'Help', keys: [] },
  ringkey: { title: 'Today', keys: [] },
  tour: { title: 'Tips', keys: [
    { key: 'N', label: 'Next / Done',             sel: '.tipcard .tipnext' },
    { key: 'S', label: 'Skip tips',               sel: '.tipcard .tipskip' }
  ] },
  promotion: { title: 'Promotion', keys: [] }
};

/** The top bar's doors a screen gets: all five, but for a letter the screen already uses (its
 *  own keys, its list's card actions). None on the welcome screen or an overlay. */
export function headerFor(name){
  const s = SCOPES[name];
  if(!s || !SCREEN_NAMES.includes(name) || name === 'intro') return [];
  const taken = new Set([...s.keys, ...(s.list?.actions || [])].map(k => k.key));
  return HEADER.filter(k => !taken.has(k.key));
}

/** The keys with no control of their own, for the F1 cards: { board, list } rows, each
 *  [keys, what]. Never a key that explains itself (arrows, Enter, Esc). */
export function areaRows(name){
  const out = {};
  if(BOARD_SCREENS[name]) out.board = [['Home / End', 'Start / end of the line'], ['Mouse wheel', 'Back / forward, on the board']];
  if(name === 'analysis') out.list = [['Shift+↑ / Shift+↓', 'Select more'], ['Ctrl+A', 'Select all'],
    ['Ctrl+↑ / Ctrl+↓', 'Move the selected items'], ['Space', 'Pause or resume them'],
    ['Delete', 'Remove them'], ['Ctrl+Z', 'Undo']];
  return out;
}
const BOARD_SCREENS = { compare: '#compareboard', trim: '#trimboard', tree: '#treeboard' };

export const SCREEN_NAMES = ['intro', 'home', 'deck', 'drill', 'settings', 'history', 'bookmarks',
                             'compare', 'tree', 'analysis', 'pick', 'trim'];

// ---------------------------------------------------------------------------------
// The pure part: key names and the collision fallback
// ---------------------------------------------------------------------------------

/** 'A'…'Z' or '1'…'9' for a key event, else null. e.code first — it names the PHYSICAL
 *  key, so the letters are where the badges say on any layout (Spanish included), and Alt does not
 *  turn e.key into a dead key or a symbol on the way. e.key is the fallback for an event
 *  that carries no code. */
export function normKey(e){
  const c = e.code || '';
  let m = /^Key([A-Z])$/.exec(c);
  if(m) return m[1];
  m = /^(?:Digit|Numpad)([1-9])$/.exec(c);
  if(m) return m[1];
  const k = (e.key || '').toUpperCase();
  return /^[A-Z1-9]$/.test(k) ? k : null;
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The letter each item gets, in order. Items are { key, label, alts? }, one per control
 *  on screen, in table order (and DOM order within an `all` entry).
 *
 *  Two passes, so a fixed letter never moves: first every item that can have its own key
 *  takes it — a later static entry beats an earlier duplicate — and only then do the
 *  losers look for a fallback: their `alts`, then the letters of their label (word
 *  initials first, then the rest), then the alphabet. Deterministic: the same controls
 *  always get the same letters. `taken` holds letters already in use (a ringed card's
 *  actions sit beside the screen's own keys). */
export function assignKeys(items, taken = []){
  const used = new Set(taken);
  const out = items.map(it => {
    if(it.key && !used.has(it.key)){ used.add(it.key); return it.key; }
    return null;
  });
  items.forEach((it, i) => {
    if(out[i]) return;
    const words = String(it.label || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
    const cands = [...(it.alts || []), ...words.map(w => w[0]), ...words.join(''), ...LETTERS];
    const free = cands.find(c => LETTERS.includes(c) && !used.has(c));
    if(free){ used.add(free); out[i] = free; }
  });
  return out;
}

// ---------------------------------------------------------------------------------
// The DOM part
// ---------------------------------------------------------------------------------

const $ = id => document.getElementById(id);
const isOpen = n => !!n && !n.hidden;

/** Which table applies: the overlay on top, else the screen. */
function currentScope(){
  if(document.querySelector('.tipcard')) return 'tour';
  const an = [...document.querySelectorAll('.an-overlay')].pop();
  if(an) return 'analyze';
  if(document.querySelector('.promo')) return 'promotion';
  if(isOpen($('commentoverlay'))) return 'comments';
  if(isOpen($('helpoverlay'))) return 'help';
  if(isOpen($('ringkey'))) return 'ringkey';
  return SCREEN_NAMES.find(s => isOpen($(s))) || null;
}

/** Where a scope's selectors are looked up: inside the overlay when there is one. */
function scopeRoot(name){
  if(name === 'analyze') return [...document.querySelectorAll('.an-overlay')].pop();
  if(name === 'comments') return $('commentoverlay');
  if(SCREEN_NAMES.includes(name)) return $(name);
  return document;
}

/** A control a person can see and press. Inputs are judged by their label, because a
 *  switch's checkbox may be drawn by its label rather than by itself. */
function anchorOf(n){
  return n.matches('input, select') ? (n.closest('label') || n) : n;
}
function usable(n){
  if(!n || !n.isConnected || n.disabled || n.getAttribute('aria-disabled') === 'true') return false;
  const a = anchorOf(n);
  if(a.closest('[hidden]') || !a.getClientRects().length) return false;
  return getComputedStyle(a).visibility !== 'hidden';
}

function matches(root, entry){
  let found = [...root.querySelectorAll(entry.sel)];
  if(entry.nth !== undefined) found = found.slice(entry.nth, entry.nth + 1);
  if(entry.text) found = found.filter(n => entry.text.test(n.textContent.trim()));
  found = found.filter(usable);
  return entry.all ? found : found.slice(0, 1);
}

/** Every live control of the scope with its letter or digit: [{ el, key }]. */
function resolve(name){
  const s = SCOPES[name], root = scopeRoot(name);
  if(!s || !root) return [];
  const items = [];
  for(const entry of s.keys)
    for(const el of matches(root, entry)) items.push({ el, key: entry.key, label: entry.label, alts: entry.alts });
  for(const entry of headerFor(name))
    for(const el of matches(document, entry)) items.push({ el, key: entry.key, label: entry.label });
  const keys = assignKeys(items);
  const out = items.map((it, i) => ({ el: it.el, key: keys[i] })).filter(x => x.key);

  const cards = listCards(name);
  if(cards.length){
    if(s.list.digits !== false)
      cards.slice(0, 9).forEach((card, i) => out.push({ el: card, key: String(i + 1), card: true }));
    // A card's own buttons act on the RINGED card — the first one until a ring is moved.
    const card = cards[ring.index] || cards[0];
    const acts = [];
    for(const entry of s.list.actions || [])
      for(const el of matches(card, entry)) acts.push({ el, key: entry.key, label: entry.label, alts: entry.alts });
    const ak = assignKeys(acts, out.map(x => x.key));
    acts.forEach((a, i) => ak[i] && out.push({ el: a.el, key: ak[i] }));
  }
  return out;
}

function listCards(name){
  const l = SCOPES[name]?.list, root = scopeRoot(name);
  if(!l || !root) return [];
  return [...root.querySelectorAll(l.sel)].filter(n => !n.closest('[hidden]') && n.getClientRects().length);
}

/** Press a control: a button or a switch is clicked; a field is focused. */
function activate(n){
  if(n.matches('select, input:not([type=checkbox]):not([type=radio]), textarea')){
    n.focus();
    if(n.select && n.matches('input')) n.select();
    if(n.matches('select')) try { n.showPicker(); } catch { /* focus is enough */ }
    return;
  }
  n.click();
}

/** Open a card: its `open` control, or the card itself when it is the button. */
function openCard(name, card){
  const l = SCOPES[name].list;
  if(l.open === null) return;
  const target = l.open && !card.matches('button') ? card.querySelector(l.open) : card;
  if(target && usable(target)) activate(target);
}

// ---- home: the arrows walk the buttons ----
// Alt+1…9 reach only nine decks, so the arrow keys move between the buttons: down to the
// next Learn button down, right to the details button, right again to the Learn button of
// the other deck column. Built as spatial movement — each arrow goes to the NEAREST button that way,
// leaning on the straight line — which gives exactly that on two columns, still works on
// one, and reaches the Today card's Learn buttons too. Real focus, so Enter / Space press it.
const HOME_NAV = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
// And the folded Archived section — its summary (Enter opens it), then its buttons.
const HOME_BUTTONS = '#homego button, #decklist .deckcard .deckacts button, '
  + '#archived > summary, #archivedlist button';
const centre = n => { const r = n.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
function moveHome([dx, dy]){
  const all = [...document.querySelectorAll(HOME_BUTTONS)]
    .filter(n => !n.closest('[hidden]') && n.getClientRects().length);
  if(!all.length) return false;
  const at = all.includes(document.activeElement) ? document.activeElement : null;
  let next = null;
  if(!at) next = all[0];
  else {
    const [x0, y0] = centre(at);
    let best = Infinity;
    for(const n of all){
      if(n === at) continue;
      const [x, y] = centre(n);
      const along = (x - x0) * dx + (y - y0) * dy;      // how far in the arrow's direction
      if(along <= 1) continue;
      const across = Math.abs((x - x0) * dy) + Math.abs((y - y0) * dx);
      const score = along + 2 * across;                  // straight on beats diagonal
      if(score < best){ best = score; next = n; }
    }
  }
  if(!next) return true;                                 // at the edge: stay, swallow the key
  document.querySelectorAll('.kring').forEach(n => n.classList.remove('kring'));
  next.focus({ preventScroll: true });
  next.classList.add('kring');
  next.addEventListener('blur', () => next.classList.remove('kring'), { once: true });
  next.scrollIntoView({ block: 'nearest' });
  return true;
}

// ---- the focus ring ----
// An index into the list of the scope it was set on. A screen change, or a list that
// re-renders under it, starts it again rather than ringing whatever card now sits there.
const ring = { scope: null, index: -1 };
function drawRing(name){
  document.querySelectorAll('.kring').forEach(n => n.classList.remove('kring'));
  if(ring.scope !== name) return;
  const card = listCards(name)[ring.index];
  if(!card) return;
  card.classList.add('kring');
  card.scrollIntoView({ block: 'nearest' });
}
function moveRing(name, delta){
  const cards = listCards(name);
  if(!cards.length) return false;
  if(ring.scope !== name){ ring.scope = name; ring.index = -1; }
  ring.index = ring.index < 0 ? (delta > 0 ? 0 : cards.length - 1)
             : Math.min(cards.length - 1, Math.max(0, ring.index + delta));
  drawRing(name);
  return true;
}

// ---- the badges ----
let layer = null, shown = false, timer = 0;
function drawBadges(){
  if(!layer){
    layer = document.createElement('div');
    layer.id = 'altkeys';                  // #keytips is FreshKeys' (F1)
    layer.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layer);
  }
  layer.replaceChildren();
  const name = currentScope();
  if(!name) return;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  for(const { el, key, card } of resolve(name)){
    const r = anchorOf(el).getBoundingClientRect();
    if(r.bottom < 0 || r.top > vh) continue;
    const b = document.createElement('span');
    b.className = 'altkey' + (card ? ' altkey-num' : '');
    b.textContent = key;
    b.style.left = Math.min(Math.max(2, r.left - 6), vw - 22) + 'px';
    b.style.top = Math.max(2, r.top - 8) + 'px';
    layer.appendChild(b);
  }
}
// Redrawn while Alt is held: Alt+letter usually changes the screen under the letters,
// and a list re-renders on a sync.
function showBadges(){
  shown = true;
  drawBadges();
  clearInterval(timer);
  timer = setInterval(drawBadges, 250);
}
function hideBadges(){
  shown = false;
  clearInterval(timer);
  layer?.replaceChildren();
}

// ---- hold F1: the key sheet ----
// What is on screen now, for freshkeys.js: every Alt letter and digit as a badge on its control,
// Ctrl+F on the list's search box, Space on the drill's Next, Alt+Home on ⌂ and Alt+← / Alt+→ on
// the trail; a card by the board or the list for the keys with no control (areaRows).
const shownEl = n => !!n && !n.closest('[hidden]') && n.getClientRects().length > 0;
function f1Controls(){
  const name = currentScope();
  if(!name) return [];
  // The top bar's badges hang under its buttons, every one the same way (one place for the
  // badges of a row).
  const bar = $('topbar');
  const out = resolve(name).map(x => [x.el, 'Alt+' + x.key, bar?.contains(x.el) ? 'below' : undefined]);
  const search = [...document.querySelectorAll('.filtersearch')].find(shownEl);
  if(search) out.push([search, 'Ctrl+F']);
  // The top bar's ⌂ and the trail beside it: badges, not a card (a card under the bar lay over
  // the board).
  if(SCREEN_NAMES.includes(name) && name !== 'home' && name !== 'intro'){
    out.push([document.querySelector('.tb-home'), 'Alt+Home', 'below']);
    const back = document.querySelector('.tb-back');
    if(back) out.push([back, 'Alt+←', 'below']);
  }
  if(name === 'drill') out.push([$('next'), 'Space']);
  const gear = $('gosettings');
  if(shownEl(gear)) out.push([gear, 'Ctrl+,', 'below']);
  // The Stockfish heading folds its lines away (engine-fold.js).
  const fold = [...document.querySelectorAll('.ep-fold')].find(shownEl);
  if(fold) out.push([fold, document.documentElement.dataset.engineLines === 'folded' ? 'Click: show the lines' : 'Click: hide the lines']);
  // Stockfish on/off (engine-fold.js).
  const sw = [...document.querySelectorAll('.engsw')].find(shownEl);
  if(sw) out.push([sw, 'E']);
  return out;
}
function f1Areas(){
  const name = currentScope();
  if(!name) return [];
  const rows = areaRows(name), out = [];
  const board = BOARD_SCREENS[name] && document.querySelector(BOARD_SCREENS[name]);
  if(rows.board && shownEl(board)) out.push({ el: board, place: ['below', 'above'], rows: rows.board });
  const list = rows.list && [...document.querySelectorAll(`#${name} .an-qlist`)].find(shownEl);
  if(list) out.push({ el: list, place: ['bottom', 'top'], rows: rows.list });
  return out;
}

// ---- Esc ----
// The thing on top goes first: an overlay closes, then the screen goes back.
function escape(name){
  switch(name){
    case 'tour':      return false;          // tips.js has its own Esc (= Skip)
    case 'analyze':   [...document.querySelectorAll('.an-overlay')].pop()?.querySelector('.an-head button')?.click(); return true;
    case 'promotion': document.querySelector('.promo')?.click(); return true;
    case 'comments':  $('commentclose').click(); return true;
    case 'help':      $('helpclose').click(); return true;
    case 'ringkey':   $('ringkey').click(); return true;
  }
  // ⚠️ The top bar HIDES each page's Back (.tb-gone), so Esc must still click it, or Esc
  // would be dead on every page (Settings would not close). A hidden Back still works when clicked.
  const back = $(name)?.querySelector('.bar .back');
  if(back && (usable(back) || back.closest('.tb-gone'))){ back.click(); return true; }
  return false;
}

const typing = t => !!t?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable=true]');

function onKeyDown(e){
  if(e.key === 'Alt'){
    // ⚠️ A bare Alt does nothing but the letters. preventDefault also keeps Chromium from
    // treating the release as a menu-bar toggle.
    e.preventDefault();
    if(!e.repeat && !e.ctrlKey && !e.metaKey) showBadges();
    return;
  }
  if(shown && !e.altKey) hideBadges();       // the release was missed (focus left and came back)

  // Alt+← / Alt+→: back and forward through the screens visited. Screens
  // ARE history entries (main.js's router), Explorer moves included, so this is the
  // browser's own stack; a bookmark gone since is sent on to the list by renderAnalyze.
  if(e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')){
    const name = currentScope();
    if(SCREEN_NAMES.includes(name) && !typing(e.target)){
      e.preventDefault();
      hideBadges();
      if(e.key === 'ArrowLeft') history.back(); else history.forward();
    }
    return;
  }
  // Alt+Home: the home page, as in Firefox.
  if(e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Home'){
    e.preventDefault();
    hideBadges();
    document.querySelector('.tb-home')?.click();
    return;
  }
  if(e.altKey && !e.ctrlKey && !e.metaKey && !e.getModifierState?.('AltGraph')){
    const k = normKey(e);
    if(!k) return;
    const name = currentScope();
    if(!name) return;
    const hit = resolve(name).find(x => x.key === k);
    if(!hit) return;
    e.preventDefault();
    if(hit.card){ ring.scope = name; ring.index = Number(k) - 1; drawRing(name); openCard(name, hit.el); }
    else activate(hit.el);
    // ⚠️ Only while Alt is still down: an Alt let go within the 60 ms would leave the letters of the
    // screen before on screen for good.
    if(shown) setTimeout(() => { if(shown) drawBadges(); }, 60);
    return;
  }
  // Ctrl+, : Settings, from anywhere, even a field (it types nothing). An overlay on top (a dialog) keeps it, as it keeps the other screen keys.
  if(e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key === ','){
    const gear = $('gosettings'), name = currentScope();
    if(shownEl(gear) && SCREEN_NAMES.includes(name)){ e.preventDefault(); gear.click(); }
    return;
  }
  if(e.ctrlKey || e.metaKey || e.altKey) return;

  const name = currentScope();
  if(e.key === 'Escape'){
    // In a field, Esc only lets go of it — it never fires the screen's Back from there.
    if(typing(e.target)){ e.target.blur(); return; }
    if(escape(name)) e.preventDefault();
    return;
  }
  if(typing(e.target) || !name) return;

  // Enter on the deck screen opens its call to action: Explore. Nothing on that screen takes typing.
  if(name === 'deck' && e.key === 'Enter'){
    const start = $('deckexplore');
    if(usable(start)){ e.preventDefault(); start.click(); }
    return;
  }
  if(name === 'drill' && (e.key === 'Enter' || e.key === ' ')){
    const next = $('next');
    if(usable(next)){ e.preventDefault(); next.click(); }
    return;
  }
  if(name === 'home' && HOME_NAV[e.key]){
    if(moveHome(HOME_NAV[e.key])) e.preventDefault();
    return;
  }
  if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    if(moveRing(name, e.key === 'ArrowDown' ? 1 : -1)) e.preventDefault();
    return;
  }
  if(e.key === 'Enter' && ring.scope === name && ring.index >= 0){
    const card = listCards(name)[ring.index];
    if(card){ e.preventDefault(); openCard(name, card); }
  }
}

function onKeyUp(e){
  if(e.key === 'Alt'){ e.preventDefault(); hideBadges(); }
}

export function installKeys(){
  // Capture phase, so a control holding focus cannot swallow a shortcut first — and so
  // Enter on a focused button can be stopped from pressing it AND Next.
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  // Alt released while the window is not ours never arrives here: hide on the way out.
  window.addEventListener('blur', hideBadges);
  window.FreshKeys?.install({ controls: f1Controls, areas: f1Areas });
  document.addEventListener('visibilitychange', () => { if(document.hidden) hideBadges(); });
  // A screen change drops the ring. A list that re-renders under it (a bookmark deleted,
  // a sync) gets it back at the same place, which is where the next card now is.
  let last = null;
  new MutationObserver(() => {
    const name = currentScope();
    if(name !== last){ last = name; if(ring.scope !== name){ ring.scope = null; ring.index = -1; } }
    if(ring.scope && !document.querySelector('.kring')) drawRing(ring.scope);
  }).observe(document.getElementById('app') || document.body,
             { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
}
