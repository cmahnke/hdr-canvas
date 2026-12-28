import * as THREE from "three/src/Three.js";

import { loadUltraHDRImageFromBytes, type UltraHDROptions } from "~/hdr-canvas/ultrahdr";

import type { Float16Image } from "~/hdr-canvas/Float16Image";
import type { GLTF, GLTFReference } from "three/examples/jsm/loaders/GLTFLoader.js";

/** Subset of the glTF JSON needed for texture extraction and mapping. */
interface GlbJsonLike {
  images?: { mimeType?: string; uri?: string; bufferView?: number; name?: string }[];
  bufferViews?: { byteOffset?: number; byteLength?: number }[];
  textures?: { source?: number }[];
}

/** Raw image data extracted from a GLB container. */
export interface GlbImageData {
  /** Index in the glTF `images` array. */
  index: number;
  mimeType: string | undefined;
  name: string | undefined;
  bytes: Uint8Array;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/**
 * Splits a GLB container into its glTF JSON and binary chunk.
 *
 * @param {ArrayBuffer} buffer - The GLB data.
 * @returns {{ json: GlbJsonLike; bin: DataView | undefined }} The parsed JSON chunk and binary chunk.
 */
function parseGlb(buffer: ArrayBuffer): { json: GlbJsonLike; bin: DataView | undefined } {
  const view = new DataView(buffer);
  if (buffer.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("Not a GLB container");
  }
  let offset = 12;
  let json: GlbJsonLike | undefined;
  let bin: DataView | undefined;
  while (offset + 8 <= buffer.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    if (type === CHUNK_JSON) {
      json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, offset + 8, length)));
    } else if (type === CHUNK_BIN) {
      bin = new DataView(buffer, offset + 8, length);
    }
    offset += 8 + length;
  }
  if (json === undefined) {
    throw new Error("GLB container is missing its JSON chunk");
  }
  return { json, bin };
}

/**
 * Extracts the image data of all glTF images. Embedded images (buffer view) are
 * sliced out of the binary chunk, `uri` images are resolved against the model URL.
 *
 * @param {ArrayBuffer} buffer - The GLB data.
 * @param {URL} modelUrl - The URL of the GLB, used to resolve external image URIs.
 * @returns {Promise<GlbImageData[]>} The extracted images, empty for images that can't be resolved.
 */
export async function extractGlbImages(buffer: ArrayBuffer, modelUrl: URL): Promise<GlbImageData[]> {
  const { json, bin } = parseGlb(buffer);
  const result: GlbImageData[] = [];
  const images = json.images ?? [];
  for (let index = 0; index < images.length; index++) {
    const image = images[index];
    let bytes: Uint8Array | undefined;
    if (image.bufferView !== undefined) {
      const view = json.bufferViews?.[image.bufferView];
      const byteOffset = view?.byteOffset ?? 0;
      const byteLength = view?.byteLength ?? 0;
      if (bin !== undefined && byteOffset + byteLength <= bin.byteLength) {
        bytes = new Uint8Array(bin.buffer, bin.byteOffset + byteOffset, byteLength);
      }
    } else if (image.uri !== undefined) {
      const response = await fetch(new URL(image.uri, modelUrl));
      if (response.ok) {
        bytes = new Uint8Array(await response.arrayBuffer());
      }
    }
    if (bytes !== undefined) {
      result.push({ index, mimeType: image.mimeType, name: image.name, bytes });
    }
  }
  return result;
}

/**
 * Creates a three.js texture from a {@link Float16Image} with linear values (the
 * `linear-srgb` output of `loadUltraHDRImage()`). The data uploads as a half
 * float `DataTexture`, matching how three.js UltraHDRLoader feeds HDR textures:
 * linear working color space, no tone mapping applied by the material.
 * Sampler settings and UV transform are copied from the reference texture so
 * the replacement behaves like the texture it replaces.
 *
 * @param {Float16Image} image - The image with linear BT.709 values, HDR headroom above 1.0.
 * @param {THREE.Texture} [reference] - The texture to copy sampler settings from.
 * @returns {THREE.DataTexture} The texture, ready to be assigned to a material.
 */
