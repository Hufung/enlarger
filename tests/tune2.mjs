/* Fine sweep: amount × guard × limit, at 2x and 4x, on the real fixture.
 * Goal: Faithful ~1.06, Crisp ~1.20, Clear ~1.45 edge gain, with the
 * "big delta" fraction (a halo/ringing proxy) under 0.25%. */
import { readFileSync } from 'node:fs';
import { resampleRGB, sharpenPlanes, measureAgainstStretch } from '../js/core.js';

const meta = JSON.parse(readFileSync(new URL('./fixture_small.json', import.meta.url)));
const raw = readFileSync(new URL('./fixture_small.rgb', import.meta.url));
const { w, h } = meta;
const n = w * h;
const planes = [0, 1, 2].map((c) => {
  const p = new Uint8Array(n);
  for (let i = 0; i < n; i++) p[i] = raw[i * 3 + c];
  return p;
});

function evalAt(scale, filter, profile) {
  const outW = Math.round(w * scale), outH = Math.round(h * scale);
  const base = resampleRGB(planes, w, h, outW, outH, filter);
  const out = sharpenPlanes(base.map((p) => p.slice()), outW, outH, profile);
  const m = measureAgainstStretch(planes, w, h, out, outW, outH);
  let over = 0;
  const total = out[0].length;
  for (let i = 0; i < total; i++) if (Math.abs(out[0][i] - base[0][i]) > 30) over++;
  return { edge: m.edgeRatio, match: m.match, halo: 100 * over / total };
}

const rows = [];
for (const amount of [0.6, 1.0, 1.4, 1.8, 2.2, 2.6, 3.0]) {
  for (const guard of [16, 28, 44]) {
    const profile = { amount, radius: 1.2, threshold: 2, guard, limit: Math.round(20 + amount * 22) };
    const a2 = evalAt(2, 'cubic', profile);
    const a4 = evalAt(4, 'cubic', profile);
    rows.push({ amount, guard, limit: profile.limit, e2: a2.edge, h2: a2.halo, e4: a4.edge, h4: a4.halo, m2: a2.match });
  }
}

rows.sort((a, b) => a.amount - b.amount || a.guard - b.guard);
console.log('amount guard limit | edge@2x halo% | edge@4x halo% | match@2x');
for (const r of rows) {
  console.log(
    `${String(r.amount).padStart(6)} ${String(r.guard).padStart(5)} ${String(r.limit).padStart(5)} | ` +
    `${r.e2.toFixed(3).padStart(8)} ${r.h2.toFixed(2).padStart(6)} | ` +
    `${r.e4.toFixed(3).padStart(8)} ${r.h4.toFixed(2).padStart(6)} | ${r.m2.toFixed(4)}`,
  );
}

// radius sweep at the guard that scored best for a strong profile
console.log('\nradius sweep (amount 2.2, guard 28):');
for (const radius of [0.8, 1.2, 1.6, 2.0, 2.6]) {
  const profile = { amount: 2.2, radius, threshold: 2, guard: 28, limit: 68 };
  const a2 = evalAt(2, 'cubic', profile);
  const a4 = evalAt(4, 'cubic', profile);
  console.log(`  r${radius}  edge@2x ${a2.edge.toFixed(3)} (halo ${a2.halo.toFixed(2)}%)  edge@4x ${a4.edge.toFixed(3)} (halo ${a4.halo.toFixed(2)}%)  match ${a2.match.toFixed(4)}`);
}
