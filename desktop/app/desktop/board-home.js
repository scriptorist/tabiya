// Moving a part of a board screen into a wide-layout column and putting it back where it was.
//
// The place is held by a comment node left where the part stood, not by its parent and next
// sibling: other code moves those neighbors while the part is away (the material row under
// the board follows the board into the column), and a remembered sibling that has moved makes
// insertBefore throw on the way back.

/** Leave a marker where `node` is; returns what putBack() needs. The caller then moves `node`. */
export function liftNode(node){
  const parent = node.parentNode;
  const mark = node.ownerDocument.createComment('wide:' + (node.id || ''));
  parent.insertBefore(mark, node);
  return { node, mark, parent };
}

/** Put the node back at its marker and drop the marker. A marker that is gone (its container
 *  was rebuilt) falls back to the end of the old parent, so the node is never lost. */
export function putBack({ node, mark, parent }){
  const at = mark.parentNode;
  if(at){
    at.insertBefore(node, mark);
    at.removeChild(mark);
  } else if(parent){
    parent.appendChild(node);
  }
}
