/* Enlarger — pure pixel maths. No DOM, no canvas, no globals.
 * Everything here is unit-testable under node. */

/* ── resampling kernels ─────────────────────────────────────────── */

export const FILTERS = {
  cubic: {
    label: 'Catmull–Rom cubic',
    support: 2,
    k(x) {
      x = Math.abs(x);
      if (x < 1) return 1.5 * x * x * x - 2.5 * x * x + 1;
      if (x < 2) return -0.5 * x * x * x + 2.5 * x * x - 4 * x + 2;
      return 0;
    },
  },
  lanczos3: {
    label: 'Lanczos 3',
    support: 3,
    k(x) {
      if (x === 0) return 1;
      if (x <= -3 || x >= 3) return 0;
      const ax = Math.PI * x;
      return (3 * Math.sin(ax) * Math.sin(ax / 3)) / (ax * ax);
    },
  },
  bilinear: {
    label: 'Bilinear (naive stretch)',
    support: 1,
    k(x) {
      x = Math.abs(x);
      return x < 1 ? 1 - x : 0;
    },
  },
  box: {
    label: 'Box (area average)',
    support: 0.5,
    k(x) {
      return Math.abs(x) <= 0.5 ? 1 : 0;
    },
  },
};

/* ── limits ──────────────────────────────────────────────────────
 * Chosen so a mid-range phone survives: peak live memory is roughly
 * (in planes + one float intermediate + out planes), i.e. ~5 bytes
 * per source pixel + ~4 bytes per output pixel per channel pass. */
export const LIMITS = {
  inputPixels: 16e6, // decode cap — bigger files are area-averaged first
  outputPixels: 24e6, // hard ceiling for any one result
  outputEdge: 8192,
};

/* ── mode presets ──────────────────────────────────────────────────
 * Each preset is a filter + a sharpening profile. "amount" is the
 * unsharp strength, "guard" is the edge level (0-255) at which the
 * gain tapers off so strong edges do not bloom into halos. */
export const MODES = {
  // Ordered BY CONSTRUCTION: measured edge gain against a naive stretch must rise
  // faithful < crisp < clear at every scale. A Lanczos kernel is itself sharper
  // than a bilinear baseline (edge ~1.19 at 4x before any sharpening), so
  // "Faithful" uses cubic + a light pass to stay genuinely gentle.
  faithful: {
    label: 'Faithful',
    hint: 'Keeps the look of your photo. Soft edges stay soft.',
    filter: 'cubic',
    sharpen: { amount: 0.45, radius: 1.0, threshold: 3, guard: 22, limit: 18 },
  },
  crisp: {
    label: 'Crisp',
    hint: 'The default. Text, foliage and fabric come back.',
    filter: 'cubic',
    sharpen: { amount: 1.6, radius: 2.0, threshold: 2, guard: 30, limit: 56 },
  },
  clear: {
    label: 'Clear',
    hint: 'Aggressive. Great for screenshots and scans, risky on skin.',
    filter: 'cubic',
    sharpen: { amount: 2.0, radius: 1.8, threshold: 1, guard: 32, limit: 72 },
  },
};

/* ── geometry ──────────────────────────────────────────────────── */

export function capInput(w, h, cap = LIMITS.inputPixels) {
  const px = w * h;
  if (px <= cap) return { w, h, downscaled: false, factor: 1 };
  const f = Math.sqrt(cap / px);
  // rounding must never push the product back over the cap
  let nw = Math.max(1, Math.round(w * f));
  let nh = Math.max(1, Math.round(h * f));
  while (nw * nh > cap) {
    if (nw >= nh) nw--; else nh--;
  }
  return {
    w: nw,
    h: nh,
    downscaled: true,
    factor: nw / w,
  };
}

/** What each scale button would actually deliver for this image. */
export function scalePlan(w, h, scale, limits = LIMITS) {
  let ow = Math.round(w * scale);
  let oh = Math.round(h * scale);
  const longEdge = Math.max(ow, oh);
  let clipped = false;
  if (longEdge > limits.outputEdge) {
    const f = limits.outputEdge / longEdge;
    ow = Math.max(1, Math.round(ow * f));
    oh = Math.max(1, Math.round(oh * f));
    clipped = true;
  }
  if (ow * oh > limits.outputPixels) {
    const f = Math.sqrt(limits.outputPixels / (ow * oh));
    ow = Math.max(1, Math.round(ow * f));
    oh = Math.max(1, Math.round(oh * f));
    while (ow * oh > limits.outputPixels) {
      if (ow >= oh) ow--; else oh--;
    }
    clipped = true;
  }
  return { w: ow, h: oh, scale: ow / w, clipped };
}

