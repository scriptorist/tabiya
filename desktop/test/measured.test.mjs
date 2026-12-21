// Node test for the deck run's search order (app/desktop/measured.js › backwardOrder).
//   node test/measured.test.mjs
//
// One engine keeps its hash, so a deck is searched BACKWARDS along its lines and a
// branch point only after every branch through it. That is what this pins down.
import { backwardOrder } from '../app/desktop/measured.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));
const pos = (key, n) => ({ key, fen: `x w - - 0 ${n}` });

// a → b → c        (line 0)
//       ↘ d → e    (line 1: branches after b)
// a → f            (line 2: branches after a)
const lines = [{ keys: ['a', 'b', 'c'] }, { keys: ['a', 'b', 'd', 'e'] }, { keys: ['a', 'f'] }];
const P = { a: pos('a', 2), b: pos('b', 3), c: pos('c', 4), d: pos('d', 4), e: pos('e', 5), f: pos('f', 3) };
const order = backwardOrder(lines, Object.values(P)).map(p => p.key).join('');

console.log('\nbackwards along the lines');
ok(order === 'cedbfa', `post-order: ${order}`);
const at = k => order.indexOf(k);
ok(at('b') > at('c') && at('b') > at('e'), 'a branch point comes after all its branches');
ok(at('a') === order.length - 1, 'the root comes last');

console.log('\nonly what is asked, nothing lost');
const some = backwardOrder(lines, [P.a, P.d, P.f]).map(p => p.key).join('');
ok(some === 'dfa', `skipped positions stay skipped: ${some}`);
const extra = backwardOrder(lines, [P.c, pos('z', 9), pos('y', 1)]).map(p => p.key).join('');
ok(extra === 'cyz', `positions on no line go last, earliest first: ${extra}`);
ok(backwardOrder(undefined, [P.b, P.a]).map(p => p.key).join('') === 'ab', 'no lines stored: earliest first');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
