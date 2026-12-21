// Desktop-only: the parts of the wide-screen layout that CSS cannot do.
//
// Everything that could be done with a stylesheet is in wide.css. Two things could not:
//
// 1. **The two color columns** (decks, bookmarks). A CSS grid lays out a flat list in
//    rows, and the cards carry no color on the bookmarks screen at all — so White left
//    and Black right needs the children moved into two real columns. Real columns are
//    also the point: they make each column a single-file list read top to bottom. A grid
//    reads left, right, down, left, right, down, and the order is not obvious.
//
// 2. **The sort selects.** `<option value="color">` lives in the SHARED index.html, and
//    color is the layout here rather than an order, so the option comes out on the
//    desktop. That is JS, not CSS.
//
// NEVER WRITE ON READ. `deckSort` and `bookmarkSort` live in .tabiya/settings.json and
// reach the phone. When the stored value is one this screen cannot offer, the screen
// renders around it and the select shows what is actually on screen; nothing is written
// back. Choosing a sort HERE writes normally and syncs, which is the user changing a shared
// setting on purpose. Deliberately no separate `deckSortDesktop` setting.
//
// Everything here is gated on the same 860px query as wide.css, and it UNDOES itself
// below it: a narrowed window is the phone layout, down to the options in its selects.

import { getBookmarks, getSettings, listDecks } from '../src/store.js';
import * as BM from '../src/bookmarks.js';
import * as S from '../src/stats.js';
import { liftNode, putBack } from './board-home.js';

const WIDE = window.matchMedia('(min-width: 860px)');

// Set while this module is moving nodes about, so its own mutations do not re-enter the
// observer that watches for the app's.
let busy = false;

const COLOR_NAME = { w: 'White', b: 'Black' };

/** The app's own color heading — an h2.sectionhead carrying `data-color`. It names a
 *  block in a single-column list, and a column that IS one color does not need it. */
const isColorHead = n => n.tagName === 'H2' && n.classList.contains('sectionhead')
                      && !!n.dataset?.color;
const headColor = n => n.dataset.color === 'w' ? 'w' : 'b';

/** One column's heading, written here because the app never draws one: its color
 *  headings are block titles inside a list, and these are the tops of two columns. */
function columnHead(color){
  const h = document.createElement('h2');
  h.className = 'sectionhead widehead';
  h.textContent = COLOR_NAME[color];
  return h;
}

/** Put the list's children into two columns, White left and Black right.
 *
 *  `colorOf(node, i)` answers for a card; headings are routed by what precedes them.
 *  A heading that belongs to BOTH colors — the "kind" order's four group titles — is
 *  copied into each column that has a card under it, because a column is a list in its
 *  own right and a list that starts mid-group reads as if the group did not apply.
 *
 *  Uneven columns are correct and are not balanced. Nine White decks beside four Black
 *  ones is information about the repertoire. */
function toColumns(list, colorOf){
  const flat = [...list.children];
  if(!flat.length) return false;

  const cols = { w: document.createElement('div'), b: document.createElement('div') };
  for(const c of ['w', 'b']){
    cols[c].className = 'widecol widecol-' + c;
    cols[c].appendChild(columnHead(c));
  }

  let current = null;          // the color the app's own headings put us in
  let shared = null;           // a group title that applies to both colors
  let sharedDone = {};
  let cards = 0, unknown = 0;

  for(const node of flat){
    if(isColorHead(node)){ current = headColor(node); continue; }   // replaced by our own
    if(node.tagName === 'H2' && node.classList.contains('sectionhead')){
      shared = node; sharedDone = {}; continue;                     // e.g. "Bad lines"
    }
    if(node.tagName === 'H3'){                                       // an opening heading
      if(current) cols[current].appendChild(node);
      continue;
    }
    const color = current || colorOf(node, cards);
    cards++;
    if(color !== 'w' && color !== 'b'){ unknown++; continue; }
    if(shared && !sharedDone[color]){
      cols[color].appendChild(color === 'w' ? shared : shared.cloneNode(true));
      sharedDone[color] = true;
    }
    cols[color].appendChild(node);
  }

  // A color we could not resolve means the list and the store disagree — a render we
  // raced, most likely. Leave the screen exactly as the app drew it rather than dropping
  // a card into the wrong column or off the screen altogether.
  if(unknown){
    console.warn(`[wide] ${list.id}: ${unknown} of ${cards} cards have no color — left in one column`);
    for(const node of flat) list.appendChild(node);
    return false;
  }

  // A shared heading carries its group's count — "Bad lines · 6" — and that
  // count was counted across the whole list. Standing over a column it has to say what is
  // under it in THAT column, or the heading contradicts the six cards beneath it.
  for(const c of ['w', 'b']) recount(cols[c]);

  list.__wideFlat = flat;
  list.replaceChildren(cols.w, cols.b);
  return true;
}

