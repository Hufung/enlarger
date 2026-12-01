/* node --input-type=module < tests/core.test.mjs  (no deps) */
import {
  FILTERS, LIMITS, MODES, capInput, scalePlan, resamplePlane, resampleRGB,
  lumaPlane, blurPlane, sharpenPlanes, compareStructure, outputName,
  hasAlpha, premultiply, unpremultiply, measureAgainstStretch,
} from '../js/core.js';

let pass = 0;
const fails = [];
const eq = (a, b, msg) => { if (a === b) pass++; else fails.push(`${msg}: got ${a}, want ${b}`); };
const ok = (c, msg) => { if (c) pass++; else fails.push(msg); };
const near = (a, b, tol, msg) => ok(Math.abs(a - b) <= tol, `${msg}: got ${a}, want ~${b} ±${tol}`);

/* 1. identity */
{
  const w = 7, h = 5;
  const src = new Uint8Array(w * h).map((_, i) => (i * 37) % 256);
  const out = resamplePlane(src, w, h, w, h, 'lanczos3');
  ok(out.length === w * h && out.every((v, i) => v === src[i]), 'identity resample must be byte-exact');
}

/* 2. 2x upscale of a vertical step edge: monotone, bounded, edge preserved */
{
  const w = 8, h = 8;
  const src = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) src[y * w + x] = x < 4 ? 20 : 220;
  for (const f of Object.keys(FILTERS)) {
    const out = resamplePlane(src, w, h, w * 2, h * 2, f);
    eq(out.length, w * 2 * h * 2, `${f} output size`);
    let min = 255, max = 0;
    for (const v of out) { if (v < min) min = v; if (v > max) max = v; }
    ok(min >= 0 && max <= 255, `${f} must stay in 8-bit range`);
    if (f !== 'box') {
      // ringing is allowed but must be small: cubic/lanczos overshoot on a step edge < 60 levels
      ok(min >= 20 - 60 && max <= 220 + 60, `${f} ringing ${min}..${max} must stay bounded`);
    }
    // the left half must stay dark and the right half light
    const midL = out[3 * (w * 2) + 2], midR = out[3 * (w * 2) + 13];
    ok(midL < 60, `${f} left stays dark (${midL})`);
    ok(midR > 180, `${f} right stays light (${midR})`);
  }
}

/* 3. box downscale = exact area average of an even split */
{
  const w = 4, h = 2;
  const src = new Uint8Array([0, 0, 200, 200, 0, 0, 200, 200]);
  const out = resamplePlane(src, w, h, 2, 1, 'box');
  eq(out[0], 0, 'box downscale left average');
  eq(out[1], 200, 'box downscale right average');
}

/* 4. downscale of a checkerboard by box ≈ uniform mid grey */
{
  const w = 64, h = 64;
  const src = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) src[y * w + x] = ((x + y) & 1) ? 255 : 0;
  const out = resamplePlane(src, w, h, 8, 8, 'box');
  const mean = out.reduce((a, b) => a + b, 0) / out.length;
  near(mean, 127.5, 6, 'box downscale of checkerboard averages to mid grey');
}

/* 5. blur leaves a flat plane flat, and a step edge softens */
{
  const w = 16, h = 8;
  const flat = new Uint8Array(w * h).fill(128);
  const b = blurPlane(flat, w, h, 1.2);
  ok(b.every((v) => Math.abs(v - 128) <= 1), 'blur must not shift a flat plane');
  const step = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) step[y * w + x] = x < 8 ? 40 : 200;
  const s = blurPlane(step, w, h, 1.2);
  ok(s[4 * w + 8] > 40 && s[4 * w + 8] < 200, 'blur must create intermediate values across the edge');
}

