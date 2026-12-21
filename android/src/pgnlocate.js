// pgnlocate.js — find where a position lives inside a PGN file.
//
// The PGN write path (see pgnwrite.js) needs OFFSETS from a walk: where exactly in the
// original text a move token sits, so a marker can be spliced in beside it without the
// text ever passing through a parser that would normalize it.
//
// So the walker reports, for every move, its character range in the ORIGINAL text
// (byte-order mark and all), and a helper reads the run of annotations that belong to
// a move — NAGs and comments — so an insertion lands after them, not inside them.
//
// Given a position and the move played from it, findMoves reports every place in the
// file that reaches it, each with the move sequence leading there. A position
// reachable through three move orders comes back as three places, so nothing is
// quietly collapsed into a single guess.
//
// Pure text in, plain objects out: no I/O, unit-testable in Node.

import { Chess } from 'chess.js';
import { posKey } from './repertoire.js';

// Where the movetext starts: past the leading run of header lines and blank lines.
// A file with no headers starts at 0 (or 1, past a byte-order mark).
function movetextStart(text){
  const HEADER = /^[ \t]*\[[^\n]*\][ \t]*\r?$/;
  // The BOM is real and it is common: many tools write one at the start of every PGN
  // they export. It is not whitespace, so without this it fails the HEADER test on line 1,
  // this function returns 0, and the walk reads "﻿[Event" as a move token, fails
  // to play it and abandons the file — reporting nothing, for every file.
  //
  // Skipped IN PLACE rather than stripped from a copy, because the
  // offsets this walk reports are used to splice text back into the original — and
  // offsets into a stripped copy would be off by one on every file that matters.
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  for(const line of text.slice(i).split('\n')){
    if(!(HEADER.test(line) || line.trim() === '')) break;
    i += line.length + 1;
  }
  return Math.min(i, text.length);
}

const RESULTS = ['1-0', '0-1', '1/2-1/2'];
// Annotation suffixes are part of the token but not part of the move's identity.
const bareSan = s => s.replace(/[!?]+$/, '');

// Walk the movetext, calling `visit` at every move with the position it is played
// from, the moves that led there, and the token's [start, end) range in `text`.
// Stops early if `visit` returns anything but undefined. `afterMove`, if given, is
// called after each move plays legally, with the same event plus the resulting FEN —
// which is how comment collection knows what position a comment describes without
// replaying anything.
//
// Variations are the only subtle bit: "3. d4 (3. Nc3 ...)" means the variation
// REPLACES the last move, so it starts from the position before it — hence `prev`, and
// a line history with its last move dropped. The stack keeps one of each per level.
export function walkMoves(text, visit, afterMove){
  let chess = new Chess();
  let prev = null;                 // fen before the last move at this level
  let line = [];                   // SANs played to reach the current position
  const stack = [];
  let i = movetextStart(text);
  const n = text.length;

  while(i < n){
    const c = text[i];

    if(c === ' ' || c === '\t' || c === '\n' || c === '\r'){ i++; continue; }
    if(c === '{'){ const e = text.indexOf('}', i); i = e === -1 ? n : e + 1; continue; }
    if(c === ';'){ const e = text.indexOf('\n', i); i = e === -1 ? n : e + 1; continue; }
    if(c === '<'){ const e = text.indexOf('>', i); i = e === -1 ? n : e + 1; continue; }
    if(c === '$'){ i++; while(i < n && text[i] >= '0' && text[i] <= '9') i++; continue; }

    if(c === '('){
      stack.push({ chess, prev, line });
      chess = new Chess(prev || chess.fen());
      line = line.slice(0, -1);
      prev = null;
      i++; continue;
    }
    if(c === ')'){
      const s = stack.pop();
      if(s){ chess = s.chess; prev = s.prev; line = s.line; }
      i++; continue;
    }

    if(c === '*' || RESULTS.some(r => text.startsWith(r, i))){
      i += c === '*' ? 1 : RESULTS.find(r => text.startsWith(r, i)).length;
      continue;
    }

    if(c >= '0' && c <= '9'){                    // move number: "12." / "12..."
      i += /^\d+\.*/.exec(text.slice(i))[0].length;
      continue;
    }

    // Anything else is a move token, running to the next delimiter.
    let j = i;
    while(j < n && !' \t\n\r(){};$'.includes(text[j])) j++;
    // A result glued to the move ("15.Qxf4*"): the move ends where the result
    // starts. Without this the token would be "Qxf4*", match no query, and every analysis
    // run would search that move and save nothing, silently. `j` moves back, so the result is read
    // as a result on the next turn of the loop and an inserted marker lands before it.
    const glued = /.(\*|1-0|0-1|1\/2-1\/2)$/.exec(text.slice(i, j));
    if(glued) j -= glued[1].length;
    const token = text.slice(i, j);
    if(!token){ i++; continue; }
    const san = bareSan(token);

    const fen = chess.fen();
    const ev = { san, fen, line, depth: stack.length, start: i, end: j };
    const r = visit(ev);
    if(r !== undefined) return r;

    prev = fen;
    try { chess.move(san); }
    catch { return null; }        // the file does not parse from here; report nothing
    line = [...line, san];
    if(afterMove) afterMove(ev, chess.fen());
    i = j;
  }
  return null;
}

