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

  const DIAG_TAG = /^\[(sheet|layout|lookup|gl|font|map|touch|perf)\]/;
  if (/([?&])(atlas|gl|touch|font|perf)=1(&|$)/.test(location.search)) {
    window.__diag = [];
    for (const k of ['log', 'warn', 'error']) {
      const orig = console[k].bind(console);
      console[k] = (...a) => {
        const s = a.map((x) => String(x)).join(' ');
        if (DIAG_TAG.test(s)) window.__diag.push(s);
        orig(...a);
      };
    }
  }


  if (/([?&])perf=1(&|$)/.test(location.search)) {
    let lt = [];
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

    let assets = new Uint8Array(assetParts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (let i = 0; i < assetParts.length; i++) { assets.set(assetParts[i], at); at += assetParts[i].length; assetParts[i] = null; }

    const glue = man.files.find((f) => f.kind === 'glue');
    if (!glue) throw new Error('manifest has no glue script');
    await fetchChecked(glue);


    let imgBytes = null;
    if (blobs['libg.img']) imgBytes = new Uint8Array(await (await fetch(blobs['libg.img'])).arrayBuffer());
    say('Starting…', 100);
    // Saves: the guest keeps its state under /fs (settings, highscores, progress). MEMFS forgets it on reload,
    // so mount IndexedDB at /fs, load the saved tree before main runs, and persist every write automatically.
    // The database name includes the game folder because the ports share one GitHub Pages origin.
    const setupSaves = () => {
      let idbfs, F, dbName, mount, queue, dep = false, done = false;
      try {
        idbfs = Module.IDBFS; F = Module.FS;
        if (!idbfs || !F || !idbfs.mount || !idbfs.syncfs || !idbfs.getDB || !idbfs.queuePersist ||
            !Module.addRunDependency || !Module.removeRunDependency) return;
        const folder = location.pathname.replace(/[^/]*$/, '').replace(/^\/+|\/+$/g, '');
        dbName = 'toastcomp-save-' + (folder ? folder.replace(/\//g, '-') : 'root');
        const getDB = idbfs.getDB;
        idbfs.getDB = (name, cb) => getDB(name === '/fs' ? dbName : name, cb);
        if (!F.analyzePath('/fs').exists) F.mkdir('/fs');
        mount = F.mount(idbfs, { autoPersist: true }, '/fs').mount;
        // Populate runs the mount's write hooks; pause persistence until the whole saved tree is back in memory,
        // or a half-loaded tree could be written over the database and drop the files not copied yet.
        queue = idbfs.queuePersist;
        idbfs.queuePersist = () => {};
        Module.addRunDependency('saves-load'); dep = true;
      } catch (e) {
        if (queue && idbfs) idbfs.queuePersist = queue;
        if (dep) Module.removeRunDependency('saves-load');
        console.warn('[save] disabled:', e);
        return;
      }
      let timer;
      const flush = () => {
        if (!done) return;
        try { idbfs.syncfs(mount, false, () => {}); } catch (e) {}
      };
      const onHidden = () => { if (document.visibilityState === 'hidden') flush(); };
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          // Keep persistence off for this session: a late or partial populate must not overwrite the database.
          console.warn('[save] could not load saves:', err);
        } else {
          idbfs.queuePersist = queue;
          addEventListener('pagehide', flush);
          document.addEventListener('visibilitychange', onHidden);
        }
        Module.removeRunDependency('saves-load');
      };
      timer = setTimeout(() => finish('timed out'), 15000);
      try { idbfs.syncfs(mount, true, finish); } catch (e) { finish(e); }
    };
    window.Module = {
      canvas: document.getElementById('canvas'),
      locateFile: (n) => blobs[n] || n,
      print: (t) => console.log(t),
      printErr: (t) => console.warn(t),
      setStatus: (t) => {
        if (t) { status.textContent = t; return; }
        document.getElementById('toast').classList.add('done');
        const sp = document.getElementById('loading');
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
        assets = null; 
      }, () => {
        if (imgBytes) { FS.writeFile('/libg.img', imgBytes); imgBytes = null; }
      }, setupSaves],
    };

    const canvas = Module.canvas;
 
    const SURFACE_MAX = 1280;
    const surfaceSize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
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

      if (Math.abs(w - gameW) < 4 && Math.abs(h - gameH) < 4) return;
      gameW = w; gameH = h;
      wantSize = [w, h];
      send();
    };
    addEventListener('resize', fit);
    fit(); 
    const live = new Map();  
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


  if (!window.crossOriginIsolated && 'serviceWorker' in navigator && window.isSecureContext && !sessionStorage.getItem('andwasm-coi')) {
    sessionStorage.setItem('andwasm-coi', '1');
    navigator.serviceWorker.register(base + 'coi-sw.js').then(() => navigator.serviceWorker.ready).then(() => location.reload());
    say('Preparing the browser…');
  } else {
    boot().catch((e) => { console.error(e); say('Could not start: ' + e.message); });
  }
})();
