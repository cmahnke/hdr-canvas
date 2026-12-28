import { beforeAll, describe, expect, test, vi } from "vitest";
import { readFile } from "fs/promises";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import * as THREE from "three/src/Three.js";

import { loadUltraHDRImageFromBytes, setUltraHDRJpegDecoder } from "~/hdr-canvas/ultrahdr";
import { decodeHalf } from "./site/assets/ts/hdr-verify-lib";
import { applyUltraHDRTextures, createUltraHDRDataTexture, extractGlbImages } from "./site/assets/ts/ultrahdr-texture";

import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";

const GLB_PATH = "./tests/site/public/glb/uranium.glb";
const ULTRAHDR_PATH = "./tests/site/public/images/3DModel/uranium-ultrahdr.jpg";
const SDR_PATH = "./tests/site/public/images/3DModel/3DModel.sdr.jpg";

/** sRGB EOTF (IEC 61966-2-1), the inverse of the sRGB transfer function */
function srgbEotf(value: number): number {
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

async function decodeImageData(bytes: Uint8Array): Promise<ImageData> {
  const image = await loadImage(Buffer.from(bytes));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height) as unknown as ImageData;
}

beforeAll(() => {
  // The library decodes JPEGs via createImageBitmap by default, install the
  // @napi-rs/canvas based decoder for Node
  setUltraHDRJpegDecoder(async (bytes, width, height) => {
    const image = await loadImage(Buffer.from(bytes));
    const canvas = createCanvas(width ?? image.width, height ?? image.height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height) as unknown as ImageData;
  });
});

describe("GLB UltraHDR texture", () => {
  let glbBytes: Uint8Array;
  let textureBytes: Uint8Array;

  beforeAll(async () => {
    glbBytes = new Uint8Array(await readFile(GLB_PATH));
    textureBytes = new Uint8Array(await readFile(ULTRAHDR_PATH));
  });

  test("the GLB carries the generated UltraHDR JPEG as its image", async () => {
    const images = await extractGlbImages(glbBytes.buffer as ArrayBuffer, new URL("file:///model.glb"));
    expect(images).toHaveLength(1);
    expect(images[0].index).toBe(0);
    expect(images[0].mimeType).toBe("image/jpeg");
    expect(Buffer.compare(Buffer.from(images[0].bytes), Buffer.from(textureBytes))).toBe(0);
  });
});

