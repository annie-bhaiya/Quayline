// @quayline/doc-reader: a local, network-less reader. Image bytes (or a pasted payment-request string) in, typed
// payment fields out. No language model; OCR is a local engine chosen by QUAYLINE_OCR_ENGINE (src/ocr.ts; paddle by
// default). Everything returned is UNTRUSTED; the reader is strict, deterministic, refuses by a fixed code rather
// than guessing, and never returns or logs document text (its only output is one configuration line on stderr when
// the selected OCR engine cannot run, or when the default falls back to tesseract).
import { createHash } from "node:crypto";
import type { ReaderConfig, ReadResult, ReaderToken, RefuseCode } from "./types.ts";
import { decodePixels, headerSize, sniff, toGray, type Pixels } from "./image.ts";
import { scanQr } from "./qr.ts";
import { ocrEngineName, ocrEngineStatus, recognizeGray, shutdown } from "./ocr.ts";
import { extractFromOcr } from "./extract.ts";
import { parsePaymentText, writePaymentRequest as write } from "./paymentRequest.ts";

export * from "./types.ts";
export { shutdown, ocrEngineName, ocrEngineStatus };

export const DEFAULT_MAX_BYTES = 3_000_000;
export const DEFAULT_MAX_PIXELS = 16_000_000;
export const DEFAULT_TIMEOUT_MS = 20_000;

const pos = (v: number | undefined, d: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const refuse = (sha: string | null, code: RefuseCode): ReadResult => ({ ok: false, sha256: sha, code });
const TIMEOUT = Symbol("timeout");

/** Whole pipeline: sniff -> cap -> decode pixels -> QR -> (no QR) OCR -> secret scan -> extract. Never throws; never touches the network. */
export async function readDocument(bytes: Uint8Array, cfg: ReaderConfig): Promise<ReadResult> {
  let sha: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (!(bytes instanceof Uint8Array)) return refuse(null, "DOC_UNREADABLE");
    sha = sha256(bytes);
    const timeoutMs = pos(cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const run = pipeline(bytes, cfg, sha, deadline);
    const out = await Promise.race([run, new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), timeoutMs); })]);
    if (out === TIMEOUT) {
      // The pipeline finishes (and zero-fills its buffers) in the background. An OCR job enforces the same
      // deadline itself and kills the worker it overran; we do NOT kill it here, because by now the worker
      // may already belong to the next call.
      run.catch(() => {});
      return refuse(sha, "DOC_UNREADABLE");
    }
    return out;
  } catch {
    return refuse(sha, "DOC_UNREADABLE");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function pipeline(bytes: Uint8Array, cfg: ReaderConfig, sha: string, deadline: number): Promise<ReadResult> {
  const type = sniff(bytes);
  if (!type) return refuse(sha, "DOC_UNSUPPORTED_TYPE");
  if (bytes.length > pos(cfg.maxBytes, DEFAULT_MAX_BYTES)) return refuse(sha, "DOC_TOO_LARGE");
  const dims = headerSize(bytes, type);
  if (!dims) return refuse(sha, "DOC_UNREADABLE");
  const maxPixels = pos(cfg.maxPixels, DEFAULT_MAX_PIXELS);
  if (dims.width * dims.height > maxPixels) return refuse(sha, "DOC_TOO_LARGE"); // before any decoding

  let px: Pixels;
  try { px = decodePixels(bytes, type, dims, maxPixels); } catch { return refuse(sha, "DOC_UNREADABLE"); }
  let gray: Uint8Array | null = null;
  let scaled: Uint8Array | null = null;
  try {
    const qr = await scanQr(px, deadline - Date.now());
    if (qr.kind === "several") return refuse(sha, "DOC_AMBIGUOUS_RECIPIENT");
    if (qr.kind === "one") {
      // A QR wins over printed text (it has error correction); OCR is not run.
      const r = parsePaymentText(qr.text, cfg);
      return r.ok ? { ok: true, sha256: sha, fields: r.fields } : refuse(sha, r.code);
    }
    gray = toGray(px);
    px.data.fill(0);
    const prepared = prepareForOcr(gray, px.width, px.height);
    scaled = prepared.data;
    const ocr = await recognizeGray(prepared.data, prepared.width, prepared.height, deadline);
    if (ocr === "timeout") return refuse(sha, "DOC_UNREADABLE");
    const r = extractFromOcr(ocr, cfg);
    ocr.text = "";            // drop the OCR text (JS strings cannot be zeroed; the reference is released)
    return r.ok ? { ok: true, sha256: sha, fields: r.fields } : refuse(sha, r.code);
  } finally {
    px.data.fill(0);
    gray?.fill(0);
    scaled?.fill(0);
  }
}

/**
 * Memory guard before OCR: images above 12 MP are halved (2x2 box filter) so a 16 MP photo stays inside the time
 * and memory budget. Everything else reaches the OCR engine at native resolution; each engine resizes for itself
 * (tesseract upscales narrow images, paddle sizes its detector input; see src/engines/).
 */
function prepareForOcr(g: Uint8Array, w: number, h: number): { data: Uint8Array; width: number; height: number } {
  if (w * h > 12_000_000) return downscale2x(g, w, h);
  return { data: g, width: w, height: h };
}

function downscale2x(g: Uint8Array, w: number, h: number) {
  const W = w >> 1, H = h >> 1;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = 2 * y * w + 2 * x;
    out[y * W + x] = (g[i]! + g[i + 1]! + g[i + w]! + g[i + w + 1]! + 2) >> 2;
  }
  return { data: out, width: W, height: H };
}

/** The strict parser on its own, for a payment-request string the user pasted (same rules as a decoded QR). `sha256` is of the UTF-8 string. */
export function readPaymentRequest(text: string, cfg: ReaderConfig): ReadResult {
  let sha: string | null = null;
  try {
    if (typeof text !== "string") return refuse(null, "QR_FORMAT_UNSUPPORTED");
    sha = createHash("sha256").update(text, "utf8").digest("hex");
    const r = parsePaymentText(text, cfg);
    return r.ok ? { ok: true, sha256: sha, fields: r.fields } : refuse(sha, r.code);
  } catch {
    return refuse(sha, "QR_FORMAT_UNSUPPORTED");
  }
}

/** Writer for tests and for a future "receive" feature: always emits the chain id and plain digits. */
export function writePaymentRequest(p: { to: string; chainId: number; token?: ReaderToken; amountBase?: string }): string {
  return write(p);
}
