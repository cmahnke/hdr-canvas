# `hdr-canvas` 0.6.0

# Introduction

This release removes the bundled custom Three.js renderer in favour of the stock `WebGPURenderer` (which delivers HDR canvases natively since three.js r180), adds direct gain-map weight control to UltraHDR decoding, and adds a WebGPU HDR capability probe so browsers without a working extended-tone-mapping canvas keep a clean SDR rendering instead of a clipped blend. **This release removes exported API** (`hdr-canvas/three/*`) — see Migration below.

# Breaking Changes

- Removed the bundled Three.js integration (`three/` directory, `./three/*` package export):
  - `HDRWebGPURenderer.js` and `HDRWebGPUBackend.js` are gone; use the stock `WebGPURenderer` with `outputType: THREE.HalfFloatType` instead (see Migration).
  - The `WebGPU.isAvailable()` helper (`three/WebGPU.js`) is gone; check `navigator.gpu` / `checkWebGPUHDRCanvas()` instead.
  - No other exported API was removed or changed.

# Migration: custom Three.js renderer → stock renderer with HDR

Since three.js r180 a plain `WebGPURenderer` with `outputType: THREE.HalfFloatType` already delivers an HDR canvas (`rgba16float` with extended tone mapping). The bundled custom renderer is therefore no longer needed for extended-brightness HDR on sRGB primaries.

Before (0.4.0 / 0.5.0):

```javascript
import HDRWebGPURenderer from "hdr-canvas/three/HDRWebGPURenderer.js";

renderer = new HDRWebGPURenderer({ canvas: canvas, antialias: true });
```

After (0.6.0, three.js >= r180):

```javascript
import * as THREE from "three/src/Three.js";
import WebGPURenderer from "three/src/renderers/webgpu/WebGPURenderer.js";

renderer = new WebGPURenderer({ canvas: canvas, antialias: true, outputType: THREE.HalfFloatType });
```

Notes:

- The custom backend configured its canvas with the `rec2100-hlg` color space (BT.2020 primaries); the stock renderer uses sRGB primaries with extended tone mapping. If you need `rec2100-hlg`, copy `three/HDRWebGPURenderer.js` and `three/HDRWebGPUBackend.js` from the `0.5.0` tag into your project and adjust the imports — stock three.js offers no way to set the canvas color space or inject a custom backend.
- The canvas element also needs `dynamic-range-limit: unlimited` in CSS, otherwise the compositor clamps the extended range back to SDR:

```css
canvas {
  dynamic-range-limit: unlimited;
}
```

- Guard the HDR path so browsers without a working extended-tone-mapping canvas keep the SDR rendering instead of a clipped blend (Safari currently ignores the requested `rgba16float` format when `toneMapping.mode` is `extended`, [WebKit bug 333331](https://bugs.webkit.org/show_bug.cgi?id=333331)):

```javascript
import { checkHDRCanvas, checkWebGPUHDRCanvas, checkDynamicRangeHigh } from "@projektemacher/hdr-canvas";

if ((await checkWebGPUHDRCanvas()) && (checkHDRCanvas() || checkDynamicRangeHigh())) {
  renderer = new WebGPURenderer({ canvas: canvas, antialias: true, outputType: THREE.HalfFloatType });
} else {
  renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
}
```

- UltraHDR texture handling is unchanged: either upload Half Float textures (`texture.type = THREE.HalfFloatType`) or decode gain maps manually with `loadUltraHDRImage()` / `loadUltraHDRImageFromBytes()` and feed the result as a half float `DataTexture` (see `tests/site/assets/ts/ultrahdr-texture.ts` in the repository for a complete example).

# Key Changes & New Features

- Gain-map weight control for UltraHDR decoding
  - New `UltraHDROptions.weight`: the gain exponent applied as `gainFactor = 2^(logBoost * weight)`. `0` returns the SDR base unchanged, `1` applies the full encoded gain map, values above `1` exaggerate the gain map (highlights exceed the encoded maximum boost, pixels at minimum boost stay at SDR level). When set, `weight` takes precedence over `headroom`; unset, behaviour is unchanged.
- New `checkWebGPUHDRCanvas()` probe
  - Configures a throwaway WebGPU canvas with `rgba16float` + extended tone mapping and reads the effective configuration back, so browsers that silently downgrade the format (Safari, [WebKit bug 333331](https://bugs.webkit.org/show_bug.cgi?id=333331)) are correctly reported as incapable instead of rendering a clipped SDR blend. Exported from the package entry point alongside the other `check*` helpers.
- Demo site and examples
  - The Three.js model now only replaces its base color texture with the gain-decoded HDR version when the probe passes; otherwise the original SDR texture is kept and the boost slider is disabled with an explanatory hint. All HDR canvases carry `dynamic-range-limit: unlimited`.
  - New gain-map boost slider (with reset) under the model; it re-decodes the model texture and the breakdown UltraHDR preview with the slider weight (debounced). The breakdown preview is now a float16 canvas that follows the same slider and falls back to SDR cleanly, at the full width of the other example boxes. In Safari it shows a hint that float16 canvas support is behind a feature flag (`WebKitExperimentalCanvasPixelFormatEnabled`) while the WebGPU model path is unaffected.
  - `hdr-verify.html` now always uses the stock renderer (the `rec2100-hlg` A/B toggle was dropped with the custom renderer).
- Docs
  - Generated JSDoc is now regenerated into a cleaned destination (`npm run jsdoc` wipes the output directory first), so removed sources no longer leave orphaned pages behind.
- Fixes
  - `checkFloat16Array()` caches its result and no longer logs to the console when unsupported (previously it repeated `console.error` on every probe, e.g. in Safari where the float16 `ImageData` constructor throws "Illegal constructor").
- Version bump 0.5.0 to 0.6.0, including `CITATION.cff` and `codemeta.json` sync (release date 2026-12-28).