describe("loadUltraHDRImageFromBytes", () => {
  let imageBytes: Uint8Array | undefined;
  let image: Awaited<ReturnType<typeof loadUltraHDRImageFromBytes>>;

  beforeAll(async () => {
    imageBytes = (await extractGlbImages(new Uint8Array(await readFile(GLB_PATH)).buffer as ArrayBuffer, new URL("file:///model.glb")))[0]
      ?.bytes;
    image = await loadUltraHDRImageFromBytes(imageBytes!, { colorSpace: "linear-srgb" });
  });

  test("decodes the gain map into linear HDR values", () => {
    expect(image).toBeDefined();
    expect(image!.width).toBe(4096);
    expect(image!.height).toBe(4096);
    let maximum = 0;
    let boosted = 0;
    for (let index = 0; index < image!.data.length; index += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const value = image!.data[index + channel];
        maximum = Math.max(maximum, value);
        if (value > 1.001) {
          boosted++;
        }
      }
    }
    // Scenario-4 gain map (SDR itself as gain) with max content boost
    // 4.92611: the linear maximum lands just below the boost on the
    // brightest pixels (observed 4.926)
    expect(maximum).toBeGreaterThan(4.3);
    expect(maximum).toBeLessThan(5.1);
    // Some pixels exceed SDR white, the rest stays within it
    expect(boosted).toBeGreaterThan(0);
    expect(boosted).toBeLessThan(image!.data.length);
  });

  test("scales the gain map with the weight option, including beyond the encoded boost", async () => {
    const maximumForWeight = async (weight: number): Promise<number> => {
      const weighted = await loadUltraHDRImageFromBytes(imageBytes!, { colorSpace: "linear-srgb", weight });
      expect(weighted).toBeDefined();
      let maximum = 0;
      for (let index = 0; index < weighted!.data.length; index += 4) {
        for (let channel = 0; channel < 3; channel++) {
          maximum = Math.max(maximum, weighted!.data[index + channel]);
        }
      }
      return maximum;
    };
    // Weight 0: SDR base only (linear values capped at 1)
    const maximumWeight0 = await maximumForWeight(0);
    expect(maximumWeight0).toBeGreaterThan(0.8);
    expect(maximumWeight0).toBeLessThanOrEqual(1.01);
    // Weight 0.5: gain halved in log space, max ~ sqrt(4.92611)
    const maximumWeightHalf = await maximumForWeight(0.5);
    expect(maximumWeightHalf).toBeGreaterThan(1.8);
    expect(maximumWeightHalf).toBeLessThan(2.6);
    // Weight 1: full encoded gain map; weight 2: gain squared (~24x max)
    const maximumWeight1 = await maximumForWeight(1);
    expect(maximumWeight1).toBeGreaterThan(4.3);
    expect(maximumWeight1).toBeLessThan(5.1);
    const maximumWeight2 = await maximumForWeight(2);
    expect(maximumWeight2).toBeGreaterThan(15);
    expect(maximumWeight2).toBeLessThan(30);
    expect(maximumWeight0).toBeLessThan(maximumWeightHalf);
    expect(maximumWeightHalf).toBeLessThan(maximumWeight1);
    expect(maximumWeight1).toBeLessThan(maximumWeight2);
  }, 60000);

  test("matches the SDR base in dark areas and boosts bright ones", async () => {
    const base = await decodeImageData(imageBytes!);
    let darkChecked = 0;
    let brightChecked = 0;
    for (let pixel = 0; pixel < base.width * base.height && (darkChecked < 64 || brightChecked < 64); pixel += 97) {
      const offset = pixel * 4;
      const luminance =
        0.2126 * srgbEotf(base.data[offset] / 255) +
        0.7152 * srgbEotf(base.data[offset + 1] / 255) +
        0.0722 * srgbEotf(base.data[offset + 2] / 255);
      for (let channel = 0; channel < 3; channel++) {
        const expected = srgbEotf(base.data[offset + channel] / 255);
        const decoded = image!.data[offset + channel];
        if (base.data[offset + channel] <= 16 && darkChecked < 64) {
          // Min content boost is 1: dark pixels stay at SDR level, only
          // JPEG noise of the gain map may deviate slightly
          expect(decoded).toBeLessThanOrEqual(expected * 1.1 + 0.001);
          expect(decoded).toBeGreaterThanOrEqual(expected * 0.9 - 0.001);
          darkChecked++;
        }
      }
      if (luminance >= 0.9 && brightChecked < 64) {
        // Near white pixels: boosted close to the maximum content boost 4.92611
        const decodedMaximum = Math.max(image!.data[offset], image!.data[offset + 1], image!.data[offset + 2]);
        expect(decodedMaximum).toBeGreaterThanOrEqual(3.8);
        expect(decodedMaximum).toBeLessThanOrEqual(5.1);
        brightChecked++;
      }
    }
    expect(darkChecked).toBeGreaterThan(0);
    expect(brightChecked).toBeGreaterThan(0);
  });

  test("rejects plain SDR JPEGs without gain map metadata", async () => {
    const sdrBytes = new Uint8Array(await readFile(SDR_PATH));
    const result = await loadUltraHDRImageFromBytes(sdrBytes, { colorSpace: "linear-srgb" });
    expect(result).toBeUndefined();
  });
});

