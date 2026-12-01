/* Enlarger service worker.
 *
 * Caching rules that matter here:
 *  - app shell + fonts are precached so the tool opens with no network;
 *  - core.js is versioned in SHELL, so bumping VER ships the new maths;
 *  - only GET, same-origin, http(s) is cached. Blob URLs holding the user's
 *    image are never touched, and nothing is uploaded anywhere.
 */
const VER = 'enlarger-v6';
const SHELL = [
  './',
  'index.html',
  'style.css?v=7',
  'js/app.js?v=6',
  'js/core.js',
  'js/ai-worker.js',
  'vendor/ort/ort.webgpu.min.mjs',
  'vendor/ort/ort-wasm-simd-threaded.asyncify.mjs',
  'assets/font/fonts.css',
  'assets/font/instrument-serif-400.woff2',
  'assets/font/instrument-serif-400i.woff2',
  'assets/font/ibm-plex-sans-400.woff2',
  'assets/font/ibm-plex-mono-400.woff2',
  'assets/font/ibm-plex-mono-500.woff2',
  'assets/icon.svg',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(VER);
    // addAll is all-or-nothing; a single 404 would leave a half-installed shell
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (res.ok) await cache.put(url, res);
      } catch { /* a missing optional asset must not block install */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    // Keep the AI model cache across shell updates — re-downloading 4.9 MB on
    // every deploy would be wasteful and break first-run offline AI. Drop the
    // superseded v1 cache (old balanced model) so only the current one remains.
    await Promise.all(keys.filter((k) => k !== VER && k !== 'enlarger-ai-v2').map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never proxy third parties

  // Navigations: network first, cache the shell as the offline answer.
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        const cache = await caches.open(VER);
        cache.put('index.html', res.clone());
        return res;
      } catch {
        return (await caches.match('index.html')) || (await caches.match('./')) || Response.error();
      }
    })());
    return;
  }

  // Assets: cache first (they carry ?v= when they change), refresh in background.
  e.respondWith((async () => {
    const cached = await caches.match(req, { ignoreSearch: false });
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res.ok) {
        const cache = await caches.open(VER);
        cache.put(req, res.clone());
      }
      return res;
    } catch {
      return cached || Response.error();
    }
  })());
});
