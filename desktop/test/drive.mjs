// Drive the running desktop app over the Chrome DevTools Protocol.
//   ./run.sh --dev &        (or npm run dev + npm run dev:electron)
//   node test/drive.mjs <file.js>
//
// Electron's window is a native window: there is no browser pane to point a tool at,
// and a screenshot utility cannot be assumed. CDP is how a script or an assistant sees
// what the app actually did. Node 22 ships a WebSocket client, so this needs nothing installed.
const PORT = process.env.CDP_PORT || 9222;

async function target(){
  for(let i = 0; i < 60; i++){
    try {
      const list = await (await fetch(`http://localhost:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if(page) return page;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('no CDP page target after 30s — is the app running with --remote-debugging-port?');
}

const page = await target();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
const logs = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if(m.id && pending.has(m.id)){ pending.get(m.id)(m); pending.delete(m.id); }
  else if(m.method === 'Runtime.consoleAPICalled')
    logs.push(`[${m.params.type}] ` + m.params.args.map(a => a.value ?? a.description ?? '?').join(' '));
  else if(m.method === 'Runtime.exceptionThrown')
    logs.push('[uncaught] ' + (m.params.exceptionDetails.exception?.description
                            || m.params.exceptionDetails.text));
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }));
});

await send('Runtime.enable');

// --shot=<path> saves a PNG of the window. The renderer is a Chromium, so CDP can
// photograph it even though the window itself is native, with no screenshot tool needed.
const shot = process.argv.find(a => a.startsWith('--shot='))?.slice(7);
// --size=1300x900: lay the page out at that size (a headless window stays small).
const size = process.argv.find(a => a.startsWith('--size='))?.slice(7).split('x').map(Number);
const script = process.argv.slice(2).find(a => !a.startsWith('--'));

const expression = script
  ? await (await import('node:fs/promises')).readFile(script, 'utf8')
  : 'location.href';

if(size) await send('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false });

const r = await send('Runtime.evaluate', {
  expression: `(async () => { ${expression} })()`,
  awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true
});

if(r.result?.exceptionDetails){
  console.error('EVAL THREW:', r.result.exceptionDetails.exception?.description
                            || r.result.exceptionDetails.text);
  if(logs.length) console.error('console:\n' + logs.join('\n'));
  process.exit(1);
}
console.log(typeof r.result.result.value === 'string'
  ? r.result.result.value
  : JSON.stringify(r.result.result.value, null, 2));
if(shot){
  await send('Page.enable');
  const png = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(shot, Buffer.from(png.result.data, 'base64'));
  console.log(`\nscreenshot → ${shot}`);
}
if(logs.length) console.log('\n--- renderer console ---\n' + logs.join('\n'));
ws.close();