/** Rewrite `… · n` on each heading in a column to the number of cards actually under it. */
function recount(col){
  const kids = [...col.children];
  kids.forEach((node, i) => {
    if(node.tagName !== 'H2' || !/ · \d+$/.test(node.textContent)) return;
    let n = 0;
    for(let j = i + 1; j < kids.length && kids[j].tagName !== 'H2'; j++)
      if(kids[j].tagName !== 'H3') n++;
    node.textContent = node.textContent.replace(/ · \d+$/, ` · ${n}`);
  });
}

/** Back to the single column the app rendered, in its own order. */
function toFlat(list){
  if(!isSplit(list) || !list.__wideFlat) return;
  const flat = list.__wideFlat;
  list.__wideFlat = null;
  list.replaceChildren(...flat);
}

/** Asked of the DOM, never of a flag this module set. The app rebuilds these lists
 *  from scratch — clear(), then append — so any state kept here is one render out of date
 *  the moment it is written, and a list that "knows" it is split while showing a fresh
 *  flat one is a list that never gets laid out again. */
const isSplit = list => !!list.querySelector(':scope > .widecol');

// ---------------------------------------------------------------- the deck list

// Every deck card says which side it trains — the palette it wears is drawn from it — so the decks need nothing from the store.
const deckColor = node => node.classList?.contains('side-w') ? 'w'
                        : node.classList?.contains('side-b') ? 'b' : null;

// ---------------------------------------------------------------- the bookmarks

// A bookmark card carries no color of its own. When the list is grouped by opening the
// app's color headings answer for it; under the flat orders (worst first, newest first,
// by kind) nothing in the DOM does, so the colors are read back from the same records and
// the same arrangement the renderer used. Any disagreement in length is caught by the
// `unknown` guard above and the screen is left alone.
async function bookmarkColors(){
  try {
    const [all, settings, decks] = await Promise.all([getBookmarks(), getSettings(), listDecks()]);
    const how = BM.BOOKMARK_SORTS.includes(settings.bookmarkSort) ? settings.bookmarkSort : 'color';
    // The list the app draws leaves out archived decks' bookmarks: so must this.
    // PGN errors are never stored: renderBookmarks adds them from the decks, so this must
    // too, or the lengths disagree and the whole list stays in one column (a single
    // PGN-error card is enough to lose the two columns). Imported
    // late: main.js runs the app on import, and by now it has (same module instance).
    const { pgnErrorCards } = await import('../src/main.js');
    const live = decks.filter(d => !S.isArchived(settings, d.id));
    const list = [...all.filter(b => !S.isArchived(settings, b.deckId)), ...await pgnErrorCards(live)];
    return BM.arranged(list, how).flatMap(g => g.items.map(b => b.color));
  } catch { return []; }
}

// Scoped to one deck the list is one deck = one color = one opening, so two columns would
// draw one full and one empty.
//
// Asked of `data-scope` on the section, which renderBookmarks sets; the attribute exists
// for this.
const bookmarksScoped = () => document.getElementById('bookmarks').dataset.scope === 'deck';

