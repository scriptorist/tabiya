// Node test for the keyboard table (app/desktop/keys.js). No Electron, no DOM.
//   node test/keys.test.mjs
//
// The letters are a deliberate rule: chosen by hand, one place each, and they never move. What
// can break that is a table edit that gives two controls of one screen the same letter,
// or a fallback that is not deterministic — so those are what this pins down. Whether a
// letter finds its control on screen was checked in the running app over CDP.
import { SCOPES, SCREEN_NAMES, assignKeys, normKey, headerFor, areaRows } from '../app/desktop/keys.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

console.log('\nthe table');
for(const s of SCREEN_NAMES) ok(!!SCOPES[s], `screen "${s}" has a table`);
for(const [name, s] of Object.entries(SCOPES)){
  const keys = s.keys.map(k => k.key);
  const acts = (s.list?.actions || []).map(k => k.key);
  ok([...keys, ...acts].every(k => /^[A-Z]$/.test(k)), `${name}: every key is one letter A–Z`);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  ok(!dup, `${name}: no letter twice among the screen's keys${dup ? ` (${dup})` : ''}`);
  const dupA = acts.find((k, i) => acts.indexOf(k) !== i);
  ok(!dupA, `${name}: no letter twice among a card's keys${dupA ? ` (${dupA})` : ''}`);
  const clash = acts.find(k => keys.includes(k));
  ok(!clash, `${name}: a card's keys do not reuse the screen's${clash ? ` (${clash})` : ''}`);
  ok(s.keys.every(k => k.sel && k.label), `${name}: every entry has a selector and a label`);
}
ok(headerFor('home').find(k => k.key === 'A')?.sel === '#anqueuebtn', 'home: Alt+A is the analysis queue');
ok(SCOPES.deck.keys.find(k => k.key === 'E')?.sel === '#deckexplore' && !SCOPES.deck.keys.some(k => k.sel === '#deckstart'), 'deck: Alt+E is Explore, no Train');
ok(!SCOPES.home.list, 'home: no card ring, the arrows walk the buttons');
ok(SCOPES.home.keys.find(k => k.key === 'T')?.sel === '#homego .learnall', 'home: Alt+T trains every deck');
ok(SCOPES.pick.keys.find(k => k.key === 'T')?.sel === '#pickgo', 'pick: Alt+T trains the set on its page');
ok(SCOPES.pick.list?.open === '.settrain' && SCOPES.pick.list.digits === false, 'pick: Enter trains the ringed set, no Alt+1…9');
ok(SCOPES.bookmarks.list?.digits === false, 'bookmarks: no Alt+1…9 (dozens of cards)');
ok(SCOPES.drill.keys.find(k => k.key === 'N')?.sel === '#next', 'drill: Alt+N is Next');

console.log('\nassignKeys');
{
  const items = [{ key: 'A', label: 'Alpha' }, { key: 'B', label: 'Beta' }];
  ok(assignKeys(items).join() === 'A,B', 'free keys are taken as written');
}
{
  // Two lock buttons (one `all` entry) before Practice: the second lock falls back to its
  // alt, and Practice keeps P whatever comes before it.
  const items = [{ key: 'L', label: 'Lock 5.Nf3', alts: ['K'] },
                 { key: 'L', label: 'Lock 5.Nc3', alts: ['K'] },
                 { key: 'P', label: 'Practice this variant' }];
  ok(assignKeys(items).join() === 'L,K,P', 'a second match takes its alt (got ' + assignKeys(items).join() + ')');
}
{
  // An earlier duplicate must not steal a LATER entry's own letter: static letters never move.
  const items = [{ key: 'E', label: 'Edit' }, { key: 'E', label: 'Edit second' },
                 { key: 'S', label: 'Save' }];
  const got = assignKeys(items);
  ok(got[2] === 'S', 'a later fixed letter is kept from an earlier duplicate');
  ok(got[1] && got[1] !== 'E' && got[1] !== 'S', `the duplicate gets a free letter (${got[1]})`);
  ok(assignKeys(items).join() === got.join(), 'the fallback is deterministic');
}
{
  // Without alts the label's word initials come first, then its other letters.
  const got = assignKeys([{ key: 'D', label: 'Delete' }, { key: 'D', label: 'Delete this one' }]);
  ok(got.join() === 'D,T', `label initials are the first fallback (got ${got.join()})`);
}
{
  const got = assignKeys([{ key: 'A', label: 'Analyze' }], ['A', '1']);
  ok(got[0] !== 'A', 'letters already taken (the screen\'s, for a card) are respected');
}
{
  const many = Array.from({ length: 30 }, () => ({ key: 'X', label: 'x' }));
  const got = assignKeys(many);
  ok(new Set(got.filter(Boolean)).size === got.filter(Boolean).length, 'no letter is ever given twice');
  ok(got.filter(Boolean).length === 26 && got.slice(26).every(k => k === null),
     'past 26 controls the rest get no letter rather than a repeat');
}

