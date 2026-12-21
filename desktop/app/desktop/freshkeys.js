/* A COPY of FreshAgent's keys.js, a shortcut helper shared with other apps; keep the copies
   in step when fixing something general. Tabiya passes its controls and areas from
   keys.js › installKeys.

   Hold F1 to see the shortcuts of what is in front.

   1. HOLD F1: every shortcut that works in the window in front (the main
      window, or the dialog on top of it) shows as a small badge. Letting go
      of F1 takes them away.
   2. A control with a shortcut gets its key on a badge at its corner: the
      "(…)" at the end of its tooltip, which is where the page writes it
      anyway, or the page's own list (`controls`).
   3. A key with no control (e.g. Ctrl+B in a text box, Ctrl+F in a list)
      is shown as a small card by the area where it works (`areas`); each
      area names the places its card may take, best first, and the cards
      are laid out together so that none covers another.
   4. Alt+1…9 press the page's numbered controls (`digits`: e.g. the first
      nine items of a list, or the tabs of Settings), and their badges show the digit.

   No hold-Alt letters: the letters stay free for the app's own shortcuts.
   Nothing here knows the page's code: each page calls
   FreshKeys.install({root, controls, areas, digits}) with its own lists. */
(function () {
  "use strict";

  function anchorOf(n) {
    if (n.matches && n.matches("input[type=checkbox], input[type=radio]")) return n.closest("label") || n;
    if (n.classList && n.classList.contains("cm-content")) return n.closest(".cm-editor") || n;
    return n;
  }
  // Where a control is, for its badge: a wide row (a sidebar's full-width
  // button) counts from its icon and label only, at its full height, so the
  // badge sits by what the eye reads, not out at the row's far end.
  function rectOf(n) {
    const b = anchorOf(n).getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(n);
    const c = range.getBoundingClientRect();
    // Only a wide row: an icon button (a lone "+") is not one.
    if (!c.width || c.width > b.width * 0.6 || b.width < b.height * 4) return b;
    return {left: c.left, right: c.right, width: c.width, top: b.top, bottom: b.bottom, height: b.height, row: true};
  }
  function usable(n) {
    if (!n || !n.isConnected || n.disabled || n.getAttribute("aria-disabled") === "true") return false;
    const a = anchorOf(n);
    if (a.closest("[hidden]") || !a.getClientRects().length) return false;
    return getComputedStyle(a).visibility !== "hidden";
  }
  // "(Ctrl+,)" at the end of a tooltip: the control's own shortcut.
  const SHORTCUT = /^(?:(?:Ctrl|Shift|Alt)\+)*(?:[A-Z0-9,.+-]|Enter|Esc|Tab|Space|F\d{1,2})$/;
  function keyOfTitle(n) {
    const m = /\(([^()]+)\)\s*$/.exec(n.title || "");
    return m && SHORTCUT.test(m[1].trim()) ? m[1].trim() : "";
  }
  function inView(n) {
    const r = n.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return false;
    const x = Math.min(window.innerWidth - 1, Math.max(0, r.left + Math.min(r.width / 2, 12)));
    const y = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2));
    const hit = document.elementFromPoint(x, y);
    return !!hit && (n.contains(hit) || hit.contains(n) || anchorOf(n).contains(hit));
  }

  let spec = {root: () => document.body};

  // What is shown now: [{el, key}] for controls, [{el, rows, place}] for areas.
  function resolve() {
    const root = spec.root();
    const seen = new Set(), tips = [];
    // No badge for a key that explains itself (a bare Enter, Esc, Tab,
    // Backspace or arrow) or that the control already shows in its text
    // (the badge would only repeat it).
    const PLAIN = /^(?:Enter|Esc|Tab|Backspace|[↑↓←→])$/;
    const shows = (n, key) => (anchorOf(n).textContent || "").replace(/\s+/g, "").includes(key.replace(/\s+/g, ""));
    const add = (n, key, place) => {
      if (!n || !key || seen.has(n) || !root.contains(n) || !usable(n)) return;
      if (PLAIN.test(key) || shows(n, key)) return;
      seen.add(n);
      tips.push({el: n, key, place});
    };
    // A control may name its badge's place: [el, key, "below"] (e.g. Tabiya's top bar:
    // a row of buttons whose badges all hang under them, over whatever the page has there).
    for (const [n, key, place] of (spec.controls ? spec.controls(root) : [])) add(n, key, place);
    for (const n of root.querySelectorAll("[title]")) add(n, keyOfTitle(n));
    (spec.digits ? spec.digits(root) : []).filter(usable).slice(0, 9).forEach((n, i) => {
      if (seen.has(n)) return;
      seen.add(n);
      tips.push({el: n, key: "Alt+" + (i + 1), digit: true});
    });
    const areas = (spec.areas ? spec.areas(root) : [])
      .filter((a) => a.el && root.contains(a.el) && usable(a.el) && a.rows && a.rows.length);
    return {tips, areas};
  }

  // ------------------------------------------------------------ the badges

  const STYLE = `
#keytips { position: fixed; inset: 0; z-index: 3000; pointer-events: none; }
.keytip { position: fixed; display: inline-flex; align-items: center; padding: 2px 3px; box-sizing: border-box;
  border-radius: 7px; background: var(--panel, #1a1b1e); border: 1.5px solid var(--accent); white-space: nowrap;
  box-shadow: 0 1px 4px rgba(0,0,0,.35); }
.keytip.num { border-color: var(--text); }
.kc { display: inline-block; min-width: 18px; height: 18px; padding: 0 5px; box-sizing: border-box;
  border: 1px solid var(--rule, #4a4e56); border-bottom-width: 2.5px; border-radius: 5px;
  background: var(--raised, #212226); color: var(--text); font: 600 11px/15px system-ui, sans-serif; text-align: center; }
.kc-sep { margin: 0 2px; color: var(--dim, #8f9297); font: 600 11px/18px system-ui, sans-serif; }
.kc-word { color: var(--text); font: 500 11.5px/18px system-ui, sans-serif; }
.keycard .kc { height: 16px; min-width: 16px; padding: 0 4px; font-size: 10.5px; line-height: 13px; }
.keycard .kc-sep, .keycard .kc-word { line-height: 16px; }
.keycard { position: fixed; display: grid; grid-template-columns: auto auto; gap: 2px 10px; align-items: baseline;
  max-width: 440px; padding: 7px 10px; box-sizing: border-box; border-radius: 10px;
  background: var(--panel, #1a1b1e); color: var(--text); border: 1.5px solid var(--accent);
  font: 12px/1.35 system-ui, sans-serif; box-shadow: 0 2px 12px rgba(0,0,0,.35); }
.keylines { position: fixed; left: 0; top: 0; width: 100vw; height: 100vh; overflow: visible; }
.keyring { fill: none; stroke: var(--accent); stroke-width: 1.5; }
.keylead { stroke: var(--accent); stroke-width: 1.5; }
.keydot { fill: var(--accent); }
.keyarrow { position: fixed; width: 2px; background: var(--accent); border-radius: 1px; }
.keyarrow::after { content: ""; position: absolute; left: -5px; border: 6px solid transparent; }
.keyarrow.up::after { top: -8px; border-bottom-color: var(--accent); border-top-width: 0; }
.keyarrow.down::after { bottom: -8px; border-top-color: var(--accent); border-bottom-width: 0; }
.keycard b { white-space: nowrap; display: inline-flex; align-items: center; flex-wrap: nowrap; }
.keycard span { color: var(--text); }`;

  // Keys spelled out ("Ctrl, Alt, Shift, Enter"), each drawn as a key cap
  // in CSS that looks like a key: "Ctrl+Shift+P" is three
  // caps joined by "+", "A / B" two choices, a word that is no key ("click",
  // "wheel") stays plain text. A "+" key is written "Ctrl++".
  const KEYNAME = /^(Ctrl|Alt|Shift|Enter|Esc|Tab|Space|Insert|Backspace|Delete|Home|End|Page Up|Page Down|F\d{1,2}|[A-Z0-9]|[=,.+\-−]|[↑↓←→]|\d…\d+)$/;
  const ARROWS = {Up: "↑", Down: "↓", Left: "←", Right: "→"};
  function capTokens(text) {
    const out = [];
    String(text).split(" / ").forEach((alt, i) => {
      if (i) out.push({sep: " / "});
      alt.split(/\+(?=.)/).forEach((part, j) => {
        if (j) out.push({sep: "+"});
        const k = ARROWS[part] || part;
        out.push(KEYNAME.test(k) ? {key: k} : {word: part});
      });
    });
    return out;
  }
  function keycaps(text) {
    const box = document.createDocumentFragment();
    for (const t of capTokens(text)) {
      const n = document.createElement("span");
      n.className = t.key ? "kc" : t.sep ? "kc-sep" : "kc-word";
      n.textContent = t.key || t.sep || t.word;
      box.appendChild(n);
    }
    return box;
  }

  let layer = null, shown = false, timer = 0;
  function draw() {
    if (!layer) {
      const st = document.createElement("style");
      st.textContent = STYLE;
      document.head.appendChild(st);
      layer = document.createElement("div");
      layer.id = "keytips";
      layer.setAttribute("aria-hidden", "true");
      document.body.appendChild(layer);
    }
    layer.replaceChildren();
    // Everything is measured on screen (getBoundingClientRect) and placed
    // back in the page's own pixels: a page zoomed with CSS zoom on
    // <html> scales left/top and sizes but not the rects (at 120% the
    // cards came out bigger and further right).
    const z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const vw = Math.min(window.innerWidth, document.documentElement.clientWidth * z), vh = window.innerHeight;
    const put = (n, p) => { n.style.left = p.x / z + "px"; n.style.top = p.y / z + "px"; };
    const size = (n) => { const b = n.getBoundingClientRect(); return [b.width, b.height]; };
    const {tips, areas} = resolve();
    const placed = [];
    // Every other control on screen, badge or not: nothing is drawn over it.
    // A row counts whole here (a sidebar's full-width button: a badge on its
    // empty end reads as that row's key), and so does a text box (a message box);
    // a status line only by its text.
    const solid = [...spec.root().querySelectorAll("button, a[href], input, select, textarea, .cm-editor, [role=status]")]
      .filter((n) => inView(anchorOf(n)) && getComputedStyle(anchorOf(n)).visibility !== "hidden")
      .map((n) => [n, n.matches("[role=status]") ? rectOf(n) : anchorOf(n).getBoundingClientRect()]);
    const box4 = (k) => ({x: k.left, y: k.top, w: k.width, h: k.height});
    const hard = solid.map(([, k]) => box4(k));
    // The cards first, so the badges can step around them.
    const cards = [];
    for (const a of areas) {
      // An area may give the part of it that is really seen (a.rect): e.g.
      // a list that runs on under a box floating over it.
      const r = clip(a.rect ? a.rect() : a.el.getBoundingClientRect(), vw, vh);
      if (!r) continue;
      const c = document.createElement("div");
      c.className = "keycard";
      for (const [k, v] of a.rows) {
        const kb = document.createElement("b"); kb.appendChild(keycaps(k));
        const vs = document.createElement("span"); vs.textContent = v;
        c.append(kb, vs);
      }
      c.style.maxWidth = Math.min(440, (vw - 16) / z) + "px";
      layer.appendChild(c);
      const [w, h] = size(c);
      const places = [].concat(a.place || "top");
      // Each place, and the same place slid past the controls it would cover
      // and lined up with either edge of its area: otherwise a card can lie
      // over a control placed on top of its area.
      const cands = [];
      for (const pl of places) {
        const p = spot(pl, r, w, h, vw, vh);
        cands.push(p);
        const xs = [p.x, Math.max(4, r.left), Math.min(vw - w - 4, r.right - w)];
        for (const x of xs) {
          let q = Object.assign({}, p, {x});
          for (let k = 0; k < 4; k++) {
            const hit = hard.filter((s) => overArea(q, s) > 0 && !(s.x <= r.left && s.x + s.w >= r.right && s.y <= r.top && s.y + s.h >= r.bottom));
            if (!hit.length) break;
            const y = pl === "above" ? Math.min(...hit.map((s) => s.y)) - h - 14 : Math.max(...hit.map((s) => s.y + s.h)) + 14;
            if (y < 4 || y + h > vh - 4) { q = null; break; }
            q = Object.assign({}, q, {y});
          }
          if (q && (q.x !== p.x || q.y !== p.y)) cands.push(Object.assign(q, {moved: p.moved + Math.abs(q.x - p.x) / 4 + Math.abs(q.y - p.y) / 2}));
        }
      }
      cards.push({c, r, cands});
    }
    const keep = tips.map((it) => rectOf(it.el));
    // A card steps around every control too, not only the badged ones (a card
    // over an unbadged button hides it).
    const at = layout(cards, keep.concat(solid.map(([, k]) => k)), vh);
    for (const [i, p] of at.entries()) { put(cards[i].c, p); placed.push(p); }
    // A card outside its area points at it, along a line that crosses no
    // other card (an arrow through a card runs over its words).
    for (const [i, p] of at.entries()) {
      const ar = cards[i].r;
      let y1, y2, dir;
      if (p.y >= ar.bottom) [y1, y2, dir] = [ar.bottom + 9, p.y, "up"];
      else if (p.y + p.h <= ar.top) [y1, y2, dir] = [p.y + p.h, ar.top - 9, "down"];
      else continue;
      const lo = Math.max(ar.left, p.x) + 12, hi = Math.min(ar.right, p.x + p.w) - 12;
      if (lo > hi) continue;
      const mid = (lo + hi) / 2;
      const clear = (x) => !placed.some((q) => q !== p && x > q.x - 4 && x < q.x + q.w + 4 && q.y < y2 && q.y + q.h > y1);
      let ax = null;
      for (let d = 0; d <= (hi - lo) / 2 && ax === null; d += 8) {
        if (clear(mid - d)) ax = mid - d; else if (clear(mid + d)) ax = mid + d;
      }
      if (ax !== null) arrow(ax, y1, y2, dir);
    }
    for (const p of placed) p.c = true;     // the cards, as against the badges
    let digitsInside = null;
    // Every ringed control, so two rings side by side share the gap instead of touching.
    const ringed = tips.filter((t) => inView(anchorOf(t.el))).map((t) => anchorOf(t.el).getBoundingClientRect());
    for (const it of tips) {
      const box = anchorOf(it.el);
      if (!inView(box)) continue;
      const r = rectOf(it.el);
      const b = document.createElement("span");
      b.className = "keytip" + (it.digit ? " num" : "");
      b.appendChild(keycaps(it.key));
      layer.appendChild(b);
      const [w, h] = size(b);
      // Above the control, never over it, with an arrow down to it;
      // centered on it, like everything else. When that place
      // is off the window or taken (a control at the top edge, two buttons
      // one over the other): below it with an arrow up, else beside it.
      // Never on a control that has a badge of its own.
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      // The text beside it in its own line (a section's name before its
      // button: FOLDERS · Add folder): a badge never covers it.
      const words = [...(box.parentElement ? box.parentElement.children : [])]
        .filter((n) => n !== box && !n.contains(box) && n.textContent.trim())
        // A neighbor that is a control is no label (otherwise, in a row of buttons, the
        // first badge goes beside its button and the rest below theirs).
        .filter((n) => !n.matches("button, a[href], input, select, textarea"))
        .map((n) => { const g = document.createRange(); g.selectNodeContents(n); return g.getBoundingClientRect(); })
        .filter((k) => k.width);
      const meets = (p, q) => p.x < q.x + q.w + 2 && q.x < p.x + p.w + 2 && p.y < q.y + q.h + 1 && q.y < p.y + p.h + 1;
      // Strict: no control at all, a row counted whole. Loose (only when no
      // strict place is left): a row only by its label, as before.
      // A control of the page keeps its badge below the app's top bar (it covered the
      // "Tabiya" title above Analyze all… / Analyze bookmarks).
      const bar = document.getElementById("topbar");
      const ceil = bar && !bar.contains(it.el) ? bar.getBoundingClientRect().bottom + 2 : 2;
      const free0 = (p) => p.x >= 2 && p.y >= ceil && p.x + w <= vw - 2 && p.y + h <= vh - 2
        && !placed.some((q) => meets(p, q))
        && !keep.some((k) => meets(p, {x: k.left, y: k.top, w: k.width, h: k.height}))
        && !words.some((k) => meets(p, {x: k.left, y: k.top, w: k.width, h: k.height}))
        && !onText(p);
      const free = (p) => free0(p) && !solid.some(([n, k]) => n !== it.el && !holds(k, r) && meets(p, box4(k)));
      const loose = (p) => free0(p) && !solid.some(([n]) => n !== it.el && meets(p, box4(rectOf(n))));
      // A row of a list (a sidebar's full-width button): the badge right after
      // its label, on its line, like every other row of the list: one place
      // for all of them, never one above and the next below (consistency).
      // A control on its own: above, below, beside.
      const above = {x: cx - w / 2, y: r.top - h - 12, w, h}, below = {x: cx - w / 2, y: r.bottom + 12, w, h};
      const left = {x: r.left - w - 8, y: cy - h / 2, w, h}, right = {x: r.right + 8, y: cy - h / 2, w, h};
      // None free: the nearest free place a little further off or along,
      // still over or beside its control, before covering anything.
      const near = [];
      for (const g of [20, 32]) {
        for (const s of [0, -0.4, 0.4]) {
          near.push({x: cx - w / 2 + s * w, y: r.top - h - g, w, h}, {x: cx - w / 2 + s * w, y: r.bottom + g, w, h});
        }
      }
      for (const s of [-1, 1]) near.push({x: r.left - w - 8, y: cy - h / 2 + s * (h + 4), w, h}, {x: r.right + 8, y: cy - h / 2 + s * (h + 4), w, h});
      // A button in a labeled line (FILES · Add file): first on its own line,
      // so its badge never sits on the next row and reads as that row's key.
      // A numbered card (Alt+1…9 on a list of cards): beside its card, like the others, or none.
      const numbered = it.digit || /^Alt\+[1-9]$/.test(it.key);
      const order = r.row ? [right] : numbered ? [left, right] : words.length ? [left, right, above, below] : [above, below, left, right];
      const all = r.row || numbered ? order : order.concat(near);
      // Alt+1…9 (a strip of tabs): all in one place, like the rows of a list.
      // Below their tabs when every one fits there; else each inside its tab,
      // at its right end, before its × (never some below and others over
      // their tab's name).
      if (it.digit && digitsInside === null) {
        digitsInside = tips.some((t) => {
          if (!t.digit || !inView(anchorOf(t.el))) return false;
          const k = rectOf(t.el), q = {x: (k.left + k.right) / 2 - w / 2, y: k.bottom + 12, w, h};
          return q.y + h > vh - 2 || placed.some((c) => c.c && meets(q, c))
            || solid.some(([n, s]) => n !== t.el && !t.el.contains(n) && !holds(s, k) && meets(q, box4(s)));
        });
      }
      let inner = null;
      if (it.digit && digitsInside) {
        const ends = [...it.el.querySelectorAll("button, [role=button], .x")].filter((n) => n.getClientRects().length)
          .map((n) => n.getBoundingClientRect()).filter((k) => k.left > cx);
        const end = ends.length ? Math.min(...ends.map((k) => k.left)) - 4 : r.right - 6;
        inner = {x: Math.max(r.left + 4, end - w), y: cy - h / 2, w, h};
      }
      // "below": under it, or a little along, past the badges already drawn; nothing else checked.
      const forced = it.place === "below"
        && [below, ...[0.4, -0.4, 0.8].map((s) => ({x: cx - w / 2 + s * w, y: r.bottom + 12, w, h}))]
          .find((q) => q.x >= 2 && q.x + w <= vw - 2 && !placed.some((o) => meets(q, o)));
      const found = inner || forced || all.find(free) || all.find(loose);
      // A numbered card cut off by the window's foot has no free place: no badge, rather
      // than one pushed onto the card above (Alt+5 sat on the 4th card's Delete).
      if (!found && numbered) { b.remove(); continue; }
      const p = found || fit(Math.max(2, cx - w / 2), Math.max(ceil, r.top - h - 12), w, h, r, vw, placed);
      placed.push(p);
      put(b, p);
      // A ring around the control and a line from the badge to it, ending in a dot (as in
      // FreshXLIFF). Not an arrow alone: it left unclear which control a badge meant.
      ringAndLeader(box, p, ringed);
    }
  }
  const overArea = (p, q) => Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x))
    * Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));
  // A rect that holds another (the row a section's button sits in).
  const holds = (k, r) => k.left <= r.left + 1 && k.right >= r.right - 1 && k.top <= r.top + 1 && k.bottom >= r.bottom - 1;
  // Does a place lie on words of the page (a section's name: Ctrl+Shift+F
  // over FOLDERS)? Looked up at a few points, by what is drawn there.
  function onText(p) {
    const seen = new Set();
    // A grid, not five points: five missed a heading under a badge's corner ("BLACK"
    // under the sort box's Alt+S).
    const pts = [];
    for (const fy of [.15, .5, .85]) for (const fx of [.05, .3, .5, .7, .95]) pts.push([fx, fy]);
    for (const [fx, fy] of pts) {
      const n = document.elementFromPoint(p.x + p.w * fx, p.y + p.h * fy);
      if (!n || seen.has(n) || (layer && layer.contains(n))) continue;
      seen.add(n);
      for (const t of n.childNodes) {
        if (t.nodeType !== 3 || !t.textContent.trim()) continue;
        const g = document.createRange(); g.selectNodeContents(t);
        for (const k of g.getClientRects()) {
          if (k.width && p.x < k.right && k.left < p.x + p.w && p.y < k.bottom && k.top < p.y + p.h) return true;
        }
      }
    }
    return false;
  }
  function svgOf() {
    let g = layer.querySelector("svg.keylines");
    if (!g) {
      g = document.createElementNS(NS, "svg");
      g.setAttribute("class", "keylines");
      layer.prepend(g);
    }
    return g;
  }
  const NS = "http://www.w3.org/2000/svg";
  function node(tag, at) {
    const n = document.createElementNS(NS, tag);
    for (const k in at) n.setAttribute(k, at[k]);
    return n;
  }
  function ringAndLeader(box, p, others) {
    const z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const k = box.getBoundingClientRect();
    const d = 3;
    const ins = {left: d, right: d, top: d, bottom: d};
    for (const o of others || []) {
      if (o.left === k.left && o.top === k.top) continue;
      const dx = Math.max(o.left - k.right, k.left - o.right), dy = Math.max(o.top - k.bottom, k.top - o.bottom);
      if (dx >= 2 * d + 2 || dy >= 2 * d + 2) continue;
      const room = Math.max(0, (Math.max(dx, dy) - 2) / 2);
      const side = dx >= dy ? (o.left >= k.right ? "right" : "left") : (o.top >= k.bottom ? "bottom" : "top");
      ins[side] = Math.min(ins[side], room);
    }
    const g = {left: Math.max(1, k.left - ins.left), top: Math.max(1, k.top - ins.top),
               right: Math.min(window.innerWidth - 1, k.right + ins.right), bottom: k.bottom + ins.bottom};
    const rad = Math.min((k.bottom - k.top) / 2, parseFloat(getComputedStyle(box).borderTopLeftRadius) || 6) + Math.min(ins.top, ins.left);
    const svg = svgOf();
    svg.appendChild(node("rect", {x: g.left / z, y: g.top / z, width: (g.right - g.left) / z,
      height: (g.bottom - g.top) / z, rx: rad / z, class: "keyring"}));
    const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
    const c = {x: p.x + p.w / 2, y: p.y + p.h / 2};
    const to = {x: clamp(c.x, g.left, g.right), y: clamp(c.y, g.top, g.bottom)};
    const from = {x: clamp(to.x, p.x, p.x + p.w), y: clamp(to.y, p.y, p.y + p.h)};
    if (Math.hypot(to.x - from.x, to.y - from.y) < 3) return;
    svg.appendChild(node("line", {x1: from.x / z, y1: from.y / z, x2: to.x / z, y2: to.y / z, class: "keylead"}));
    svg.appendChild(node("circle", {cx: to.x / z, cy: to.y / z, r: 2, class: "keydot"}));
  }
  function arrow(x, y1, y2, dir) {
    if (y2 - y1 < 4) return;
    const z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const a = document.createElement("div");
    a.className = "keyarrow " + dir;
    a.style.left = (x - 1) / z + "px"; a.style.top = y1 / z + "px"; a.style.height = (y2 - y1) / z + "px";
    layer.appendChild(a);
  }
  // Where a card of w × h goes for one of its area's places, and how far
  // the window's edges pushed it from there. "above" / "below": just outside
  // the area (e.g. a message box, at the bottom or the top); "inside": inside,
  // top right, only where the area is big enough; "bottom": inside, at its
  // foot; "top": inside, at its top right.
  function spot(pl, r, w, h, vw, vh) {
    const outside = pl === "above" || pl === "below";
    // Outside: centered on the area, a gap left for the arrow.
    // "middle": the middle of a big area, when its edges are taken.
    // A card wider than its area: centered on it, wherever it goes (e.g. a
    // narrow move list), so no place loses only for being pushed by the window's edge.
    let x = outside || pl === "middle" || w + 20 > r.right - r.left ? (r.left + r.right) / 2 - w / 2
      : pl === "bottom" ? r.left + 8 : r.right - w - 12;
    let y = pl === "above" ? r.top - h - 26 : pl === "below" ? r.bottom + 26
      : pl === "bottom" ? r.bottom - h - 8 : pl === "middle" ? (r.top + r.bottom) / 2 - h / 2 : r.top + 8;
    const x0 = x, y0 = y;
    x = Math.min(Math.max(4, x), vw - w - 4);
    y = Math.min(Math.max(4, y), vh - h - 4);
    // "inside" that does not fit is no longer inside: as good as pushed off.
    const spill = pl === "inside" ? Math.max(0, h + 16 - (r.bottom - r.top)) + Math.max(0, w + 20 - (r.right - r.left)) : 0;
    return {x, y, w, h, moved: Math.abs(x - x0) + Math.abs(y - y0) + spill};
  }
  // One place per card, all cards together (a few cards, a few places each:
  // every combination is tried): no card on another first, then as few controls with a badge covered, then as
  // little pushing by the edges, then each card's first choice.
  function layout(cards, keep, vh) {
    const over = (p, q) => Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x))
      * Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));
    const ctl = keep.map((r) => ({x: r.left, y: r.top, w: r.width, h: r.height}));
    let best = null, bestScore = Infinity;
    const pick = [];
    (function go(i, score) {
      if (score >= bestScore) return;
      if (i === cards.length) { best = pick.slice(); bestScore = score; return; }
      cards[i].cands.forEach((p, rank) => {
        let s = score + rank * 500 + p.moved * 50;
        for (const q of pick) s += over(p, q) * 4;
        for (const q of ctl) s += over(p, q);
        pick.push(p);
        go(i + 1, s);
        pick.pop();
      });
    })(0, 0);
    if (!best) return [];
    // No place left where they all fit apart (a small window): one column,
    // in the order they come down the screen, each where it wanted to be
    // or just below the one above it, lifted together if it runs off.
    if (best.some((p, i) => best.some((q, j) => j > i && over(p, q) > 1))) {
      const order = best.map((p, i) => i).sort((a, b) => best[a].y - best[b].y);
      let y = 4;
      const col = best.map((p) => Object.assign({}, p));
      for (const i of order) { col[i].y = Math.max(y, col[i].y); y = col[i].y + col[i].h + 6; }
      const lift = Math.min(Math.max(0, y - 6 - (vh - 4)), col[order[0]].y - 4);
      for (const p of col) p.y -= lift;
      return col;
    }
    return best;
  }
  function clip(r, vw, vh) {
    const top = Math.max(0, r.top), bottom = Math.min(vh, r.bottom);
    const left = Math.max(0, r.left), right = Math.min(vw, r.right);
    return bottom > top && right > left ? {top, bottom, left, right} : null;
  }
  // Where a badge of w × h goes: its control's corner, unless it would cover
  // a badge or card already drawn. Then just past it on the right while
  // still over its own control, else on the left, else below it.
  function fit(x, y, w, h, r, vw, placed) {
    const clampX = (v) => Math.min(Math.max(2, v), vw - w - 2);
    const hits = (p) => placed.find((q) => p.x < q.x + q.w + 2 && q.x < p.x + w + 2 && p.y < q.y + q.h + 1 && q.y < p.y + h + 1);
    let p = {x: clampX(x), y, w, h};
    for (let i = 0; i < 6; i++) {
      const q = hits(p);
      if (!q) return p;
      const right = {x: clampX(q.x + q.w + 3), y: p.y, w, h};
      const left = {x: clampX(q.x - w - 3), y: p.y, w, h};
      p = right.x <= Math.max(r.right - 8, q.x + q.w + 3) && !hits(right) ? right
        : !hits(left) && left.x + w <= q.x ? left
        : {x: p.x, y: q.y + q.h + 2, w, h};
    }
    return p;
  }
  function show() {
    shown = true;
    document.documentElement.classList.add("f1");   // lets a page's CSS show tips of its own
    draw();
    clearInterval(timer);
    timer = setInterval(draw, 250);    // what is in front may change while F1 is held
  }
  function hide() {
    shown = false;
    document.documentElement.classList.remove("f1");
    clearInterval(timer);
    if (layer) layer.replaceChildren();
  }

  // ------------------------------------------------------------ the keys

  const bare = (e) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
  function onKeyDown(e) {
    if (e.key === "F1") {
      // Also keeps a browser's own F1 (Help) from opening.
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && bare(e)) show();
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.getModifierState && e.getModifierState("AltGraph")) return;
    // Digits by position, whatever the layout types there.
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code || "");
    if (!m || !spec.digits) return;
    const n = spec.digits(spec.root()).filter(usable)[Number(m[1]) - 1];
    if (!n) return;
    e.preventDefault();
    e.stopPropagation();
    n.scrollIntoView({block: "nearest"});
    n.click();
    if (shown) setTimeout(draw, 60);
  }
  function onKeyUp(e) { if (e.key === "F1") { e.preventDefault(); hide(); } }

  function install(s) {
    spec = Object.assign({root: () => document.body}, s || {});
    // Capture, so the message box cannot take F1 or Alt+digit first.
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", () => { if (document.hidden) hide(); });
  }

  window.FreshKeys = {install, resolve, capTokens, _show: show, _hide: hide};
})();
