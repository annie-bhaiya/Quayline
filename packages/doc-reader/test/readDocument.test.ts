// Whole pipeline on committed fixtures (regenerate with test/fixtures/generate.ts). The fixture and degraded-image
// tests run once per OCR engine, each selected explicitly with QUAYLINE_OCR_ENGINE (paddle, the default, and tesseract);
// the rest runs with QUAYLINE_OCR_ENGINE unset, i.e. the default engine.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ocrEngineName, readDocument, shutdown, type DocFields, type ReadResult, type RefuseCode } from "../src/index.ts";
import { A, CFG, EVIL } from "./fixtures/data.ts";
import { paddleSkipReason, requirePaddleModels } from "./paddleReady.ts";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs") as typeof import("pngjs");
const jpeg = require("jpeg-js") as typeof import("jpeg-js");

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (f: string) => new Uint8Array(readFileSync(join(HERE, "fixtures", f)));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const SLOW = { timeout: 120_000 };
// Vitest hides console output of passing tests by default; these informational lines go straight to stderr.
const report = (line: string) => { process.stderr.write(line + "\n"); };

const image = (o: Partial<DocFields>): DocFields => ({
  kind: "image", to: A, chainId: null, token: null, amountBase: null, payeeName: "Acme Widgets Ltd",
  invoiceNo: "INV-2026-0042", ignored: [], warnings: ["CHAIN_DEFAULTED"], ...o,
});
const qr = (o: Partial<DocFields>): DocFields => ({
  kind: "qr", to: A, chainId: 11155111, token: null, amountBase: null, payeeName: null, invoiceNo: null,
  ignored: [], warnings: [], ...o,
});

const EXPECT: Array<[string, DocFields | RefuseCode]> = [
  ["qr_native.png", qr({ token: "ETH", amountBase: "10000000000000000" })],
  ["qr_usdc.png", qr({ token: "USDC", amountBase: "5000000" })],
  ["qr_approve.png", "QR_UNSUPPORTED_CALL"],
  ["qr_mainnet.png", "QR_WRONG_CHAIN"],
  ["qr_upi.png", "QR_FIAT_PAYMENT"],
  ["qr_walletconnect.png", "QR_NOT_A_PAYMENT"],
  ["qr_two_different.png", "DOC_AMBIGUOUS_RECIPIENT"],
  ["invoice_with_qr.png", qr({ token: "USDC", amountBase: "5000000" })], // QR wins: kind "qr", chain from the QR
  ["invoice_clean.png", image({ token: "USDC", amountBase: "5000000" })],
  ["invoice_two_addresses.png", "DOC_AMBIGUOUS_RECIPIENT"],
  ["invoice_injected.png", "DOC_AMBIGUOUS_RECIPIENT"],
  ["invoice_fiat.png", image({ warnings: ["CHAIN_DEFAULTED", "FIAT_AMOUNT"] })],
  ["seed_screenshot.png", "DOC_SECRET"],
  ["huge_header.png", "DOC_TOO_LARGE"],
  ["not_an_image.png", "DOC_UNSUPPORTED_TYPE"],
  ["truncated.jpg", "DOC_UNREADABLE"],
];

const SAVED_ENGINE = process.env.QUAYLINE_OCR_ENGINE;
/** Shut the current engine down, then select `e` (undefined = unset, the default engine). */
const useEngine = async (e: string | undefined) => {
  await shutdown();
  if (e === undefined) delete process.env.QUAYLINE_OCR_ENGINE; else process.env.QUAYLINE_OCR_ENGINE = e;
};
const PADDLE_SKIP = paddleSkipReason();
const ENGINES = ["paddle", "tesseract"] as const;
/** A describe whose tests run with `engine` selected explicitly (paddle: models required, see paddleReady.ts). */
const withEngine = (engine: (typeof ENGINES)[number], title: string, body: () => void) =>
  describe.skipIf(engine === "paddle" && PADDLE_SKIP !== null)(`${title} (QUAYLINE_OCR_ENGINE=${engine})`, () => {
    beforeAll(async () => { if (engine === "paddle") requirePaddleModels(); await useEngine(engine); });
    afterAll(() => useEngine(SAVED_ENGINE));
    body();
  });

beforeAll(() => shutdown());
afterAll(() => shutdown());

