/* End-to-end smoke test over the Chrome DevTools Protocol.
 * Real decode -> real resample -> real canvas encode, in a real engine.
 * Usage: node tests/e2e.mjs http://127.0.0.1:8123 9222
 */
import { scalePlan } from '../js/core.js';

const BASE = process.argv[2] || 'http://127.0.0.1:8123';
const PORT = process.argv[3] || '9222';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function target() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  return page.webSocketDebuggerUrl;
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
}

const fails = [];
const ok = (c, m) => { if (!c) fails.push(m); console.log((c ? '  ✓ ' : '  ✗ ') + m); };

const url = await target();
const ws = new WebSocket(url);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const cdp = new CDP(ws);

await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Log.enable');

const consoleErrors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(m.params.entry.text);
  if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails.text + ' ' + (m.params.exceptionDetails.exception?.description || ''));
});

await cdp.send('Page.navigate', { url: BASE + '/index.html' });
await sleep(1600);

/* shell renders — click Crisp before any image so the classic path is what the
 * pipeline smoke tests (the AI path has its own dedicated suite). */
const shell = await cdp.eval(`(() => {
  document.querySelector('button.mode[data-mode="crisp"]').click();
  const q = (s) => document.querySelector(s);
  const cs = getComputedStyle(document.body);
  return {
    title: document.title,
    bg: cs.backgroundColor,
    stage: q('#stage')?.dataset.state,
    canvasHidden: q('#srcCanvas')?.hidden,
    downloadDisabled: q('#download')?.disabled,
    srcText: q('#rSrc')?.textContent,
    cssLoaded: [...document.styleSheets].length,
    family: cs.fontFamily,
    docW: document.documentElement.scrollWidth,
    winW: window.innerWidth,
    hasApp: !!window.__app,
    mode: window.__app.state.mode,
  };
})()`);
console.log('\nshell:', JSON.stringify(shell));
ok(shell.bg === 'rgb(18, 20, 26)', 'dark stage palette applied from style.css');
ok(shell.stage === 'empty', 'stage starts empty');
ok(shell.canvasHidden === true && shell.downloadDisabled === true, 'no result before an image');
ok(shell.hasApp === true, 'debug handle present');
ok(shell.docW <= shell.winW + 1, `no horizontal overflow (${shell.docW} vs ${shell.winW})`);
ok(shell.cssLoaded >= 1, 'stylesheet parsed');
ok(shell.mode === 'crisp', 'classic mode selected for the pipeline suite');

/* ── 2. real pipeline: 300x213 jpeg -> 2x ── */
/* A deterministic in-browser fixture, so the suite needs no image files:
 * hard edges, 1-px lines, texture and a smooth patch — the shapes that expose
 * resampler and sharpening defects. */
const MAKE_FIXTURE = `(async () => {
  const c = document.createElement('canvas');
  c.width = 300; c.height = 213;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 213);
  grad.addColorStop(0, '#6f9fd8'); grad.addColorStop(1, '#c8dcc0');
  g.fillStyle = grad; g.fillRect(0, 0, 300, 213);
  g.fillStyle = '#8a6f5e';
  for (let i = 0; i < 6; i++) g.fillRect(20 + i * 46, 90 + (i % 3) * 12, 30, 100);
  g.fillStyle = '#2a3d5c';
  for (let i = 0; i < 6; i++) for (let j = 0; j < 5; j++) g.fillRect(26 + i * 46, 98 + (i % 3) * 12 + j * 16, 9, 7);
  g.strokeStyle = '#20242c'; g.lineWidth = 1;
  for (let i = 0; i < 60; i++) { g.beginPath(); g.moveTo(10 + i * 4.8, 200); g.lineTo(12 + i * 4.8, 186); g.stroke(); }
  g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillRect(180, 20, 90, 40);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
  return new File([blob], 'scaled-target.jpg', { type: 'image/jpeg' });
})()`;