// ---------------------------------------------------------------- custom training
// The sets sit above the decks, and on the desktop they are laid out like them: the same
// card width, a set of White lines in the left column and one of Black in the right. A set
// that mixes both colors has no side strip and goes on the left. The section heading stays
// above both columns.
function splitSets(list){
  // A card drawn AFTER the split (home draws the sets one at a time, awaiting each one's
  // figures) goes into its column too; otherwise it sits under the grid at full width.
  const grid0 = list.querySelector(':scope > .setcols');
  if(grid0){
    for(const card of [...list.children].filter(n => n.classList?.contains('deckcard'))){
      grid0.querySelector('.widecol-' + (deckColor(card) === 'b' ? 'b' : 'w')).appendChild(card);
      list.__wideFlat?.push(card);
    }
    return;
  }
  const flat = [...list.children];
  const cards = flat.filter(n => n.classList?.contains('deckcard'));
  if(!cards.length) return;
  const grid = document.createElement('div');
  grid.className = 'setcols';
  const cols = { w: document.createElement('div'), b: document.createElement('div') };
  for(const c of ['w', 'b']){ cols[c].className = 'widecol widecol-' + c; grid.appendChild(cols[c]); }
  for(const card of cards) cols[deckColor(card) === 'b' ? 'b' : 'w'].appendChild(card);
  list.__wideFlat = flat;
  list.replaceChildren(...flat.filter(n => !cards.includes(n)), grid);
}
function flatSets(list){
  if(!list.__wideFlat || !list.querySelector(':scope > .setcols')) return;
  const flat = list.__wideFlat;
  list.__wideFlat = null;
  list.replaceChildren(...flat);
}

// ---------------------------------------------------------------- the sort selects

// The desktop's deck list is ALWAYS split by color, so "Color" is not an order here.
// Removed while wide, put back when the window narrows to the phone layout.
function deckSelect(wide){
  const sel = document.getElementById('decksortsel');
  const opt = sel.querySelector('option[value="color"]');
  if(wide){
    if(opt){ sel.__wideColorOpt = opt; opt.remove(); }
    // main.js writes the stored value into the select on every render. When that value is
    // `color` there is no longer an option to match it and the select goes blank, so it
    // names the order actually on screen instead: 'color' sorts White block, then Black,
    // A–Z inside each — which, split into two columns, IS the alphabetical order.
    if(!sel.value) sel.value = 'alpha';
  } else if(sel.__wideColorOpt){
    sel.insertBefore(sel.__wideColorOpt, sel.firstChild);
    sel.__wideColorOpt = null;
  }
  return sel;
}

// Bookmarks: color moved into the columns, so "Color & opening" is just "Opening" — and
// it is the only order that GROUPS, which is why it stays rather than being deleted with
// the color half. Scoped to one deck it is a no-op, so there it comes out altogether.
function bookmarkSelect(wide){
  const sel = document.getElementById('bookmarksortsel');
  const opt = sel.querySelector('option[value="color"]') || sel.__wideColorOpt;
  if(!opt) return sel;
  if(!wide){
    if(!opt.isConnected){ sel.insertBefore(opt, sel.firstChild); sel.__wideColorOpt = null; }
    opt.textContent = sel.__wideColorLabel || opt.textContent;
    return sel;
  }
  if(!sel.__wideColorLabel) sel.__wideColorLabel = opt.textContent;
  opt.textContent = 'Opening';
  if(bookmarksScoped()){
    if(opt.isConnected){ sel.__wideColorOpt = opt; opt.remove(); }
    // Same rule as the deck select, and nothing is written: with the stored order gone
    // from the list, the select names what is on screen. Grouped by opening inside ONE
    // opening is worst-first, which is what "Eval (worst first)" says.
    if(!sel.value) sel.value = 'severity';
  } else if(!opt.isConnected){
    sel.insertBefore(opt, sel.firstChild);
    sel.__wideColorOpt = null;
  }
  return sel;
}

// ---------------------------------------------------------------- driving it

// A render that lands while this module is mid-pass must not be dropped: the screen it
// drew is the one the user is looking at. It is remembered and the pass runs again.
let again = false;

