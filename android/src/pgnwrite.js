// pgnwrite.js — edits to PGN text, computed as offset splices into the ORIGINAL.
//
// The loss inherent in replacing a move is not hidden, it IS the workflow: replace the
// move, let the rest of the line go, and the line now ends there, to be extended later.
//
// The one rule everything here serves: A DECISION IS MADE AT A POSITION AND
// PROPAGATES TO EVERY PLACE THAT POSITION OCCURS. The same position, however it is
// reached, is treated exactly the same way. Every function below takes a position
// key and answers for every occurrence in the file at once.
//
// Three decisions, one mechanism:
//   omit    — a [%tab x …] marker after the user's own move: "I chose this; that was
//             considered and rejected". Comment-only, the smallest possible write.
//   replace — the move itself changes, the old continuation is discarded, and the
//             line ends there.
//   extend  — a continuation is written after a stub (or patched into a file that
//             disagreed), and the stub marker goes.
//
// Why splices and never a re-emit: normalizePgn() reorders "{comment} $NAG" and
// dropDanglingComments() DELETES comments, so a round-trip through the parser would
// silently rewrite the files. Edits are computed against the original text — BOM,
// line wrapping and all — and applied back-to-front so earlier offsets stay valid.
//
// Everything here is pure: text in, {edits, …} out. The I/O — temp-and-swap,
// verify-after-write, rollback — lives in pgnfiles.js.

import { Chess } from 'chess.js';
import { posKey } from './repertoire.js';
import { walkMoves, trailingRun, formatLine } from './pgnlocate.js';

// ---------------------------------------------------------------
// [%tab] markers
// ---------------------------------------------------------------
// The marker hangs on the user's OWN move, not on the position: a later move replacement
// then takes the marker with it, where a marker on the opponent's move would outlive
// the decision it describes. It carries the rejected move, its eval and the depth —
// no date, no engine-version tag, because what is stored is the user's judgment, which
// does not expire when Stockfish is upgraded. The number is a note to a human.
//
//   … 5. c3 Bd6 { [%tab x Nf6 +0.22/20] } 6. Nf3 …
//
// A marker typed by hand in any editor is honored — parsing is deliberately loose
// about spacing, and the eval half is optional.

const TAB_RE = /\[%tab\s+([^\]]*)\]/g;

/** Every [%tab …] marker inside one comment's text. */
export function parseTabMarkers(inner){
  const out = [];
  for(const m of inner.matchAll(TAB_RE)){
    const parts = m[1].trim().split(/\s+/);
    if(parts[0] === 'stub'){
      out.push({ kind: 'stub', start: m.index, end: m.index + m[0].length });
    } else if(parts[0] === 'end'){
      // The line ends on this move ON PURPOSE (see END_MARKER).
      out.push({ kind: 'end', start: m.index, end: m.index + m[0].length });
    } else if(parts[0] === 'side'){
      // A SECONDARY move at the user's own turn, kept on purpose and drilled with
      // the main one (see SIDE_MARKER).
      out.push({ kind: 'side', start: m.index, end: m.index + m[0].length });
    } else if(parts[0] === 'x' && parts[1]){
      // "+0.22/20" — display eval over search depth. Unicode minus (the display
      // format) is accepted and normalized, so a hand-copied value still parses.
      const ed = (parts[2] || '').replace(/−/g, '-').match(/^([^/]*)(?:\/(\d+))?$/);
      out.push({ kind: 'omit', san: parts[1],
                 eval: ed?.[1] || '', depth: ed?.[2] ? Number(ed[2]) : null,
                 start: m.index, end: m.index + m[0].length });
    } else if(parts[0] === 'e' && parts[1]){
      // [%tab e +0.24/20 SF19 Bd7 +0.31] — "SF19 scored the move this hangs on at +0.24
      // searching to depth 20, and would rather play Bd7, which it scores +0.31".
      // The same shape as `ok` and deliberately NOT the same letter.
      //
      // The last two fields are what let a drill SKIP the search: a card needs both
      // what the user's move is worth AND what the engine would play instead,
      // so a marker carrying only the first can be displayed but never believed as a
      // whole card. Three states, each meaning something different:
      //
      //   … SF19 Bd7 +0.31   the engine prefers Bd7
      //   … SF19 =           the engine's choice IS the move this hangs on
      //   … SF19             unknown — an older marker, or one typed by hand
      //
      // `=` rather than repeating the SAN because parseTabMarkers is given the comment
      // text and NOT the move it hangs on: it cannot compare them, so the marker has to
      // say what it means rather than leave it to be inferred.
      //
      // The two mean different things and must never be conflated. `ok` is a JUDGMENT
      // — written by a deliberate act, it settles a bookmark and stops a card arguing.
      // `e` is a MEASUREMENT — written automatically by any search, it settles nothing.
      // Deliberate: if every drilled move wrote an `ok`, every bookmark would
      // auto-settle and no card would ever raise a question again, which would
      // quietly disable the loop the whole design exists to serve.
      //
      // An agreement can carry the RUNNER-UP too, so the app can show what
      // the best alternative to each of the user's moves costs:
      //
      //   … SF19 = Nf6 +0.3  the engine's choice IS this move, and its second is Nf6
      //
      // A disagreement needs no such tail: the move the engine prefers IS the best
      // alternative, so `altSan`/`altEval` read the same fields back. `altKnown` false is
      // an older-format agreement (or a position with one legal move), and the
      // desktop analysis treats it as not yet measured — see measuredKeys.
      const ed = parts[1].replace(/−/g, '-').match(/^([^/]*)(?:\/(\d+))?$/);
      const b = parts[3] || '';
      const agreed = b === '=';
      const altSan = agreed ? (parts[4] || '') : b;
      out.push({ kind: 'eval',
                 eval: ed?.[1] || '', depth: ed?.[2] ? Number(ed[2]) : null,
                 engine: parts[2] || '',
                 // '' — not recorded; 'best' with no san — the engine agreed.
                 bestSan: agreed ? '' : b,
                 bestEval: agreed ? (ed?.[1] || '') : (parts[4] || ''),
                 bestKnown: !!b,
                 altSan, altEval: agreed ? (parts[5] || '') : (parts[4] || ''),
                 altKnown: !!altSan,
                 start: m.index, end: m.index + m[0].length });
    } else if(parts[0] === 'ok'){
      // [%tab ok +0.12/30 SF18] — "the move this hangs on was checked by SF18 to depth
      // 30 and scores +0.12". The mirror of `x`: that one records a move REJECTED, this
      // one a move CONFIRMED. It needs no SAN, because the move it validates is the move
      // it is written after — the same anchor `x` uses, so a replacement carries it away
      // with the move instead of leaving it behind describing nothing.
      const ed = (parts[1] || '').replace(/−/g, '-').match(/^([^/]*)(?:\/(\d+))?$/);
      out.push({ kind: 'ok',
                 eval: ed?.[1] || '', depth: ed?.[2] ? Number(ed[2]) : null,
                 engine: parts[2] || '',
                 start: m.index, end: m.index + m[0].length });
    }
  }
  return out;
}

// The validation marker. `engine` is a bare token with no spaces (SF18, RECKLESS…):
// the comparison that decides whether a live search may overrule this is an equality
// test on it, so it has to be stable, and a version string with dots and spaces in it
// would be neither. Written ONLY by an explicit act — never as a side effect of
// drilling, or the files would fill with depth-14 validations and the feature would do
// the exact opposite of its job.
// No number at all is a lock too: "[%tab ok]", the user's own decision on an easy move,
// with no analysis behind it. The user always gets to decide.
export const formatOkMarker = (evalText, depth, engine) => !evalText ? '[%tab ok]' :
  `[%tab ok ${String(evalText).replace(/−/g, '-')}${depth ? '/' + depth : ''}` +
  `${engine ? ' ' + engine : ''}]`;