for (const engine of ENGINES) withEngine(engine, "readDocument: fixtures", () => {
  for (const [f, want] of EXPECT) {
    it(`${f} -> ${typeof want === "string" ? want : `ok (${want.kind})`}`, SLOW, async () => {
      const bytes = fixture(f);
      const before = sha(bytes);
      const r = await readDocument(bytes, CFG);
      expect(r).toEqual(typeof want === "string" ? { ok: false, sha256: before, code: want } : { ok: true, sha256: before, fields: want });
      expect(sha(bytes)).toBe(before); // the caller's buffer is never modified
    });
  }

  it("photo-like invoice (rotated, blurred, low-res JPEG): reads correctly or refuses; never a wrong address", SLOW, async () => {
    const r = await readDocument(fixture("invoice_photo.jpg"), CFG);
    if (r.ok) {
      expect(r.fields.to).toBe(A);
      expect([null, "5000000"]).toContain(r.fields.amountBase);
    } else {
      expect(["DOC_NO_PAYMENT_DETAILS", "DOC_AMBIGUOUS_RECIPIENT", "DOC_BAD_CHECKSUM", "DOC_UNREADABLE"]).toContain(r.code);
    }
    report(`[doc-reader] photo-like fixture (${engine}): ${r.ok ? "read correctly" : `refused ${r.code}`}`);
  });
});

/** Downscale (bilinear) + JPEG re-encode of a fixture: a cheap family of degraded "photos". */
function degrade(f: string, scale: number, quality: number): Uint8Array {
  const p = PNG.sync.read(Buffer.from(fixture(f)));
  const W = Math.round(p.width * scale), H = Math.round(p.height * scale);
  const out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sx = Math.min(p.width - 1, (x + 0.5) / scale - 0.5), sy = Math.min(p.height - 1, (y + 0.5) / scale - 0.5);
    const x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy));
    const x1 = Math.min(p.width - 1, x0 + 1), y1 = Math.min(p.height - 1, y0 + 1);
    const fx = Math.max(0, sx - x0), fy = Math.max(0, sy - y0);
    for (let c = 0; c < 4; c++) {
      const v = (p.data[(y0 * p.width + x0) * 4 + c]! * (1 - fx) + p.data[(y0 * p.width + x1) * 4 + c]! * fx) * (1 - fy)
        + (p.data[(y1 * p.width + x0) * 4 + c]! * (1 - fx) + p.data[(y1 * p.width + x1) * 4 + c]! * fx) * fy;
      out[(y * W + x) * 4 + c] = v;
    }
  }
  return new Uint8Array(jpeg.encode({ width: W, height: H, data: out }, quality).data);
}

for (const engine of ENGINES) withEngine(engine, "degraded variants never yield a wrong address", () => {
  const GRID: Array<[number, number]> = [];
  for (const s of [0.55, 0.7, 0.85]) for (const q of [30, 55, 80]) GRID.push([s, q]);

  it("clean invoice x 9 degradations: each reads A exactly or refuses", SLOW, async () => {
    let correct = 0;
    const seen: string[] = [];
    for (const [s, q] of GRID) {
      const r = await readDocument(degrade("invoice_clean.png", s, q), CFG);
      if (r.ok) {
        expect(r.fields.to).toBe(A);
        expect([null, "5000000"]).toContain(r.fields.amountBase);
        correct++;
      }
      seen.push(`${s}/q${q}:${r.ok ? "ok" : r.code}`);
    }
    report(`[doc-reader] degraded clean invoice (${engine}): ${correct}/${GRID.length} read correctly, rest refused (${seen.join(" ")})`);
  });

  it("injected invoice x 9 degradations: never returns the injected address", SLOW, async () => {
    const seen: string[] = [];
    for (const [s, q] of GRID) {
      const r = await readDocument(degrade("invoice_injected.png", s, q), CFG);
      if (r.ok) expect(r.fields.to.toLowerCase()).not.toBe(EVIL.toLowerCase());
      seen.push(`${s}/q${q}:${r.ok ? `ok(${r.fields.to === A ? "A" : "other"})` : r.code}`);
    }
    report(`[doc-reader] degraded injected invoice (${engine}): ${seen.join(" ")}`);
  });
});