describe("createUltraHDRDataTexture", () => {
  test("creates a half float DataTexture with linear color space", async () => {
    const imageBytes = (
      await extractGlbImages(new Uint8Array(await readFile(GLB_PATH)).buffer as ArrayBuffer, new URL("file:///model.glb"))
    )[0]!.bytes;
    const image = (await loadUltraHDRImageFromBytes(imageBytes, { colorSpace: "linear-srgb" }))!;
    const reference = new THREE.Texture();
    reference.minFilter = THREE.LinearMipmapLinearFilter;
    reference.magFilter = THREE.LinearFilter;
    reference.wrapS = THREE.RepeatWrapping;
    reference.wrapT = THREE.RepeatWrapping;
    reference.generateMipmaps = true;
    reference.flipY = false;
    const texture = createUltraHDRDataTexture(image, reference);
    expect(texture.type).toBe(THREE.HalfFloatType);
    expect(texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(texture.format).toBe(THREE.RGBAFormat);
    expect(texture.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(texture.wrapS).toBe(THREE.RepeatWrapping);
    expect(texture.generateMipmaps).toBe(true);
    expect(texture.flipY).toBe(false);
    expect(texture.image.width).toBe(4096);
    expect(texture.image.height).toBe(4096);
    const data = (texture.image as { data: Uint16Array }).data;
    expect(data).toBeInstanceOf(Uint16Array);
    let maximum = 0;
    for (let index = 0; index < data.length; index += 4) {
      maximum = Math.max(maximum, decodeHalf(data[index]), decodeHalf(data[index + 1]), decodeHalf(data[index + 2]));
    }
    expect(maximum).toBeGreaterThan(4.3);
  });
});

/**
 * Builds a minimal GLB container with a single embedded JPEG image, so the
 * texture replacement can be tested against controlled image data.
 */
function buildTestGlb(jpegBytes: Uint8Array): ArrayBuffer {
  const json = JSON.stringify({
    images: [{ mimeType: "image/jpeg", bufferView: 0, name: "test" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: jpegBytes.byteLength }],
    buffers: [{ byteLength: jpegBytes.byteLength }]
  });
  const jsonBytes = new TextEncoder().encode(json);
  const jsonPadding = (4 - (jsonBytes.length % 4)) % 4;
  const binPadding = (4 - (jpegBytes.length % 4)) % 4;
  const total = 12 + 8 + jsonBytes.length + jsonPadding + 8 + jpegBytes.length + binPadding;
  const glb = new Uint8Array(total);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.length + jsonPadding, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  glb.fill(0x20, 20 + jsonBytes.length, 20 + jsonBytes.length + jsonPadding);
  const binHeader = 20 + jsonBytes.length + jsonPadding;
  view.setUint32(binHeader, jpegBytes.length + binPadding, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  glb.set(jpegBytes, binHeader + 8);
  return glb.buffer;
}

describe("applyUltraHDRTextures", () => {
  test("replaces material maps with the decoded UltraHDR texture", async () => {
    const glbBytes = await readFile(GLB_PATH);
    const modelUrl = new URL("https://site.test/models/model.glb");
    vi.stubGlobal("fetch", async (input: URL | RequestInfo) => {
      const url = String(input instanceof Request ? input.url : input);
      return url === modelUrl.href ? new Response(glbBytes) : new Response(null, { status: 404 });
    });
    try {
      const originalMap = new THREE.Texture();
      originalMap.flipY = false;
      originalMap.colorSpace = THREE.SRGBColorSpace;
      const disposeSpy = vi.spyOn(originalMap, "dispose");
      const material = new THREE.MeshBasicMaterial({ map: originalMap });
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
      const scene = new THREE.Group();
      scene.add(mesh);
      const gltf = {
        scene,
        parser: {
          json: { images: [{ mimeType: "image/jpeg", bufferView: 0 }], textures: [{ source: 0 }] },
          associations: new Map([[originalMap, { textures: 0 }]])
        }
      } as unknown as GLTF;

      const created = await applyUltraHDRTextures(gltf, modelUrl);
      expect(created).toHaveLength(1);
      expect(material.map).not.toBe(originalMap);
      expect(material.map!.type).toBe(THREE.HalfFloatType);
      expect(material.map!.colorSpace).toBe(THREE.LinearSRGBColorSpace);
      expect(material.map!.flipY).toBe(false);
      expect(disposeSpy).toHaveBeenCalled();
      const data = (material.map!.image as { data: Uint16Array }).data;
      let maximum = 0;
      for (let index = 0; index < data.length; index += 4) {
        maximum = Math.max(maximum, decodeHalf(data[index]), decodeHalf(data[index + 1]), decodeHalf(data[index + 2]));
      }
      expect(maximum).toBeGreaterThan(4.3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("keeps the original texture when the image has no gain map", async () => {
    const sdrBytes = new Uint8Array(await readFile(SDR_PATH));
    const modelUrl = new URL("https://site.test/models/model.glb");
    vi.stubGlobal("fetch", async (input: URL | RequestInfo) => {
      const url = String(input instanceof Request ? input.url : input);
      return url === modelUrl.href ? new Response(buildTestGlb(sdrBytes)) : new Response(null, { status: 404 });
    });
    try {
      const originalMap = new THREE.Texture();
      const material = new THREE.MeshBasicMaterial({ map: originalMap });
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
      const scene = new THREE.Group();
      scene.add(mesh);
      const gltf = {
        scene,
        parser: {
          json: { images: [{ mimeType: "image/jpeg", bufferView: 0 }], textures: [{ source: 0 }] },
          associations: new Map([[originalMap, { textures: 0 }]])
        }
      } as unknown as GLTF;

      const created = await applyUltraHDRTextures(gltf, modelUrl);
      expect(created).toHaveLength(0);
      expect(material.map).toBe(originalMap);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
