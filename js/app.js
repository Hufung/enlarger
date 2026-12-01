import {
  LIMITS, MODES, capInput, scalePlan, resampleRGB, lumaPlane,
  sharpenPlanes, measureAgainstStretch, outputName,
  hasAlpha, premultiply, unpremultiply,
} from './core.js';

const $ = (id) => document.getElementById(id);

// The AI profile is driven by js/ai-worker.js, not by the classic pixel maths.
const AI_MODE = {
  label: 'AI',
  hint: 'Real-ESRGAN rebuilds detail a chat app smeared away. First run downloads a 4.9 MB model — then it works offline.',
};
const MODE_HINT = { ai: AI_MODE.hint, ...Object.fromEntries(Object.entries(MODES).map(([k, m]) => [k, m.hint])) };

const el = {
  stage: $('stage'), drop: $('drop'),
  srcCanvas: $('srcCanvas'), resultCanvas: $('resultCanvas'),
  loupe: $('loupe'), loupeCanvas: $('loupeCanvas'),
  splitToggle: $('splitToggle'), download: $('download'),
  modeHint: $('modeHint'), scaledLabel: $('scaledLabel'),
  status: $('status'), statusText: $('statusText'), statusBar: $('statusBar'),
  rSrc: $('rSrc'), rSrcSub: $('rSrcSub'),
  rOut: $('rOut'), rOutSub: $('rOutSub'),
  rGain: $('rGain'), rGainSub: $('rGainSub'),
  rEdge: $('rEdge'), rEdgeSub: $('rEdgeSub'),
  rMatch: $('rMatch'), rMatchSub: $('rMatchSub'),
  rSize: $('rSize'), rSizeSub: $('rSizeSub'),
};

const MAX_FILE = 40 * 1024 * 1024;
// Pixel budget for the quality measurement. Native-resolution tiles, so this
// buys accuracy, not just speed (0 would mean a full pass, ~5 s at 24 MP).
const MEASURE_BUDGET = 7e5;
const FORMATS = [
  { type: 'image/png', label: 'PNG', ext: 'png' },
  { type: 'image/jpeg', label: 'JPEG', ext: 'jpg' },
  { type: 'image/webp', label: 'WebP', ext: 'webp' },
  { type: 'image/avif', label: 'AVIF', ext: 'avif' },
];

const state = {
  file: null,
  img: null, // ImageBitmap-ish source (HTMLImageElement or ImageBitmap)
  srcW: 0,
  srcH: 0,
  planes: null, // {r,g,b} Uint8Array of the WORKING source (may be capped)
  scale: 2,
  mode: 'ai',
  split: true,
  busy: false,
  result: null, // { canvas, w, h, stats, blob, format }
  lastLuma: null,
  revoke: null,
  aiJob: 0, // increments per AI request; stale worker results are ignored
};

const supa = (n) => n.toLocaleString('en-US');

function setStatus(text, progress) {
  if (text == null) {
    el.status.classList.remove('on');
    el.status.setAttribute('aria-hidden', 'true');
    return;
  }
  el.status.classList.remove('error');
  el.status.setAttribute('aria-hidden', 'false');
  el.statusText.textContent = text;
  el.statusBar.style.setProperty('--p', progress == null ? 0.12 : Math.max(0, Math.min(1, progress)));
  el.status.classList.add('on');
}

function fail(message) {
  el.status.classList.add('on', 'error');
  el.status.setAttribute('aria-hidden', 'false');
  el.statusText.textContent = message;
  el.statusBar.style.setProperty('--p', 0);
}

function nextFrame() {
  return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
}

/* ── file intake ───────────────────────────────────────────────── */

