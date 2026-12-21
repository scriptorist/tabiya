// Node test for the pure half of the prepared bookmark analysis (app/desktop/prepared-core.js).
//   node test/prepared.test.mjs
//
// What breaks it silently is a number that reads differently from a live search — a mate
// scored the pool's way (cp: null) where the Analyze screen compares engine.js's way — or
// a record served for a question the bookmark no longer asks. Those are pinned here; that
// the screen finds the answers was checked in the running app.
import { toEngineResult, preparedState, answersTarget, kindSeconds } from '../app/desktop/prepared-core.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

console.log('\nthe pool answer, in engine.js\'s shape');
const p = { depth: 26, terminal: false, lines: [
  { depth: 26, uci: 'e2e4', pv: ['e2e4', 'e7e5', 'g1f3'], cp: 31, mate: null },
  { depth: 26, uci: 'd2d4', pv: ['d2d4', 'd7d5'], cp: 25, mate: null }] };
const r = toEngineResult(p);
ok(r.cp === 31 && r.mate === null && r.best === 'e2e4' && r.depth === 26, 'top line on top');
ok(r.pv.join(' ') === 'e2e4 e7e5 g1f3', 'its pv kept');
ok(r.lines.length === 2 && r.lines[1].uci === 'd2d4' && r.lines[1].cp === 25 && !('pv' in r.lines[1]),
   'lines as { uci, cp, mate }');
const m = toEngineResult({ depth: 26, lines: [{ depth: 26, uci: 'h5f7', pv: ['h5f7'], cp: null, mate: 1 },
                                              { depth: 26, uci: 'a2a3', pv: ['a2a3'], cp: null, mate: -3 }] });
ok(m.cp === 99999 && m.mate === 1, 'mate in 1 scored as parseScore does (99999)');
ok(m.lines[1].cp === -99997 && m.lines[1].mate === -3, 'being mated in 3 scored −99997');
ok(toEngineResult({ ...p, capped: true }) === null, 'a capped search is never kept');
ok(toEngineResult({ cancelled: true }) === null, 'a cancelled one neither');
ok(toEngineResult({ error: 'x' }) === null, 'nor a failed one');
ok(toEngineResult({ lines: [], depth: 0, terminal: true }).lines.length === 0, 'a finished position: no lines');
ok(toEngineResult({ ...p, lines: [{ ...p.lines[0], pv: Array(40).fill('e2e4') }] }).pv.length === 24, 'pv trimmed to 24');

console.log('\nwhich record answers which screen');
const rec = { fenKey: 'K1', mineSans: ['Nf3'], depth: 26, tag: 'nat-sf19' };
const at = { depth: 26, tag: 'nat-sf19' };
ok(preparedState(rec, { fenKey: 'K1', mineSans: ['Nf3'] }, at) === 'ready', 'same question, depth, engine: ready');
ok(preparedState(rec, { fenKey: 'K1', mineSans: ['Nf3'] }, { ...at, depth: 24 }) === 'depth', 'another depth: kept, not used');
ok(preparedState(rec, { fenKey: 'K1', mineSans: ['Nf3'] }, { ...at, tag: 'nat-sf20' }) === 'engine', 'another Stockfish: not used');
ok(preparedState(rec, { fenKey: 'K2', mineSans: ['Nf3'] }, at) === null, 'a moved fix point: not this question');
ok(preparedState(rec, { fenKey: 'K1', mineSans: ['Nc3'] }, at) === null, 'the user\'s move changed: not this question');
ok(preparedState(null, { fenKey: 'K1', mineSans: ['Nf3'] }, at) === null, 'no record: nothing');
ok(answersTarget({ fenKey: 'K', mineSans: ['c6', 'Nc6'] }, { fenKey: 'K', mineSans: ['Nc6', 'c6'] }),
   'a conflict\'s two replies in either order');


// The estimate per bookmark kind, from the files' own TabiyaMs.
{
  const m = (bmId, ms, extra = {}) => ({ bmId, ms, depth: 26, tag: 'nat-sf19', at: '2026-11-20T01:00:00Z', ...extra });
  const kinds = { w1: 'won', w2: 'won', w3: 'won', e1: 'engine', e2: 'engine', s1: 'short' };
  const ks = kindSeconds([m('w1', 600000), m('w2', 900000), m('w3', 780000), m('e1', 60000), m('e2', 120000),
    m('s1', 30000), m('e1x', 999000, { depth: 20 }), m('w9', 5000, { tag: 'other' }), m('w8', 5000, { at: '2026-10-01' })],
    id => kinds[id] || (id === 'w9' || id === 'w8' ? 'won' : null), 26, 'nat-sf19');
  ok(ks.get('won') === 760, 'kind times: the mean of that kind (other depth, tag, older runs left out)');
  ok(ks.get('engine') === 90, 'kind times: another kind on its own');
  ok(!ks.has('short'), 'kind times: one file is not enough');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
