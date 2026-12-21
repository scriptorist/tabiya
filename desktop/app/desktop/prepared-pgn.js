// "Analyze bookmarks" — one PGN per bookmark in the synced folder.
//
// Synced like everything else (not IndexedDB), in exactly the repertoire PGNs' format, but
// in a hidden folder outside the deck folders: `.tabiya/analysis/<deck> - <move> - <id>.pgn`,
// UTF-8 with BOM, LF, ChessX's move style (`11.Nge2`, `11...Nf6`), readable in any PGN viewer. Every backend's deck scan
// skips dot folders, so these files can never become a deck.
//
// The moves are the lines the Analyze screen will walk: Stockfish's options at the root
// (the user's own move as a variation), each followed by best moves. The USER'S moves carry
// the repertoire's own `[%tab e …]` marker. One addition: `[%tabrank …]`, the
// screen's search at that position — every move it returned, in Stockfish's order, in
// hundredths — because the screen opens with NO search only if it finds exactly the
// numbers a live search would give it (its decisions compare them to the centipawn).
//
//   [%tabrank k4 Nge2 +0.90 g4 +0.88 O-O-O +0.71 Kb1 +0.52]   MultiPV 4
//   [%tabrank only Nge2,g4,Rhe1 Nge2 +0.90 g4 +0.80 Rhe1 +0.40]   restricted to 3 moves
//
// Numbers are White-positive, like every number in the app; "M3" / "-M3" for mates.
// Pure: no DOM, no app state, so the tests can reach it.
import { Chess } from 'chess.js';

const BOM = '﻿';

// ---- numbers ----
// The stored score is SIDE-TO-MOVE centipawns, as engine.js keeps it; the text is White's.
const flip = stm => (stm === 'w' ? 1 : -1);
export function scoreText(cp, mate, stm){
  if(mate !== null && mate !== undefined){
    const m = mate * flip(stm);
    return m === 0 ? '#' : m > 0 ? `M${m}` : `-M${-m}`;
  }
  const v = (cp * flip(stm)) / 100;
  const s = Math.abs(v).toFixed(2);
  return Math.round(cp) === 0 ? '0.00' : v > 0 ? `+${s}` : `-${s}`;
}
export function scoreFrom(text, stm){
  const t = String(text).replace(/−/g, '-');
  if(t === '#') return { cp: 0, mate: 0 };
  const m = /^(-?)M(\d+)$/.exec(t);
  if(m){
    const mate = (m[1] ? -1 : 1) * Number(m[2]) * flip(stm);
    return { cp: (mate > 0 ? 1 : -1) * (100000 - Math.abs(mate)), mate };
  }
  const n = Number(t);
  if(!Number.isFinite(n)) return null;
  return { cp: Math.round(n * 100) * flip(stm), mate: null };
}

// ---- moves ----
const uciOf = m => m.from + m.to + (m.promotion || '');
const play = (chess, uci) => chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
const sanAt = (fen, uci) => { try { return play(new Chess(fen), uci).san; } catch { return null; } };
const numbered = (chess, san, force) => {
  const [, turn, , , , no] = chess.fen().split(' ');
  return turn === 'w' ? `${no}.${san}` : force ? `${no}...${san}` : san;
};

function rankText(e){
  const fen = e.fen, stm = fen.split(' ')[1];
  const head = e.only ? `only ${e.only.map(u => sanAt(fen, u) || u).join(',')}` : `k${e.k}`;
  const lines = (e.r.lines || []).map(l => `${sanAt(fen, l.uci) || l.uci} ${scoreText(l.cp, l.mate, stm)}`);
  return `[%tabrank ${head} ${lines.length ? lines.join(' ') : '-'}]`;
}

// The repertoire marker on one of the user's moves, from the ranking at that position.
function tabMarker(fen, uci, rank, depth, engineId){
  if(!rank?.lines?.length) return '';
  const stm = fen.split(' ')[1];
  const lines = rank.lines;
  const mine = lines.find(l => l.uci === uci);
  if(!mine) return '';
  const ev = l => scoreText(l.cp, l.mate, stm);
  if(lines[0].uci === uci){
    const alt = lines[1];
    return `[%tab e ${ev(mine)}/${depth} ${engineId} =${alt ? ` ${sanAt(fen, alt.uci)} ${ev(alt)}` : ''}]`;
  }
  return `[%tab e ${ev(mine)}/${depth} ${engineId} ${sanAt(fen, lines[0].uci)} ${ev(lines[0])}]`;
}

/** The record as a PGN. `meta`: { opening, color, engineId }. Throws if a search could
 *  not be placed on the lines (it would be lost on the way back). */
