// tree.js — the repertoire as a graph, for the explore screen.
//
// `buildDeck` answers "what do I have to know?" and returns player-decision cards.
// This answers "what does my repertoire look like?", which needs the other half:
// every position, both sides to move, with its recorded continuations. The two walks
// share the same rules about what counts as repertoire (see `walk` below) and
// deliberately share `posKey`, so a node here and a card there are the same position.
//
// ── A DAG, not a tree ──────────────────────────────────────────────────────────
// Positions are FEN-keyed and merge, so two move orders that reach the same position
// reach the SAME node. A page in the explore screen is a position, not a path. That
// is the whole model, and everything below follows from it:
//
//   • `leaves` counts move ORDERS below a node, not end positions. Where two routes
//     converge, the subtree below the merge is counted once per route — which is what
//     "how many lines run through here" means to a player.
//   • `prevs` keeps every way in, because a transposition is worth seeing, not hiding.
//   • the graph can even contain a CYCLE. A repetition line (…Qh5+ Kg8 Qe8+ Kh7 Qh5+…)
//     comes back to a position it has already been at, and `posKey` drops the move
//     counters, so it closes a loop. Every walk below is written to survive one.
//
// Nothing here is persisted. It is derived on entering the screen from the PGN sources
// already in IndexedDB — the same text `rebuildStored()` rebuilds from — and cached in
// memory for the session. That keeps it out of `store.normalize`'s read-time whitelist,
// which silently drops any deck-record field it does not list.

import { parseGame } from '@mliebelt/pgn-parser';
import { Chess } from 'chess.js';
import { normalizePgn, posKey, isSideMarked } from './repertoire.js';

// The annotation glyphs worth carrying onto a row. A move marked `?!` is in the
// file and its line continues, so it belongs on the map — but it should not look like
// the rest of the repertoire.
const NAGS = { $1: '!', $2: '?', $3: '!!', $4: '??', $5: '!?', $6: '?!' };
const nagOf = list => { for(const n of (list || [])) if(NAGS[n]) return NAGS[n]; return ''; };

// Dubious moves are not drilled (repertoire.js DUBIOUS) but they are still in the file.
const DUBIOUS = new Set(['?', '??', '?!']);

export const START_FEN = new Chess().fen();
export const ROOT_KEY = posKey(START_FEN);

// ---------------------------------------------------------------- the walk