async function acceptFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type) && !/\.(png|jpe?g|webp|avif|gif|bmp)$/i.test(file.name || '')) {
    fail('That file is not an image.');
    return;
  }
  if (file.size > MAX_FILE) {
    fail(`That file is ${(file.size / 1048576).toFixed(1)} MB. The limit is 40 MB — try a smaller export.`);
    return;
  }
  state.file = file;
  setStatus('Reading image…', 0.1);
  try {
    const bitmap = await decode(file);
    state.img = bitmap;
    el.stage.dataset.state = 'showing';
    el.drop.hidden = true;
    state.srcW = bitmap.width;
    state.srcH = bitmap.height;
    state.result = null;
    state.planes = null; // a new file must never reuse the previous file's pixels
    el.stage.classList.remove('has-result');
    renderSourcePreview();
    updateGeometryReadout();
    el.splitToggle.disabled = false;
    el.download.disabled = true;
    setStatus(null);
    await process();
  } catch (err) {
    console.error(err);
    fail(/heic|heif/i.test(file.name || '') || /image\/hei/i.test(file.type)
      ? 'HEIC from an iPhone is not decodable in this browser. Export it as JPEG first.'
      : 'This image could not be decoded. Try a JPEG or PNG copy.');
  }
}

async function decode(file) {
  // createImageBitmap is fastest and keeps the file off the DOM
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      /* fall through — Safari older builds reject the options bag */
      try { return await createImageBitmap(file); } catch { /* fall through */ }
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'sync';
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error('decode failed'));
      img.src = url;
    });
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }
}

/* ── stage rendering ───────────────────────────────────────────── */

const ctx = (c) => c.getContext('2d', { willReadFrequently: true });

function stageBox() {
  const r = el.stage.getBoundingClientRect();
  return { w: Math.max(1, Math.floor(r.width)), h: Math.max(1, Math.floor(r.height)), dpr: Math.min(2, window.devicePixelRatio || 1) };
}

/** Fit the source into the stage, draw at CSS pixels (crisp previews, small memory). */
function renderSourcePreview() {
  const box = stageBox();
  const fit = Math.min(box.w / state.srcW, box.h / state.srcH, 4);
  const w = Math.max(1, Math.round(state.srcW * fit));
  const h = Math.max(1, Math.round(state.srcH * fit));
  sizeCanvas(el.srcCanvas, w, h, box.dpr);
  el.srcCanvas.hidden = false;
  ctx(el.srcCanvas).drawImage(state.img, 0, 0, el.srcCanvas.width, el.srcCanvas.height);
  state.previewW = w;
  state.previewH = h;
}

function sizeCanvas(c, cssW, cssH, dpr) {
  c.style.width = cssW + 'px';
  c.style.height = cssH + 'px';
  c.width = Math.max(1, Math.round(cssW * dpr));
  c.height = Math.max(1, Math.round(cssH * dpr));
}

function renderResultPreview() {
  const res = state.result;
  if (!res) { el.resultCanvas.hidden = true; return; }
  const box = stageBox();
  const fit = Math.min(box.w / res.w, box.h / res.h, 4);
  const cssW = Math.max(1, Math.round(res.w * fit));
  const cssH = Math.max(1, Math.round(res.h * fit));
  const dpr = box.dpr;

  // Left half of the A/B is the NAIVE stretch, not the tiny source: comparing
  // against a 300px original would flatter any enlargement. Drawn straight from
  // the decoded image with the cheapest filter, which is exactly the smear this
  // tool exists to beat — and it costs no extra memory at full resolution.
  sizeCanvas(el.srcCanvas, cssW, cssH, dpr);
  el.srcCanvas.hidden = false;
  const sb = ctx(el.srcCanvas);
  sb.imageSmoothingEnabled = true;
  sb.imageSmoothingQuality = 'low';
  sb.clearRect(0, 0, el.srcCanvas.width, el.srcCanvas.height);
  sb.drawImage(state.img, 0, 0, el.srcCanvas.width, el.srcCanvas.height);

  sizeCanvas(el.resultCanvas, cssW, cssH, dpr);
  el.resultCanvas.hidden = false;
  const c = ctx(el.resultCanvas);
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.drawImage(res.canvas, 0, 0, el.resultCanvas.width, el.resultCanvas.height);
}

/* ── the pipeline ──────────────────────────────────────────────── */

