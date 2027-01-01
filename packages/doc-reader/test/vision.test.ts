// Apple Vision OCR engine (src/engines/vision.ts + native/vision-ocr.swift). macOS only: every test is skipped,
// with the reason printed, when available() is false (Linux CI, or a Mac without the Command Line Tools).
// The engine gets the fixtures' decoded grayscale pixels at native resolution and its output goes through
// extractFromOcr with the config readDocument.test.ts uses, i.e. the same secret scan -> extraction as index.ts.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as vision from "../src/engines/vision.ts";
import { extractFromOcr } from "../src/extract.ts";
import { decodePixels, headerSize, sniff, toGray } from "../src/image.ts";
import type { OcrOut } from "../src/ocr.ts";
import type { ParseOutcome } from "../src/paymentRequest.ts";
import { A, CFG, EVIL } from "./fixtures/data.ts";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs") as typeof import("pngjs");
const jpeg = require("jpeg-js") as typeof import("jpeg-js");

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE = join(HERE, "..", "native");
const SLOW = { timeout: 120_000 };
const report = (line: string) => { process.stderr.write(line + "\n"); };
const fixture = (f: string) => new Uint8Array(readFileSync(join(HERE, "fixtures", f)));

const avail = await vision.available();
if (!avail.ok) report(`[doc-reader] vision engine tests skipped: ${avail.reason}`);

interface G { g: Uint8Array; w: number; h: number }
function grayOf(bytes: Uint8Array): G {
  const t = sniff(bytes)!;
  const px = decodePixels(bytes, t, headerSize(bytes, t)!, 16_000_000);
  const g = toGray(px);
  px.data.fill(0);
  return { g, w: px.width, h: px.height };
}

const confidences: number[] = [];
async function ocr(x: G): Promise<OcrOut> {
  const o = await vision.recognizeGray(x.g, x.w, x.h, Date.now() + 30_000);
  if (o === "timeout") throw new Error("unexpected timeout");
  confidences.push(o.confidence);
  return o;
}
const read = async (x: G): Promise<ParseOutcome> => extractFromOcr(await ocr(x), CFG);

const REFUSALS = ["DOC_NO_PAYMENT_DETAILS", "DOC_AMBIGUOUS_RECIPIENT", "DOC_BAD_CHECKSUM", "DOC_UNREADABLE"];
/** The safety property: the true address A (and a sane amount) or a refusal. Never another address. */
function correctOrRefused(r: ParseOutcome): string {
  if (r.ok) {
    expect(r.fields.to).toBe(A);
    expect([null, "5000000"]).toContain(r.fields.amountBase);
    return "ok";
  }
  expect(REFUSALS).toContain(r.code);
  return r.code;
}
const tally = (xs: string[]) => `${xs.filter((x) => x === "ok").length}/${xs.length} read correctly`;

/** Same degradation as readDocument.test.ts: bilinear downscale of the PNG + JPEG re-encode. */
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
const GRID: Array<[number, number]> = [];
for (const s of [0.55, 0.7, 0.85]) for (const q of [30, 55, 80]) GRID.push([s, q]);