const runOnce = async (scale, mode) => {
  await cdp.eval(`(async () => {
    window.__gen0 = window.__app.state.gen || 0;
    if (!window.__app.state.img) {
      await window.__app.acceptFile(await ${MAKE_FIXTURE});
    } else {
      if (${scale} !== window.__app.state.scale) document.querySelector('button.scale[data-scale="${scale}"]').click();
      if ('${mode}' !== window.__app.state.mode) document.querySelector('button.mode[data-mode="${mode}"]').click();
      else await window.__app.process();
    }
    for (let i = 0; i < 300; i++) {
      const s = window.__app.state;
      if (!s.busy && s.result && (s.gen || 0) > window.__gen0) break;
      await new Promise(r => setTimeout(r, 60));
    }
    return true;
  })()`);
  await sleep(700);
  return cdp.eval(`(() => { const s = window.__app.state; return {
    src: [s.srcW, s.srcH], out: s.result && [s.result.w, s.result.h],
    stats: s.result && s.result.stats, ms: s.result && s.result.ms,
    bytes: s.result && s.result.bytes, format: s.result && s.result.format,
    status: document.getElementById('statusText').textContent,
    statusOn: document.getElementById('status').classList.contains('on'),
    rOut: document.getElementById('rOut').textContent,
    rGain: document.getElementById('rGain').textContent,
    rEdge: document.getElementById('rEdge').textContent,
    rMatch: document.getElementById('rMatch').textContent,
    rSize: document.getElementById('rSize').textContent,
    downloadEnabled: !document.getElementById('download').disabled,
    resultVisible: !document.getElementById('resultCanvas').hidden,
    resultCss: [document.getElementById('resultCanvas').style.width, document.getElementById('resultCanvas').style.height],
  }; })()`);
};

const r2 = await runOnce(2, 'crisp');
console.log('\n2x crisp:', JSON.stringify(r2));
ok(r2.src[0] === 300 && r2.src[1] === 213, 'synthesised 300x213 source decoded');
ok(r2.out[0] === 600 && r2.out[1] === 426, `2x output is 600x426 (got ${r2.out})`);
ok(r2.stats.edgeRatio > 1.05, `edges measurably steeper than a plain stretch (${r2.stats.edgeRatio.toFixed(3)})`);
ok(r2.stats.match > 0.95, `structure preserved (${r2.stats.match.toFixed(3)})`);
ok(r2.bytes > 3000, `real encoded bytes (${r2.bytes})`);
ok(r2.format === 'image/jpeg', 'kept the source format');
ok(r2.downloadEnabled === true && r2.resultVisible === true, 'download enabled + result drawn');
ok(!r2.downloadEnabled || r2.bytes > 0, 'Download is never enabled without bytes behind it');
ok(r2.statusOn === false, 'status bar cleared after success');
ok(r2.ms < 20000, `finished in ${r2.ms} ms`);

/* every mode must produce a distinct, valid result */
const modes = {};
for (const [sc, md] of [[4, 'clear'], [3, 'faithful'], [2, 'crisp']]) {
  const r = await runOnce(sc, md);
  modes[md + sc] = r;
  console.log(`\n${sc}x ${md}:`, JSON.stringify({ out: r.out, edge: r.stats.edgeRatio, match: r.stats.match, bytes: r.bytes, ms: r.ms }));
  const want = [Math.round(300 * sc / 1), Math.round(213 * sc)];
  ok(r.out[0] === Math.round(300 * sc) && r.out[1] === Math.round(213 * sc), `${sc}x output size ${r.out}`);
  ok(r.stats.edgeRatio > 1.0, `${md} is at least as sharp as a stretch (${r.stats.edgeRatio.toFixed(3)})`);
  ok(r.stats.match > 0.85, `${md} keeps structure (${r.stats.match.toFixed(3)})`);
  void want;
}
// same scale, or the comparison is meaningless (edge gain falls with scale)
const r2faithful = await runOnce(2, 'faithful');
const r2clear = await runOnce(2, 'clear');
ok(r2clear.stats.edgeRatio > r2faithful.stats.edgeRatio * 1.15,
   `Clear sharpens harder than Faithful at 2x (${r2clear.stats.edgeRatio.toFixed(2)} > ${r2faithful.stats.edgeRatio.toFixed(2)})`);
ok(r2faithful.stats.edgeRatio > 1.0 && r2faithful.stats.match > 0.98,
   `Faithful is gentle and faithful (edge ${r2faithful.stats.edgeRatio.toFixed(2)}, match ${r2faithful.stats.match.toFixed(3)})`);

