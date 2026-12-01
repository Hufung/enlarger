/* How wrong is the metrics proxy at realistic sizes, and what floor fixes it?
 * Measures one genuine 24 MP output at several proxy budgets. */
import { resampleRGB, sharpenPlanes, measureAgainstStretch, MODES } from '../js/core.js';

const W = 1200, H = 800; // source; 4x -> 19.2 MP output (the real worst case)
const planes = [0, 1, 2].map(() => {
  const p = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    // layered content: 3px texture + 40px blocks + a slow gradient
    const fine = ((x >> 1) + (y >> 1)) % 2 ? 18 : -18;
    const block = ((x >> 5) + (y >> 5)) % 2 ? 26 : -26;
    const grad = (x / W) * 40 - 20;
    p[y * W + x] = Math.max(0, Math.min(255, 128 + fine + block + grad));
  }
  return p;
});

const outW = W * 4, outH = H * 4;
console.log(`source ${W}x${H} -> output ${outW}x${outH} (${(outW * outH / 1e6).toFixed(1)} MP)`);

for (const [name, profile] of [['crisp', MODES.crisp.sharpen], ['clear', MODES.clear.sharpen]]) {
  const t0 = performance.now();
  const out = sharpenPlanes(resampleRGB(planes, W, H, outW, outH, 'cubic'), outW, outH, profile);
  console.log(`\n${name}: pipeline ${(performance.now() - t0).toFixed(0)} ms`);
  for (const budget of [1e9, 8e6, 4e6, 2e6, 1.2e6, 6e5, 2.5e5]) {
    const t = performance.now();
    const m = measureAgainstStretch(planes, W, H, out, outW, outH, budget);
    console.log(`  budget ${(budget / 1e6).toFixed(2).padStart(5)} MP -> ${String(m.proxyW).padStart(4)}x${String(m.proxyH).padStart(4)}`
      + `  edge ${m.edgeRatio.toFixed(3)}  match ${m.match.toFixed(4)}  ${(performance.now() - t).toFixed(0)} ms`);
  }
}