/* ── separable resampler ───────────────────────────────────────── */

const ISCALE = 16; // Int16 intermediate precision: 1/16 of a level

function buildWeights(srcLen, dstLen, filter) {
  const ratio = srcLen / dstLen; // > 1 when shrinking
  const widen = ratio > 1 ? ratio : 1;
  const radius = filter.support * widen;
  const stride = Math.ceil(radius * 2) + 2;
  const idx = new Int32Array(dstLen * stride);
  const wts = new Float32Array(dstLen * stride);
  const count = new Int32Array(dstLen);

  for (let i = 0; i < dstLen; i++) {
    const c = (i + 0.5) * ratio - 0.5;
    const lo = Math.ceil(c - radius - 1e-9);
    const hi = Math.floor(c + radius + 1e-9);
    let sum = 0;
    let n = 0;
    for (let j = lo; j <= hi; j++) {
      const w = filter.k((j - c) / widen);
      if (w === 0) continue;
      let s = j;
      if (s < 0) s = 0;
      else if (s >= srcLen) s = srcLen - 1;
      idx[i * stride + n] = s;
      wts[i * stride + n] = w;
      sum += w;
      n++;
    }
    if (n === 0 || sum === 0) {
      // degenerate kernel — fall back to nearest neighbour
      const s = Math.min(srcLen - 1, Math.max(0, Math.round(c)));
      idx[i * stride] = s;
      wts[i * stride] = 1;
      n = 1;
    } else {
      for (let k = 0; k < n; k++) wts[i * stride + k] /= sum;
    }
    count[i] = n;
  }
  return { idx, wts, count, stride };
}

/** One 8-bit plane, separable resample. Returns a new Uint8Array. */
export function resamplePlane(src, srcW, srcH, dstW, dstH, filterName = 'cubic') {
  const filter = FILTERS[filterName] || FILTERS.cubic;
  if (dstW === srcW && dstH === srcH) return src.slice();

  const hx = buildWeights(srcW, dstW, filter);
  // Intermediate pass is Int16 (not Float32) at 1/16 level precision: a 24 MP
  // output would otherwise need a 96 MB float buffer, which kills phones.
  // Range ±2047 levels is far past any real ringing.
  const tmp = new Int16Array(dstW * srcH);
  for (let y = 0; y < srcH; y++) {
    const row = y * srcW;
    const out = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const n = hx.count[x];
      const base = x * hx.stride;
      let acc = 0;
      for (let i = 0; i < n; i++) acc += src[row + hx.idx[base + i]] * hx.wts[base + i];
      const v = acc * ISCALE;
      tmp[out + x] = v > 32767 ? 32767 : v < -32768 ? -32768 : v | 0;
    }
  }

  const vy = buildWeights(srcH, dstH, filter);
  const out = new Uint8Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const n = vy.count[y];
    const base = y * vy.stride;
    const o = y * dstW;
    for (let x = 0; x < dstW; x++) {
      let acc = 0;
      for (let i = 0; i < n; i++) acc += tmp[vy.idx[base + i] * dstW + x] * vy.wts[base + i];
      acc /= ISCALE;
      out[o + x] = acc <= 0 ? 0 : acc >= 255 ? 255 : (acc + 0.5) | 0;
    }
  }
  return out;
}

export function resampleRGB(planes, srcW, srcH, dstW, dstH, filterName) {
  return planes.map((p) => resamplePlane(p, srcW, srcH, dstW, dstH, filterName));
}

/* ── alpha ────────────────────────────────────────────────────────
 * Transparent PNGs (logos, screenshots with rounded corners) must be resampled
 * with PREMULTIPLIED colour, or every transparent pixel contributes black and
 * the result grows a dark fringe. We also must not force alpha to 255, which
 * would turn a transparent logo into a black-background rectangle. */

export function hasAlpha(a, n) {
  if (!a) return false;
  for (let i = 0; i < n; i++) if (a[i] !== 255) return true;
  return false;
}