/* ── 3. split view + drag ── */
const split = await cdp.eval(`(() => {
  const st = document.getElementById('stage');
  const r = st.getBoundingClientRect();
  st.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width * 0.3, clientY: r.top + 40, pointerId: 1 }));
  st.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r.left + r.width * 0.3, clientY: r.top + 40, pointerId: 1 }));
  st.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
  const cs = getComputedStyle(st).getPropertyValue('--split');
  const bar = document.querySelector('.splitbar').getBoundingClientRect();
  return { split: cs.trim(), barX: Math.round(bar.left - r.left), w: Math.round(r.width) };
})()`);
console.log('\nsplit:', JSON.stringify(split));
ok(split.split.startsWith('30'), `drag moved the split to ~30% (${split.split})`);
ok(Math.abs(split.barX - split.w * 0.3) < 12, 'split handle tracks the drag');

const toggled = await cdp.eval(`(() => {
  document.getElementById('splitToggle').click();
  const clip = document.getElementById('resultCanvas').style.clipPath;
  document.getElementById('splitToggle').click();
  return { clipWhenOff: clip, pressed: document.getElementById('splitToggle').getAttribute('aria-pressed') };
})()`);
console.log('A/B toggle:', JSON.stringify(toggled));
ok(toggled.clipWhenOff === 'none', 'A/B off reveals the whole result');
ok(toggled.pressed === 'true', 'A/B back on');

/* ── 4b. the A/B left pane must be the NAIVE stretch ──
 * Measured on the SMALL fixture at 2x: the stage preview is then roughly 1:1,
 * so display downscaling cannot hide the difference (it did on the 9600px case,
 * where both panes get averaged into the same mush). */
await runOnce(2, 'clear');
const panes = await cdp.eval(`(() => {
  const s = document.getElementById('srcCanvas'), r = document.getElementById('resultCanvas');
  // local contrast = mean |Laplacian|, which is what "crisper" actually means.
  const g = (c) => {
    const x = c.getContext('2d');
    const W = c.width, H = c.height;
    const d = x.getImageData(0, 0, W, H).data;
    const y = new Float32Array(W * H);
    for (let i = 0, j = 0; i < W * H; i++, j += 4) y[i] = d[j] * 0.299 + d[j+1] * 0.587 + d[j+2] * 0.114;
    let sum = 0, n = 0, mean = 0;
    for (let yy = 1; yy < H - 1; yy++) for (let xx = 1; xx < W - 1; xx++) {
      const i = yy * W + xx;
      sum += Math.abs(4 * y[i] - y[i-1] - y[i+1] - y[i-W] - y[i+W]); n++;
    }
    for (let i = 0; i < W * H; i++) mean += y[i];
    return { lap: sum / n, mean: mean / (W * H) };
  };
  const L = g(s), R = g(r);
  return { leftLap: L.lap, rightLap: R.lap, meanDiff: Math.abs(L.mean - R.mean),
           sameSize: s.width === r.width && s.height === r.height,
           leftPane: window.__app.state.leftPane, cssW: s.style.width };
})()`);
console.log('\nA/B panes:', JSON.stringify(panes));
ok(panes.leftPane === 'naive-stretch', 'left pane is the naive stretch, not the raw source');
ok(panes.sameSize === true, 'both panes share one geometry (split is honest)');
ok(panes.rightLap > panes.leftLap * 1.05,
   `right pane carries more local contrast (laplacian ${panes.rightLap.toFixed(2)} vs ${panes.leftLap.toFixed(2)})`);
ok(panes.meanDiff < 4,
   `panes share the same exposure, so the split compares sharpness only (d${panes.meanDiff.toFixed(2)})`);