// The measurement marker. Same anchor and same fields as the validation, because it is
// read by the same rule (okStands) and replaced by the same writer — what differs is
// only what it CLAIMS. Written automatically wherever a search produced a number, which
// is exactly why it may never be `ok`.
// `best` is null when nothing is known, '=' when the engine's choice is this very move,
// or { san, eval } when it wants something else. Anything else is a programming error
// and is written as "unknown" rather than guessed at.
// `alt` ({ san, eval }) is the runner-up, and is only written after '=' — when the engine
// prefers another move, that move already is the best alternative.
export const formatEvalMarker = (evalText, depth, engine, best = null, alt = null) => {
  const clean = v => String(v ?? '').replace(/−/g, '-');
  const tail = best === '=' ? ' =' + (alt?.san && alt.eval ? ` ${alt.san} ${clean(alt.eval)}` : '')
    : best?.san ? ` ${best.san}${best.eval ? ' ' + clean(best.eval) : ''}`
    : '';
  return `[%tab e ${clean(evalText || '0.00')}${depth ? '/' + depth : ''}` +
         `${engine ? ' ' + engine : ''}${engine ? tail : ''}]`;
};

export const formatOmitMarker = (san, evalText, depth) =>
  `[%tab x ${san}${evalText ? ' ' + String(evalText).replace(/−/g, '-')
                              + (depth ? '/' + depth : '') : ''}]`;

export const STUB_MARKER = '[%tab stub]';
// A variation at the user's OWN move marked with this on its first move is a SIDE LINE: a second move kept on purpose,
// drilled beside the main one (both count), labeled as such. Unmarked variations at the
// user's move stay reference lines, and "Side lines" (desktop Analysis page) bookmarks them
// so the user decides: drop it, keep it as a side line, or make it the main line.
export const SIDE_MARKER = '[%tab side]';
// Locks a short line so its bookmark never comes back (the goal of Tabiya is that a
// specific decision is made only once). On the
// last move of a line, this says the line ends there ON PURPOSE (won already, nothing to learn
// after it): a deck run's "Short lines" row never bookmarks it again, on any device, because the
// decision is in the file. Written by "✓ The line ends here" on a Short-line card and by every
// Trim "✂ End the line here". It means something only while nothing follows the move; a line
// continued later carries it no more (extendStubEdits takes it down; elsewhere it is inert).
// Not [%tab stub] (read in older files), which says the opposite: "this line still has to be
// continued".
export const END_MARKER = '[%tab end]';

// ---------------------------------------------------------------
// Which verdict counts
// ---------------------------------------------------------------
// A recorded validation is superseded ONLY by the same engine at a greater depth. A
// DIFFERENT engine at any depth is a second opinion, never a silent override: depth 30
// of one engine and depth 30 of another are not the same quantity, and treating them as
// comparable is how analysis you paid for gets thrown away. When the marker names no
// engine (hand-written), depth alone decides — the charitable reading, and the one that
// makes a marker typed by hand useful. When it names no depth either, it stands: every
// unknown resolves in favor of keeping the recorded verdict.
//
// There is one exception, and only one: two STOCKFISH VERSIONS are not
// two engines. `SF18` and `SF19` name the same program a year apart, and the rule above
// applied literally would freeze every SF18 marker in the repertoire the day a Stockfish
// 19 arrived — no run could ever replace them, which is the opposite of what a newer
// engine is for. The rule: **the newer Stockfish wins at equal depth or deeper, and the
// older one never overrules the newer at any depth.**
//
// Equal depth is enough because the versions are not the same quantity either — 19 at
// depth 20 is a better answer than 18 at depth 20, which is the whole reason to upgrade.
// But it is not enough to beat DEPTH: 19 at depth 14 leaves an 18-at-depth-30 marker
// standing, because the depth gap is the thing this feature exists to protect.
const sfVersion = token => {
  const m = /^SF(\d+)/.exec(token || '');
  return m ? Number(m[1]) : null;
};

// ±3.00 or a mate, as a marker writes it: "+6.0", "-3.2", "M3", "-M2". A position this
// one-sided needs no runner-up: the desktop's analysis never searches one there (its
// measuredEnough), and the second-best count treats it as complete. Shared
// here so both apps count it the same way.
export const decisive = t => /M/.test(t || '')
  || Math.abs(Number(String(t ?? '').replace(/−/g, '-'))) >= 3;

// A position with ONE legal move has no runner-up to find (a deck stuck at 99% "with 2nd
// best" on 8.Qxd8+ Kxd8, the only move). Counted as complete, like a
// decisive one, and never searched again for it.
const forcedCache = new Map();
export function forced(fenKey){
  if(!fenKey) return false;
  if(!forcedCache.has(fenKey)){
    let one = false;
    try { one = new Chess(`${fenKey} 0 1`).moves().length === 1; } catch { /* not a position */ }
    forcedCache.set(fenKey, one);
  }
  return forcedCache.get(fenKey);
}

export function okStands(mark, engine, depth){
  if(!mark) return false;
  if(mark.engine && engine && mark.engine !== engine){
    const was = sfVersion(mark.engine), now = sfVersion(engine);
    if(was == null || now == null) return true;   // genuinely different engines
    if(now < was) return true;                    // an older Stockfish never overrules
    return !(mark.depth != null && depth != null && depth >= mark.depth);
  }
  return !(mark.depth != null && depth != null && depth > mark.depth);
}

