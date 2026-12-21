// The searches "Analyze bookmarks" asks, as PURE code.
//
// Kept out of main.js so that ONE copy of this logic serves two places:
//   · the app (main.js › prepareAnalyzeLines, the desktop's "Analyze bookmarks"), and
//   · the server runner (desktop/remote/runner.mjs), which runs the same walk on a
//     rented machine from a job file Tabiya exported (heavy engine runs on a cloud server;
//     only positions leave the laptop).
// The walk decides each next question from the last answer (the best reply is played, then
// the repertoire's move is searched), so a server cannot be handed a fixed list of positions: it has to
// walk. And a server result must be indistinguishable from a local one, so it walks with
// THIS code, not a port of it. Tabiya then imports by re-running its own local walk with the
// server's answers (desktop: app/desktop/remote.js); a question the server did not answer
// leaves that bookmark unanalyzed, never half-written.
//
// Nothing here may touch the DOM, the store or the settings: what the walk needs from the
// deck and the settings comes in `env` (walkEnv in main.js builds it):
//   env.mineAt(posKey) -> the user's first move (SAN) at that position in the deck, or null
//   env.approved       -> lineApproved(deck, target.fenKey)
//   env.anaMin, env.anaPlus -> Settings › "Get best until move" (cut point, + moves)
//   env.rankK(n)       -> engine.js's RANK_K: the MultiPV analyze() ranks n moves with
//   env.movesAfter     -> a test's override of the walk's length (null = the settings')
import { Chess } from 'chess.js';
import { posKey } from './repertoire.js';

// What `analyze()` ranks with when it is asked about two moves (the user's, and the runner-up):
// engine.js's RANK_K(2). Kept equal to it on purpose — a different K is a different
// cache key, and the whole point of asking for four is that the second search is free.
export const ANA_RANK_K = 4;

/** The number of the move the user (`color`) plays next from this position. Shared by
 *  the walk here and the screens in main.js, which hold the user's color in different
 *  places. */
export function nextMoveNoFor(chess, color){
  const [, turn, , , , no] = chess.fen().split(' ');
  const n = parseInt(no, 10) || 1;
  // The user's turn: this move. The opponent's: the user's next one — the same number when
  // playing Black (White's move N, then Black's N), the next one when playing White.
  return turn === color ? n : (color === 'w' ? n + 1 : n);
}

// Where "Analyze bookmarks" walks to (the rule is spelled out beside autoDefaultFor in
// main.js): L ≤ cut − plus → cut; L < cut + plus → cut + plus; past it → L + plus on an
// approved line, otherwise L (the walk plays nothing).
export function prepUntil(chess, color, { approved = false, until = null, anaMin, anaPlus }){
  const L = nextMoveNoFor(chess, color) - 1, cut = anaMin, plus = anaPlus;
  if(until != null) return until;
  if(L <= cut - plus) return cut;
  if(L < cut + plus) return cut + plus;
  return approved ? L + plus : L;          // L: the walk plays nothing
}

// One comparable number out of {cp, mate}, side-to-move relative. A mate is worth more
// than any centipawn count, and a faster mate more than a slower one.
export function anaScore(s){
  if(!s) return -Infinity;
  if(s.mate != null && s.mate !== 0)
    return s.mate > 0 ? 1e6 - s.mate : -1e6 - s.mate;
  return s.cp ?? -Infinity;
}

// ---------- a runner-up that is not an alternative ----------
//
// Example: the opponent has just taken the queen. Stockfish's first choice is to
// recapture (0.1); its second is a random knight move at -8.9. If there is only one good
// move, the screen must not offer a blunder as the alternative.
//
// THE TEST IS RELATIVE, NOT ABSOLUTE, and that is the half that matters: hide moves more
// than 1.0 worse than the current best (best at -0.6 -> nothing worse than -1.6). An
// absolute floor of −1.00 would leave a line that is already at −2.0 showing one move and
// nothing else, even where the second is a tenth of a pawn behind it. A gap expresses the
// intent: a move this screen offers is an ALTERNATIVE to the repertoire line, and a move a
// pawn worse than the best is not one.
//
// SCORES, NEVER THE FORMATTED STRINGS — the same trap the hideSecond comparison carries:
// both sides here are raw side-to-move centipawns, where bigger is better for either
// color, while the text is flipped to White's point of view and would reverse this test
// every time the user plays Black.
//
// Mate handled for free by anaScore's ±1e6: mate-in-2 against mate-in-5 is a 3-point gap
// and both stay; a mate against any ordinary move, or an ordinary move against being mated,
// is astronomically apart and the loser goes, which is the right answer both ways round.
export const BLUNDER_GAP_CP = 100;

/** True when `other` is so far behind `best` that offering it would be offering a blunder.
 *  Both are {cp, mate} from ONE search, side-to-move relative. */
