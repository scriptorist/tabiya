// Prepared bookmark analysis — the pure half, so the tests can reach it.
// The run, the storage and everything on screen are in prepared.js.

// The pool's answer (electron/engine.js › search) in the shape the app's own engine.js
// keeps in its memory (its `search(job)`): the first line's score on top, `lines` as
// { uci, cp, mate }. Null for anything that must not be kept: a capped, cancelled or
// failed search.
//
// Mate is scored the way engine.js's parseScore scores it — cp = ±(100000 − |n|),
// beside `mate` — not the pool's cp: null. The Analyze screen compares lines by those
// numbers (anaScore, isBlunderBehind), so a prepared mate must read exactly as a live one.
const PV_KEEP = 24;
const score = l => l.mate !== null && l.mate !== undefined
  ? { cp: (l.mate > 0 ? 1 : -1) * (100000 - Math.abs(l.mate)), mate: l.mate }
  : { cp: l.cp, mate: null };

export function toEngineResult(p){
  if(!p || p.cancelled || p.error || p.capped) return null;
  if(p.terminal || !p.lines?.length)
    return { cp: 0, mate: null, best: null, pv: [], depth: p.depth || 0, lines: [] };
  const top = p.lines[0];
  return { ...score(top), depth: p.depth, best: top.uci, pv: (top.pv || []).slice(0, PV_KEEP),
           lines: p.lines.map(l => ({ uci: l.uci, ...score(l) })) };
}

const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

/** Is this record about the question the bookmark's Analyze screen asks today? A bookmark
 *  whose fix point moved, or whose move changed in the files, is a different question. */
export const answersTarget = (rec, target) =>
  !!rec && !!target && rec.fenKey === target.fenKey && sameSet(rec.mineSans || [], target.mineSans || []);

/** 'ready' — it will be used as it stands; 'depth' / 'engine' — kept, but the screen
 *  searches at another depth or with another Stockfish, so it searches live; null — none. */
export function preparedState(rec, target, { depth, tag }){
  if(!answersTarget(rec, target)) return null;
  if(rec.tag !== tag) return 'engine';
  if(rec.depth !== depth) return 'depth';
  return 'ready';
}

// The estimate, before a run at this depth has measured one. About 18 searches a bookmark
// (the root, the user's move when outside the top two, then ten plies after each of one or two
// engine options), each a MultiPV search; the deck table's per-depth seconds, doubled for
// MultiPV as the deck analysis measured (2.09x). Replaced by what a run actually cost.
export const SEARCHES_PER_BOOKMARK = 18;
export function modelSecondsPerBookmark(depth, soloSec){
  return SEARCHES_PER_BOOKMARK * (soloSec[depth] ?? 15) * 2.1;
}

// What one bookmark of each KIND costs at `depth`, from the analysis files themselves (each
// records its own TabiyaMs), as a Map kind -> seconds: the MEAN of that kind's files with
// this engine tag, written since `since`, once there are two. The mean, not the median: what is
// estimated is a total, and a few bookmarks cost far more than the rest (measured: Winning
// lines at a median of 4.6 min and a mean of 13, one of them 187 min with no time cap). Per
// kind, because kinds differ widely: a Winning line searches every one of the user's moves
// along the line, a Better move one position; a batch planned from the average bookmark at
// "8 hours" took about 14.
// The files are synced, so another computer's runs count too.
export const KIND_TIMES_SINCE = '2026-10-31';      // since one engine on every core
export function kindSeconds(metas, kindOf, depth, tag, since = KIND_TIMES_SINCE){
  const by = new Map();
  for(const m of metas){
    if(m.depth !== depth || m.tag !== tag || !(m.ms > 0) || (m.at || '') < since) continue;
    const k = kindOf(m.bmId);
    if(!k) continue;
    if(!by.has(k)) by.set(k, []);
    by.get(k).push(m.ms / 1000);
  }
  const out = new Map();
  for(const [k, xs] of by) if(xs.length >= 2) out.set(k, xs.reduce((a, b) => a + b, 0) / xs.length);
  return out;
}