// What a comment says to a human, with the machinery removed: [%tab], [%cal], [%csl]
// and ChessX's [#] are instructions to software, not prose. (The [%cal] arrows are
// deliberately NOT rendered anywhere: they are a memory aid drawn in ChessX, not part
// of what Tabiya drills.)
export function stripMachinery(inner){
  return inner
    .replace(/\[%[a-z]+[^\]]*\]/gi, '')
    .replace(/\[#\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------
// Applying edits
// ---------------------------------------------------------------
// An edit replaces [start, end) with `insert` (a pure insertion has start === end).
// Edits are applied back-to-front so earlier offsets stay valid. An edit that starts
// inside another edit's span is dropped first: a position can recur INSIDE a
// continuation that a replacement is about to discard, and splicing into text that
// is being deleted would corrupt the file. The outer edit wins — it deletes the
// whole span, inner decision included, which is exactly what discarding means.

export function applyEdits(text, edits){
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const kept = [];
  let reach = -1;
  for(const e of sorted){
    if(e.start < reach) continue;               // inside an earlier edit's span
    kept.push(e);
    reach = Math.max(reach, e.end);
  }
  let out = text;
  for(let i = kept.length - 1; i >= 0; i--){
    const e = kept[i];
    out = out.slice(0, e.start) + (e.insert || '') + out.slice(e.end);
  }
  return out;
}

// Delete [start, end) so that the seam reads naturally: eat the spaces before it,
// add one back only if two non-space characters would otherwise touch, and when the
// deletion empties a line, take one of the newlines too — a blank line inside
// movetext is where some PGN readers decide the game has ended.
function deletionEdit(text, start, end){
  let a = start;
  while(a > 0 && (text[a - 1] === ' ' || text[a - 1] === '\t')) a--;
  let b = end;
  const leftNL  = a === 0 || text[a - 1] === '\n';
  const rightNL = b < text.length && text[b] === '\n';
  if(leftNL && rightNL) b++;                                   // line is now empty
  // A space is only owed where two TOKEN characters would merge: "}" and ")" are
  // self-delimiting, and real files do write "…}3.exd5" — putting a space
  // there on removal would make insert-then-remove not be the identity.
  const tokenish = ch => !!ch && !/[\s(){}]/.test(ch);
  const touching = a > 0 && b < text.length && tokenish(text[a - 1]) && tokenish(text[b]);
  return { start: a, end: b, insert: touching ? ' ' : '' };
}

// ---------------------------------------------------------------
// Shared walk: every move with its trailing annotations
// ---------------------------------------------------------------
// One pass over the file answers every query at once, as in findMoves: a walk
// replays the game through chess.js and is the expensive part, so nothing here walks
// twice for two questions.

function walkAnnotated(text, visit, afterMove){
  walkMoves(text, ev => {
    visit(ev, () => trailingRun(text, ev.end));
    return undefined;
  }, afterMove);
}

// From the end of a move's annotation run to the end of its branch: the matching ')'
// for a variation, the game result (or end of text) for the top level. Everything in
// between is that move's continuation — what a replacement discards. Nested
// variations are counted with it: an alternative to a move that is being thrown away
// is an argument about a line that no longer exists. `own` counts only the moves the branch
// itself goes on with: none = the line ends here, whatever variations sit beside its last move.
export function branchSpan(text, from, atDepth){
  const n = text.length;
  let depth = 0, moves = 0, own = 0;
  let i = from;
  while(i < n){
    const c = text[i];
    if(c === ' ' || c === '\t' || c === '\n' || c === '\r'){ i++; continue; }
    if(c === '{'){ const e = text.indexOf('}', i); i = e === -1 ? n : e + 1; continue; }
    if(c === ';'){ const e = text.indexOf('\n', i); i = e === -1 ? n : e + 1; continue; }
    if(c === '<'){ const e = text.indexOf('>', i); i = e === -1 ? n : e + 1; continue; }
    if(c === '$'){ i++; while(i < n && text[i] >= '0' && text[i] <= '9') i++; continue; }
    if(c === '('){ depth++; i++; continue; }
    if(c === ')'){
      if(depth === 0) return { end: i, moves, own };
      depth--; i++; continue;
    }
    if(c === '*' || ['1-0', '0-1', '1/2-1/2'].some(r => text.startsWith(r, i))){
      if(depth === 0 && atDepth === 0) return { end: i, moves, own };
      i += c === '*' ? 1 : 3 + (text.startsWith('1/2', i) ? 4 : 0);
      continue;
    }
    if(c >= '0' && c <= '9'){ i += /^\d+\.*/.exec(text.slice(i))[0].length; continue; }
    let j = i;
    while(j < n && !' \t\n\r(){};$'.includes(text[j])) j++;
    if(j > i){ moves++; if(!depth) own++; }
    i = j;
  }
  return { end: n, moves, own };
}

// "6.Nf3 Nc6 7.Bb5" from a position and the SANs that follow it — how an extension
// is written into the file. Stops at the first move that will not play; writing a
// truncated legal line beats writing an illegal one.
export function formatContinuation(fenAfter, sans){
  const c = new Chess(fenAfter);
  const out = [];
  for(const san of sans){
    const black = c.turn() === 'b';
    const no = c.moveNumber();
    try { c.move(san); } catch { break; }
    if(!black) out.push(`${no}.${san}`);
    else out.push(out.length ? san : `${no}...${san}`);
  }
  return out.join(' ');
}

// ---------------------------------------------------------------
// Omit — insert a [%tab x …] marker at every place
// ---------------------------------------------------------------
// queries: [{ fenKey, sans, rejSan, marker }] — at every place where one of `sans`
// (the repertoire's moves) is played from `fenKey`, add `marker` unless the move
// already carries a [%tab x rejSan …]. Idempotent by that check: re-omitting must
// not append a second identical marker.
//
// Returns { edits, hits, skipped } — `hits` are the places newly marked, `skipped`
// the places that already carried the marker.

export function omitEdits(text, queries){
  const edits = [];
  let hits = 0, skipped = 0;
  // Per query as well as in total. The drift detector asks one file about every
  // omission the deck holds in a SINGLE walk (one walk per omission freezes at
  // twenty) — and it needs to
  // know which of them the file is missing, not just how many hits there were.
  const perQuery = queries.map(() => 0);
  walkAnnotated(text, (ev, run) => {
    const key = posKey(ev.fen);
    for(let qi = 0; qi < queries.length; qi++){
      const q = queries[qi];
      if(q.fenKey !== key || !q.sans.includes(ev.san)) continue;
      const r = run();
      const already = r.comments.some(c =>
        parseTabMarkers(c.inner).some(m => m.kind === 'omit' && m.san === q.rejSan));
      if(already){ skipped++; continue; }
      edits.push({ start: r.insertAt, end: r.insertAt, insert: ` { ${q.marker} }`, qi });
      hits++; perQuery[qi]++;
    }
  });
  return { edits, hits, skipped, perQuery };
}

// The clean delete: several rejections at one position are several markers, so
// removing one is removing exactly that marker — and a comment that held nothing
// else goes with it. queries: [{ fenKey, rejSan }].
export function removeOmitEdits(text, queries){
  const edits = [];
  let hits = 0;
  walkAnnotated(text, (ev, run) => {
    const key = posKey(ev.fen);
    for(const q of queries){
      if(q.fenKey !== key) continue;
      for(const c of run().comments){
        const marks = parseTabMarkers(c.inner);
        const mine = marks.filter(m => m.kind === 'omit' && m.san === q.rejSan);
        if(!mine.length) continue;
        hits += mine.length;
        // Would anything but whitespace remain? If not, the whole comment goes.
        let rest = c.inner;
        for(const m of [...mine].reverse())
          rest = rest.slice(0, m.start) + rest.slice(m.end);
        if(!rest.trim() && marks.length === mine.length){
          edits.push(deletionEdit(text, c.start, c.end));
        } else {
          const base = c.start + 1;                    // inner offsets -> text offsets
          for(const m of mine)
            edits.push(deletionEdit(text, base + m.start, base + m.end));
        }
      }
    }
  });
  return { edits, hits };
}

// Unlock: take the [%tab ok …] off `san` at `fenKey`, at every place — the exact
// twin of removeOmitEdits, except that a validation hangs on the move it validates, so the
// move is matched rather than a name inside the marker. A comment left holding nothing
// goes with it. queries: { fenKey, san }.
export function removeOkEdits(text, queries){
  const edits = [];
  let hits = 0;
  walkAnnotated(text, (ev, run) => {
    const key = posKey(ev.fen);
    if(!queries.some(q => q.fenKey === key && q.san === ev.san)) return;
    for(const c of run().comments){
      const marks = parseTabMarkers(c.inner);
      const mine = marks.filter(m => m.kind === 'ok');
      if(!mine.length) continue;
      hits += mine.length;
      let rest = c.inner;
      for(const m of [...mine].reverse()) rest = rest.slice(0, m.start) + rest.slice(m.end);
      if(!rest.trim() && marks.length === mine.length){
        edits.push(deletionEdit(text, c.start, c.end));
      } else {
        const base = c.start + 1;
        for(const m of mine) edits.push(deletionEdit(text, base + m.start, base + m.end));
      }
    }
  });
  return { edits, hits };
}

// ---------------------------------------------------------------
// Comments — the prose half of a comment, written in place
// ---------------------------------------------------------------
// The first piece of the editor that touches what the user WROTE rather than what the app
// decided, so two rules keep it safe:
//
// 1. **Only the prose is ever touched.** A comment's machinery — [%tab], [%cal],
//    [%csl], ChessX's [#] — is lifted out, kept in its original order, and put back.
//    Deleting a note must never delete the omit decision sitting in the same braces.
// 2. **A comment is edited at every place its position occurs, in every file.** Same
//    rule as everything else here, and the display forces it: the drill already merges
//    identical comments from several files into one row, so editing "the" comment has
//    to mean editing all of them or the row would split in two the moment it is saved.
//
// Prose is normalized to single spaces on write, which is exactly what stripMachinery
// returns on read — so a comment survives a round trip unchanged, and matching an
// existing comment by its prose is exact rather than approximate.
//
// queries: { fenKey, sans, oldProse, newProse }
//   oldProse === null   add `newProse` as a new comment after the move
//   newProse === ''     delete the prose; the comment goes too if nothing else is in it
//   otherwise           replace one with the other

const MACHINERY_RE = /\[%[a-z]+[^\]]*\]|\[#\]/gi;

/** The software instructions inside a comment, in the order they were written. */
export const machineryOf = inner => inner.match(MACHINERY_RE) || [];

// A PGN comment ends at the first '}', so a brace typed into one would truncate the
// file at exactly the wrong place. Parentheses carry the meaning and cannot.
export const cleanProse = t => String(t == null ? '' : t)
  .replace(/[{}]/g, m => (m === '{' ? '(' : ')'))
  .replace(/\s+/g, ' ')
  .trim();

// Returns { edits, hits, places }. `places` counts every occurrence of (fenKey, san) in
// the file, whether or not its comment matched — which is what lets the caller tell
// "that move is not in your files" apart from "the prose you are editing is not there
// any more". Those are different failures and only one of them is the user's problem.
export function commentEdits(text, { fenKey, sans, oldProse, newProse }){
  const edits = [];
  let hits = 0, places = 0;
  const want = cleanProse(newProse);
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || !sans.includes(ev.san)) return;
    places++;
    const r = run();
    if(oldProse == null){
      if(!want) return;
      edits.push({ start: r.insertAt, end: r.insertAt, insert: ` { ${want} }` });
      hits++;
      return;
    }
    for(const c of r.comments){
      if(stripMachinery(c.inner) !== oldProse) continue;
      hits++;
      const keep = machineryOf(c.inner);
      const inner = [...keep, want].filter(Boolean).join(' ');
      // Nothing left at all — not even a marker — so the braces go with it.
      if(!inner) edits.push(deletionEdit(text, c.start, c.end));
      else edits.push({ start: c.start, end: c.end, insert: `{ ${inner} }` });
    }
  });
  return { edits, hits, places };
}