/* 6. double 2x of a lossless gradient must be monotone-ish and not wrap */
{
  const w = 40, h = 40;
  const planes = [0, 1, 2].map((c) => {
    const p = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p[y * w + x] = (x * 6 + c * 40) & 255;
    return p;
  });
  const out = resampleRGB(planes, w, h, w * 4, h * 4, 'lanczos3');
  ok(out.length === 3 && out[0].length === w * 4 * h * 4, 'rgb resample keeps 3 planes');
  for (const p of out) for (let i = 0; i < p.length; i += 97) ok(p[i] >= 0 && p[i] <= 255, 'rgb plane in range');
}

/* 7. sharpen: flat area untouched, edge gets steeper, delta clamped */
{
  const w = 32, h = 16;
  const flatPlanes = [0, 1, 2].map(() => new Uint8Array(w * h).fill(120));
  const before = JSON.stringify(flatPlanes.map((p) => Array.from(p)));
  sharpenPlanes(flatPlanes, w, h, MODES.clear.sharpen);
  eq(JSON.stringify(flatPlanes.map((p) => Array.from(p))), before, 'sharpen must leave a flat region byte-identical');

  const mk = () => {
    const p = [0, 1, 2].map(() => new Uint8Array(w * h));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = x < 16 ? 90 : 150;
      p[0][y * w + x] = v; p[1][y * w + x] = v; p[2][y * w + x] = v;
    }
    return p;
  };
  const a = mk();
  const ya = lumaPlane(a, w * h);
  const sharpened = sharpenPlanes(mk(), w, h, MODES.clear.sharpen);
  const yb = lumaPlane(sharpened, w * h);
  const yRow = 8 * w;
  // the step must become steeper (bigger jump between x=15 and x=16)
  const jumpA = ya[yRow + 16] - ya[yRow + 15];
  const jumpB = yb[yRow + 16] - yb[yRow + 15];
  ok(jumpB > jumpA, `sharpen steepens the edge (${jumpA} -> ${jumpB})`);
  let maxDev = 0;
  for (let i = 0; i < w * h; i++) maxDev = Math.max(maxDev, Math.abs(yb[i] - ya[i]));
  ok(maxDev <= MODES.clear.sharpen.limit + 1, `sharpen delta clamped (${maxDev} <= ${MODES.clear.sharpen.limit + 1})`);
  eq(sharpened[0][0], 90, 'sharpen does not lift far-from-edge pixels');
}

/* 8. compareStructure */
{
  const w = 48, h = 48;
  const y = new Uint8Array(w * h);
  for (let yy = 0; yy < h; yy++) for (let x = 0; x < w; x++) {
    y[yy * w + x] = ((x >> 2) + (yy >> 2)) % 2 ? 40 : 210;
  }
  const self = compareStructure(y, y.slice(), w, h);
  near(self.match, 1, 0.001, 'identical structure scores ~1');
  near(self.edgeRatio, 1, 0.001, 'identical structure edgeRatio ~1');

  const blurred = blurPlane(y, w, h, 2.2);
  const cmp = compareStructure(y, blurred, w, h);
  // a 2.2px blur on a 4px checkerboard wipes most of the energy; what must
  // survive is the coarse edge-field orientation, not the fine grid
  ok(cmp.match > 0.6, `blur keeps coarse orientation (${cmp.match})`);
  ok(cmp.edgeRatio < 0.75, `blur lowers edge strength (${cmp.edgeRatio})`);

  const noise = new Uint8Array(w * h).map(() => (Math.random() * 255) | 0);
  const cmpN = compareStructure(y, noise, w, h);
  ok(cmpN.match < 0.6 || cmpN.counted === 0, `noise does not match structure (${cmpN.match})`);
}