export function premultiply(planes, n) {
  const [r, g, b, a] = planes;
  if (!a) return planes;
  for (let i = 0; i < n; i++) {
    const al = a[i];
    if (al === 255) continue;
    const f = al / 255;
    r[i] = (r[i] * f + 0.5) | 0;
    g[i] = (g[i] * f + 0.5) | 0;
    b[i] = (b[i] * f + 0.5) | 0;
  }
  return planes;
}

export function unpremultiply(planes, n) {
  const [r, g, b, a] = planes;
  if (!a) return planes;
  for (let i = 0; i < n; i++) {
    const al = a[i];
    if (al === 255) continue;
    if (al === 0) { r[i] = 0; g[i] = 0; b[i] = 0; continue; }
    const f = 255 / al;
    r[i] = Math.min(255, (r[i] * f + 0.5) | 0);
    g[i] = Math.min(255, (g[i] * f + 0.5) | 0);
    b[i] = Math.min(255, (b[i] * f + 0.5) | 0);
  }
  return planes;
}

/* ── luma ──────────────────────────────────────────────────────── */

export function lumaPlane(planes, n) {
  const [r, g, b] = planes;
  const y = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    y[i] = (r[i] * 0.299 + g[i] * 0.587 + b[i] * 0.114) | 0;
  }
  return y;
}

/* ── blur (for unsharp mask) ───────────────────────────────────── */

export function gaussianWeights(sigma) {
  const radius = Math.max(1, Math.ceil(sigma * 2));
  const w = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    w[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < w.length; i++) w[i] /= sum;
  return { w, radius };
}

export function blurPlane(src, w, h, sigma) {
  const { w: kw, radius } = gaussianWeights(sigma);
  const tmp = new Float32Array(w * h);
  // horizontal, clamp-to-edge
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        let s = x + i;
        if (s < 0) s = 0;
        else if (s >= w) s = w - 1;
        acc += src[row + s] * kw[i + radius];
      }
      tmp[row + x] = acc;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        let s = y + i;
        if (s < 0) s = 0;
        else if (s >= h) s = h - 1;
        acc += tmp[s * w + x] * kw[i + radius];
      }
      out[y * w + x] = acc <= 0 ? 0 : acc >= 255 ? 255 : (acc + 0.5) | 0;
    }
  }
  return out;
}

/* ── adaptive unsharp mask ─────────────────────────────────────────
 * Luminance-only, so chroma noise is not amplified. The gain is
 * tapered by |high-pass| (guard) and the delta is clamped (limit),
 * which is what keeps Clear mode from turning edges into white
 * outlines. */
export function sharpenPlanes(planes, w, h, opts) {
  const { amount, radius, threshold, guard, limit } = opts;
  if (amount <= 0) return planes;
  const n = w * h;
  const y = lumaPlane(planes, n);
  const blur = blurPlane(y, w, h, Math.max(0.35, radius * 0.75));
  const [r, g, b, a] = planes;
  const guard2 = guard * guard;
  for (let i = 0; i < n; i++) {
    // a transparent pixel has no colour to sharpen, and lifting it would
    // paint a halo into the empty area
    if (a && a[i] === 0) continue;
    const d = y[i] - blur[i];
    const ad = d < 0 ? -d : d;
    if (ad <= threshold) continue;
    const gain = (amount * guard2) / (guard2 + ad * ad); // 1.0 at flat, ->0 at hard edges
    let delta = gain * d;
    if (delta > limit) delta = limit;
    else if (delta < -limit) delta = -limit;
    const ri = r[i] + delta;
    const gi = g[i] + delta;
    const bi = b[i] + delta;
    r[i] = ri < 0 ? 0 : ri > 255 ? 255 : (ri + 0.5) | 0;
    g[i] = gi < 0 ? 0 : gi > 255 ? 255 : (gi + 0.5) | 0;
    b[i] = bi < 0 ? 0 : bi > 255 ? 255 : (bi + 0.5) | 0;
  }
  return planes;
}

/* ── measurement ───────────────────────────────────────────────────
 * Compares two luma planes of equal size: how much of the original's
 * structure survived, and how much steeper the edges got. */
