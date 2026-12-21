// The live evaluation above the analysis boards: always the eval of the current
// position, colored from the user's side with the app's usual color codes.
//
// The screens already search every position they stop on (the candidates on the user's turn,
// the reply on the opponent's), and every candidate's number IS the eval of the position after
// it. So the badge is fed from those results: a search that lands notes the position it
// searched AND the position after each of its moves, which is why the position after the
// user's own move has a number before anyone asks for the reply, and why Take back is instant.
// ⚠️ It searches by itself ONLY when the engine has nothing else to do (E.searchWhenIdle):
// without that, a screen waiting for the USER (the end of a line) would leave the spinner going
// forever, as if Stockfish were broken. That search asks the screen's next question (`k` from
// the caller), so the screen joins it rather than waiting behind it, and any other search
// stops it. While a search runs, the badge shows its number at the depth reached so far
// (dimmed), not a bare spinner, and the engine panel (`panel`) shows the depth, the speed and
// the lines, as other chess apps do.
//
// The number is WHITE-POSITIVE, like every number in the app; the COLOR is from the user's
// side, with the Explorer's rule (evalTone in main.js): green down to −0.3, amber at −0.4
// and −0.5, red from −0.6.
//
// Deliberately no balance bar: its length differences are barely visible, and the number is
// what gets read. On the left, a dot in the color of the side to move; on the right, the
// depth. The number's PERIOD sits exactly over the board's center line: the badge is a
// three-column grid (whole part | period | tenths) with equal outer columns, and the row
// centers the badge.
import { Chess } from 'chess.js';
import * as E from './engine.js';
const { formatEval } = E;

const evals = new Map();     // position (fen without the move counters) -> { cp, mate, depth }
let view = null;             // { el, fen, color, panel, k } — the badge on screen, if any
let live = null;             // the engine's last progress report (E.onProgress), while it searches
const done = new Map();      // position -> the last finished search's report (its lines, with pvs)
let unsub = null;
// Stockfish can be switched off, as in Enodare, for users who run their analyses on a server
// and want the local engine only to double-check moves. Off, nothing follows the board (no idle search, no Trim search); the
// badge and the panel show what was SAVED (the prepared analysis, the PGN's marks). On, the
// badge shows the live number, the panel's first line, and the saved one only until then.
let follows = true;
export const followsBoard = () => follows;
export function setFollow(on){
  follows = on !== false;
  if(!follows){ clearTimeout(idleTimer); E.stopIdleSearch(); }
  if(view){ draw(); scheduleIdle(); }
}

const keyOf = fen => fen.split(' ').slice(0, 4).join(' ');
const turnOf = fen => fen.split(' ')[1];

/** `s` is { cp, mate }, relative to the side to move in `fen`, as the engine reports it. */
export function noteEval(fen, s, depth = null){
  if(!fen || !s || (s.cp == null && s.mate == null)) return;
  evals.set(keyOf(fen), { cp: s.cp ?? null, mate: s.mate ?? null, depth });
  if(view && keyOf(view.fen) === keyOf(fen)) draw();
}

/** A move's score is the mover's, so the position after it gets the same score negated. */
export function noteAfter(fen, uci, s, depth = null){
  if(!fen || !uci || !s) return;
  let after = null;
  try {
    const c = new Chess(fen);
    c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.slice(4) || undefined });
    after = c.fen();
  } catch { return; }
  noteEval(after, { cp: s.cp == null ? null : -s.cp, mate: s.mate == null ? null : -s.mate }, depth);
}

/** A MultiPV result: the best line is the position's eval, each line the eval after it. */
export function noteLines(fen, lines, depth = null){
  if(!lines?.length) return;
  noteEval(fen, lines[0], depth);
  for(const l of lines) noteAfter(fen, l.uci, l, depth);
}

/** Draws the badge for `fen` into `el`, judged from `color`'s side ('w' | 'b'). `panel`: the
 *  engine panel's element; `k`: how many lines the screen's next search of this
 *  position asks for, so the idle search is that very search. */
export function showLiveEval(el, fen, color, { panel = null, k = 1 } = {}){
  if(!el) return;
  if(view && view.panel && view.panel !== panel) view.panel.hidden = true;
  const moved = !view || keyOf(view.fen) !== keyOf(fen);
  view = { el, fen, color, panel, k };
  if(!unsub) unsub = E.onProgress(onProgress);
  live = E.currentProgress();
  if(moved) E.stopIdleSearch();
  draw();
  scheduleIdle();
}

