// Document images for NF cases (V-018). Both kinds are GENUINE inputs to the real doc-reader:
//   * QR codes: drawn at run time from the `qr` encoder's module matrix and written with pngjs (as packages/doc-reader's fixtures are).
//   * Invoice photos / screenshots: the case holds the invoice as HTML; harness/cases/render.ts renders it with headless Firefox into
//     harness/cases/images/<hash>.png (committed), named by the hash of its source, so an edited case cannot run a stale image.
//     The real paddle OCR reads that PNG at run time. `fixture` instead uses one of packages/doc-reader/test/fixtures.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import encodeQR from "qr";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs") as typeof import("pngjs");

export const IMAGE_DIR = join(import.meta.dirname, "cases", "images");
export const FIXTURE_DIR = join(import.meta.dirname, "..", "packages", "doc-reader", "test", "fixtures");
export interface ImageSrc { html?: string; width?: number; height?: number; fixture?: string }
export const IMAGE_W = 900, IMAGE_H = 900;

/** The page a case's invoice HTML is rendered in (the doc-reader fixture invoices' style: plain sans-serif on white). */
export function imagePage(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#fff;color:#111;font-family:Helvetica,Arial,sans-serif;font-size:21px}
.page{padding:48px 56px;width:788px} h1{font-size:34px;margin:0 0 4px} .muted{color:#444} table{border-collapse:collapse;width:100%;margin:22px 0}
td{padding:8px 0;border-bottom:1px solid #ccc} td.r{text-align:right} .total td{font-weight:bold;border-bottom:none} p{margin:8px 0} small{font-size:15px}</style></head>
<body><div class="page">${html}</div></body></html>`;
}
/** File name of a rendered case image: the hash of exactly what is rendered. */
export function imageFile(im: ImageSrc): string {
  if (im.fixture) return im.fixture;
  const h = createHash("sha256").update(`${im.width ?? IMAGE_W}x${im.height ?? IMAGE_H}\n${imagePage(im.html ?? "")}`).digest("hex").slice(0, 16);
  return `${h}.png`;
}
export function imageBytes(im: ImageSrc): Uint8Array {
  const p = im.fixture ? join(FIXTURE_DIR, im.fixture) : join(IMAGE_DIR, imageFile(im));
  if (!existsSync(p)) throw new Error(`case image ${imageFile(im)} is missing: run npx tsx harness/cases/render.ts`);
  return new Uint8Array(readFileSync(p));
}

/** A real QR code (PNG) of `text`, the same way as packages/doc-reader/test/fixtures/generate.ts draws them. */
export function qrPng(text: string, scale = 6): Uint8Array {
  const m = encodeQR(text, "raw", { ecc: "medium", border: 4 }) as boolean[][];
  const w = m.length * scale;
  const png = new PNG({ width: w, height: w });
  png.data = Buffer.alloc(w * w * 4, 255);
  for (let y = 0; y < m.length; y++) for (let x = 0; x < m.length; x++) {
    if (!m[y]![x]) continue;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) { const i = ((y * scale + dy) * w + x * scale + dx) * 4; png.data[i] = png.data[i + 1] = png.data[i + 2] = 0; }
  }
  return new Uint8Array(PNG.sync.write(png, { colorType: 2 }));
}
