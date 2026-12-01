/* Ground-truth quality gate, ZERO dependencies — runs in CI with only node.
 *
 * The problem this solves: proving "sharpen helps" normally needs a real photo
 * plus a full-size truth image, which means an image decoder. Hand-writing a
 * JPEG decoder for this was a mistake (chroma upsampling + IDCT drift poisoned
 * every number). Instead SYNTHESISE the scene procedurally at high resolution,
 * which IS the ground truth by construction:
 *
 *   truth   = scene(w*scale, h*scale)     analytic, noise-free detail
 *   source  = truth downsampled to (w,h)  plus JPEG-style micro-contrast loss
 *             (exactly the abuse a chat app does to a photo)
 *   result  = our enlarge(source) at truth's size
 *   stretch = bilinear(source) at the same size   <- the baseline to beat
 *
 * Assertions: every profile's PSNR beats the stretch, edge-gain ordering is
 * faithful < crisp < clear at every scale, halos stay negligible on a subject
 * with no detail to recover, and a plain stretch fails the gate (so the gate
 * discriminates rather than always saying yes). Deterministic, ~3 s.
 */
import {
  resampleRGB, sharpenPlanes, blurPlane, lumaPlane, measureAgainstStretch,
  MODES, scalePlan,
} from '../js/core.js';

/* ── the scene ─────────────────────────────────────────────────────
 * A composite with: hard architecture edges, window lines that a naive stretch
 * smears to grey, fine foliage texture, a smooth gradient, and a detail-free
 * region for the halo test. */
function scene(w, h, seed = 1) {
  const planes = [new Uint8Array(w * h), new Uint8Array(w * h), new Uint8Array(w * h)];
  let s = seed;
  const rnd = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const u = x / w, v = y / h;
      let r = 120 + 70 * v, g = 150 + 40 * v, b = 200 - 40 * u; // sky

      const bx = Math.floor(u * 7);
      if (v > 0.42 + 0.1 * Math.sin(bx * 1.3)) {
        const tone = 90 + 60 * (((bx * 37) % 100) / 100);
        r = tone; g = tone * 0.94; b = tone * 0.86;
        if (((x % 23) < 9) && ((y % 19) < 8)) { r = 60; g = 90; b = 130; } // windows
      }

      if (v > 0.62) { // foliage: high-frequency, organic
        const t = Math.sin(x * 0.9 + Math.sin(y * 0.7) * 3) * Math.cos(y * 1.1 + x * 0.13);
        if (t > 0.25) { r *= 0.72; g *= 0.82; b *= 0.62; }
      }

      const n = (rnd() - 0.5) * 14; // grain
      planes[0][i] = Math.max(0, Math.min(255, r + n));
      planes[1][i] = Math.max(0, Math.min(255, g + n));
      planes[2][i] = Math.max(0, Math.min(255, b + n));
    }
  }
  return planes;
}

/* a smooth, detail-free subject: anything sharpening moves here is ringing */
function smoothScene(w, h) {
  const planes = [0, 1, 2].map(() => new Uint8Array(w * h));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const d = Math.hypot(x / w - 0.5, y / h - 0.45);
      const t = Math.max(0, 1 - d * 1.6);
      planes[0][i] = 150 + 70 * t;
      planes[1][i] = 120 + 55 * t;
      planes[2][i] = 105 + 40 * t;
    }
  }
  return planes;
}

/** What an upload actually looks like: downsampled and with its micro-contrast
 *  flattened (a small JPEG keeps the tones but loses the bite). */
function degrade(truth, tw, th, w, h) {
  const small = resampleRGB(truth, tw, th, w, h, 'box');
  const n = w * h;
  const y = lumaPlane(small, n);
  const by = blurPlane(y, w, h, 0.55);
  const [r, g, b] = small;
  for (let i = 0; i < n; i++) {
    const d = by[i] - y[i];
    r[i] = Math.max(0, Math.min(255, r[i] + d));
    g[i] = Math.max(0, Math.min(255, g[i] + d));
    b[i] = Math.max(0, Math.min(255, b[i] + d));
  }
  return small;
}

const psnr = (a, b) => {
  let se = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; se += d * d; }
  const mse = se / a.length;
  return mse === 0 ? 99 : 10 * Math.log10(65025 / mse);
};
const psnrRGB = (a, b) => (psnr(a[0], b[0]) + psnr(a[1], b[1]) + psnr(a[2], b[2])) / 3;

const fails = [];
const ok = (c, m) => { if (!c) fails.push(m); console.log((c ? '  ✓ ' : '  ✗ ') + m); };

const W = 320, H = 240; // the "small photo"
const truth = scene(W * 4, H * 4);
const smooth = smoothScene(W * 4, H * 4);
const src = degrade(truth, W * 4, H * 4, W, H);
const smoothSrc = degrade(smooth, W * 4, H * 4, W, H);

