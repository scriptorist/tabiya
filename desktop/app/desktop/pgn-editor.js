// The PGN editor — desktop only.
//
// A "PGN errors" bookmark (one per FILE, worked out by main.js pgnErrorCards) opens the file
// here instead of the Analyze screen: a text editor with syntax colors and every error
// marked, where the USER fixes them. A slip with one reading (a result glued to a move, a
// stray ")") has a Fix button; nothing is written until Save (Ctrl+S) is pressed, because
// Tabiya never writes to a PGN except on a tap. The phone has no editor: there the card is
// only listed (deliberate: editing a PGN with a thumb is clumsy, as the analysis would be).
//
// CodeMirror 6, from a bundled offline copy. The checker is the shared
// src/pgnlint.js in its full mode (the moves replayed, the parser asked).

import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
         drawSelection, Decoration } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { StreamLanguage, syntaxHighlighting, HighlightStyle, bracketMatching } from '@codemirror/language';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { linter, lintGutter, setDiagnostics } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';
import { lintPgn, fixAll } from '../src/pgnlint.js';
import * as store from '../src/store.js';
import { setIconLabel } from '../src/icons.js';
import './pgn-editor.css';
import { ICONS, inlineIcon } from '../src/icons.js';

const PAGE = 'pgnedit';
let APP = null;
let view = null;
let body = null, titleEl = null, sideEl = null, msgEl = null, saveBtn = null, fixAllBtn = null;
let current = null;                 // { deckId, path, saved }  — `saved` = the text on disk
const drafts = new Map();           // `${deckId}|${path}` -> text not saved yet (kept on leaving)

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text != null) n.textContent = text;
  return n;
};

// ---------------------------------------------------------------
// PGN colors: headers, move numbers, moves, comments, [%tab …] markers, NAGs, variations,
// results. A stream tokenizer: PGN has no nesting a color depends on beyond "inside a
// comment", which spans lines and so lives in the state.
// ---------------------------------------------------------------
const pgnLanguage = StreamLanguage.define({
  name: 'pgn',
  startState: () => ({ inComment: false }),
  copyState: s => ({ ...s }),
  token(stream, state){
    if(state.inComment){
      if(stream.match(/^\[%[^\]]*\]/)) return 'keyword';
      if(stream.match(/^[^}\[]+/)) return 'comment';
      if(stream.eat('}')){ state.inComment = false; return 'comment'; }
      stream.next();
      return 'comment';
    }
    if(stream.sol() && stream.match(/^\s*\[[A-Za-z0-9_]+\s+"(?:[^"\\]|\\.)*"\s*\]/)) return 'meta';
    if(stream.eatSpace()) return null;
    if(stream.eat('{')){ state.inComment = true; return 'comment'; }
    if(stream.eat(';')){ stream.skipToEnd(); return 'lineComment'; }
    if(stream.match(/^(\*|1-0|0-1|1\/2-1\/2)(?=[\s)]|$)/)) return 'atom';
    if(stream.match(/^\d+\.+/)) return 'number';
    if(stream.match(/^\$\d+/)) return 'annotation';
    if(stream.eat('(') || stream.eat(')')) return 'paren';
    if(stream.match(/^[^\s(){};$]+/)) return 'variableName';
    stream.next();
    return null;
  },
  tokenTable: { annotation: t.annotation, paren: t.paren }
});

const pgnColors = HighlightStyle.define([
  { tag: t.meta, color: 'var(--muted)' },
  { tag: t.number, color: 'var(--muted)' },
  { tag: t.variableName, color: 'var(--fg)', fontWeight: '600' },
  { tag: t.comment, color: 'var(--ok)', fontStyle: 'italic' },
  { tag: t.lineComment, color: 'var(--ok)', fontStyle: 'italic' },
  { tag: t.keyword, color: 'var(--learning)', fontStyle: 'normal' },
  { tag: t.annotation, color: 'var(--mine)' },
  { tag: t.paren, color: 'var(--accent)', fontWeight: '700' },
  { tag: t.atom, color: 'var(--accent)', fontWeight: '700' }
]);

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '15px', backgroundColor: 'var(--card)', color: 'var(--fg)' },
  '.cm-scroller': { fontFamily: 'ui-monospace, "JetBrains Mono", "DejaVu Sans Mono", monospace', lineHeight: '1.6' },
  '.cm-content': { caretColor: 'var(--fg)', padding: '10px 0' },
  '.cm-gutters': { backgroundColor: 'var(--raised)', color: 'var(--muted)', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 8%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)' },
  '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--fg)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection':
    { backgroundColor: 'color-mix(in srgb, var(--accent) 35%, transparent) !important' },
  '.cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent)', outline: 'none' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--bad)', textUnderlineOffset: '4px' },
  '.cm-tooltip': { backgroundColor: 'var(--raised)', color: 'var(--fg)', border: '1px solid var(--line)', borderRadius: '8px' },
  '.cm-diagnostic': { padding: '6px 10px', borderLeft: '4px solid var(--bad)' },
  '.cm-diagnosticAction': { backgroundColor: 'var(--accent)', color: 'var(--on-accent)', borderRadius: '6px', padding: '2px 8px' },
  '.cm-flash': { backgroundColor: 'color-mix(in srgb, var(--accent) 35%, transparent)' }
});

