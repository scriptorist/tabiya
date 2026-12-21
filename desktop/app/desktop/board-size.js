// Settings › This computer: the board's size, so the board can grow beyond 416 px beside
// the sidebars. A setting kept per KIND of device — so it lives in the synced settings under
// the computer's own key, and a second computer pointed at the folder gets it too. The
// phone's board fills its width and never reads it. ❌ No resize handles on the board: they
// would show up on every move.
//
// 416 is the floor and the default. The board is a multiple of 8 so chessground's
// squares stay whole. A size the window cannot hold is held back by the stylesheet's
// max-width, never by rewriting what the user chose.

import { iconButton } from '../src/icons.js';

const KEY = 'boardSizeComputer';
const MIN = 416, MAX = 880, STEP = 8;

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text != null) n.textContent = text;
  return n;
};
const clamp = v => Math.min(MAX, Math.max(MIN, Math.round((Number(v) || MIN) / STEP) * STEP));
const show = px => document.documentElement.style.setProperty('--board', `${px}px`);

export function installBoardSize(app){
  app.onSettingsApplied(s => show(clamp(s?.[KEY])));

  const box = el('fieldset', 'field');
  box.id = 'boardfield';
  box.dataset.tab = 'This computer';
  box.appendChild(el('legend', null, 'Board'));
  const r = el('div', 'acc');
  const name = el('span', 'name', 'Board size');
  name.appendChild(el('small', null, 'Every board on this computer. 416 px is the default.'));
  const ctl = el('span', 'boardsizectl');
  const range = el('input');
  Object.assign(range, { type: 'range', min: MIN, max: MAX, step: STEP });
  const out = el('span', 'boardsizeval');
  // The same button, label and size as the shared "Default values" (#nagdefaults).
  const reset = iconButton('pill sm', 'reset', 'Default values');
  const sync = () => {
    const px = clamp(app.getSetting(KEY));
    range.value = String(px);
    out.textContent = `${px} px`;
    reset.disabled = px === MIN;
  };
  // Live while dragging; saved (and synced) on release.
  range.addEventListener('input', () => { const px = clamp(range.value); out.textContent = `${px} px`; show(px); });
  range.addEventListener('change', () => { void app.saveSetting({ [KEY]: clamp(range.value) }).then(sync); });
  reset.addEventListener('click', () => { show(MIN); void app.saveSetting({ [KEY]: MIN }).then(sync); });
  ctl.append(range, out, reset);
  r.append(name, ctl);
  box.appendChild(r);
  sync();
  app.onSettingsApplied(() => { if(!box.contains(document.activeElement)) sync(); });

  const before = document.getElementById('computerfield') || document.getElementById('enginefield');
  before?.parentNode.insertBefore(box, before);
}
