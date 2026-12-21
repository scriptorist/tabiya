// The app's monochrome line icons (24x24, class "bi", stroked in currentColor) and the button
// helpers. Static markup, so innerHTML is safe with these. CSS classes (style.css):
//   pill            the rounded button with an icon (outlined, blue icon); add "cta" for the filled
//                   call to action, "danger" for a delete, "sm" for a compact one.
//   ico-inline      an icon inside running text (inlineIcon() adds it), sized to the text.
// Desktop files import this as '../src/icons.js'.

const svg = body => `<svg viewBox="0 0 24 24" class="bi" aria-hidden="true" focusable="false">${body}</svg>`;
const BOOKMARK = '<path d="M6.5 3h11a1.5 1.5 0 0 1 1.5 1.5V21l-7-4.2L5 21V4.5A1.5 1.5 0 0 1 6.5 3z"/>';

export const ICONS = {
  play: '<svg viewBox="8 5 11 14" class="bi fill" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z"/></svg>',
  sliders: svg('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),
  compass: svg('<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>'),
  details: svg('<path d="M4 6h16M4 12h16M4 18h10"/>'),
  bulb: svg('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  unlock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.7-1.5"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>'),
  bookmark: svg(BOOKMARK),
  bookmarkOff: svg(BOOKMARK + '<path d="M3 3l18 18"/>'),
  next: svg('<path d="M9 6l6 6-6 6"/>'),
  prev: svg('<path d="M15 6l-6 6 6 6"/>'),
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  comment: svg('<path d="M5 4h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-5 4V5a1 1 0 0 1 1-1z"/>'),
  replay: svg('<path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5"/><path d="M4 3.5v5h5"/>'),
  warn: svg('<path d="M12 3.5L2.5 20h19z"/><path d="M12 10v4M12 17v.01"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  trash: svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'),
  restore: svg('<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5"/><path d="M3.5 3.5v5h5"/><path d="M12 8v4l3 2"/>'),
  archive: svg('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/>'),
  reset: svg('<path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"/>'),
  folder: svg('<path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/>'),
  file: svg('<path d="M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v5h5"/>'),
  funnel: svg('<path d="M3 5h18l-7 8v6l-4 2v-8z"/>'),
  pause: svg('<path d="M9 5v14M15 5v14"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="1.5"/>'),
  gauge: svg('<path d="M4 15a8 8 0 0 1 16 0"/><path d="M12 15l3.5-3.5"/><path d="M5 19.5h14"/>'),
  mouse: svg('<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v4"/>'),
  copy: svg('<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>')
};

// The icon, then the label, in a button whose other attributes the caller sets.
export function setIconLabel(b, icon, text){
  b.innerHTML = ICONS[icon];
  const sp = document.createElement('span');
  sp.textContent = text;
  b.appendChild(sp);
}
export function iconButton(cls, icon, text){
  const b = document.createElement('button');
  if(cls) b.className = cls;
  b.type = 'button';
  setIconLabel(b, icon, text);
  return b;
}
// Markup for an icon inside a line of text (instead of an emoji in a message).
export function inlineIcon(icon){
  return (ICONS[icon] || '').replace('class="bi', 'class="bi ico-inline');
}