// THE NODES THIS MODULE HAS ALREADY DEALT WITH — and the reason there is a set at all:
// moving children about is itself a childList mutation, so the observer that watches for
// the app's renders also sees this module's own work. Without a way to tell them apart,
// every pass schedules the next one and the renderer locks up solid in a microtask loop.
// A `busy` flag is not enough: the mutation arrives
// after the pass has finished.
//
// The app builds fresh nodes on every render, so "have I seen this child before?" is an
// exact answer, and it stays exact when a pass declines to split (the children are then
// the app's own, and they are marked too, so a decline is not retried for ever).
const seen = new WeakSet();
const fresh = list => [...list.children].some(c => !seen.has(c));
const mark = list => { for(const c of list.children) seen.add(c); };

// The board screens' three columns (Analyze, Trim and Explore). The parts keep their ids, so
// nothing that reads them changes; on the phone tier they go back where the shared markup
// has them. Design: the center holds what matters most (the board with its eval on top, the
// decisions to take below it); all context (moves, type of error, etc.) goes in the sidebars.
const SCREENS = {
  compare: {
    // What the bookmark is at the top, the analysis made ahead in a section of its own (its
    // heading is drawn with it, as it is not always there), and Next / Delete bookmark at the
    // foot. A part named with no title takes none.
    // No Position section; #comparesay stays, always empty.
    left: [['Bookmark', ['comparenav']], [null, ['comparesay']], [null, ['compareprep']],
           [null, ['comparenavacts']]],
    // #comparesub stays in the column but is hidden on the desktop (wide.css): the
    // sidebar's bookmark says it.
    center: ['comparesub', 'compareevalrow', 'compareboard', 'comparegraphbox', 'comparepicks',
             'compareactions', 'comparecols', 'comparemsg'],
    // What Stockfish is doing, over the moves, as other chess apps show it.
    right: [['Stockfish', ['compareengine']], ['Moves', ['compareline']]],
  },
  trim: {
    // #trimsub stays out: the bookmark's summary in #trimnav says the same thing.
    left: [['Bookmark', ['trimnav']], [null, ['trimprep']], [null, ['trimnavacts']]],
    center: ['trimname', 'trimevalrow', 'trimboard', 'trimgraphbox', 'trimsay', 'trimactions', 'trimmsg'],
    right: [['Stockfish', ['trimengine']], ['Moves', ['trimline']]],
  },
  // The left column as on the Analysis page: what you are looking at on top (the deck, whose
  // move, how many lines), the position's tools at its foot; the comments in the move list on
  // the right, each after its move.
  tree: {
    left: [['Deck', ['treeinfo', 'treesay', 'treenote']], [null, ['treeways', 'treewaylist', 'treeconflict']],
           [null, ['treetools']]],
    center: ['treeboard', 'treerows', 'treemorelist', 'treeline', 'treeempty', 'treeacts'],
    right: [['Moves', ['treecrumb', 'treecomment']]],
  },
};
const HOME = {};
// The Stockfish section's heading row: the on/off button, then the fold arrow.
function engineButton(){
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'engsw';
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v8"/><path d="M7 7.5a7 7 0 1 0 10 0"/></svg><span></span>';
  return b;
}
function foldArrow(){
  const a = document.createElement('span');
  a.className = 'ep-fold'; a.tabIndex = 0; a.setAttribute('role', 'button');
  a.title = 'Show or hide Stockfish\u2019s lines';
  a.setAttribute('aria-expanded', String(document.documentElement.dataset.engineLines !== 'folded'));
  return a;
}
// A board's material rows (material.js) sit right before and after it; they must move with
// the board, or they stay behind in the section and show up in the wrong place.
function withRows(node, move){
  const prev = node.previousElementSibling, next = node.nextElementSibling;
  const top = prev?.matches('.matrow.top:not(.inslot)') ? prev : null;
  const bottom = next?.matches('.matrow.bottom') ? next : null;
  move();
  if(top) node.before(top);
  if(bottom) node.after(bottom);
}
function layoutBoard(id, wide){
  const sec = document.getElementById(id);
  const made = document.getElementById(id + 'left');
  if(wide === !!made || !sec) return;
  if(!wide){
    for(const spot of HOME[id] || []) withRows(spot.node, () => putBack(spot));
    HOME[id] = [];
    for(const side of ['left', 'center', 'right']) document.getElementById(id + side)?.remove();
    return;
  }
  const home = HOME[id] = [];
  const box = (side, cls) => { const d = document.createElement('div'); d.id = id + side; d.className = cls; sec.appendChild(d); return d; };
  const cols = { left: box('left', 'sidebar'), center: box('center', 'boardcenter'), right: box('right', 'sidebar') };
  const title = t => { const d = document.createElement('div'); d.className = 'sidetitle'; d.textContent = t; return d; };
  const take = (to, part) => {
    const node = document.getElementById(part);
    if(!node) return;
    withRows(node, () => { home.push(liftNode(node)); to.appendChild(node); });
  };
  const spec = SCREENS[id];
  for(const side of ['left', 'right'])
    for(const [name, parts] of spec[side]){
      if(name){
        const t = cols[side].appendChild(title(name));
        // The Stockfish heading IS the on/off button (green "Disable Stockfish" / orange
        // "Enable Stockfish"), with the fold arrow at the row's right
        // end while it is on. engine-fold.js paints both and handles their clicks.
        if(name === 'Stockfish'){
          t.classList.add('ep-row');
          t.replaceChildren(engineButton(), foldArrow());
          document.dispatchEvent(new CustomEvent('tabiya-engsw'));
        }
      }
      for(const p of parts) take(cols[side], p);
    }
  for(const p of spec.center) take(cols.center, p);
}
function layoutCompare(wide){ for(const id of Object.keys(SCREENS)) layoutBoard(id, wide); }

