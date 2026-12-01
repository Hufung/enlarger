# Enlarger

Make a small photo big, and clean up what the stretch would have smeared —
entirely inside your browser tab.

Open **https://hufung.github.io/enlarger/**.

## What it does

Drop in a JPEG, PNG, WebP or AVIF. Enlarger rebuilds the pixels at 2×, 3× or 4×
with a real resampling kernel, then returns contrast to edges with an
edge-aware unsharp pass, and finally **measures** the result so you can tell
whether it actually got crisper.

| | |
|---|---|
| **2× / 3× / 4×** | Chosen per image; the readout shows the exact output size and whether the memory cap pulled it back. |
| **Faithful** | Lanczos 3 + a gentle sharpen. Keeps the look of a photo. |
| **Crisp** | Catmull–Rom + a firm sharpen. The default for photos, text and screenshots. |
| **Clear** | Catmull–Rom + an aggressive, halo-guarded sharpen. Screenshots and scans. |
| **A/B split** | Drag anywhere on the image. Left is the source upscaled naively, right is the enlarged result. |
| **Loupe** | Hover on desktop for a 4× pixel-accurate look, no interpolation. |
| **PNG · JPEG · WebP · AVIF** | Export keeps your input's family when the browser can encode it. |

## How the pixels are made

1. **Decode cap** — sources above 16 MP are area-averaged down first, so a
   48 MP phone photo does not exhaust a mid-range phone.
2. **Separable resampling** — horizontal then vertical pass, weights
   pre-computed per output column/row, `Int16` intermediate (a `Float32`
   buffer at 24 MP would be 96 MB).
3. **Adaptive unsharp** — luminance-only blur subtracted from luminance, with
   the gain tapered by edge strength (`gain = amount / (1 + (|hp|/guard)²)`)
   and the delta clamped. Flat regions are left byte-identical, hard edges do
   not bloom into white outlines, and colour noise is not amplified because
   only Y is used.
4. **Measurement** — Sobel gradients of the source (box-filtered to the same
   size) and of the output give an orientation match and an edge-gain ratio.
   Nothing is claimed that the readout cannot show.

## What it will not do

This is classical image processing, not a generative model. It cannot invent
detail that the camera never captured. On a genuinely blurred face, Clear mode
will only exaggerate what is there — that is why the readout reports the
measurement rather than a before/after promise.

## Develop

```bash
python3 -m http.server 8080   # ES modules need a server, not file://
node tests/core.test.mjs      # 834 assertions, no dependencies
```

`js/core.js` is pure pixel maths with no DOM access, which is why the whole
pipeline is testable under node.

## Privacy

No network requests at runtime. No uploads, no analytics, no accounts. The
only outbound requests are the two Google Fonts on first paint (and the
GitHub link you click yourself).

## Licence

MIT — see [LICENSE](LICENSE).