export const isBlunderBehind = (best, other) =>
  !!best && !!other && anaScore(best) - anaScore(other) > BLUNDER_GAP_CP;

const sanOf = (fen, uci) => {
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined }).san;
  } catch { return uci; }
};
const uciOf = (fen, san) => {
  try { const m = new Chess(fen).move(san); return m.from + m.to + (m.promotion || ''); }
  catch { return null; }
};
const playUci = (chess, uci) =>
  chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });

// The memory every walk keeps, and the `measure` it shares. The screen asks some questions
// twice (the root ranking, then analyze() opening with the same MultiPV 4); its memory
// answers the second, and so does this.
function asker(search, env){
  const entries = [];
  const st = { capped: false };
  const asked = new Map();
  const ask = async (fen, k, only = null) => {
    const key = `${fen}|${k}|${only ? only.join(',') : ''}`;
    if(asked.has(key)) return asked.get(key);
    // `extra`: the walk from the end of the user's kept line. A server job exported without
    // it never asked those questions; that part simply stops, nothing else does.
    const r = await search(st.extra ? { fen, k, only, extra: true } : { fen, k, only });
    if(!r){ if(!st.extra) st.capped = true; return null; }
    asked.set(key, r);
    entries.push({ fen, k, only, r });
    return r;
  };
  const lineFor = (r, uci) => r?.lines?.find(l => l.uci === uci) || null;
  // analyze(fen, uci, [uci, second], { strict: true }) — its two searches, nothing else.
  const measure = async (fen, uci, secondUci) => {
    const want = [...new Set((secondUci ? [uci, secondUci] : [uci]).filter(Boolean))];
    const need = [...new Set([uci, ...want].filter(Boolean))];
    let r = await ask(fen, env.rankK(want.length));
    if(!r?.lines?.length) return null;
    const missing = need.filter(u => !lineFor(r, u));
    if(missing.length){
      const only = [...new Set([r.lines[0].uci, ...need])];
      const r2 = await ask(fen, only.length, only);
      if(r2?.lines?.length) r = r2;
    }
    return { best: lineFor(r, r.lines[0].uci), played: lineFor(r, uci),
             second: secondUci ? lineFor(r, secondUci) : null };
  };
  return { entries, st, ask, measure };
}

// THIS MIRRORS THE SCREEN, SEARCH FOR SEARCH. Every question below is one the screen
// asks — askAnalyzePicks (MultiPV 4 where the repertoire has a move, 2 where it has none),
// measureAnalyzeOffList (analyze() over the repertoire move and the runner-up, strict),
// fetchAnalyzeReply (MultiPV 2, the best reply played) and autoAnalyzeStep (the green move
// on the user's turn) — with the same k and the same `only` list in the same order, because those
// are the cache keys the primed answers are found under. Change one of those functions
// and this must change with it, or the screen quietly goes back to searching live.
//
// `search({ fen, k, only })` answers in engine.js's own shape ({ cp, mate, best, pv,
// lines }), or null when the search could not be completed (capped, cancelled): nothing
// partial is ever kept, and that line simply stops there.
//
// Only the ENGINE's options get a continuation. Choosing the repertoire's own move at the root is a
// Keep, and the screen searches nothing below a keep (advanceAnalyze).
//
// `target`: { fen, fenKey, color, mineSans, line?, until? } (main.js › analyzeTargetOf).
// Not for a trim target (a Long line, Won line or Smart Trim card): that one is a fixed
// list of positions, searchFixedLine below.
export async function prepareWalk(target, env, search){
  if(target.line) return prepareBestLine(target, env, search);
  const { entries, st, ask, measure } = asker(search, env);

  // ---- the root: askAnalyzePicks, then the user's off-list move(s) measured ----
  const rootFen = target.fen;
  const root = await ask(rootFen, target.mineSans.length ? ANA_RANK_K : 2);
  const lines = (root?.lines || []).slice(0, target.mineSans.length ? ANA_RANK_K : 2);
  if(!lines.length) return { entries, options: [], capped: st.capped };
  let dropSecond = isBlunderBehind(lines[0], lines[1]);
  let hideSecond = false;
  const offered = () => lines.slice(0, hideSecond || dropSecond ? 1 : 2);
  for(const san of target.mineSans){
    const uci = uciOf(rootFen, san);
    if(!uci || offered().some(l => l.uci === uci)) continue;
    const a = await measure(rootFen, uci, lines[1]?.uci);
    if(!a?.played) continue;
    if(isBlunderBehind(a.best, a.second)) dropSecond = true;
    if(a.second && anaScore(a.played) > anaScore(a.second)) hideSecond = true;
  }

  // ---- each engine option, then best moves to the user's move N + movesAfter ----
  const options = [];
  for(const [i, l] of offered().entries()){
    const san = sanOf(rootFen, l.uci);
    if(!san || target.mineSans.includes(san)) continue;
    options.push({ san, rank: i });
    const chess = new Chess(rootFen);
    try { playUci(chess, l.uci); }
    catch { continue; }
    // The screen's own "Get best until move" default (autoDefaultFor) and the step after
    // it (prepUntil), so pressing it as offered finds every move prepared. Not a fixed + 5:
    // that would stop short of move 15 where the screen offers it, and early lines would come out short.
    // `movesAfter` is a test's override only.
    await walkBestMoves(chess, target, env, ask, measure);
  }
  // ---- the user's own move kept: the end of THAT line, when it stops early ----
  // Keeping the user's move jumps straight to where its line ends when that is before move N
  // (keepThenExtend): a Short line screen, whose walk is prepareBestLine's. Without this, a
  // bookmark would count as analyzed while its line (ending, say, at move 13) had no moves
  // prepared up to move 15. `target.keepEnds`: [{ path }] (main.js › keepEndsOf).
  // `path`: the moves from the bookmark's position to that last move, as SAN; the record keeps
  // them as UCI (`keepPaths`) so the analysis file can write the line the searches sit on.
  const keepPaths = [];
  st.extra = true;
  for(const e of target.keepEnds || []){
    const chess = new Chess(rootFen);
    const ucis = [];
    try { for(const san of e.path){ const m = chess.move(san); ucis.push(m.from + m.to + (m.promotion || '')); } }
    catch { continue; }
    keepPaths.push(ucis);
    await walkBestMoves(chess, { color: target.color }, env, ask, measure, { second: true });
  }
  st.extra = false;
  return { entries, options, capped: st.capped, ...(keepPaths.length ? { keepPaths } : {}) };
}

