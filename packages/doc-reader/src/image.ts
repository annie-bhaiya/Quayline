// Magic-byte sniffing, header dimensions (read BEFORE decoding, so a decompression bomb is refused cheaply)
// and pure-JS decoding to raw RGBA. No native modules. The original bytes go to the decoder and nowhere
// else: everything downstream (QR, OCR) sees only re-built pixel buffers, so EXIF / XMP / ICC / comments
// and any other metadata are dropped by construction (jpeg-js's `comments` / `exifBuffer` are ignored).
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs") as typeof import("pngjs");
const jpeg = require("jpeg-js") as typeof import("jpeg-js");

export type ImageType = "png" | "jpeg";
export interface Pixels { width: number; height: number; data: Uint8Array } // RGBA, alpha flattened onto white

export function sniff(b: Uint8Array): ImageType | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  return null; // WebP, GIF, HEIC, PDF, SVG, text, ...: unsupported
}

const u16 = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;

/** Width/height from the header only; null if the header is malformed. */
export function headerSize(b: Uint8Array, t: ImageType): { width: number; height: number } | null {
  if (t === "png") {
    // The first chunk must be IHDR (length 13).
    if (b.length < 24 || u32(b, 8) !== 13 || b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null;
    const width = u32(b, 16), height = u32(b, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG: walk the marker segments up to the first SOFn (APPn segments, e.g. an EXIF thumbnail, are skipped whole).
  let o = 2;
  for (let guard = 0; guard < 10_000 && o + 4 <= b.length; guard++) {
    if (b[o] !== 0xff) return null;
    let marker = b[o + 1]!;
    while (marker === 0xff && o + 2 < b.length) { o++; marker = b[o + 1]!; } // fill bytes
    o += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no length
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS before any frame header
    if (o + 2 > b.length) return null;
    const len = u16(b, o);
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (o + 7 > b.length) return null;
      const height = u16(b, o + 3), width = u16(b, o + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    o += len;
  }
  return null;
}

/** Decode to RGBA. Throws on any decoder error (the caller maps it to DOC_UNREADABLE). */
export function decodePixels(b: Uint8Array, t: ImageType, expect: { width: number; height: number }, maxPixels: number): Pixels {
  let px: Pixels;
  if (t === "png") {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    const png = PNG.sync.read(buf, { checkCRC: true });
    px = { width: png.width, height: png.height, data: png.data };
  } else {
    const img = jpeg.decode(b, {
      useTArray: true, formatAsRGBA: true, tolerantDecoding: false,
      maxResolutionInMP: Math.max(1, Math.ceil(maxPixels / 1_000_000)), maxMemoryUsageInMB: 512,
    });
    px = { width: img.width, height: img.height, data: img.data };
  }
  if (px.width !== expect.width || px.height !== expect.height || px.data.length !== px.width * px.height * 4) {
    px.data.fill(0);
    throw new Error("decoded size does not match header");
  }
  // Flatten alpha onto white (a QR with a transparent background would otherwise read as all-black).
  const d = px.data;
  for (let i = 3; i < d.length; i += 4) {
    const a = d[i]!;
    if (a === 255) continue;
    const k = 255 - a;
    d[i - 3] = ((d[i - 3]! * a + 255 * k) / 255) | 0;
    d[i - 2] = ((d[i - 2]! * a + 255 * k) / 255) | 0;
    d[i - 1] = ((d[i - 1]! * a + 255 * k) / 255) | 0;
    d[i] = 255;
  }
  return px;
}

/** 8-bit luma (BT.601). */
export function toGray(px: Pixels): Uint8Array {
  const n = px.width * px.height;
  const g = new Uint8Array(n);
  const d = px.data;
  for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (d[j]! * 299 + d[j + 1]! * 587 + d[j + 2]! * 114 + 500) / 1000;
  return g;
}
