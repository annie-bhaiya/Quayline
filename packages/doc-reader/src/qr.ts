// QR detection with paulmillr's `qr` (pure JS, zero dependencies, decodes from RGBA pixels).
// decodeQRBatch finds EVERY symbol in the image, so two different QRs can be refused instead of one being
// picked silently, and it runs cooperatively (async), so the reader's timeout can still fire.
import { decodeQRBatch } from "qr/decode.js";
import type { Pixels } from "./image.ts";

export type QrScan = { kind: "none" } | { kind: "one"; text: string } | { kind: "several" };

export async function scanQr(px: Pixels, budgetMs: number): Promise<QrScan> {
  const results = await decodeQRBatch([{ width: px.width, height: px.height, data: px.data }], {
    format: "RGBA",
    maxSize: { width: px.width, height: px.height },
    effort: 4,                                      // still image, not a camera frame: allow a few retries
    timeLimit: Math.max(50, Math.min(1500, budgetMs)),
  });
  const texts = new Set<string>();
  for (const r of results[0] ?? []) if (typeof r === "string") texts.add(r);
  if (texts.size === 0) return { kind: "none" };
  if (texts.size > 1) return { kind: "several" };
  return { kind: "one", text: [...texts][0]! };
}
