/* Sweep the sharpening profiles over the real fixture and report, per profile,
 * sharpness vs the naive stretch + structure match. Run in node, no browser.
 *   node tests/tune.mjs
 */
import { readFileSync } from 'node:fs';
import {
  MODES, resampleRGB, sharpenPlanes, measureAgainstStretch,
} from '../js/core.js';

const meta = JSON.parse(readFileSync(new URL('./fixture_small.json', import.meta.url)));
const raw = readFileSync(new URL('./fixture_small.rgb', import.meta.url));
const { w, h } = meta;
const n = w * h;
const planes = [0, 1, 2].map((c) => {
  const p = new Uint8Array(n);
  for (let i = 0; i < n; i++) p[i] = raw[i * 3 + c];
  return p;
});

const variants = {
  'faithful (current)': { filter: 'lanczos3', sharpen: { amount: 0.28, radius: 0.9, threshold: 4, guard: 9, limit: 14 } },
  'crisp (current)': { filter: 'cubic', sharpen: { amount: 1.0, radius: 1.0, threshold: 2, guard: 15, limit: 40 } },
  'clear (current)': { filter: 'cubic', sharpen: { amount: 1.65, radius: 1.8, threshold: 1, guard: 24, limit: 66 } },
  'A amt1.2 g28': { filter: 'cubic', sharpen: { amount: 1.2, radius: 1.2, threshold: 2, guard: 28, limit: 48 } },
  'B amt1.8 g40 r1.6': { filter: 'cubic', sharpen: { amount: 1.8, radius: 1.6, threshold: 2, guard: 40, limit: 64 } },
  'C amt2.4 g55 r2 t1': { filter: 'cubic', sharpen: { amount: 2.4, radius: 2.0, threshold: 1, guard: 55, limit: 80 } },
  'D amt0.9 g20 r1 t3': { filter: 'cubic', sharpen: { amount: 0.9, radius: 1.0, threshold: 3, guard: 20, limit: 36 } },
  'E lanczos amt0.5 g14': { filter: 'lanczos3', sharpen: { amount: 0.5, radius: 1.0, threshold: 3, guard: 14, limit: 20 } },
};

for (const scale of [2, 3, 4]) {
  console.log(`\n=== ${scale}x on ${w}x${h} real JPEG ===`);
  const outW = Math.round(w * scale), outH = Math.round(h * scale);
  for (const [name, v] of Object.entries(variants)) {
    const base = resampleRGB(planes, w, h, outW, outH, v.filter);
    const sharp = v.sharpen.amount > 0 ? sharpenPlanes(base.map((p) => p.slice()), outW, outH, v.sharpen) : base;
    const { match, edgeRatio, counted } = measureAgainstStretch(planes, w, h, sharp, outW, outH);
    // halo proxy: how far beyond the local blurred luma does the result push, per channel
    let over = 0, overN = 0;
    for (let i = 0; i < sharp[0].length; i++) {
      const d = Math.abs(sharp[0][i] - base[0][i]);
      if (d > 26) over++;
      overN++;
    }
    console.log(
      `${name.padEnd(22)} edge ${edgeRatio.toFixed(3)}  match ${match.toFixed(4)}  bigΔ ${(100 * over / overN).toFixed(2)}%  ok=${String(edgeRatio > 1.05 && match > 0.93).padEnd(5)}`,
    );
    void counted;
  }
}

// report the currently shipped profiles for the record
console.log('\nshipped:', Object.entries(MODES).map(([k, m]) => `${k}=amt${m.sharpen.amount}/g${m.sharpen.guard}`).join(' '));