// The validation's writer, symmetric with omitEdits. Called by NOTHING in the app,
// deliberately — see formatOkMarker. It exists so that the desktop mass-analysis, and a
// session writing markers by hand, insert them exactly the way everything else in this
// file does, instead of each inventing its own splice.
//
// An existing validation at the same place is REPLACED, not joined: two `ok` markers on
// one move would leave okStands choosing between them by accident, and the newer
// analysis is the one that should stand.
export function okEdits(text, queries){
  return markerEdits(text, queries, 'ok');
}

// The measurement's writer. Same splice, different marker kind — an `e` replaces an
// `e` and leaves any `ok` beside it alone, because the two are different claims about
// the move and a search must never overwrite a judgment.
export function evalEdits(text, queries){
  return markerEdits(text, queries, 'eval');
}

// THE ONE EXCEPTION TO "equal depth keeps what is written". An agreement
// in the older format says `=` and nothing else, so measuredKeys counts it as not yet
// measured and every run searches it again, to get the runner-up. The new result comes
// back at the SAME depth, and okStands alone would keep the old marker, so the runner-up
// would never land. So a marker that KNOWS its runner-up replaces one that does not, at
// exactly the depth already written (the same engine, or the same Stockfish version). Never a
// shallower search, never another engine: depth+1 still being kept is what says the gap
// is equality and nothing else.
function fillsRunnerUp(prev, q, kind){
  if(kind !== 'eval' || prev.altKnown || q.depth == null) return false;
  if(okStands(prev, q.engine, q.depth + 1)) return false;
  const next = parseTabMarkers(q.marker || '').find(x => x.kind === 'eval');
  return !!next?.altKnown;
}

// One splice for both, so a third marker kind cannot arrive with a fourth way of
// getting into a comment. `kind` is what an existing marker must be to be REPLACED
// rather than joined: two of the same kind on one move would leave okStands choosing
// between them by accident.
//
// A query that carries `engine` and `depth` is only applied where it BEATS what is
// already written — okStands, the same rule the reader uses. Without it a run at depth
// 20 silently overwrote a depth-26 marker, which is data loss in the one direction this
// whole feature exists to prevent. A query
// without those fields still replaces unconditionally, which is what a deliberate
// hand-written correction needs.
//
// Returns `kept` as well: the queries that were declined because the file already held
// something better. A caller that reports "3 written" must not count those.
//
// `replaceEqual`: a deliberate re-analysis — decks searched again by one
// engine on every core — replaces a marker of EXACTLY its own depth from
// the same Stockfish (or an older one), as the runner-up exception below does. Never a
// deeper marker, never a newer Stockfish's, never another engine's: depth+1 still being
// kept is what says the gap is equality and nothing else.
function markerEdits(text, queries, kind){
  const edits = [];
  let hits = 0, replaced = 0, kept = 0;
  // Which queries met their move at all: one met nowhere in any file is a
  // result that could not be saved, and the caller says so instead of dropping it.
  const found = new Set();
  walkAnnotated(text, (ev, run) => {
    const key = posKey(ev.fen);
    for(const [qi, q] of queries.entries()){
      if(q.fenKey !== key || q.san !== ev.san) continue;
      found.add(qi);
      const r = run();
      const prev = r.comments
        .map(c => ({ c, m: parseTabMarkers(c.inner).find(x => x.kind === kind) }))
        .find(x => x.m);
      if(prev){
        // `onlyMissing`: fill a place with no marker of this kind, never touch one.
        if(q.onlyMissing){ kept++; continue; }
        if(q.depth != null && okStands(prev.m, q.engine, q.depth)
           && !fillsRunnerUp(prev.m, q, kind)
           && !(q.replaceEqual && !okStands(prev.m, q.engine, q.depth + 1))){ kept++; continue; }
        edits.push({ start: prev.c.start + 1 + prev.m.start,
                     end: prev.c.start + 1 + prev.m.end, insert: q.marker });
        replaced++;
      } else {
        edits.push({ start: r.insertAt, end: r.insertAt, insert: ` { ${q.marker} }` });
        hits++;
      }
    }
  });
  return { edits, hits, replaced, kept, found };
}

// ---------------------------------------------------------------
// Replace — the destructive one
// ---------------------------------------------------------------
// At every place where `oldSan` is played from `fenKey`: the move becomes `newSan`,
// everything after it in its branch is DISCARDED — old continuation, its variations,
// its comments — and a marker records the judgment:
//
//   with contSans      — the chosen continuation is written in as well (patching a
//                        file from the line that won), and there is no stub.
//   without contSans   — the line now ends one move after the change. No [%tab stub] is
//                        written (bookmarks only on demand; a short line is found by a
//                        deck run's "Short lines" row). Stub markers in older files are
//                        read.
//
// No demotion to a variation, ever: if two places share a FEN the position is
// identical, so exactly one continuation can be right — a preserved "alternative"
// would be a preserved inconsistency.
//
// Returns { edits, places, discarded } — `discarded` counts the moves thrown away,
// which is what the confirm dialog must say out loud before any of this is applied.

