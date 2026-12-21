// Bundles remote/runner.mjs with the code it reuses (electron/engine.js, electron/analyze.js,
// electron/answers.js, app/src/prepwalk.js + chess.js, app/desktop/prepared-core.js) into ONE
// file for a server: remote/dist/tabiya-runner.mjs. `npm run runner`.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('.', import.meta.url));
export default defineConfig({
  root: here + '..',
  publicDir: false,
  build: {
    ssr: here + 'runner.mjs',
    outDir: here + 'dist',
    emptyOutDir: true,
    target: 'node18',
    minify: false,
    rollupOptions: { output: { entryFileNames: 'tabiya-runner.mjs', format: 'es' } }
  },
  ssr: { noExternal: true, target: 'node' }
});
