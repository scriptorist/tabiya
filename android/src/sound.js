// The sound of a wooden piece on a wooden board, computed here: no audio files.
//
// A knock is a very short contact noise that sets a few modes of the wood ringing, each at its
// own pitch and each dying within some hundredths of a second (the higher, the sooner). A
// capture is two of them: the piece that is hit, then the board.
const MODES = [ // Hz, level, decay in seconds
  [118, .55, .034], [214, 1, .028], [391, .72, .021], [742, .42, .013],
  [1187, .26, .0085], [1933, .15, .0055], [2870, .08, .0035]];

function knock(out, rate, at, { pitch = 1, level = 1, bright = 1 } = {}){
  const from = Math.round(at * rate);
  let seed = 7919 + from, low = 0;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 1073741823.5) - 1;
  for(let i = from; i < out.length; i++){
    const t = (i - from) / rate;
    let v = 0;
    MODES.forEach(([f, a, d], n) => {
      v += a * (n > 2 ? bright : 1) * Math.exp(-t / d) * Math.sin(2 * Math.PI * f * pitch * t);
    });
    low += .35 * (noise() - low);                          // the contact, with its hiss taken off
    v += low * .9 * bright * Math.exp(-t / .0022);
    out[i] += level * v * Math.min(1, t / .0006);          // no click at the very start
  }
}

/** The samples of one sound, mono, peaking at 0.6. */
export function samples(kind, rate){
  const out = new Float32Array(Math.round(rate * (kind === 'capture' ? .24 : .18)));
  if(kind === 'capture'){
    knock(out, rate, 0, { pitch: 1.55, level: .75, bright: 1.5 });
    knock(out, rate, .042, { pitch: .94 });
  } else {
    knock(out, rate, 0);
    knock(out, rate, .013, { pitch: 1.06, level: .2 });    // the base settling
  }
  const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const fade = Math.round(rate * .01);
  for(let i = 0; i < out.length; i++)
    out[i] *= .6 / peak * Math.min(1, (out.length - 1 - i) / fade);
  return out;
}

let on = true, ctx = null;
const buffers = {};
export function setSounds(v){ on = v !== false; }

export function playMove(capture = false){
  if(!on || document.hidden) return;
  try {
    ctx ||= new AudioContext({ latencyHint: 'interactive' });
    if(ctx.state === 'suspended') void ctx.resume();
    const kind = capture ? 'capture' : 'move';
    if(!buffers[kind]){
      const data = samples(kind, ctx.sampleRate);
      buffers[kind] = ctx.createBuffer(1, data.length, ctx.sampleRate);
      buffers[kind].copyToChannel(data, 0);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffers[kind];
    src.playbackRate.value = .97 + Math.random() * .06;    // no two moves exactly alike
    src.connect(ctx.destination);
    src.start();
  } catch { /* a device with no sound */ }
}
