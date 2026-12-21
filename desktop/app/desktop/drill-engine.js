// The drill's engine: YOUR Stockfish, run as a native process.
//
// The app's engine.js talks UCI to a Worker: postMessage in, onmessage out, terminate
// when it goes wrong. This is that shape, with a real process behind it — the main
// process spawns it, streams its lines back, and nothing about queues, caches or
// prefetching had to move or be duplicated to make it work.
//
// ⚠️ COMMANDS GO OUT IN ONE WRITE. engine.js posts `setoption`, `position` and `go` as
// three separate calls in a row; sending three separate writes down a UCI pipe is how
// sessions have silently hung in practice. So posts are collected on a microtask and
// handed over as an array, which also gets them across the IPC boundary in one hop. The
// chain keeps them in order even while the process is still starting.
const bridge = () => window.tabiyaDesktop.engine.drill;

// The fallback when the main process cannot say (it always can): 128 MB, one thread.
// The real figures come from strongOptions('live') — every physical core and an eighth
// of the RAM — because this engine only answers the Analyze screen, and the rule is
// one strength everywhere.
const HASH_MB = 128;

// One spec object per path, kept: registerEngineTransport() compares what it is given
// against what it is using and does nothing when they are the same, and a fresh object
// every call would tear a working engine down for no reason.
const specs = new Map();

export function nativeTransport(path, id, strong = null){
  const threads = strong?.threads || 1, hashMb = strong?.hashMb || HASH_MB;
  const key = [path, id, threads, hashMb].join('\u0000');
  if(!specs.has(key)) specs.set(key, makeSpec(path, id, threads, hashMb));
  return specs.get(key);
}

// ⚠️ The cache tag carries the VERSION. Stockfish 19 does not return Stockfish 18's
// number at the same depth — that is what a new version is — and serving one as the
// other is the failure the tag exists to prevent.
//
// ⚠️ The bare 'nat' bucket (no version in the tag) is never read, deliberately: its
// entries cannot say which Stockfish version produced them, so serving one would be exactly
// the wrong-number-with-right-provenance failure the tag exists to prevent. It costs one
// re-search per position and buys back the guarantee.
const tagFor = id => 'nat-' + id.toLowerCase();

function makeSpec(path, id, threads, hashMb){
  return {
    id,                    // ⚠️ what a [%tab ok …] marker written from this engine says
    tag: tagFor(id),       // ⚠️ into the eval cache key — a different build, different numbers
    hashMb,
    // ⚠️ All physical cores. A single thread was measured right for SPEED (at a fixed
    // depth threads search wider, not sooner: 13.8 s on one against 16.2 s on four at
    // depth 30) — but wider is what buys the better answer, and the best answer is the rule.
    threads,
    create: () => createOne(path)
  };
}

function createOne(path){
  let closed = false, scheduled = false, pending = [];

  const w = {
    onmessage: null,
    onerror: null,
    postMessage(cmd){
      if(closed) return;
      pending.push(String(cmd));
      if(scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const cmds = pending;
        pending = [];
        chain = chain
          .then(() => closed ? null : bridge().send(cmds))
          .catch(e => { if(!closed) w.onerror?.({ message: e.message || String(e) }); });
      });
    },
    // engine.js terminates a worker it no longer trusts and boots a fresh one. Same here:
    // the process is killed, and opening the next one closes any survivor first, so a
    // wedged Stockfish can never be left holding the pipe.
    terminate(){
      closed = true;
      off?.(); offGone?.();
      chain.then(() => bridge().close()).catch(() => { /* already gone */ });
    }
  };

  const off = bridge().onLine(line => { if(!closed) w.onmessage?.({ data: line }); });
  // A dead process is not a slow one. engine.js's search timeout is generous on purpose,
  // so without this a crashed Stockfish would cost the drill a minute and a half of
  // silence; onerror is the door a wasm worker's crash already goes through.
  const offGone = bridge().onGone(() => {
    if(!closed) w.onerror?.({ message: 'The Stockfish process stopped.' });
  });

  // Everything queues behind this. A failure to start surfaces as onerror, which is the
  // same door a crash goes through, so engine.js retries and then gives up exactly as it
  // does with a wasm worker that will not load.
  let chain = bridge().open(path).catch(e => {
    if(!closed) w.onerror?.({ message: 'Could not start ' + path + ': ' + (e.message || e) });
  });

  return w;
}
