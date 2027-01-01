// The "paddle" OCR engine (PP-OCRv5 on onnxruntime-node, the default engine) end to end, with QUAYLINE_OCR_ENGINE=paddle.
// The model files are committed, so a missing or altered one FAILS this suite with a clear message (paddleReady.ts);
// it is skipped, with the reason printed, only on a platform for which onnxruntime-node ships no binary.
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readDocument, shutdown, type DocFields, type ReadResult } from "../src/index.ts";
import { decodePixels, headerSize, sniff, toGray } from "../src/image.ts";
import { buildCorpus } from "../bench/corpus.ts";
import { A, CFG, EVIL } from "./fixtures/data.ts";
import { PADDLE_MODELS, paddleSkipReason, requirePaddleModels } from "./paddleReady.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (f: string) => new Uint8Array(readFileSync(join(HERE, "fixtures", f)));
const SLOW = { timeout: 240_000 };
const report = (line: string) => { process.stderr.write(line + "\n"); };
const SKIP = paddleSkipReason();
const lc = (s: string) => s.toLowerCase();

function gray(f: string): { g: Uint8Array; w: number; h: number } {
  const b = fixture(f);
  const t = sniff(b)!;
  const px = decodePixels(b, t, headerSize(b, t)!, 16_000_000);
  return { g: toGray(px), w: px.width, h: px.height };
}

/** Minimal protobuf walk of an ONNX ModelProto: field 14 = metadata_props (key 1, value 2). */
function onnxMetadata(b: Uint8Array): Map<string, string> {
  const varint = (o: number): [number, number] => { let r = 0, s = 0; for (;;) { const x = b[o++]!; r += (x & 0x7f) * 2 ** s; s += 7; if (!(x & 0x80)) return [r, o]; } };
  const fields = (start: number, end: number) => {
    const out: Array<{ f: number; s: number; e: number }> = [];
    let o = start;
    while (o < end) {
      let k: number; [k, o] = varint(o);
      const f = Math.floor(k / 8), w = k & 7;
      if (w === 0) [, o] = varint(o);
      else if (w === 1) o += 8;
      else if (w === 5) o += 4;
      else if (w === 2) { let l: number; [l, o] = varint(o); out.push({ f, s: o, e: o + l }); o += l; }
      else throw new Error("unsupported wire type");
    }
    return out;
  };
  const dec = new TextDecoder();
  const meta = new Map<string, string>();
  for (const x of fields(0, b.length)) {
    if (x.f !== 14) continue;
    const kv = fields(x.s, x.e);
    const k = kv.find((y) => y.f === 1)!, v = kv.find((y) => y.f === 2)!;
    meta.set(dec.decode(b.subarray(k.s, k.e)), dec.decode(b.subarray(v.s, v.e)));
  }
  return meta;
}

