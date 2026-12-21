// Version guard: run by vite.config at every `vite build`.
//
// RELEASES.txt (next to this file) lists every version built, one per line:
// "<versionName>\t<versionCode>". A build must either repeat the last line exactly (a
// rebuild of the same version) or move BOTH numbers up, and then its line is added.
// Anything else stops the build: a number bumped in one place and not the other, a
// version name that went backwards, or a code reused for a different name.
// The dev server never runs it (only `vite build` does).
import { readFileSync, appendFileSync, existsSync } from 'node:fs';

const parse = v => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if(!m) throw new Error(`version guard: "${v}" is not MAJOR.MINOR.PATCH`);
  return m.slice(1).map(Number);
};
const cmp = (a, b) => { for(let i = 0; i < 3; i++) if(a[i] !== b[i]) return a[i] - b[i]; return 0; };

// codeMayStay: the desktop, whose build number is the Android build its frontend came from,
// so a desktop-only release moves the version and keeps the build (it may never go down).
export function guardVersion(ledgerUrl, name, code, { codeMayStay = false } = {}){
  const n = parse(name);
  if(!Number.isInteger(code) || code < 1) throw new Error(`version guard: build number "${code}" is not a positive integer`);
  const rows = existsSync(ledgerUrl)
    ? readFileSync(ledgerUrl, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    : [];
  const last = rows.at(-1);
  if(last){
    const [lName, lCode] = last.split('\t');
    if(lName === name && Number(lCode) === code) return 'same';
    const codeOk = codeMayStay ? code >= Number(lCode) : code > Number(lCode);
    if(!(cmp(n, parse(lName)) > 0 && codeOk))
      throw new Error(`version guard: ${name} (build ${code}) does not follow ${lName} (build ${lCode}). `
        + (codeMayStay ? 'The version must go up and the build number may not go down' : 'Both the version and the build number must go up together') + ' (see RELEASES.txt).');
  }
  appendFileSync(ledgerUrl, (rows.length ? '' : '# Every version built: name<TAB>build. Written by version-guard.mjs; do not edit by hand.\n')
    + `${name}\t${code}\n`);
  return 'new';
}