export function recordToPgn(rec, { opening = '?', color = 'w', engineId = 'SF' } = {}){
  const byFen = new Map();
  for(const e of rec.entries){
    if(!byFen.has(e.fen)) byFen.set(e.fen, []);
    byFen.get(e.fen).push(e);
  }
  const placed = new Set();
  let firstsAtRoot = [];
  // The unrestricted search at a position (its result): the one the screen walks by.
  const ranking = fen => (byFen.get(fen) || []).find(e => !e.only)?.r;
  const commentAt = fen => {
    if(placed.has(fen) || !byFen.has(fen)) return '';
    placed.add(fen);
    return byFen.get(fen).map(rankText).join(' ');
  };
  const depth = rec.depth;
  // Searches at this position or anywhere after it that no line has placed yet.
  const unplacedFrom = fen => byFen.has(fen) && !placed.has(fen);
  // One line: `first` from the root, then the best move wherever a ranking exists.
  // At one of the user's moves, a runner-up whose position holds searches no line has placed
  // becomes a variation right there. That is prepwalk's `second` walk (a Short / New line also
  // walks Stockfish's second choice at its first decision); without following it, every such
  // bookmark threw "N searches are not on the lines" and stayed unanalyzed.
  // `path`: the user's own line, played as it is in the files before the best moves take
  // over — where a Keep jumps to (its end) and the walk after it starts (rec.keepPaths).
  const lineFrom = (rootFen, first, path = null) => {
    const chess = new Chess(rootFen);
    const toks = [], branches = [], moveOf = new Map();   // token index → { fen, san }
    let uci = first, force = true;
    for(let guard = 0; uci && guard < 80 + (path?.length || 0); guard++){
      const fen = chess.fen();
      const hisMove = fen.split(' ')[1] === color;
      let m;
      try { m = play(chess, uci); } catch { break; }
      moveOf.set(toks.length, { fen, san: m.san });
      toks.push(numbered(new Chess(fen), m.san, force));
      force = false;
      const marks = [hisMove ? tabMarker(fen, uci, ranking(fen), depth, engineId) : '', commentAt(chess.fen())]
        .filter(Boolean).join(' ');
      if(marks){ toks.push(`{ ${marks} }`); force = true; }
      if(hisMove) branches.push({ at: toks.length, fen, uci });
      uci = path && guard + 1 < path.length ? path[guard + 1]
          : ranking(chess.fen())?.lines?.[0]?.uci || null;
    }
    // The main line first, so a branch that transposes back into it (12…Qg8 13.Rh1 Kc7 =
    // 12…Kc7 13.Rh1 Qg8) leaves the shared positions' searches on the main line.
    const inserts = [];
    for(const { at, fen, uci: played } of branches){
      for(const alt of (ranking(fen)?.lines || []).slice(1)){
        if(alt.uci === played) continue;
        if(fen === rec.fen && firstsAtRoot.includes(alt.uci)) continue;   // its own variation already (or it is written twice)
        const altPos = new Chess(fen);
        try { play(altPos, alt.uci); } catch { continue; }
        if(!unplacedFrom(altPos.fen())) continue;
        const sub = lineFrom(fen, alt.uci);
        if(sub.length) inserts.push({ at, tok: `(${sub.join(' ')})` });
      }
    }
    // Spliced in from the end so the earlier indices stay true. The move after a variation
    // takes its number again (`12...Qg8` rather than a bare `Qg8`), as PGN readers expect.
    for(let i = inserts.length - 1; i >= 0; i--){
      const { at, tok } = inserts[i];
      const mv = moveOf.get(at);
      if(mv) toks[at] = numbered(new Chess(mv.fen), mv.san, true);
      toks.splice(at, 0, tok);
    }
    return toks;
  };

  // A Long line or Smart Trim record: the searches sit along the USER'S line, the one its
  // Review screen shows, from `lineFrom` through `lineSans` — not along Stockfish's best
  // moves from the bookmark. The bookmark's own position stays the record's identity, in
  // its own header, because the FEN header is where the moves start.
  if(rec.lineFrom && rec.lineSans){
    const chess = new Chess(rec.lineFrom);
    const ltoks = [];
    const c0 = commentAt(rec.lineFrom);
    if(c0) ltoks.push(`{ ${c0} }`);
    let force = true;
    for(const san of rec.lineSans){
      const before = new Chess(chess.fen());
      let m;
      try { m = chess.move(san); } catch { break; }
      ltoks.push(numbered(before, m.san, force));
      force = false;
      const c = commentAt(chess.fen());
      if(c){ ltoks.push(`{ ${c} }`); force = true; }
    }
    const missingL = rec.entries.filter(e => !placed.has(e.fen));
    if(missingL.length) throw new Error(`${missingL.length} searches are not on the line.`);
    return pgnFile(rec, ltoks, rec.lineFrom, { opening, color, engineId, depth,
                                              extra: [['TabiyaPosition', rec.fen]] });
  }

  const root = rec.fen;
  const rootComment = commentAt(root);
  const firsts = firstsAtRoot = [...(rec.options || []).map(o => {
    try { return uciOf(new Chess(root).move(o.san)); } catch { return null; }
  }), ...(rec.mineSans || []).map(san => {
    try { return uciOf(new Chess(root).move(san)); } catch { return null; }
  })].filter((u, i, a) => u && a.indexOf(u) === i);

  // The first option is the main line; every other first move is a variation on it,
  // placed right after the main line's first move and its comment, as PGN requires.
  const pathOf = u => (rec.keepPaths || []).find(p => p[0] === u) || null;
  const lines = firsts.map(u => lineFrom(root, u, pathOf(u))).filter(l => l.length);
  const main = lines[0] || [];
  const at = main[1]?.[0] === '{' ? 2 : 1;
  const vars = lines.slice(1).map(l => `(${l.join(' ')})`);
  const toks = [...(rootComment ? [`{ ${rootComment} }`] : []),
                ...main.slice(0, at), ...vars, ...main.slice(at)];

  const missing = rec.entries.filter(e => !placed.has(e.fen));
  if(missing.length) throw new Error(`${missing.length} searches are not on the lines: ${missing.map(e => e.fen).join(" | ")}`);
  return pgnFile(rec, toks, root, { opening, color, engineId, depth });
}

