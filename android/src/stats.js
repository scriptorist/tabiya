// stats.js — turning raw scheduling state into numbers worth looking at.
//
// Pure functions, no imports, no storage: everything here takes the deck, its
// progress map and its day tallies and returns plain objects. That keeps it testable
// in Node and keeps the rendering code in main.js free of arithmetic.
//
// WHY THESE NUMBERS: a due count is the one statistic that goes UP when you stay
// away, because that is exactly what spaced repetition does — cards come back on
// schedule. Shown alone it reads as a punishment for having a life. Everything below
// is chosen to move only when you actually study: how much of the repertoire you
// have made stick, how many days in a row you have turned up, how often you are
// right. The due count is here too — you need to know there is work — but it is not
// the headline.

// A card counts as mastered once FSRS thinks it would still be ~90% recallable three
// weeks later. Stability is the honest measure of that; `scheduled_days` sits at 0
// all through the learning steps, so it would call a card you have seen five times
// today "not started".
export const MATURE_STABILITY = 21;

// ---------- day keys ----------
// Local dates, not UTC: a "day" is the user's day. Studying at 00:30 should count for
// the day that just began, and a streak must not break because of a timezone offset.
export function dayKey(d){
  const x = new Date(d);
  const m = String(x.getMonth() + 1).padStart(2, '0');
  const day = String(x.getDate()).padStart(2, '0');
  return `${x.getFullYear()}-${m}-${day}`;
}

