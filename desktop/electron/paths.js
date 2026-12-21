// Every path the renderer sends is relative to the repertoire root and arrives over
// IPC, so it is untrusted by construction. Resolving it here — once, in one function
// every handler goes through — is what stops "../../.ssh/id_rsa" from being a valid
// PGN path. The renderer is our own code today; it is a Chromium loading local files
// tomorrow, and this is cheap enough to not be worth reasoning about twice.
const path = require('node:path');

function within(root, rel){
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if(abs !== base && !abs.startsWith(base + path.sep))
    throw new Error(`path escapes the repertoire folder: ${rel}`);
  return abs;
}

module.exports = { within };
