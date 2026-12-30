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

// Anything that is not UTF-8 is read as Windows-1252, and written back byte for byte, whatever
// it is. Before SAVING such a text as UTF-8 it must really be Windows-1252, or it would be
// garbled for good. These say it is not:
//   - NUL (UTF-16), or one of the five bytes Windows-1252 leaves undefined;
//   - a UTF-8 pair read as two characters ("Ã©"): a UTF-8 file with a stray byte in it;
//   - four accented letters in a row (Cyrillic, Greek);
//   - ¹, ³ or ¿ inside a word (ą, ł and ż in Windows-1250).
// It cannot tell every encoding, so the question also shows some of the text (sample1252).
const NOT_1252 = [
  /[\0\u0081\u008D\u008F\u0090\u009D]/,
  /[ÂÃ][\u0080-\u00BF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/,
  /[À-ÖØ-öø-ÿ]{4}/,
  /[A-Za-z][¹³¿][a-z]/
];
export const looks1252 = text => !NOT_1252.some(re => re.test(text));

/** A few words around the first character of `text` that is not plain ASCII. */
export function sample1252(text){
  const at = text.search(/[^\0-\x7F]/);
  if(at < 0) return '';
  const from = Math.max(0, at - 30), cut = text.slice(from, at + 40);
  const head = cut.slice(0, at - from).split(/[\r\n{}"]/).pop(), tail = cut.slice(at - from).split(/[\r\n{}"]/)[0];
  return (head + tail).trim();
}
