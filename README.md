# Enlarger

Make a small, compressed photo big and clean — inside your browser tab.
The default look is **AI**: a compact Real-ESRGAN network reconstructs the
detail a chat app or old JPEG smeared away. Nothing is uploaded.

Open **https://hufung.github.io/enlarger/**.

## What it does

Drop in a JPEG, PNG, WebP or AVIF. Enlarger rebuilds the pixels at 2×, 3× or 4×
and then **measures** the result, so you can see whether it actually got crisper.

| | |
|---|---|
| **AI (default)** | Real-ESRGAN `general-x4v3` **denoise** weights with 2-way flip TTA, run locally with WebGPU (WASM fallback). Rebuilds lines and texture a naive stretch cannot, with fewer directional artifacts and compression noise. First run downloads a 4.9 MB model, then it is cached and works offline. |
| **Faithful** | Catmull–Rom + a light pass. Fastest, keeps the look of a photo; adds ~0.5 dB over a plain stretch. |
| **Crisp** | Catmull–Rom + a firm pass. Fast fallback for photos, text and screenshots; ~1.1 dB better than a stretch. |
| **Clear** | Catmull–Rom + a hard pass. Screenshots, scans and text. Sharpest of the classic three; it spends a little fidelity to get there. |
| **A/B split** | Drag anywhere on the image. Left is the *naive stretch*, right is the real result — the only comparison that means anything. |
| **Loupe** | Hover on desktop for a pixel-accurate look, no interpolation. |
| **PNG · JPEG · WebP · AVIF** | Export keeps your input's family when the browser can encode it. Transparent images stay PNG and use the classic pipeline (the AI model is RGB-only). |
| **Offline** | Install it, then use it with the network off. The shell and the model are both cached; no upload, ever. |

## Why AI is the default

Measured on a synthesised scene degraded like a chat-app upload (downscale,
then two low-quality JPEG passes) against an analytic ground truth:

- Classically sharpened output reaches ~2.1 mean laplacian; a single-pass
  balanced Real-ESRGAN reaches ~7.7 — about 3.6× sharper, and OCR recovers more
  of the small text. The cost is ~1.7 dB of PSNR: a GAN synthesises plausible
  texture instead of reproducing the original pixel-for-pixel.
- **Denoise weights + 2-way flip TTA** (the default) restores fidelity and
  structure: **PSNR 23.62 vs 22.73 dB (+0.89)** and **SSIM 0.822 vs 0.792** over
  single-pass balanced, while still ~5× sharper than a plain stretch. TTA runs
  each tile twice (original + horizontally flipped) and averages the outputs,
  cancelling the model's directional bias; the denoise checkpoint suppresses
  JPEG noise that the balanced checkpoint amplifies. That is the trade the
  readout shows rather than hides.

Classical upscaling cannot invent detail the camera never captured — it can only
avoid making things worse. AI mode actually reconstructs it. Neither will turn
a blurred face into a different, sharper face; when the source has nothing left,
the readout reports the measurement instead of a promise.

## How the pixels are made

1. **Decode cap** — sources above 16 MP are area-averaged down first, so a
   48 MP phone photo does not exhaust a mid-range phone.
2. **AI path** — a Web Worker sends RGB tiles (with overlap context) to
   ONNX Runtime Web. The model emits 4× pixels; 4× uses them directly, 2×/3×
   downscales them with a high-quality filter. Tiles are stitched with their
   overlap cropped, so there are no seams. Backend: WebGPU when present, WASM
   otherwise; the 4.9 MB model is cached in the Cache API after first download.
3. **Classic path** — separable resampling (Catmull–Rom; Lanczos weights are
   available in `core.js`), `Int16` intermediates at 1/16 level precision,
   premultiplied alpha, and an edge-aware luminance-only unsharp pass with a
   clamped, tapered gain.
4. **Measurement** — the output is compared against a bilinear stretch of the
   same source at the same size, sampled as native-resolution tiles. Sobel
   gradients give an orientation match ("same lines, no drift") and an edge-gain
   ratio ("steeper than a stretch"). Nothing is claimed that the readout cannot
   show.

## What the numbers mean

Measured by `tests/quality.mjs` on a synthesised scene with an analytic ground
truth at every target size (so PSNR is meaningful, not a guess), for the
classic profiles:

| | 2× PSNR vs stretch | edge gain vs stretch |
|---|---|---|
| Faithful | **+0.56 dB** | 1.13× |
| Crisp | **+1.06 dB** | 1.53× |
| Clear | **+1.05 dB** | 1.64× |

## Develop

```bash
python3 -m http.server 8080     # ES modules + workers need a server, not file://
node tests/core.test.mjs        # 857 assertions, zero dependencies
node tests/quality.mjs          # classic-quality gate (ground truth, zero deps)
node tests/perf.mjs             # where the time goes on a 24 MP pass
python3 tests/layout.py         # DOM geometry at 1280/768/390 (needs Chrome)
node tests/e2e.mjs  <url> <cdp> # classic pipeline + SW + alpha
node tests/offline.mjs <url> <cdp>  # proves it works with the network off
node tests/ai.mjs <url> <cdp>   # AI worker, model cache, fallback
```

`js/core.js` is pure pixel maths with no DOM access, which is why the classic
pipeline is testable under node in milliseconds. `js/ai-worker.js` owns the
model and the tiled inference. `tests/ai.mjs` drives a real Chrome over CDP —
start one with `--remote-debugging-port=9222` and pass the port.

First AI run on a CPU-only machine takes ~8–12 s (4.9 MB download + WASM graph
compile); subsequent runs and WebGPU-capable machines are much faster.

## Privacy

No third-party requests at runtime: fonts, model and runtime are self-hosted,
and neither service worker proxies a third party. No uploads, no analytics, no
accounts. Your images never leave the tab.

## Licence

MIT — see [LICENSE](LICENSE). The bundled Real-ESRGAN model weights are from the
upstream Real-ESRGAN project (BSD-3-Clause); ONNX Runtime Web is MIT.