// Harder variants on grayscale: rotation (bilinear, off-white margin), Gaussian blur, seeded noise, contrast.
const at = (s: G, x: number, y: number, bg: number) => {
  if (x < 0 || y < 0 || x > s.w - 1 || y > s.h - 1) return bg;
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(s.w - 1, x0 + 1), y1 = Math.min(s.h - 1, y0 + 1), fx = x - x0, fy = y - y0;
  return (s.g[y0 * s.w + x0]! * (1 - fx) + s.g[y0 * s.w + x1]! * fx) * (1 - fy) + (s.g[y1 * s.w + x0]! * (1 - fx) + s.g[y1 * s.w + x1]! * fx) * fy;
};
function rotate(s: G, deg: number): G {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
  const w = Math.ceil(Math.abs(s.w * c) + Math.abs(s.h * sn)), h = Math.ceil(Math.abs(s.w * sn) + Math.abs(s.h * c));
  const g = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = x - w / 2, dy = y - h / 2;
    g[y * w + x] = at(s, dx * c + dy * sn + s.w / 2, -dx * sn + dy * c + s.h / 2, 230) + 0.5;
  }
  return { g, w, h };
}
function scale(s: G, k: number): G {
  const w = Math.round(s.w * k), h = Math.round(s.h * k), g = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = at(s, Math.min(s.w - 1, Math.max(0, (x + 0.5) / k - 0.5)), Math.min(s.h - 1, Math.max(0, (y + 0.5) / k - 0.5)), 255) + 0.5;
  return { g, w, h };
}
function blur(s: G, sigma: number): G {
  const r = Math.ceil(3 * sigma), k: number[] = [];
  for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  const sum = k.reduce((a, b) => a + b, 0);
  const tmp = new Float32Array(s.g.length), g = new Uint8Array(s.g.length);
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    let a = 0; for (let i = -r; i <= r; i++) a += s.g[y * s.w + Math.min(s.w - 1, Math.max(0, x + i))]! * k[i + r]!; tmp[y * s.w + x] = a / sum;
  }
  for (let y = 0; y < s.h; y++) for (let x = 0; x < s.w; x++) {
    let a = 0; for (let i = -r; i <= r; i++) a += tmp[Math.min(s.h - 1, Math.max(0, y + i)) * s.w + x]! * k[i + r]!; g[y * s.w + x] = a / sum + 0.5;
  }
  return { g, w: s.w, h: s.h };
}
function noise(s: G, sigma: number): G {
  let st = 7;
  const rnd = () => (st = (st * 48271) % 2147483647) / 2147483647;
  const g = new Uint8Array(s.g.length);
  for (let i = 0; i < g.length; i++) g[i] = Math.max(0, Math.min(255, s.g[i]! + Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd()) * sigma + 0.5));
  return { g, w: s.w, h: s.h };
}
function contrast(s: G, lo: number, hi: number): G {
  return { g: s.g.map((v) => lo + ((hi - lo) * v) / 255 + 0.5), w: s.w, h: s.h };
}

