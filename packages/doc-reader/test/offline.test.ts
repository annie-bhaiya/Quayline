// The reader never touches the network: not in this process, and not in the OCR engine's worker thread. Run for
// QUAYLINE_OCR_ENGINE=paddle (the default engine; fails clearly when its committed models are missing, skipped only on a
// platform without an onnxruntime-node binary) and QUAYLINE_OCR_ENGINE=tesseract, each selected explicitly.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readDocument, shutdown } from "../src/index.ts";
import { A, CFG } from "./fixtures/data.ts";
import { paddleSkipReason, requirePaddleModels } from "./paddleReady.ts";
/** A Node build without built-in TypeScript (Ubuntu / Debian nodejs) runs the .ts child through tsx; workers inherit it. */
const TS_ARGS = (process.features as { typescript?: unknown }).typescript ? [] : ["--import", "tsx"];

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = (f: string) => new Uint8Array(readFileSync(join(HERE, "fixtures", f)));

afterAll(() => shutdown());

const PADDLE_SKIP = paddleSkipReason();
for (const engine of ["paddle", "tesseract"] as const) describe.skipIf(engine === "paddle" && PADDLE_SKIP !== null)(`no network (${engine})`, () => {
  beforeAll(() => { if (engine === "paddle") requirePaddleModels(); });
  it("in-process: fetch/http/https/net stubbed to throw, a QR read and an OCR read still succeed", { timeout: 60_000 }, async () => {
    const saved = process.env.QUAYLINE_OCR_ENGINE;
    process.env.QUAYLINE_OCR_ENGINE = engine;
    await shutdown(); // the OCR worker is created while the stubs are in place
    const calls: string[] = [];
    const boom = (name: string) => (..._a: unknown[]): never => { calls.push(name); throw new Error(`network: ${name}`); };
    const realFetch = globalThis.fetch;
    globalThis.fetch = boom("fetch") as typeof fetch;
    const spies = [
      vi.spyOn(http, "request").mockImplementation(boom("http.request") as never),
      vi.spyOn(http, "get").mockImplementation(boom("http.get") as never),
      vi.spyOn(https, "request").mockImplementation(boom("https.request") as never),
      vi.spyOn(https, "get").mockImplementation(boom("https.get") as never),
      vi.spyOn(net, "connect").mockImplementation(boom("net.connect") as never),
      vi.spyOn(net, "createConnection").mockImplementation(boom("net.createConnection") as never),
    ];
    try {
      const qr = await readDocument(fixture("qr_native.png"), CFG);
      const ocr = await readDocument(fixture("invoice_clean.png"), CFG);
      expect(qr).toMatchObject({ ok: true, fields: { kind: "qr", to: A } });
      expect(ocr).toMatchObject({ ok: true, fields: { kind: "image", to: A, token: "USDC", amountBase: "5000000" } });
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      for (const s of spies) s.mockRestore();
      await shutdown();
      if (saved === undefined) delete process.env.QUAYLINE_OCR_ENGINE; else process.env.QUAYLINE_OCR_ENGINE = saved;
    }
  });

  it("child process: a --require tripwire armed in EVERY thread sees no network use; a CDN control trips it", { timeout: 90_000 }, () => {
    // Plain node with native TypeScript stripping (no tsx: tsx itself opens a local IPC socket at startup).
    const r = spawnSync(process.execPath, ["--no-warnings", ...TS_ARGS, "--require", join(HERE, "netguard.cjs"), join(HERE, "offline-child.ts")], {
      encoding: "utf8", timeout: 80_000, env: { ...process.env, QUAYLINE_OCR_ENGINE: engine },
    });
    const err = r.stderr;
    const reads = err.slice(err.indexOf("[child] reads-start"), err.indexOf("[child] reads-end"));
    const control = err.slice(err.indexOf("[child] control-start"));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("RESULT ocr=true qr=true");
    expect(err).toMatch(/armed thread=0/);
    expect(reads).toMatch(/armed thread=[1-9]/);          // the OCR worker thread (tesseract.js or paddle) was guarded too
    expect(reads).not.toContain("BLOCKED");               // and nothing tried to reach the network
    expect(err.slice(0, err.indexOf("[child] control-start"))).not.toContain("BLOCKED");
    expect(control).toMatch(/BLOCKED fetch thread=[1-9]/); // control: a CDN langPath is caught inside a worker
    expect(r.stdout).toContain("CONTROL refused");
    // Nothing from the document reached the console of the reading process.
    for (const s of [A, A.toLowerCase(), "Acme", "USDC", "INV-2026", "Total"]) {
      expect(r.stdout + err).not.toContain(s);
    }
  });
});
