// The OCR engine selector (src/ocr.ts): QUAYLINE_OCR_ENGINE picks the engine, paddle when unset or empty. An explicit
// choice that cannot run is refused with DOC_UNREADABLE and one fixed stderr line, never a fallback to another engine;
// only the unset default falls back (paddle -> tesseract), with one fixed stderr line saying so and why.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ocrEngineName, ocrEngineStatus, readDocument, shutdown } from "../src/index.ts";
import { DEFAULT_OCR_ENGINE, FALLBACK_OCR_ENGINE, OCR_ENGINES } from "../src/ocr.ts";
import { A, CFG } from "./fixtures/data.ts";
import { paddleSkipReason, requirePaddleModels } from "./paddleReady.ts";
/** A Node build without built-in TypeScript (Ubuntu / Debian nodejs) runs the .ts child through tsx; workers inherit it. */
const TS_ARGS = (process.features as { typescript?: unknown }).typescript ? [] : ["--import", "tsx"];

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINES_DIR = join(HERE, "..", "src", "engines");
const fixture = (f: string) => new Uint8Array(readFileSync(join(HERE, "fixtures", f)));
const SLOW = { timeout: 60_000 };
const saved = process.env.QUAYLINE_OCR_ENGINE;
const setEngine = (v: string | undefined) => { if (v === undefined) delete process.env.QUAYLINE_OCR_ENGINE; else process.env.QUAYLINE_OCR_ENGINE = v; };

beforeAll(() => shutdown());
afterEach(async () => { await shutdown(); setEngine(saved); });
afterAll(() => shutdown());

describe("OCR engine selection", () => {
  it("ocrEngineName: default paddle (before any load); trimmed, lower-cased; anything not a plain name is 'invalid'", () => {
    expect(DEFAULT_OCR_ENGINE).toBe("paddle");
    expect(FALLBACK_OCR_ENGINE).toBe("tesseract");
    setEngine(undefined); expect(ocrEngineName()).toBe("paddle");
    setEngine(""); expect(ocrEngineName()).toBe("paddle");
    setEngine("  "); expect(ocrEngineName()).toBe("paddle");
    setEngine("Tesseract"); expect(ocrEngineName()).toBe("tesseract");
    setEngine(" Paddle "); expect(ocrEngineName()).toBe("paddle");
    setEngine("vision"); expect(ocrEngineName()).toBe("vision");
    setEngine("../../etc/passwd"); expect(ocrEngineName()).toBe("invalid");
    setEngine("x".repeat(40)); expect(ocrEngineName()).toBe("invalid");
  });

  it("every engine module present implements the contract and exports its own name", async () => {
    const files = readdirSync(ENGINES_DIR).filter((f) => f.endsWith(".ts")).map((f) => f.replace(/\.ts$/, ""));
    expect(files).toContain("tesseract");
    for (const f of files) {
      expect(OCR_ENGINES as readonly string[]).toContain(f); // no stray module the selector could be pointed at
      const m = (await import(pathToFileURL(join(ENGINES_DIR, `${f}.ts`)).href)) as Record<string, unknown>;
      expect(m.name).toBe(f);
      for (const fn of ["available", "recognizeGray", "shutdown"]) expect(typeof m[fn]).toBe("function");
    }
  });

  it("unknown engine: OCR reads refuse DOC_UNREADABLE with one stderr line (no fallback); QR reads are unaffected", SLOW, async () => {
    setEngine("nonsense");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
      expect(await readDocument(fixture("invoice_fiat.png"), CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
      expect(await readDocument(fixture("qr_native.png"), CFG)).toMatchObject({ ok: true, fields: { kind: "qr", to: A } });
      expect(err).toHaveBeenCalledTimes(1);
      const line = String(err.mock.calls[0]![0]);
      expect(line).toMatch(/^\[doc-reader\] OCR engine "nonsense" unavailable: unknown engine name .*DOC_UNREADABLE \(no fallback\)\.\n$/);
      for (const s of [A, "Acme", "USDC", "INV-2026"]) expect(line).not.toContain(s); // configuration only, never the document
    } finally {
      err.mockRestore();
    }
    expect(await ocrEngineStatus()).toEqual({ engine: "nonsense", ok: false, reason: expect.stringContaining("unknown engine name") });
  });

  it("a value that is not a plain name is reported as 'invalid', never echoed", SLOW, async () => {
    setEngine("$(rm -rf /)\u001b[31m");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
      expect(String(err.mock.calls[0]![0])).toContain('OCR engine "invalid" unavailable');
      expect(String(err.mock.calls[0]![0])).not.toContain("rm -rf");
    } finally {
      err.mockRestore();
    }
  });

  it.skipIf(existsSync(join(ENGINES_DIR, "vision.ts")))("a listed engine whose module is missing refuses (vision before its module exists)", SLOW, async () => {
    setEngine("vision");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
      expect(String(err.mock.calls[0]![0])).toContain('OCR engine "vision" unavailable: engine module missing');
    } finally {
      err.mockRestore();
    }
  });

  it("switching QUAYLINE_OCR_ENGINE between reads shuts the old engine down and uses the new one", SLOW, async () => {
    setEngine("nonsense");
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
    } finally {
      err.mockRestore();
    }
    setEngine("tesseract");
    expect(await ocrEngineStatus()).toEqual({ engine: "tesseract", ok: true });
    expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: true, fields: { to: A, amountBase: "5000000" } });
  });
});