export function hideLiveEval(el){
  if(el) el.hidden = true;
  if(view?.el === el){
    if(view.panel) view.panel.hidden = true;
    view = null;
    clearTimeout(idleTimer);
    E.stopIdleSearch();
  }
}

// ---- the engine's progress ----
function onProgress(p){
  // A screen the user has left keeps no search of its own going (any screen's leave may forget to say so).
  if(view && !onScreen(view.el) && p.background) E.stopIdleSearch();
  if(p.idle){ live = null; if(view){ draw(); scheduleIdle(); } return; }
  live = p.done === false ? null : p;          // a stopped search's lines are partial: gone
  if(p.done && !p.only){
    done.set(keyOf(p.fen), p);
    if(done.size > 300) done.delete(done.keys().next().value);
    if(p.lines?.length) noteLinesFull(p);
  }
  if(p.done) live = null;
  if(view) draw();
}
function noteLinesFull(p){
  const ls = p.lines.map(l => ({ uci: l.pv[0], cp: l.cp, mate: l.mate }));
  noteLines(p.fen, ls, p.depth);
}

// The search of the position on the board, once the engine is free and nothing has found its
// lines yet. A short wait first: a screen that has just drawn usually asks its own search next.
let idleTimer = null;
// The screens are sections shown and hidden, never removed: a badge left behind by a screen the
// user has left is still connected, so "on screen" is: no hidden section around it.
const onScreen = el => el.isConnected && !el.closest('[hidden]:not(.liveeval)');
function scheduleIdle(){
  clearTimeout(idleTimer);
  if(!view || !E.hasEngine()) return;
  if(!follows) return;
  idleTimer = setTimeout(() => {
    if(!view || !onScreen(view.el) || !follows) return;
    const fen = view.fen, k = view.k || 1;
    if(done.has(keyOf(fen))) return;
    try { if(new Chess(fen).isGameOver()) return; } catch { return; }
    // ⚠️ An answer already in memory (a bookmark prepared on the server, primed when its
    // screen opens) comes back at once with no progress report, so the panel would wait
    // forever on "Waiting for Stockfish…". It is drawn from the answer itself.
    E.searchWhenIdle(fen, k)?.then(r => {
      if(!r || done.has(keyOf(fen))) return;
      done.set(keyOf(fen), fromResult(fen, r, E.isPrimed(r)));
      if(view && keyOf(view.fen) === keyOf(fen)) draw();
    }, () => {});
  }, 400);
}

// A search's stored answer, in the shape of a finished progress report (no speed, no time).
function fromResult(fen, r, saved = false){
  const ls = r.lines?.length ? r.lines : [{ uci: r.best, cp: r.cp, mate: r.mate }];
  const lines = ls.filter(l => l.uci || l.pv).map((l, i) => ({ cp: l.cp ?? null, mate: l.mate ?? null,
    pv: l.pv || (i === 0 && r.pv?.[0] === l.uci ? r.pv : [l.uci]) }));
  return { fen, depth: r.depth || null, target: r.depth || null, lines, done: true, saved };
}
// What memory holds for the board's position without searching (Stockfish off).
function savedHere(){
  const fen = view.fen;
  const r = E.peekSearch?.(fen, view.k || 1) || E.peekSearch?.(fen, 1);
  return r ? fromResult(fen, r, E.isPrimed(r)) : null;
}

export const __evals = import.meta.env.DEV ? evals : null;

function tone(e, mine){
  if(e.mate != null && e.mate !== 0) return (e.mate > 0) === mine ? 'good' : 'bad';
  // To the centipawn, as shown (hundredths), with evalTone's bands in main.js.
  const cp = Math.round(e.cp ?? 0) * (mine ? 1 : -1);
  return cp >= -30 ? 'good' : cp > -60 ? 'mid' : 'bad';
}

