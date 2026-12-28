#!/usr/bin/env node
/**
 * Embeds an UltraHDR version of the GLB base color texture into the GLB.
 *
 * The SDR base JPEG is reused unchanged (file bytes are never rewritten). The
 * gain map is supplied as a compressed JPEG via libultrahdr scenario 4
 * (`ultrahdr_app -m 0 -i <sdr.jpg> -g <gainmap.jpg> -f <metadata.cfg>`), so no
 * HDR intent is synthesized: the gain map image is interpreted directly as
 * gain, and the SDR primary passes through pixel-identical. By default the
 * SDR image itself is used as the (colour) gain map; pass `--gain <path>` or
 * `--gain self` to use a specific JPEG (e.g. a grayscale version for a
 * single-channel gain map).
 *
 * The encoded UltraHDR JPEG replaces the texture `bufferView` payload in the
 * GLB (which must be the last data in the binary chunk), the secondary
 * (gain map) JPEG is written next to it for inspection, and the probed gain
 * map metadata is written as a `.cfg` file.
 *
 * Usage: node scripts/gen-ultrahdr-gltf-texture.mjs [--glb <path>] [--sdr <path>]
 *           [--gain self|<path>] [--max-boost <n>] [--target-peak <n>]
 *           [--ultrahdr-out <path>] [--gainmap-out <path>] [--metadata-out <path>]
 * Requires the `ultrahdr_app` binary (libultrahdr) on PATH.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const GLB_MAGIC = 0x46546c67;
const JSON_CHUNK_TYPE = 0x4e4f534a;
const BIN_CHUNK_TYPE = 0x004e4942;
const ISO_21496_1_URN = "urn:iso:std:iso:ts:21496:-1";
const XMP_NAMESPACE = "http://ns.adobe.com/xap/1.0/";
const SDR_WHITE_NITS = 203;

function parseArguments() {
  const defaults = {
    glb: "tests/site/public/glb/uranium.glb",
    sdr: "tests/site/public/images/3DModel/uranium-sdr.jpg",
    gain: "self",
    maxBoost: 4.92611,
    targetPeak: 1000,
    ultrahdrOut: "tests/site/public/images/3DModel/uranium-ultrahdr.jpg",
    gainmapOut: "tests/site/public/images/3DModel/gainmap.jpg",
    metadataOut: "tests/site/public/images/3DModel/metadata.cfg"
  };
  const values = { ...defaults };
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${name}`);
    }
    if (name === "--glb") {
      values.glb = value;
    } else if (name === "--sdr") {
      values.sdr = value;
    } else if (name === "--gain") {
      values.gain = value;
    } else if (name === "--max-boost") {
      values.maxBoost = Number(value);
    } else if (name === "--target-peak") {
      values.targetPeak = Number(value);
    } else if (name === "--ultrahdr-out") {
      values.ultrahdrOut = value;
    } else if (name === "--gainmap-out") {
      values.gainmapOut = value;
    } else if (name === "--metadata-out") {
      values.metadataOut = value;
    } else {
      throw new Error(`Unknown option ${name}`);
    }
  }
  if (!Number.isFinite(values.maxBoost) || values.maxBoost <= 1) {
    throw new Error("--max-boost must be a number greater than 1");
  }
  if (!Number.isFinite(values.targetPeak) || values.targetPeak < SDR_WHITE_NITS || values.targetPeak > 10000) {
    throw new Error("--target-peak must be a number between 203 and 10000 (nits)");
  }
  return values;
}

function parseGlb(buffer) {
  if (buffer.length < 20 || buffer.readUInt32LE(0) !== GLB_MAGIC) {
    throw new Error("Not a GLB file");
  }
  const version = buffer.readUInt32LE(4);
  if (version !== 2) {
    throw new Error(`Unsupported GLB version ${version}`);
  }
  let offset = 12;
  let json;
  let bin;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === JSON_CHUNK_TYPE) {
      json = JSON.parse(data.toString("utf8"));
    } else if (type === BIN_CHUNK_TYPE) {
      bin = data;
    }
    offset += 8 + length;
  }
  if (json === undefined || bin === undefined) {
    throw new Error("GLB is missing its JSON or BIN chunk");
  }
  return { json, bin };
}

function buildGlb(json, bin) {
  const jsonBuffer = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPadding = (4 - (jsonBuffer.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonBuffer, Buffer.alloc(jsonPadding, 0x20)]);
  const binPadding = (4 - (bin.length % 4)) % 4;
  const binChunk = Buffer.concat([bin, Buffer.alloc(binPadding, 0)]);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const glb = Buffer.alloc(total);
  glb.writeUInt32LE(GLB_MAGIC, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(total, 8);
  glb.writeUInt32LE(jsonChunk.length, 12);
  glb.writeUInt32LE(JSON_CHUNK_TYPE, 16);
  jsonChunk.copy(glb, 20);
  const binHeader = 20 + jsonChunk.length;
  glb.writeUInt32LE(binChunk.length, binHeader);
  glb.writeUInt32LE(BIN_CHUNK_TYPE, binHeader + 4);
  binChunk.copy(glb, binHeader + 8);
  return glb;
}

/**
 * Walks JPEG segment markers until the start of scan or end of image.
 */