function readSourcePlanes() {
  const cap = capInput(state.srcW, state.srcH);
  state.workW = cap.w;
  state.workH = cap.h;
  state.capped = cap;
  // Draw the source at working size, then read it back. This both applies the
  // decode cap and normalises EXIF-free drawing for us.
  const c = document.createElement('canvas');
  c.width = cap.w;
  c.height = cap.h;
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(state.img, 0, 0, cap.w, cap.h);
  const d = cx.getImageData(0, 0, cap.w, cap.h).data;
  const n = cap.w * cap.h;
  const r = new Uint8Array(n), g = new Uint8Array(n), b = new Uint8Array(n);
  const a = new Uint8Array(n);
  let opaque = true;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    r[i] = d[j]; g[i] = d[j + 1]; b[i] = d[j + 2];
    a[i] = d[j + 3];
    if (d[j + 3] !== 255) opaque = false;
  }
  state.hasAlpha = !opaque;
  // Resample premultiplied, or transparent black bleeds into every edge.
  return premultiply(opaque ? [r, g, b] : [r, g, b, a], n);
}

/* ── AI pipeline (Real-ESRGAN, in a worker) ────────────────────── */

let aiWorker = null;
let aiPending = null; // { id, resolve, reject }

function getAIWorker() {
  if (aiWorker) return aiWorker;
  aiWorker = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' });
  aiWorker.onmessage = (e) => {
    const m = e.data;
    if (!aiPending || m.id !== aiPending.id) return;
    if (m.type === 'progress') {
      if (m.phase === 'model') {
        setStatus(`Downloading AI model… (${(m.loaded / 1e6).toFixed(1)}/${(m.total / 1e6).toFixed(1)} MB${m.cached ? ', cached' : ''})`, 0.2 + 0.3 * (m.loaded / Math.max(1, m.total)));
      } else if (m.phase === 'compile') {
        setStatus('Preparing AI model…', 0.55);
      } else if (m.phase === 'tile') {
        setStatus(`AI rebuilding detail… tile ${m.done}/${m.total} (${m.backend})`, 0.6 + 0.3 * (m.done / Math.max(1, m.total)));
      }
      return;
    }
    if (m.type === 'ready') {
      state.aiBackend = m.backend;
      return;
    }
    if (m.type === 'result') {
      const p = aiPending; aiPending = null;
      p.resolve(m);
    } else if (m.type === 'error') {
      const p = aiPending; aiPending = null;
      p.reject(new Error(m.message || 'AI upscale failed'));
    }
  };
  aiWorker.onerror = (e) => {
    if (aiPending) { const p = aiPending; aiPending = null; p.reject(new Error(e.message || 'AI worker crashed')); }
  };
  return aiWorker;
}

/** Run Real-ESRGAN on the working source, then resample its 4× output down to
 *  the requested size. Large sources are capped so the 4× tensor stays within
 *  the output budget; the readout always shows the size actually delivered. */
async function runAI(plan, t0) {
  const inW = state.workW, inH = state.workH;
  // Real-ESRGAN outputs 4×; keep that tensor inside the 24 MP cap.
  const cap = capInput(inW, inH, Math.floor(LIMITS.outputPixels / 16));
  let sw = cap.w, sh = cap.h;
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = sw; srcCanvas.height = sh;
  const sx = srcCanvas.getContext('2d', { willReadFrequently: true });
  sx.imageSmoothingEnabled = true;
  sx.imageSmoothingQuality = 'high';
  sx.drawImage(state.img, 0, 0, sw, sh);
  const rgba = sx.getImageData(0, 0, sw, sh).data;

  state.aiJob++;
  const id = state.aiJob;
  const promise = new Promise((resolve, reject) => { aiPending = { id, resolve, reject }; });
  getAIWorker().postMessage({
    type: 'upscale', id,
    pixels: rgba.buffer.slice(0), width: sw, height: sh,
    tile: 192, overlap: 16,
  }, [rgba.buffer]);
  const result = await promise;

  // AI output is 4× the (capped) source. Destination is the requested plan,
  // never larger than what the model produced.
  const aiW = sw * 4, aiH = sh * 4;
  const outW = Math.min(plan.w, aiW), outH = Math.min(plan.h, aiH);
  const tmp = document.createElement('canvas');
  tmp.width = aiW; tmp.height = aiH;
  tmp.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(result.pixels), aiW, aiH), 0, 0);

  const out = document.createElement('canvas');
  out.width = outW; out.height = outH;
  const oc = out.getContext('2d', { willReadFrequently: true });
  if (outW === aiW && outH === aiH) {
    // Exact 4×: use the AI pixels untouched — this is the sharpest case.
    oc.putImageData(new ImageData(new Uint8ClampedArray(result.pixels), aiW, aiH), 0, 0);
  } else {
    // 2×/3×: downscale the AI's 4× result with the browser's high-quality
    // filter. A plain drawImage keeps the AI's reconstructed edges better than
    // re-running the classic pipeline from the tiny source.
    oc.imageSmoothingEnabled = true;
    oc.imageSmoothingQuality = 'high';
    oc.drawImage(tmp, 0, 0, outW, outH);
  }

  // Read back the delivered pixels for the honest edge/structure measurement.
  const data = oc.getImageData(0, 0, outW, outH).data;
  const n = outW * outH;
  const planes = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)];
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    planes[0][i] = data[j]; planes[1][i] = data[j + 1]; planes[2][i] = data[j + 2];
  }
  const stats = measureAgainstStretch(state.planes, inW, inH, planes, outW, outH, MEASURE_BUDGET);
  state.result = {
    canvas: out, w: outW, h: outH, stats,
    plan: { ...plan, w: outW, h: outH, scale: outW / state.srcW },
    ms: Math.round(performance.now() - t0),
    blob: null, format: null, backend: result.backend,
  };
  return cap.downscaled;
}

