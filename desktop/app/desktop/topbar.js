// The desktop's top bar: the window's own title bar, drawn by the page.
//
//   left   — ⚙, then Back and ⌂. Back presses the page's own hidden Back arrow.
//   center — "Tabiya", always, on the window's exact middle.
//   right  — Learning · Bookmarks · Analysis (⚙ is on the far left),
//            then the window's buttons, which Electron draws in Tabiya's colors
//            (titleBarOverlay, electron/main.js) — so the window keeps its frame and stays
//            resizable from its edges.
//
// Each page loses its header row: its Back, its home button and its title (the bar's Back
// and ⌂ do their work). A header that holds anything else keeps it — the drill's counter and rings,
// Bookmarks' "Analyze bookmarks". The phone keeps its headers (its own design is still to come).

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text != null) n.textContent = text;
  return n;
};
// A gear drawn as one (Lucide's "settings").
const GEAR_SVG = '<svg class="hdricon" viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false" '
  + 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38'
  + 'a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73'
  + 'l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25'
  + 'a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74'
  + 'l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>'
  + '<circle cx="12" cy="12" r="3"/></svg>';
const HOME_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">'
  + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" '
  + 'd="M3.5 11 12 4l8.5 7M6 9.5V20h4.5v-5.5h3V20H18V9.5"/></svg>';

let APP = null, bar = null, trailBox = null;

export function installTopbar(app){
  APP = app;
  document.documentElement.classList.add('has-topbar');
  bar = el('header', 'topbar');
  bar.id = 'topbar';
  trailBox = el('nav', 'tb-trail');
  trailBox.setAttribute('aria-label', 'Back and Home');
  const title = el('div', 'tb-title', 'Tabiya');
  const right = el('div', 'tb-right');
  // Settings on the far left, before ⌂: a smaller gear, with its word
  // (which goes with the others' when the bar is crowded).
  const left = el('div', 'tb-left');
  const gear = document.getElementById('gosettings');
  if(gear){
    gear.classList.add('hdrbtn', 'tb-settings');
    gear.title = 'Settings (Ctrl+,)';
    gear.innerHTML = GEAR_SVG + '<span class="hdrtext">Settings</span>';
    left.appendChild(gear);
  }
  left.appendChild(trailBox);
  bar.append(left, title, right);
  document.body.prepend(bar);

  // The doors move here from the home header; anything a module adds beside them later
  // (analyze.js puts Analysis and Queue before Bookmarks) lands here too, by the same parent.
  const homeHeader = document.querySelector('#home > header.bar');
  // Learning · Bookmarks · Analysis, in that order.
  for(const id of ['statsbtn', 'bookmarksbtn']){
    const b = document.getElementById(id);
    if(b) right.appendChild(b);
  }
  for(const b of [...(homeHeader?.querySelectorAll('.hdrbtn') || [])]) right.appendChild(b);
  new MutationObserver(() => {
    for(const b of [...(homeHeader?.querySelectorAll('.hdrbtn') || [])]) right.appendChild(b);
  }).observe(homeHeader || document.body, { childList: true });

  APP.onScreenShown(r => { tidyHeader(r.screen); drawNav(r); });
  // ⚠️ Measured again a moment later, and when the window buttons' area moves: on restoring a
  // maximized window the resize event can come before that area has its new size, and the
  // bar would judge the old room and run the doors into "Tabiya".
  const refit = () => fitBar();
  const later = () => { refit(); requestAnimationFrame(refit); setTimeout(refit, 150); setTimeout(refit, 500); };
  window.addEventListener('resize', later);
  navigator.windowControlsOverlay?.addEventListener?.('geometrychange', later);
  // A count that grows (Bookmarks 221 → 1,221) or a door that appears can crowd the bar too.
  new MutationObserver(() => fitBar()).observe(right, { subtree: true, childList: true, characterData: true });
  watchTheme();
  const r = APP.currentRoute?.();
  if(r){ tidyHeader(r.screen); drawNav(r); }
}

// ---- the page's own header: only what the bar does not do stays ----
function tidyHeader(screen){
  const sec = document.getElementById(screen);
  const head = sec?.querySelector(':scope > header.bar');
  if(!head) return;
  for(const n of head.children){
    // A page title marked .tb-keep stays (the PGN editor's file name: nothing else says it).
    const navOnly = !n.matches('.tb-keep') && n.matches('.back, .homebtn, .barnav, h1, h2, .spacer:empty');
    n.classList.toggle('tb-gone', navOnly);
  }
  head.classList.toggle('tb-empty', ![...head.children].some(n => !n.classList.contains('tb-gone')));
}

// ---- Back and ⌂ ----
// No breadcrumb trail: Back and ⌂, as the
// phone has them. Back presses the page's own (hidden) Back arrow, so it does exactly what the
// phone's does, through the one history stack (Alt+← too).
const BACK_SVG = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false" fill="none" '
  + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
function drawNav(r){
  const atHome = r.screen === 'home' || r.screen === 'intro';
  const home = el('button', 'tb-home' + (atHome ? ' on' : ''));
  home.type = 'button';
  home.title = 'Home';
  home.setAttribute('aria-label', 'Home');
  home.innerHTML = HOME_SVG;
  home.addEventListener('click', () => { if(!atHome) APP.homeNow(); });
  const parts = [];
  if(!atHome){
    const back = el('button', 'ghost icon hdrbtn tb-back');
    back.type = 'button';
    back.title = 'Back (Alt+←)';
    back.innerHTML = BACK_SVG + '<span class="hdrtext">Back</span>';
    back.addEventListener('click', () => {
      const own = document.querySelector(`#${r.screen} > header.bar button.back:not(.homebtn)`);
      if(own) own.click(); else history.back();
    });
    parts.push(back);
  }
  parts.push(home);
  trailBox.replaceChildren(...parts);
  fitBar();
}

// Too little room ("Tabiya" ran into the doors in a narrow window): the
// doors drop their words and keep their icons and counts, as on the phone; if even that does not
// clear the middle, the name in the middle goes.
function fitBar(){
  if(!bar) return;
  bar.classList.remove('tb-compact', 'tb-notitle');
  const title = bar.querySelector('.tb-title'), right = bar.querySelector('.tb-right');
  const left = bar.querySelector('.tb-left');
  const clash = () => {
    const t = title.getBoundingClientRect();
    // The window buttons' area, where the browser knows it; the bar's padding keeps it free.
    const wco = navigator.windowControlsOverlay?.visible ? navigator.windowControlsOverlay.getTitlebarAreaRect() : null;
    const rightEdge = right.getBoundingClientRect();
    return rightEdge.left < t.right + 16 || left.getBoundingClientRect().right > t.left - 16
      || (wco && wco.width && rightEdge.right > wco.x + wco.width + 1);
  };
  if(clash()) bar.classList.add('tb-compact');
  if(clash()) bar.classList.add('tb-notitle');
}

// ---- the window buttons follow the theme ----
function watchTheme(){
  const paint = () => {
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue('--bg').trim() || '#1b1b1f';
    const fg = cs.getPropertyValue('--fg').trim() || '#e9e9ee';
    window.tabiyaDesktop?.win?.overlayColors(bg, fg);
  };
  new MutationObserver(paint).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  paint();
}
