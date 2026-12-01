/* Offline proof: after one online visit, kill the server and reload. The page
 * must boot from the service worker and still process an image.
 *   node tests/offline.mjs <url> <cdp-port>
 */
const BASE = process.argv[2] || 'http://127.0.0.1:8123';
const PORT = process.argv[3] || '9222';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const i = ++id;
  pending.set(i, { resolve, reject });
  ws.send(JSON.stringify({ id: i, method, params, }));
});
const evalJs = async (expression, awaitPromise = true) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');

const fails = [];
const ok = (c, m) => { if (!c) fails.push(m); console.log((c ? '  ✓ ' : '  ✗ ') + m); };

// 1. online visit: install the shell and process once
await send('Page.navigate', { url: BASE + '/index.html' });
await sleep(2500);
await evalJs(`document.querySelector('button.mode[data-mode="crisp"]').click()`);
await evalJs(`(async () => {
  for (let i = 0; i < 60; i++) { if (navigator.serviceWorker.controller) break; await new Promise(r => setTimeout(r, 200)); }
  // synthesised in-page: the offline suite must not need any asset that the
  // deploy does not serve
  const c = document.createElement('canvas');
  c.width = 200; c.height = 150;
  const g = c.getContext('2d');
  g.fillStyle = '#2f6d9a'; g.fillRect(0, 0, 200, 150);
  g.fillStyle = '#f0c060';
  for (let i = 0; i < 8; i++) g.fillRect(10 + i * 22, 40, 12, 70);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  await window.__app.acceptFile(new File([blob], 'offline-src.jpg', { type: 'image/jpeg' }));
  for (let i = 0; i < 300; i++) { const s = window.__app.state; if (!s.busy && s.result) break; await new Promise(r => setTimeout(r, 100)); }
})()`);
const online = await evalJs(`(async () => ({ controlled: !!navigator.serviceWorker.controller, caches: (await caches.keys()).length }))()`);
console.log('\nonline:', JSON.stringify(online));
ok(online.controlled === true, 'page is controlled by the SW after the first visit');

// 2. go offline at the browser layer, then reload with the network dead
await send('Network.emulateNetworkConditions', {
  offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
});
await send('Page.reload', { ignoreCache: false });
await sleep(3500);
await evalJs(`document.querySelector('button.mode[data-mode="crisp"]').click()`);

const offline = await evalJs(`(async () => {
  const shell = {
    title: document.title,
    hasApp: !!window.__app,
    css: [...document.styleSheets].length,
    bg: getComputedStyle(document.body).backgroundColor,
    nav: navigator.onLine,
  };
  // and it must still be able to work on an image with no server
  let result = null;
  try {
    const c = document.createElement('canvas');
    c.width = 120; c.height = 90;
    const g = c.getContext('2d');
    g.fillStyle = '#2060a0'; g.fillRect(0, 0, 120, 90);
    g.fillStyle = '#ffb454'; g.fillRect(40, 30, 40, 30);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    await window.__app.acceptFile(new File([blob], 'offline.png', { type: 'image/png' }));
    for (let i = 0; i < 200; i++) { const s = window.__app.state; if (!s.busy && s.result) break; await new Promise(r => setTimeout(r, 80)); }
    const s = window.__app.state;
    result = s.result ? { w: s.result.w, h: s.result.h, bytes: s.result.bytes } : null;
  } catch (e) { result = 'threw: ' + e.message; }
  return { ...shell, result };
})()`);
console.log('offline:', JSON.stringify(offline));
ok(offline.hasApp === true, 'app boots with the network offline');
ok(offline.css >= 1 && offline.bg === 'rgb(18, 20, 26)', 'stylesheet served from cache (design intact)');
ok(offline.nav === false, 'browser really is offline');
ok(offline.result && offline.result.w === 240, `an image still enlarges offline (${JSON.stringify(offline.result)})`);

await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
ws.close();
console.log(fails.length ? `\n✗ ${fails.length} failed` : '\n✓ offline all passed');
for (const f of fails) console.log('   ✗ ' + f);
process.exit(fails.length ? 1 : 0);