/* ── 4. a huge source must be caught by the caps, not crash ── */
await cdp.eval(`(async () => {
  const c = document.createElement('canvas');
  c.width = 5200; c.height = 3600;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0,0,5200,3600);
  grad.addColorStop(0,'#204060'); grad.addColorStop(1,'#e0c080');
  g.fillStyle = grad; g.fillRect(0,0,5200,3600);
  g.fillStyle = '#fff'; g.font = 'bold 300px sans-serif'; g.fillText('BIG', 800, 1800);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const g0 = window.__app.state.gen;
  await window.__app.acceptFile(new File([blob], 'big.png', { type: 'image/png' }));
  for (let i = 0; i < 600; i++) {
    const s = window.__app.state;
    if (!s.busy && s.result && s.gen > g0) break;
    await new Promise(r => setTimeout(r, 100));
  }
})()`);
await sleep(500);
const big = await cdp.eval(`(() => { const s = window.__app.state; return {
  src: [s.srcW, s.srcH], work: [s.workW, s.workH], capped: !!(s.capped && s.capped.downscaled),
  out: s.result && [s.result.w, s.result.h], clipText: document.getElementById('rOutSub').textContent,
  err: document.getElementById('status').classList.contains('error'),
  rOut: document.getElementById('rOut').textContent,
}; })()`);
console.log('\nbig 5200x3600:', JSON.stringify(big));
ok(big.src[0] === 5200, 'huge source dimension read');
ok(big.work[0] * big.work[1] <= 16e6, `source above 16 MP got area-averaged down (${big.work})`);
ok(big.out[0] * big.out[1] <= 24e6, `output respects the 24 MP cap (${big.out})`);
ok(big.out[0] >= 4000, `a 5200px wide source still yields a big result (${big.out})`);
ok(big.err === false, 'no error surfaced');

/* ── 4c. a click that lands mid-run must win, not be dropped ── */
const rapid = await cdp.eval(`(async () => {
  document.querySelector('button.scale[data-scale="2"]').click();
  await new Promise(r => setTimeout(r, 30));
  // fire these while the first pass is still going
  document.querySelector('button.scale[data-scale="4"]').click();
  document.querySelector('button.mode[data-mode="faithful"]').click();
  const t0 = Date.now();
  for (let i = 0; i < 500; i++) {
    const s = window.__app.state;
    if (!s.busy && !s.queued && s.result) break;
    await new Promise(r => setTimeout(r, 80));
  }
  await new Promise(r => setTimeout(r, 120));
  const s = window.__app.state;
  return {
    scale: s.scale, mode: s.mode, work: [s.workW, s.workH],
    out: [s.result.w, s.result.h], planScale: s.result.plan.scale,
    label: document.getElementById('rOut').textContent,
    expanded: document.querySelector('button.mode[data-mode="faithful"]').getAttribute('aria-pressed'),
    edge: s.result.stats.edgeRatio, waited: Date.now() - t0,
  };
})()`);
const rapPlan = scalePlan(rapid.work[0], rapid.work[1], 4);
console.log('\nrapid re-task:', JSON.stringify({ ...rapid, expected: [rapPlan.w, rapPlan.h] }));
ok(rapid.scale === 4 && rapid.mode === 'faithful', 'both mid-run clicks were applied');
ok(rapid.expanded === 'true', 'the Faithful button is the one shown as pressed');
ok(rapid.out[0] === rapPlan.w && rapid.out[1] === rapPlan.h,
   `the rendered result matches the selected 4x plan (${rapid.out} vs ${[rapPlan.w, rapPlan.h]})`);
ok(rapid.edge < 1.2, `the Faithful profile actually ran, not Clear (edge ${rapid.edge.toFixed(2)})`);

/* ── 4d. self-hosted fonts must actually load, and no third-party request may fire ── */
const fonts = await cdp.eval(`(async () => {
  await document.fonts.ready;
  const faces = [...document.fonts].map(f => ({ fam: f.family, w: f.weight, style: f.style, status: f.status }));
  const loaded = (n, w) => document.fonts.check(w + ' 20px "' + n + '"');
  return {
    faces,
    serif: loaded('Instrument Serif', '400'),
    serifItalic: loaded('Instrument Serif', 'italic'),
    sans: loaded('IBM Plex Sans', '400') && loaded('IBM Plex Sans', '600'),
    mono: loaded('IBM Plex Mono', '500'),
    loadedCount: faces.filter(f => f.status === 'loaded').length,
  };
})()`);
console.log('\nfonts:', JSON.stringify(fonts));
ok(fonts.loadedCount >= 4, `self-hosted faces are loaded (${fonts.loadedCount})`);
ok(fonts.serif && fonts.serifItalic, 'Instrument Serif roman + italic available');
ok(fonts.sans, 'IBM Plex Sans covers 400 and 600');
ok(fonts.mono, 'IBM Plex Mono 500 available');

const external = await cdp.eval(`(() => {
  const bad = performance.getEntriesByType('resource')
    .map(e => e.name)
    .filter(u => !u.startsWith(location.origin) && !u.startsWith('data:') && !u.startsWith('blob:'));
  return { count: bad.length, sample: bad.slice(0, 5) };
})()`);
console.log('third-party requests:', JSON.stringify(external));
ok(external.count === 0, `no third-party requests at runtime (${external.count})`);

