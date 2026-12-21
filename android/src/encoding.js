// encoding.js — the two encodings a PGN can come in, for the backends that decode bytes
// in JavaScript (the web one; the desktop's folder.js and the Android plugin do the same
// in Node and Java).
//
// UTF-8 when the bytes are valid UTF-8, else Windows-1252: the encoding of older Windows
// chess tools, and a superset of the Latin-1 the 1994 PGN standard names. A BOM is kept in
// the text (ignoreBOM), so a write puts back what was read.
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const cp1252 = new TextDecoder('windows-1252');

/** bytes (ArrayBuffer | Uint8Array) -> { text, enc: 'utf8' | 'cp1252' } */
export function decodePgn(bytes){
  try { return { text: utf8Strict.decode(bytes), enc: 'utf8' }; }
  catch { return { text: cp1252.decode(bytes), enc: 'cp1252' }; }
}

let table = null;
/** text -> Uint8Array in Windows-1252; throws "TABIYA_NOT_1252: …" for a character it lacks. */
export function encode1252(text){
  if(!table){
    table = new Map();
    for(let b = 0; b < 256; b++) table.set(cp1252.decode(Uint8Array.of(b)), b);
  }
  const out = new Uint8Array(text.length);
  let n = 0;
  for(const ch of text){
    const b = table.get(ch);
    if(b === undefined) throw new Error(`TABIYA_NOT_1252: "${ch}" cannot be saved in Windows-1252.`);
    out[n++] = b;
  }
  return out.subarray(0, n);
}

/** The bytes to write for `text` in `enc` ('cp1252', else UTF-8). */
export const encodePgn = (text, enc) => enc === 'cp1252' ? encode1252(text) : new TextEncoder().encode(text);