async function process() {
  if (!state.img) return;
  // A click that lands mid-run must not be swallowed: queue the latest request
  // and re-run after the current pass. Without this, tapping Clear then 4x
  // quickly leaves the OLD pixels on screen under the NEW label.
  if (state.busy) { state.queued = true; return; }
  state.busy = true;
  state.queued = false;
  state.gen = (state.gen || 0) + 1;
  el.download.disabled = true;
  const isAI = state.mode === 'ai' && !state.hasAlpha;
  const mode = isAI ? null : MODES[state.mode];
  try {
    setStatus('Preparing pixels…', 0.08);
    await nextFrame();
    if (!state.planes) state.planes = readSourcePlanes();
    const inW = state.workW, inH = state.workH;
    const plan = scalePlan(inW, inH, state.scale);
    const t0 = performance.now();

    if (state.capped.downscaled) {
      setStatus('Averaging down a very large source first…', 0.2);
    }

    if (isAI) {
      // The AI worker owns its own pipeline; it sets state.result itself.
      await runAI(plan, t0);
    } else {
      setStatus(`Resampling ${supa(inW)}×${supa(inH)} → ${supa(plan.w)}×${supa(plan.h)}…`, 0.35);
      await nextFrame();

      // Colour planes travel premultiplied; alpha is resampled separately so a
      // transparent logo keeps its transparent background and clean edges.
      let planes = resampleRGB(state.planes, inW, inH, plan.w, plan.h, mode.filter);
      setStatus('Returning contrast to edges…', 0.68);
      await nextFrame();
      planes = sharpenPlanes(planes, plan.w, plan.h, mode.sharpen);
      if (state.hasAlpha) unpremultiply(planes, plan.w * plan.h);

      setStatus('Measuring what changed…', 0.86);
      await nextFrame();

      const [r, g, b, a] = planes;
      const out = document.createElement('canvas');
      out.width = plan.w;
      out.height = plan.h;
      const ox = out.getContext('2d');
      const imgData = ox.createImageData(plan.w, plan.h);
      const d = imgData.data;
      const np = plan.w * plan.h;
      for (let i = 0, j = 0; i < np; i++, j += 4) {
        d[j] = r[i]; d[j + 1] = g[i]; d[j + 2] = b[i];
        d[j + 3] = a ? a[i] : 255;
      }
      ox.putImageData(imgData, 0, 0);

      // Measure against the honest baseline: the same image stretched naively.
      // "Cleaner" only means something relative to that smear. Sampled at NATIVE
      // resolution (tiles), never downscaled — a shrunk comparison reported 1.04x
      // for a genuinely 1.63x result.
      const raw = state.planes.length === 4
        ? premultiply(state.planes.map((p) => p.slice()), inW * inH)
        : state.planes;
      const stats = measureAgainstStretch(raw, inW, inH, planes, plan.w, plan.h, MEASURE_BUDGET);

      state.result = {
        canvas: out, w: plan.w, h: plan.h, stats, plan,
        ms: Math.round(performance.now() - t0),
        blob: null, format: null,
      };
    }

    el.stage.classList.add('has-result');
    renderResultPreview();
    updateResultReadout();
    await encode();          // only now is there anything to download
    if (state.result && state.result.blob) el.download.disabled = false;
    setStatus(null);
  } catch (err) {
    console.error(err);
    if (isAI && state.fallbackTried !== state.gen) {
      // The model might fail to load on a locked-down browser. Never leave the
      // user with nothing: switch to Crisp once and re-run silently.
      state.fallbackTried = state.gen;
      state.mode = 'crisp';
      document.querySelectorAll('button.mode').forEach((x) => {
        x.setAttribute('aria-pressed', String(x.dataset.mode === 'crisp'));
      });
      el.modeHint.textContent = MODE_HINT.crisp + ' (AI unavailable here)';
      setTimeout(() => { process(); }, 0);
      return;
    }
    fail(err && err.message ? err.message : 'Something went wrong while enlarging.');
  } finally {
    state.busy = false;
    if (state.queued) {
      state.queued = false;
      // yield first so the previous status/cleanup paints before the next pass
      setTimeout(() => { process(); }, 0);
    }
  }
}