export function replaceEdits(text, { fenKey, oldSan, newSan, marker, contSans }){
  const edits = [];
  const places = [];
  let discarded = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== oldSan) return;
    const r = run();
    const span = branchSpan(text, r.insertAt, ev.depth);
    discarded += span.moves;
    // SIDE LINES at this position sit right after the replaced move, inside the span this
    // edit rewrites, so a plain replacement would delete them silently. They are a
    // decision about the position, not part of the old move's line: they stay, beside the
    // new move. (Not one that IS the new move: that one becomes the main move.)
    const kept = variationBlocks(text, r.insertAt).blocks.filter(bl => {
      const fm = firstMoveIn(text, bl.start + 1, bl.end - 1);
      return fm && fm.san !== newSan && trailingRun(text, fm.end).comments
        .some(c => parseTabMarkers(c.inner).some(m => m.kind === 'side'));
    });
    for(const bl of kept) discarded -= movesIn(text.slice(bl.start, bl.end));
    // A side line's move replaced stays a side line: the [%tab side] mark sits in
    // the comments this edit rewrites, and without it the new move would turn into an undrilled
    // reference variation.
    const wasSide = r.comments.some(c => parseTabMarkers(c.inner).some(m => m.kind === 'side'));
    // No marker (an opponent's move replaced) and a continuation: no empty "{ }".
    const markers = [wasSide ? SIDE_MARKER : '', marker || ''].filter(Boolean).join(' ');
    let insert = markers ? `${newSan} { ${markers} }` : newSan;
    for(const bl of kept) insert += ' ' + text.slice(bl.start, bl.end);
    if(contSans?.length){
      const c = new Chess(ev.fen);
      try {
        c.move(newSan);
        const cont = formatContinuation(c.fen(), contSans);
        if(cont) insert += ' ' + cont;
      } catch { /* newSan should always play here; verify-after-write will judge */ }
    }
    // Keep "} )" / "} *" apart; with no comment, nothing is owed before a ')'.
    if(span.end < text.length && (markers || kept.length || text[span.end] !== ')')) insert += ' ';
    edits.push({ start: ev.start, end: span.end, insert });
    places.push({ line: formatLine(ev.line), inVariation: ev.depth > 0 });
  });
  return { edits, places, discarded };
}

// How many times each (position, move) is played in one file, keyed `${fenKey}|${san}`.
// The desktop's deck analysis uses it to tell a position whose every place already has a
// marker from one where a file added since the last run has a place without one.
export function moveCounts(text){
  const out = new Map();
  walkMoves(text, ev => {
    const id = `${posKey(ev.fen)}|${ev.san}`;
    out.set(id, (out.get(id) || 0) + 1);
    return undefined;
  });
  return out;
}

// ---------------------------------------------------------------
// Trimming: a long line ended, a rare line deleted
// ---------------------------------------------------------------
// Long lines are bookmarked so the user can decide where to CUT them, and
// Smart Trim's rare opponent moves can be deleted. Both write only on a tap, like every
// other writer here, and both report what they throw away.

// Everything after `san` (played from `fenKey`) in its branch goes; the move itself and
// its own comments stay, so the line now ENDS on it. The variations written right after it
// stay too: they are alternatives TO the move, not part of its line. The ones further on go:
// they were alternatives inside the part being cut.
// What a removal ending at `end` leaves before the next token: a space, but nothing
// before a ')' or at the end of the text.
const gapBefore = (text, end) => end >= text.length || text[end] === ')' ? '' : ' ';

// `end`: the cut is a decision, so the [%tab end] marker goes on the move too, unless
// one of its comments already carries it. Every Trim cut passes it; the MCP's cut_after may not.
export function cutAfterEdits(text, { fenKey, san, end = false }){
  const edits = [];
  let places = 0, discarded = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const r = run();
    const from = continueAt(text, r.insertAt);         // past the variations beside the move
    const span = branchSpan(text, from, ev.depth);
    if(!span.own) return;
    discarded += span.moves;
    places++;
    const mark = end && !hasEnd(r.comments) ? ` { ${END_MARKER} }` : '';
    const gap = gapBefore(text, span.end);
    if(from === r.insertAt) edits.push({ start: from, end: span.end, insert: mark + gap });
    else {
      if(mark) edits.push({ start: r.insertAt, end: r.insertAt, insert: mark });
      edits.push({ start: from, end: span.end, insert: gap });
    }
  });
  return { edits, places, discarded };
}

const hasEnd = comments => comments.some(c => parseTabMarkers(c.inner).some(m => m.kind === 'end'));

// "✓ The line ends here": the [%tab end] marker on every place where `san`, played from
// `fenKey`, is the last move of its branch. A place already marked counts in `already`; a place
// where the line goes on is left alone (the marker would be a lie there).
export function endMarkEdits(text, { fenKey, san }){
  const edits = [];
  let places = 0, already = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const r = run();
    if(branchSpan(text, r.insertAt, ev.depth).own > 0) return;
    if(hasEnd(r.comments)){ already++; return; }
    edits.push({ start: r.insertAt, end: r.insertAt, insert: ` { ${END_MARKER} }` });
    places++;
  });
  return { edits, places, already };
}

// The move itself AND its line. Where it opens a variation, the whole "( … )" goes. Where
// it is a main-line move with nothing written as an alternative to it, it goes from its
// move number to the end of the branch. A main-line move that HAS alternatives written
// after it is left alone and counted in `skipped`: deleting it would mean promoting one
// of them, and that is a decision, not a deletion: `alternatives` names those moves, and
// deletePromotingEdits below is the delete with that decision made.
export function deleteMoveEdits(text, { fenKey, san, variationsOnly = false }){
  const edits = [];
  const alternatives = [];
  let places = 0, discarded = 0, skipped = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const r = run();
    // Back over the move number ("12." / "12...") and blanks to what came before.
    let a = ev.start;
    while(a > 0 && /\s/.test(text[a - 1])) a--;
    let b = a;
    while(b > 0 && text[b - 1] === '.') b--;
    let c = b;
    while(c > 0 && text[c - 1] >= '0' && text[c - 1] <= '9') c--;
    const numStart = c < b && b < a ? c : ev.start;
    let p = numStart;
    while(p > 0 && /\s/.test(text[p - 1])) p--;
    const span = branchSpan(text, r.insertAt, ev.depth);
    if(ev.depth > 0 && text[p - 1] === '('){
      // The variation's ')' is where its branch ends.
      edits.push(deletionEdit(text, p - 1, Math.min(text.length, span.end + 1)));
    } else {
      if(variationsOnly) return;        // only where it opens a variation
      let q = r.insertAt;
      while(q < text.length && /\s/.test(text[q])) q++;
      if(text[q] === '('){
        skipped++;
        for(const bl of variationBlocks(text, r.insertAt).blocks){
          const alt = firstMoveIn(text, bl.start + 1, bl.end - 1)?.san;
          if(alt && !alternatives.includes(alt)) alternatives.push(alt);
        }
        return;
      }
      edits.push({ start: p, end: span.end, insert: gapBefore(text, span.end) });
    }
    places++;
    discarded += 1 + span.moves;
  });
  return { edits, places, discarded, skipped, alternatives };
}

// The delete of a main-line move that has alternatives written after it:
// `promote` — one of those alternatives — becomes the main line where `san`
// was it, and `san` then goes with its line like any variation. Promoting first and then
// deleting reuses the two writes that are already tested, instead of a third splice.
// One edit for the whole text, since the second step works on the first one's result.
export function deletePromotingEdits(text, { fenKey, san, promote }){
  const p = promoteEdits(text, { fenKey, san: promote, from: san });
  const promoted = p.edits.length ? applyEdits(text, p.edits) : text;
  const d = deleteMoveEdits(promoted, { fenKey, san });
  if(!d.edits.length) return { ...d, edits: [], promoted: 0 };
  return { ...d, edits: [{ start: 0, end: text.length, insert: applyEdits(promoted, d.edits) }],
           promoted: p.places };
}

// ---------------------------------------------------------------
// Where a line simply stops
// ---------------------------------------------------------------
// Every place `san` is played from `fenKey` with nothing after it in its branch — a line
// that ends there, marker or not. extendStubEdits below fills
// exactly these places: that function never needed a [%tab stub] to be present, only an
// empty branch, so a line that ended without one is the same job.
export function lineEndsAt(text, { fenKey, san }){
  const places = [];
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const r = run();
    if(branchSpan(text, r.insertAt, ev.depth).own > 0) return;
    places.push({ fen: ev.fen, line: formatLine(ev.line), inVariation: ev.depth > 0 });
  });
  return places;
}