/* 9. geometry helpers */
{
  const big = capInput(6000, 4000);
  ok(big.w * big.h <= LIMITS.inputPixels, 'capInput respects the pixel cap');
  ok(big.downscaled && big.factor < 1, 'capInput reports it downscaled');
  const small = capInput(1200, 900);
  ok(!small.downscaled && small.w === 1200 && small.h === 900, 'capInput leaves small images alone');

  // 3000x2000 @2x lands exactly ON the output cap (24e6) -> allowed, not clipped
  const pEdge = scalePlan(3000, 2000, 2);
  ok(pEdge.clipped === false && pEdge.w === 6000, 'exactly-at-cap output is allowed');
  const p2 = scalePlan(3200, 2400, 2);
  ok(p2.clipped === true, '3200x2400 @2x must be clip-reported');
  ok(p2.w * p2.h <= LIMITS.outputPixels, 'scalePlan respects output pixel cap');
  ok(Math.max(p2.w, p2.h) <= LIMITS.outputEdge, 'scalePlan respects edge cap');
  const p1 = scalePlan(800, 600, 2);
  ok(!p1.clipped && p1.w === 1600 && p1.h === 1200, 'scalePlan leaves a small 2x alone');
}

/* 10. naming */
{
  eq(outputName('photo.JPG', 2, 'image/jpeg'), 'photo@2x.jpg', 'jpeg name');
  eq(outputName('scan.png', 1.5, 'image/webp'), 'scan@1.5x.webp', 'webp name');
  eq(outputName('', 3, 'image/png'), 'image@3x.png', 'empty name falls back');
  eq(outputName('a.b.c.tiff', 4, 'image/png'), 'a.b.c@4x.png', 'only the last extension is replaced');
}

/* 11. alpha: premultiply round-trip, and sharpen must not paint into holes */
{
  const n = 4;
  const mk = () => [
    new Uint8Array([0, 255, 0, 255]),
    new Uint8Array([0, 255, 0, 255]),
    new Uint8Array([0, 255, 0, 255]),
    new Uint8Array([0, 255, 128, 255]),
  ];
  ok(hasAlpha(mk()[3], n) === true, 'hasAlpha spots a partially transparent plane');
  ok(hasAlpha(new Uint8Array(n).fill(255), n) === false, 'hasAlpha says no on opaque data');

  const p = premultiply(mk(), n);
  eq(p[0][1], 255, 'opaque pixel untouched by premultiply');
  near(p[0][2], 0, 1, 'zero-alpha pixel becomes black in premultiplied space');
  const back = unpremultiply(p.map((x) => x.slice()), n);
  near(back[0][1], 255, 1, 'unpremultiply restores opaque colour');
  eq(p[3][1], 255, 'alpha plane is not modified by premultiply (opaque entry)');
  eq(p[3][2], 128, 'alpha keeps its own partial value');

  // sharpen: a fully transparent region must stay byte-identical
  const w = 24, h = 12;
  const planes = [0, 1, 2].map(() => new Uint8Array(w * h));
  const alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const v = x < 12 ? 40 : 210;
    planes[0][i] = planes[1][i] = planes[2][i] = v;
    alpha[i] = x < 12 ? 0 : 255;
  }
  const before = planes.map((pl) => Array.from(pl.slice(0, 12)));
  sharpenPlanes([...planes, alpha], w, h, MODES.clear.sharpen);
  ok(before.every((row, k) => row.every((v, i) => planes[k][i] === v)),
     'sharpen leaves fully transparent pixels byte-identical (no halo into the holes)');
}

