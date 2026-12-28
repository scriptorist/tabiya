// Desktop only: what an AI assistant can ask of Tabiya over MCP, answered in the app from
// the same data the screens draw from — plus the Settings switch that allows it, and the
// pill that shows when an assistant is working.
//
// The transport is electron/mcp-bridge.js (the app's loopback listener) and
// electron/mcp-shim.js (the stdio launcher an assistant's client runs). This file only
// answers: a tool name and its arguments in, a JSON-able result out.
//
// Read and write tools; the assistant can also start the app. Every write goes through the
// app's own write path.
//
// THE SERVER IS DISABLED BY DEFAULT, and enabling it shows a warning. Settings → "MCP server":
// Disable / Enable (read only) / Enable (read/write). Tabiya can honestly say nothing leaves
// the computer until the user connects an assistant; the warning names what Tabiya itself does (hands the repertoire to the
// assistant) and not where it goes next, which it cannot know: a local model keeps it on
// this computer, a cloud provider does not.
import { Chess } from 'chess.js';
import * as store from '../src/store.js';
import * as S from '../src/stats.js';
import * as PW from '../src/pgnwrite.js';
import * as BM from '../src/bookmarks.js';
import * as E from '../src/engine.js';
import { buildTree, pathTo, ROOT_KEY } from '../src/tree.js';
import { posKey } from '../src/repertoire.js';
import { walkMoves, formatLine } from '../src/pgnlocate.js';
import { analysisApi } from './analyze.js';
import { queueBookmarks } from './prepared.js';
import './mcp.css';

const COLOR = { w: 'White', b: 'Black' };

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if(cls) n.className = cls;
  if(text !== undefined) n.textContent = text;
  return n;
};

// ------------------------------------------------------------------ arguments

class UserError extends Error {}

async function resolveDeck(name, decks = null){
  decks = decks || await store.listDecks();
  if(!name) throw new UserError('Name a deck — see list_decks.');
  const exact = decks.find(d => d.id === name);
  if(exact) return exact;
  const words = String(name).trim().split(/\s+/);
  const tail = words[words.length - 1].toLowerCase();
  const color = { w: 'w', white: 'w', b: 'b', black: 'b' }[tail];
  const opening = (color ? words.slice(0, -1) : words).join(' ').toLowerCase();
  const hits = decks.filter(d => d.opening.toLowerCase() === opening && (!color || d.color === color));
  if(hits.length === 1) return hits[0];
  if(hits.length > 1)
    throw new UserError(`"${name}" is both a White and a Black deck — add the color, or use the id ` +
                        `(${hits.map(d => d.id).join(', ')}).`);
  throw new UserError(`No deck called "${name}". Decks: ${decks.map(d => d.id).join(', ')}.`);
}

/** SAN moves from the start ("1.e4 e6 2.d4") → chess.js's own SAN, as the trees store them. */
function sansFrom(moves){
  const chess = new Chess();
  const tokens = String(moves || '').replace(/\{[^}]*\}/g, ' ').split(/\s+/)
    .map(t => t.replace(/^\d+\.(\.\.)?/, '')).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
  return tokens.map((san, i) => {
    try { return chess.move(san).san; }
    catch { throw new UserError(`"${san}" is not a legal move after ${tokens.slice(0, i).join(' ') || 'the start'}.`); }
  });
}

/** A FEN, or SAN moves from the start position → the position, validated by chess.js. */
function positionFrom({ fen, moves }, { startIfNone = false } = {}){
  if(fen){
    try { return new Chess(fen).fen(); }
    catch(e){ throw new UserError('That FEN is not a legal position: ' + e.message); }
  }
  if(moves == null){
    if(startIfNone) return new Chess().fen();
    throw new UserError('Give a FEN or the moves that reach the position.');
  }
  const chess = new Chess();
  const tokens = String(moves)
    .replace(/\{[^}]*\}/g, ' ')
    .split(/\s+/)
    .map(t => t.replace(/^\d+\.(\.\.)?/, ''))
    .filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
  for(const san of tokens){
    try { chess.move(san); }
    catch { throw new UserError(`"${san}" is not a legal move after ${tokens.slice(0, tokens.indexOf(san)).join(' ') || 'the start'}.`); }
  }
  return chess.fen();
}

const fileLabel = path => (path.split('/').pop() || path).replace(/\.pgn$/i, '');

// ------------------------------------------------------------------ the read tools

async function listDecks(){
  const decks = await store.listDecks();
  const now = Date.now();
  const sync = await store.getSync();
  const rows = [];
  const archived = new Set(W.archived());
  for(const d of decks){
    const progress = await store.getProgress(d.id);
    const hist = await store.getHistory(d.id);
    const b = S.deckBreakdown(d, progress, now);
    const acc = S.accuracy(hist?.days || {}, now, 30);
    rows.push({
      id: d.id, opening: d.opening, color: COLOR[d.color],
      files: (d.sources || []).map(s => s.path),
      positions: b.total, lines: d.lines?.length ?? 0,
      mastered: b.mastered, learned: b.learned, seen: b.seenOnly, new: b.new, dueNow: b.due,
      accuracy30d: acc.pct === null ? null : `${acc.pct}% of ${acc.n}`,
      problems: (d.problems || []).length || undefined,
      archived: archived.has(d.id) || undefined
    });
  }
  rows.sort((a, b) => a.color.localeCompare(b.color) || a.opening.localeCompare(b.opening));
  return { folder: sync?.ref?.name || null, engine: E.hasEngine() ? E.engineId() : null, decks: rows };
}

async function getDeck({ deck, file }){
  const d = await resolveDeck(deck);
  let sources = d.sources || [];
  if(file){
    const want = String(file).toLowerCase();
    sources = sources.filter(s => s.path.toLowerCase() === want
                               || fileLabel(s.path).toLowerCase() === want.replace(/\.pgn$/, ''));
    if(!sources.length)
      throw new UserError(`No file "${file}" in ${d.id}. Files: ${d.sources.map(s => s.path).join(', ')}.`);
  }
  return {
    id: d.id, opening: d.opening, color: COLOR[d.color],
    files: sources.map(s => ({ path: s.path, pgn: s.text })),
    problems: (d.problems || []).map(([path, san, why]) => ({ path, san, why }))
  };
}

