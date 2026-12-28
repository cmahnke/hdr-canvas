# `hdr-canvas` 0.5.0

# Introduction

This release adds JavaScript decoding of UltraHDR (ISO 21496-1) gain maps, so HDR JPEGs can be rendered with values above SDR white on canvas and in Three.js textures, and moves the recommended Three.js HDR path to the stock renderer. No exported API was removed.

# Key Changes & New Features

- New UltraHDR image loading (`src/ultrahdr.ts`)
  - `loadUltraHDRImage(url, options)` and `loadUltraHDRImageFromBytes(bytes, options)` decode an UltraHDR JPEG and apply its gain map in JavaScript, returning a `Float16Image` with values above `1.0` as HDR headroom. `loadUltraHDRImageFromBytes()` accepts raw bytes, e.g. a texture extracted from a GLB container.
  - `initUltraHDRCanvas(canvas, colorSpace)` / `getUltraHDROptions(colorSpace)` create the matching `float16` canvas with extended tone mapping, and `setUltraHDRJpegDecoder(decoder)` installs a custom JPEG decoder outside browsers (e.g. Node tests).
  - Gain map metadata is read from ISO 21496-1 APP2 segments and, as a fallback, from Adobe / Android `hdrgm:` XMP metadata (APP1). Plain JPEGs without gain map metadata are rejected (`undefined`) — use `Float16Image.loadSDRImageData()` for those.
  - Options: `headroom` interpolates the applied gain (default: full gain) and `colorSpace` selects the output encoding — `srgb` (default, `display-p3` on Safari), `display-p3`, `rec2100-hlg` / `rec2100-pq` (BT.2100, 203 nits SDR reference white) or `linear-srgb` for Three.js texture data.
- Three.js HDR now via the stock renderer
  - Since three.js r180 a plain `WebGPURenderer` with `outputType: THREE.HalfFloatType` delivers an HDR canvas (`rgba16float` with extended tone mapping); this is now the recommended path.
  - `HDRWebGPURenderer` / `HDRWebGPUBackend` are narrowed to the `rec2100-hlg` (BT.2020 primaries) use case, where stock three.js offers no way to set the canvas color space; `HDRWebGPURenderer` also gains `StandardNodeLibrary` parity with `WebGPURenderer`.
  - The demo site applies UltraHDR gain maps to GLB base color textures in JavaScript (Chrome does not apply them on `copyExternalImageToTexture` uploads yet) and renders with `NoToneMapping` so values above SDR white reach the display.
- Tests, scripts and demo site
  - New `tests/hdr-readback.test.ts` and `tests/ultrahdr-gltf.test.ts` suites; `npm run test:hdr` drives `tests/site/hdr-verify.html` in a real Chrome via CDP and reads back values above `1.0` from the framebuffer.
  - New `npm run gen:ultrahdr` / `npm run gen:ultrahdr-gltf` generators (require the libultrahdr `ultrahdr_app` binary) and an UltraHDR-vs-canvas comparison plus texture breakdown on the demo site; the demo GLB texture is now a single UltraHDR JPEG.
- Dependency and build updates, including three.js 0.186 to 0.188, Rollup 4 to 5 (with `.npmrc` `legacy-peer-deps` for the `rollup-plugin-dts` peer range), Sass 1 to 2, stylelint 17 to 18 and jsdom 30 to 31, plus `gltf-pipeline` as a devDependency for the GLTF generator script.
- Version bump 0.4.0 to 0.5.0, including `CITATION.cff` and `codemeta.json` sync (release date 2026-12-28).
