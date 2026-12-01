# Enlarger

Make a small photo big, and clean up what the stretch would have smeared —
entirely inside your browser tab.

Open **https://hufung.github.io/enlarger/**.

## What it does

Drop in a JPEG, PNG, WebP or AVIF. Enlarger rebuilds the pixels at 2×, 3× or 4×
with a real resampling kernel, returns contrast to edges with an edge-aware
unsharp pass, and then **measures** the result so you can see whether it actually
got crisper.

| | |
|---|---|
| **2× / 3× / 4×** | Chosen per image; the readout shows the exact output size and whether the memory cap pulled it back. |
| **Faithful** | Catmull–Rom + a light pass. Keeps the look of a photo; adds ~0.5 dB over a plain stretch. |
| **Crisp** | Catmull–Rom + a firm pass. The default for photos, text and screenshots; ~1.1 dB better than a stretch. |
| **Clear** | Catmull–Rom + a hard pass. Screenshots, scans and text. Sharpest of the three; it spends a little fidelity to get there. |
| **A/B split** | Drag anywhere on the image. Left is the *naive stretch*, right is the real result — the only comparison that means anything. |
| **Loupe** | Hover on desktop for a pixel-accurate look, no interpolation. |
| **PNG · JPEG · WebP · AVIF** | Export keeps your input's family when the browser can encode it. Transparent images always stay PNG. |
| **Offline** | Install it, then use it with the network off. Nothing is uploaded, ever. |

## How the pixels are made

1. **Decode cap** — sources above 16 MP are area-averaged down first, so a
   48 MP phone photo does not exhaust a mid-range phone.
2. **Separable resampling** — horizontal then vertical pass, weights
   pre-computed per output column/row, `Int16` intermediate at 1/16 level
   precision (a `Float32` buffer at 24 MP would be 96 MB).
3. **Premultiplied alpha** — transparent PNGs are resampled in premultiplied
   space and un-premultiplied afterwards, so a logo keeps both its transparent
   background and its clean edge.
4. **Adaptive unsharp** — luminance-only blur subtracted from luminance, with
   the gain tapered by edge strength (`amount · guard² / (guard² + d²)`), the
   delta clamped, and fully transparent pixels skipped. Flat regions stay
   byte-identical and hard edges do not bloom into white outlines.
5. **Measurement** — the output is compared against a bilinear stretch of the
   same source at the same size, sampled as native-resolution tiles. Sobel
   gradients give an orientation match ("same lines, no drift") and an edge-gain
   ratio ("steeper than a stretch"). Nothing is claimed that the readout cannot
   show.

## What the numbers mean

Measured by `tests/quality.mjs` on a synthesised scene with an analytic ground
truth at every target size (so PSNR is meaningful, not a guess):

| | 2× PSNR vs stretch | edge gain vs stretch |
|---|---|---|
| Faithful | **+0.56 dB** | 1.13× |
| Crisp | **+1.06 dB** | 1.53× |
| Clear | **+1.05 dB** | 1.64× |

Halo budget: under 0.001 % of pixels on a detail-free subject. All three profiles
score above a plain stretch, which is the bar that separates "sharper" from
"contrast trick".

## What it will not do

This is classical image processing, not a generative model. It cannot invent
detail that the camera never captured. On a genuinely blurred face, Clear mode
will only exaggerate what is there — which is why the readout reports the
measurement rather than a before/after promise.

## Develop

```bash
python3 -m http.server 8080     # ES modules need a server, not file://
node tests/core.test.mjs        # 857 assertions, zero dependencies
node tests/quality.mjs          # ground-truth quality gate, zero dependencies
node tests/perf.mjs             # where the time goes on a 24 MP pass
python3 tests/layout.py         # DOM geometry at 1280/768/390 (needs Chrome)
node tests/e2e.mjs  <url> <cdp> # real-browser pipeline + SW + alpha
node tests/offline.mjs <url> <cdp>  # proves it works with the network off
```

`js/core.js` is pure pixel maths with no DOM access, which is why the whole
pipeline is testable under node in milliseconds.

`tests/e2e.mjs` and `tests/offline.mjs` drive a real Chrome over CDP — start one
with `--remote-debugging-port=9222` and pass the port.

## Privacy

No network requests at runtime: the fonts are self-hosted subsets and the
service worker never proxies a third party. No uploads, no analytics, no
accounts. Your images never leave the tab.

## Licence

MIT — see [LICENSE](LICENSE).