// A short flash on the text an error list row jumps to.
const flashEffect = StateEffect.define();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr){
    deco = deco.map(tr.changes);
    for(const e of tr.effects) if(e.is(flashEffect))
      deco = e.value ? Decoration.set([Decoration.mark({ class: 'cm-flash' }).range(e.value.from, e.value.to)]) : Decoration.none;
    return deco;
  },
  provide: f => EditorView.decorations.from(f)
});

const issuesOf = text => lintPgn(text, { play: true });
const toDiagnostics = issues => issues.map(x => ({
  from: x.from, to: Math.max(x.to, x.from), severity: 'error', message: x.message,
  actions: x.fix ? [{ name: x.fix.label, apply: v => v.dispatch({ changes: x.fix.changes }) }] : []
}));

const pgnLinter = linter(v => toDiagnostics(issuesOf(v.state.doc.toString())), { delay: 300 });

function makeView(text, parent){
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(),
        history(), bracketMatching(), highlightSelectionMatches(),
        pgnLanguage, syntaxHighlighting(pgnColors), theme, EditorView.lineWrapping,
        pgnLinter, lintGutter(), flashField,
        keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { save(); return true; } },
                   ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        EditorView.updateListener.of(u => { if(u.docChanged) onEdited(); })
      ]
    })
  });
}

// ---------------------------------------------------------------
// The sidebar: every error, click to go there, a Fix where there is one reading; then the
// results an analysis could not save in this file.
// ---------------------------------------------------------------
let sideTimer = 0;
function onEdited(){
  const text = view.state.doc.toString();
  if(current){
    if(text === current.saved) drafts.delete(key(current)); else drafts.set(key(current), text);
  }
  clearTimeout(sideTimer);
  sideTimer = setTimeout(drawSide, 300);
  drawButtons();
}
const key = c => `${c.deckId}|${c.path}`;
const dirty = () => !!view && !!current && view.state.doc.toString() !== current.saved;

function drawButtons(){
  if(!saveBtn) return;
  saveBtn.classList.toggle('disabled', !dirty());
  setIconLabel(saveBtn, 'check', dirty() ? 'Save' : 'Saved');
  const n = view ? issuesOf(view.state.doc.toString()).filter(x => x.fix).length : 0;
  fixAllBtn.hidden = n < 2;
  setIconLabel(fixAllBtn, 'edit', `Fix all ${n}`);
}

function jump(x){
  view.dispatch({ selection: { anchor: x.from }, scrollIntoView: true,
                  effects: flashEffect.of({ from: x.from, to: Math.max(x.to, x.from + 1) }) });
  view.focus();
  setTimeout(() => view?.dispatch({ effects: flashEffect.of(null) }), 900);
}

async function drawSide(){
  if(!view || !sideEl) return;
  const text = view.state.doc.toString();
  const issues = issuesOf(text);
  sideEl.replaceChildren();
  const head = el('h3', 'pe-sidehead', issues.length ? `${issues.length} ${issues.length === 1 ? 'error' : 'errors'}` : '✓ No errors');
  sideEl.appendChild(head);
  if(!issues.length)
    sideEl.appendChild(el('div', 'pe-hint', dirty()
      ? 'Save, and this file’s card leaves your bookmarks.'
      : 'This file is right. Its card has left your bookmarks.'));
  for(const x of issues){
    const row = el('div', 'pe-issue');
    const line = view.state.doc.lineAt(x.from);
    row.appendChild(el('div', 'pe-where', `Line ${line.number}`));
    row.appendChild(el('div', 'pe-msg', x.message));
    row.addEventListener('click', () => jump(x));
    if(x.fix){
      const b = el('button', 'pe-fix', x.fix.label);
      b.type = 'button';
      b.addEventListener('click', e => { e.stopPropagation(); view.dispatch({ changes: x.fix.changes }); view.focus(); });
      row.appendChild(b);
    }
    sideEl.appendChild(row);
  }
  // What an analysis could not save here: no place in the text to point at (that is why it
  // was not saved), so the moves are named. Fixing the file and running it again saves them.
  const deck = await store.getDeck(current.deckId);
  const cards = deck ? await APP.pgnErrorCards([deck]) : [];
  const mine = cards.find(c => c.path === current.path);
  if(mine?.unsaved?.length){
    sideEl.appendChild(el('h3', 'pe-sidehead', 'Not saved by the analysis'));
    sideEl.appendChild(el('div', 'pe-hint',
      `${mine.unsaved.join(', ')}: the analysis found no such move in this file. `
      + 'Fix the file, save, and the next analysis of this deck saves it.'));
  }
}

