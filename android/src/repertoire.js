// repertoire.js — turn PGN text into position-mode SRS cards.
// Works in Node and in the browser (import chess.js + @mliebelt/pgn-parser as ESM).
import { parseGame } from '@mliebelt/pgn-parser';
import { Chess } from 'chess.js';

const DUBIOUS = new Set(['$2','$4','$6','$9']); // ?, ??, ?!, dubious — never drilled as answers
// Ignore the move clocks so transpositions merge. Exported because the PGN write path has
// to find the very same position inside the raw PGN text, and two different keyings of
// "the same position" would quietly edit the wrong move.
export const posKey = fen => fen.split(' ').slice(0,4).join(' ');

// The shape of a built card. Bumped whenever buildDeck starts producing something the
// app needs and an already-stored deck would not have: decks are only rebuilt when
// their FILES change, so without this a new field would stay missing until the user
// happened to edit the PGN. main.js rebuilds a stale deck from its stored sources —
// no folder read, no network, one pass.
//   1  the first card shape
//   2  cards carry `prev`: the move that reached the position, and the FEN before it
//   3  and `prevWays`: how many different last moves reach it, so a card with no
//      `prev` can say WHY instead of quietly showing nothing
//   4  and `side` / `refs`: side lines at the user's own move, see below
export const BUILD_V = 4;

// A variation at the user's own move whose first move carries [%tab side] is a SIDE
// LINE — drilled beside the main move. The parser folds every [%tab …] of a move into one
// `commentDiag.tab` string ("side e +0.2/20 SF19"), so the word is looked for in it.
export const isSideMarked = M => /(^|\s)side(\s|$)/.test(M?.commentDiag?.tab || '');

// Fix "{comment} $NAG" ordering the PGN grammar rejects.
export function normalizePgn(txt){
  return dropDanglingComments(
    txt.replace(/^\uFEFF/,'').replace(/(\{[^}]*\})\s*(\$\d+)/g, '$2 $1'));
}

// The grammar accepts a comment after a MOVE, and a comment after a variation only if
// another move follows it. So "… ( 9… Nbc6 ) { the point of the line } *" — a closing
// note on the last move of a game — is rejected, and the whole file is silently dropped,
// as with the "{comment} $NAG" ordering above.
//
// The comment is deleted rather than relocated. Nothing here reads comments — cards
// come from moves, and pgnlocate walks the ORIGINAL text, so what the user reads in the
// PGN is untouched. Relocating it does not generalize: pushed inside
// one variation it is still a comment after the `)` of a nested one.
function dropDanglingComments(txt){
  // A run of comments and NAGs sitting after `)`, with no move after it before the
  // variation closes or the game ends.
  return txt.replace(/\)((?:\s*(?:\{[^}]*\}|\$\d+))+)(\s*)(?=\)|\*|1-0|0-1|1\/2-1\/2|$)/g,
                     (m, run, tail) => ')' + tail);
}

// The player's first move is never drilled: you know what you open with (1.e4), and
// you know your one reply to each first move (1...c5 against 1.e4). Drilling starts
// at the second decision. The fullmove counter in the FEN is authoritative — for
// White that skips exactly the start position, for Black every reply to move 1.
const isFirstMove = fen => fen.split(' ')[5] === '1';