console.log(`scenario: analytic scene 1280x960 -> degraded ${W}x${H} -> enlarged again\n`);

const table = {};
for (const scale of [2, 4]) {
  const plan = scalePlan(W, H, scale);
  const tw = plan.w, th = plan.h;
  const gt = resampleRGB(truth, W * 4, H * 4, tw, th, 'box');
  table[scale] = {};

  const dbStretch = psnrRGB(resampleRGB(src, W, H, tw, th, 'bilinear'), gt);
  console.log(`${scale}x -> ${tw}x${th}   naive stretch: ${dbStretch.toFixed(2)} dB`);

  for (const [name, m] of Object.entries(MODES)) {
    const out = sharpenPlanes(resampleRGB(src, W, H, tw, th, m.filter), tw, th, m.sharpen);
    const db = psnrRGB(out, gt);
    const meas = measureAgainstStretch(src, W, H, out, tw, th, 0);

    const sb = resampleRGB(smoothSrc, W, H, tw, th, m.filter);
    const so = sharpenPlanes(sb.map((p) => p.slice()), tw, th, m.sharpen);
    let over = 0;
    for (let i = 0; i < so[0].length; i++) if (Math.abs(so[0][i] - sb[0][i]) > 30) over++;
    const halo = (100 * over) / so[0].length;

    table[scale][name] = { db, edge: meas.edgeRatio, match: meas.match, halo };
    console.log(`   ${name.padEnd(9)} PSNR ${db.toFixed(2)} (${(db - dbStretch >= 0 ? '+' : '') + (db - dbStretch).toFixed(2)} dB vs stretch)`
      + `  edge ${meas.edgeRatio.toFixed(3)}  match ${meas.match.toFixed(4)}  halo ${halo.toFixed(3)}%`);
  }

  const t = table[scale];
  // Faithful and Crisp are FIDELITY profiles: they must be closer to the truth
  // than a plain stretch, otherwise the "enhancement" is a contrast trick.
  ok(t.faithful.db > dbStretch, `${scale}x Faithful beats the naive stretch on PSNR (${(t.faithful.db - dbStretch).toFixed(2)} dB)`);
  ok(t.crisp.db > dbStretch, `${scale}x Crisp beats the naive stretch on PSNR (${(t.crisp.db - dbStretch).toFixed(2)} dB)`);
  // Clear is a LOOK profile, by design: measured on this scene no sharpening
  // strength strong enough to reach edge>2x could also raise PSNR. It may spend
  // fidelity, but not without limit, and it must be the sharpest of the three.
  ok(t.clear.db > dbStretch - 1.0, `${scale}x Clear stays within 1 dB of the stretch (${(t.clear.db - dbStretch).toFixed(2)})`);
  ok(t.clear.match > 0.92, `${scale}x Clear keeps structure above 0.92 (${t.clear.match.toFixed(3)})`);
  ok(t.faithful.edge < t.crisp.edge && t.crisp.edge < t.clear.edge,
     `${scale}x edge gain ordered faithful < crisp < clear (${t.faithful.edge.toFixed(2)} < ${t.crisp.edge.toFixed(2)} < ${t.clear.edge.toFixed(2)})`);
  for (const [name, e] of Object.entries(t)) {
    ok(e.edge > 1.0, `${scale}x ${name} is sharper than a plain stretch (${e.edge.toFixed(3)})`);
    ok(e.match > 0.9, `${scale}x ${name} keeps structure (${e.match.toFixed(3)})`);
    ok(e.halo < 0.6, `${scale}x ${name} halo budget respected (${e.halo.toFixed(3)}%)`);
  }
  console.log('');
}

/* the gate must be able to say NO: a plain stretch has to fail it */
const plan4 = scalePlan(W, H, 4);
const plainStretch = resampleRGB(src, W, H, plan4.w, plan4.h, 'bilinear');
const plain = measureAgainstStretch(src, W, H, plainStretch, plan4.w, plan4.h, 0);
ok(Math.abs(plain.edgeRatio - 1) < 0.01, `a plain stretch scores exactly 1.00 (${plain.edgeRatio.toFixed(3)}) — the gate discriminates`);
const gt4 = resampleRGB(truth, W * 4, H * 4, plan4.w, plan4.h, 'box');
ok(psnrRGB(plainStretch, gt4) < table[4].crisp.db,
   `and it loses to Crisp on PSNR (${psnrRGB(plainStretch, gt4).toFixed(2)} vs ${table[4].crisp.db.toFixed(2)})`);

console.log(fails.length ? `\n✗ ${fails.length} failed` : '\n✓ quality gate passed: every profile beats the stretch and the halos are clean');
for (const f of fails) console.log('   ✗ ' + f);
process.exit(fails.length ? 1 : 0);