export function createUltraHDRDataTexture(image: Float16Image, reference?: THREE.Texture): THREE.DataTexture {
  const data = new Uint16Array(image.data.buffer, image.data.byteOffset, image.data.length);
  const texture = new THREE.DataTexture(data, image.width, image.height, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.minFilter = reference?.minFilter ?? THREE.LinearFilter;
  texture.magFilter = reference?.magFilter ?? THREE.LinearFilter;
  texture.wrapS = reference?.wrapS ?? THREE.ClampToEdgeWrapping;
  texture.wrapT = reference?.wrapT ?? THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = reference?.generateMipmaps ?? true;
  texture.flipY = reference?.flipY ?? false;
  texture.channel = reference?.channel ?? 0;
  if (reference !== undefined) {
    texture.offset.copy(reference.offset);
    texture.repeat.copy(reference.repeat);
    texture.center.copy(reference.center);
    texture.rotation = reference.rotation;
  }
  texture.needsUpdate = true;
  return texture;
}

/**
 * Resolves the glTF image index a three.js texture was loaded from, via the
 * GLTFLoader parser associations. Values can be arrays when resources are shared.
 *
 * @param {GLTF} gltf - The GLTFLoader result.
 * @param {THREE.Texture} map - The texture to resolve.
 * @returns {number | undefined} The glTF image index, or `undefined` if it can't be resolved.
 */
function resolveImageIndex(gltf: GLTF, map: THREE.Texture): number | undefined {
  const association = gltf.parser.associations.get(map) as GLTFReference | GLTFReference[] | undefined;
  const reference = Array.isArray(association) ? association[0] : association;
  const textureIndex = reference?.textures;
  if (typeof textureIndex !== "number") {
    return undefined;
  }
  const source = gltf.parser.json.textures?.[textureIndex]?.source;
  return typeof source === "number" ? source : undefined;
}

/** Materials carrying a base color map, subset used for the replacement. */
type TexturedMaterial = THREE.Material & { map?: THREE.Texture | null; needsUpdate: boolean };

/**
 * Re-appliable UltraHDR texture replacement for a loaded GLTF model. The GLB
 * is fetched and its usages collected once; each `update()` re-decodes the
 * embedded images with the given options (e.g. a slider-driven gain `weight`)
 * and swaps the material textures, disposing the previous HDR textures only
 * after their replacements are ready. Updates are serialized: a call made
 * while a previous decode is still running queues behind it.
 */
export interface UltraHDRTextureApplier {
  /**
   * Re-decodes the model textures with the given options and assigns them.
   *
   * @param {UltraHDROptions} [options] - Optional settings, see {@link UltraHDROptions}.
   * @returns {Promise<THREE.Texture[]>} The created HDR textures.
   */
  update(options?: UltraHDROptions): Promise<THREE.Texture[]>;
}

/**
 * Creates an {@link UltraHDRTextureApplier} for a loaded GLTF model. Fetches
 * the GLB once and records every material map usage; call `update()` to apply
 * (or re-apply, e.g. after a boost slider change) the decoded HDR textures.
 *
 * @param {GLTF} gltf - The GLTFLoader result.
 * @param {URL} modelUrl - The URL the model was loaded from, used to re-fetch the GLB for image extraction.
 * @returns {Promise<UltraHDRTextureApplier>} The applier, ready for `update()` calls.
 */
export async function createUltraHDRTextureApplier(gltf: GLTF, modelUrl: URL): Promise<UltraHDRTextureApplier> {
  const response = await fetch(modelUrl);
  if (!response.ok) {
    return { update: async () => [] };
  }
  const images = await extractGlbImages(await response.arrayBuffer(), modelUrl);
  const byIndex = new Map(images.map((image) => [image.index, image]));

  // Collect every material map usage together with its glTF image index. When
  // the association can't be resolved but the GLB has a single image, that
  // image is used as a fallback.
  const fallbackIndex = images.length === 1 ? images[0].index : undefined;
  const usages: { material: TexturedMaterial; map: THREE.Texture; imageIndex: number | undefined }[] = [];
  const totalUsages = new Map<THREE.Texture, number>();
  gltf.scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    // Note: `instanceof` can't be used here, see the note in hdr-three.js.ts
    if (!mesh.isMesh || mesh.material === undefined || mesh.material === null) {
      return;
    }
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const source of materials) {
      const material = source as TexturedMaterial;
      const map = material.map;
      if (map === undefined || map === null) {
        continue;
      }
      usages.push({ material, map, imageIndex: resolveImageIndex(gltf, map) ?? fallbackIndex });
      totalUsages.set(map, (totalUsages.get(map) ?? 0) + 1);
    }
  });

  let current = new Map<number, THREE.DataTexture>();
  let originalsDisposed = false;
  let chain: Promise<unknown> = Promise.resolve();

  async function runUpdate(options?: UltraHDROptions): Promise<THREE.Texture[]> {
    // Decode every distinct image used as a map. Images without gain map data
    // stay out of the map, their materials keep the original SDR texture.
    const replaced = new Map<number, THREE.DataTexture>();
    for (const { imageIndex } of usages) {
      if (imageIndex === undefined || replaced.has(imageIndex) || !byIndex.has(imageIndex)) {
        continue;
      }
      const image = byIndex.get(imageIndex)!;
      if (image.mimeType !== undefined && image.mimeType !== "image/jpeg") {
        continue;
      }
      const decoded = await loadUltraHDRImageFromBytes(image.bytes, { ...options, colorSpace: "linear-srgb" });
      if (decoded === undefined) {
        continue;
      }
      replaced.set(imageIndex, createUltraHDRDataTexture(decoded));
    }

    const created: THREE.Texture[] = [];
    const replacedMaps = new Map<THREE.Texture, number>();
    for (const { material, map, imageIndex } of usages) {
      const texture = imageIndex !== undefined ? replaced.get(imageIndex) : undefined;
      if (texture === undefined) {
        continue;
      }
      material.map = texture;
      material.needsUpdate = true;
      replacedMaps.set(map, (replacedMaps.get(map) ?? 0) + 1);
      created.push(texture);
    }
    // Dispose the superseded HDR textures only after their replacements are
    // assigned, and the original textures only when every usage of them was
    // replaced (first successful update).
    for (const [imageIndex, texture] of current) {
      if (replaced.get(imageIndex) !== texture) {
        texture.dispose();
      }
    }
    if (!originalsDisposed) {
      for (const [map, count] of totalUsages) {
        if (replacedMaps.get(map) === count) {
          map.dispose();
        }
      }
      originalsDisposed = true;
    }
    current = replaced;
    return created;
  }

  return {
    update(options?: UltraHDROptions): Promise<THREE.Texture[]> {
      const run = chain.then(() => runUpdate(options));
      // Keep the chain alive even if an update fails.
      chain = run.catch(() => undefined);
      return run;
    }
  };
}

/**
 * Replaces the base color textures of a loaded GLTF model with their UltraHDR
 * versions: the embedded images are decoded via `loadUltraHDRImage()` (gain map
 * applied) and assigned as half float textures with linear data, so HDR capable
 * renderers (WebGPU, float16 canvas, `NoToneMapping`) display the extended
 * values. Images without gain map metadata are left untouched, and models keep
 * rendering with their original SDR textures until the replacement is applied.
 *
 * @param {GLTF} gltf - The GLTFLoader result.
 * @param {URL} modelUrl - The URL the model was loaded from, used to re-fetch the GLB for image extraction.
 * @param {UltraHDROptions} [options] - Optional settings, see {@link UltraHDROptions}.
 * @returns {Promise<THREE.Texture[]>} The created HDR textures.
 */
export async function applyUltraHDRTextures(gltf: GLTF, modelUrl: URL, options?: UltraHDROptions): Promise<THREE.Texture[]> {
  const applier = await createUltraHDRTextureApplier(gltf, modelUrl);
  return applier.update(options);
}