// pgnTexts: array of {path, text} (or legacy {name, text}). color: 'w' | 'b'.
// Paths may be nested (ZIP subfolders); the file's own basename is the card tag.
//
// Besides cards, the walk collects LINES: one per leaf of the variation tree, as the
// ordered list of position keys where the player is to move. Cards are what FSRS
// schedules; lines are what you actually play at the board, so stats report both.
export function buildDeck(pgnTexts, color){
  const positions = new Map(); // key -> {fen, answers:Map(san->{uci,count}), tags:Set}
  const lines = [];            // [{tag, keys:[posKey,...]}] — one per leaf
  const seenLines = new Set(); // dedup: transpositions can make two files walk one line
  const errors = [];
  let nodes = 0;

  function toUci(fen, san){
    const c = new Chess(fen); const m = c.move(san);
    return m.from + m.to + (m.promotion||'');
  }
  // `prev` is how this position was reached: { uci, fen } for the opponent's last move
  // and the position it was played from. Position mode merges transpositions, so the
  // same key can be reached by DIFFERENT last moves — when that happens the card keeps
  // none, because a highlight saying "the opponent just played this" has to be true.
  // How MANY reach it is kept either way (`prevWays`), so the drill can say that rather
  // than show an empty board edge and leave you wondering.
  //
  // Worth knowing about the one case this was built for: a position where en passant is
  // legal carries the target square in its FEN, `posKey` keeps that field, and only the
  // one double step can produce it — so an e.p. card can never be one of the ambiguous
  // ones. (chess.js prints the square only when a capture is actually available, which
  // is exactly when it matters.)
  const refs = new Map();       // key -> Set(san): unmarked variations at the user's move
  function record(fen, san, tag, prev, side = false){
    const key = posKey(fen);
    if(!positions.has(key)) positions.set(key, {fen, answers:new Map(), tags:new Set(),
                                               prevUcis:new Set(), side:new Map()});
    if(side){
      const rec = positions.get(key);
      if(tag) rec.tags.add(tag);
      if(!rec.side.has(san)) rec.side.set(san, {uci:toUci(fen,san)});
      return;
    }
    const rec = positions.get(key);
    if(tag) rec.tags.add(tag);
    if(prev){
      rec.prevUcis.add(prev.uci);
      if(!rec.prev) rec.prev = prev;
      else if(rec.prev.uci !== prev.uci) rec.prevAmbiguous = true;
    } else rec.prevAmbiguous = true;      // reached with no move before it: say nothing
    if(!rec.answers.has(san)) rec.answers.set(san, {uci:toUci(fen,san), count:0});
    rec.answers.get(san).count++;
  }
  function endLine(tag, keys){
    if(!keys.length) return;                 // a stub with no decisions is not a line
    const id = keys.join('|');
    if(seenLines.has(id)) return;
    seenLines.add(id);
    lines.push({ tag, keys });
  }
  // `trail` is the list of player-decision keys on the path into this node, and
  // `prev` the move that reached its first position — a variation starts from the
  // same one its parent node was reached by.
  function walk(moves, chess, tag, trail, prev, sideFirst = false){
    const keys = [...trail];
    for(const [i, M] of moves.entries()){
      const beforeFEN = chess.fen();
      const san = M.notation?.notation; if(!san) continue;
      for(const V of (M.variations||[])){
        // Recurse into OPPONENT alternatives (prepared replies to drill).
        // Variations at our own move are reference lines, not the repertoire — unless the
        // first move is marked [%tab side]: then it is a side line, drilled too.
        if(chess.turn()!==color) walk(V, new Chess(beforeFEN), tag, keys, prev);
        else if(isSideMarked(V[0])) walk(V, new Chess(beforeFEN), tag, keys, prev, true);
        else if(V[0]?.notation?.notation && !isFirstMove(beforeFEN)){
          const k = posKey(beforeFEN);
          if(!refs.has(k)) refs.set(k, new Set());
          refs.get(k).add(V[0].notation.notation);
        }
      }
      const side = sideFirst && i === 0;
      const dubious = (M.nag||[]).some(n=>DUBIOUS.has(n));
      // record() plays the move too (to get its UCI), so a move the position cannot
      // play throws HERE as readily as it does below — and an exception escaping walk()
      // would be caught by the per-file handler and filed as 'PARSE', which reads as "the
      // file could not be read" when in truth it read fine up to one bad move. Both
      // ends of the same failure report the same thing: this move, in this file.
      if(chess.turn()===color && !dubious && !isFirstMove(beforeFEN)){
        try{ record(beforeFEN, san, tag, prev, side); }
        catch(e){ errors.push([tag, san, (e.message||'').slice(0,60)]); endLine(tag, keys); return; }
        keys.push(posKey(beforeFEN));
      }
      nodes++;
      try{
        const m = chess.move(san);
        prev = { uci: m.from + m.to + (m.promotion || ''), fen: beforeFEN };
      }catch(e){ errors.push([tag, san, (e.message||'').slice(0,60)]); endLine(tag, keys); return; }
    }
    endLine(tag, keys);
  }

  for(const src of pgnTexts){
    const path = src.path || src.name;
    const tag = (path.split('/').pop() || path).replace(/\.pgn$/i, ''); // variant name
    const from = errors.length;
    try{ walk(parseGame(normalizePgn(src.text)).moves, new Chess(), tag, [], null); }
    catch(e){ errors.push([path,'PARSE',(e.message||'').slice(0,60)]); }
    // walk() knows the variant name; a reader needs the FILE. Two errors are possible
    // here and both are reported: 'PARSE' means the whole file was dropped, anything
    // else is a move the position could not play — the file is kept, everything up to
    // that move is drilled, and the rest of the line silently is not. That second one
    // is the more dangerous of the two, which is why it is named, not just counted.
    for(let i = from; i < errors.length; i++) errors[i][0] = path;
  }

  const cards = [], conflicts = [];
  for(const [key,rec] of positions){
    const expected = [...rec.answers.entries()].map(([san,v])=>({san,uci:v.uci}));
    // A position reached ONLY through a side line has no main move: its side move is then
    // simply its move. A move that is main somewhere is main, side elsewhere or not.
    let side = [...rec.side.entries()].filter(([san]) => !rec.answers.has(san))
      .map(([san,v])=>({san,uci:v.uci}));
    if(!expected.length){ expected.push(...side); side = []; }
    const known = new Set([...expected, ...side].map(e => e.san));
    const ref = [...(refs.get(key) || [])].filter(san => !known.has(san));
    cards.push({ key, fen: rec.fen, expected, tags:[...rec.tags],
                 prev: rec.prevAmbiguous ? null : (rec.prev || null),
                 prevWays: rec.prevUcis.size,
                 ...(side.length ? { side } : {}), ...(ref.length ? { refs: ref } : {}) });
    if(expected.length>1) conflicts.push({fen:rec.fen, moves:expected.map(e=>e.san)});
  }
  return { cards, conflicts, lines, buildV: BUILD_V,
           stats:{ files:pgnTexts.length, nodes, cards:cards.length, lines:lines.length,
                   conflicts:conflicts.length, errors:errors.length }, errors };
}