async function findPosition(args){
  const fen = positionFrom(args);
  const key = posKey(fen);
  const decks = await store.listDecks();
  const found = [];
  for(const d of decks){
    const t = buildTree(d.sources || [], d.color);
    const n = t.nodes.get(key);
    if(!n) continue;
    const route = pathTo(t.nodes, ROOT_KEY, key) || [];
    // The tree labels files by basename ("7. a4"), which is ambiguous in a nested deck;
    // an assistant has to be able to pass the name straight to get_deck, so give paths.
    const paths = labels => [...labels].flatMap(l =>
      (d.sources || []).filter(s => fileLabel(s.path) === l).map(s => s.path));
    found.push({
      deck: d.id,
      toMove: n.turn !== d.color ? 'the opponent'
        : n.moves.size ? 'the user (a drilled position)' : 'the user (no move of theirs written here: not drilled)',
      moves: [...n.moves.values()].map(m => ({ san: m.san, files: paths(m.files) })),
      files: paths(n.files),
      reachedBy: formatSans(route.map(r => r.san))
    });
  }
  // The tree walks what Tabiya DRILLS: a variation at the user's own move is a reference
  // line and is skipped (tree.js). Walking only that would answer "no deck" for a position a
  // file does hold (reached through a reference line, e.g. 11.Be3 beside the drilled
  // 11.f4). So every file is walked whole as well, and what only a
  // reference line reaches is reported apart — present in the file, not drilled.
  const referenceLines = [];
  for(const d of decks){
    if(found.some(f => f.deck === d.id)) continue;
    const hits = [];
    for(const src of d.sources || []){
      let hit = null;
      walkMoves(src.text, () => undefined, (ev, fenAfter) => {
        if(!hit && posKey(fenAfter) === key) hit = formatLine([...ev.line, ev.san]);
      });
      if(hit) hits.push({ file: src.path, reachedBy: hit });
    }
    if(hits.length) referenceLines.push({ deck: d.id, places: hits,
      note: 'Only inside a variation at the user\'s own move (a reference line): it is in the ' +
            'file, but Tabiya does not drill it. promote_variation makes it the repertoire\'s line.' });
  }
  return { fen, found, referenceLines: referenceLines.length ? referenceLines : undefined,
           note: found.length || referenceLines.length ? undefined : 'No deck reaches this position.' };
}

function formatSans(sans){
  const out = [];
  sans.forEach((san, i) => out.push((i % 2 === 0 ? `${i / 2 + 1}.` : '') + san));
  return out.join(' ');
}

async function learningState({ deck, filter = 'missed', limit = 50 }){
  // Every deck = every deck in use (an archived one is not drilled); name one to see it.
  const archived = new Set(W.archived());
  const decks = deck ? [await resolveDeck(deck)] : (await store.listDecks()).filter(d => !archived.has(d.id));
  const now = Date.now();
  let rows = [];
  for(const d of decks){
    const progress = await store.getProgress(d.id);
    for(const c of d.cards){
      const p = progress[c.key];
      const state = S.cardState(p);
      if(filter === 'new' && state !== 'new') continue;
      if(filter === 'due' && (!p || !S.isDue(p, now))) continue;
      if(filter === 'missed' && !(p?.lapses > 0)) continue;
      rows.push({
        deck: d.id, fen: c.fen,
        expected: c.expected.map(e => e.san), files: c.tags,
        state, reviews: p?.reps ?? 0, lapses: p?.lapses ?? 0,
        due: p?.due ?? null, lastReview: p?.last_review ?? null,
        stabilityDays: p ? Math.round((p.stability || 0) * 10) / 10 : null
      });
    }
  }
  if(filter === 'missed') rows.sort((a, b) => b.lapses - a.lapses || a.stabilityDays - b.stabilityDays);
  if(filter === 'due') rows.sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const total = rows.length;
  rows = rows.slice(0, limit);
  return { filter, total, shown: rows.length, positions: rows };
}

async function listBookmarks({ deck }){
  let list = await store.getBookmarks();
  if(deck){ const d = await resolveDeck(deck); list = list.filter(b => b.deckId === d.id); }
  return { total: list.length, bookmarks: list };
}

// Settings › Boards › Under the board. Rule: every setting is reachable over MCP.
// engineLines: the Stockfish section's lines shown or folded (engine-fold.js).
// learnMode: the order new moves come in, one for every deck (Settings › Training).
// engineOn: Stockfish following the board on the Analyze and Trim screens (engine-fold.js).
async function drillOptions({ boardLink, sounds, engineLines, engineOn, learnMode }){
  const patch = {};
  if(boardLink !== undefined){
    if(!['fen', 'lichess'].includes(boardLink)) throw new UserError('boardLink is "fen" or "lichess".');
    patch.boardLink = boardLink;
  }
  if(sounds !== undefined){
    if(typeof sounds !== 'boolean') throw new UserError('sounds is true or false.');
    patch.sounds = sounds;
  }
  if(engineLines !== undefined){
    if(typeof engineLines !== 'boolean') throw new UserError('engineLines is true or false.');
    patch.engineLines = engineLines;
  }
  if(engineOn !== undefined){
    if(typeof engineOn !== 'boolean') throw new UserError('engineOn is true or false.');
    patch.engineOn = engineOn;
  }
  if(learnMode !== undefined){
    if(!['progressive', 'random', 'line'].includes(learnMode))
      throw new UserError('learnMode is "progressive", "random" or "line".');
    patch.learnMode = learnMode;
  }
  if(Object.keys(patch).length) await APP.saveSetting(patch);
  const lm = APP.getSetting('learnMode');
  return { done: Object.keys(patch).length ? 'saved' : 'read',
           learnMode: ['progressive', 'random', 'line'].includes(lm) ? lm
             : APP.getSetting('lineMode') === true ? 'line' : 'progressive',
           boardLink: APP.getSetting('boardLink') || 'fen',
           sounds: APP.getSetting('sounds') !== false,
           engineLines: APP.getSetting('engineLines') !== false,
           engineOn: APP.getSetting('engineOn') !== false };
}

