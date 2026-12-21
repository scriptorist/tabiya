// The Stockfish section's lines (the engine's "thinking process"), folded away or shown:
// click the section's heading (▾ shown / ▸ folded). Folded, the depth, speed, time and
// the bar stay; only the lines go. Kept in the synced settings (`engineLines`, false = folded),
// so the phone and a second computer read the same, and the MCP's drill_options changes it.
// The heading is the desktop sidebar's (wide.js marks it `.ep-fold`); the phone has no engine.

import { setFollow } from '../src/liveeval.js';

const KEY = 'engineLines';
const shown = v => v !== false;
// wide.js builds the heading again each time the window crosses into the wide tier (with a
// fixed tooltip and aria-expanded read from the root), so this updates only the ones on screen.
const paint = on => {
  document.documentElement.dataset.engineLines = on ? 'shown' : 'folded';
  for(const h of document.querySelectorAll('.ep-fold')) h.setAttribute('aria-expanded', String(on));
};

export function installEngineFold(app){
  app.onSettingsApplied(s => paint(shown(s?.[KEY])));
  const toggle = () => {
    const on = !shown(app.getSetting(KEY));
    paint(on);
    void app.saveSetting({ [KEY]: on });
  };
  document.addEventListener('click', e => {
    if(e.target.closest?.('.ep-fold')) toggle();
  });
  document.addEventListener('keydown', e => {
    if((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('.ep-fold')){
      e.preventDefault();
      toggle();
    }
  });
}

// Stockfish on or off, so the engine does not run live when the analysis is done elsewhere
// (e.g. on a server) and is only wanted to double-check a move now and then. Off: nothing follows the board on the Analyze and Trim screens (no search of
// the position on the board, no Trim search); the badge and the section show what was saved.
// The Analyze screen's own questions (its candidates, Get best) still search when it asks
// them. The switch is in the Stockfish heading
// (click, Enter or Space on it), E anywhere on those screens; `engineOn` in the synced settings,
// also through the MCP's drill_options.
const ON = 'engineOn';
const isOn = v => v !== false;
const paintOn = on => {
  document.documentElement.dataset.engineOn = on ? 'on' : 'off';
  for(const b of document.querySelectorAll('.engsw')){
    b.classList.toggle('off', !on);
    b.querySelector('span').textContent = on ? 'Disable Stockfish' : 'Enable Stockfish';
    b.title = on ? 'Stop Stockfish following the board: the eval and the Stockfish section show what the analysis saved (E)'
                 : 'Let Stockfish search the position on the board again (E)';
  }
};
const panelOnScreen = () => [...document.querySelectorAll('.enginepanel')]
  .some(p => p.isConnected && !p.closest('[hidden]') && p.offsetParent !== null);

export function installEngineSwitch(app){
  let last = null;
  const apply = on => { paintOn(on); if(on !== last){ last = on; setFollow(on); } };
  app.onSettingsApplied(s => apply(isOn(s?.[ON])));
  apply(isOn(app.getSetting(ON)));
  const toggle = () => {
    const on = !isOn(app.getSetting(ON));
    apply(on);
    void app.saveSetting({ [ON]: on });
  };
  document.addEventListener('tabiya-engsw', () => paintOn(isOn(app.getSetting(ON))));
  document.addEventListener('click', e => {
    if(e.target.closest?.('.engsw')){ e.preventDefault(); toggle(); }
  });
  document.addEventListener('keydown', e => {
    if(e.key !== 'e' && e.key !== 'E') return;
    if(e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    if(e.target.closest?.('input, textarea, select, [contenteditable="true"], dialog[open]')) return;
    if(document.querySelector('dialog[open]')) return;
    if(!panelOnScreen()) return;
    e.preventDefault();
    toggle();
  });
}
