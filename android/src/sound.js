// The sound of a weighted piece on a thick board, computed here: no audio files.
//
// A hit is a crowd of weak tones, each dying within some hundredths of a second, so dense that no
// single one is heard as a note (seven clear ones rang like bamboo), plus a burst of filtered
// noise for the contact and, for the board, a low thump. A capture is two DIFFERENT hits: a
// bright clack, piece against piece, and then the piece landing, lower and quieter.
const BOARD = { lo: 70, hi: 1000, center: 170, width: .9, decay: .028, noise: .7, cut: 900, ndecay: .010, body: 1.2 };
const CLACK = { lo: 500, hi: 5200, center: 1500, width: .5, decay: .0055, noise: 1.3, cut: 4200, ndecay: .002, body: 0 };
const TONES = 70, THUMP = 82, LASTS = .2;                  // tones, Hz, seconds

function hit(out, rate, at, V, { level = 1, pitch = 1, seed = 11 } = {}){
  const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const from = Math.round(at * rate), n = Math.min(out.length - from, Math.floor(LASTS * rate));
  const sum = new Float64Array(n);
  for(let m = 0; m < TONES; m++){
    const f = V.lo * Math.pow(V.hi / V.lo, (m + r()) / TONES) * pitch;
    const x = Math.log(f / V.center) / V.width, w = 2 * Math.PI * f / rate;
    const amp = Math.exp(-x * x) * (.5 + r()) / 6;
    const fall = Math.exp(-1 / (rate * V.decay * Math.pow(V.center / f, .6) * (.7 + .6 * r())));
    const phase = 2 * Math.PI * r();
    // A dying sine from its two previous samples: no sin() or exp() for each one of them.
    const c1 = 2 * fall * Math.cos(w), c2 = fall * fall;
    let a = amp * Math.sin(phase), b = amp * fall * Math.sin(w + phase);
    for(let i = 0; i < n; i++){ sum[i] += a; const c = c1 * b - c2 * a; a = b; b = c; }
  }
  const k = 1 - Math.exp(-2 * Math.PI * V.cut / rate);
  let l1 = 0, l2 = 0;
  for(let i = 0; i < n; i++){
    const t = i / rate;
    l1 += k * (2 * r() - 1 - l1); l2 += k * (l1 - l2);
    let v = sum[i] + V.noise * l2 * Math.exp(-t / V.ndecay);
    if(V.body) v += V.body * Math.exp(-t / .022) * Math.sin(2 * Math.PI * THUMP * pitch * t * (1 + .25 * Math.exp(-t / .01)));
    out[from + i] += level * v * Math.min(1, t / .0004);   // no click at the very start
  }
}

/** The samples of one sound, mono, peaking at 0.6. */
export function samples(kind, rate){
  const out = new Float32Array(Math.round(rate * (kind === 'capture' ? .28 : .26)));
  if(kind === 'capture'){
    hit(out, rate, 0, CLACK, { seed: 23 });
    hit(out, rate, .038, BOARD, { level: .28 });
  } else {
    hit(out, rate, 0, BOARD);
    hit(out, rate, .021, BOARD, { level: .16, pitch: 1.15, seed: 37 });  // the base settling
    // A touch of clack, for phones: their speakers hardly play the lows.
    hit(out, rate, 0, CLACK, { level: .7, pitch: .8, seed: 23 });
  }
  const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const fade = Math.round(rate * .01);
  for(let i = 0; i < out.length; i++)
    out[i] *= .6 / peak * Math.min(1, (out.length - 1 - i) / fade);
  return out;
}

let on = true, volume = 50, ctx = null, gain = null;
const buffers = {};
/** `percent` 0 to 100. Squared, so that half the slider sounds about half as loud. */
export function setSounds(v, percent = 50){
  on = v !== false;
  const p = Number(percent);
  volume = Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 50;
  if(gain) gain.gain.value = (volume / 100) ** 2;
}

export function playMove(capture = false){
  if(!on || document.hidden) return;
  try {
    ctx ||= new AudioContext({ latencyHint: 'interactive' });
    if(!gain){
      gain = ctx.createGain();
      gain.gain.value = (volume / 100) ** 2;
      gain.connect(ctx.destination);
    }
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
    src.connect(gain);
    src.start();
  } catch { /* a device with no sound */ }
}