console.log('\nnormKey');
ok(normKey({ code: 'KeyS', key: 's' }) === 'S', 'KeyS → S');
ok(normKey({ code: 'KeyS', key: 'ß' }) === 'S', 'the physical key wins over what Alt made of it');
ok(normKey({ code: 'Digit3', key: '·' }) === '3', 'Digit3 → 3 (Spanish layout, Shift row)');
ok(normKey({ code: 'Numpad7', key: '7' }) === '7', 'Numpad7 → 7');
ok(normKey({ code: 'Digit0', key: '0' }) === null, '0 is not a list key');
ok(normKey({ code: 'Semicolon', key: 'ñ' }) === null, 'ñ is not a key');
ok(normKey({ code: '', key: 'e' }) === 'E', 'no code: e.key is the fallback');

console.log('\nthe top bar on every screen; the F1 cards');
{
  const letters = n => headerFor(n).map(k => k.key).join('');
  ok(letters('home') === 'LBA', 'home: three doors by letter, Learning · Bookmarks · Analysis (Settings is Ctrl+,)');
  ok(letters('bookmarks').includes('B') || SCOPES.bookmarks.keys.some(k => k.key === 'B'), 'bookmarks: B is a door unless the screen has its own');
  ok(!letters('analysis').includes('A') && letters('analysis').includes('L'), 'analysis: its own Alt+A wins, Alt+L is the door');
  ok(!letters('analysis').includes('B'), 'analysis: the queue section\'s own B wins');
  ok(letters('intro') === '' && letters('analyze') === '' && letters('comments') === '', 'no doors on the welcome screen or an overlay');
  for(const n of SCREEN_NAMES){
    const own = new Set([...SCOPES[n].keys, ...(SCOPES[n].list?.actions || [])].map(k => k.key));
    if(headerFor(n).some(k => own.has(k.key))) ok(false, `${n}: a door shares a letter with the screen`);
  }
  ok(areaRows('tree').board && areaRows('compare').board && !areaRows('home').board, 'board screens get Home / End and the wheel');
  ok(areaRows('analysis').list.some(r => r[0] === 'Ctrl+Z') && areaRows('analysis').list.some(r => r[0] === 'Ctrl+A'), 'Analysis lists its keys and the queue\'s');
  const plain = /^(Enter|Esc|[↑↓←→]|← \/ →|↑ \/ ↓)$/;
  ok(SCREEN_NAMES.every(n => Object.values(areaRows(n)).flat().every(([k]) => !plain.test(k))), 'no self-explaining key on a card');
}

// Letters deliberately left out
{
  const home = Object.fromEntries(SCOPES.home.keys.map(k => [k.key, k.sel]));
  ok(!headerFor('home').some(k => k.sel === '#gosettings') && home.S === '#decksortsel', 'home: Settings has no Alt letter (Ctrl+,), S is Sort');
  ok(!SCOPES.bookmarks.list.actions?.length, 'bookmarks: no ringed-card letters (no delete by keyboard)');
  ok(!SCOPES.tree.keys.some(k => k.key === 'S'), 'explorer: no letter for the start position');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
