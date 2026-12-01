/* Where does the time go on a 24 MP pass? Times each stage in isolation. */
import { resampleRGB, sharpenPlanes, measureAgainstStretch, MODES } from '../js/core.js';

const W = 4800, H = 3300; // ~15.8 MP in, 4x capped to 24 MP out
const n = W * H;
const planes = [0, 1, 2].map((c) => {
  const p = new Uint8Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p[y * W + x] = (x * 3 + y * 2 + c * 50) & 255;
  return p;
});
const t = (label, fn) => {
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  console.log(`${label.padEnd(34)} ${ms.toFixed(0).padStart(6)} ms`);
  return r;
};

const scale = 1.2248; // the plan the browser computed
const ow = Math.round(W * scale), oh = Math.round(H * scale);
console.log(`in ${W}x${H} (${(n / 1e6).toFixed(1)} MP) -> out ${ow}x${oh} (${(ow * oh / 1e6).toFixed(1)} MP)\n`);

const out = t('resample lanczos3 x3 planes', () => resampleRGB(planes, W, H, ow, oh, 'lanczos3'));
t('resample cubic x3 planes', () => resampleRGB(planes, W, H, ow, oh, 'cubic'));
t('resample bilinear x3 planes', () => resampleRGB(planes, W, H, ow, oh, 'bilinear'));
t(`sharpen (${MODES.crisp.sharpen.amount})`, () => sharpenPlanes(out.map((p) => p.slice()), ow, oh, MODES.crisp.sharpen));
t('measure (bilinear baseline + sobel)', () => measureAgainstStretch(planes, W, H, out, ow, oh));
