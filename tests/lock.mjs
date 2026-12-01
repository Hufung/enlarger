/* Lock the shipped profiles by joint criteria:
 *   - edge gain vs stretch must be MONOTONE: faithful < crisp < clear
 *   - halo fraction (pixels moved >30 levels) stays tiny on a smooth subject
 *   - PSNR vs ground truth must beat the naive stretch at every profile
 *     (a contrast trick loses PSNR; real detail recovery gains it)
 *   node tests/lock.mjs
 */
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resampleRGB, sharpenPlanes, measureAgainstStretch } from '../js/core.js';

function loadRGB(path) {
  const out = execSync(
    `python3 -c "import sys,json;from PIL import Image;im=Image.open('${path}').convert('RGB');w,h=im.size;sys.stdout.buffer.write(json.dumps({'w':w,'h':h}).encode()+b'|'+im.tobytes())"`,
    { maxBuffer: 1 << 28 },
  );
  const bar = out.indexOf(0x7c);
  const meta = JSON.parse(out.slice(0, bar).toString());
  const raw = out.slice(bar + 1);
  const n = meta.w * meta.h;
  return {
    w: meta.w, h: meta.h,
    planes: [0, 1, 2].map((c) => {
      const p = new Uint8Array(n);
      for (let i = 0; i < n; i++) p[i] = raw[i * 3 + c];
      return p;
    }),
  };
}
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
const psnr = (a, b) => {
  let se = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; se += d * d; }
  const mse = se / a.length;
  return mse === 0 ? 99 : 10 * Math.log10(65025 / mse);
};

const CANDIDATES = {
  faithful: { filter: 'lanczos3', sharpen: { amount: 0.55, radius: 1.0, threshold: 3, guard: 22, limit: 20 } },
  crisp: { filter: 'cubic', sharpen: { amount: 1.5, radius: 1.5, threshold: 2, guard: 30, limit: 56 } },
  clear: { filter: 'cubic', sharpen: { amount: 2.4, radius: 2.0, threshold: 1, guard: 40, limit: 82 } },
};

const src = loadRGB('./tests/fixture_small.jpg');
const ref = './tests/fixture_reference.jpg';
const smooth = loadRGB('./tests/fixture_smooth.jpg');

const table = {};
for (const [name, p] of Object.entries(CANDIDATES)) {
  table[name] = [];
  for (const scale of [2, 3, 4]) {
    const ow = Math.round(src.w * scale), oh = Math.round(src.h * scale);
    const base = resampleRGB(src.planes, src.w, src.h, ow, oh, p.filter);
    const out = sharpenPlanes(base.map((x) => x.slice()), ow, oh, p.sharpen);
    const m = measureAgainstStretch(src.planes, src.w, src.h, out, ow, oh);
    const truth = refAt(ref, ow, oh);
    const db = (psnr(out[0], truth[0]) + psnr(out[1], truth[1]) + psnr(out[2], truth[2])) / 3;
    // baseline PSNR for the same target
    const bl = resampleRGB(src.planes, src.w, src.h, ow, oh, 'bilinear');
    const dbBl = (psnr(bl[0], truth[0]) + psnr(bl[1], truth[1]) + psnr(bl[2], truth[2])) / 3;
    // halo proxy on the smooth subject (no true detail to recover there)
    const sw = Math.round(smooth.w * scale), sh = Math.round(smooth.h * scale);
    const sb = resampleRGB(smooth.planes, smooth.w, smooth.h, sw, sh, p.filter);
    const so = sharpenPlanes(sb.map((x) => x.slice()), sw, sh, p.sharpen);
    let over = 0;
    for (let i = 0; i < so[0].length; i++) if (Math.abs(so[0][i] - sb[0][i]) > 30) over++;
    table[name].push({ scale, edge: m.edgeRatio, match: m.match, db, dbBl, halo: 100 * over / so[0].length });
  }
}

console.log('profile   scale  edge×  match   PSNR    stretch  Δdb    halo%(smooth)');
for (const [name, rows] of Object.entries(table)) {
  for (const r of rows) {
    console.log(
      `${name.padEnd(9)} ${String(r.scale).padStart(5)}x ${r.edge.toFixed(3)}  ${r.match.toFixed(4)}  ` +
      `${r.db.toFixed(2)}  ${r.dbBl.toFixed(2)}  ${(r.db - r.dbBl >= 0 ? '+' : '') + (r.db - r.dbBl).toFixed(2)}   ${r.halo.toFixed(3)}`,
    );
  }
}

let bad = 0;
for (const scale of [2, 3, 4]) {
  const f = table.faithful.find((r) => r.scale === scale);
  const c = table.crisp.find((r) => r.scale === scale);
  const cl = table.clear.find((r) => r.scale === scale);
  if (!(f.edge < c.edge && c.edge < cl.edge)) { console.log(`✗ ${scale}x edge gain not monotone`); bad++; }
  for (const r of [f, c, cl]) if (r.db <= r.dbBl) { console.log(`✗ ${scale}x PSNR does not beat the stretch`); bad++; }
  for (const r of [f, c, cl]) if (r.halo > 0.6) { console.log(`✗ ${scale}x halo ${r.halo.toFixed(2)}% too high`); bad++; }
  if (f.match < 0.985) { console.log(`✗ ${scale}x faithful drifted (match ${f.match})`); bad++; }
}
console.log(bad ? `\n✗ ${bad} criteria failed` : '\n✓ every profile beats the naive stretch and stays ordered');
