import { checkHDRCanvas } from "~/hdr-canvas/hdr-check";
import { Float16Image } from "~/hdr-canvas/Float16Image";
import { initUltraHDRCanvas, loadUltraHDRImage, type UltraHDRColorSpace } from "~/hdr-canvas/ultrahdr";
import type { HDRHTMLCanvasElement } from "~/hdr-canvas/types/HDRCanvas.d.ts";
import { ULTRAHDR_IMAGE_URL } from "./paths.js";

export function getColorSpace(): Exclude<UltraHDRColorSpace, "linear-srgb"> {
  const value = new URLSearchParams(window.location.search).get("colorspace");
  if (value === "p3") {
    return "display-p3";
  }
  if (value === "hlg") {
    return "rec2100-hlg";
  }
  if (value === "pq") {
    return "rec2100-pq";
  }
  return "srgb";
}

function getHeadroom(): number | undefined {
  const value = Number(new URLSearchParams(window.location.search).get("headroom"));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function initImageComparison(): void {
  const canvas = document.getElementById("ultrahdr-canvas")! as HTMLCanvasElement;
  const hdr = checkHDRCanvas();
  const colorSpace = getColorSpace();
  const ctx = (hdr ? initUltraHDRCanvas(canvas as HDRHTMLCanvasElement, colorSpace) : null) ?? canvas.getContext("2d");
  if (ctx === null) {
    return;
  }

  const url = new URL(ULTRAHDR_IMAGE_URL, window.location.href);
  Float16Image.loadSDRImageData(url).then(async (imageData) => {
    if (imageData === undefined) {
      return;
    }
    canvas.width = imageData.width;
    canvas.height = imageData.height;

    if (hdr) {
      const image = await loadUltraHDRImage(url, { colorSpace, headroom: getHeadroom() });
      const data = image?.getImageData();
      if (data !== null && data !== undefined) {
        ctx.putImageData(data, 0, 0);
        return;
      }
    }
    ctx.putImageData(imageData, 0, 0);
  });
}