function jpegSegments(data) {
  const segments = [];
  let offset = 2;
  while (offset + 4 <= data.length) {
    if (data[offset] !== 0xff) {
      break;
    }
    const marker = data[offset + 1];
    if (marker === 0xff || marker === 0x00) {
      offset += 2;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      break;
    }
    const length = (data[offset + 2] << 8) | data[offset + 3];
    segments.push({ marker, payload: data.subarray(offset + 4, offset + 2 + length) });
    offset += 2 + length;
  }
  return segments;
}

function startsWith(data, text, offset) {
  for (let index = 0; index < text.length; index++) {
    if (data[offset + index] !== text.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

function assertIsoMetadata(jpeg) {
  let iso = false;
  let xmp = false;
  for (const segment of jpegSegments(jpeg)) {
    if (segment.marker === 0xe2 && startsWith(segment.payload, ISO_21496_1_URN, 0)) {
      iso = true;
    }
    if (segment.marker === 0xe1 && startsWith(segment.payload, XMP_NAMESPACE, 0)) {
      const xmpData = segment.payload.toString("utf8");
      if (xmpData.includes("hdrgm:")) {
        xmp = true;
      }
    }
  }
  if (!iso) {
    throw new Error("The encoded image is missing ISO 21496-1 gain map metadata");
  }
  if (xmp) {
    throw new Error("The encoded image unexpectedly carries XMP gain map metadata");
  }
}

/**
 * Walks JPEG markers (skipping APP segments and entropy coded scan data) and
 * returns the offset just past the end of image marker of the first (base)
 * image, or `-1` if the data is not a well formed JPEG.
 */
function findPrimaryImageEnd(data) {
  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) {
      return -1;
    }
    const marker = data[offset + 1];
    if (marker === 0xd9) {
      return offset + 2;
    }
    if (marker === 0xda) {
      const eoi = data.indexOf(Buffer.from([0xff, 0xd9]), offset + 2);
      return eoi < 0 ? -1 : eoi + 2;
    }
    if (marker === 0xff || marker === 0x00) {
      offset += 2;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > data.length) {
      return -1;
    }
    const length = data.readUInt16BE(offset + 2);
    if (length < 2) {
      return -1;
    }
    offset += 2 + length;
  }
  return -1;
}

function parseGainMapMetadata(output) {
  const metadata = {};
  const pattern = /--(\w+)\s+([^\n]+)/g;
  let match = pattern.exec(output);
  while (match !== null) {
    metadata[match[1]] = match[2].trim();
    match = pattern.exec(output);
  }
  return metadata;
}

function probeGainMapMetadata(path) {
  const output = execFileSync("ultrahdr_app", ["-m", "1", "-j", path, "-P"], { encoding: "utf8" });
  if (!output.includes("Ultra HDR Image: Yes")) {
    throw new Error("The encoded image is not recognized as an UltraHDR image");
  }
  return { metadata: parseGainMapMetadata(output), raw: output };
}

function checkNumber(metadata, name, expected) {
  const value = Number(metadata[name]);
  if (!Number.isFinite(value)) {
    throw new Error(`Gain map metadata is missing ${name}`);
  }
  const deviation = Math.abs(value - expected) / Math.max(Math.abs(expected), 1e-6);
  if (deviation > 0.02) {
    throw new Error(`Gain map metadata ${name} is ${value}, expected ${expected}`);
  }
  return value;
}

/**
 * Encodes via libultrahdr scenario 4: compressed SDR base + compressed gain
 * map JPEG + metadata config. No HDR intent is involved.
 */
function encodeScenario4(sdrPath, gainPath, cfgPath, outputPath) {
  execFileSync("ultrahdr_app", ["-m", "0", "-i", sdrPath, "-g", gainPath, "-f", cfgPath, "-z", outputPath], {
    stdio: "inherit"
  });
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function writeMetadataCfg(path, rawProbeOutput) {
  const lines = rawProbeOutput
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("--"));
  if (lines.length === 0) {
    throw new Error("No gain map metadata found in probe output");
  }
  writeFileSync(path, `${lines.join("\n")}\n`);
}

const options = parseArguments();
const glbPath = resolve(options.glb);
const sdrPath = resolve(options.sdr);
const ultrahdrPath = resolve(options.ultrahdrOut);
const gainmapPath = resolve(options.gainmapOut);
const metadataPath = resolve(options.metadataOut);
if (!existsSync(sdrPath)) {
  throw new Error(`SDR image not found: ${sdrPath}`);
}
const workPath = mkdtempSync(join(tmpdir(), "ultrahdr-gltf-"));
try {
  const glb = parseGlb(readFileSync(glbPath));
  const { json, bin } = glb;
  if (json.images === undefined || json.images.length !== 1) {
    throw new Error("Expected exactly one image in the GLB");
  }
  const image = json.images[0];
  if (image.mimeType !== "image/jpeg") {
    throw new Error(`Expected the GLB texture to be a JPEG, got ${image.mimeType}`);
  }
  const viewIndex = image.bufferView;
  const view = json.bufferViews[viewIndex];
  const textureOffset = view.byteOffset ?? 0;
  if (textureOffset + view.byteLength > bin.length) {
    throw new Error("Texture bufferView exceeds the binary chunk");
  }

  // Gain input: the SDR image itself (temp copy), or an explicit JPEG path.
  let gainPath;
  if (options.gain === "self") {
    gainPath = join(workPath, "gain.jpg");
    copyFileSync(sdrPath, gainPath);
  } else {
    gainPath = resolve(options.gain);
    if (!existsSync(gainPath)) {
      throw new Error(`Gain map image not found: ${gainPath}`);
    }
  }

  const capacityMax = options.targetPeak / SDR_WHITE_NITS;
  const cfgPath = join(workPath, "metadata.cfg");
  writeFileSync(
    cfgPath,
    [
      `--maxContentBoost ${options.maxBoost}`,
      `--minContentBoost 1`,
      `--gamma 1`,
      `--offsetSdr 0`,
      `--offsetHdr 0`,
      `--hdrCapacityMin 1`,
      `--hdrCapacityMax ${capacityMax}`,
      `--useBaseColorSpace 1`,
      ""
    ].join("\n")
  );

  mkdirSync(join(ultrahdrPath, ".."), { recursive: true });
  mkdirSync(join(gainmapPath, ".."), { recursive: true });
  mkdirSync(join(metadataPath, ".."), { recursive: true });
  encodeScenario4(sdrPath, gainPath, cfgPath, ultrahdrPath);

  const ultrahdrJpeg = readFileSync(ultrahdrPath);
  const { metadata, raw } = probeGainMapMetadata(ultrahdrPath);
  const maximumBoost = checkNumber(metadata, "maxContentBoost", options.maxBoost);
  checkNumber(metadata, "minContentBoost", 1);
  checkNumber(metadata, "gamma", 1);
  checkNumber(metadata, "hdrCapacityMin", 1);
  checkNumber(metadata, "hdrCapacityMax", capacityMax);
  if (metadata.useBaseColorSpace !== "1") {
    throw new Error(`Gain map useBaseColorSpace is ${metadata.useBaseColorSpace}, expected 1`);
  }
  assertIsoMetadata(ultrahdrJpeg);

  // Slice the embedded gain map JPEG (everything past the primary EOI).
  const primaryEnd = findPrimaryImageEnd(ultrahdrJpeg);
  if (primaryEnd <= 0 || primaryEnd >= ultrahdrJpeg.length) {
    throw new Error("The encoded image has no secondary gain map image");
  }
  const gainMapJpeg = ultrahdrJpeg.subarray(primaryEnd);
  if (gainMapJpeg[0] !== 0xff || gainMapJpeg[1] !== 0xd8) {
    throw new Error("The secondary image is not a JPEG");
  }
  writeFileSync(gainmapPath, gainMapJpeg);
  writeMetadataCfg(metadataPath, raw);

  // Embed: the texture bufferView must be the tail of the binary chunk
  // (allowing trailing zero padding to 4-byte alignment).
  const binPrefix = bin.subarray(0, textureOffset);
  const tail = bin.subarray(textureOffset + view.byteLength);
  if (tail.some((byte) => byte !== 0)) {
    throw new Error("Texture bufferView is not the last data in the binary chunk");
  }
  const newBin = Buffer.alloc(textureOffset + ultrahdrJpeg.length + ((4 - (ultrahdrJpeg.length % 4)) % 4));
  binPrefix.copy(newBin, 0);
  ultrahdrJpeg.copy(newBin, textureOffset);
  json.bufferViews[viewIndex].byteLength = ultrahdrJpeg.length;
  json.buffers[0].byteLength = newBin.length;
  const updated = buildGlb(json, newBin);
  writeFileSync(glbPath, updated);

  const verify = parseGlb(readFileSync(glbPath));
  const verifyView = verify.json.bufferViews[viewIndex];
  const verifyOffset = verifyView.byteOffset ?? 0;
  const embedded = verify.bin.subarray(verifyOffset, verifyOffset + verifyView.byteLength);
  if (Buffer.compare(Buffer.from(embedded), ultrahdrJpeg) !== 0) {
    throw new Error("The GLB texture does not match the generated UltraHDR JPEG");
  }

  console.log(`SDR base (unchanged): ${sdrPath}`);
  console.log(`UltraHDR texture:     ${ultrahdrPath} (${formatBytes(ultrahdrJpeg.length)})`);
  console.log(`Gain map:             ${gainmapPath} (${formatBytes(gainMapJpeg.length)})`);
  console.log(`Metadata:             ${metadataPath}`);
  console.log(`GLB:                  ${glbPath} (${formatBytes(bin.length)} → ${formatBytes(newBin.length)})`);
  console.log(
    `Gain map:             ${maximumBoost.toFixed(5)}× max content boost, ${metadata.hdrCapacityMin} – ${metadata.hdrCapacityMax} HDR capacity`
  );
} finally {
  rmSync(workPath, { recursive: true, force: true });
}