async function evaluate(args){
  if(!E.hasEngine())
    throw new UserError('No Stockfish is configured in Tabiya (Settings › Analysis).');
  const fen = positionFrom(args);
  // Whole numbers in range, whatever arrives: the bridge checks the schema too, and this
  // value ends up on a line sent to Stockfish.
  const int = (v, lo, hi, dflt) => Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
  const depth = int(args.depth, 8, 30, E.getDepth());
  const k = int(args.lines, 1, 5, 3);
  const lines = await E.topMoves(fen, k, { depth });
  if(!lines.length) throw new UserError('Stockfish returned nothing for this position.');
  const turn = fen.split(' ')[1];
  const san = uci => {
    try { return new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san; }
    catch { return uci; }
  };
  return {
    fen, depth, engine: E.engineId(),
    // Scores are turned to White's point of view here, once, so an assistant reading
    // several positions never has to know whose move each one was.
    moves: lines.map(l => ({ move: san(l.uci), uci: l.uci, eval: E.formatEval(l.cp, l.mate, turn === 'w' ? 'w' : 'b') }))
  };
}

// ------------------------------------------------------------------ the write tools
//
// Every change goes through the app's own write path — `shellWrites` in main.js, which is
// applyPgnEdits with the same verifiers a tap uses — never a file write of our own. The
// edits are PLANNED here with the pure builders in pgnwrite.js, exactly as the screens plan
// theirs. Each result names the files it touched, so the assistant can tell the user.

let W = null;                        // main.js's shellWrites, set by installMcp
let APP = null;                      // main.js itself (getSetting / saveSetting), set by installMcp

// One write at a time. Two calls planned against the same source text and applied in
// turn would have the second splice the first straight back out of the file.
let writeChain = Promise.resolve();
const serial = fn => (args) => {
  const run = writeChain.then(() => fn(args));
  writeChain = run.catch(() => {});
  return run;
};

function canonicalSan(fen, san, what = 'move'){
  try { return new Chess(fen).move(String(san).trim()).san; }
  catch { throw new UserError(`${what} "${san}" is not legal in this position (${fen}).`); }
}

function sanToUci(fen, san){
  const m = new Chess(fen).move(san);
  return m.from + m.to + (m.promotion || '');
}

/** Plan one builder over every file of a deck. `build(text)` returns { edits, … }. */
function plan(d, build){
  const fileEdits = [];
  const totals = {};
  for(const src of d.sources || []){
    const r = build(src.text);
    for(const [k, v] of Object.entries(r)) if(typeof v === 'number') totals[k] = (totals[k] || 0) + v;
    if(r.edits.length) fileEdits.push({ rel: src.path, newText: PW.applyEdits(src.text, r.edits) });
  }
  return { fileEdits, totals };
}

const cardAt = (d, fen) => d.cards.find(c => c.key === posKey(fen));

function needCard(d, fen){
  const card = cardAt(d, fen);
  if(!card)
    throw new UserError(`That position is not one ${d.id} drills (it must be the user's turn, ` +
                        'and reached by the deck\'s lines).');
  return card;
}

async function setComment(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const move = canonicalSan(fen, args.move);
  const comment = String(args.comment ?? '');
  const old = args.old_comment == null ? null : String(args.old_comment);
  if(/[{}]/.test(comment)) throw new UserError('A comment cannot contain { or } — they end a PGN comment.');
  if(old === null && !comment.trim()) throw new UserError('Nothing to add: `comment` is empty.');
  const q = { fenKey: posKey(fen), sans: [move], oldProse: old, newProse: comment };
  const { fileEdits, totals } = plan(d, text => PW.commentEdits(text, q));
  if(!fileEdits.length)
    throw new UserError(totals.places
      ? `${move} is in the files, but no comment on it reads exactly "${old}". Read it with get_deck.`
      : `${move} is not played from that position in any file of ${d.id}.`);
  await W.apply(d.id, fileEdits, { verify: 'marker' });
  return { done: comment ? (old === null ? 'comment added' : 'comment changed') : 'comment deleted',
           deck: d.id, move, places: totals.hits, files: fileEdits.map(f => f.rel) };
}

// Lock only: there is no omit_move. lock_move locks the user's own move at a position, as the
// Lock button does (the eval and depth the files hold for it, no search). There are no
// omissions at all (no list_omitted / allow_move).
function okQueryFromFiles(d, fenKey, san){
  let best = null;
  for(const src of d.sources || []){
    const tab = PW.collectTab(src.text);
    // Already locked there: a bare lock must never replace a deeper one.
    if(tab.oks.some(o => o.fenKey === fenKey && o.san === san)) return null;
    for(const e of tab.evals)
      if(e.fenKey === fenKey && e.san === san && (!best || (e.depth || 0) > (best.depth || 0))) best = e;
  }
  const marker = PW.formatOkMarker(best?.eval, best?.depth, best?.engine);
  return { q: [{ fenKey, san, engine: best?.engine, depth: best?.depth, marker }], marker, best };
}

async function lockMove(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const card = needCard(d, fen);
  const mine = card.expected.map(e => e.san);
  const san = args.move ? canonicalSan(fen, args.move, 'move') : mine.length === 1 ? mine[0] : null;
  if(!san) throw new UserError(`The files hold ${mine.join(' and ')} here: say which one to lock with \`move\`.`);
  if(!mine.includes(san)) throw new UserError(`${san} is not the repertoire's move here (${mine.join(', ')}).`);
  if(new Set(W.archived()).has(d.id)) throw new UserError(`${d.id} is archived: restore it first.`);
  const lk = okQueryFromFiles(d, card.key, san);
  if(!lk) return { done: 'nothing to do', note: `${san} is already locked here.` };
  const { q, marker, best } = lk;
  const { fileEdits, totals } = plan(d, text => PW.okEdits(text, q));
  if(!fileEdits.length)
    return { done: 'nothing to do', note: `${san} is already locked here, or the position was not found in the files.` };
  await W.apply(d.id, fileEdits, { verify: 'marker', mustContain: marker });
  return { done: `${san} locked`, deck: d.id, eval: best?.eval || null, depth: best?.depth || null,
           places: (totals.hits || 0) + (totals.replaced || 0), files: fileEdits.map(f => f.rel) };
}

async function extendLine(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const move = canonicalSan(fen, args.move);
  const chess = new Chess(fen);
  chess.move(move);
  const contSans = [];
  for(const raw of String(args.continuation).split(/\s+/).map(t => t.replace(/^\d+\.(\.\.)?/, '')).filter(Boolean)){
    try { contSans.push(chess.move(raw).san); }
    catch { throw new UserError(`"${raw}" is not legal after ${move} ${contSans.join(' ')}.`); }
  }
  if(!contSans.length) throw new UserError('`continuation` has no moves.');
  const q = { fenKey: posKey(fen), san: move, contSans };
  const { fileEdits } = plan(d, text => PW.extendStubEdits(text, q));
  if(!fileEdits.length)
    throw new UserError(`No stub ends in ${move} at that position in ${d.id} — only lines with ` +
                        'nothing after that move can be extended.');
  const updated = await W.apply(d.id, fileEdits, { verify: 'parses' });
  return { done: 'line extended', deck: d.id, after: move, added: contSans.join(' '),
           files: fileEdits.map(f => f.rel), positionsNow: updated.cards.length };
}