// pgnTexts: [{path, text}] — the deck's stored sources. color: 'w' | 'b'.
//
// Returns { root, nodes, files, stats, errors }. `nodes` is Map(posKey -> node):
//
//   key, fen        the position (fen is the first one seen; the move counters in it
//                   are not part of the identity, only of the display)
//   turn            'w' | 'b'
//   moves           Map(san -> { san, uci, toKey, nag, files:Set })
//   files           Set of file labels whose line passes through this position
//   prevs           Map('fromKey|san' -> { fromKey, san, uci }) — every way in
//   leaves,depth    filled in by `annotate`, see below
//   only            the one file the whole subtree lives in, or null
//   cyclic          true if a repetition loops back through this node
export function buildTree(pgnTexts, color){
  const nodes = new Map();
  const errors = [];
  const files = [];
  let plies = 0;

  function node(fen){
    const key = posKey(fen);
    let n = nodes.get(key);
    if(!n){
      n = { key, fen, turn: fen.split(' ')[1], moves: new Map(),
            files: new Set(), prevs: new Map() };
      nodes.set(key, n);
    }
    return n;
  }

  // The same two rules `buildDeck` walks by, and for the same reason — the map must
  // show the repertoire that is drilled, not a different reading of the files:
  //   · variations at the OPPONENT's move are prepared replies, so they are walked;
  //   · variations at our OWN move are reference lines, not the repertoire, so they
  //     are skipped. (This is why a node where it is our turn almost never has two
  //     moves: when one does, two files disagree, and that is a conflict worth a flag.)
  // The one rule NOT carried over is `isFirstMove`. A card for move 1 would be drilling
  // the user on what they open with; a MAP without move 1 could not be navigated from the
  // start position at all.
  function walk(moveList, chess, tag, sideFirst = false){
    for(const [i, M] of moveList.entries()){
      const beforeFEN = chess.fen();
      const san = M.notation?.notation; if(!san) continue;
      const from = node(beforeFEN);
      from.files.add(tag);

      for(const V of (M.variations || [])){
        if(chess.turn() !== color) walk(V, new Chess(beforeFEN), tag);
        // A side line at our own move ([%tab side]) is on the map too, marked.
        else if(isSideMarked(V[0])) walk(V, new Chess(beforeFEN), tag, true);
      }

      let m;
      try { m = chess.move(san); }
      catch(e){ errors.push([tag, san, e.message]); return; }

      const to = node(chess.fen());
      to.files.add(tag);
      const uci = m.from + m.to + (m.promotion || '');
      let mv = from.moves.get(san);
      if(!mv){
        mv = { san, uci, toKey: to.key, nag: nagOf(M.nag), files: new Set(),
               ...(sideFirst && i === 0 ? { side: true } : {}) };
        from.moves.set(san, mv);
      } else if(!(sideFirst && i === 0)) delete mv.side;   // main somewhere = main
      mv.files.add(tag);
      // Keyed by (from, san) rather than pushed: the same move from the same position
      // in six files is one way in, not six.
      to.prevs.set(from.key + '|' + san, { fromKey: from.key, san, uci });
      plies++;
    }
  }

  for(const src of pgnTexts || []){
    const path = src.path || src.name || '';
    const tag = (path.split('/').pop() || path).replace(/\.pgn$/i, '');
    files.push(tag);
    try { walk(parseGame(normalizePgn(src.text)).moves, new Chess(), tag); }
    catch(e){ errors.push([path, 'PARSE', (e.message || '').slice(0, 60)]); }
  }

  // Every file walk starts from the initial position, so the root exists as soon as
  // one file parsed. An all-errors deck still gets a root, and the screen shows an
  // empty map rather than throwing.
  node(START_FEN);
  annotate(nodes, ROOT_KEY);

  const branches = [...nodes.values()].filter(n => n.moves.size > 1).length;
  return {
    root: ROOT_KEY, nodes, files,
    stats: { files: files.length, positions: nodes.size, plies, branches,
             leaves: nodes.get(ROOT_KEY).leaves, depth: nodes.get(ROOT_KEY).depth },
    errors
  };
}

// ---------------------------------------------------------------- derived numbers

// `only` is a three-valued fold, not a set: all we ever ask is "does this whole
// subtree live in exactly one file?", and answering that with a merge of one value
// per node costs O(1) per edge instead of a set union per node.
//   undefined = nothing said yet · string = that one file · null = more than one
const mergeOnly = (a, b) =>
  a === undefined ? b : b === undefined ? a
  : (a === null || b === null) ? null : (a === b ? a : null);

// leaves / depth / only, memoised over the DAG in one post-order pass.
//
// The `state` marks are what make a repetition safe: a back edge (a child still being
// visited) is treated as the end of a line — one leaf, no depth, no claim about files.
// Without them this recursion would not terminate on a perpetual-check line.
function annotate(nodes, rootKey){
  const NEW = 0, VISITING = 1, DONE = 2;
  for(const n of nodes.values()) n._st = NEW;

  function compute(key){
    const n = nodes.get(key);
    if(!n || n._st === DONE) return;
    n._st = VISITING;
    let leaves = 0, depth = 0, only = foldFiles(n.files);
    for(const mv of n.moves.values()){
      const c = nodes.get(mv.toKey);
      if(c && c._st === NEW) compute(mv.toKey);
      if(c && c._st === DONE){
        leaves += c.leaves;
        depth = Math.max(depth, c.depth + 1);
        only = mergeOnly(only, c.only === null ? null : c.only);
      } else {
        n.cyclic = true;                      // back edge: the line stops here
        leaves += 1;
        depth = Math.max(depth, 1);
      }
    }
    if(!n.moves.size){ leaves = 1; depth = 0; }
    n.leaves = leaves; n.depth = depth;
    n.only = only === undefined ? null : only;
    n._st = DONE;
  }

  // Every node, not only what the root reaches: a file whose first move failed to
  // parse can leave an island, and a row must never show `undefined` lines.
  compute(rootKey);
  for(const key of nodes.keys()) compute(key);
  for(const n of nodes.values()) delete n._st;
}

