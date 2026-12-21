// Node test for board-home.js: the board screens' parts go into the wide columns and come back.
//   node test/board-home.test.mjs
//
// The case it pins down: crossing 860 px back to the narrow layout must not throw in insertBefore
// after Explore or a Review screen has been open, though the board's next sibling (its material
// row) follows the board into the column. A tiny fake DOM, enough for the calls
// the module makes; insertBefore throws as the real one does.
import { liftNode, putBack } from '../app/desktop/board-home.js';

let pass = 0, fail = 0;
const ok = (c, label) => c ? (pass++, console.log('  ok  ' + label))
                           : (fail++, console.log('  FAIL ' + label));

class N {
  constructor(name){ this.name = name; this.parentNode = null; this.children = []; this.ownerDocument = doc; }
  get nextSibling(){ const p = this.parentNode; return p ? p.children[p.children.indexOf(this) + 1] || null : null; }
  detach(){ if(this.parentNode){ this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } }
  insertBefore(n, ref){
    if(ref && ref.parentNode !== this) throw new Error('NotFoundError: not a child of this node');
    n.detach();
    const i = ref ? this.children.indexOf(ref) : this.children.length;
    this.children.splice(i, 0, n); n.parentNode = this; return n;
  }
  appendChild(n){ return this.insertBefore(n, null); }
  removeChild(n){ if(n.parentNode !== this) throw new Error('NotFoundError'); n.detach(); return n; }
  after(n){ this.parentNode.insertBefore(n, this.nextSibling); }
}
const doc = { createComment: t => new N('#' + t) };
const names = n => n.children.map(c => c.name).join(',');

console.log('\nthe board and its material row');
{
  const sec = new N('sec'), col = new N('col');
  for(const k of ['info', 'board', 'matrow', 'say']) sec.appendChild(new N(k));
  const [info, board, matrow] = sec.children;
  // The naive way: remember parent and next sibling.
  const old = { parent: sec, before: board.nextSibling };
  const spots = [liftNode(info), liftNode(board)];
  col.appendChild(info); col.appendChild(board);
  board.after(matrow);                        // material.js keeps its row under the board
  ok(names(col) === 'info,board,matrow', 'the material row followed the board into the column');
  let threw = false;
  try { old.parent.insertBefore(board, old.before); } catch { threw = true; }
  ok(threw, 'the remembered next sibling would throw');
  threw = false;
  try { for(const s of spots) putBack(s); } catch { threw = true; }
  ok(!threw, 'putting back does not throw');
  ok(names(sec) === 'info,board,say', 'each part is back in its own place, with no marker left');
  ok(names(col) === 'matrow', 'the column keeps only what other code put there');
}

console.log('\nput back in any order');
{
  const sec = new N('sec'), col = new N('col');
  for(const k of ['a', 'b', 'c', 'd']) sec.appendChild(new N(k));
  const [a, b, c] = sec.children;
  const spots = [liftNode(a), liftNode(b), liftNode(c)];
  for(const n of [c, a, b]) col.appendChild(n);
  for(const s of [spots[1], spots[2], spots[0]]) putBack(s);
  ok(names(sec) === 'a,b,c,d', 'the order does not depend on the order of putting back');
}

console.log('\na marker that is gone');
{
  const sec = new N('sec'), col = new N('col');
  for(const k of ['a', 'b']) sec.appendChild(new N(k));
  const a = sec.children[0];
  const spot = liftNode(a);
  col.appendChild(a);
  spot.mark.detach();                         // the container was rebuilt meanwhile
  putBack(spot);
  ok(a.parentNode === sec, 'the part goes back to its old parent all the same');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