/** SAN moves played from `fen` ("Bb6 13.Nd2 c5") → chess.js's SAN, checked for legality. */
function sansFromFen(fen, text, what = 'line'){
  const chess = new Chess(fen);
  const out = [];
  for(const raw of String(text || '').replace(/\{[^}]*\}/g, ' ').split(/\s+/)
        .map(t => t.replace(/^\d+\.(\.\.)?/, '')).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t))){
    try { out.push(chess.move(raw).san); }
    catch { throw new UserError(`"${raw}" in \`${what}\` is not legal after ${out.join(' ') || 'the position'}.`); }
  }
  return out;
}

function sourceOf(d, file){
  const want = String(file).toLowerCase().replace(/\.pgn$/, '');
  const hit = (d.sources || []).filter(s => s.path.toLowerCase().replace(/\.pgn$/, '') === want
                                        || fileLabel(s.path).toLowerCase() === want);
  if(hit.length === 1) return hit[0];
  throw new UserError(hit.length ? `"${file}" names several files in ${d.id} — give the full path.`
    : `No file "${file}" in ${d.id}. Files: ${(d.sources || []).map(s => s.path).join(', ')}.`);
}

async function addLine(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args, { startIfNone: true });
  const sans = sansFromFen(fen, args.line);
  if(!sans.length) throw new UserError('`line` has no moves.');
  const q = { fenKey: posKey(fen), sans };
  const tried = (args.file ? [sourceOf(d, args.file)] : d.sources || [])
    .map(src => ({ src, r: PW.addLineEdits(src.text, q) }));
  const already = tried.find(t => !t.r.added.length && t.r.followed.length === sans.length);
  const able = tried.filter(t => t.r.at);
  if(!able.length){
    if(already) return { done: 'nothing to do', note: `The whole line is already in ${already.src.path}.` };
    throw new UserError(args.file
      ? `The position is not in ${args.file}. find_position says which files reach it.`
      : `No file of ${d.id} reaches that position. Start from a position a file holds (find_position).`);
  }
  // The file that already holds most of the line; a tie is the caller's to break.
  const best = Math.max(...able.map(t => t.r.followed.length));
  const top = able.filter(t => t.r.followed.length === best);
  if(top.length > 1)
    throw new UserError(`Several files reach that position: ${top.map(t => t.src.path).join(', ')}. ` +
                        'Say which with `file`.');
  const { src, r } = top[0];
  // One move per position on the user's side: there is only one "correct" line for the color
  // being played. A second one is a replacement, not an addition.
  const turn = r.fen.split(' ')[1];
  let newText = PW.applyEdits(src.text, r.edits), asSide = false;
  if(turn === d.color){
    const node = buildTree(d.sources || [], d.color).nodes.get(posKey(r.fen));
    const mine = [...(node?.moves.keys() || []), ...r.siblings].filter(s => s !== r.added[0]);
    if(mine.length && !args.side)
      throw new UserError(`After ${r.line || 'the start'} it is the user's move, and the repertoire ` +
        `already plays ${[...new Set(mine)].join(' / ')} there. Give \`side: true\` to add ` +
        `${r.added[0]} as a side line (drilled beside it), or use replace_move to change the move.`);
    if(mine.length){
      // A deliberate second move at the user's turn — written beside the main move and
      // marked, so it is drilled with it.
      if(r.at !== 'variation')
        throw new UserError(`${src.path} ends its line there; add the side line in the file that plays ` +
                            `${[...new Set(mine)].join(' / ')} (give \`file\`).`);
      const m = PW.sideMarkEdits(newText, { fenKey: posKey(r.fen), san: r.added[0] });
      newText = PW.applyEdits(newText, m.edits);
      asSide = true;
    }
  }
  const updated = await W.apply(d.id, [{ rel: src.path, newText }], { verify: 'parses' });
  return { done: asSide ? 'side line added' : r.at === 'variation' ? 'variation added' : 'line continued', deck: d.id, file: src.path,
           after: r.line || '(start)', alreadyThere: r.followed.join(' ') || undefined,
           added: PW.formatContinuation(r.fen, r.added), positionsNow: updated.cards.length };
}

async function trimTool(kind, args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const san = canonicalSan(fen, args.move);
  const promote = kind === 'delete' && args.promote ? canonicalSan(fen, args.promote, 'promote') : null;
  const r = await W.trim(d.id, kind, { fenKey: posKey(fen), san, ...(promote ? { promote } : {}),
                                       ...(kind === 'cut' && args.end === false ? { end: false } : {}) });
  if(!r.places)
    throw new UserError(r.skipped
      ? `${san} is a main-line move with alternatives written after it everywhere it is played` +
        (r.alternatives?.length ? ` (${r.alternatives.join(', ')})` : '') +
        ' — pass `promote` with the one that becomes the main line.'
      : kind === 'cut' ? `Nothing follows ${san} at that position in ${d.id} (or it is not played there).`
                       : `${san} is not played from that position in any file of ${d.id}.`);
  return { done: kind === 'cut' ? `line ended on ${san}`
                : `${san} deleted` + (promote ? `, ${promote} is the main line` : ''), deck: d.id,
           places: r.places, discardedMoves: r.discarded, files: r.files,
           leftAlone: r.skipped || undefined, movedToTrash: r.trashed.length ? r.trashed : undefined,
           trashError: r.trashError, note: 'undo_last restores the files while Tabiya stays open.' };
}