function foldFiles(set){
  let r;
  for(const t of set) r = mergeOnly(r, t);
  return r;
}

// ---------------------------------------------------------------- forced runs

// A chain of single-child nodes never earns a page of its own. Following it here is
// what keeps a 30-ply repertoire at three or four levels of navigation instead of
// thirty: the whole run becomes the label of the row that leads into it.
//
// The run is followed THROUGH a position that other lines also reach. Merging is about
// arriving, not continuing — from here there is still exactly one move — and stopping
// at every merge point would put the depth straight back.
// `sans` are for reading (they carry the annotation glyph); `steps` are for
// navigating — the bare SAN and the position each move leaves you in, which is what
// a route in the router is made of.
export function runFrom(nodes, startKey, cap = 40){
  const sans = [], steps = [];
  let cur = nodes.get(startKey);
  const seen = new Set([startKey]);
  while(cur && cur.moves.size === 1 && sans.length < cap){
    const mv = [...cur.moves.values()][0];
    if(seen.has(mv.toKey)) break;               // a repetition is not a forced run
    sans.push(mv.nag ? mv.san + mv.nag : mv.san);
    steps.push({ san: mv.san, key: mv.toKey });
    seen.add(mv.toKey);
    cur = nodes.get(mv.toKey);
  }
  return { sans, steps, endKey: cur ? cur.key : startKey };
}

// ---------------------------------------------------------------- the rows of a page

// One row per continuation at `key`, each carrying its collapsed forced run.
//
// Order is derived, never taken from the files: number of lines under the branch
// (descending), then the deepest line under it (descending), then SAN ascending as a
// deterministic tie-break. Every player organises their files differently, so the app
// must not inherit anyone's layout — the branch carrying the most preparation IS the
// main line, and it says so by being at the top.
//
// The counts sort on the CHILD, not on the end of the run: a forced run adds moves to
// the label and changes nothing about how much is underneath it.
export function rowsFor(nodes, key, opts = {}){
  const n = nodes.get(key);
  if(!n) return [];

  const rows = [...n.moves.values()].map(mv => {
    const child = nodes.get(mv.toKey);
    const run = runFrom(nodes, mv.toKey);
    const end = nodes.get(run.endKey);
    // ONE ROW PER DECISION, ONE PLY PER ROW, tails included. Rejected: chaining a row
    // forward through its forced continuation to the next branch point. That would make one
    // row read `3…d6 4.d4 g5 5.h4 g4 6.Ng1` and the row beside it `3…g5 4.h4`: row depth
    // would be inconsistent and the numbers on them not comparable. Also rejected:
    // drawing a tail with no branch left as one whole row. A tail still says so
    // (`ends`), and the page it lands on shows the next move and draws the rest of the
    // line with ‹ › to walk it (main.js, renderTreeLine).
    //
    // Deliberate: descending one ply at a time rather than an expanding tree, so
    // navigation, the breadcrumb and the re-entrant page model stay simple. Do not build
    // a disclosure tree, and do not chain these rows or tails: if a forced sequence
    // grates at one tap per ply, the answer is a "skip to the next branch" affordance.
    const tail = !(end && end.moves.size);
    const label = mv.nag ? mv.san + mv.nag : mv.san;
    return {
      san: mv.san, uci: mv.uci, nag: mv.nag,
      sans: [label],
      steps: [{ san: mv.san, key: mv.toKey }],
      firstKey: mv.toKey,
      targetKey: mv.toKey,
      targetFen: child ? child.fen : n.fen,
      leaves: child ? child.leaves : 1,
      depth: child ? child.depth : 0,
      // Deliberately no file name on a row: the tree is move-based, not file-based, and
      // the moves are the label.
      dubious: DUBIOUS.has(mv.nag),
      side: !!mv.side,                // a side line at the user's move
      ends: tail
    };
  });

  rows.sort((a, b) => b.leaves - a.leaves || b.depth - a.depth || cmpSan(a.san, b.san));

  return rows;
}