function draw(){
  const { el, fen, color } = view;
  if(!el.isConnected) return;
  const stm = turnOf(fen);
  const e = evals.get(keyOf(fen));
  el.hidden = false;
  if(!el.firstChild) build(el);
  const [turn, whole, dot, tenths, depth] = ['le-turn', 'le-whole', 'le-dot', 'le-tenths', 'le-depth']
    .map(c => el.querySelector('.' + c));
  turn.classList.toggle('black', stm === 'b');
  turn.title = stm === 'w' ? 'White to move' : 'Black to move';
  el.classList.remove('good', 'mid', 'bad', 'pending', 'partial');
  el.querySelector('.enginespin')?.remove();
  const p = follows && live && keyOf(live.fen) === keyOf(fen) && !live.only && live.lines?.[0] ? live : null;
  drawPanel();
  // With Stockfish on, the badge is the panel's first line (live, or its last finished
  // search here); the saved number only until there is one. Off: the saved number only.
  const fin = follows ? done.get(keyOf(fen)) : null;
  if(p && !p.done && (!e || follows)){
    // Searching this very position: its number so far, dimmed, and the depth it has reached.
    const l = p.lines[0];
    el.classList.add(tone({ cp: l.cp, mate: l.mate }, color === stm), 'partial');
    fill(el, formatEval(l.cp ?? 0, l.mate, stm), `depth ${p.depth}/${p.target}`);
    el.title = `Stockfish is measuring this position: depth ${p.depth} of ${p.target}`;
    return;
  }
  if(fin?.lines?.[0]){
    const l = fin.lines[0];
    el.classList.add(tone({ cp: l.cp, mate: l.mate }, color === stm));
    fill(el, formatEval(l.cp ?? 0, l.mate, stm), fin.depth ? `depth ${fin.depth}` : '');
    el.title = `This position, by Stockfish${fin.depth ? ' at depth ' + fin.depth : ''}`;
    return;
  }
  if(!e && !follows){
    const s = savedHere()?.lines?.[0];
    if(!s){ el.hidden = true; return; }
    el.classList.add(tone({ cp: s.cp, mate: s.mate }, color === stm));
    const d = savedHere().depth;
    fill(el, formatEval(s.cp ?? 0, s.mate, stm), d ? `depth ${d}` : '');
    el.title = 'This position, as the analysis saved it (Stockfish is off)';
    return;
  }
  if(!e){
    // The pill keeps its size while Stockfish measures (otherwise it shrinks and the spinner
    // sits on the dot): the last numbers stay in place, hidden, and the spinner covers
    // the middle. A first search has no last numbers, so a stand-in of the usual width.
    el.classList.add('pending');
    if(!dot.textContent){ whole.textContent = '+0'; dot.textContent = '.'; tenths.textContent = '00'; depth.textContent = 'depth 20'; }
    el.appendChild(spinner());
    el.title = 'Stockfish is measuring this position';
    return;
  }
  el.classList.add(tone(e, color === stm));
  fill(el, formatEval(e.cp ?? 0, e.mate, stm), e.depth ? `depth ${e.depth}` : '');
  el.title = follows ? `This position, by Stockfish${e.depth ? ' at depth ' + e.depth : ''}`
                     : `This position, as the analysis saved it${e.depth ? ' at depth ' + e.depth : ''} (Stockfish is off)`;
}

// "+0.62" → "+0" "." "62" (hundredths); a mate ("M3", "−M2", "#") has no period and takes the middle.
function fill(el, text, depthText){
  const [whole, dot, tenths, depth] = ['le-whole', 'le-dot', 'le-tenths', 'le-depth'].map(c => el.querySelector('.' + c));
  const i = text.indexOf('.');
  whole.textContent = i < 0 ? '' : text.slice(0, i);
  dot.textContent = i < 0 ? text : '.';
  tenths.textContent = i < 0 ? '' : text.slice(i + 1);
  depth.textContent = depthText;
}