/* 12. the stretch baseline is what the readout claims to measure */
{
  const w = 48, h = 48;
  const mk = () => {
    const pl = [0, 1, 2].map(() => new Uint8Array(w * h));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = ((x >> 2) + (y >> 2)) % 2 ? 50 : 200;
      pl[0][y * w + x] = pl[1][y * w + x] = pl[2][y * w + x] = v;
    }
    return pl;
  };
  const src = mk();
  // resampling with bilinear == the baseline, so the ratio must be exactly 1
  const self = resampleRGB(src, w, h, w * 2, h * 2, 'bilinear');
  const m = measureAgainstStretch(src, w, h, self, w * 2, h * 2);
  near(m.edgeRatio, 1, 0.002, 'a pure bilinear stretch scores edgeRatio 1.00 against its own baseline');
  near(m.match, 1, 0.002, 'and match 1.00');

  // a sharper result must score above 1
  const sharp = sharpenPlanes(resampleRGB(src, w, h, w * 2, h * 2, 'cubic'), w * 2, h * 2, MODES.clear.sharpen);
  const m2 = measureAgainstStretch(src, w, h, sharp, w * 2, h * 2);
  ok(m2.edgeRatio > 1.05, `sharpened cubic scores above 1 (${m2.edgeRatio.toFixed(3)})`);

  // the proxy path must give the SAME verdict as the full-size path
  const mFull = measureAgainstStretch(src, w, h, sharp, w * 2, h * 2, 0);
  const mTile = measureAgainstStretch(src, w, h, sharp, w * 2, h * 2, 400);
  near(mTile.edgeRatio, mFull.edgeRatio, 0.06, 'native-resolution tiles agree with the full pass');
  // on a 96px image the tile floor (96px) exceeds the image, so sampling cannot
  // beat the full pass — the honest requirement is only that it never misreports
  ok(mTile.tiles >= 1, `tiled measurement ran on the small image (${mTile.tiles} tile)`);
  ok(mTile.edgeRatio > 1.05, `and still reports the sharpening (${mTile.edgeRatio.toFixed(3)})`);

  // a genuine large image: the proxy must agree while still being much smaller
  const bigW = 640, bigH = 640;
  const bigSrc = [0, 1, 2].map(() => {
    const pl = new Uint8Array(bigW * bigH);
    for (let y = 0; y < bigH; y++) for (let x = 0; x < bigW; x++) {
      const v = ((x >> 3) + (y >> 3)) % 2 ? 45 : 205;
      pl[y * bigW + x] = v;
    }
    return pl;
  });
  const bigOut = sharpenPlanes(
    resampleRGB(bigSrc, bigW, bigH, bigW * 2, bigH * 2, 'cubic'),
    bigW * 2, bigH * 2, MODES.clear.sharpen,
  );
  const mBFull = measureAgainstStretch(bigSrc, bigW, bigH, bigOut, bigW * 2, bigH * 2, 0);
  const mBTile = measureAgainstStretch(bigSrc, bigW, bigH, bigOut, bigW * 2, bigH * 2, 250000);
  near(mBTile.edgeRatio, mBFull.edgeRatio, 0.06, 'tiles agree on edge gain for a 1.6 MP result');
  near(mBTile.match, mBFull.match, 0.02, 'tiles agree on structure');
  ok(mBTile.sampled < mBFull.sampled / 3, `and sample under a third of the pixels (${mBTile.sampled} of ${mBFull.sampled})`);

  // THE REGRESSION that shipped once: the old code measured on a SMALL proxy by
  // area-averaging the output down, which wiped the fine texture the sharpen had
  // just restored and reported ~1.0 for a genuinely 1.6x result.
  // The shipped bug reproduced on the OLD path: shrink the output with an area
  // filter, then compare against a stretch at that same shrunken size. Sweep the
  // size and print it, so the test documents WHERE downsampling starts to lie.
  const sweep = [];
  for (const PW of [64, 100, 160, 256, 400]) {
    const shrunkOut = resampleRGB(bigOut, bigW * 2, bigH * 2, PW, PW, 'box');
    const m = measureAgainstStretch(bigSrc, bigW, bigH, shrunkOut, PW, PW, 0);
    sweep.push(`${PW}px:${m.edgeRatio.toFixed(2)}`);
  }
  console.log('  downscaled-proxy sweep (true ' + mBFull.edgeRatio.toFixed(2) + ') -> ' + sweep.join('  '));
  const worst = Math.min(...sweep.map((s) => parseFloat(s.split(':')[1])));
  ok(worst < mBFull.edgeRatio - 0.2,
     `a shrunk proxy under-reports by >0.2 edge gain (worst ${worst.toFixed(2)} vs ${mBFull.edgeRatio.toFixed(2)}) — hence native tiles`);
}

console.log(fails.length ? `\n✗ ${fails.length} failed / ${pass} passed` : `\n✓ all ${pass} assertions passed`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(fails.length ? 1 : 0);
