// pgnlint.js — what is wrong in a PGN file, and where.
//
// Why it exists: in a line ending `15.Qxf4*`, the result glued to the move, the deck
// parser reads the move, so it is drilled, but a token walk can read "Qxf4*", find no
// such move, and write nothing for it — silently. Design: such errors become "PGN errors" bookmarks,
// one per FILE, opened in a text editor on the desktop where the user fixes them (Tabiya
// never writes to a PGN except on a tap).
//
// lintPgn(text) is the CHEAP pass: tokens only, no chess.js, so the bookmarks list can run
// it over every file of every deck. lintPgn(text, { play: true }) adds the moves that cannot
// be played and the parser's own verdict, which costs a replay — the editor's pass.
//
// Every issue: { from, to, message, fix? } — offsets into the ORIGINAL text (byte-order
// mark included), `fix` = { label, changes: [{ from, to, insert }] } when the slip has
// exactly one reading.
//
// Pure text in, plain objects out: no I/O, unit-testable in Node.

import { Chess } from 'chess.js';
import { parseGame } from '@mliebelt/pgn-parser';
import { normalizePgn } from './repertoire.js';

const RESULT_RE = /(\*|1-0|0-1|1\/2-1\/2)$/;
const RESULTS = ['1-0', '0-1', '1/2-1/2'];
const DELIM = ' \t\n\r(){};$';

// Past the header lines, like pgnlocate's movetextStart (kept separate: that one is
// tuned for offsets of moves, this one has to report a bad header line too).
function movetextStart(text, issues){
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  while(i < text.length){
    const nl = text.indexOf('\n', i);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(i, end).replace(/\r$/, '');
    const t = line.trim();
    if(t === ''){ i = end + 1; continue; }
    if(t.startsWith('[')){
      if(!/^\[\s*[A-Za-z0-9_]+\s+"(?:[^"\\]|\\.)*"\s*\]$/.test(t))
        issues.push({ from: i, to: end, message: 'This header line is not [Name "value"].' });
      i = end + 1; continue;
    }
    break;
  }
  return Math.min(i, text.length);
}

/** A move token with a result glued to its end ("Qxf4*", "Nf3 1-0" is fine), or null. */
export function gluedResult(token){
  const m = RESULT_RE.exec(token);
  if(!m || m[0].length === token.length) return null;
  // "1-0" and "0-1" could be the tail of nothing legal but a result; "*" likewise.
  return m[0];
}