async function replaceMove(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const oldSan = canonicalSan(fen, args.move);
  const newSan = canonicalSan(fen, args.new_move, 'new_move');
  if(oldSan === newSan) throw new UserError('`move` and `new_move` are the same move.');
  const after = new Chess(fen); after.move(newSan);
  let contSans = args.continuation ? sansFromFen(after.fen(), args.continuation, 'continuation') : [];
  let copied = null;
  if(!args.continuation){
    for(const src of d.sources || []){
      const c = PW.continuationAfter(src.text, posKey(fen), newSan);
      if(c.length){ contSans = c; copied = src.path; break; }
    }
  }
  // Lock only: the move replaced is not written down as omitted.
  const marker = '';
  const planned = W.computeReplace(d, { fenKey: posKey(fen), oldSan, newSan, marker: marker || undefined,
                                        contSans: contSans.length ? contSans : undefined });
  if(!planned.places) throw new UserError(`${oldSan} is not played from that position in any file of ${d.id}.`);
  // The move put in is locked, in the same write.
  const lk = W.lockReplaced(d, planned, posKey(fen), newSan);
  const updated = await W.apply(d.id, planned.fileEdits, { verify: 'parses' });
  return { done: `${newSan} replaces ${oldSan}` + (lk.places || lk.already ? ` and is locked` : ''), deck: d.id, places: planned.places,
           discardedMoves: planned.discarded, files: planned.fileEdits.map(f => f.rel),
           continuation: contSans.length ? PW.formatContinuation(after.fen(), contSans) + (copied ? ` (copied from ${copied})` : '') : undefined,
           note: contSans.length ? undefined : `The line now ends at ${newSan} (a stub): extend it with add_line or extend_line.`,
           positionsNow: updated.cards.length };
}

async function promoteVariation(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const san = canonicalSan(fen, args.move);
  const { fileEdits, totals } = plan(d, text => PW.promoteEdits(text, { fenKey: posKey(fen), san }));
  if(!fileEdits.length)
    throw new UserError(`No file of ${d.id} has ${san} as a variation at that position (it may already be the main line).`);
  const updated = await W.apply(d.id, fileEdits, { verify: 'parses' });
  return { done: `${san} is now the main line`, deck: d.id, places: totals.places,
           files: fileEdits.map(f => f.rel), positionsNow: updated.cards.length };
}

async function markerTool(args, build, nothing, done){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const san = canonicalSan(fen, args.move);
  const { fileEdits } = plan(d, text => build(text, { fenKey: posKey(fen), san }));
  if(!fileEdits.length) throw new UserError(nothing(san, d));
  await W.apply(d.id, fileEdits, { verify: 'marker' });
  return { done: done(san), deck: d.id, files: fileEdits.map(f => f.rel) };
}

async function analyzeDeck({ decks, depth, again, short_lines, long_lines, winning_lines }){
  const all = await store.listDecks();
  const archived = new Set(W.archived());
  const list = (decks || []).some(x => String(x).toLowerCase() === 'all') ? all.filter(d => !archived.has(d.id))
    : await Promise.all((decks || []).map(x => resolveDeck(x, all)));
  if(!list.length) throw new UserError('Name at least one deck, or "all".');
  const opts = {};
  if(depth) opts.depth = depth;
  opts.slots = 1;                      // one engine on every core
  if(again) opts.force = true;
  if(short_lines) opts.shortLines = true;
  if(long_lines) opts.longLines = long_lines;
  if(winning_lines) opts.wonPawns = winning_lines;
  const out = [];
  try { for(const d of list) out.push(await analysisApi.enqueue(d, opts)); }
  catch(e){ throw new UserError(e.message); }
  return { done: 'queued', jobs: out, note: 'Progress: analysis_queue.' };
}

async function analyzeBookmarks({ decks, again }){
  const ids = decks?.length ? (await Promise.all(decks.map(x => resolveDeck(x)))).map(d => d.id) : null;
  return { done: 'queued', ...(await queueBookmarks({ deckIds: ids, again: !!again })), note: 'Progress: analysis_queue.' };
}

async function analysisQueue({ action = 'status', deck }){
  try {
    if(action === 'pause') return analysisApi.pause();
    if(action === 'resume') return analysisApi.resume();
    if(action === 'stop') return await analysisApi.stop(deck ? (await resolveDeck(deck)).id : null);
    return analysisApi.status();
  } catch(e){ if(e instanceof UserError) throw e; throw new UserError(e.message); }
}

async function sideLines({ decks }){
  const all = await store.listDecks();
  const ids = decks?.length ? (await Promise.all(decks.map(x => resolveDeck(x, all)))).map(d => d.id) : null;
  const r = await W.raiseSideLines(ids);
  return { done: r.added ? `${r.added} side line(s) bookmarked` : 'nothing new', ...r,
           note: r.added ? 'list_bookmarks shows them (kind "sideline"); decide each with settle_side_line.' : undefined };
}

async function settleSideLine(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const side = canonicalSan(fen, args.side, 'side');
  const card = needCard(d, fen);
  const main = card.expected[0].san;
  if(main === side) throw new UserError(`${side} is the main move here, not a side line.`);
  if(!PW.SIDE_ACTIONS.includes(args.action)) throw new UserError('`action`: keep, drop, promote-drop or promote-keep.');
  let r;
  try { r = await W.settleSideline(d.id, { fenKey: card.key, main, side, how: args.action }); }
  catch(e){ throw new UserError(e.message); }
  for(const b of await store.getBookmarks())
    if(BM.isSideline(b) && b.deckId === d.id && b.fenKey === card.key && b.suggested?.san === side)
      await W.removeBookmark(b.id);
  return { done: { keep: `${side} kept as a side line`, drop: `${side} dropped`,
                   'promote-drop': `${side} is the main line; ${main} dropped`,
                   'promote-keep': `${side} is the main line; ${main} kept as a side line` }[args.action],
           deck: d.id, files: r.files, positionsNow: r.positionsNow,
           note: 'undo_last restores the files while Tabiya stays open.' };
}