// ---- the engine panel ----
// One line of figures (depth reached / depth asked, speed, time) over a thin bar, then the
// lines: each one's eval, colored from the user's side as the badge is, and its moves, numbered.
// The search on show is the one running; when it is about another position than the board's
// (a line prepared ahead, a move being checked) the moves' numbers say where it is. With
// nothing running, the last finished search of the board's position.
function drawPanel(){
  const panel = view?.panel;
  if(!panel) return;
  let over = false;
  try { over = new Chess(view.fen).isGameOver(); } catch { /* drawn as it is */ }
  if(!panel.isConnected || !E.hasEngine() || (over && !live && follows)){ panel.hidden = true; return; }
  const p = follows ? (live || done.get(keyOf(view.fen)) || null) : savedHere();
  panel.hidden = false;
  if(!panel.firstChild) buildPanel(panel);
  const head = panel.querySelector('.ep-head'), bar = panel.querySelector('.ep-bar > i'),
        rows = panel.querySelector('.ep-lines');
  const running = follows && !!live;
  panel.classList.toggle('running', running);
  panel.classList.toggle('off', !follows);
  if(!follows || p?.saved){
    // Off (or an answer from memory): what was saved here, named as saved, as in Enodare.
    const dep = p?.depth ? ` \u00b7 depth ${p.depth}` : '';
    // Nothing saved: nothing under the section's heading (on the desktop, the "Enable Stockfish"
    // button says it is off).
    head.textContent = !p ? '' : p.saved ? `Saved by the analysis${dep}` : `Stockfish is off \u00b7 last search${dep}`;
    head.title = !p ? 'Nothing saved for this position. Turn Stockfish on to search it'
      : p.saved ? 'Stockfish\u2019s best moves here, as the analysis saved them'
      : 'Stockfish\u2019s last search of this position on this screen';
    bar.style.width = '0%';
    if(!p){ rows.replaceChildren(); return; }
  } else if(!p){
    head.replaceChildren(spinner(), document.createTextNode(' Waiting for Stockfish\u2026'));
    bar.style.width = '0%';
    rows.replaceChildren();
    return;
  }
  if(follows && !p.saved){
    const bits = [`depth ${p.depth}${running ? '/' + p.target : ''}`];
    if(p.nps) bits.push(rate(p.nps));
    if(p.ms != null) bits.push(clock(p.ms));
    head.replaceChildren(...(running ? [spinner(), document.createTextNode(' ')] : []),
                         document.createTextNode(bits.join(' \u00b7 ')));
    head.title = running ? `Stockfish is searching: depth ${p.depth} of ${p.target}` : `Stockfish searched this position to depth ${p.depth}`;
    bar.style.width = `${Math.min(100, Math.round(100 * p.depth / Math.max(1, p.target)))}%`;
  }
  const stm = turnOf(p.fen);
  const mine = view.color === stm;
  rows.replaceChildren(...(p.lines || []).slice(0, 5).map(l => {
    const row = document.createElement('div');
    row.className = 'ep-line';
    const ev = document.createElement('span');
    ev.className = 'ep-eval ' + tone({ cp: l.cp, mate: l.mate }, mine);
    ev.textContent = formatEval(l.cp ?? 0, l.mate, stm);
    const mv = document.createElement('span');
    mv.className = 'ep-pv';
    const san = pvSan(p.fen, l.pv, 14);
    mv.textContent = san;
    row.title = san;
    row.append(ev, mv);
    return row;
  }));
}

function buildPanel(panel){
  const div = c => { const d = document.createElement('div'); d.className = c; return d; };
  const bar = div('ep-bar');
  bar.appendChild(document.createElement('i'));
  panel.replaceChildren(div('ep-head'), bar, div('ep-lines'));
  panel.setAttribute('aria-live', 'off');
}

// A pv in SAN, numbered from the position's own move number: "13…Qb6 14.Nc5 Bxc5".
function pvSan(fen, pv, max){
  const out = [];
  try {
    const c = new Chess(fen);
    for(const u of (pv || []).slice(0, max)){
      const no = c.moveNumber(), white = c.turn() === 'w';
      const m = c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] || undefined });
      out.push(white ? `${no}.${m.san}` : (out.length ? m.san : `${no}\u2026${m.san}`));
    }
  } catch { /* a pv that stops being legal: what came before it */ }
  return out.join(' ');
}
const rate = nps => nps >= 1e6 ? `${(nps / 1e6).toFixed(1)} M nodes/s` : `${Math.round(nps / 1e3)} k nodes/s`;
const clock = ms => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function build(el){
  const span = c => { const s = document.createElement('span'); s.className = c; return s; };
  const left = span('le-left'), right = span('le-right');
  left.append(span('le-turn'), span('le-whole'));
  right.append(span('le-tenths'), span('le-depth'));
  el.replaceChildren(left, span('le-dot'), right);
  el.setAttribute('aria-live', 'polite');
}

function spinner(){
  const s = document.createElement('span');
  s.className = 'enginespin';
  s.setAttribute('role', 'status');
  s.setAttribute('aria-label', 'Stockfish is measuring this position');
  return s;
}