// Every line's last move in one walk, and the positions some move is played from, so that a
// line stopping where another file carries on (a transposition) can be told apart.
export function lineEnds(text){
  const ends = [], playedFrom = new Set();
  walkMoves(text, ev => { playedFrom.add(posKey(ev.fen)); return undefined; }, (ev, fenAfter) => {
    const run = trailingRun(text, ev.end);
    if(branchSpan(text, run.insertAt, ev.depth).own > 0) return;
    ends.push({ fenKey: posKey(ev.fen), fen: ev.fen, san: ev.san, fenAfter, keyAfter: posKey(fenAfter),
                ended: hasEnd(run.comments || []),
                sans: [...ev.line, ev.san], line: formatLine(ev.line), inVariation: ev.depth > 0 });
  });
  return { ends, playedFrom };
}

// ---------------------------------------------------------------
// Extend — fill a stub in
// ---------------------------------------------------------------
// At every place where `san` is played from `fenKey` and nothing follows it in its
// branch: write the continuation and take the [%tab stub] marker down. A place that
// already has a continuation is left alone — extending is for stubs, and a line that
// grew back by hand has already been extended.

export function extendStubEdits(text, { fenKey, san, contSans }){
  const edits = [];
  let hits = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const r = run();
    if(branchSpan(text, r.insertAt, ev.depth).own > 0) return;   // not a stub
    const c = new Chess(ev.fen);
    try { c.move(ev.san); } catch { return; }
    const cont = formatContinuation(c.fen(), contSans);
    if(!cont) return;
    for(const cm of r.comments)
      for(const m of parseTabMarkers(cm.inner))
        if(m.kind === 'stub' || m.kind === 'end'){       // the line goes on: neither holds now
          const marks = parseTabMarkers(cm.inner);
          const rest = cm.inner.slice(0, m.start) + cm.inner.slice(m.end);
          if(!rest.trim() && marks.length === 1)
            edits.push(deletionEdit(text, cm.start, cm.end));
          else
            edits.push(deletionEdit(text, cm.start + 1 + m.start, cm.start + 1 + m.end));
        }
    const at = continueAt(text, r.insertAt);
    edits.push({ start: at, end: at, insert: ' ' + cont });
    hits++;
  });
  return { edits, hits };
}

// Just the stub marker taken down, for a line that was extended by hand and still
// carries it. Same walk shape as removeOmitEdits, different marker.
export function clearStubEdits(text, { fenKey, san }){
  const edits = [];
  let hits = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    for(const cm of run().comments){
      const marks = parseTabMarkers(cm.inner);
      const stubs = marks.filter(m => m.kind === 'stub');
      if(!stubs.length) continue;
      hits += stubs.length;
      let rest = cm.inner;
      for(const m of [...stubs].reverse()) rest = rest.slice(0, m.start) + rest.slice(m.end);
      if(!rest.trim() && marks.length === stubs.length)
        edits.push(deletionEdit(text, cm.start, cm.end));
      else
        for(const m of stubs)
          edits.push(deletionEdit(text, cm.start + 1 + m.start, cm.start + 1 + m.end));
    }
  });
  return { edits, hits };
}

// ---------------------------------------------------------------
// Collection — what the file already says
// ---------------------------------------------------------------
// One pass reports every [%tab] marker with the position it belongs to. Read from
// the ORIGINAL text on purpose: the deck parser's normalizePgn/dropDanglingComments
// can delete comments it cannot place, and a marker eaten there would be invisible —
// a decision silently unmade.
//
//   omits: [{ fenKey, fen, hisSan, rejSan, eval, depth, line, inVariation }]
//   stubs: [{ fenKey, fen, san, line, inVariation, extended }]
//
// `extended` on a stub means moves NOW follow it — the line was filled in by hand
// and the marker is ready to come down.

export function collectTab(text){
  const omits = [], stubs = [], oks = [], evals = [];
  walkAnnotated(text, (ev, run) => {
    const r = run();
    let seen = null;
    for(const c of r.comments)
      for(const m of parseTabMarkers(c.inner)){
        seen = seen || {
          fenKey: posKey(ev.fen), fen: ev.fen,
          line: formatLine(ev.line), inVariation: ev.depth > 0
        };
        if(m.kind === 'omit')
          omits.push({ ...seen, hisSan: ev.san, rejSan: m.san, eval: m.eval, depth: m.depth });
        else if(m.kind === 'ok')
          oks.push({ ...seen, san: ev.san, eval: m.eval, depth: m.depth, engine: m.engine });
        else if(m.kind === 'eval')
          evals.push({ ...seen, san: ev.san, eval: m.eval, depth: m.depth, engine: m.engine,
                       bestSan: m.bestSan, bestEval: m.bestEval, bestKnown: m.bestKnown,
                       altSan: m.altSan, altEval: m.altEval, altKnown: m.altKnown });
        // Named, never `else`: a bare else would turn ANY other marker kind into a
        // STUB, and fill the home screen with phantom unfinished lines. A new
        // kind must be added here explicitly or it is not collected at all, which is the
        // failure that shows up as a missing feature rather than as invented data.
        else if(m.kind === 'stub')
          stubs.push({ ...seen, san: ev.san,
                       extended: branchSpan(text, r.insertAt, ev.depth).own > 0 });
      }
  });
  return { omits, stubs, oks, evals };
}

// Comments for the drill to show. A comment annotates the position AFTER its move
// (standard PGN reading), so for a card position P two kinds matter:
//
//   reach — a comment on the move that PRODUCES P: what to know when P is on the
//           board ("Plan de R.: Cc6, Ad6 y enroque largo").
//   plan  — a comment on the user's own move FROM P: the point of the answer.
//
// Both are shown WITH the feedback, never before the answer — a comment would give
// the card away, same logic as the engine bar being absent until a move is played.
// `targets` is a Set of position keys (the deck's cards); everything else is skipped.
// `anchor` is the position the comment's move was played FROM — with `san`, the pair
// that commentEdits needs to find it again. For a 'plan' comment that is the card
// itself; for a 'reach' comment it is one move earlier, which is why the card key
// alone could never have been enough to edit one.
export function collectComments(text, targets){
  const out = [];
  walkMoves(text, () => undefined, (ev, fenAfter) => {
    const { comments } = trailingRun(text, ev.end);
    if(!comments.length) return;
    const beforeKey = posKey(ev.fen), afterKey = posKey(fenAfter);
    for(const c of comments){
      const prose = stripMachinery(c.inner);
      if(!prose) continue;
      const at = { anchor: beforeKey, san: ev.san, text: prose };
      if(targets.has(afterKey))  out.push({ key: afterKey,  kind: 'reach', ...at });
      if(targets.has(beforeKey)) out.push({ key: beforeKey, kind: 'plan',  ...at });
    }
  });
  return out;
}

// The moves that follow (fenKey, san) in this file — the continuation a winning line
// donates when a disagreeing place is patched. First occurrence wins; the same-depth
// prefix test keeps nested variations and sibling branches out of it.
export function continuationAfter(text, fenKey, san){
  let hit = null;
  const cont = [];
  walkMoves(text, ev => {
    if(hit){
      if(ev.depth < hit.depth) return true;               // branch closed: done
      if(ev.depth === hit.depth
         && ev.line.length >= hit.prefix.length
         && hit.prefix.every((s, i) => ev.line[i] === s))
        cont.push(ev.san);
      return undefined;
    }
    if(posKey(ev.fen) === fenKey && ev.san === san){
      hit = { depth: ev.depth, prefix: [...ev.line, san] };
    }
    return undefined;
  });
  return cont;
}

// ---------------------------------------------------------------
// Adding a line anywhere, promoting a variation (for the MCP server)
// ---------------------------------------------------------------
// The MCP server must be able to do everything the UI can. These two let an assistant
// add a line at ANY position (not only out of a stub, as extendStubEdits does), and make a variation the main line. Both are pure
// splices like everything above, and both go through the same verify-after-write.

