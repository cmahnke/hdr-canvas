import { Float16Image } from "./Float16Image";
import { isSafari } from "./browser";

import type { HDRHTMLCanvasElement, CanvasRenderingContext2DHDRSettings, CanvasRenderingContext2DHDR } from "./types/HDRCanvas.d.ts";

/**
 * Gain map metadata, unified from ISO 21496-1 APP2 segments and Adobe / Android
 * `hdrgm:` XMP metadata. The `min` and `max` values are log2 encoded content
 * boosts, one entry per channel (or a single entry reused for all channels).
 */
export interface GainMapMetadata {
  min: number[];
  max: number[];
  gamma: number[];
  offsetSdr: number;
  offsetHdr: number;
  hdrCapacityMin: number;
  hdrCapacityMax: number;
}

/**
 * Output color spaces supported by {@link loadUltraHDRImage} and
 * {@link initUltraHDRCanvas}. `srgb` and `display-p3` use extended sRGB encoded
 * values (HDR headroom above 1.0), `rec2100-hlg` and `rec2100-pq` use the
 * BT.2100 transfer functions. `linear-srgb` skips the transfer function encode
 * and returns linear BT.709 values, matching the working color space of
 * three.js (`LinearSRGBColorSpace`) for use as half float texture data.
 */
export type UltraHDRColorSpace = "srgb" | "display-p3" | "linear-srgb" | "rec2100-hlg" | "rec2100-pq";

/**
 * Pluggable JPEG decoder used by {@link loadUltraHDRImageFromBytes}. Defaults to
 * `createImageBitmap` / `OffscreenCanvas`, which is only available in browsers.
 * Node environments (e.g. tests) can install an alternative implementation via
 * {@link setUltraHDRJpegDecoder}. The returned `ImageData` only needs to
 * provide `data` (8 bit sRGB), `width` and `height`; when `width` and `height`
 * are given the image is scaled to that size.
 */
export type UltraHDRJpegDecoder = (bytes: Uint8Array, width?: number, height?: number) => Promise<ImageData | undefined>;

let jpegDecoder: UltraHDRJpegDecoder | undefined;

/**
 * Installs a custom JPEG decoder used by {@link loadUltraHDRImageFromBytes}, see
 * {@link UltraHDRJpegDecoder}. Pass `undefined` to restore the browser default.
 *
 * @param {UltraHDRJpegDecoder | undefined} [decoder] - The decoder to install.
 */
export function setUltraHDRJpegDecoder(decoder?: UltraHDRJpegDecoder): void {
  jpegDecoder = decoder;
}

/**
 * Options for {@link loadUltraHDRImage}.
 */
export interface UltraHDROptions {
  /**
   * Display headroom (1.0 = SDR white) used to interpolate the applied gain.
   * Defaults to `Infinity`, meaning the full gain map is applied.
   */
  headroom?: number;
  /**
   * Gain weight exponent, applied directly as `gainFactor = 2^(logBoost * weight)`.
   * `0` returns the SDR base unchanged, `1` applies the full encoded gain map,
   * values above `1` exaggerate the gain map (highlights exceed the encoded
   * maximum boost; pixels at minimum boost stay at SDR level). When set, it
   * takes precedence over `headroom`. Negative and non-finite values are
   * clamped / treated as `0` / `1` respectively.
   */
  weight?: number;
  /** Output color space, see {@link UltraHDRColorSpace}. Defaults to `srgb`, or `display-p3` on Safari. */
  colorSpace?: UltraHDRColorSpace;
}

const ISO_21496_1_URN = "urn:iso:std:iso:ts:21496:-1";
const XMP_NAMESPACE = "http://ns.adobe.com/xap/1.0/";

// Reference whites, see https://developer.android.com/media/platform/hdr-image-format
// and libultrahdr (`kSdrWhiteNits`, `kHlgMaxNits`, `kPqMaxNits`).
const SDR_WHITE_NITS = 203;
const PQ_MAX_NITS = 10000;
const HLG_REF_WHITE_SCENE = 0.26504;

// Linear light RGB gamut conversion matrices (libultrahdr `kBt709ToP3` / `kBt709ToBt2100`).
const BT709_TO_P3 = [0.822462, 0.177537, 0.000001, 0.033194, 0.966807, -0.000001, 0.017083, 0.072398, 0.91052];
const BT709_TO_BT2100 = [0.627404, 0.329282, 0.043314, 0.069097, 0.919541, 0.011362, 0.016392, 0.088013, 0.895595];