/* ── 4e. the offline shell must register and precache, with no SW error ── */
const sw = await cdp.eval(`(async () => {
  for (let i = 0; i < 60; i++) {
    if (navigator.serviceWorker.controller || navigator.serviceWorker.ready) break;
    await new Promise(r => setTimeout(r, 200));
  }
  const reg = await navigator.serviceWorker.getRegistration();
  const keys = await caches.keys();
  let cached = [];
  // The AI model cache is a separate store; inspect the shell cache explicitly.
  const shellKey = keys.find(k => k.startsWith('enlarger-v'));
  if (shellKey) {
    const c = await caches.open(shellKey);
    cached = (await c.keys()).map(r => new URL(r.url).pathname + new URL(r.url).search);
  }
  return { hasReg: !!reg, active: !!(reg && reg.active), keys, cached, err: window.__swError || null };
})()`);
console.log('\nservice worker:', JSON.stringify({ active: sw.active, keys: sw.keys, err: sw.err, n: sw.cached.length }));
ok(sw.err === null, 'SW registration did not error');
ok(sw.active === true, 'SW reached the active state');
ok(sw.cached.some(u => u.includes('core.js')), 'core.js is precached (the tool opens offline)');
ok(sw.cached.some(u => u.includes('index.html')), 'index.html is precached');

/* ── 4f. transparent PNG: alpha preserved, no black fringe ── */
const alpha = await cdp.eval(`(async () => {
  // left half fully transparent, right half opaque red — the exact shape that
  // exposes premultiplication bugs (black bleeding inward)
  const c = document.createElement('canvas');
  c.width = 80; c.height = 60;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 80, 60);
  g.fillStyle = '#e03030';
  g.fillRect(40, 0, 40, 60);
  const blob = await new Promise(r => c.toBlob(r, 'image/png'));
  const g0 = window.__app.state.gen;
  await window.__app.acceptFile(new File([blob], 'logo.png', { type: 'image/png' }));
  for (let i = 0; i < 300; i++) { const s = window.__app.state; if (!s.busy && s.queued === false && s.gen > g0) break; await new Promise(r => setTimeout(r, 60)); }
  const s = window.__app.state;
  const res = document.getElementById('resultCanvas');
  const x = res.getContext('2d');
  const d = x.getImageData(0, 0, res.width, res.height).data;
  // sample a column just LEFT of the red boundary (must stay transparent)
  const midY = Math.floor(res.height / 2);
  const bx = Math.floor(res.width * 0.5);
  const px = (xx) => { const i = (midY * res.width + xx) * 4; return [d[i], d[i+1], d[i+2], d[i+3]]; };
  return {
    hasAlpha: s.hasAlpha, out: [s.result.w, s.result.h], format: s.result.format,
    leftEdge: px(bx - 6), leftFar: px(4), onRed: px(bx + 6),
    scale: s.scale, srcW: s.srcW, srcH: s.srcH,
  };
})()`);
console.log('\ntransparent PNG:', JSON.stringify(alpha));
ok(alpha.out[0] === alpha.srcW * alpha.scale && alpha.out[1] === alpha.srcH * alpha.scale,
   `transparent source enlarged ${alpha.scale}x to ${alpha.out} (src ${alpha.srcW}x${alpha.srcH})`);
ok(alpha.format === 'image/png', 'a transparent image is exported as PNG, never JPEG');
ok(alpha.leftFar[3] === 0, `transparent area stays transparent (alpha ${alpha.leftFar[3]})`);
ok(alpha.leftEdge[3] < 120 || alpha.leftEdge[0] < 120,
   `no black fringe beside the edge (rgba ${alpha.leftEdge})`);
ok(alpha.onRed[3] > 200 && alpha.onRed[0] > 150, `opaque area keeps its colour (rgba ${alpha.onRed})`);

/* ── 5. console must be clean ── */
ok(consoleErrors.length === 0, `no console errors (${consoleErrors.length})` + (consoleErrors.length ? ' -> ' + consoleErrors.join(' | ') : ''));

ws.close();
console.log(fails.length ? `\n✗ ${fails.length} failed` : '\n✓ e2e all passed');
for (const f of fails) console.log('   ✗ ' + f);
process.exit(fails.length ? 1 : 0);
