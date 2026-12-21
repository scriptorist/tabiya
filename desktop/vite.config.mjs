import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { guardVersion } from './version-guard.mjs';

// The Android build reads its version out of android/app/build.gradle, which is the
// file that decides it there. Here package.json is that file, so it is read the same
// way rather than duplicated into a constant somebody has to remember to bump.
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig(({ command }) => {
  // Every build: the version goes up (the build number may stay: it is the Android build
  // the frontend came from) or repeats the last build exactly (version-guard.mjs, RELEASES.txt).
  if(command === 'build') guardVersion(new URL('./RELEASES.txt', import.meta.url), pkg.version,
    Number(pkg.tabiyaBuild ?? 1), { codeMayStay: true });
  return {
  root: 'app',
  base: './',                                   // loaded from file:// inside the app
  build: { outDir: '../dist', emptyOutDir: true },
  resolve: {
    alias: {
      // See app/desktop/capacitor-stub.js. The shared frontend imports @capacitor/core
      // in exactly one place; this answers it without three packages in node_modules.
      '@capacitor/core': fileURLToPath(new URL('./app/desktop/capacitor-stub.js', import.meta.url))
    }
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD__: JSON.stringify(String(pkg.tabiyaBuild ?? 1))
  },
  server: { port: 5174 }                        // 5173 is the Android app's dev server
  };
});