describe.skipIf(paddleSkipReason() !== null)("the default engine is paddle", () => {
  beforeAll(() => requirePaddleModels()); // committed with the repo: missing = broken checkout, a failure

  for (const unset of [undefined, ""] as const) {
    it(`QUAYLINE_OCR_ENGINE ${unset === undefined ? "unset" : "empty"}: paddle loads and reads, nothing on stderr`, SLOW, async () => {
      setEngine(unset);
      const err = vi.spyOn(process.stderr, "write");
      try {
        expect(ocrEngineName()).toBe("paddle");
        expect(await ocrEngineStatus()).toEqual({ engine: "paddle", ok: true });
        expect(await readDocument(fixture("invoice_clean.png"), CFG)).toMatchObject({ ok: true, fields: { kind: "image", to: A, token: "USDC", amountBase: "5000000" } });
        expect(ocrEngineName()).toBe("paddle");
        expect(err).not.toHaveBeenCalled();
      } finally {
        err.mockRestore();
      }
    });
  }
});

// paddle made unavailable for real: in a child process under test/noOnnx.cjs, onnxruntime-node's native binding fails
// to load inside the paddle worker, as on a platform without an onnxruntime binary (Intel macOS).
describe("paddle unavailable (no onnxruntime binary)", () => {
  const runChild = (engine: string | undefined) => {
    const env = { ...process.env };
    if (engine === undefined) delete env.QUAYLINE_OCR_ENGINE; else env.QUAYLINE_OCR_ENGINE = engine;
    const r = spawnSync(process.execPath, ["--no-warnings", ...TS_ARGS, "--require", join(HERE, "noOnnx.cjs"), join(HERE, "fallback-child.ts")], {
      encoding: "utf8", timeout: 80_000, env,
    });
    const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    return { status: r.status, stderr: r.stderr, out: line ? JSON.parse(line.slice(7)) : null };
  };

  it("unset: falls back to tesseract, reads, and says so in ONE fixed stderr line; name and status report tesseract", { timeout: 90_000 }, () => {
    const { status, stderr, out } = runChild(undefined);
    expect(status).toBe(0);
    expect(stderr).toBe('[doc-reader] default OCR engine "paddle" unavailable: onnxruntime-node failed to load. Using "tesseract" instead ' +
      "(QUAYLINE_OCR_ENGINE unset; an explicit QUAYLINE_OCR_ENGINE never falls back).\n");
    for (const s of [A, A.toLowerCase(), "Acme", "USDC", "INV-2026"]) expect(stderr).not.toContain(s); // configuration only
    expect(out).toEqual({
      before: "paddle",           // nothing loaded yet: the configured default
      after: "tesseract",         // the engine actually in use after the fallback
      status: { engine: "tesseract", ok: true },
      ocr: { ok: true, isA: true, amountOk: true },
      qrOk: true,
    });
  });

  it("explicit QUAYLINE_OCR_ENGINE=paddle: no fallback, OCR reads refuse DOC_UNREADABLE with one stderr line; QR still reads", { timeout: 90_000 }, () => {
    const { status, stderr, out } = runChild("paddle");
    expect(status).toBe(0);
    expect(stderr).toBe('[doc-reader] OCR engine "paddle" unavailable: onnxruntime-node failed to load. OCR reads refuse DOC_UNREADABLE (no fallback).\n');
    expect(out).toEqual({
      before: "paddle", after: "paddle",
      status: { engine: "paddle", ok: false, reason: "onnxruntime-node failed to load" },
      ocr: { ok: false, code: "DOC_UNREADABLE" },
      qrOk: true,
    });
  });

  it("explicit QUAYLINE_OCR_ENGINE=tesseract is unaffected (no stderr)", { timeout: 90_000 }, () => {
    const { status, stderr, out } = runChild("tesseract");
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(out).toMatchObject({ before: "tesseract", after: "tesseract", status: { engine: "tesseract", ok: true }, ocr: { ok: true, isA: true } });
  });
});
