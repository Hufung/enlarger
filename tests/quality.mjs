/* Comparative quality harness: original small → 2x/4x → PSNR vs a ground-truth
 * reference rendered at the SAME target size from the same scene.
 * This is the only measurement that can say "the enlargement is closer to the
 * truth than a naive stretch", i.e. it is not just a contrast trick.
 *
 *   node tests/quality.mjs
 */
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resampleRGB, sharpenPlanes, FILTERS } from '../js/core.js';

/* ── tiny PNG/JPEG decoder is overkill; instead ask PIL for raw planes ── */
function loadRGB(path) {
  const out = execSync(
    `python3 -c "import sys,json;from PIL import Image;im=Image.open('${path}').convert('RGB');w,h=im.size;sys.stdout.buffer.write(json.dumps({'w':w,'h':h}).encode()+b'|'+im.tobytes())"`,
    { maxBuffer: 1 << 28 },
  );
  const bar = out.indexOf(0x7c);
  const meta = JSON.parse(out.slice(0, bar).toString());
  const raw = out.slice(bar + 1);
  const n = meta.w * meta.h;
  const planes = [0, 1, 2].map((c) => {
    const p = new Uint8Array(n);
    for (let i = 0; i < n; i++) p[i] = raw[i * 3 + c];
    return p;
  });
  return { w: meta.w, h: meta.h, planes };
}

/* ground truth at target size: demote the 1200px reference to the exact target
 * size ONCE with area averaging (the honest "what the photo really looks like") */
function refAt(path, w, h) {
  const out = execSync(
    `python3 -c "import sys;from PIL import Image;im=Image.open('${path}').convert('RGB').resize((${w},${h}),Image.LANCZOS);sys.stdout.buffer.write(im.tobytes())"`,
    { maxBuffer: 1 << 28 },
  );
  const n = w * h;
  return [0, 1, 2].map((c) => {
    const p = new Uint8Array(n);
    for (let i = 0; i < n; i++) p[i] = out[i * 3 + c];
    return p;
  });
}

function psnr(a, b) {
  let se = 0;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    se += d * d;
  }
  const mse = se / n;
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

const PROFILES = {
  'stretch (bilinear)': { filter: 'bilinear', sharpen: null },
  'box (area)': { filter: 'box', sharpen: null },
  'cubic only': { filter: 'cubic', sharpen: null },
  'lanczos only': { filter: 'lanczos3', sharpen: null },
  faithful: { filter: 'lanczos3', sharpen: { amount: 0.6, radius: 1.0, threshold: 3, guard: 22, limit: 22 } },
  crisp: { filter: 'cubic', sharpen: { amount: 1.5, radius: 1.5, threshold: 2, guard: 30, limit: 56 } },
  clear: { filter: 'cubic', sharpen: { amount: 2.4, radius: 2.0, threshold: 1, guard: 40, limit: 82 } },
};

const cases = [
  { name: 'landscape 300x213 → 1200', src: './tests/fixture_small.jpg', ref: './tests/fixture_reference.jpg' },
];

for (const c of cases) {
  const s = loadRGB(c.src);
  console.log(`\n${c.name}  (source ${s.w}x${s.h})`);
  for (const scale of [2, 4]) {
    const ow = Math.round(s.w * scale), oh = Math.round(s.h * scale);
    const ref = refAt(c.ref, ow, oh);
    console.log(`  ── ${scale}x → ${ow}x${oh}   (PSNR dB vs ground truth, higher is better)`);
    const results = [];
    for (const [name, p] of Object.entries(PROFILES)) {
      let planes = resampleRGB(s.planes, s.w, s.h, ow, oh, p.filter);
      if (p.sharpen) planes = sharpenPlanes(planes, ow, oh, p.sharpen);
      const db = (psnr(planes[0], ref[0]) + psnr(planes[1], ref[1]) + psnr(planes[2], ref[2])) / 3;
      results.push([name, db]);
    }
    results.sort((a, b) => b[1] - a[1]);
    for (const [name, db] of results) console.log(`     ${name.padEnd(20)} ${db.toFixed(2)}`);
    void FILTERS;
  }
}