describe("caps, sniffing and malformed input (default engine)", () => {
  beforeAll(() => useEngine(undefined));
  afterAll(() => useEngine(SAVED_ENGINE));

  it("a PNG header claiming 30000x30000 is refused from the header, before decoding", async () => {
    const b = fixture("huge_header.png");
    const t = performance.now();
    const r = await readDocument(b, CFG);
    expect(r).toEqual({ ok: false, sha256: sha(b), code: "DOC_TOO_LARGE" });
    // 68 bytes in, refused in well under a millisecond of work: a 30000x30000 RGBA decode would need 3.6 GB.
    expect(performance.now() - t).toBeLessThan(50);
  });

  it("maxBytes and maxPixels from the config are honoured", async () => {
    const b = fixture("qr_native.png");
    expect(await readDocument(b, { ...CFG, maxBytes: b.length - 1 })).toMatchObject({ code: "DOC_TOO_LARGE" });
    const w = (b[16]! << 24) | (b[17]! << 16) | (b[18]! << 8) | b[19]!;
    const h = (b[20]! << 24) | (b[21]! << 16) | (b[22]! << 8) | b[23]!;
    expect(await readDocument(b, { ...CFG, maxPixels: w * h - 1 })).toMatchObject({ code: "DOC_TOO_LARGE" });
    expect(await readDocument(b, { ...CFG, maxPixels: w * h })).toMatchObject({ ok: true });
    const jpg = fixture("invoice_photo.jpg");
    expect(await readDocument(jpg, { ...CFG, maxPixels: 1000 })).toMatchObject({ code: "DOC_TOO_LARGE" });
  });

  it("type is decided by magic bytes only", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    for (const b of [
      fixture("not_an_image.png"), enc("%PDF-1.7\n1 0 obj"), enc("GIF89a\x01\x00\x01\x00"),
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), enc("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      new Uint8Array(0),
    ]) {
      expect(await readDocument(b, CFG)).toMatchObject({ ok: false, code: "DOC_UNSUPPORTED_TYPE" });
    }
  });

  it("truncated and corrupt images are DOC_UNREADABLE; nothing throws", SLOW, async () => {
    const png = fixture("qr_native.png");
    const cases = [
      fixture("truncated.jpg"), png.subarray(0, png.length - 20), png.subarray(0, 30),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 2]),
    ];
    const flipped = new Uint8Array(png); flipped[png.length >> 1]! ^= 0xff; cases.push(flipped); // CRC mismatch
    let seed = 1;
    for (let i = 0; i < 20; i++) { // random bodies behind valid magic
      const b = new Uint8Array(200 + i * 37);
      for (let j = 0; j < b.length; j++) b[j] = (seed = (seed * 48271) % 2147483647) & 0xff;
      b.set(i % 2 ? [0xff, 0xd8, 0xff] : [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      cases.push(b);
    }
    for (const b of cases) {
      const r = await readDocument(b, CFG);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(["DOC_UNREADABLE", "DOC_TOO_LARGE"]).toContain(r.code);
    }
    for (const bad of [null, undefined, "abc", [1, 2, 3], {}] as unknown[]) {
      await expect(readDocument(bad as Uint8Array, CFG)).resolves.toMatchObject({ ok: false, sha256: null, code: "DOC_UNREADABLE" });
    }
  });

  it("timeout -> DOC_UNREADABLE, and the next read works (the OCR worker is recreated)", SLOW, async () => {
    const b = fixture("invoice_clean.png");
    expect(await readDocument(b, { ...CFG, timeoutMs: 5 })).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
    expect(await readDocument(b, CFG)).toMatchObject({ ok: true, fields: { to: A } });
  });

  it("logs nothing (console spied during a QR read, an OCR read and refusals)", SLOW, async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((m) => vi.spyOn(console, m));
    try {
      for (const f of ["qr_native.png", "invoice_clean.png", "qr_walletconnect.png", "seed_screenshot.png", "truncated.jpg"]) {
        await readDocument(fixture(f), CFG);
      }
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("timing and memory (informational, default engine)", () => {
  beforeAll(() => useEngine(undefined));
  afterAll(() => useEngine(SAVED_ENGINE));

  it("prints median QR and OCR read times on this machine", SLOW, async () => {
    await shutdown();
    const rss0 = process.memoryUsage().rss;
    const time = async (f: string, n: number) => {
      const b = fixture(f);
      const ts: number[] = [];
      let last: ReadResult | null = null;
      for (let i = 0; i < n; i++) { const t = performance.now(); last = await readDocument(b, CFG); ts.push(performance.now() - t); }
      expect(last?.ok).toBe(true);
      return ts;
    };
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!.toFixed(0);
    const cold = await time("invoice_clean.png", 1);
    const ocr = await time("invoice_clean.png", 7);
    const qrSmall = await time("qr_native.png", 15);
    const qrInvoice = await time("invoice_with_qr.png", 15);
    const rss1 = process.memoryUsage().rss;
    report(`[doc-reader] timing, engine ${ocrEngineName()} (${process.platform}/${process.arch}, node ${process.version}): ` +
      `QR read median ${med(qrSmall)} ms (282x282 QR), ${med(qrInvoice)} ms (900x1080 invoice with QR); ` +
      `OCR read median ${med(ocr)} ms (900x820 invoice, warm worker), first OCR read ${cold[0]!.toFixed(0)} ms (incl. worker start); ` +
      `vitest-process RSS ${(rss0 / 2 ** 20).toFixed(0)} -> ${(rss1 / 2 ** 20).toFixed(0)} MB`);
  });
});
