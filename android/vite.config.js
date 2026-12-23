import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { guardVersion } from './version-guard.mjs';

// The version shown in Settings, read from the file that decides it.
//
// `android/app/build.gradle` is the authority for both numbers, so it is read
// here rather than duplicated into package.json or a constant someone has to remember
// to bump. A compile-time value is safe in this project (and nowhere near safe in
// general): the Android build runs vite, cap sync and Gradle in ONE go, so
// the assets inside an APK are always from the same build as its versionName. It is
// also the only thing that can work on the dev server, where there is no APK to ask.
//
// @capacitor/app's App.getInfo() would read it off the installed package instead, and
// that package is not a dependency — with no network for the toolchain, adding one is
// a real obstacle rather than a detail.
const gradle = readFileSync(new URL('./android/app/build.gradle', import.meta.url), 'utf8');
const versionName = gradle.match(/versionName\s+"([^"]+)"/)?.[1] || '0.0.0';
const versionCode = gradle.match(/versionCode\s+(\d+)/)?.[1] || '0';

// Relative base so the built bundle works from file:// and inside a Capacitor .apk.
export default defineConfig(({ command }) => {
  // Every build: the version and build number must both go up, or repeat the last
  // build exactly (version-guard.mjs, RELEASES.txt).
  if(command === 'build') guardVersion(new URL('./RELEASES.txt', import.meta.url), versionName, Number(versionCode));
  return {
  base: './',
  build: { outDir: 'dist' },
  server: { fs: { allow: ['..'] } },            // THIRD-PARTY-NOTICES.txt is one level up
  define: {
    __APP_VERSION__: JSON.stringify(versionName),
    __APP_BUILD__: JSON.stringify(versionCode)
  }
  };
});