// The run of annotations that belongs to a move: whitespace, NAGs and {comments}
// sitting after the token, up to (not including) whatever comes next — another move,
// a variation, a closing paren, a result. `insertAt` is where new annotation text for
// this move goes: after everything the move already carries, so an inserted marker
// never lands between a move and its own comment, and never crosses into a variation
// that belongs to the move after it.
export function trailingRun(text, from){
  const n = text.length;
  const comments = [];
  let i = from;
  let insertAt = from;
  while(i < n){
    const c = text[i];
    if(c === ' ' || c === '\t' || c === '\n' || c === '\r'){ i++; continue; }
    if(c === '$'){
      i++;
      while(i < n && text[i] >= '0' && text[i] <= '9') i++;
      insertAt = i;
      continue;
    }
    if(c === '{'){
      const e = text.indexOf('}', i);
      if(e === -1) break;                       // unterminated: leave it alone
      comments.push({ start: i, end: e + 1, inner: text.slice(i + 1, e) });
      i = e + 1;
      insertAt = i;
      continue;
    }
    break;                                      // the next move / '(' / ')' / result
  }
  return { insertAt, comments };
}

// "1.e4 c5 2.Nf3 d6" — the moves leading to a position, the way they read on a page.
export function formatLine(sans){
  const out = [];
  for(let i = 0; i < sans.length; i++){
    const moveNo = Math.floor(i / 2) + 1;
    if(i % 2 === 0) out.push(`${moveNo}.${sans[i]}`);
    else out.push(sans[i]);
  }
  return out.join(' ');
}

/**
 * Every place in this file where `san` is played from the position `fenKey`.
 * Returns [{ line, moveNo, inVariation }] — `line` is the move sequence leading to the
 * position, formatted for reading.
 */
export function findMove(text, fenKey, san){
  return findMoves(text, [{ fenKey, san }])[0];
}

/**
 * The same, for many (fenKey, san) pairs at once, in ONE pass over the file.
 * Returns an array of hit-lists, aligned to `queries`.
 *
 * Worth the extra shape: locating a whole bookmark list one bookmark at a time would
 * re-walk every PGN in the deck once per bookmark, and a walk is not cheap — it replays
 * the game move by move through chess.js. A large repertoire takes about a second per
 * pass on a laptop, so several seconds on the phone, with the bookmark screen waiting. One pass per
 * file instead of one per bookmark is the whole difference.
 */
export function findMoves(text, queries){
  const out = queries.map(() => []);
  if(!queries.length) return out;

  // Indexed by move first: the SAN is a plain string compare, while the position key
  // costs a split and a join, so most moves in the file are dismissed without one.
  const byIndex = new Map();
  for(let i = 0; i < queries.length; i++){
    const q = queries[i];
    if(!byIndex.has(q.san)) byIndex.set(q.san, []);
    byIndex.get(q.san).push(i);
  }

  walkMoves(text, ev => {
    const idxs = byIndex.get(ev.san);
    if(idxs){
      const key = posKey(ev.fen);
      for(const i of idxs){
        if(queries[i].fenKey !== key) continue;
        out[i].push({
          line: formatLine(ev.line),
          moveNo: Math.floor(ev.line.length / 2) + 1,
          inVariation: ev.depth > 0
        });
      }
    }
    return undefined;                 // never stop early: we want every occurrence
  });
  return out;
}

/** Does this file reach that position at all? */
export function hasPosition(text, fenKey){
  return !!walkMoves(text, ev => posKey(ev.fen) === fenKey ? true : undefined);
}
