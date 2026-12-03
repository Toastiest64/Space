// ANDWASM web loader: boots a game built by ANDWASM from the folder this script sits in.
// Reads manifest.json, downloads each file (checked against its sha256), unpacks the asset pack,
// then starts the emscripten glue. Needs cross-origin isolation for threads (see coi-sw.js / serve.py).
(function () {
  const base = new URL('./', document.currentScript.src).href;
  const status = document.getElementById('status'), bar = document.getElementById('bar');
  const say = (t, pct) => { status.textContent = t; if (pct != null) bar.style.width = pct + '%'; };
  const gunzip = (ab) => new Response(new Blob([ab]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const hex = async (ab) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', ab)), (b) => b.toString(16).padStart(2, '0')).join('');

  async function fetchChecked(f) {
    const r = await fetch(base + (f.path || f.name) + '?h=' + f.sha256.slice(0, 16));
    if (!r.ok) throw new Error(f.name + ' ' + r.status);
    const ab = await r.arrayBuffer();
    if ((await hex(ab)) !== f.sha256) throw new Error(f.name + ' failed its checksum');
    return ab;
  }

  // ?atlas=1 / ?gl=1 / ?font=1 / ?touch=1 diagnostics: those flags print tagged lines ([sheet], [layout],
  // [lookup], [gl], [font], [map], [touch]), and the menu load pushes them out of any console scrollback,
  // so the tagged ones are also kept in window.__diag while a flag is set. Every other line still reaches
  // the console; it is not held here, because the game is chatty and an untagged line is not what a flag
  // was turned on for.
  const DIAG_TAG = /^\[(sheet|layout|lookup|gl|font|map|touch|perf)\]/;
  if (/([?&])(atlas|gl|touch|font|perf)=1(&|$)/.test(location.search)) {
    window.__diag = [];
    for (const k of ['log', 'warn', 'error']) {
      const orig = console[k].bind(console);
      console[k] = (...a) => {
        const s = a.map((x) => String(x)).join(' ');
        if (DIAG_TAG.test(s)) window.__diag.push(s);   // only the lines a flag produced; the console keeps the rest
        orig(...a);
      };
    }
  }

  // ?perf=1: frame time and long tasks on the page thread. The guest runs on its own pthread, so its own split
  // arrives as the runtime's [perf] frames ... lines; this side measures what the page itself costs, which is the
  // other half of a slow frame. A collection pause is not counted (this browser exposes no such event): it shows up
  // as a long task here, or as idle time in the runtime's line. Windows are 120 frames and start with the load,
  // the boot's long tasks land in the first ones.
  if (/([?&])perf=1(&|$)/.test(location.search)) {
    let lt = [];   // long-task durations since the last window
    try {
      new PerformanceObserver((l) => { for (const e of l.getEntries()) lt.push(e.duration); })
        .observe({ type: 'longtask', buffered: true });
    } catch (e) { lt = null; }
    let win = [], last = 0, frames = 0, ltN = 0, ltSum = 0, ltMax = 0;
    const report = (t) => {
      if (lt) { for (const d of lt) { ltN++; ltSum += d; if (d > ltMax) ltMax = d; } lt.length = 0; }
      const s = win.slice().sort((a, b) => a - b), q = (p) => s.length ? s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))] : 0;
      const over = (x) => win.filter((d) => d > x).length;
      console.log('[perf] js frames ' + frames + ' t=' + (t / 1000).toFixed(1) + 's: int p50=' + q(.5).toFixed(1) +
        ' p95=' + q(.95).toFixed(1) + ' max=' + q(1).toFixed(1) + ' over33=' + over(33) + ' over50=' + over(50) +
        ' | longtask n=' + ltN + ' sum=' + ltSum.toFixed(0) + ' max=' + ltMax.toFixed(0) + (lt ? '' : ' (no observer)'));
      ltN = ltSum = ltMax = 0; win = []; frames = 0;
    };
    const tick = (t) => {
      if (last) win.push(t - last);
      last = t;
      if (++frames % 120 === 0) report(t);
      requestAnimationFrame(tick);
    };
    const first = (t) => { last = t; requestAnimationFrame(tick); };
    requestAnimationFrame(first);
  }



  async function boot() {
    const man = await (await fetch(base + 'manifest.json', { cache: 'no-store' })).json();
    const files = man.files.filter((f) => f.kind !== 'glue');
    const blobs = {}, assetParts = [];
    let done = 0;
    for (const f of files) {
      say('Downloading ' + f.name + ' (' + (done + 1) + '/' + files.length + ')', (100 * done) / files.length);
      const raw = await gunzip(await fetchChecked(f));
      if (f.kind === 'wasm' || f.kind === 'data' || f.kind === 'img') {
        blobs[f.name.replace(/\.gz$/, '')] = URL.createObjectURL(new Blob([raw], { type: f.kind === 'wasm' ? 'application/wasm' : 'application/octet-stream' }));
      } else if (f.kind === 'assets') {
        assetParts.push(new Uint8Array(raw));
      }
      done++;
    }
    // The asset pack is a stream of [u32 path length][path][u32 data length][data] (big-endian), split over parts in order.
    // One buffer for the whole pack (its parts can split a file), but not a second copy kept alive: each part
    // is dropped as soon as it is copied, and the pack itself once the filesystem has its files.
    let assets = new Uint8Array(assetParts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (let i = 0; i < assetParts.length; i++) { assets.set(assetParts[i], at); at += assetParts[i].length; assetParts[i] = null; }

    const glue = man.files.find((f) => f.kind === 'glue');
    if (!glue) throw new Error('manifest has no glue script');
    await fetchChecked(glue);   // verify it before running it

    // The unthreaded build opens its memory image itself (/libg.img): if the pack carries one, read it now and write it
    // into the filesystem in preRun, before main runs.
    let imgBytes = null;
    if (blobs['libg.img']) imgBytes = new Uint8Array(await (await fetch(blobs['libg.img'])).arrayBuffer());
    say('Starting…', 100);
    window.Module = {
      canvas: document.getElementById('canvas'),
      locateFile: (n) => blobs[n] || n,
      print: (t) => console.log(t),
      printErr: (t) => console.warn(t),
      setStatus: (t) => {
        if (t) { status.textContent = t; return; }
        document.getElementById('toast').classList.add('done');
        const sp = document.getElementById('loading');   // the loading only covers the black canvas: lift it with the status
        if (sp) sp.classList.add('done');
      },
      preRun: [() => {
        const dv = new DataView(assets.buffer, assets.byteOffset, assets.byteLength), dec = new TextDecoder(), made = new Set();
        for (let o = 0; o < assets.length;) {
          const pl = dv.getUint32(o); o += 4; const path = dec.decode(assets.subarray(o, o + pl)); o += pl;
          const dl = dv.getUint32(o); o += 4;
          const full = '/assets/' + path, dir = full.slice(0, full.lastIndexOf('/'));
          if (!made.has(dir)) { FS.mkdirTree(dir); made.add(dir); }
          FS.writeFile(full, assets.subarray(o, o + dl)); o += dl;
        }
        assets = null;   // the filesystem owns the bytes now: holding this doubled the page's memory
      }, () => {
        if (imgBytes) { FS.writeFile('/libg.img', imgBytes); imgBytes = null; }
      }],
    };
    // ---- screen fill and touch -------------------------------------------------------------------------------
    // The canvas fills the window, so the game surface follows the window: the page reports a size and the live
    // pointers, and the guest applies the size on its own thread (web_apply_resize) because a call into wasm from
    // this thread while the game runs would execute guest code on a stack the game is using.
    const canvas = Module.canvas;
    // The surface is the window: the game lays itself out for whatever aspect it is given, and filling the window is
    // what was asked for. 1280 is the ceiling on the long side so a big monitor does not multiply the buffer.
    const SURFACE_MAX = 1280;
    const surfaceSize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);   // beyond 2x the extra pixels cost more than they show
      let w = Math.max(240, Math.round(window.innerWidth * dpr));
      let h = Math.max(240, Math.round(window.innerHeight * dpr));
      const k = Math.min(1, SURFACE_MAX / Math.max(w, h));
      return [Math.max(240, Math.round(w * k)), Math.max(240, Math.round(h * k))];
    };
    canvas.width = surfaceSize()[0];
    canvas.height = surfaceSize()[1];
    let gameW = canvas.width, gameH = canvas.height, wantSize = null;
    const send = () => { if (wantSize && Module._web_resize) { Module._web_resize(wantSize[0], wantSize[1]); wantSize = null; } };
    const fit = () => {
      const [w, h] = surfaceSize();
      // Under 4 px the window is not really changing size, and a 1 px flip-flop would restage the game each way.
      if (Math.abs(w - gameW) < 4 && Math.abs(h - gameH) < 4) return;
      gameW = w; gameH = h;
      wantSize = [w, h];
      send();
    };
    addEventListener('resize', fit);
    fit();   // the runtime is not up yet, so this only records the size; onRuntimeInitialized sends it
    // Pointer coordinates are mapped through the element's box, so they stay right whatever the buffer size is.
    // One event per pointer change, in game pixels: ACTION_DOWN 0, UP 1, MOVE 2, as MotionEvent numbers them. The guest
    // drains them in order, so a tap shorter than a frame still arrives.
    const live = new Map();   // pointer id -> its last point in game pixels
    const gameXY = (e) => {
      const r = canvas.getBoundingClientRect();
      return [Math.round((e.clientX - r.left) * gameW / (r.width || 1)),
              Math.round((e.clientY - r.top) * gameH / (r.height || 1))];
    };
    const push = (action, p) => { if (Module._web_touch_event) Module._web_touch_event(action, p[0], p[1]); };
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || live.has(e.pointerId)) return;
      canvas.setPointerCapture && canvas.setPointerCapture(e.pointerId);
      const p = gameXY(e);
      live.set(e.pointerId, p);
      push(0, p);
      e.preventDefault();
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!live.has(e.pointerId)) return;
      const p = gameXY(e);
      live.set(e.pointerId, p);
      push(2, p);
      e.preventDefault();
    });
    const release = (e) => {
      const p = live.get(e.pointerId);
      if (!p) return;
      live.delete(e.pointerId);
      push(1, p);
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', release);
    const bootFit = Module.onRuntimeInitialized;
    Module.onRuntimeInitialized = () => { if (bootFit) bootFit(); send(); };

    const sc = document.createElement('script');
    sc.src = base + (glue.path || glue.name) + '?h=' + glue.sha256.slice(0, 16) + '&v=2';
    document.body.appendChild(sc);
  }

  // Threads need cross-origin isolation. Hosts that can't send the headers get coi-sw.js, then one reload.
  if (!window.crossOriginIsolated && 'serviceWorker' in navigator && window.isSecureContext && !sessionStorage.getItem('andwasm-coi')) {
    sessionStorage.setItem('andwasm-coi', '1');
    navigator.serviceWorker.register(base + 'coi-sw.js').then(() => navigator.serviceWorker.ready).then(() => location.reload());
    say('Preparing the browser…');
  } else {
    boot().catch((e) => { console.error(e); say('Could not start: ' + e.message); });
  }
})();