// Stockfish's best moves from `chess` to the user's move N, both sides — the searches the
// Analyze screen's "Get best until move" makes (autoAnalyzeStep: askAnalyzePicks at the
// user's turns, fetchAnalyzeReply's MultiPV 2 at the other side's), under the same keys.
// `second`: on a Short line the user may pick Stockfish's second choice, which would then
// find no pre-analyzed moves. So at the walk's FIRST move for the user, the line after
// Stockfish's second choice is walked too, so either card opens on gray moves. Only there: the
// screen's first decision; deeper cards would make the run grow with the square of the line.
async function walkBestMoves(chess, target, env, ask, measure, { second = false } = {}){
  const until = env.movesAfter != null ? nextMoveNoFor(chess, target.color) + env.movesAfter
                                       : prepUntil(chess, target.color,
                                           { approved: !!env.approved, until: target.until ?? null,
                                             anaMin: env.anaMin, anaPlus: env.anaPlus });
  while(!chess.isGameOver() && nextMoveNoFor(chess, target.color) <= until){
    const fen = chess.fen();
    let next;
    if(chess.turn() === target.color){
      const mine = env.mineAt(posKey(fen)) || null;
      const k = mine ? ANA_RANK_K : 2;
      const r = await ask(fen, k);
      const ls = (r?.lines || []).slice(0, k);
      if(!ls.length) break;
      const mineUci = mine && uciOf(fen, mine);
      const shown = ls.slice(0, isBlunderBehind(ls[0], ls[1]) ? 1 : 2);
      if(mineUci && !shown.some(x => x.uci === mineUci)) await measure(fen, mineUci, ls[1]?.uci);
      next = ls[0].uci;
      if(second){
        second = false;
        if(shown[1]){
          const alt = new Chess(fen);
          let ok = true;
          try { playUci(alt, shown[1].uci); }
          catch { ok = false; }
          if(ok) await walkBestMoves(alt, target, env, ask, measure);
        }
      }
    } else {
      const r = await ask(fen, 2);
      if(!r?.lines?.length) break;
      next = r.lines[0].uci;
    }
    try { playUci(chess, next); }
    catch { break; }
  }
}

// An Unfinished line / New line: the user's line's last move, then the walk.
async function prepareBestLine(target, env, search){
  const { entries, st, ask, measure } = asker(search, env);
  const chess = new Chess(target.fen);
  try { chess.move(target.mineSans[0]); } catch { return { entries, options: [], capped: st.capped }; }
  await walkBestMoves(chess, target, env, ask, measure, { second: true });
  return { entries, options: [], capped: st.capped };
}

// A Long line, Won line or Smart Trim card: every position the Trim screen shows,
// searched once (MultiPV 1, the live eval's own question), in order; a search that could
// not be completed ends the line there.
export async function searchFixedLine(fens, search){
  const entries = [];
  let capped = false;
  for(const fen of fens){
    const r = await search({ fen, k: 1, only: null });
    if(!r){ capped = true; break; }
    entries.push({ fen, k: 1, only: null, r });
  }
  return { entries, capped };
}
