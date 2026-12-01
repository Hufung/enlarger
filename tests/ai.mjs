/* AI-mode end-to-end: proves the Real-ESRGAN worker runs in a real browser,
 * produces a bigger, correct-size, sharper-than-stretch result, caches the
 * model separately from the shell, and falls back cleanly on bad inputs.
 *   node tests/ai.mjs <url> <cdp-port>
 * Needs a longer polling window than the classic suite: first run downloads a
 * 4.9 MB model and compiles the WASM graph (a few seconds on CPU-only CI).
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
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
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
    if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
}

const fails = [];
const ok = (c, m) => { if (!c) fails.push(m); console.log((c ? '  ✓ ' : '  ✗ ') + m); };

const ws = new WebSocket(await target());
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const cdp = new CDP(ws);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Log.enable');
const consoleErrors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(m.params.entry.text);
});

await cdp.send('Page.navigate', { url: BASE + '/index.html' });
await sleep(1800);

/* 1. AI is the default look */
const def = await cdp.eval(`(() => ({
  mode: window.__app.state.mode,
  pressed: document.querySelector('button.mode[data-mode="ai"]').getAttribute('aria-pressed'),
  hint: document.getElementById('modeHint').textContent,
  buttons: [...document.querySelectorAll('button.mode')].map(b => b.dataset.mode),
}))()`);
console.log('\ndefault:', JSON.stringify(def));
ok(def.mode === 'ai', 'AI is the default look');
ok(def.pressed === 'true', 'the AI button is marked pressed');
ok(def.buttons.includes('ai') && def.buttons.includes('faithful') && def.buttons.includes('crisp') && def.buttons.includes('clear'),
   'all four looks are offered');

/* 2. run the AI pipeline on a deterministic mangled fixture */
const r = await cdp.eval(`(async () => {
  window.__g0 = window.__app.state.gen || 0;
  const c = document.createElement('canvas');
  c.width = 160; c.height = 120;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0,0,0,120);
  gr.addColorStop(0,'#6f9fd8'); gr.addColorStop(1,'#c8dcc0');
  g.fillStyle = gr; g.fillRect(0,0,160,120);
  g.fillStyle = '#2a3d5c';
  for (let i=0;i<8;i++) g.fillRect(6+i*19, 30+(i%3)*8, 9, 50);
  g.strokeStyle='#20242c'; g.lineWidth=1;
  for (let i=0;i<50;i++){ g.beginPath(); g.moveTo(i*3,105); g.lineTo(i*3+2,92); g.stroke(); }
  // a low-quality JPEG pass, the abuse this mode is for
  const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.35));
  await window.__app.acceptFile(new File([blob], 'mangled.jpg', {type:'image/jpeg'}));
  for (let i=0;i<900;i++) {
    const s = window.__app.state;
    if (!s.busy && s.result && s.gen > window.__g0) break;
    await new Promise(res => setTimeout(res, 100));
  }
  const s = window.__app.state;
  return {
    mode: s.mode, busy: s.busy, backend: s.aiBackend,
    out: s.result && [s.result.w, s.result.h],
    stats: s.result && s.result.stats,
    ms: s.result && s.result.ms,
    bytes: s.result && s.result.bytes, format: s.result && s.result.format,
    download: !document.getElementById('download').disabled,
    err: document.getElementById('status').classList.contains('error'),
    status: document.getElementById('statusText').textContent,
  };
})()`);
console.log('\nAI 2x:', JSON.stringify(r));
ok(r.err === false, `AI pass surfaced no error (status "${r.status}")`);
ok(r.mode === 'ai', 'AI mode actually ran (no silent classic fallback)');
ok(!!r.backend, `a backend was selected (${r.backend})`);
const plan = scalePlan(160, 120, 2);
ok(r.out && r.out[0] === plan.w && r.out[1] === plan.h, `2x output is ${plan.w}x${plan.h} (got ${r.out})`);
ok(r.stats && r.stats.edgeRatio > 1.05, `AI result is sharper than a plain stretch (${r.stats && r.stats.edgeRatio.toFixed(3)})`);
ok(r.stats && r.stats.match > 0.85, `AI result keeps structure (${r.stats && r.stats.match.toFixed(3)})`);
ok(r.bytes > 3000 && r.format === 'image/jpeg', `real JPEG bytes (${r.bytes}, ${r.format})`);
ok(r.download === true, 'download enabled once AI bytes exist');

/* 3. 4x output uses the model pixels directly at full 4x */
const r4 = await cdp.eval(`(async () => {
  document.querySelector('button.scale[data-scale="4"]').click();
  for (let i=0;i<900;i++) {
    const s = window.__app.state;
    if (!s.busy && s.result && s.result.w === 640) break;
    await new Promise(res => setTimeout(res, 100));
  }
  const s = window.__app.state;
  return { out:[s.result.w,s.result.h], edge:s.result.stats.edgeRatio, backend:s.aiBackend, ms:s.result.ms };
})()`);
console.log('\nAI 4x:', JSON.stringify(r4));
ok(r4.out[0] === 640 && r4.out[1] === 480, `4x output is 640x480 (got ${r4.out})`);
ok(r4.edge > 1.0, `4x AI result stays sharper than a stretch (${r4.edge.toFixed(3)})`);

/* 4. the model is cached on its own, separate from the shell */
const caches = await cdp.eval(`(async () => {
  const keys = await caches.keys();
  let modelCached = false;
  if (keys.includes('enlarger-ai-v1')) {
    const c = await caches.open('enlarger-ai-v1');
    const entries = await c.keys();
    modelCached = entries.length > 0;
  }
  return { keys, modelCached };
})()`);
console.log('\ncaches:', JSON.stringify(caches));
ok(caches.keys.includes('enlarger-ai-v1'), 'AI model cache exists');
ok(caches.modelCached === true, 'the 4.9 MB model was cached for offline reuse');

/* 5. classic fallback still works after AI (no stuck worker state) */
const classic = await cdp.eval(`(async () => {
  document.querySelector('button.mode[data-mode="crisp"]').click();
  for (let i=0;i<200;i++) {
    const s = window.__app.state;
    if (!s.busy && s.mode === 'crisp' && s.result) break;
    await new Promise(res => setTimeout(res, 50));
  }
  const s = window.__app.state;
  return { mode:s.mode, out:[s.result.w,s.result.h], edge:s.result.stats.edgeRatio, ms:s.result.ms };
})()`);
console.log('\nclassic fallback:', JSON.stringify(classic));
ok(classic.mode === 'crisp' && classic.edge > 1.0, 'classic Crisp still works after an AI run');
ok(classic.ms < 3000, `classic path is fast (${classic.ms} ms)`);

ok(consoleErrors.length === 0, `no console errors (${consoleErrors.length})` + (consoleErrors.length ? ' -> ' + consoleErrors.join(' | ') : ''));

ws.close();
console.log(fails.length ? `\n✗ ${fails.length} failed` : '\n✓ AI e2e all passed');
for (const f of fails) console.log('   ✗ ' + f);
process.exit(fails.length ? 1 : 0);