// The "( … )" blocks that start at `from` (after blanks), in order. A block's end is just
// past its ')'. Comments and ';' lines inside are skipped, so a ')' in a note never counts.
// How many moves a stretch of movetext plays (comments, numbers, NAGs and parentheses aside).
function movesIn(t){
  return t.replace(/\{[^}]*\}/g, ' ').replace(/[()]/g, ' ').split(/\s+/)
    .filter(w => w && !/^\d+\.*$/.test(w) && !/^\$\d+$/.test(w)).length;
}

// Where a line's next move goes: after ALL the variations beside its last move, and what follows
// them. A comment can stand between two variations, so it looks again after each run.
function continueAt(text, from){
  for(let at = from;;){
    const { blocks, after } = variationBlocks(text, at);
    if(!blocks.length) return at;
    at = trailingRun(text, after).insertAt;
  }
}

/** The edited files that no longer play a move of their own: every move left in them is in
 *  another file that STAYS. A file already on its way out never counts as that other file, or
 *  two files with the same moves would take each other out. The shortest goes first, so the
 *  one that stays is the one with more in it. `edited`: Map path -> new text. */
export function redundantFiles(sources, edited){
  const out = [];
  const left = new Map((sources || []).map(s => [s.path, moveCounts(edited.get(s.path) ?? s.text)]));
  const paths = [...edited.keys()].sort((a, b) => edited.get(a).length - edited.get(b).length);
  for(const path of paths){
    const mine = [...(left.get(path) || moveCounts(edited.get(path))).keys()];
    if(mine.every(id => [...left].some(([p, m]) => p !== path && m.has(id)))){
      out.push(path);
      left.delete(path);
    }
  }
  return out;
}

function variationBlocks(text, from){
  const n = text.length;
  const blocks = [];
  let i = from;
  for(;;){
    let s = i;
    while(s < n && /\s/.test(text[s])) s++;
    if(text[s] !== '(') return { blocks, after: i };
    let depth = 0, j = s;
    for(; j < n; j++){
      const c = text[j];
      if(c === '{'){ const e = text.indexOf('}', j); j = e === -1 ? n : e; continue; }
      if(c === ';'){ const e = text.indexOf('\n', j); j = e === -1 ? n : e; continue; }
      if(c === '(') depth++;
      else if(c === ')' && --depth === 0) break;
    }
    if(j >= n) return { blocks, after: i };       // unbalanced: leave it alone
    blocks.push({ start: s, end: j + 1 });
    i = j + 1;
  }
}

// The first move token inside [from, to): its range and SAN. Numbers, NAGs and comments
// before it are skipped.
function firstMoveIn(text, from, to){
  let i = from;
  while(i < to){
    const c = text[i];
    if(/\s/.test(c) || c === '(' ){ i++; continue; }
    if(c === '{'){ const e = text.indexOf('}', i); i = e === -1 ? to : e + 1; continue; }
    if(c === '$'){ i++; while(i < to && /\d/.test(text[i])) i++; continue; }
    if(/\d/.test(c)){ i += /^\d+\.*/.exec(text.slice(i))[0].length; continue; }
    let j = i;
    while(j < to && !' \t\n\r(){};$'.includes(text[j])) j++;
    return { start: i, end: j, san: text.slice(i, j).replace(/[!?]+$/, '') };
  }
  return null;
}

// "12." or "12..." for the move about to be played from `fen`.
const numberFor = fen => {
  const c = new Chess(fen);
  return c.moveNumber() + (c.turn() === 'w' ? '.' : '...');
};

// Add `sans`, played from `fenKey`, to this file — at ONE place, since the same branch
// written twice into one file would only be a duplicate. Moves the file already has are
// followed first (a line that shares its first moves with one already written grows out of
// it); the rest is written either as a VARIATION beside the move the file plays where the
// line leaves it, or, where the file's line simply ends there, as its CONTINUATION (a stub
// marker there comes down, as extendStubEdits does). The shallowest place wins: the main
// line before a variation.
//
// Returns { edits, followed, added, at, siblings, fen, line } — `followed` the moves that
// were already there, `added` the ones written, `at` 'variation' | 'continuation' | null
// (nothing to add, or the position is not in this file), `siblings` the moves the file
// already plays where the new branch starts, `fen` that position.
export function addLineEdits(text, { fenKey, sans }){
  const from = new Map();         // posKey -> [{ ev, run }] moves played from it
  const ends = new Map();         // posKey -> [{ ev, run }] lines that END there
  walkMoves(text, ev => {
    const k = posKey(ev.fen);
    if(!from.has(k)) from.set(k, []);
    from.get(k).push({ ev, run: trailingRun(text, ev.end) });
    return undefined;
  }, (ev, fenAfter) => {
    const run = trailingRun(text, ev.end);
    if(branchSpan(text, run.insertAt, ev.depth).own > 0) return;
    const k = posKey(fenAfter);
    if(!ends.has(k)) ends.set(k, []);
    ends.get(k).push({ ev, run, fenAfter });
  });

  // Follow what is already written.
  let key = fenKey, fen = null, i = 0;
  const followed = [];
  for(; i < sans.length; i++){
    const here = from.get(key);
    const hit = here?.find(p => p.ev.san === sans[i]);
    if(!hit) break;
    const c = new Chess(hit.ev.fen);
    c.move(sans[i]);
    followed.push(sans[i]);
    key = posKey(c.fen());
    fen = c.fen();
  }
  const rest = sans.slice(i);
  const places = from.get(key) || [];
  const stops = ends.get(key) || [];
  fen = places[0]?.ev.fen || stops[0]?.fenAfter || fen;
  const siblings = [...new Set(places.map(p => p.ev.san))];
  const none = { edits: [], followed, added: [], at: null, siblings, fen, line: null };
  if(!rest.length || (!places.length && !stops.length)) return none;

  if(places.length){
    // Beside the move the file plays, after its annotations and its other variations.
    const p = [...places].sort((a, b) => a.ev.depth - b.ev.depth || a.ev.start - b.ev.start)[0];
    const cont = formatContinuation(p.ev.fen, rest);
    if(!cont) return none;
    const at = variationBlocks(text, p.run.insertAt).after;
    return { edits: [{ start: at, end: at, insert: ` (${cont})` }], followed, added: rest,
             at: 'variation', siblings, fen: p.ev.fen, line: formatLine(p.ev.line) };
  }
  const s = [...stops].sort((a, b) => a.ev.depth - b.ev.depth || a.ev.start - b.ev.start)[0];
  const cont = formatContinuation(s.fenAfter, rest);
  if(!cont) return none;
  const edits = [];
  for(const cm of s.run.comments){
    const marks = parseTabMarkers(cm.inner);
    const stubs = marks.filter(m => m.kind === 'stub');
    if(!stubs.length) continue;
    let left = cm.inner;
    for(const m of [...stubs].reverse()) left = left.slice(0, m.start) + left.slice(m.end);
    if(!left.trim() && marks.length === stubs.length) edits.push(deletionEdit(text, cm.start, cm.end));
    else for(const m of stubs) edits.push(deletionEdit(text, cm.start + 1 + m.start, cm.start + 1 + m.end));
  }
  const at = continueAt(text, s.run.insertAt);
  edits.push({ start: at, end: at, insert: ' ' + cont });
  return { edits, followed, added: rest, at: 'continuation', siblings: [], fen: s.fenAfter,
           line: formatLine([...s.ev.line, s.ev.san]) };
}

