// Tips: a spotlight card, Next-driven.
//
// The screen dims, ONE real control at a time is lit, and a small card beside it says one
// or two sentences with Next, "2 of 5", an × and a "Don't show tips" switch. It never
// navigates (the lit control is shown, not pressed), so a tip cannot strand anyone on an
// empty screen, and Back has nothing to survive.
//
// Rejected: "tap the real thing" (a new user lands on an empty Bookmarks screen, and the
// tour has to live through screen changes).
//
// This module knows nothing about settings or screens: main.js decides WHEN a tour runs
// and what closing it means. Steps are { target: () => Element|Element[]|null, title,
// text | html };
// a step whose control is not on screen right now is left out, and the "2 of 5" counts
// only the steps that are.
//
// How a tour ends, told to the caller as onEnd({ dontShow }):
//   Done (or Next on the last step), × and Esc all end THIS tour only;
//   `dontShow` is true when the card's "Don't show tips" switch was ticked, which is the
//   one way to turn every tip off. While it is ticked the button reads Done and ends the
//   tour, so a ticked switch never leads to one more step.

import { ICONS } from './icons.js';

let active = null;

export const running = () => !!active;

const shown1 = e => !!e && e.getClientRects().length > 0 && !e.closest('[hidden]');
// A target may be several controls side by side (Train all + Custom training): the spot
// is drawn around all of them, so it fits the buttons and not the row they sit in.
const many = t => (Array.isArray(t) ? t : [t]).filter(shown1);
const shown = t => many(t).length > 0;
function rectOf(t){
  const rs = many(t).map(e => e.getBoundingClientRect());
  const left = Math.min(...rs.map(r => r.left)), top = Math.min(...rs.map(r => r.top));
  const right = Math.max(...rs.map(r => r.right)), bottom = Math.max(...rs.map(r => r.bottom));
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

const make = (tag, cls, text) => {
  const e = document.createElement(tag);
  if(cls) e.className = cls;
  if(text != null) e.textContent = text;
  return e;
};

// Take the tour down without calling either callback: the screen it was about has gone.
export function close(){
  if(!active) return;
  active.teardown();
  active = null;
}

export function runTour(steps, { onEnd } = {}){
  close();
  const live = steps.map(s => ({ ...s, el: s.target() })).filter(s => shown(s.el));
  if(!live.length) return false;

  // The shade catches every tap, so nothing under it can be pressed by accident; the spot
  // is a hole drawn with a shadow, and the card sits above both.
  const shade = make('div', 'tipshade');
  const spot = make('div', 'tipspot');
  const card = make('div', 'tipcard');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  const title = make('h3', 'tiptitle');
  // A div, not a p: a step's `html` may hold a list.
  const text = make('div', 'tiptext');
  const row = make('div', 'tiprow');
  const count = make('span', 'tipcount');
  // The × closes this tip (as Esc does): every modal in the app closes with an × in its
  // top right corner, never a Close button. Turning tips off is the switch's job.
  const skip = make('button', 'ghost modal-x tipskip');
  skip.innerHTML = ICONS.close;
  skip.title = 'Close (Esc)';
  skip.setAttribute('aria-label', 'Close the tip');
  const next = make('button', 'tipnext', 'Next');
  skip.type = next.type = 'button';
  const head = make('div', 'overlayhead');
  head.append(title, skip);
  const dont = make('label', 'switch tipdont');
  const box = make('input');
  box.type = 'checkbox';
  box.setAttribute('role', 'switch');            // drawn as a toggle (style.css .tipdont)
  dont.append(box, make('span', null, "Don't show tips"));
  row.append(dont, count, next);
  card.append(head, text, row);
  card.setAttribute('aria-labelledby', 'tiptitle');
  title.id = 'tiptitle';
  document.body.append(shade, spot, card);

  let i = 0;
  const place = () => {
    const el = live[i].el;
    if(!shown(el)) return;
    const r = rectOf(el);
    const pad = 6;
    Object.assign(spot.style, {
      left: `${r.left - pad}px`, top: `${r.top - pad}px`,
      width: `${r.width + 2 * pad}px`, height: `${r.height + 2 * pad}px`
    });
    // Below the control when there is room for the card; else beside it (a tall target on a
    // wide screen: the deck's stats, the Explore rows), so the card never sits over the
    // buttons the tip names; above it as the last resort. Measured, because the card's
    // height depends on how long the text is.
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    const ch = card.offsetHeight, cw = card.offsetWidth, gap = 14;
    const clampTop = t => Math.min(Math.max(8, t), vh - ch - 8);
    const below = r.bottom + pad + gap;
    let top, left;
    if(below + ch <= vh - 8){
      top = below;
      left = Math.min(Math.max(8, r.left + r.width / 2 - cw / 2), vw - cw - 8);
    } else if(r.right + pad + gap + cw <= vw - 8){
      top = clampTop(r.top + r.height / 2 - ch / 2);
      left = r.right + pad + gap;
    } else if(r.left - pad - gap - cw >= 8){
      top = clampTop(r.top + r.height / 2 - ch / 2);
      left = r.left - pad - gap - cw;
    } else {
      top = Math.max(8, r.top - pad - gap - ch);
      left = Math.min(Math.max(8, r.left + r.width / 2 - cw / 2), vw - cw - 8);
    }
    Object.assign(card.style, { top: `${top}px`, left: `${left}px` });
  };
  const last = () => i === live.length - 1 || box.checked;
  const label = () => { next.textContent = last() ? 'Done' : 'Next'; };
  const show = () => {
    const s = live[i];
    title.textContent = s.title;
    // `html` is the app's own constant markup (bold UI names, a short list), never data.
    if(s.html) text.innerHTML = s.html; else text.textContent = s.text;
    // No "1 of 1" on a screen's single card.
    count.textContent = live.length > 1 ? `${i + 1} of ${live.length}` : '';
    label();
    many(s.el)[0].scrollIntoView({ block: 'center', behavior: 'instant' });
    place();
    next.focus({ preventScroll: true });
  };
  const finish = () => { const dontShow = box.checked; close(); onEnd?.({ dontShow }); };
  const onKey = e => {
    if(e.key === 'Escape'){ e.preventDefault(); finish(); }
  };

  next.addEventListener('click', () => {
    if(!last()){ i++; show(); } else finish();
  });
  box.addEventListener('change', label);
  skip.addEventListener('click', finish);
  window.addEventListener('resize', place);
  // A screen may still be laying itself out (the desktop's two columns, a late sync redraw),
  // which no resize or scroll reports: the spot follows its control a few times a second.
  const follow = setInterval(place, 250);
  window.addEventListener('scroll', place, true);
  document.addEventListener('keydown', onKey);

  active = {
    teardown(){
      clearInterval(follow);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('keydown', onKey);
      shade.remove(); spot.remove(); card.remove();
    }
  };
  show();
  return true;
}
