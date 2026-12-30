// Open an INSTALLED Tabiya, check that it starts, and photograph it.
//   node test/installed.mjs <the app's binary> <folder for the screenshots> [more arguments for the app]
//
// The other tests run the source tree. This one answers what they cannot: whether what the
// installer put on the disk opens at all. The Installers workflow runs it on each system.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const [bin, out, ...extra] = process.argv.slice(2);
if(!bin || !out){ console.error('usage: node test/installed.mjs <binary> <screenshot folder> [app arguments]'); process.exit(2); }
if(!existsSync(bin)){ console.error('Not installed: ' + bin); process.exit(1); }
mkdirSync(out, { recursive: true });

// The app holds a Unix socket so that only one copy runs. Where a sandbox forbids those, Electron
// would crash at the start: say so instead. Windows uses no such socket.
if(process.platform !== 'win32'){
  const denied = await new Promise(res => {
    const probe = createServer();
    probe.on('error', e => res(['EPERM', 'EACCES'].includes(e.code) ? e : null));
    probe.listen(path.join(tmpdir(), `tabiya-${process.pid}.sock`), () => probe.close(() => res(null)));
  });
  if(denied){ console.error(`Unix sockets are blocked here (${denied.code}): run this outside the sandbox.`); process.exit(3); }
}

const PORT = process.env.CDP_PORT || 9222;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const app = spawn(bin, [`--remote-debugging-port=${PORT}`, ...extra], { stdio: 'inherit' });
let gone = null;
app.on('error', e => { gone = String(e); });
app.on('exit', (code, signal) => { gone ??= `exited early (${signal || code})`; });

let failed = 0;
const check = (ok, what) => { console.log((ok ? 'ok    ' : 'FAIL  ') + what); if(!ok) failed++; };

async function findPage(){
  for(let i = 0; i < 120 && !gone; i++){
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if(page) return page;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error(gone || 'no window after 60 s');
}

try {
  const page = await findPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map(), uncaught = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if(pending.has(m.id)){ pending.get(m.id)(m); pending.delete(m.id); }
    else if(m.method === 'Runtime.exceptionThrown')
      uncaught.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    const t = setTimeout(() => rej(new Error('no answer to ' + method)), 30000);
    pending.set(n, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const js = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value;

  await send('Runtime.enable');
  // Without a folder yet, Home gives way to the welcome screen after a moment.
  const READY = `!!document.querySelector('#intro')?.checkVisibility() ||
    (!!document.querySelector('#home')?.checkVisibility() && !document.querySelector('#homeloading')?.checkVisibility())`;
  let home = false;
  for(let i = 0; i < 60 && !home && !gone; i++){
    home = await js(READY);
    if(!home) await sleep(500);
  }
  await sleep(1500);
  const url = await js('location.href');
  check(/app\.asar/.test(url || ''), 'runs from the installed package: ' + url);
  check(home, 'the home or welcome screen is showing');
  check(!uncaught.length, 'no uncaught errors' + uncaught.map(e => '\n      ' + e).join(''));
  // The system draws its window buttons over the page's top bar (on the left on a Mac).
  const bar = JSON.parse(await js(`(() => { const o = navigator.windowControlsOverlay, a = o?.visible && o.getTitlebarAreaRect();
    return JSON.stringify({ area: a ? [a.left, a.right] : null, covered: !a ? [] :
      [...document.querySelectorAll('#topbar button')].filter(b => b.checkVisibility()).filter(b => {
        const r = b.getBoundingClientRect(); return r.width && (r.left < a.left || r.right > a.right + 1); })
      .map(b => b.title || b.textContent) }); })()`) || '{}');
  if(process.platform !== 'linux') check(bar.area, 'the free part of the title bar is known: ' + bar.area);
  check(bar.covered && !bar.covered.length, 'the window buttons cover none of ours' + (bar.covered || []).map(t => '\n      ' + t).join(''));
  console.log('\nOn screen:\n' + (await js('document.body.innerText') || '').replace(/\n+/g, '\n').slice(0, 600) + '\n');

  const png = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(out, 'window.png'), Buffer.from(png.result.data, 'base64'));
  ws.close();

  // The whole screen too: the system's own window frame and buttons, or a warning on top.
  const screen = path.resolve(out, 'screen.png');
  try {
    if(process.platform === 'darwin') execFileSync('screencapture', ['-x', screen], { timeout: 20000 });
    if(process.platform === 'win32') execFileSync('powershell', ['-NoProfile', '-Command',
      `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; ` +
      `$i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); ` +
      `$i.Save('${screen.replaceAll("'", "''")}')`], { timeout: 60000 });
  } catch(e){ console.log('No picture of the whole screen: ' + e.message); }
  // Electron would download a spelling dictionary by itself (Windows, Linux): main.js stops it.
  const profile = extra.find(a => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length)
    || path.join(process.platform === 'win32' ? process.env.APPDATA
      : process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'tabiya-desktop');
  check(existsSync(profile), 'its profile is in ' + profile);
  const dicts = path.join(profile, 'Dictionaries');
  check(!existsSync(dicts) || !readdirSync(dicts).length, 'no spelling dictionary was downloaded');
  check(!gone, 'still running at the end');
} catch(e){ check(false, 'opens: ' + e.message); }

app.kill();
for(let i = 0; i < 20 && !gone; i++) await sleep(250);
process.exit(failed ? 1 : 0);
