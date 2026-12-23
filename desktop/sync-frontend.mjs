#!/usr/bin/env node
// Copy the shared frontend from ../android into app/ before every build, test and dev run
// (package.json's pre* scripts call this, so nobody has to remember it).
//
// The phone app and the desktop app are the same app: android/ holds the screens, and
// the desktop adds only what lives in app/desktop/ and electron/. The copy is generated,
// never edited, and git-ignored: app/src/, app/public/, app/index.html and
// app/SYNCED-FROM-ANDROID. A change to a shared screen is made in android/ and arrives
// here at the next build.
//
// Written in Node rather than shell so that it runs the same on Windows, macOS and Linux.
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.TABIYA_ANDROID || join(HERE, '..', 'android');
const APP = join(HERE, 'app');

if (!existsSync(join(SRC, 'src'))) {
  console.error(`sync-frontend: no shared frontend at ${SRC}/src`);
  process.exit(1);
}

for (const dir of ['src', 'public']) {
  rmSync(join(APP, dir), { recursive: true, force: true });
  if (existsSync(join(SRC, dir))) cpSync(join(SRC, dir), join(APP, dir), { recursive: true });
}

// The notices and the license: the app shows the first, the installers carry both.
for (const file of ['THIRD-PARTY-NOTICES.txt', 'LICENSE']) cpSync(join(SRC, '..', file), join(HERE, file));

// Two rewrites of index.html, both checked, because a replace that silently matches
// nothing is how a copy quietly loses a feature.
//
// 1. The entry point. Electron has to register its filesystem backend BEFORE main.js
//    runs, so index.html loads app/desktop/entry.js, which registers and then imports
//    main.js.
// 2. A content-security policy. The packaged app is loaded over file://, where
//    Electron's own onHeadersReceived never fires: a CSP set there is a no-op that looks
//    like protection. A meta tag is the one that applies, and it is injected here rather
//    than added to the Android index.html, which has a WebView's rules and no reason to
//    carry a desktop policy.
//    ⚠️ 'wasm-unsafe-eval' is required by engine builds compiled to WebAssembly; without
//    it the only symptom is a card that says "thinking…" for ever.
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

let html = readFileSync(join(SRC, 'index.html'), 'utf8');
html = html.replace('src="/src/main.js"', 'src="/desktop/entry.js"');
html = html.replace('<meta charset="utf-8" />',
  `<meta charset="utf-8" />\n  <meta http-equiv="Content-Security-Policy" content="${CSP}" />`);
if (!html.includes('desktop/entry.js')) {
  console.error('sync-frontend: the entry-point rewrite did not apply (index.html has changed shape)');
  process.exit(1);
}
if (!html.includes('Content-Security-Policy')) {
  console.error('sync-frontend: the CSP was not injected (index.html has changed shape)');
  process.exit(1);
}
writeFileSync(join(APP, 'index.html'), html);

let rev = 'unknown';
try {
  rev = execFileSync('git', ['-C', SRC, 'rev-parse', '--short', 'HEAD'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch { /* not a git checkout: a release tarball, for example */ }

writeFileSync(join(APP, 'SYNCED-FROM-ANDROID'), `Everything in app/src/, app/public/ and app/index.html is a copy of ../android,
made by sync-frontend.mjs before every build. Do not edit it here: edit it in
android/, or the next build silently reverts your work.

commit   ${rev}
synced   ${new Date().toISOString()}

index.html differs from its original in two places: the module entry is
/desktop/entry.js rather than /src/main.js, and it carries a Content-Security-Policy.
`);

console.log(`synced from android @ ${rev}`);