/* ── export ────────────────────────────────────────────────────── */

async function encode() {
  const res = state.result;
  if (!res) return;
  const fmt = pickFormat();
  if (res.blob && res.format === fmt.type) { updateSizeReadout(); return; }
  setStatus(`Encoding ${fmt.label}…`, 0.95);
  await nextFrame();
  try {
    const blob = await encodeType(res.canvas, fmt.type);
    res.blob = blob;
    res.format = fmt.type;
    res.ext = fmt.ext;
    updateSizeReadout();
    setStatus(null);
  } catch (err) {
    console.error(err);
    res.blob = null;
    res.format = null;
    if (el.rSize) { el.rSize.textContent = '—'; el.rSizeSub.textContent = 'encoder unavailable'; }
    setStatus(null);
  }
}

function pickFormat() {
  const src = (state.file && state.file.type) || 'image/png';
  // Keep what the user gave us. A transparent source can never become JPEG,
  // so it falls back to the lossless format that certainly keeps alpha.
  if (state.hasAlpha) return FORMATS[0];
  if (/webp/.test(src) && !state.hasAlpha) return FORMATS[2];
  if (/png/.test(src)) return FORMATS[0];
  if (/avif/.test(src)) return FORMATS[3];
  return FORMATS[1];
}

function encodeType(canvas, type) {
  return new Promise((resolve, reject) => {
    if (canvas.toBlob) {
      canvas.toBlob((blob) => {
        if (!blob) return reject(new Error(`${type} is not supported by this browser`));
        // a browser that cannot encode the type silently returns PNG
        if (blob.type !== type && type !== 'image/png') {
          return reject(new Error(`${type} is not supported by this browser`));
        }
        resolve(blob);
      }, type, type === 'image/jpeg' || type === 'image/webp' ? 0.94 : undefined);
    } else {
      reject(new Error('canvas export unavailable'));
    }
  });
}