export function sobel(y, w, h) {
  const gx = new Float32Array(w * h);
  const gy = new Float32Array(w * h);
  for (let yy = 1; yy < h - 1; yy++) {
    const r0 = (yy - 1) * w;
    const r1 = yy * w;
    const r2 = (yy + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const a = y[r0 + x - 1], b0 = y[r0 + x], c = y[r0 + x + 1];
      const d = y[r1 + x - 1], f = y[r1 + x + 1];
      const g0 = y[r2 + x - 1], h0 = y[r2 + x], i = y[r2 + x + 1];
      gx[r1 + x] = c + 2 * f + i - (a + 2 * d + g0);
      gy[r1 + x] = g0 + 2 * h0 + i - (a + 2 * b0 + c);
    }
  }
  return { gx, gy };
}

/* Geometry is compared on BLURRED luma, not raw luma. Sharpening legitimately
 * moves pixel values at an edge, so a raw-gradient cosine punishes exactly the
 * effect we are trying to measure; blurring both sides first leaves only
 * "are the lines in the same place", which is what STRUCTURE KEPT means.
 * Sharpness is reported separately by edgeRatio. */
/* Accumulate gradient-agreement arithmetic over one region. */
function pairStatsAccumulate(yA, yB, w, h, acc) {
  if (w < 3 || h < 3) return acc;
  const blA = blurPlane(yA, w, h, 1.2);
  const blB = blurPlane(yB, w, h, 1.2);
  const A = sobel(blA, w, h);
  const B = sobel(blB, w, h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const ax = A.gx[i], ay = A.gy[i], bx = B.gx[i], by = B.gy[i];
      const ma = Math.abs(ax) + Math.abs(ay);
      const mb = Math.abs(bx) + Math.abs(by);
      if (ma < 12 && mb < 12) continue;
      acc.counted++;
      acc.dot += ax * bx + ay * by;
      acc.na += ax * ax + ay * ay;
      acc.nb += bx * bx + by * by;
      acc.sumA += ma;
      acc.sumB += mb;
    }
  }
  return acc;
}

function statsFromAcc(acc) {
  const cos = acc.na > 0 && acc.nb > 0 ? acc.dot / Math.sqrt(acc.na * acc.nb) : 0;
  return {
    match: Math.max(0, Math.min(1, cos)), // 1 = same lines, no drift
    edgeRatio: acc.sumA > 0 ? acc.sumB / acc.sumA : 1, // >1 = steeper than a stretch
    counted: acc.counted,
  };
}

/* Geometry is compared on BLURRED luma, not raw luma. Sharpening legitimately
 * moves pixel values at an edge, so a raw-gradient cosine punishes exactly the
 * effect we are trying to measure; blurring both sides first leaves only
 * "are the lines in the same place", which is what STRUCTURE KEPT means.
 * Sharpness is reported separately by edgeRatio. */
export function compareStructure(yA, yB, w, h) {
  return statsFromAcc(pairStatsAccumulate(yA, yB, w, h, {
    dot: 0, na: 0, nb: 0, sumA: 0, sumB: 0, counted: 0,
  }));
}

/** Bilinear (the "naive stretch") sample of a luma plane at output coordinates.
 *  Matches FILTERS.bilinear for the upscaling case, and area-averages when the
 *  output is smaller than the source. */
function bilinearLuma(y, srcW, srcH, outW, outH, ox, oy, w, h, outPlanes) {
  const res = new Float32Array(w * h);
  const sx = srcW / outW;
  const sy = srcH / outH;
  const big = sx > 1.0001 || sy > 1.0001;
  for (let j = 0; j < h; j++) {
    const oyy = oy + j;
    const cy = (oyy + 0.5) * sy - 0.5;
    for (let i = 0; i < w; i++) {
      const oxx = ox + i;
      const cx = (oxx + 0.5) * sx - 0.5;
      let v;
      if (!big) {
        const x0 = Math.floor(cx), y0 = Math.floor(cy);
        const fx = cx - x0, fy = cy - y0;
        const gx0 = Math.min(srcW - 1, Math.max(0, x0));
        const gx1 = Math.min(srcW - 1, Math.max(0, x0 + 1));
        const gy0 = Math.min(srcH - 1, Math.max(0, y0)) * srcW;
        const gy1 = Math.min(srcH - 1, Math.max(0, y0 + 1)) * srcW;
        const a0 = y[gy0 + gx0] + (y[gy0 + gx1] - y[gy0 + gx0]) * fx;
        const a1 = y[gy1 + gx0] + (y[gy1 + gx1] - y[gy1 + gx0]) * fx;
        v = a0 + (a1 - a0) * fy;
      } else {
        // shrinking: average the covered footprint (matches an area filter)
        const x0 = Math.max(0, Math.floor(cx - sx / 2));
        const x1 = Math.min(srcW - 1, Math.ceil(cx + sx / 2));
        const y0 = Math.max(0, Math.floor(cy - sy / 2));
        const y1 = Math.min(srcH - 1, Math.ceil(cy + sy / 2));
        let sum = 0, n = 0;
        for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) { sum += y[yy * srcW + xx]; n++; }
        v = n ? sum / n : 0;
      }
      res[j * w + i] = v;
    }
  }
  void outPlanes;
  return res;
}

