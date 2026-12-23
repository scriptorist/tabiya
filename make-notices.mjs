#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.txt: every library, piece set and native component the apps
// ship, with its copyright notice and license text. Both apps bundle the file (Settings ›
// Open-source licenses) and the desktop installers also carry it as a plain file (resources folder).
//
//   node make-notices.mjs           write the file
//   node make-notices.mjs --check   fail if a bundled library is missing from the file
//
// The library list comes from the two package.json files and what they pull in, so a new
// dependency only needs a new run. The native Android libraries and the artwork are listed
// by hand below. Needs `npm install` done in android/ and desktop/.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'THIRD-PARTY-NOTICES.txt');
// Build tools: they run on the developer's machine and are not in the apps.
const TOOLS = new Set(['vite', 'electron-builder', '@capacitor/cli']);

const json = p => JSON.parse(readFileSync(p, 'utf8'));
const libs = new Map();
for(const app of ['android', 'desktop']){
  const pkg = json(join(HERE, app, 'package.json'));
  const todo = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(n => !TOOLS.has(n));
  const seen = new Set();
  while(todo.length){
    const name = todo.shift();
    if(seen.has(name)) continue;
    seen.add(name);
    const dir = join(HERE, app, 'node_modules', name);
    if(!existsSync(dir)) throw new Error(`${name} is not installed: run npm install in ${app}/`);
    const p = json(join(dir, 'package.json'));
    // Electron's own dependencies only download its binary.
    if(name !== 'electron') todo.push(...Object.keys(p.dependencies || {}));
    if(libs.has(name)) continue;
    const file = readdirSync(dir).find(f => /^(licen[sc]e|copying)/i.test(f));
    if(!file) throw new Error(`${name} has no license file`);
    const url = String(p.repository?.url || p.repository || p.homepage || '')
      .replace(/^git\+/, '').replace(/^git:/, 'https:').replace(/\.git$/, '');
    libs.set(name, { license: p.license, url, text: readFileSync(join(dir, file), 'utf8').replace(/\r/g, '').trim() });
  }
}

if(process.argv.includes('--check')){
  const have = readFileSync(OUT, 'utf8').replace(/\r/g, '');
  const missing = [...libs.keys()].filter(n => !have.includes(`\n${n}\n`));
  if(missing.length){
    console.error(`THIRD-PARTY-NOTICES.txt lacks: ${missing.join(', ')}. Run: node make-notices.mjs`);
    process.exit(1);
  }
  console.log(`notices: all ${libs.size} bundled libraries are listed`);
  process.exit(0);
}

const RULE = '='.repeat(32);
const gpl = readFileSync(join(HERE, 'LICENSE'), 'utf8').replace(/\r/g, '').trim();
const apache = libs.get('@mliebelt/pgn-parser').text;
const out = [`Tabiya: third-party notices

Tabiya is free software under the GNU General Public License, version 3 or later.
Source code: https://github.com/scriptorist/tabiya

It is built on the work below. Thank you to everyone who made it.
The full texts of the GPL and the Apache License are at the end.`];
const add = (name, about, text) => out.push(`${RULE}\n${name}\n${about}${text ? '\n\n' + text : ''}`);

add('Chess pieces ("cburnett")', `Copyright (c) Colin M.L. Burnett
License: GPL-2.0-or-later, used here under GPL-3.0
https://en.wikipedia.org/wiki/User:Cburnett
Distributed with Chessground.`);

for(const [name, l] of [...libs].sort(([a], [b]) => a.localeCompare(b))){
  const isGpl = /^GPL/.test(l.license || '');
  const isApache = /^Apache/.test(l.license || '');
  const who = name === 'chessground' ? 'Copyright (c) Thibault Duplessis and the Lichess contributors\n'
    : name.startsWith('@mliebelt/') ? 'Copyright (c) Markus Liebelt\n' : '';
  const label = l.license ? `License: ${l.license}\n` : '';
  add(name, `${who}${label}${l.url}`,
    isGpl ? 'License text: "GNU General Public License" below.'
      : isApache ? 'License text: "Apache License 2.0" below.' : l.text);
}

// What the Android app adds natively (Gradle's releaseRuntimeClasspath).
for(const [name, who, url] of [
  ['AndroidX libraries (Android app)', 'Copyright (c) The Android Open Source Project', 'https://developer.android.com/jetpack/androidx'],
  ['Apache Cordova (Android app)', 'Copyright (c) The Apache Software Foundation', 'https://cordova.apache.org'],
  ['Kotlin standard library and coroutines (Android app)', 'Copyright (c) JetBrains s.r.o. and Kotlin contributors', 'https://kotlinlang.org'],
  ['Guava ListenableFuture (Android app)', 'Copyright (c) The Guava Authors', 'https://github.com/google/guava'],
  ['JSpecify (Android app)', 'Copyright (c) The JSpecify Authors', 'https://jspecify.dev'],
]) add(name, `${who}\nLicense: Apache-2.0\n${url}`, 'License text: "Apache License 2.0" below.');

add('Chromium and its components (desktop app)', `Part of Electron. Their notices are in LICENSES.chromium.html, in the folder where Tabiya is installed (on macOS, inside the app).`);
add('GNU General Public License', 'Version 3', gpl);
add('Apache License 2.0', 'https://www.apache.org/licenses/LICENSE-2.0', apache);
writeFileSync(OUT, out.join('\n\n') + '\n');
console.log(`wrote THIRD-PARTY-NOTICES.txt: ${libs.size} libraries`);