// ---------------------------------------------------------------
// Save: only on the user's tap. Errors left in the file are allowed (a half-fixed file must be savable),
// but said before the write.
// ---------------------------------------------------------------
async function save(){
  if(!dirty()) return;
  const text = view.state.doc.toString();
  const left = issuesOf(text).length;
  if(left && !await APP.askConfirm(`${left} ${left === 1 ? 'error is' : 'errors are'} still in this file.\n\nSave it anyway?`,
                                   { ok: 'Save' })) return;
  msgEl.textContent = 'Saving…';
  try {
    await APP.shellWrites.saveFile(current.deckId, current.path, text);
    current.saved = text;
    drafts.delete(key(current));
    msgEl.textContent = left ? `Saved. ${left} ${left === 1 ? 'error' : 'errors'} left.`
                             : 'Saved. The file is right, so its card has left your bookmarks.';
  } catch(e){
    msgEl.innerHTML = inlineIcon('warn') + ' ';
    msgEl.appendChild(document.createTextNode('Not saved: ' + (e.message || e)));
  }
  drawButtons();
  drawSide();
}

// ---------------------------------------------------------------
// The page
// ---------------------------------------------------------------
async function renderPage(route){
  const { id: deckId, path } = route;
  try { await APP.shellWrites.freshen?.(); } catch { /* the cached copy stands */ }
  const deck = await store.getDeck(deckId);
  const src = deck?.sources?.find(s => s.path === path);
  titleEl.innerHTML = inlineIcon('file') + ' ';
  titleEl.appendChild(document.createTextNode(path ? (path.split('/').pop() || path).replace(/\.pgn$/i, '') : 'PGN'));
  titleEl.title = path || '';
  msgEl.textContent = '';
  if(!src){
    view?.destroy(); view = null; current = null;
    body.replaceChildren(el('div', 'pe-hint', 'This file is no longer in the deck.'));
    sideEl.replaceChildren();
    return;
  }
  current = { deckId, path, saved: src.text };
  const draft = drafts.get(key(current));
  view?.destroy();
  body.replaceChildren();
  view = makeView(draft ?? src.text, body);
  if(draft != null) msgEl.textContent = 'Your changes from before are back: not saved yet.';
  drawButtons();
  await drawSide();
  // Straight to the first error: that is what the user came for.
  const first = issuesOf(view.state.doc.toString())[0];
  if(first) jump(first); else view.focus();
  view.dispatch(setDiagnostics(view.state, toDiagnostics(issuesOf(view.state.doc.toString()))));
}

export function installPgnEditor(app){
  APP = app;
  const sec = el('section');
  sec.id = PAGE;
  sec.hidden = true;
  const bar = el('header', 'bar');
  const back = el('button', 'ghost back');
  back.type = 'button';
  back.innerHTML = ICONS.back;
  back.setAttribute('aria-label', 'Back');
  back.addEventListener('click', () => history.back());
  titleEl = el('h2', 'pe-title tb-keep');
  msgEl = el('span', 'pe-msg-top');
  fixAllBtn = el('button', 'pill sm pe-fixall');
  fixAllBtn.type = 'button';
  fixAllBtn.addEventListener('click', () => {
    const text = view.state.doc.toString();
    const out = fixAll(text, issuesOf(text));
    if(out !== text) view.dispatch({ changes: { from: 0, to: text.length, insert: out } });
  });
  saveBtn = el('button', 'pill sm cta pe-save');
  setIconLabel(saveBtn, 'check', 'Save');
  saveBtn.type = 'button';
  saveBtn.title = 'Save the file (Ctrl+S)';
  saveBtn.addEventListener('click', save);
  bar.append(back, titleEl, el('span', 'spacer'), msgEl, fixAllBtn, saveBtn);
  const wrap = el('div', 'pe-page');
  body = el('div', 'pe-editor');
  sideEl = el('aside', 'pe-side');
  wrap.append(body, sideEl);
  sec.append(bar, wrap);
  document.getElementById('app').insertBefore(sec, document.getElementById('bookmarks'));
  app.registerScreen(PAGE, renderPage);
  app.registerPgnEditor(({ deckId, path }) => app.navigate({ screen: PAGE, id: deckId, path }));
}