async function apply(force = false){
  if(busy){ again = true; return; }
  busy = true;
  try {
    const wide = WIDE.matches;
    layoutCompare(wide);
    const deckSel = deckSelect(wide);
    const bmSel = bookmarkSelect(wide);

    // Coming back down to the phone tier, the option this module took away is back — but
    // the app wrote the stored value into the select while it was missing, so the select
    // is showing nothing. Put the stored order back on screen. Reading it, not writing
    // it: this is the same setting the phone uses.
    if(!wide && (!deckSel.value || !bmSel.value)){
      const s = await getSettings();
      for(const [sel, stored] of [[deckSel, s.deckSort], [bmSel, s.bookmarkSort]])
        if(!sel.value && [...sel.options].some(o => o.value === stored)) sel.value = stored;
    }

    const decks = document.getElementById('decklist');
    const bms = document.getElementById('bookmarklist');
    const sets = document.getElementById('setlist');

    if(!wide){ toFlat(decks); toFlat(bms); flatSets(sets); mark(decks); mark(bms); mark(sets); return; }

    if(force || fresh(sets)){ splitSets(sets); mark(sets); }

    if(force || fresh(decks)){
      if(!isSplit(decks)) toColumns(decks, deckColor);
      mark(decks);
    }
    if(force || fresh(bms)){
      if(bookmarksScoped()){
        toFlat(bms);
      } else if(!isSplit(bms)){
        const colors = await bookmarkColors();
        let i = -1;
        toColumns(bms, () => colors[++i]);
      }
      mark(bms);
    }
  } finally {
    busy = false;
    if(again){ again = false; queueMicrotask(apply); }
  }
}

/** The app rebuilds these lists from scratch on every render — clear(), then append — so
 *  a mutation on either is the signal that there is a fresh list to lay out. */
export function installWide(){
  const schedule = () => queueMicrotask(apply);
  for(const id of ['decklist', 'bookmarklist', 'setlist']){
    const el = document.getElementById(id);
    if(el) new MutationObserver(schedule).observe(el, { childList: true });
  }
  // Crossing the tier boundary re-lays out lists this module has already marked, so these
  // ignore the seen-set and do the work again.
  //
  // Two listeners for one event on purpose. `change` is the right one and fires when a
  // real window is dragged across 860px; `resize` is the belt — under a CDP metrics
  // override `matchMedia().matches` flips but no `change` event is delivered, so a harness
  // driving this window would be testing a path the app never took. The tier is compared
  // rather than trusted, so the pass runs once per crossing either way.
  let tier = WIDE.matches;
  const crossed = () => { if(WIDE.matches !== tier){ tier = WIDE.matches; apply(true); } };
  WIDE.addEventListener('change', crossed);
  window.addEventListener('resize', crossed);
  schedule();
}