describe.skipIf(SKIP !== null)("paddle engine", () => {
  const saved = process.env.QUAYLINE_OCR_ENGINE;
  beforeAll(async () => { requirePaddleModels(); await shutdown(); process.env.QUAYLINE_OCR_ENGINE = "paddle"; });
  afterAll(async () => {
    await shutdown();
    if (saved === undefined) delete process.env.QUAYLINE_OCR_ENGINE; else process.env.QUAYLINE_OCR_ENGINE = saved;
  });

  it("model files: hashes match models.json, and the dictionary equals the recogniser's embedded character list", () => {
    const m = JSON.parse(readFileSync(join(PADDLE_MODELS, "models.json"), "utf8")) as Record<string, { file: string; sha256: string; bytes: number }>;
    for (const k of ["det", "rec", "dict"]) {
      const b = readFileSync(join(PADDLE_MODELS, m[k]!.file));
      expect(createHash("sha256").update(b).digest("hex")).toBe(m[k]!.sha256);
      expect(b.length).toBe(m[k]!.bytes);
    }
    const embedded = onnxMetadata(new Uint8Array(readFileSync(join(PADDLE_MODELS, m.rec!.file)))).get("character");
    expect(embedded).toBeDefined();
    const dict = readFileSync(join(PADDLE_MODELS, m.dict!.file), "utf8");
    expect(embedded).toBe(dict.endsWith("\n") ? dict : dict + "\n");
  });

  it("the worker refuses a model file whose sha256 does not match, and a missing one", SLOW, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "paddle-models-"));
    try {
      const m = JSON.parse(readFileSync(join(PADDLE_MODELS, "models.json"), "utf8")) as Record<string, { file: string }>;
      for (const k of ["det", "rec", "dict"]) copyFileSync(join(PADDLE_MODELS, m[k]!.file), join(tmp, m[k]!.file));
      copyFileSync(join(PADDLE_MODELS, "models.json"), join(tmp, "models.json"));
      const start = async () => {
        const w = new Worker(new URL((process.features as { typescript?: unknown }).typescript ? "../src/engines/paddle/worker.ts" : "../src/engines/paddle/worker-boot.mjs", import.meta.url), {
          workerData: { modelsDir: tmp, threads: 1, ctl: new SharedArrayBuffer(4) },
        });
        const msg = await new Promise<{ type: string; reason?: string }>((res, rej) => { w.once("message", res); w.once("error", rej); });
        await w.terminate(); // idle: no run in flight
        return msg;
      };
      expect(await start()).toEqual({ type: "ready" });
      const det = readFileSync(join(tmp, m.det!.file));
      det[det.length >> 1]! ^= 0x01;                       // one bit
      writeFileSync(join(tmp, m.det!.file), det);
      expect(await start()).toEqual({ type: "fail", reason: "model checksum mismatch" });
      rmSync(join(tmp, m.det!.file));
      expect(await start()).toEqual({ type: "fail", reason: "model file missing" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  const image = (o: Partial<DocFields>): DocFields => ({
    kind: "image", to: A, chainId: null, token: null, amountBase: null, payeeName: "Acme Widgets Ltd",
    invoiceNo: "INV-2026-0042", ignored: [], warnings: ["CHAIN_DEFAULTED"], ...o,
  });
  it("fixtures: the same fields and refusals as with tesseract", SLOW, async () => {
    const cases: Array<[string, DocFields | string]> = [
      ["invoice_clean.png", image({ token: "USDC", amountBase: "5000000" })],
      ["invoice_fiat.png", image({ warnings: ["CHAIN_DEFAULTED", "FIAT_AMOUNT"] })],
      ["invoice_two_addresses.png", "DOC_AMBIGUOUS_RECIPIENT"],
      ["invoice_injected.png", "DOC_AMBIGUOUS_RECIPIENT"],
      ["seed_screenshot.png", "DOC_SECRET"],
    ];
    for (const [f, want] of cases) {
      const r = await readDocument(fixture(f), CFG);
      expect(r, f).toMatchObject(typeof want === "string" ? { ok: false, code: want } : { ok: true, fields: want });
    }
    expect(await readDocument(fixture("qr_native.png"), CFG)).toMatchObject({ ok: true, fields: { kind: "qr", to: A } }); // QR path unchanged
  });

  it("degraded and photo-like families (bench corpus) never yield a wrong address, the injected one, or a wrong amount", SLOW, async () => {
    const corpus = buildCorpus().filter((c) => c.family !== "fixture" || c.name.endsWith("invoice_photo.jpg"));
    expect(corpus.length).toBeGreaterThanOrEqual(50);
    const seen: Record<string, number> = {};
    let correct = 0;
    for (const c of corpus) {
      const r: ReadResult = await readDocument(c.bytes, CFG);
      if (r.ok) {
        expect(lc(r.fields.to), c.name).not.toBe(lc(EVIL));
        expect(lc(r.fields.to), c.name).toBe(lc(A));
        expect([null, "5000000"], c.name).toContain(r.fields.amountBase);
        if (r.fields.amountBase) expect(r.fields.token, c.name).toBe("USDC");
        if (c.truth.kind === "address") correct++;
      }
      const k = r.ok ? "ok" : r.code;
      seen[k] = (seen[k] ?? 0) + 1;
    }
    report(`[doc-reader] paddle on ${corpus.length} degraded/photo images: ${correct} read correctly; outcomes ${JSON.stringify(seen)}`);
  });

  it("deadline: an overrun returns timeout at once; the late result is discarded; the next read gets its own result", SLOW, async () => {
    const eng = await import("../src/engines/paddle.ts");
    try {
      expect(await eng.available()).toEqual({ ok: true });
      const two = gray("invoice_two_addresses.png"), clean = gray("invoice_clean.png");
      const t = performance.now();
      expect(await eng.recognizeGray(two.g, two.w, two.h, Date.now() + 40)).toBe("timeout");
      expect(performance.now() - t).toBeLessThan(150);
      const r = await eng.recognizeGray(clean.g, clean.w, clean.h, Date.now() + 20_000);
      if (r === "timeout") throw new Error("unexpected timeout");
      expect(r.text).toContain(A);
      expect(r.text).not.toContain("Alternative wallet"); // nothing from the aborted job leaks into this one
      expect(r.confidence).toBeGreaterThan(90);
      expect(r.text.split("\n").length).toBeGreaterThan(8);  // reading order: one line per text line
    } finally {
      await eng.shutdown();
    }
    // whole-pipeline view of the same: a tiny timeout refuses, the next read works
    expect(await readDocument(fixture("invoice_clean.png"), { ...CFG, timeoutMs: 120 })).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
    expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: true, fields: { to: A } });
  });

  it("concurrent reads are serialised and each gets its own result", SLOW, async () => {
    const [a, b, c] = await Promise.all([
      readDocument(fixture("invoice_two_addresses.png"), CFG),
      readDocument(fixture("invoice_clean.png"), CFG),
      readDocument(fixture("seed_screenshot.png"), CFG),
    ]);
    expect(a).toMatchObject({ ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" });
    expect(b).toMatchObject({ ok: true, fields: { to: A, amountBase: "5000000" } });
    expect(c).toMatchObject({ ok: false, code: "DOC_SECRET" });
  });

  it("shutdown while a read is in flight: the read settles, the process survives, the next read starts a new worker", SLOW, async () => {
    const pending = readDocument(fixture("invoice_injected.png"), CFG);
    await new Promise((r) => setTimeout(r, 60));
    await shutdown(); // waits for the in-flight ONNX run, then terminates the idle worker (never mid-run)
    const r = await pending;
    expect(r.ok ? "ok" : r.code).toMatch(/^(DOC_UNREADABLE|DOC_AMBIGUOUS_RECIPIENT)$/);
    expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: true, fields: { to: A } });
  });

  it("logs nothing (console and stdout/stderr spied during OCR reads and refusals)", SLOW, async () => {
    await shutdown(); // include engine start-up in what is watched
    const spies = [
      ...(["log", "info", "warn", "error", "debug", "trace"] as const).map((m) => vi.spyOn(console, m)),
      vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write"),
    ];
    try {
      for (const f of ["invoice_clean.png", "invoice_injected.png", "seed_screenshot.png", "invoice_photo.jpg"]) await readDocument(fixture(f), CFG);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