// localeCompare so localized SANs (Spanish, for example: Cc3, Ag2) sort predictably
// rather than by code point.
const cmpSan = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

// A position where it is OUR turn and the files record two different answers. The same
// position reached any way is the same position, so exactly one continuation can be
// right: this is an inconsistency already in the repertoire, and the compare screen is
// where it gets settled. It is flagged, never collapsed into a warning, and it never
// blocks navigation.
// A side line is a second answer kept on purpose, not a disagreement.
export const isConflict = (node, color) => !!node && node.turn === color
  && [...node.moves.values()].filter(m => !m.side).length > 1;

// ---------------------------------------------------------------- paths

// Black's move number on screen: `4. … d5` (a period, a space, then an ellipsis: tidier
// than `4...d5`). No-break spaces, so it never wraps and a caller that
// splits a run on ' ' still gets one token per move. Display only: the files keep `4...d5`.
export const blackNo = no => `${no}.\u00a0\u2026\u00a0`;

// Move numbers for a run that starts anywhere: `3.Nc3 Bb4 4.e5 c5 5.a3`, and
// `3. … Bb4 4.e5` when Black moves first.
export function formatRun(fen, sans){
  const parts = fen.split(' ');
  let turn = parts[1], no = +parts[5] || 1;
  const out = [];
  for(const san of sans){
    if(turn === 'w'){ out.push(`${no}.${san}`); turn = 'b'; }
    else { out.push(out.length ? san : blackNo(no) + san); turn = 'w'; no++; }
  }
  return out.join(' ');
}

// The shortest way from the root to a position, as [{key, san}] — one entry per move,
// `key` being the position that move LEAVES you in. Used when a transposition is
// tapped: a page is a position, so it can be entered from anywhere, but the breadcrumb
// still has to say something true about how you get there. Breadth-first, so what it
// says is the shortest route.
export function pathTo(nodes, rootKey, key){
  if(key === rootKey) return [];
  const prev = new Map([[rootKey, null]]);
  const q = [rootKey];
  for(let i = 0; i < q.length; i++){
    const n = nodes.get(q[i]);
    if(!n) continue;
    for(const mv of n.moves.values()){
      if(prev.has(mv.toKey)) continue;
      prev.set(mv.toKey, { from: q[i], san: mv.san });
      if(mv.toKey === key){
        const out = [];
        for(let at = key; at !== rootKey; ){
          const step = prev.get(at);
          if(!step) return [];
          out.unshift({ key: at, san: step.san });
          at = step.from;
        }
        return out;
      }
      q.push(mv.toKey);
    }
  }
  return [];
}

// ---------------------------------------------------------------- practice

// The player-decision positions under a node — the card set "practice this variant"
// drills. Cards are FEN-keyed, so this is a plain reachability walk and the answer is
// a set of card keys the drill already knows how to filter on.
export function cardKeysUnder(nodes, key, color){
  const out = new Set();
  const seen = new Set();
  const stack = [key];
  while(stack.length){
    const k = stack.pop();
    if(seen.has(k)) continue;
    seen.add(k);
    const n = nodes.get(k);
    if(!n) continue;
    // The same three tests buildDeck records a card by: our turn, not a first move,
    // and at least one answer that is not marked dubious — a position whose only
    // continuation is `fxe5?!` is on the map but is not something to be drilled on.
    if(n.turn === color && n.fen.split(' ')[5] !== '1'
       && [...n.moves.values()].some(mv => !DUBIOUS.has(mv.nag))) out.add(k);
    for(const mv of n.moves.values()) stack.push(mv.toKey);
  }
  return out;
}