/**
 * Measure an enlarged result against the honest baseline: what a naive bilinear
 * stretch to the same size would have produced. That stretch IS the smear users
 * complain about, so it is the only meaningful reference.
 *
 *   edgeRatio > 1  -> crisper than a plain stretch
 *   match     ~1   -> the lines stayed put (no warping/artefacts)
 *
 * COST: a full-size pass on 24 MP needs ~5 s (two bilinear planes + two Sobel
 * passes). Both statistics are ratios, so they can be measured on SAMPLES — but
 * degrading the image to reach that budget LIES: area-averaging to 1.2 MP turned
 * a true 1.63x edge gain into 1.04x, i.e. the readout told users their sharpening
 * did nothing. So sample TILES AT NATIVE RESOLUTION instead: same pixels per
 * second, no loss of fine detail. Set `budgetPixels` = 0 to force the full pass.
 *
 * Returns { match, edgeRatio, counted, sampled, tiles }.
 */
export function measureAgainstStretch(srcPlanes, srcW, srcH, outPlanes, outW, outH, budgetPixels = 7e5) {
  const total = outW * outH;
  const acc = { dot: 0, na: 0, nb: 0, sumA: 0, sumB: 0, counted: 0 };

  if (!budgetPixels || total <= budgetPixels) {
    const baseline = resampleRGB(srcPlanes, srcW, srcH, outW, outH, 'bilinear');
    const yA = lumaPlane(baseline, total);
    const yB = lumaPlane(outPlanes, total);
    pairStatsAccumulate(yA, yB, outW, outH, acc);
    return { ...statsFromAcc(acc), sampled: total, tiles: 1 };
  }

  const ySrc = lumaPlane(srcPlanes, srcW * srcH);
  const size = Math.max(96, Math.round(Math.sqrt(budgetPixels / 5)));
  const spots = [
    [0.5, 0.5], [0.16, 0.28], [0.84, 0.28], [0.16, 0.72], [0.84, 0.72],
  ];
  let tiles = 0;
  let sampled = 0;
  for (const [fx, fy] of spots) {
    // place tile centres so the rect stays fully inside the image
    const cx = Math.min(Math.max(fx * outW, size / 2), outW - size / 2);
    const cy = Math.min(Math.max(fy * outH, size / 2), outH - size / 2);
    const x0 = Math.max(0, Math.min(outW - size, Math.round(cx - size / 2)));
    const y0 = Math.max(0, Math.min(outH - size, Math.round(cy - size / 2)));
    const w = Math.min(size, outW - x0);
    const h = Math.min(size, outH - y0);
    if (w < 8 || h < 8) continue;

    const yB = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) {
      const row = (y0 + j) * outW + x0;
      for (let i = 0; i < w; i++) yB[j * w + i] = lumaAt(outPlanes, row + i);
    }
    const yA = bilinearLuma(ySrc, srcW, srcH, outW, outH, x0, y0, w, h);
    // pairStatsAccumulate expects Uint8-like input; Float is fine for blur/sobel
    const before = acc.counted;
    pairStatsAccumulate(yA, yB, w, h, acc);
    if (acc.counted > before) { tiles++; sampled += w * h; }
  }
  const base = statsFromAcc(acc);
  return { ...base, sampled, tiles };
}

function lumaAt(planes, i) {
  const [r, g, b] = planes;
  return (r[i] * 0.299 + g[i] * 0.587 + b[i] * 0.114) | 0;
}

/* ── naming ────────────────────────────────────────────────────── */

export function outputName(name, scale, format) {
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif' }[format] || 'img';
  const base = (name || 'image').replace(/\.[a-z0-9]+$/i, '') || 'image';
  const x = Math.round(scale * 100) / 100;
  return `${base}@${x}x.${ext}`;
}
