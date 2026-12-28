import { checkHDRCanvas } from "~/hdr-canvas/hdr-check";
import { isSafari } from "~/hdr-canvas/browser";
import { Float16Image } from "~/hdr-canvas/Float16Image";
import { initUltraHDRCanvas, loadUltraHDRImage } from "~/hdr-canvas/ultrahdr";
import type { HDRHTMLCanvasElement } from "~/hdr-canvas/types/HDRCanvas.d.ts";
import { getColorSpace } from "./image-comparison.js";

const BOOST_DEBOUNCE_MS = 200;

/**
 * Renders the UltraHDR texture preview in the "Texture breakdown" section.
 * The preview is a float16 canvas (like the image comparison) whose gain map
 * is applied with the boost slider's weight, so moving the slider re-decodes
 * the image and updates the preview alongside the 3D model. Decoding is lazy:
 * it starts when the breakdown `<details>` is opened (or immediately when no
 * details element is given). Without HDR canvas support the SDR base is shown
 * instead; if even that fails, the static `<img>` fallback stays visible.
 */
export function initUltraHDRBreakdown(
  canvas: HTMLCanvasElement,
  fallback: HTMLImageElement | null,
  imageUrl: URL,
  boostSlider: HTMLInputElement | null,
  details: HTMLDetailsElement | null
): void {
  const hdr = checkHDRCanvas();
  const colorSpace = getColorSpace();
  // Shown in Safari regardless of capability: float16 canvas support there is
  // flag-gated, so the hint explains the feature flag even when it is enabled.
  if (isSafari()) {
    const warning = document.getElementById("breakdown-safari-warning");
    if (warning) {
      warning.hidden = false;
    }
  }
  let context: CanvasRenderingContext2D | null | undefined;
  let started = false;
  let hdr2dCapable = hdr;
  let boostTimer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<unknown> = Promise.resolve();

  const currentWeight = (): number => {
    const value = boostSlider ? Number.parseFloat(boostSlider.value) : 1;
    return Number.isFinite(value) ? Math.max(0, value) : 1;
  };

  const ensureContext = (): CanvasRenderingContext2D | null => {
    if (context === undefined) {
      context = (hdr ? initUltraHDRCanvas(canvas as HDRHTMLCanvasElement, colorSpace) : null) ?? canvas.getContext("2d");
      if (hdr && context !== null) {
        // Safari may accept a float16 context request but silently fall back
        // to an 8-bit canvas (attrs then report colorType "uint8"), which
        // would clip the HDR image. Only render HDR if float16 was granted.
        try {
          const attrs = (
            context as CanvasRenderingContext2D & { getContextAttributes?: () => Record<string, unknown> }
          ).getContextAttributes?.();
          if (attrs && "colorType" in attrs && attrs.colorType !== "float16") {
            hdr2dCapable = false;
          }
        } catch {
          // Keep the feature-check result.
        }
      }
    }
    return context;
  };

  const showCanvas = (): void => {
    canvas.hidden = false;
    if (fallback) {
      fallback.hidden = true;
    }
  };

  const showFallback = (): void => {
    canvas.hidden = true;
    if (fallback) {
      fallback.hidden = false;
    }
  };

  async function render(weight: number): Promise<void> {
    const ctx = ensureContext();
    if (ctx === null) {
      showFallback();
      return;
    }
    if (hdr && hdr2dCapable) {
      const image = await loadUltraHDRImage(imageUrl, { colorSpace, weight });
      const data = image?.getImageData();
      if (data !== null && data !== undefined) {
        if (canvas.width !== data.width || canvas.height !== data.height) {
          canvas.width = data.width;
          canvas.height = data.height;
        }
        ctx.putImageData(data, 0, 0);
        showCanvas();
        return;
      }
    }
    const sdr = await Float16Image.loadSDRImageData(imageUrl);
    if (sdr !== undefined) {
      if (canvas.width !== sdr.width || canvas.height !== sdr.height) {
        canvas.width = sdr.width;
        canvas.height = sdr.height;
      }
      ctx.putImageData(sdr, 0, 0);
      showCanvas();
    } else {
      showFallback();
    }
  }

  // Serialize renders so slider updates cannot overtake each other; the
  // previous frame stays visible until the new decode is ready.
  const schedule = (weight: number): void => {
    const run = chain.then(() => render(weight));
    chain = run.catch((error: unknown) => console.error("Failed to render UltraHDR breakdown", error));
  };

  const start = (): void => {
    if (started) {
      return;
    }
    started = true;
    schedule(currentWeight());
  };

  boostSlider?.addEventListener("input", () => {
    if (boostTimer !== undefined) {
      clearTimeout(boostTimer);
    }
    boostTimer = setTimeout(() => {
      boostTimer = undefined;
      if (started) {
        schedule(currentWeight());
      }
    }, BOOST_DEBOUNCE_MS);
  });

  if (details === null || details.open) {
    start();
  } else {
    details.addEventListener("toggle", () => {
      if (details.open) {
        start();
      }
    });
  }
}