function download() {
  const res = state.result;
  if (!res || !res.blob) return;
  const url = URL.createObjectURL(res.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = outputName(state.file && state.file.name, res.plan.scale, res.format);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ── readout ───────────────────────────────────────────────────── */

function updateGeometryReadout() {
  if (!state.img) {
    el.rSrc.textContent = '—';
    el.rSrcSub.textContent = 'no image yet';
    return;
  }
  el.rSrc.textContent = `${supa(state.srcW)} × ${supa(state.srcH)}`;
  const mp = (state.srcW * state.srcH) / 1e6;
  el.rSrcSub.textContent = `${mp.toFixed(mp < 10 ? 2 : 1)} MP · ${(state.file.size / 1024).toFixed(0)} KB · ${(state.file.type || 'image').replace('image/', '').toUpperCase()}`;

  const inW = state.workW || state.srcW;
  const inH = state.workH || state.srcH;
  const plan = scalePlan(inW, inH, state.scale);
  el.rOut.textContent = `${supa(plan.w)} × ${supa(plan.h)}`;
  el.rOutSub.textContent = plan.clipped
    ? `capped at ${Math.round(plan.scale * 100) / 100}× for memory`
    : `${plan.scale.toFixed(2)}× on the long edge`;

  const gain = (plan.w * plan.h) / (state.srcW * state.srcH);
  el.rGain.textContent = `${gain.toFixed(2)}×`;
  el.rGainSub.textContent = `+${supa(plan.w * plan.h - state.srcW * state.srcH)} pixels`;
  el.scaledLabel.textContent = `Enlarged ${plan.scale.toFixed(2)}×`;
}

function updateResultReadout() {
  const res = state.result;
  if (!res) return;
  const s = res.stats;
  el.rEdge.textContent = `${s.edgeRatio.toFixed(2)}×`;
  el.rEdge.className = 'v ' + (s.edgeRatio >= 1.12 ? 'good' : s.edgeRatio >= 1.03 ? 'warn' : 'flat');
  el.rEdgeSub.textContent = s.edgeRatio >= 1.12
    ? 'steeper than a plain stretch'
    : s.edgeRatio >= 1.03 ? 'slightly steeper than a stretch' : 'no sharper than a plain stretch — try Clear';

  el.rMatch.textContent = s.match.toFixed(3);
  el.rMatch.className = 'v ' + (s.match >= 0.97 ? 'good' : s.match >= 0.9 ? 'warn' : 'flat');
  el.rMatchSub.textContent = s.match >= 0.97
    ? 'same structure, steeper edges'
    : s.match >= 0.9 ? 'minor edge drift' : 'edges reshaped — try Faithful';

  el.rOutSub.textContent = `${(res.w * res.h / 1e6).toFixed(2)} MP in ${res.ms} ms`;
}

function updateSizeReadout() {
  const res = state.result;
  if (!res) return;
  if (!res.blob) { el.rSize.textContent = '—'; el.rSizeSub.textContent = 'encoder unavailable'; return; }
  el.rSize.textContent = `${(res.blob.size / 1024).toFixed(0)} KB`;
  el.rSizeSub.textContent = `${(res.format || '').replace('image/', '').toUpperCase()} · original ${(state.file.size / 1024).toFixed(0)} KB`;
}

/* ── split view & loupe ────────────────────────────────────────── */

function setSplit(on) {
  state.split = on;
  el.splitToggle.setAttribute('aria-pressed', String(on));
  el.stage.style.setProperty('--split', '50%');
  el.resultCanvas.style.clipPath = on && state.result ? '' : 'none';
  el.resultCanvas.style.visibility = state.result ? '' : 'hidden';
  if (!on) el.resultCanvas.style.clipPath = 'none';
}

function moveSplit(clientX) {
  const r = el.stage.getBoundingClientRect();
  const p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  el.stage.style.setProperty('--split', (p * 100).toFixed(2) + '%');
}

function showLoupe(clientX, clientY) {
  const res = state.result;
  if (!res) return;
  const r = el.stage.getBoundingClientRect();
  const x = clientX - r.left, y = clientY - r.top;
  const c = el.loupeCanvas.getContext('2d');
  const size = 148;
  const zoom = 4;
  const src = state.previewW ? el.resultCanvas : null;
  if (!src) return;
  const sx = (x / r.width) * src.width;
  const sy = (y / r.height) * src.height;
  const sw = (size / r.width) * src.width / Math.max(1, state.previewScale || 1) * 0.5;
  c.imageSmoothingEnabled = false;
  c.clearRect(0, 0, el.loupeCanvas.width, el.loupeCanvas.height);
  const span = el.loupeCanvas.width / zoom;
  c.drawImage(el.resultCanvas, sx - span / 2, sy - span / 2, span, span, 0, 0, el.loupeCanvas.width, el.loupeCanvas.height);
  el.loupe.style.left = Math.max(4, Math.min(r.width - size - 4, x - size / 2)) + 'px';
  el.loupe.style.top = Math.max(4, Math.min(r.height - size - 4, y - size / 2)) + 'px';
  el.loupe.classList.add('on');
  void sw;
}

/* ── wiring ────────────────────────────────────────────────────── */

let dragging = false;

el.stage.addEventListener('pointerdown', (e) => {
  if (state.img) {
    dragging = true;
    moveSplit(e.clientX);
    el.stage.setPointerCapture(e.pointerId);
  } else {
    filePicker().click();
  }
});

el.stage.addEventListener('pointermove', (e) => {
  if (!state.img) return;
  if (dragging) moveSplit(e.clientX);
  if (e.pointerType === 'mouse') showLoupe(e.clientX, e.clientY);
});

el.stage.addEventListener('pointerup', () => { dragging = false; });
el.stage.addEventListener('pointerleave', () => { dragging = false; el.loupe.classList.remove('on'); });
el.stage.addEventListener('pointercancel', () => { dragging = false; });

el.stage.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.stage.dataset.state = state.img ? 'showing' : 'dragover';
});
el.stage.addEventListener('dragleave', () => {
  el.stage.dataset.state = state.img ? 'showing' : 'empty';
});
el.stage.addEventListener('drop', (e) => {
  e.preventDefault();
  el.stage.dataset.state = state.img ? 'showing' : 'empty';
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  acceptFile(f);
});