function pgnFile(rec, toks, root, { opening, color, engineId, depth, extra = [] }){
  const iso = (rec.at || new Date().toISOString()).slice(0, 10).replace(/-/g, '.');
  const h = (k, v) => `[${k} "${String(v ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
  const headers = [
    h('Event', 'Tabiya analysis'), h('Site', `${opening} (${color === 'w' ? 'White' : 'Black'})`),
    h('Date', iso), h('Round', '-'), h('White', '?'), h('Black', '?'), h('Result', '*'),
    h('SetUp', '1'), h('FEN', root), h('Annotator', `${engineId} depth ${depth}`),
    h('TabiyaBookmark', rec.bmId), h('TabiyaDeck', rec.deckId || ''),
    h('TabiyaMoves', (rec.mineSans || []).join(' ')), h('TabiyaDepth', depth),
    h('TabiyaEngine', rec.tag || ''), h('TabiyaAt', rec.at || ''),
    ...(rec.capped ? [h('TabiyaCapped', '1')] : []),
    h('TabiyaSearches', rec.searches ?? rec.entries.length), h('TabiyaMs', rec.ms ?? 0),
    ...extra.map(([k, v]) => h(k, v))
  ];
  return BOM + headers.join('\n') + '\n\n' + wrap([...toks, '*'].join(' ')) + '\n';
}

// ChessX keeps long lines; a reader is happier at ~80 columns. Never inside a comment.
function wrap(text){
  const out = [];
  let line = '', depthC = 0;
  for(const word of text.split(' ')){
    const opens = (word.match(/\{/g) || []).length, closes = (word.match(/\}/g) || []).length;
    if(line && line.length + 1 + word.length > 80 && depthC === 0){ out.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
    depthC += opens - closes;
  }
  if(line) out.push(line);
  return out.join('\n');
}

// ---- reading ----
const HEADER_RE = /^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/;
/** The headers alone — cheap, for the list of what is analyzed. */
export function headersOf(text){
  const h = {};
  for(const raw of String(text).replace(/^﻿/, '').split('\n')){
    const line = raw.trim();
    if(!line) { if(Object.keys(h).length) break; continue; }
    const m = HEADER_RE.exec(line);
    if(!m) break;
    h[m[1]] = m[2].replace(/\\(.)/g, '$1');
  }
  return h;
}

/** The record's summary from its headers, or null when this is not one of ours. */
export function metaOf(text){
  const h = headersOf(text);
  if(h.Event !== 'Tabiya analysis' || !h.TabiyaBookmark || !h.FEN) return null;
  // `fen` is the bookmark's position; `startFen` where the moves start (they differ only
  // for a Long line or Smart Trim record, which names its position in TabiyaPosition).
  return { bmId: h.TabiyaBookmark, deckId: h.TabiyaDeck || null, fen: h.TabiyaPosition || h.FEN,
           startFen: h.FEN,
           mineSans: (h.TabiyaMoves || '').split(' ').filter(Boolean),
           depth: Number(h.TabiyaDepth) || 0, tag: h.TabiyaEngine || '', at: h.TabiyaAt || '',
           capped: h.TabiyaCapped === '1', searches: Number(h.TabiyaSearches) || 0,
           ms: Number(h.TabiyaMs) || 0 };
}

const RANK_RE = /\[%tabrank\s+([^\]]*)\]/g;
function rankFrom(fen, body){
  const parts = body.trim().split(/\s+/);
  const stm = fen.split(' ')[1];
  let k, only = null, i = 1;
  if(parts[0] === 'only'){
    only = parts[1].split(',').map(san => {
      try { return uciOf(new Chess(fen).move(san)); } catch { return null; }
    });
    if(only.some(u => !u)) return null;
    k = only.length; i = 2;
  } else {
    k = Number(parts[0].slice(1));
    if(!(k >= 1)) return null;
  }
  const lines = [];
  if(parts[i] !== '-'){
    for(; i + 1 < parts.length; i += 2){
      let uci;
      try { uci = uciOf(new Chess(fen).move(parts[i])); } catch { return null; }
      const s = scoreFrom(parts[i + 1], stm);
      if(!s) return null;
      lines.push({ uci, ...s });
    }
  }
  return { fen, k, only, lines };
}

/** The whole record back: headers plus every search, keyed as the screen keys them.
 *  Tolerant of what a PGN editor may do to the text (spacing, line breaks, NAGs). */
export function parseAnalysisPgn(text){
  const meta = metaOf(text);
  if(!meta) return null;
  const body = String(text).replace(/^﻿/, '').split('\n')
    .filter(l => !HEADER_RE.test(l.trim())).join(' ');
  const entries = [];
  const seen = new Set();
  const take = (fen, comment) => {
    for(const m of comment.matchAll(RANK_RE)){
      const e = rankFrom(fen, m[1]);
      if(!e) continue;
      const key = `${fen}|${e.k}|${e.only ? e.only.join(',') : ''}`;
      if(seen.has(key)) continue;
      seen.add(key);
      const top = e.lines[0];
      entries.push({ fen, k: e.k, only: e.only, r: top
        ? { cp: top.cp, mate: top.mate, depth: meta.depth, best: top.uci, pv: [], lines: e.lines }
        : { cp: 0, mate: null, depth: meta.depth, best: null, pv: [], lines: [] } });
    }
  };
  // A small walker: comments, variations, move numbers, SAN, NAGs, the result.
  const toks = body.match(/\{[^}]*\}|\(|\)|\$\d+|[^\s{}()]+/g) || [];
  let chess = new Chess(meta.startFen || meta.fen);
  let before = null;                  // the position before the last move, for a '('
  const stack = [];
  for(const t of toks){
    if(t[0] === '{'){ take(chess.fen(), t); continue; }
    if(t === '('){ stack.push({ chess, before }); chess = new Chess(before || meta.startFen || meta.fen); before = null; continue; }
    if(t === ')'){ ({ chess, before } = stack.pop() || { chess, before }); continue; }
    if(t[0] === '$' || /^(\*|1-0|0-1|1\/2-1\/2)$/.test(t)) continue;
    const san = t.replace(/^\d+\.(\.\.)?/, '');
    if(!san) continue;
    const fen = chess.fen();
    try { chess.move(san); before = fen; } catch { /* not a move: skip it */ }
  }
  return { ...meta, entries };
}

// ---- the file ----
const unsafe = /[\\/:*?"<>|\u0000-\u001f]/g;
/** `.tabiya/analysis/King's Gambit (White) - 11.g4 - 3f9a1c.pgn` */
export const ANALYSIS_DIR = '.tabiya/analysis';
export function analysisFileName({ opening, color, label, bmId }){
  // Bookmark ids are made of the deck, the FEN and the move, so a slice of one reads as
  // noise ("N1wQkqg4"); six hex digits of a hash keep two bookmarks on one move apart.
  let h = 0x811c9dc5;                                   // FNV-1a, 32 bits
  for(const ch of String(bmId)){ h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  const id = h.toString(16).padStart(8, '0').slice(0, 6);
  const name = `${opening} (${color === 'w' ? 'White' : 'Black'}) - ${label} - ${id}`
    .replace(unsafe, '_').replace(/\s+/g, ' ').trim();
  return `${ANALYSIS_DIR}/${name}.pgn`;
}
