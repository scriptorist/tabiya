// Material difference, the way Lichess shows it: only the piece differences, as a visual
// aid. Shown on every board, the drill included, for a consistent experience. The drill's
// top row goes INTO the engine row above its board (`topSlot`), which already reserves a
// line, so only the bottom row costs height on the phone's drill screen.
//
// Lichess's convention, followed exactly: the side that is AHEAD shows the pieces it is
// up — drawn in the opponent's color, because they are the ones it took — highest value
// first, then "+N" in pawns. Pieces that cancel out are not shown at all, so a level
// position shows nothing. One row above the board and one below, each belonging to the
// side sitting there, right-aligned to the board's edge.
//
// ⚠️ The rows are SIBLINGS of the board element, never children: chessground's
// redrawAll empties its own element, and would take them with it.
// ⚠️ Counted from `cg.state.pieces`, which is what the board shows, and recounted after
// every set() / move() on the instance.

const ORDER = ['queen', 'rook', 'bishop', 'knight', 'pawn'];
const VALUE = { queen: 9, rook: 5, bishop: 3, knight: 3, pawn: 1, king: 0 };

// The board's own sprites, read out of the stylesheet chessground's theme installed, so
// the icons ARE the pieces on the board. Not Unicode pieces: a hairline
// outline on one device, a color emoji on the next.
const sprites = new Map();
function sprite(role, color){
  const k = role + color;
  if(sprites.has(k)) return sprites.get(k);
  const sel = `.cg-wrap piece.${role}.${color}`;
  let url = '';
  for(const sheet of document.styleSheets){
    let rules;
    try { rules = sheet.cssRules; } catch { continue; }      // cross-origin sheet
    for(const r of rules || []) if(r.selectorText === sel){ url = r.style.backgroundImage; break; }
    if(url) break;
  }
  if(url) sprites.set(k, url);
  return url;
}

/** { white: { pieces: [role…], score }, black: … } — what each side is UP, and by how much. */
export function materialDiff(pieces){
  const n = { white: {}, black: {} };
  for(const p of pieces.values()) n[p.color][p.role] = (n[p.color][p.role] || 0) + 1;
  const out = { white: { pieces: [], score: 0 }, black: { pieces: [], score: 0 } };
  let score = 0;
  for(const role of ORDER){
    const d = (n.white[role] || 0) - (n.black[role] || 0);
    score += d * VALUE[role];
    const side = d > 0 ? 'white' : 'black';
    for(let i = 0; i < Math.abs(d); i++) out[side].pieces.push(role);
  }
  if(score > 0) out.white.score = score;
  if(score < 0) out.black.score = -score;
  return out;
}

function fill(row, mine, color){
  row.replaceChildren(...row.querySelectorAll(':scope > .fencopy'));   // the FEN button stays
  const them = color === 'white' ? 'black' : 'white';
  for(const role of mine.pieces){
    const i = document.createElement('i');
    i.className = `mat-piece ${role} ${them}`;
    const url = sprite(role, them);
    if(url) i.style.backgroundImage = url;
    row.appendChild(i);
  }
  if(mine.score){
    const s = document.createElement('span');
    s.className = 'mat-score';
    s.textContent = `+${mine.score}`;
    row.appendChild(s);
  }
  row.title = mine.score ? `${color === 'white' ? 'White' : 'Black'} is up ${mine.score}` : '';
}

/** Wrap a chessground instance so its material rows follow the board. Idempotent.
 *  `topSlot`: an existing row to put the top material row into, instead of a row of its
 *  own above the board (the drill's engine row). */