async function createPgn({ deck, file, moves, headers = {} }){
  const d = await resolveDeck(deck);
  const rel = String(file || '').trim().replace(/^\/+/, '');
  if(!/\.pgn$/i.test(rel)) throw new UserError('`file` must end in .pgn.');
  if(rel.split('/').some(p => !p || p === '.' || p === '..'))
    throw new UserError('`file` is a path inside the deck\'s folder, with no empty, "." or ".." parts.');
  const sans = sansFrom(moves);
  if(!sans.length) throw new UserError('`moves` has no moves.');
  // The deck's own header block, as the first file writes it: same tags, today's date.
  const first = (d.sources || [])[0]?.text || '';
  const tags = new Map();
  for(const m of first.replace(/^﻿/, '').matchAll(/^\[(\w+)\s+"([^"]*)"\]\s*$/gm)) tags.set(m[1], m[2]);
  if(!tags.size) for(const k of ['Event', 'Site', 'Date', 'Round', 'White', 'Black', 'Result']) tags.set(k, '?');
  tags.delete('PlyCount');
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  if(tags.has('Date')) tags.set('Date', today);
  if(tags.has('SourceVersionDate')) tags.set('SourceVersionDate', today);
  tags.set('Result', '*');
  for(const [k, v] of Object.entries(headers || {})) tags.set(k, String(v).replace(/"/g, "'"));
  const bom = (d.sources || []).filter(s => s.text.startsWith('﻿')).length * 2 > (d.sources || []).length;
  const text = (bom ? '﻿' : '') + [...tags].map(([k, v]) => `[${k} "${v}"]`).join('\n')
    + '\n\n' + PW.formatContinuation(new Chess().fen(), sans) + ' *\n';
  let r;
  try { r = await W.createFile(d.id, rel, text); }
  catch(e){ throw new UserError(e.message); }
  return { done: 'file created', deck: d.id, file: rel, path: r.path, positionsNow: r.positionsNow,
           note: 'undo_last does not remove a new file; tell the user where it is.' };
}

// Archived decks: a flag in the settings file, nothing else moves.
async function archiveDeck({ deck }, on){
  const d = await resolveDeck(deck);
  const was = W.archived().includes(d.id);
  if(was === on) return { done: on ? 'already archived' : 'not archived', deck: d.id };
  const { written, sets = [] } = await W.archive(d.id, on);
  return { done: on ? 'archived' : 'restored', deck: d.id,
           // Archiving takes the deck's lines out of the training sets (an emptied set is kept).
           trainingSets: sets.length ? sets.map(x => ({ name: x.name, linesRemoved: x.lines, nowEmpty: x.empties })) : undefined,
           note: (on ? 'Not trained or counted until restore_deck; its files, progress and bookmarks are kept, and Explore still opens it.'
                     : 'Back in training with its progress; reviews that fell due while it was archived are due now.')
                 + (written ? '' : ' ⚠️ The folder is read-only: this device only, until it can write .tabiya/settings.json.') };
}

async function findBookmark(id){
  const bm = (await store.getBookmarks()).find(b => b.id === id);
  if(!bm) throw new UserError(`No bookmark "${id}". Ids come from list_bookmarks.`);
  return bm;
}

async function settleBookmarkTool({ bookmark, action }){
  const bm = await findBookmark(bookmark);
  const d = await store.getDeck(bm.deckId);
  if(!d) throw new UserError(`The bookmark's deck ${bm.deckId} is gone.`);
  // A conflict is settled by choosing ONE of its replies, which this tool cannot express —
  // and removing it would only see the tab scan raise it again while the files disagree.
  if(BM.isSideline(bm))
    throw new UserError('This is a side-line bookmark: decide it with settle_side_line ' +
      `(side "${bm.suggested?.san}", action keep / drop / promote-drop / promote-keep).`);
  if(BM.isConflict(bm))
    throw new UserError('This bookmark is "your files disagree" (two replies at one position). ' +
      'Settle it with replace_move (the losing reply replaced by the winning one, whose continuation ' +
      'is copied); the bookmark clears itself once the files agree.');
  const A = bm.repertoire?.[0], B = bm.suggested;
  if(action === 'keep'){
    // Lock only: keeping the user's move locks it; B is not written down. The bookmark goes
    // only once the lock is in the files.
    if(!A?.san) throw new UserError('This bookmark names no move of the user\'s to keep.');
    const lk = okQueryFromFiles(d, bm.fenKey, A.san);
    let fileEdits = [], totals = {};
    if(lk){
      ({ fileEdits, totals } = plan(d, text => PW.okEdits(text, lk.q)));
      if(!fileEdits.length) throw new UserError(`${A.san} was not found in the files — nothing locked, the bookmark stays.`);
      await W.apply(d.id, fileEdits, { verify: 'marker', mustContain: lk.marker });
    }
    await W.removeBookmark(bm.id);
    return { done: `${A.san} kept and locked`, deck: d.id,
             places: (totals.hits || 0) + (totals.replaced || 0), files: fileEdits.map(f => f.rel) };
  }
  if(action !== 'replace') throw new UserError('`action` is "keep" or "replace".');
  if(!B) throw new UserError('This bookmark has no suggested move to replace the user\'s move with.');
  const planned = W.computeReplace(d, { fenKey: bm.fenKey, oldSan: A.san, newSan: B.san });
  if(!planned.places) throw new UserError('The position was not found in the files — nothing replaced.');
  const lk = W.lockReplaced(d, planned, bm.fenKey, B.san);     // locked, as Take does
  await W.apply(d.id, planned.fileEdits, { verify: 'parses' });
  await W.removeBookmark(bm.id);
  return { done: `${B.san} replaces ${A.san}` + (lk.places || lk.already ? ' and is locked' : ''), deck: d.id, places: planned.places,
           discardedMoves: planned.discarded, files: planned.fileEdits.map(f => f.rel),
           note: 'The lines now end at ' + B.san + ' (a stub): extend them with extend_line. ' +
                 'undo_last restores the files while Tabiya stays open.' };
}

async function addBookmark(args){
  const d = await resolveDeck(args.deck);
  const fen = positionFrom(args);
  const card = needCard(d, fen);
  const sans = card.expected.map(e => e.san);
  const bm = BM.makeBookmark({
    deck: d, card, repertoire: sans.map(san => ({ san, eval: null })),
    // Two replies at one position is "your files disagree" — the kind the tab scan
    // raises by itself — not a manual doubt.
    kind: sans.length > 1 ? 'conflict' : 'manual',
    places: W.placesFor(d, card.key, sans), when: new Date().toISOString()
  });
  await W.saveBookmark(bm);
  return { done: 'bookmarked', id: bm.id, deck: d.id, places: bm.places.length };
}

async function removeBookmarkTool({ bookmark }){
  const bm = await findBookmark(bookmark);
  await W.removeBookmark(bm.id);
  return { done: 'bookmark removed', id: bm.id };
}

async function undoLast(){
  const op = W.lastOp();
  if(!op) return { done: 'nothing to undo', note: 'No change to the PGN files since Tabiya opened (or the last one was already undone).' };
  await W.undo();
  return { done: 'undone', deck: op.deckId, files: op.files.map(f => f.rel) };
}

// The calls whose plan becomes a write: they always see the folder as it is now.
const TOOL_WRITES = new Set(['archive_deck', 'restore_deck', 'side_lines', 'settle_side_line', 'create_pgn', 'set_comment', 'lock_move', 'extend_line', 'add_line',
  'delete_move', 'cut_after', 'replace_move', 'promote_variation', 'clear_stub', 'end_line', 'unlock_move',
  'settle_bookmark', 'add_bookmark', 'analyze_deck', 'analyze_bookmarks', 'undo_last']);

const HANDLERS = {
  list_decks: listDecks,
  get_deck: getDeck,
  find_position: findPosition,
  learning_state: learningState,
  list_bookmarks: listBookmarks,
  evaluate,
  set_comment: serial(setComment),
  lock_move: serial(lockMove),
  extend_line: serial(extendLine),
  add_line: serial(addLine),
  delete_move: serial(args => trimTool('delete', args)),
  cut_after: serial(args => trimTool('cut', args)),
  replace_move: serial(replaceMove),
  promote_variation: serial(promoteVariation),
  clear_stub: serial(args => markerTool(args, PW.clearStubEdits,
    (san, d) => `${san} carries no stub marker at that position in ${d.id}.`, san => `stub marker taken off ${san}`)),
  // "The line ends here": — [%tab end], so a deck run's Short lines skips it for good.
  end_line: serial(args => markerTool(args, PW.endMarkEdits,
    (san, d) => `No line in ${d.id} ends on ${san} at that position without the marker already.`,
    san => `the line ends on ${san} ([%tab end]); a deck run's Short lines will not bookmark it`)),
  unlock_move: serial(args => markerTool(args, (text, q) => PW.removeOkEdits(text, [q]),
    (san, d) => `${san} is not locked ([%tab ok]) at that position in ${d.id}.`, san => `${san} unlocked`)),
  analyze_deck: serial(analyzeDeck),
  analysis_queue: analysisQueue,
  // Server analysis (remote.js).
  export_analysis_job: serial(async ({ items, file }) => {
    try { return await analysisApi.exportJob({ items, file }); } catch(e){ throw new UserError(e.message); }
  }),
  import_analysis_results: serial(async ({ file, job }) => {
    try { return await analysisApi.importResults({ file, job }); } catch(e){ throw new UserError(e.message); }
  }),
  analyze_bookmarks: serial(analyzeBookmarks),
  side_lines: serial(sideLines),
  settle_side_line: serial(settleSideLine),
  create_pgn: serial(createPgn),
  archive_deck: serial(args => archiveDeck(args, true)),
  restore_deck: serial(args => archiveDeck(args, false)),
  settle_bookmark: serial(settleBookmarkTool),
  add_bookmark: serial(addBookmark),
  remove_bookmark: serial(removeBookmarkTool),
  undo_last: serial(undoLast),
  // Training sets: main.js does the work; a failure there is the user's to read.
  drill_options: serial(drillOptions),
  list_training_sets: () => W.listSets(),
  add_to_training_set: serial(async ({ name, deck, moves = '' }) => {
    const d = await resolveDeck(deck);
    const line = { deck: d.id, moves: sansFrom(moves) };
    try { return { done: 'added', ...(await W.addToSet(name, line)) }; }
    catch(e){ throw new UserError(e.message); }
  }),
  save_training_set: serial(async ({ name, mode, rename, lines }) => {
    const set = (await W.listSets()).find(x => x.name.toLowerCase() === String(name).trim().toLowerCase());
    if(!set) throw new UserError(`No training set called "${name}" — see list_training_sets.`);
    let newLines = null;
    if(lines){
      newLines = [];
      for(const l of lines) newLines.push({ deck: (await resolveDeck(l.deck)).id, moves: sansFrom(l.moves || '') });
    }
    try {
      return { done: 'saved', ...(await W.saveSet({ name: rename || set.name, renameFrom: set.name,
        mode: mode || set.mode, lines: newLines || set.lines.map(l => ({ deck: l.deck, moves: l.sans })) })) };
    } catch(e){ throw new UserError(e.message); }
  }),
  delete_training_set: serial(async ({ name }) => {
    try { const v = await W.removeSet(name); return { done: 'deleted', name: v.name }; }
    catch(e){ throw new UserError(e.message); }
  })
};

// ARCHIVED IS READ-ONLY: the only way to act on an archived deck is to unarchive it. Every tool that changes something refuses a deck that is
// archived, named directly or through a bookmark or the last change; the read tools and
// restore_deck / archive_deck do not ask. main.js refuses the PGN write as well.
const READ_TOOLS = new Set(['list_decks', 'get_deck', 'find_position', 'learning_state',
  'list_bookmarks', 'evaluate', 'list_training_sets']);
const ARCHIVE_FREE = new Set(['drill_options', 'archive_deck', 'restore_deck', 'analysis_queue', 'delete_training_set',
  'export_analysis_job', 'import_analysis_results']);
async function refuseArchived(tool, args){
  if(READ_TOOLS.has(tool) || ARCHIVE_FREE.has(tool)) return;
  const archived = new Set(W.archived());
  if(!archived.size) return;
  const decks = await store.listDecks();
  const named = [];
  if(args.deck) named.push(args.deck);
  for(const x of args.decks || []) if(String(x).toLowerCase() !== 'all') named.push(x);
  for(const l of args.lines || []) if(l?.deck) named.push(l.deck);
  const ids = [];
  for(const n of named){ try { ids.push((await resolveDeck(n, decks)).id); } catch { /* the tool says it */ } }
  if(args.bookmark) ids.push((await store.getBookmarks()).find(b => b.id === args.bookmark)?.deckId);
  if(tool === 'undo_last') ids.push(W.lastOp()?.deckId);
  const hit = ids.find(id => id && archived.has(id));
  if(hit) throw new UserError(`${hit} is archived; restore_deck first. An archived deck is read-only.`);
}

// ------------------------------------------------------------------ the pill

// The window says when an assistant is working, for reads as well as
// writes — it is about presence. Cleared after a moment rather than on a timer per call, so
// a burst of calls reads as one visit instead of a flicker.
let pill = null, pillTimer = null;
function showPill(tool){
  if(!pill){
    pill = el('div', 'mcppill');
    pill.setAttribute('role', 'status');
    document.body.appendChild(pill);
  }
  pill.textContent = 'Assistant · ' + tool.replace(/_/g, ' ');
  pill.hidden = false;
  clearTimeout(pillTimer);
  pillTimer = setTimeout(() => { pill.hidden = true; }, 2500);
}

// ------------------------------------------------------------------ Settings

// The section is "MCP server", and the switch is a dropdown with three options. The wording
// is deliberate.
const MODE_LABELS = [
  ['off',   'Disable'],
  ['read',  'Enable (read only)'],
  ['write', 'Enable (read/write)']
];

// The warning names what TABIYA does — hands the repertoire to the client — and not
// where it goes next, which Tabiya cannot know (a local model keeps it on this computer).
// It is asked on every step UP: off → read, and read → write, since allowing
// changes is a new permission even to someone who already allowed reads.
function warning(mode){
  const what = mode === 'write'
    ? 'read your repertoire and change it — add, delete, replace and promote moves and ' +
      'lines, comments, omissions and bookmarks in your PGN files, and run analyses'
    : 'read your repertoire — your decks, PGN files, bookmarks and learning progress';
  return `Enable Tabiya's MCP server (${mode === 'write' ? 'read/write' : 'read only'})?\n\n` +
    `Any MCP client you connect — an AI assistant — will be able to ${what}.\n\n` +
    'Where your repertoire goes from there depends on that client: a model running on ' +
    'this computer keeps it here, an online one sends it to its provider.\n\n' +
    'You can change this at any time.';
}

function installSetting(){
  const settings = document.getElementById('settings');
  const anchor = document.getElementById('settingsmsg');
  if(!settings || !anchor) return;

  const field = el('fieldset', 'field');
  field.id = 'mcpfield';
  field.dataset.tab = 'This computer';
  const legend = el('legend', null, 'MCP server ');
  const q = el('button', 'qmark', '?');
  q.type = 'button';
  q.dataset.help = 'help-mcp';
  q.setAttribute('aria-label', 'About the MCP server');
  legend.appendChild(q);
  field.appendChild(legend);

  const select = document.createElement('select');
  select.id = 'mcpmode';
  select.setAttribute('aria-label', 'MCP server');
  for(const [value, label] of MODE_LABELS){
    const o = el('option', null, label);
    o.value = value;
    select.appendChild(o);
  }
  const row = el('label', 'acc');
  row.append(el('span', 'name', 'Access for an assistant'), select);
  field.appendChild(row);

  const how = el('div', 'mcphow');
  how.hidden = true;
  field.appendChild(how);

  const help = el('div', 'helptext');
  help.id = 'help-mcp';
  help.hidden = true;
  // The two modes as a list, UI names in bold. No "nothing leaves this computer" paragraph:
  // it is self-explanatory.
  help.innerHTML =
    '<p>An MCP server lets an AI assistant — Claude, a local model, or any app that speaks '
    + 'MCP (the Model Context Protocol) — work on your repertoire.</p>'
    + '<ul><li><b>Enable (read only)</b>: it can read your decks, your PGN files, your bookmarks '
    + 'and how well you know each move, and ask your Stockfish to evaluate a position.</li>'
    + '<li><b>Enable (read/write)</b>: it can also change your PGN files the way you can in '
    + 'Tabiya. Every change is checked the same way, reported back, and can be undone.</li></ul>'
    + '<p>The assistant can start Tabiya when it is closed. While it is working, a small '
    + '<b>Assistant</b> label shows at the foot of the window.</p>';
  field.appendChild(help);

  settings.insertBefore(field, anchor);

  let current = 'off';

  const draw = async () => {
    current = await window.tabiyaDesktop.mcp.getMode();
    select.value = current;
    const on = current !== 'off';
    how.hidden = !on;
    if(!on) return;
    const info = await window.tabiyaDesktop.mcp.info();
    const entry = { tabiya: { command: info.command, args: info.args } };
    const code = t => el('code', null, t);
    const p = (...parts) => { const n = el('p', 'hint'); n.append(...parts); return n; };
    // Provider-agnostic on purpose: no client is named. Most clients ask
    // for the same three things — a name, a command and its arguments — or take the JSON
    // block below in their configuration file.
    const fields = el('pre', 'mcpconf',
      `Name:      tabiya\nCommand:   ${info.command}\nArguments: ${info.args.join(' ')}`);
    how.replaceChildren(
      p('To connect an MCP client, add a server with these three values:'),
      fields,
      p('Or, in a client configured with a JSON file, add this under ', code('"mcpServers"'), ':'),
      el('pre', 'mcpconf', JSON.stringify(entry, null, 2)),
      p('Then restart the client.'));
  };

  select.addEventListener('change', async () => {
    const want = select.value;
    const rank = { off: 0, read: 1, write: 2 };
    if(rank[want] > rank[current] && !await ASK(warning(want), { ok: 'Enable' })){
      select.value = current;
      return;
    }
    await window.tabiyaDesktop.mcp.setMode(want);
    await draw();
  });

  // Settings is re-rendered by the app on every visit; this fieldset is static markup,
  // so it only has to re-read the mode when the screen is shown.
  new MutationObserver(() => { if(!settings.hidden) void draw(); })
    .observe(settings, { attributes: true, attributeFilter: ['hidden'] });
  void draw();
}

// ------------------------------------------------------------------ install

let ASK = async msg => window.confirm(msg);
export function installMcp(app){
  const api = window.tabiyaDesktop?.mcp;
  if(!api) return;
  W = app.shellWrites;
  APP = app;
  ASK = app.askConfirm;           // the app's own modal, not the system dialog
  installSetting();
  api.onCall(async ({ id, tool, args }) => {
    const fn = HANDLERS[tool];
    if(!fn) return api.result({ id, ok: false, error: `Unknown tool: ${tool}` });
    showPill(tool);
    try {
      // The folder first: see shellWrites.freshen. Training sets read their own file.
      await W.freshen({ write: tool !== 'analysis_queue' && TOOL_WRITES.has(tool) });
      await refuseArchived(tool, args || {});
      const result = await fn(args || {});
      api.result({ id, ok: true, result });
    } catch(e){
      // A UserError is a sentence for the assistant; anything else is a bug and says so.
      api.result({ id, ok: false, error: e instanceof UserError ? e.message
                                           : `Tabiya failed: ${e?.message || e}` });
    }
  });
  api.ready();
}