// Make the variation that starts with `san` (played from `fenKey`) the main line there, at
// every place in the file where it is written as an alternative to another move. The move
// it replaces, with everything after it, becomes the first variation; the other variations
// keep their order after it. Nothing is lost: every move and comment is moved, not dropped.
//
// With `from`, only where `from` is the main move it replaces.
//
// Returns { edits, places, demoted } — `demoted` the moves that stopped being the main line.
export function promoteEdits(text, { fenKey, san, from = null }){
  const edits = [];
  const demoted = [];
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san === san || (from && ev.san !== from)) return;
    const r = run();
    const { blocks, after } = variationBlocks(text, r.insertAt);
    const k = blocks.findIndex(b => firstMoveIn(text, b.start + 1, b.end - 1)?.san === san);
    if(k < 0) return;
    const target = blocks[k];
    const restEnd = branchSpan(text, r.insertAt, ev.depth).end;

    // The main move's own number, if it has one ("12." / "12..."), goes with it.
    let a = ev.start;
    while(a > 0 && /\s/.test(text[a - 1])) a--;
    let b = a;
    while(b > 0 && text[b - 1] === '.') b--;
    let c = b;
    while(c > 0 && /\d/.test(text[c - 1])) c--;
    const start = c < b && b < a && b < ev.start ? c : ev.start;

    const num = numberFor(ev.fen);
    const oldRest = text.slice(after, restEnd).trim();
    const demotedText = `(${num}${text.slice(ev.start, r.insertAt).trim()}${oldRest ? ' ' + oldRest : ''})`;

    // The variation's first move and its annotations, then any alternatives written to it,
    // then the rest of it.
    const inner0 = target.start + 1, inner1 = target.end - 1;
    const first = firstMoveIn(text, inner0, inner1);
    const fr = trailingRun(text, first.end);
    const firstEnd = Math.min(fr.insertAt, inner1);
    const sub = variationBlocks(text, firstEnd);
    const subEnd = Math.min(sub.after, inner1);
    let tail = text.slice(subEnd, inner1).trim();
    const after1 = new Chess(ev.fen);
    after1.move(san);
    // After variations, a Black move needs its number again ("13...c5").
    if(tail && after1.turn() === 'b' && !/^\d/.test(tail)) tail = `${after1.moveNumber()}...${tail}`;

    const others = blocks.filter((_, i) => i !== k).map(bl => text.slice(bl.start, bl.end));
    const subs = sub.blocks.map(bl => text.slice(bl.start, bl.end));
    const parts = [num + text.slice(first.start, firstEnd).trim(), demotedText, ...others, ...subs];
    if(tail) parts.push(tail);
    let insert = parts.join(' ');
    if(restEnd < text.length && text[restEnd] !== ')') insert += ' ';
    edits.push({ start, end: restEnd, insert });
    demoted.push(ev.san);
  });
  return { edits, places: edits.length, demoted: [...new Set(demoted)] };
}

// ---------------------------------------------------------------
// Side lines: a second move at the user's own turn
// ---------------------------------------------------------------

// Does the move at `ev` open a variation — "( 12.Be3 …" — rather than continue a line?
function opensVariation(text, ev){
  if(ev.depth === 0) return false;
  let a = ev.start;
  while(a > 0 && /\s/.test(text[a - 1])) a--;
  while(a > 0 && text[a - 1] === '.') a--;
  while(a > 0 && /\d/.test(text[a - 1])) a--;
  while(a > 0 && /\s/.test(text[a - 1])) a--;
  return text[a - 1] === '(';
}

// Mark `san` (played from `fenKey`) as a side line wherever it opens a variation and is not
// marked yet. Returns { edits, hits }.
export function sideMarkEdits(text, { fenKey, san }){
  const edits = [];
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san || !opensVariation(text, ev)) return;
    const r = run();
    if(r.comments.some(c => parseTabMarkers(c.inner).some(m => m.kind === 'side'))) return;
    edits.push({ start: r.insertAt, end: r.insertAt, insert: ` { ${SIDE_MARKER} }` });
  });
  return { edits, hits: edits.length };
}

// Take the side marker off `san` at `fenKey`, everywhere. A comment left empty goes too.
export function removeSideEdits(text, { fenKey, san }){
  const edits = [];
  let hits = 0;
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    for(const c of run().comments){
      const marks = parseTabMarkers(c.inner);
      const mine = marks.filter(m => m.kind === 'side');
      if(!mine.length) continue;
      hits += mine.length;
      let rest = c.inner;
      for(const m of [...mine].reverse()) rest = rest.slice(0, m.start) + rest.slice(m.end);
      if(!rest.trim() && marks.length === mine.length) edits.push(deletionEdit(text, c.start, c.end));
      else for(const m of mine) edits.push(deletionEdit(text, c.start + 1 + m.start, c.start + 1 + m.end));
    }
  });
  return { edits, hits };
}

export const SIDE_ACTIONS = ['drop', 'keep', 'promote-drop', 'promote-keep'];

// One decision about a side line, on one file's text, as a new text (several passes, each
// on the text the last produced). `main` is the move the file plays at `fenKey`, `side` the
// variation's first move:
//   drop          the side variation goes, whole
//   keep          it stays, marked [%tab side] — drilled beside the main move
//   promote-drop  it becomes the main line; the old main line goes
//   promote-keep  it becomes the main line; the old one stays as a side line
// Returns { text, changed }.
/** A file that plays `side` here keeps it as a side line, with `main` and `cont` beside it as
 *  the main line. `main` already in the file is only moved up. */
export function keepBothText(text, { fenKey, main, side, cont = [] }){
  const r = addLineEdits(text, { fenKey, sans: [main, ...cont] });
  const t = r.at ? applyEdits(text, r.edits) : text;
  return sideLineText(t, { fenKey, main: side, side: main, how: 'promote-keep' }).text;
}

// A "?" on a move means it is never drilled (repertoire.js, DUBIOUS), so a move the user keeps
// has to lose it: `6...g6 $2` kept as a side line, or made the main line, was left out of the
// deck and looked as if the write had done nothing.
export function clearDubiousEdits(text, { fenKey, san }){
  const edits = [];
  walkAnnotated(text, (ev, run) => {
    if(posKey(ev.fen) !== fenKey || ev.san !== san) return;
    const glyph = /[?!]+$/.exec(text.slice(ev.start, ev.end));
    if(glyph && glyph[0].includes('?')) edits.push({ start: ev.end - glyph[0].length, end: ev.end, insert: '' });
    const r = run();
    let from = ev.end;
    for(const gap of [...r.comments.map(c => [from, c.start, (from = c.end)]), [from, r.insertAt]]){
      const re = /\s*\$(?:2|4|6|9)(?!\d)/g, part = text.slice(gap[0], gap[1]);
      for(let m; (m = re.exec(part));)
        edits.push({ start: gap[0] + m.index, end: gap[0] + m.index + m[0].length, insert: '' });
    }
  });
  return { edits };
}

export function sideLineText(text, { fenKey, main, side, how }){
  if(!SIDE_ACTIONS.includes(how)) throw new Error('unknown side-line action: ' + how);
  const step = (t, r) => r.edits.length ? applyEdits(t, r.edits) : t;
  let t = text;
  if(how === 'drop') t = step(t, deleteMoveEdits(t, { fenKey, san: side, variationsOnly: true }));
  else if(how === 'keep'){
    t = step(t, clearDubiousEdits(t, { fenKey, san: side }));
    t = step(t, sideMarkEdits(t, { fenKey, san: side }));
  } else {
    t = step(t, clearDubiousEdits(t, { fenKey, san: side }));
    t = step(t, promoteEdits(t, { fenKey, san: side }));
    t = step(t, removeSideEdits(t, { fenKey, san: side }));
    if(how === 'promote-drop') t = step(t, deleteMoveEdits(t, { fenKey, san: main, variationsOnly: true }));
    else {
      t = step(t, clearDubiousEdits(t, { fenKey, san: main }));
      t = step(t, sideMarkEdits(t, { fenKey, san: main }));
    }
  }
  return { text: t, changed: t !== text };
}