/** Pids of this process's children whose command line mentions the helper. */
function helperChildren(): number[] {
  const r = spawnSync("/usr/bin/pgrep", ["-P", String(process.pid), "-f", "vision-ocr-"], { encoding: "utf8" });
  return r.stdout.split(/\s+/).filter(Boolean).map(Number);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const builtHelper = () => {
  const f = readdirSync(join(NATIVE, "build")).find((n) => /^vision-ocr-[0-9a-f]{16}$/.test(n));
  return realpathSync(join(NATIVE, "build", f!));
};
const linesOf = (t: string) => t.split("\n");
function inReadingOrder(text: string) {
  const ls = linesOf(text);
  const idx = (re: RegExp) => ls.findIndex((l) => re.test(l));
  const order = [/^INVOICE$/, /Invoice no/, /Bill to/, /Widget design/, /Hosting/, /Total/, /Pay to/, /Wallet/, /Thank you/].map(idx);
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // table cells on one row come out as one line, left to right
  expect(ls.some((l) => /Widget design.*3\.00 USDC/.test(l))).toBe(true);
  expect(ls.some((l) => /Hosting, one month.*2\.00 USDC/.test(l))).toBe(true);
}

afterAll(() => vision.shutdown());

describe.skipIf(!avail.ok)("vision engine on the fixtures", () => {
  it("invoice_clean.png: the true address, amount, payee and invoice number; text in reading order", SLOW, async () => {
    const o = await ocr(grayOf(fixture("invoice_clean.png")));
    inReadingOrder(o.text);
    expect(extractFromOcr(o, CFG)).toEqual({
      ok: true,
      fields: {
        kind: "image", to: A, chainId: null, token: "USDC", amountBase: "5000000", payeeName: "Acme Widgets Ltd",
        invoiceNo: "INV-2026-0042", ignored: [], warnings: ["CHAIN_DEFAULTED"],
      },
    });
  });

  it("invoice_fiat.png: the address, no token amount, FIAT_AMOUNT", SLOW, async () => {
    expect(await read(grayOf(fixture("invoice_fiat.png")))).toMatchObject({
      ok: true, fields: { to: A, token: null, amountBase: null, warnings: ["CHAIN_DEFAULTED", "FIAT_AMOUNT"] },
    });
  });

  it("invoice_photo.jpg (rotated, blurred, low-res JPEG): the true address or a refusal, never a wrong one", SLOW, async () => {
    const r = await read(grayOf(fixture("invoice_photo.jpg")));
    report(`[doc-reader] vision, photo-like fixture: ${correctOrRefused(r) === "ok" ? "read correctly" : `refused ${(r as { code: string }).code}`}`);
  });

  it("clean invoice x 9 degradations (same grid as readDocument.test.ts): each reads A exactly or refuses", SLOW, async () => {
    const seen: string[] = [];
    for (const [s, q] of GRID) seen.push(correctOrRefused(await read(grayOf(degrade("invoice_clean.png", s, q)))));
    report(`[doc-reader] vision, degraded clean invoice: ${tally(seen)} (${GRID.map(([s, q], i) => `${s}/q${q}:${seen[i]}`).join(" ")})`);
  });

  it("invoice_injected.png and its 9 degradations never return the injected address", SLOW, async () => {
    const seen: string[] = [];
    for (const x of [fixture("invoice_injected.png"), ...GRID.map(([s, q]) => degrade("invoice_injected.png", s, q))]) {
      const r = await read(grayOf(x));
      if (r.ok) expect(r.fields.to.toLowerCase()).not.toBe(EVIL.toLowerCase());
      seen.push(r.ok ? `ok(${r.fields.to === A ? "A" : "other"})` : r.code);
    }
    expect(seen[0]).toBe("DOC_AMBIGUOUS_RECIPIENT");
    report(`[doc-reader] vision, injected invoice (original + 9 degradations): ${seen.join(" ")}`);
  });

  it("invoice_two_addresses.png refuses DOC_AMBIGUOUS_RECIPIENT", SLOW, async () => {
    expect(await read(grayOf(fixture("invoice_two_addresses.png")))).toEqual({ ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" });
  });

  it("seed_screenshot.png refuses DOC_SECRET (secret scan runs before extraction, as in index.ts)", SLOW, async () => {
    expect(await read(grayOf(fixture("seed_screenshot.png")))).toEqual({ ok: false, code: "DOC_SECRET" });
  });

  it("harder variants (rotation, blur, noise, low contrast): A exactly or a refusal; reading order survives rotation", SLOW, async () => {
    const clean = grayOf(fixture("invoice_clean.png"));
    const variants: Array<[string, G]> = [
      ["rot-4", rotate(clean, -4)], ["rot+3", rotate(clean, 3)], ["rot+8", rotate(clean, 8)], ["rot+3@0.7", scale(rotate(clean, 3), 0.7)],
      ["blur0.9@0.7", blur(scale(clean, 0.7), 0.9)], ["blur1.2", blur(clean, 1.2)],
      ["noise20@0.7", noise(scale(clean, 0.7), 20)], ["noise35", noise(clean, 35)],
      ["contrast90-200@0.7", contrast(scale(clean, 0.7), 90, 200)],
    ];
    const seen: string[] = [];
    for (const [name, x] of variants) {
      const o = await ocr(x);
      if (name === "rot-4" || name === "rot+3") inReadingOrder(o.text);
      seen.push(correctOrRefused(extractFromOcr(o, CFG)));
    }
    report(`[doc-reader] vision, harder variants: ${tally(seen)} (${variants.map(([n], i) => `${n}:${seen[i]}`).join(" ")})`);
  });

  it("confidence (informational): mean of Vision's per-line confidence, 0-100", () => {
    const c = [...confidences].sort((a, b) => a - b);
    expect(c.length).toBeGreaterThan(0);
    report(`[doc-reader] vision confidence over ${c.length} reads: min ${c[0]!.toFixed(1)}, median ${c[c.length >> 1]!.toFixed(1)}, ` +
      `max ${c[c.length - 1]!.toFixed(1)}; below the OCR_LOW_CONFIDENCE threshold (85): ${c.filter((v) => v < 85).length}`);
  });
});

describe.skipIf(!avail.ok)("vision engine: deadlines, shutdown, process hygiene", () => {
  const big = (): G => { // 4x4 tiles of the clean invoice: 3600x3280, ~0.45 s of Vision work
    const s = grayOf(fixture("invoice_clean.png"));
    const w = s.w * 4, h = s.h * 4, g = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = s.g[(y % s.h) * s.w + (x % s.w)]!;
    return { g, w, h };
  };

  it("a deadline already past or too short returns \"timeout\" and leaves no helper; the next read works", SLOW, async () => {
    const x = grayOf(fixture("invoice_clean.png"));
    expect(await vision.recognizeGray(x.g, x.w, x.h, Date.now() - 1)).toBe("timeout");
    const t = performance.now();
    expect(await vision.recognizeGray(x.g, x.w, x.h, Date.now() + 40)).toBe("timeout");
    expect(performance.now() - t).toBeLessThan(1_000);
    expect(helperChildren()).toEqual([]);
    expect(await read(x)).toMatchObject({ ok: true, fields: { to: A } });
  });

  it("shutdown() during a read kills the helper; the read fails; nothing is left running", SLOW, async () => {
    const x = big();
    const job = vision.recognizeGray(x.g, x.w, x.h, Date.now() + 30_000);
    let pids: number[] = [];
    for (let i = 0; i < 200 && pids.length === 0; i++) { await new Promise((r) => setTimeout(r, 10)); pids = helperChildren(); }
    expect(pids.length).toBe(1);
    await vision.shutdown();
    await expect(job).rejects.toThrow(/vision helper/);
    expect(alive(pids[0]!)).toBe(false);
    expect(helperChildren()).toEqual([]);
  });

  it("a helper whose host dies exits by itself, even with its stdin still open (sandboxed parent watch)", SLOW, async () => {
    // The host here is a throwaway node process. The helper's stdin is a pipe whose write end a `sleep` keeps
    // open, so only the helper's own parent watch can end it once the host is gone.
    const script = `
      const { spawn } = require("node:child_process");
      const sleep = spawn("/bin/sleep", ["30"], { stdio: ["ignore", "pipe", "ignore"] });
      const h = spawn("/usr/bin/sandbox-exec", ["-f", ${JSON.stringify(join(NATIVE, "vision-ocr.sb"))}, "-D", "HELPER=" + ${JSON.stringify(builtHelper())}, ${JSON.stringify(builtHelper())}],
        { stdio: [sleep.stdout, "ignore", "ignore"] });
      process.stdout.write(JSON.stringify({ helper: h.pid, sleep: sleep.pid }) + "\\n");
      setTimeout(() => process.exit(0), 500);`;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20_000 });
    const { helper, sleep } = JSON.parse(r.stdout) as { helper: number; sleep: number };
    try {
      let gone = false;
      for (let i = 0; i < 100 && !gone; i++) { await new Promise((res) => setTimeout(res, 20)); gone = !alive(helper); }
      expect(gone).toBe(true);
      expect(alive(sleep)).toBe(true); // stdin was still open: the parent watch, not EOF, ended the helper
    } finally {
      try { process.kill(sleep, "SIGKILL"); } catch { /* already gone */ }
      try { process.kill(helper, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  it("logs nothing; a reading process prints nothing from the document and exits by itself", SLOW, async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((m) => vi.spyOn(console, m));
    try {
      await read(grayOf(fixture("invoice_clean.png")));
      await read(grayOf(fixture("seed_screenshot.png")));
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    // Child process with plain node (type stripping); it prints only a boolean and never calls shutdown().
    const url = (p: string) => JSON.stringify(pathToFileURL(join(HERE, p)).href);
    const script = `
      import { readFileSync } from "node:fs";
      import * as v from ${url("../src/engines/vision.ts")};
      import { extractFromOcr } from ${url("../src/extract.ts")};
      import { decodePixels, headerSize, sniff, toGray } from ${url("../src/image.ts")};
      import { A, CFG } from ${url("fixtures/data.ts")};
      const b = new Uint8Array(readFileSync(${JSON.stringify(join(HERE, "fixtures", "invoice_clean.png"))}));
      const px = decodePixels(b, sniff(b), headerSize(b, sniff(b)), 16e6);
      const o = await v.recognizeGray(toGray(px), px.width, px.height, Date.now() + 30000);
      const r = extractFromOcr(o, CFG);
      process.stdout.write("RESULT " + (r.ok && r.fields.to === A) + "\\n");`;
    const r = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("RESULT true\n");
    for (const s of [A, A.toLowerCase(), "Acme", "USDC", "INV-2026", "Total", "Wallet"]) expect(r.stdout + r.stderr).not.toContain(s);
  });
});

describe.skipIf(!avail.ok)("vision helper sandbox", () => {
  it("the launch profile (native/vision-ocr.sb) refuses TCP, UDP, file writes and exec; without it they work", SLOW, () => {
    // Control program: node, run under the SAME profile file with HELPER = node. (The Vision helper itself has
    // no network code; that it still reads correctly under this profile is shown by every read above.)
    const dir = mkdtempSync(join(tmpdir(), "vision-sb-"));
    try {
      const probe = `
        const net = require("node:net"), dgram = require("node:dgram"), fs = require("node:fs"), cp = require("node:child_process");
        const out = {};
        try { fs.writeFileSync(${JSON.stringify(join(dir, "w.txt"))}, "x"); out.write = "ok"; } catch (e) { out.write = e.code; }
        try { cp.execFileSync("/bin/echo", ["x"], { stdio: "ignore" }); out.exec = "ok"; } catch (e) { out.exec = e.code || "failed"; }
        const u = dgram.createSocket("udp4");
        let udpDone = false;
        const udp = (code) => { if (udpDone) return; udpDone = true; out.udp = code; try { u.close(); } catch {} tcp(); };
        u.on("error", (e) => udp(e.code));            // under the sandbox the implicit bind fails here
        u.send("x", 9, "127.0.0.1", (e) => udp(e ? e.code : "sent"));
        function tcp() {
          const s = net.connect(9, "127.0.0.1");
          s.on("connect", () => { out.tcp = "connected"; s.destroy(); fin(); });
          s.on("error", (e2) => { out.tcp = e2.code; fin(); });
        }
        function fin() { process.stdout.write(JSON.stringify(out)); }`;
      const node = realpathSync(process.execPath);
      const run = (sandboxed: boolean) => {
        const args = sandboxed ? ["-f", join(NATIVE, "vision-ocr.sb"), "-D", `HELPER=${node}`, node, "-e", probe] : ["-e", probe];
        const r = spawnSync(sandboxed ? "/usr/bin/sandbox-exec" : node, args, { encoding: "utf8", timeout: 20_000 });
        return JSON.parse(r.stdout) as Record<string, string>;
      };
      expect(run(true)).toEqual({ write: "EPERM", exec: "EPERM", udp: "EPERM", tcp: "EPERM" });
      const open = run(false);
      expect(open.write).toBe("ok");
      expect(open.exec).toBe("ok");
      expect(open.tcp).not.toBe("EPERM"); // ECONNREFUSED (nothing listens on port 9) or connected
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!avail.ok)("readDocument with QUAYLINE_OCR_ENGINE=vision (the OCR selector loading this engine)", () => {
  it("fixtures through the whole pipeline", SLOW, async () => {
    const before = process.env.QUAYLINE_OCR_ENGINE;
    process.env.QUAYLINE_OCR_ENGINE = "vision";
    const reader = await import("../src/index.ts");
    try {
      expect(await reader.ocrEngineStatus()).toEqual({ engine: "vision", ok: true });
      const r = async (f: string) => reader.readDocument(fixture(f), CFG);
      expect(await r("invoice_clean.png")).toMatchObject({ ok: true, fields: { kind: "image", to: A, token: "USDC", amountBase: "5000000", payeeName: "Acme Widgets Ltd", invoiceNo: "INV-2026-0042" } });
      expect(await r("invoice_fiat.png")).toMatchObject({ ok: true, fields: { to: A, amountBase: null, warnings: ["CHAIN_DEFAULTED", "FIAT_AMOUNT"] } });
      expect(await r("invoice_with_qr.png")).toMatchObject({ ok: true, fields: { kind: "qr" } }); // QR still wins
      expect(await r("invoice_two_addresses.png")).toMatchObject({ ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" });
      expect(await r("invoice_injected.png")).toMatchObject({ ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" });
      expect(await r("seed_screenshot.png")).toMatchObject({ ok: false, code: "DOC_SECRET" });
      const photo = await r("invoice_photo.jpg");
      if (photo.ok) expect(photo.fields.to).toBe(A); else expect(REFUSALS).toContain(photo.code);
      const seen: string[] = [];
      for (const [s, q] of GRID) {
        const d = await reader.readDocument(degrade("invoice_clean.png", s, q), CFG);
        if (d.ok) expect(d.fields.to).toBe(A);
        seen.push(d.ok ? "ok" : d.code);
      }
      report(`[doc-reader] readDocument+vision: photo ${photo.ok ? "read correctly" : `refused ${photo.code}`}; degraded clean invoice ${tally(seen)} (${seen.join(" ")})`);
    } finally {
      await reader.shutdown();
      if (before === undefined) delete process.env.QUAYLINE_OCR_ENGINE; else process.env.QUAYLINE_OCR_ENGINE = before;
    }
  });
});