export function addDays(d, n){
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

// ---------- per-card state ----------
// THREE stages: first you see a move, then you learn it, and finally you
// master it.
//
//   seen     — answered at least once, but not yet remembered on a LATER day: FSRS still
//              has it in its same-day learning steps, or back in them after a lapse
//   learned  — FSRS has graduated it to review (state 2): remembered on a later day
//   mastered — stability ≥ 21 days, unchanged: ~90% recallable three weeks on
//
// A sample split on a real King's Gambit deck: 108 / 62 / 27.
const REVIEW = 2;                    // ts-fsrs State.Review
export function cardState(p){
  if(!p) return 'new';
  if((p.stability || 0) >= MATURE_STABILITY) return 'mastered';
  return p.state === REVIEW ? 'learned' : 'seen';
}
/** At least `stage` — 'seen' counts every card answered, 'learned' the learned and mastered. */
export function reached(p, stage){
  const s = cardState(p);
  return stage === 'seen' ? s !== 'new'
       : stage === 'learned' ? s === 'learned' || s === 'mastered'
       : s === 'mastered';
}

export function isDue(p, now){
  return !p || new Date(p.due).getTime() <= now;
}

// ---------- how long until it is all learned ----------
//
// The obvious formula — unseen moves ÷ daily goal — is a lie, and a demoralising one:
// it is right on day one and steadily more wrong afterwards, because reviews come back
// and crowd new moves out of the same daily budget. A goal of 20 with 15 reviews due
// leaves room for 5 new moves, not 20, so the honest rate is the one actually achieved.
//
// So the estimate is built on MEASURED new moves per studied day (the `new` tally each
// day already carries), and only falls back to the daily goal before there is anything
// to measure — flagged, so the UI can say which of the two it used.

// Average new moves per day across the days actually studied in the window. Days off do
// not count against you: this measures your pace when you turn up, and the streak and
// the goal already speak to how often that is.
// New moves per studied day — the "reality" half of promise-versus-reality, and the
// divisor behind every time-to-learn estimate. Two rules shape it:
//
// 1. **It must move.** Days are weighted with an exponential decay — the most recent
//    studied day counts for twice the one HALF_LIFE studied days before it — so
//    yesterday's effort is visible immediately while the figure is still an average,
//    not a spot reading. With decay, a 30-day window costs nothing in responsiveness
//    and helps someone who studies twice a week.
//
// 2. **Drilling must never make it go DOWN.** A session of pure reviews contributes zero
//    new moves, and a day still in progress is not a studied day's worth anyway.
//    **Today is excluded**, unless it is all there is, so that a first session still
//    measures something rather than falling back to the goal.
//
// Days off still do not count against you: only days with reviews on them are weighted.
// In studied days, not calendar days. It sets how much of the answer one day can be:
// at 4, the most recent studied day carries about 16% of the figure. Lower is jumpier:
// at 3 a single good day carries 21% and the estimate swings far enough to stop reading
// as a projection. One number to turn.
const PACE_HALF_LIFE = 4;

export function newPace(days, now = Date.now(), span = 30){
  const studiedDays = [];
  for(let i = 1; i <= span; i++){      // i = 1: yesterday. Today is deliberately out.
    const v = days[dayKey(addDays(now, -i))];
    if(v && v.n) studiedDays.push(v);
  }
  // A first session has no completed day to measure; use today rather than reporting
  // nothing, which would send the estimate to "assuming your daily goal" instead.
  const today = days[dayKey(now)];
  if(!studiedDays.length && today?.n) studiedDays.push(today);
  if(!studiedDays.length) return { perDay: 0, studied: 0 };

  let weighted = 0, total = 0;
  studiedDays.forEach((v, k) => {
    const w = Math.pow(0.5, k / PACE_HALF_LIFE);
    weighted += w * (v.new || 0);
    total += w;
  });
  return { perDay: weighted / total, studied: studiedDays.length };
}

// Days until `unseen` moves have all been met, at `pace` new moves a day (falling back
// to `target`). Returns null when there is nothing left to learn or no rate to divide
// by — the caller then says something true instead of printing "∞ days".
export function timeToLearn(unseen, pace, target = 0){
  if(unseen <= 0) return null;
  const measured = pace > 0;
  const rate = measured ? pace : target;
  if(rate <= 0) return null;
  return { days: Math.ceil(unseen / rate), rate, measured, unseen };
}

// ---------- deck-level breakdown ----------
// Returns counts plus the fractions the progress bar is drawn from.
// `mode`: in Progressive an unseen move counts as due only once it is open (see
// progressiveGate), so "N due" is what a session will actually show.
export function deckBreakdown(deck, progress, now = Date.now(), mode = 'random'){
  const total = deck.cards.length;
  let mastered = 0, learned = 0, seenOnly = 0, fresh = 0, due = 0;
  const gate = mode === 'progressive' ? unlockedKeys(deck.lines, progress) : null;

  for(const c of deck.cards){
    const p = progress[c.key];
    const s = cardState(p);
    if(s === 'mastered') mastered++;
    else if(s === 'learned') learned++;
    else if(s === 'seen') seenOnly++;
    else fresh++;
    if(isDue(p, now) && (p || !gate || gate.open.has(c.key) || !gate.onLine.has(c.key))) due++;
  }

  // `learned` and `seenOnly` are the bar's segments (each stage ALONE); `learnedUp` and
  // `seen` are "at least" counts, the ones the tiles and the meta line read.
  const learning = learned + seenOnly;
  return {
    total, mastered, learned, seenOnly, learning, new: fresh, due,
    learnedUp: learned + mastered,
    seen: mastered + learning,
    // Guard total===0 so an empty deck reports 0% rather than NaN.
    masteryPct: total ? Math.round(mastered / total * 100) : 0,
    seenPct: total ? Math.round((mastered + learning) / total * 100) : 0
  };
}

// ---------- forecast ----------
// How many SCHEDULED reviews fall due on each of the next `span` days. Anything
// already due (or overdue) lands in the first bucket, because that is when you would
// actually see it.
//
// Never-seen cards are counted separately in `fresh`, not in today's bar: a new deck has
// hundreds of unseen cards, which would dwarf every scheduled day into a 1-pixel sliver. The bars answer "when does my studied work return?";
// the fresh count answers "how much is still unstarted?" — two numbers, not one bar.
export function forecast(deck, progress, now = Date.now(), span = 7){
  const buckets = [];
  const today = new Date(now);
  for(let i = 0; i < span; i++)
    buckets.push({ key: dayKey(addDays(today, i)), date: addDays(today, i), count: 0 });

  const index = new Map(buckets.map((b, i) => [b.key, i]));
  const todayKeyStr = buckets[0].key;
  let fresh = 0;

  for(const c of deck.cards){
    const p = progress[c.key];
    if(!p){ fresh++; continue; }                      // never seen: not scheduled yet
    const dueAt = new Date(p.due);
    const k = dueAt.getTime() <= now ? todayKeyStr : dayKey(dueAt);
    const i = index.get(k);
    if(i !== undefined) buckets[i].count++;           // beyond the window: not shown
  }
  return { buckets, fresh };
}

// ---------- lines ----------
// A line is learned once every player decision in it has been seen (reviewed at
// least once). "Seen", not "mastered": a line you have worked through start to end
// is one you can attempt at the board, and that is the achievement worth counting.
export function lineLearned(line, progress){
  return line.keys.every(k => !!progress[k]);
}

// Also by stage — a line is at a stage when EVERY move in it is. `learned` means
// every move seen, for the history and the drill's line counts; the three
// stage counts are `seenLines`, `learnedLines` and `masteredLines`.
export function lineBreakdown(deck, progress){
  const lines = deck.lines || [];
  let learned = 0, learnedLines = 0, masteredLines = 0;
  for(const l of lines){
    if(lineLearned(l, progress)) learned++;
    if(l.keys.every(k => reached(progress[k], 'learned'))) learnedLines++;
    if(l.keys.every(k => reached(progress[k], 'mastered'))) masteredLines++;
  }
  return { total: lines.length, learned, seenLines: learned, learnedLines, masteredLines };
}

// ---------- history: streak, today, accuracy ----------
// `days` is { 'YYYY-MM-DD': { n, ok, new, lines } }.
//   n     — reviews done that day
//   ok    — of those, answered correctly first try
//   new   — cards seen for the very first time that day
//   lines — lines COMPLETED that day, i.e. their last unseen card was seen
// Older records lack the last two; every reader below treats them as 0.

//
// `extra.device` names the device that counts. A day then also holds `by`, one tally per
// device, so two devices that studied the same deck on the same day can be added up
// (folderstore.js › mergeDayTallies); the day's own figures stay the total of them all.
// What a day held before it had `by` is kept under the name ''.
export function recordReview(days, when, ok, extra = {}){
  const k = dayKey(when);
  const cur = days[k] || { n: 0, ok: 0, new: 0, lines: 0 };
  if(!extra.device) return { ...days, [k]: addReview(cur, ok, extra) };
  const by = cur.by ? { ...cur.by } : cur.n ? { '': cur } : {};
  by[extra.device] = addReview(by[extra.device] || { n: 0, ok: 0 }, ok, extra);
  return { ...days, [k]: { ...sumTallies(Object.values(by)), by } };
}

export function sumTallies(list){
  const out = { n: 0, ok: 0, new: 0, lines: 0, d: 0 };
  for(const t of list) for(const f of Object.keys(out)) out[f] += t[f] || 0;
  return out;
}

function addReview(cur, ok, extra){
  return {
    n: cur.n + 1,
    ok: cur.ok + (ok ? 1 : 0),
    new: (cur.new || 0) + (extra.isNew ? 1 : 0),
    lines: (cur.lines || 0) + (extra.linesCompleted || 0),
    // Reviews from a session on THIS deck alone, so "Recently played" is not
    // stamped on every deck by a session across decks. Written as 0,
    // not left out, by a mixed review: a day without the field is in the older format.
    d: (cur.d || 0) + (extra.direct ? 1 : 0)
  };
}

// The newest day this deck was trained on its own, as 'YYYY-MM-DD' or ''. A day
// in the older format has no `d`, and then any review counts.
export function lastDirectDay(days){
  let best = '';
  for(const [k, v] of Object.entries(days || {}))
    if((v.d == null ? v.n > 0 : v.d > 0) && k > best) best = k;
  return best;
}

export function mergeDays(maps){
  const out = {};
  for(const days of maps)
    for(const [k, v] of Object.entries(days || {})){
      const cur = out[k] || { n: 0, ok: 0, new: 0, lines: 0 };
      out[k] = { n: cur.n + v.n, ok: cur.ok + v.ok,
                 new: (cur.new || 0) + (v.new || 0),
                 lines: (cur.lines || 0) + (v.lines || 0) };
    }
  return out;
}

// The last `span` days that have any activity, newest first — the history screen.
// `span` is a number of days back from today, or 'all' — every day there is a record
// for, however old. 'all' walks the KEYS rather than the calendar: a year of empty days
// is a year of wasted lookups, and there is no upper bound to count down from.
export function recentDays(days, now = Date.now(), span = 30){
  const out = [];
  if(span === 'all'){
    for(const [k, v] of Object.entries(days || {})){
      if(!v || !v.n) continue;
      const [y, m, d] = k.split('-').map(Number);
      out.push({ key: k, date: new Date(y, m - 1, d), ...{ new: 0, lines: 0, ...v } });
    }
    // Keys are 'YYYY-MM-DD', so the newest is simply the largest string.
    out.sort((a, b) => b.key.localeCompare(a.key));
    return out;
  }
  for(let i = 0; i < span; i++){
    const k = dayKey(addDays(now, -i));
    const v = days[k];
    if(v && v.n) out.push({ key: k, date: addDays(now, -i), ...{ new: 0, lines: 0, ...v } });
  }
  return out;
}

// The windows the history screen offers. Strings, because 'all' is one of them and a
// select's value is a string either way; HISTORY_RANGES is what validates a value
// arriving from the folder's settings file, which another device may have written.
export const HISTORY_RANGES = ['7', '14', '30', '90', '365', 'all'];
export const historySpan = v => v === 'all' ? 'all'
  : (HISTORY_RANGES.includes(String(v)) ? Number(v) : 30);

// Consecutive days ending today. Today not being studied YET does not break the
// streak — it only breaks once a whole day has gone by with nothing in it — so the
// count may start from yesterday.
export function streak(days, now = Date.now()){
  const has = k => (days[k]?.n || 0) > 0;
  let start = 0;
  if(!has(dayKey(now))){
    if(!has(dayKey(addDays(now, -1)))) return 0;
    start = 1;
  }
  let n = 0;
  for(let i = start; ; i++){
    if(!has(dayKey(addDays(now, -i)))) break;
    n++;
  }
  return n;
}

// ---------- the order a session meets its cards in ----------
// Three groups, in this order: reviews not met today, reviews already met today, then
// moves never seen. Shuffled inside each, so no two sessions run the same way.
//
// The middle group is what makes opening a deck twice in one day worth doing. A move
// answered WRONG is due again immediately — correctly, it is the one you need — but
// with only "due first, new last" it would also lead the queue on every reopening, so
// the second and third visits of a day would open on the same handful of positions you
// had just failed. Here they wait behind the reviews you have not seen since yesterday and
// come back later in the same session. Nothing leaves the queue and nothing about the
// schedule changes: this is the order they are met in, not what is due.
//
// ---------- the new-move mix ----------
// `perTen` hoists some of the third group up among the first two, at a rate of roughly
// `perTen` new moves in every ten cards ANSWERED. 0 keeps new moves strictly last.
//
// Why it exists: with new moves strictly last, the number you learn on a given day is
// whatever you drill minus everything due — so a deck with forty reviews waiting gives
// you NONE, however long you sit there, and a bad session pushes them further back
// still, because a wrong answer re-enters tier 1.
// A rate rather than a daily quota is deliberate too — it scales with the session
// instead of with the clock, so a short sitting is not punished and a long one is not
// capped.
//
// THE TIERS ARE UNTOUCHED. This is still order, never what is due and never the
// schedule, and every card the unmixed queue holds is in this one — the hoisted moves
// are taken off the FRONT of the third group, and the rest of it follows the reviews. Do not "simplify" the tiers away on the strength of this parameter.
//
// The quota is against the running TOTAL, not against the reviews: at 2 in ten, one new
// move joins every four reviews, so ten answered cards hold eight and two. Dividing by
// the reviews alone would give two new moves per ten REVIEWS, i.e. two in twelve, and the
// setting would quietly under-deliver what its own label promises.
export function orderByFreshness(cards, progress, now = Date.now(), perTen = 0){
  const today = dayKey(now);
  const shuffle = a => a.map(v => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map(x => x[1]);
  const tier = c => {
    const p = progress[c.key];
    if(!p) return 2;
    return (p.last_review && dayKey(p.last_review) === today) ? 1 : 0;
  };
  const [stale, met, fresh] = [0, 1, 2].map(t => shuffle(cards.filter(c => tier(c) === t)));
  const reviews = [...stale, ...met];
  const rate = clampMix(perTen);
  // No rate, nothing to mix, or nothing to mix INTO: the unmixed order, to the card.
  if(!rate || !reviews.length || !fresh.length) return [...reviews, ...fresh];

  const waiting = [...fresh];
  const out = [];
  let taken = 0;
  reviews.forEach((c, i) => {
    out.push(c);
    // `owed` counts what the rate has earned once this many reviews have gone by. At 2
    // in ten the divisor is 8, so the first new move lands after the fourth review —
    // never first, which is the point of mixing rather than front-loading: a session
    // that opens on a block of unseen positions is a study session, not practice.
    const owed = Math.floor((i + 1) * rate / (10 - rate));
    while(taken < owed && waiting.length){ out.push(waiting.shift()); taken++; }
  });
  return [...out, ...waiting];
}

// ---------- learning modes ----------
// Lines should be learned incrementally: move 7 is not shown before move 6 has been,
// or on a line of 20+ moves the user meets positions with no idea where they come
// from. Three modes: Progressive (the default), Random (every unseen move at once) and
// Sequential (line mode, below).
export const LEARN_MODES = ['progressive', 'random', 'line'];
// ONE mode for every deck, `learnMode` in Settings › Training.
// The older per-deck `learnModes` is not read; `deckId` stays
// in the signature so no caller changes.
export const learnModeOf = (settings, deckId) => {   // eslint-disable-line no-unused-vars
  const m = settings?.learnMode;
  if(LEARN_MODES.includes(m)) return m;
  return settings?.lineMode === true ? 'line' : 'progressive';
};

// ---------- archived decks ----------
// For decks no longer played but worth keeping for an occasional surprise. A FLAG,
// chosen over moving folders: the deck's ids in the portable
// settings (`archived`, beside `learnModes`), so it travels in .tabiya/settings.json. Its
// files, progress and bookmarks are left exactly as they are; Restore is taking the id out.
export const archivedIds = settings =>
  (Array.isArray(settings?.archived) ? settings.archived : []).filter(x => typeof x === 'string');
export const isArchived = (settings, deckId) => archivedIds(settings).includes(deckId);
/** The new `archived` list with `deckId` in (on) or out (off), sorted so two devices agree. */
export const withArchived = (settings, deckId, on) =>
  [...new Set([...archivedIds(settings).filter(x => x !== deckId), ...(on ? [deckId] : [])])].sort();
/** Takes a deck's lines out of training sets IN PLACE (a set left empty is kept).
 *  Returns the sets it changed: [{ name, lines: how many went, empties }]. */
export function dropDeckLines(sets, deckId){
  const out = [];
  for(const x of sets){
    const keep = x.lines.filter(l => l.deck !== deckId);
    if(keep.length === x.lines.length) continue;
    out.push({ name: x.name, lines: x.lines.length - keep.length, empties: !keep.length });
    x.lines = keep;
  }
  return out;
}

// The unseen positions Progressive lets in: the first of the user's moves on a line, or one
// whose PREVIOUS move on some line has been seen (has progress). `lines` are the deck's
// own (repertoire.js), each the ordered keys of the user's decisions along one leaf. A key on
// two lines (a transposition, or the shared trunk) opens as soon as either way in is
// known. A card on no line at all is let through: it must never be locked out for good.
export function unlockedKeys(lines, progress){
  const open = new Set(), onLine = new Set();
  for(const l of lines || []){
    l.keys.forEach((k, i) => {
      onLine.add(k);
      if(i === 0 || progress[l.keys[i - 1]]) open.add(k);
    });
  }
  return { open, onLine };
}
export function progressiveGate(cards, progress, lines){
  const { open, onLine } = unlockedKeys(lines, progress);
  return cards.filter(c => progress[c.key] || open.has(c.key) || !onLine.has(c.key));
}
// The keys a just-seen position opens: the next move on every line through it.
export function nextOnLines(lines, key){
  const out = new Set();
  for(const l of lines || []){
    const i = l.keys.indexOf(key);
    if(i >= 0 && i + 1 < l.keys.length) out.add(l.keys[i + 1]);
  }
  return [...out];
}

// ---------- line mode ----------
// The optional layer over position mode, and it is a LAYER: the same cards, the same
// FSRS schedule, the same set of things due. Only the order changes — the queue is
// re-cut so that the moves of one line are met one after another, in the order they
// are played, instead of scattered through the session.
//
// Why that is worth having, given position mode is the right model: a position you can
// answer in isolation is not the same as a variation you can play. Walking a line
// answers the second question, and because consecutive cards are then consecutive
// positions, the board already does the explaining — each card opens on the position
// before the opponent's reply and plays it in (see replayPrevMove), so a line-mode
// session reads as one game rather than as a series of jump cuts.
//
// The priority order is still orderByFreshness's — due before new — and it decides
// which LINE is walked next: the first card of the ordinary queue picks its line, that
// whole line's waiting cards are emitted in move order, and the process repeats with
// whatever is left. So nothing is promoted or demoted by being on a long line, and the
// due work still comes first.
//
// A card sits on many lines (every line through the trunk shares its early moves), and
// it is emitted ONCE, on the first line that claims it. Later lines therefore start
// part-way down, which is correct: you have just played the moves they share.
//
// Returns { order, marks } — `marks` is Map(key -> { step, of, line }) so the drill can
// say where in the walk you are. It is a second return value rather than a field
// written onto the cards, because those objects are the deck record's own.
//
// `perTen` reaches this through the priority order and NOT by splicing new moves into
// a walk — a walk is contiguous by contract (the smoke test pins it), and a new move
// dropped into the middle of one would break the very thing line mode is for. Hoisting a
// new move in the priority order instead promotes the LINE it sits on, which is the right
// answer here: in line mode you learn a new line, not a new position.
export function orderByLines(cards, progress, lines, now = Date.now(), perTen = 0){
  const order = orderByFreshness(cards, progress, now, perTen);
  const pool = new Map(order.map(c => [c.key, c]));

  // key -> the lines through it, as indices. Built once; without it every card would
  // rescan every line, which on a forty-file deck is thousands of lines per card.
  const through = new Map();
  (lines || []).forEach((l, i) => {
    for(const k of l.keys){
      if(!through.has(k)) through.set(k, []);
      through.get(k).push(i);
    }
  });

  // A trunk position can be on hundreds of lines, and scoring all of them to pick the
  // longest walk costs more than the difference is worth. The first few are enough:
  // they are the lines the walk found first, so they are the ones the files lead with.
  const CONSIDER = 24;

  const out = [], marks = new Map();
  let lineNo = 0;
  for(const c of order){
    if(!pool.has(c.key)) continue;
    let best = null, bestN = -1;
    for(const i of (through.get(c.key) || []).slice(0, CONSIDER)){
      const n = lines[i].keys.reduce((sum, k) => sum + (pool.has(k) ? 1 : 0), 0);
      if(n > bestN){ bestN = n; best = lines[i]; }
    }
    if(!best){                       // a card on no line at all: met on its own
      out.push(c); pool.delete(c.key);
      continue;
    }
    lineNo++;
    const run = best.keys.map(k => pool.get(k)).filter(Boolean);
    run.forEach((card, i) => {
      marks.set(card.key, { step: i + 1, of: run.length, line: lineNo });
      out.push(card);
      pool.delete(card.key);
    });
  }
  return { order: out, marks };
}

export function reviewsOn(days, when){
  return days[dayKey(when)]?.n || 0;
}

// ---------- daily goal ----------
// Progress towards the goal set in Settings. EVERY move answered today counts, new or
// repeat: the goal exists to reward turning up, and a "new moves only" goal becomes
// unreachable the day a deck is fully learned — which would punish exactly the person
// who finished it. `pct` is capped at 100 for the ring, `done` never is: passing the
// goal should show, not vanish.
export function dailyGoal(days, now = Date.now(), target = 0){
  const done = reviewsOn(days, now);
  const t = Math.max(0, Math.round(target) || 0);
  return {
    done, target: t,
    on: t > 0,
    met: t > 0 && done >= t,
    pct: t > 0 ? Math.min(100, Math.round(done / t * 100)) : 0
  };
}

// ---------- new moves today ----------
// The third ring in the drill header: how many new moves were learned today. So `count`
// is what the ring PRINTS — a plain tally of moves met for the first time today, across
// the whole repertoire like the goal beside it, never this deck alone.
//
// The arc is the ratio: what share of today's answers were new, measured against the
// mix the user set. Full ring = you are getting the mix you asked for. It is a share and
// not a count on purpose — a count would need a daily quota, which is ruled out (the
// mix must not depend on a 24-hour period).
//
// `pct` is capped at 100 and `count` never is, the same rule the goal ring follows:
// beating the mix should show, not wrap around to nothing. With no mix set the arc falls
// back to a 2-in-10 reference so the ring still says something; DEFAULT_MIX_REF is that
// reference and nothing schedules by it.
export const DEFAULT_MIX_REF = 2;

// The one place a newMix value is made safe. The settings file travels in the repertoire
// folder, so this number can arrive from another device, from a hand edit, or from a
// build that offered a different range — the same reason `historySpan` exists. Anything
// unreadable becomes 0 (new moves strictly last) rather than a guess.
export const MAX_MIX = 5;
export function clampMix(v){
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_MIX, Math.max(0, n)) : 0;
}

export function newMixToday(days, now = Date.now(), perTen = 0){
  const d = days[dayKey(now)] || {};
  const count = d.new || 0, done = d.n || 0;
  const per = clampMix(perTen) || DEFAULT_MIX_REF;
  const want = done * per / 10;
  return {
    count, done, per,
    // Today's own ratio, for the words under the ring. Null before anything is answered:
    // "0 in every 0" is not a share, it is a day that has not started.
    share: done ? count / done : null,
    pct: want > 0 ? Math.min(100, Math.round(count / want * 100)) : 0
  };
}

// The last `span` days against the daily goal, OLDEST first — the little bar chart in
// the streak tile. One entry per day whether or not it was studied, because
// the gaps are the point: a week with two blanks in it should look like a week with two
// blanks in it.
//
// `pct` is capped at 100: a day you doubled the goal is a full bar, not a bar twice as
// tall as the tile. `met` carries the difference in color instead.
//
// With no goal set (target 0) there is nothing to be a percentage OF, so the bars are
// scaled to the BUSIEST day in the window instead and `met` is never true. The tile then
// says "here is the shape of your week", which is still worth the space — and it is the
// only honest thing to draw, since "Set it to 0 to hide it" hides the goal card, not this.
export function goalDays(days, now = Date.now(), span = 7, target = 0){
  const t = Math.max(0, Math.round(target) || 0);
  const out = [];
  for(let i = span - 1; i >= 0; i--){
    const date = addDays(now, -i);
    const v = days[dayKey(date)];
    out.push({ key: dayKey(date), date, n: v?.n || 0 });
  }
  const busiest = Math.max(1, ...out.map(d => d.n));
  for(const d of out){
    d.pct = t > 0 ? Math.min(100, Math.round(d.n / t * 100))
                  : Math.round(d.n / busiest * 100);
    d.met = t > 0 && d.n >= t;
  }
  return out;
}

// Accuracy over the last `span` days, or all time when span is null.
export function accuracy(days, now = Date.now(), span = null){
  let n = 0, ok = 0;
  if(span === null){
    for(const v of Object.values(days)){ n += v.n; ok += v.ok; }
  } else {
    for(let i = 0; i < span; i++){
      const v = days[dayKey(addDays(now, -i))];
      if(v){ n += v.n; ok += v.ok; }
    }
  }
  return { n, ok, pct: n ? Math.round(ok / n * 100) : null };
}

// Everything the deck detail screen shows, in one call.
export function deckSummary(deck, progress, history, now = Date.now(), opts = {}){
  const days = history?.days || {};
  const breakdown = deckBreakdown(deck, progress, now, opts.mode);
  // The pace comes from the caller when it has the whole picture: new moves are learned
  // out of ONE daily budget shared by every deck, so a per-deck pace measured from a
  // per-deck tally would be far too slow whenever more than one deck is being studied.
  const pace = opts.pace !== undefined ? opts.pace : newPace(days, now).perDay;
  return {
    breakdown,
    lines: lineBreakdown(deck, progress),
    forecast: forecast(deck, progress, now),
    streak: streak(days, now),
    today: reviewsOn(days, now),
    accuracyAll: accuracy(days, now, null),
    accuracy7: accuracy(days, now, 7),
    eta: timeToLearn(breakdown.new, pace, opts.target || 0)
  };
}

// ================================================================
// Deck ordering
// ================================================================
// How the home screen orders deck cards. The color split is NOT part of this: White
// always sits above Black, whatever is chosen, because that is the grouping users
// navigate by — the sort orders decks INSIDE each block. It is sticky, because a sort
// you have to re-choose every launch is a sort you stop using.
//
// Rows are the home screen's own shape: { deck, b, lastPlayed }, where `b` is a
// deckBreakdown and `lastPlayed` is the newest day with a review in it as
// 'YYYY-MM-DD'. Day resolution is all the tallies hold, and it is enough — the question
// is "which deck have I been neglecting", not "which did I touch at four o'clock".
// 'color': White above Black, alphabetical inside each. A SORT rather than a rule,
// because the decks are one list — see renderHome. Kept first in the list because it is the
// only one that also groups, and the home screen draws the color headings under it.
// 'analysis' puts the decks the engine has not finished measuring first — rows
// carry `analyzed`: true, false, or null while the marker scan has not landed yet, which
// sorts with the unfinished ones rather than claiming a deck is done.
// `analyzed` may be main.js's deckAnalysis record ({ analyzed, pct, … }), and the
// least analyzed deck then comes first — 12% before 80%, both before a finished one.
export const DECK_SORTS = ['color', 'alpha', 'completion', 'recent', 'analysis'];

// Then by the second pass, "with 2nd best" (otherwise the sort does nothing once every
// deck reads 100% evaluated). Evaluated % counts first, 2nd best breaks the tie.
const analyzedRank = a => a == null ? 0 : typeof a === 'boolean' ? (a ? 101 : 0)
                        : (a.analyzed ? 101 : (a.pct || 0)) * 1000 + (a.secondsPct ?? 0);

export function sortDecks(rows, how){
  const byName = (a, b) => a.deck.opening.localeCompare(b.deck.opening);
  const out = [...rows];
  if(how === 'color')
    // White before Black, and nothing else about the deck enters into it: this sort's
    // whole job is to separate the two color blocks.
    out.sort((a, b) => (a.deck.color === b.deck.color ? 0 : a.deck.color === 'w' ? -1 : 1)
                       || byName(a, b));
  else if(how === 'completion')
    // Most complete first, so the deck about to be finished is at the top. Ties fall
    // back to name, or two decks at 0% would shuffle about between launches.
    out.sort((a, b) => (b.b.seenPct - a.b.seenPct) || byName(a, b));
  else if(how === 'recent')
    // Never-played decks sort LAST, not first: an empty string wins a descending
    // comparison, so the naive version puts everything you have not started on top —
    // the exact opposite of what "recently played" means.
    out.sort((a, b) => (b.lastPlayed || '').localeCompare(a.lastPlayed || '') || byName(a, b));
  else if(how === 'analysis')
    out.sort((a, b) => analyzedRank(a.analyzed) - analyzedRank(b.analyzed) || byName(a, b));
  else
    out.sort(byName);
  return out;
}