export function attachMaterial(cg, boardEl, { topSlot = null } = {}){
  if(!cg || !boardEl || cg.__material) return;
  const top = document.createElement('div');
  const bottom = document.createElement('div');
  top.className = 'matrow top';
  bottom.className = 'matrow bottom';
  if(topSlot){ top.classList.add('inslot'); topSlot.appendChild(top); }
  else boardEl.before(top);
  boardEl.after(bottom);
  // The rows take the board's width, so right-aligned means the board's right edge on
  // every screen and every platform — including the desktop's fixed 416px board.
  const ro = new ResizeObserver(() => {
    const w = boardEl.getBoundingClientRect().width;
    // With a slot, the SLOT takes the board's width, so the material sits at the board's
    // edge here too and the slot's other controls line up with the board's left edge.
    if(w) for(const r of [topSlot || top, bottom]) r.style.width = w + 'px';
  });
  ro.observe(boardEl);
  // Whose move it is, as a class on the board
  // (`stm-w` / `stm-b`) that the desktop draws as a circle outside its bottom-right corner
  // (wide.css). A class, not an element: chessground empties the board element when it
  // redraws, but keeps its classes. The side comes from what the screen SAID: a set()'s
  // turnColor, else its full FEN's turn field; after a move() chessground's own turnColor.
  let said = null, lastFen = null;
  const side = () => {
    const c = said || cg.state.turnColor;
    boardEl.classList.toggle('stm-w', c === 'white');
    boardEl.classList.toggle('stm-b', c === 'black');
  };
  const note = (m, a) => {
    if(m === 'move'){ said = null; return; }
    if(m !== 'set' || !a[0]) return;
    const { turnColor, fen } = a[0];
    if(typeof fen === 'string' && fen.includes(' ')) lastFen = fen;
    if(turnColor === 'white' || turnColor === 'black') said = turnColor;
    else if(typeof fen === 'string'){
      const t = fen.split(' ')[1];
      if(t === 'w' || t === 'b') said = t === 'w' ? 'white' : 'black';
    }
  };
  const update = () => {
    // A layout that rebuilds around the board (the desktop crossing its narrow width) can drop
    // the rows; they go back beside the board on the next update.
    if(boardEl.isConnected){
      if(!bottom.isConnected || bottom.previousElementSibling !== boardEl) boardEl.after(bottom);
      if(!topSlot && !top.isConnected) boardEl.before(top);
    }
    side();
    const d = materialDiff(cg.state.pieces);
    const topColor = cg.state.orientation === 'white' ? 'black' : 'white';
    const botColor = topColor === 'white' ? 'black' : 'white';
    fill(top, d[topColor], topColor);
    fill(bottom, d[botColor], botColor);
  };
  for(const m of ['set', 'move', 'toggleOrientation']){
    const orig = cg[m];
    cg[m] = (...a) => { const r = orig.apply(cg, a); note(m, a); update(); return r; };
  }
  // ⚠️ A DRAG changes the pieces without going through set(), and `events.move` cannot be
  // wrapped here — every screen's own set({ events }) replaces it. All three screens
  // answer a drag with a set() of the new position, which is what updates the rows.
  // Copy FEN: a discreet button at the left of the row under the board, on every board that
  // has material rows, so a position can be checked on Lichess. It copies the full FEN the
  // screen last set when the board still shows it; else the placement with whose move it is.
  // Settings › Boards › Under the board can make it "Open in Lichess" instead: the position
  // in Lichess's analysis board in the system browser (main.js sets `boardLink`).
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fencopy';
  const label = () => boardLink.mode === 'lichess' ? 'Open in Lichess' : 'Copy FEN';
  setLinkLabel(btn, label());
  btn.title = 'Copy this position (FEN), to paste in Lichess or another app';
  btn.addEventListener('click', async () => {
    const placement = cg.getFen();
    const turn = (said || cg.state.turnColor) === 'black' ? 'b' : 'w';
    const fen = lastFen && lastFen.split(' ')[0] === placement ? lastFen : `${placement} ${turn} - - 0 1`;
    let ok, say;
    if(boardLink.mode === 'lichess'){
      ok = await boardLink.open(lichessUrl(fen, cg.state.orientation));
      say = ok ? '\u2713 Opened' : 'Not opened';
    } else {
      ok = await copyText(fen);
      say = ok ? '\u2713 Copied' : 'Not copied';
    }
    btn.textContent = say;
    clearTimeout(btn.__t);
    btn.__t = setTimeout(() => setLinkLabel(btn, label()), 1600);
  });
  boardButtons.add(btn);
  bottom.prepend(btn);
  cg.__material = { update, top, bottom, fenBtn: btn };
  update();
}

// Its label with a small icon, as on every button: an arrow out of a box
// for Lichess, two sheets for Copy FEN. The ✓ Opened / Copied flash stays plain text.
const LINK_ICONS = {
  'Open in Lichess': '<svg viewBox="0 0 24 24" class="bi"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  'Copy FEN': '<svg viewBox="0 0 24 24" class="bi"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>'
};
function setLinkLabel(b, text){
  b.innerHTML = LINK_ICONS[text] || '';
  const s = document.createElement('span'); s.textContent = text; b.appendChild(s);
}

// What the button under every board does: 'fen' (Copy FEN) or 'lichess' (Open in Lichess).
// `open(url)` → true when the browser took it; main.js plugs in the desktop's or the phone's.
const boardLink = { mode: 'fen', open: async () => false };
const boardButtons = new Set();
export function setBoardLink(mode, open){
  boardLink.mode = mode === 'lichess' ? 'lichess' : 'fen';
  if(open) boardLink.open = open;
  for(const b of boardButtons){
    setLinkLabel(b, boardLink.mode === 'lichess' ? 'Open in Lichess' : 'Copy FEN');
    b.title = boardLink.mode === 'lichess' ? 'Open this position in Lichess' : 'Copy this position (FEN), to paste in Lichess or another app';
  }
}
// https://lichess.org/analysis/standard/<FEN, spaces as _>?color=… (the board seen from the
// side it is drawn from here).
export const lichessUrl = (fen, orientation) =>
  'https://lichess.org/analysis/standard/' + fen.trim().replace(/\s+/g, '_')
  + (orientation === 'black' ? '?color=black' : '?color=white');

async function copyText(text){
  try { await navigator.clipboard.writeText(text); return true; } catch { /* the old way */ }
  try {
    const t = document.createElement('textarea');
    t.value = text;
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    return ok;
  } catch { return false; }
}