export function lintPgn(text, { play = false } = {}){
  const issues = [];
  const n = text.length;
  let i = movetextStart(text, issues);
  const parens = [];                 // offsets of open '('
  // The replay (play mode): a level whose move failed stays dead until its ')', so one
  // typo is one issue, not one per move after it.
  let chess = play ? new Chess() : null;
  let prev = null, dead = false;
  const stack = [];

  while(i < n){
    const c = text[i];
    if(c === ' ' || c === '\t' || c === '\n' || c === '\r'){ i++; continue; }
    if(c === '{'){
      const e = text.indexOf('}', i);
      if(e === -1){
        const nl = text.indexOf('\n', i);
        issues.push({ from: i, to: nl === -1 ? n : nl, message: 'This comment is never closed: a "}" is missing.' });
        i = n; continue;
      }
      i = e + 1; continue;
    }
    if(c === '}'){
      issues.push({ from: i, to: i + 1, message: 'A "}" with no "{" before it.',
                    fix: { label: 'Delete the "}"', changes: [{ from: i, to: i + 1, insert: '' }] } });
      i++; continue;
    }
    if(c === ';'){ const e = text.indexOf('\n', i); i = e === -1 ? n : e + 1; continue; }
    if(c === '$'){ i++; while(i < n && text[i] >= '0' && text[i] <= '9') i++; continue; }
    if(c === '('){
      parens.push(i);
      if(play){
        stack.push({ chess, prev, dead });
        if(!dead){ chess = new Chess(prev || chess.fen()); prev = null; }
      }
      i++; continue;
    }
    if(c === ')'){
      if(!parens.length)
        issues.push({ from: i, to: i + 1, message: 'A ")" with no "(" before it.',
                      fix: { label: 'Delete the ")"', changes: [{ from: i, to: i + 1, insert: '' }] } });
      else parens.pop();
      if(play){ const s = stack.pop(); if(s){ chess = s.chess; prev = s.prev; dead = s.dead; } }
      i++; continue;
    }
    if(c === '*' || RESULTS.some(r => text.startsWith(r, i))){
      i += c === '*' ? 1 : RESULTS.find(r => text.startsWith(r, i)).length;
      continue;
    }
    if(c >= '0' && c <= '9'){ i += /^\d+\.*/.exec(text.slice(i))[0].length; continue; }

    let j = i;
    while(j < n && !DELIM.includes(text[j])) j++;
    let token = text.slice(i, j);
    if(!token){ i++; continue; }
    const glued = gluedResult(token);
    if(glued){
      const at = j - glued.length;
      issues.push({ from: i, to: j,
        message: `The result "${glued}" is stuck to the move ${token.slice(0, -glued.length)}: `
               + 'Tabiya cannot save analysis on that move.',
        fix: { label: 'Add a space', changes: [{ from: at, to: at, insert: ' ' }] } });
      token = token.slice(0, -glued.length);
    }
    if(play && !dead){
      const san = token.replace(/[!?]+$/, '');
      const fen = chess.fen();
      try { chess.move(san); prev = fen; }
      catch {
        issues.push({ from: i, to: i + token.length,
          message: `${san} cannot be played here, so the rest of this line is not drilled.` });
        dead = true;
      }
    }
    i = j;
  }
  for(const p of parens)
    issues.push({ from: p, to: p + 1, message: 'This "(" is never closed: a ")" is missing.' });

  // The parser's own verdict: the file is DROPPED when it fails, whatever the cause. Only
  // reported when nothing above already explains it.
  if(play && !issues.length){
    try { parseGame(normalizePgn(text)); }
    catch(e){
      const off = e?.location?.start?.offset;
      const at = typeof off === 'number' ? Math.min(n, off + (text.charCodeAt(0) === 0xFEFF ? 1 : 0)) : 0;
      issues.push({ from: at, to: Math.min(n, at + 1),
        message: 'Tabiya cannot read this file from here, so none of it is drilled: '
               + String(e?.message || e).slice(0, 120) });
    }
  }
  return issues.sort((a, b) => a.from - b.from);
}

/** Apply every one-reading fix at once (the editor's "Fix all"). */
export function fixAll(text, issues){
  const ch = issues.filter(x => x.fix).flatMap(x => x.fix.changes).sort((a, b) => b.from - a.from);
  let out = text;
  for(const c of ch) out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  return out;
}

// ---------- the bookmarks list's view ----------
// One entry per FILE of a deck that has anything wrong: the cheap pass over its text, plus
// what the deck build already found (deck.problems: a file it dropped, a move it could not
// play). { path, count, first } — `first` is the first message, for the card.
export function deckPgnErrors(deck){
  const byPath = new Map();
  const add = (path, message) => {
    if(!byPath.has(path)) byPath.set(path, []);
    byPath.get(path).push(message);
  };
  for(const src of deck?.sources || [])
    for(const x of lintPgn(src.text || '')) add(src.path, x.message);
  // A file the build could not read AND that has a slip above: the slip is why (a stray ")"
  // fails the parser too), so it is not counted twice — the editor shows the parser's
  // verdict only when nothing else explains it, and the card's count must match the editor.
  for(const [path, what, why] of deck?.problems || []){
    if(what === 'PARSE' && byPath.has(path)) continue;
    add(path, what === 'PARSE' ? `Tabiya cannot read this file: ${why}`
                               : `${what} cannot be played: ${why}`);
  }
  return [...byPath].map(([path, msgs]) => ({ path, count: msgs.length, first: msgs[0] }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