interface JpegMarker {
  marker: number;
  start: number;
  payloadStart: number;
  payloadLength: number;
}

/**
 * Walks JPEG markers. Tolerant enough to also scan entropy coded data, where
 * `FF 00` stuffing, `FF Dx` restart markers and `FF FF` fill bytes are skipped.
 *
 * @param {Uint8Array} data - The JPEG data.
 * @param {number} from - Byte offset to start scanning at.
 * @returns {JpegMarker | null} The next marker, or `null` at the end of the data.
 */
function nextMarker(data: Uint8Array, from: number): JpegMarker | null {
  let offset = from;
  while (offset + 2 <= data.length) {
    if (data[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = data[offset + 1];
    if (marker === 0xff || marker === 0x00) {
      offset += 2;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      return { marker, start: offset, payloadStart: offset + 2, payloadLength: 0 };
    }
    if (offset + 4 > data.length) {
      return null;
    }
    const length = (data[offset + 2] << 8) | data[offset + 3];
    return { marker, start: offset, payloadStart: offset + 4, payloadLength: Math.max(0, length - 2) };
  }
  return null;
}

/**
 * Finds the byte offset of the end of image (EOI) marker of the first (base)
 * image in a multi picture JPEG, skipping APP segments (which may contain
 * embedded JPEG data such as EXIF thumbnails) and entropy coded scan data.
 *
 * @param {Uint8Array} data - The JPEG data.
 * @returns {number} The offset of the base image's EOI marker, or `-1`.
 */
function findPrimaryImageEnd(data: Uint8Array): number {
  let marker = nextMarker(data, 2);
  while (marker !== null) {
    if (marker.marker === 0xd9) {
      return marker.start;
    }
    marker = nextMarker(data, marker.payloadStart + marker.payloadLength);
  }
  return -1;
}

function startsWith(data: Uint8Array, text: string, offset: number): boolean {
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== text.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function findMarkerByte(data: Uint8Array, marker: number, from: number): number {
  for (let i = from; i < data.length - 1; i++) {
    if (data[i] === 0xff && data[i + 1] === marker) {
      return i;
    }
  }
  return -1;
}

/**
 * Parses ISO 21496-1 gain map metadata from the APP2 segment of a JPEG.
 * The segment starts with the URN, followed by version (2 × uint16), flags
 * (uint8, bit 7 = multi channel), base and alternate HDR headroom (rational)
 * and per channel data (gain map min/max, gamma and offsets as rationals).
 *
 * @param {Uint8Array} jpeg - The JPEG data of the gain map image.
 * @returns {GainMapMetadata | undefined} The parsed metadata, or `undefined` if not present.
 */
function parseIsoMetadata(jpeg: Uint8Array): GainMapMetadata | undefined {
  let marker = nextMarker(jpeg, 2);
  while (marker !== null && marker.marker !== 0xda && marker.marker !== 0xd9) {
    if (
      marker.marker === 0xe2 &&
      marker.payloadLength >= ISO_21496_1_URN.length + 22 &&
      startsWith(jpeg, ISO_21496_1_URN, marker.payloadStart)
    ) {
      const data = jpeg.subarray(marker.payloadStart + ISO_21496_1_URN.length + 1, marker.payloadStart + marker.payloadLength);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const multiChannel = (data[4] & 0x80) !== 0;
      const channelCount = multiChannel ? 3 : 1;
      const baseHeadroom = view.getUint32(5, false) / view.getUint32(9, false);
      const alternateHeadroom = view.getUint32(13, false) / view.getUint32(17, false);
      const metadata: GainMapMetadata = {
        min: [],
        max: [],
        gamma: [],
        offsetSdr: 0,
        offsetHdr: 0,
        hdrCapacityMin: baseHeadroom,
        hdrCapacityMax: alternateHeadroom
      };
      for (let c = 0; c < channelCount; c++) {
        const base = 21 + c * 40;
        if (base + 40 > data.length) {
          return undefined;
        }
        metadata.min.push(view.getInt32(base, false) / view.getUint32(base + 4, false));
        metadata.max.push(view.getInt32(base + 8, false) / view.getUint32(base + 12, false));
        metadata.gamma.push(view.getUint32(base + 16, false) / view.getUint32(base + 20, false));
        if (c === 0) {
          metadata.offsetSdr = view.getInt32(base + 24, false) / view.getUint32(base + 28, false);
          metadata.offsetHdr = view.getInt32(base + 32, false) / view.getUint32(base + 36, false);
        }
      }
      return metadata;
    }
    marker = nextMarker(jpeg, marker.payloadStart + marker.payloadLength);
  }
  return undefined;
}

/**
 * Parses Adobe / Android `hdrgm:` XMP gain map metadata from the APP1 segment
 * of a JPEG. Values are read from attributes and elements, offsets are stored
 * in 1/64 units. HDR base renditions are not supported.
 *
 * @param {Uint8Array} jpeg - The JPEG data of the base image.
 * @returns {GainMapMetadata | undefined} The parsed metadata, or `undefined` if not present.
 */
function parseXmpMetadata(jpeg: Uint8Array): GainMapMetadata | undefined {
  let marker = nextMarker(jpeg, 2);
  while (marker !== null && marker.marker !== 0xda && marker.marker !== 0xd9) {
    if (marker.marker === 0xe1 && marker.payloadLength > XMP_NAMESPACE.length && startsWith(jpeg, XMP_NAMESPACE, marker.payloadStart)) {
      const xmp = new TextDecoder().decode(
        jpeg.subarray(marker.payloadStart + XMP_NAMESPACE.length + 1, marker.payloadStart + marker.payloadLength)
      );
      if (xmp.indexOf("hdrgm:") < 0 || /hdrgm:BaseRenditionIsHDR\s*=\s*"?[Tt]rue/.test(xmp)) {
        return undefined;
      }
      const read = (name: string): number | undefined => {
        const attribute = xmp.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`));
        const element = xmp.match(new RegExp(`<${name}>([^<]*)</${name}>`));
        const value = attribute?.[1] ?? element?.[1];
        if (value === undefined || Number.isNaN(Number(value))) {
          return undefined;
        }
        return Number(value);
      };
      const min = read("hdrgm:GainMapMin");
      const max = read("hdrgm:GainMapMax");
      if (min === undefined || max === undefined) {
        return undefined;
      }
      return {
        min: [min],
        max: [max],
        gamma: [read("hdrgm:Gamma") ?? 1],
        offsetSdr: (read("hdrgm:OffsetSDR") ?? 0) * 64,
        offsetHdr: (read("hdrgm:OffsetHDR") ?? 0) * 64,
        hdrCapacityMin: read("hdrgm:HDRCapacityMin") ?? 0,
        hdrCapacityMax: read("hdrgm:HDRCapacityMax") ?? 1
      };
    }
    marker = nextMarker(jpeg, marker.payloadStart + marker.payloadLength);
  }
  return undefined;
}

/**
 * Decodes a JPEG into `ImageData`, bypassing its ICC profile with
 * `colorSpaceConversion: "none"` so that gain map values stay raw. Uses the
 * decoder installed via {@link setUltraHDRJpegDecoder} when present, so that
 * non browser environments can provide their own implementation.
 *
 * @param {Uint8Array} bytes - The JPEG data.
 * @param {number} [width] - Optional target width, the image is scaled if given.
 * @param {number} [height] - Optional target height, the image is scaled if given.
 * @returns {Promise<ImageData | undefined>} The decoded image data, or `undefined` on failure.
 */
async function decodeJpeg(bytes: Uint8Array, width?: number, height?: number): Promise<ImageData | undefined> {
  if (jpegDecoder !== undefined) {
    return jpegDecoder(bytes, width, height);
  }
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes).buffer], { type: "image/jpeg" }), {
    colorSpaceConversion: "none"
  });
  const canvas = new OffscreenCanvas(width ?? bitmap.width, height ?? bitmap.height);
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    return undefined;
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function srgbEotf(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

/**
 * Extended sRGB OETF, the encoding used by `srgb` and `display-p3` canvases
 * with a `float16` backing store. Values above 1.0 are HDR headroom.
 */
function srgbOetf(value: number): number {
  if (value < 0) {
    return 0;
  }
  return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
}

/**
 * HLG OETF (ITU-R BT.2100), extended for scene values above 1.0 with
 * `1.2 + 0.42 · log10(e)`.
 */
function hlgOetf(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value <= 1 / 12) {
    return Math.sqrt(3 * value);
  }
  if (value <= 1) {
    return 0.17883277 * Math.log(12 * value - 0.28466892) + 0.55991073;
  }
  return 1.2 + 0.42 * Math.log10(value);
}

/**
 * PQ OETF (ITU-R BT.2100), `value` is the linear luminance relative to the
 * 10000 nit PQ peak. PQ signals stay within [0, 1].
 */
function pqOetf(value: number): number {
  if (value <= 0) {
    return 0;
  }
  const m1 = 2610 / 16384;
  const m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096;
  const c2 = (2413 / 4096) * 32;
  const c3 = (2392 / 4096) * 32;
  const y = Math.pow(value, m1);
  return Math.pow((c1 + c2 * y) / (1 + c3 * y), m2);
}

function applyGamut(linear: number[], matrix: number[] | undefined): number[] {
  if (matrix === undefined) {
    return linear;
  }
  return [
    matrix[0] * linear[0] + matrix[1] * linear[1] + matrix[2] * linear[2],
    matrix[3] * linear[0] + matrix[4] * linear[1] + matrix[5] * linear[2],
    matrix[6] * linear[0] + matrix[7] * linear[1] + matrix[8] * linear[2]
  ];
}

/**
 * Canvas context settings for rendering {@link loadUltraHDRImage} output: a
 * `float16` canvas with extended tone mapping in the given color space.
 *
 * @param {UltraHDRColorSpace} [colorSpace] - Defaults to `srgb`, or `display-p3` on Safari.
 * @returns {CanvasRenderingContext2DHDRSettings} The canvas context settings.
 */
export function getUltraHDROptions(colorSpace: Exclude<UltraHDRColorSpace, "linear-srgb"> = "srgb"): CanvasRenderingContext2DHDRSettings {
  return {
    colorSpace: isSafari() ? "display-p3" : colorSpace,
    colorType: "float16",
    toneMapping: { mode: "extended" }
  };
}

/**
 * Initializes a {HTMLCanvasElement} for rendering UltraHDR images loaded via
 * {@link loadUltraHDRImage}. Unlike {initHDRCanvas} this defaults to an
 * extended range `srgb` color space, matching how browsers composite UltraHDR
 * images; `rec2100-hlg` and `rec2100-pq` are supported as well.
 *
 * @param {HDRHTMLCanvasElement} canvas - The canvas element to initialize.
 * @param {UltraHDRColorSpace} [colorSpace] - Defaults to `srgb`, or `display-p3` on Safari.
 * @returns {CanvasRenderingContext2DHDR | null} The 2D rendering context, or `null` if it cannot be created.
 */
export function initUltraHDRCanvas(
  canvas: HDRHTMLCanvasElement,
  colorSpace?: Exclude<UltraHDRColorSpace, "linear-srgb">
): CanvasRenderingContext2DHDR | null {
  return canvas.getContext("2d", getUltraHDROptions(colorSpace)) as CanvasRenderingContext2DHDR;
}

/**
 * Loads an UltraHDR JPEG and applies its gain map (ISO 21496-1 APP2 metadata
 * or Adobe / Android `hdrgm:` XMP metadata), returning a `Float16Image` with
 * values above 1.0 as HDR headroom. Plain JPEGs without gain map metadata are
 * rejected, use {Float16Image.loadSDRImageData} for those.
 *
 * The default `srgb` output uses extended sRGB encoded values and renders like
 * the browser's own UltraHDR composition when put into a canvas created with
 * {initUltraHDRCanvas}. `display-p3` converts into the P3 gamut, `rec2100-hlg`
 * and `rec2100-pq` encode with the BT.2100 transfer functions, `linear-srgb`
 * returns linear BT.709 values (e.g. for three.js texture data).
 *
 * @param {URL} url - The URL of the image to load.
 * @param {UltraHDROptions} [options] - Optional settings, see {@link UltraHDROptions}.
 * @returns {Promise<Float16Image | undefined>} The decoded image, or `undefined` if it can't be decoded.
 */
export async function loadUltraHDRImage(url: URL, options?: UltraHDROptions): Promise<Float16Image | undefined> {
  const response = await fetch(url);
  if (!response.ok) {
    return undefined;
  }
  return loadUltraHDRImageFromBytes(new Uint8Array(await response.arrayBuffer()), options);
}

/**
 * Applies the gain map of an UltraHDR JPEG (ISO 21496-1 APP2 metadata or
 * Adobe / Android `hdrgm:` XMP metadata) to its tone mapped SDR base, returning
 * a `Float16Image` with values above 1.0 as HDR headroom. Plain JPEGs without
 * gain map metadata are rejected, use {Float16Image.loadSDRImageData} for those.
 *
 * See {@link loadUltraHDRImage} for the supported output color spaces. Unlike
 * the URL based variant this accepts raw JPEG bytes, e.g. a texture extracted
 * from a GLB container.
 *
 * @param {Uint8Array} bytes - The JPEG data of the image to load.
 * @param {UltraHDROptions} [options] - Optional settings, see {@link UltraHDROptions}.
 * @returns {Promise<Float16Image | undefined>} The decoded image, or `undefined` if it can't be decoded.
 */
export async function loadUltraHDRImageFromBytes(bytes: Uint8Array, options?: UltraHDROptions): Promise<Float16Image | undefined> {
  const baseEnd = findPrimaryImageEnd(bytes);
  const gainMapStart = baseEnd >= 0 ? findMarkerByte(bytes, 0xd8, baseEnd + 2) : -1;
  if (baseEnd < 0 || gainMapStart < 0) {
    return undefined;
  }
  const baseBytes = bytes.subarray(0, baseEnd + 2);
  const gainMapBytes = bytes.subarray(gainMapStart);
  const metadata = parseIsoMetadata(gainMapBytes) ?? parseXmpMetadata(baseBytes);
  if (metadata === undefined) {
    return undefined;
  }

  const base = await decodeJpeg(baseBytes);
  if (base === undefined) {
    return undefined;
  }
  const gainMap = await decodeJpeg(gainMapBytes, base.width, base.height);
  if (gainMap === undefined) {
    return undefined;
  }

  const colorSpace = options?.colorSpace ?? (isSafari() ? "display-p3" : "srgb");
  const matrix =
    colorSpace === "display-p3" ? BT709_TO_P3 : colorSpace === "rec2100-hlg" || colorSpace === "rec2100-pq" ? BT709_TO_BT2100 : undefined;

  const weight = (() => {
    if (options?.weight !== undefined) {
      if (!Number.isFinite(options.weight)) {
        return 1;
      }
      return Math.max(0, options.weight);
    }
    const headroom = options?.headroom ?? Number.POSITIVE_INFINITY;
    const logHeadroom = Math.log2(Math.max(1, headroom));
    if (metadata.hdrCapacityMax <= metadata.hdrCapacityMin) {
      return logHeadroom >= metadata.hdrCapacityMax ? 1 : 0;
    }
    return Math.min(Math.max((logHeadroom - metadata.hdrCapacityMin) / (metadata.hdrCapacityMax - metadata.hdrCapacityMin), 0), 1);
  })();

  const image = new Float16Image(base.width, base.height, colorSpace);
  const pixels = base.width * base.height;
  for (let i = 0; i < pixels; i++) {
    const linear: number[] = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const index = metadata.min.length === 1 ? 0 : c;
      const sdr = srgbEotf(base.data[i * 4 + c] / 255);
      const gainValue = gainMap.data[i * 4 + c] / 255;
      const gamma = metadata.gamma[index];
      const normalized = gamma === 1 ? gainValue : Math.pow(gainValue, 1 / gamma);
      const logBoost = metadata.min[index] * (1 - normalized) + metadata.max[index] * normalized;
      const gainFactor = Math.pow(2, logBoost * weight);
      linear[c] = Math.max(0, (sdr + metadata.offsetSdr) * gainFactor - metadata.offsetHdr);
    }
    const converted = applyGamut(linear, matrix);
    for (let c = 0; c < 3; c++) {
      let value = converted[c];
      if (colorSpace === "rec2100-hlg") {
        value = hlgOetf(value * HLG_REF_WHITE_SCENE);
      } else if (colorSpace === "rec2100-pq") {
        value = pqOetf((value * SDR_WHITE_NITS) / PQ_MAX_NITS);
      } else if (colorSpace !== "linear-srgb") {
        value = srgbOetf(value);
      }
      image.data[i * 4 + c] = value;
    }
    image.data[i * 4 + 3] = base.data[i * 4 + 3] / 255;
  }
  return image;
}