el.drop.addEventListener('click', () => filePicker().click());

function filePicker() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.addEventListener('change', () => acceptFile(input.files && input.files[0]), { once: true });
  return input;
}

window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const it of items) {
    if (it.kind === 'file' && /^image\//.test(it.type)) {
      const f = it.getAsFile();
      if (f) { e.preventDefault(); acceptFile(f); return; }
    }
  }
});

document.querySelectorAll('button.scale').forEach((b) => {
  b.addEventListener('click', async () => {
    document.querySelectorAll('button.scale').forEach((x) => x.setAttribute('aria-pressed', 'false'));
    b.setAttribute('aria-pressed', 'true');
    state.scale = Number(b.dataset.scale);
    updateGeometryReadout();
    if (state.img) await process();
  });
});

document.querySelectorAll('button.mode').forEach((b) => {
  b.addEventListener('click', async () => {
    document.querySelectorAll('button.mode').forEach((x) => x.setAttribute('aria-pressed', 'false'));
    b.setAttribute('aria-pressed', 'true');
    state.mode = b.dataset.mode;
    el.modeHint.textContent = MODE_HINT[state.mode] || '';
    if (state.img) await process();
  });
});

el.splitToggle.addEventListener('click', () => {
  setSplit(!state.split);
  el.stage.dataset.state = 'showing';
});

el.download.addEventListener('click', download);

window.addEventListener('resize', () => {
  if (!state.img) return;
  renderSourcePreview();
  renderResultPreview();
});

document.addEventListener('keydown', (e) => {
  if (!state.img) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const cur = parseFloat(getComputedStyle(el.stage).getPropertyValue('--split')) || 50;
    const next = Math.max(0, Math.min(100, cur + (e.key === 'ArrowRight' ? 4 : -4)));
    el.stage.style.setProperty('--split', next + '%');
  }
});

/* ── offline shell ─────────────────────────────────────────────── */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((err) => {
      // A failed registration is not a user-facing problem: the app works
      // online either way. Record it for the smoke suite instead of throwing.
      window.__swError = String(err && err.message || err);
    });
  });
}

/* test/debug handle — used by the smoke suite, harmless in production */
window.__app = {
  get state() {
    const r = state.result;
    return {
      srcW: state.srcW, srcH: state.srcH, workW: state.workW, workH: state.workH,
      scale: state.scale, mode: state.mode, busy: state.busy, queued: state.queued,
      gen: state.gen || 0, img: !!state.img, capped: state.capped, planes: null,
      hasAlpha: !!state.hasAlpha, aiBackend: state.aiBackend || null,
      leftPane: 'naive-stretch',
      measureTiles: r ? r.stats.tiles : 0, measureSampled: r ? r.stats.sampled : 0,
      result: r ? {
        w: r.w, h: r.h, stats: r.stats, plan: r.plan, ms: r.ms,
        bytes: r.blob ? r.blob.size : 0, format: r.format,
      } : null,
    };
  },
  acceptFile, process, setSplit,
};
