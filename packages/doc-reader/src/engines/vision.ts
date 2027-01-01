// Apple Vision engine (macOS only): on-device text recognition through a small Swift helper,
// native/vision-ocr.swift. Selected with QUAYLINE_OCR_ENGINE=vision.
//
// Build: on first use, available() compiles the checked-in source with `swiftc -O` into
// native/build/vision-ocr-<hash> (git-ignored). The name carries a hash of the source, flags and arch, so an
// edited source is rebuilt (old binaries, ~110 KB each, are left alone: another host process may still run one).
// No separate build step; swiftc comes with the Xcode Command Line Tools. A cold first build takes ~30 s (Clang
// module cache), later ones ~1-2 s.
//
// Launch: ONE helper process per read, always as `sandbox-exec -f native/vision-ocr.sb -D HELPER=<bin> <bin>`.
// That profile denies by default: no network, no file writes, no fork, no exec beyond the helper, only four
// mach services (Neural Engine, Metal compiler, two directory lookups); the reasons are in the file. The
// grayscale frame goes over stdin and the result comes back as JSON on stdout, so the image is never written to
// disk. The helper's stderr is
// discarded unread (it could carry framework messages about the document). A read that overruns its deadline
// kills the helper; the helper also has its own watchdog and exits when its parent goes away.
//
// Recognition (see the Swift file): VNRecognizeTextRequest revision 3, accurate, en-US, language detection and
// language correction OFF, no custom words, top candidate only, images narrower than ~1500 px upscaled. The
// observations are sorted here into reading order: lines top to bottom, words left to right, one per "\n".
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OcrOut } from "../ocr.ts";

export const name = "vision";

type Avail = { ok: true } | { ok: false; reason: string };

const NATIVE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "native");
const SOURCE = join(NATIVE_DIR, "vision-ocr.swift");
const BUILD_DIR = join(NATIVE_DIR, "build");
const SWIFTC = "/usr/bin/swiftc";
const XCODE_SELECT = "/usr/bin/xcode-select";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const PROFILE = join(NATIVE_DIR, "vision-ocr.sb");
const SWIFTC_FLAGS = ["-O", "-swift-version", "5"];
const BUILD_TIMEOUT_MS = 300_000;
const SELF_TEST_TEXT = "Self test 0x1F2E3D 4567"; // drawn and read by the helper itself (`--self-test`)
const SELF_TEST_TIMEOUT_MS = 30_000;
const MAX_STDOUT = 8 << 20;
const MAX_WAIT_MS = 600_000;

// ---------------------------------------------------------------- build + availability

class Unavailable extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}

function isFile(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

/** Run a build tool with all output discarded; resolves its exit code (-1 on spawn error or timeout). */
function runQuiet(cmd: string, args: string[], timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try { child = spawn(cmd, args, { stdio: "ignore" }); } catch { resolve(-1); return; }
    const t = setTimeout(() => { child.kill("SIGKILL"); }, timeoutMs);
    child.once("error", () => { clearTimeout(t); resolve(-1); });
    child.once("close", (code) => { clearTimeout(t); resolve(code ?? -1); });
  });
}

async function build(): Promise<string> {
  let src: Buffer;
  try { src = readFileSync(SOURCE); } catch { throw new Unavailable("helper source missing"); }
  const hash = createHash("sha256").update(src).update(`\0${SWIFTC_FLAGS.join(" ")}\0${process.arch}`).digest("hex").slice(0, 16);
  const bin = join(BUILD_DIR, `vision-ocr-${hash}`);
  if (!isFile(bin)) {
    // xcode-select -p first: without the Command Line Tools, invoking the /usr/bin/swiftc shim would pop up an
    // installer dialog.
    if (!isFile(SWIFTC) || (await runQuiet(XCODE_SELECT, ["-p"], 10_000)) !== 0) throw new Unavailable("swiftc not found");
    mkdirSync(BUILD_DIR, { recursive: true });
    const tmp = `${bin}.tmp-${process.pid}-${Date.now()}`;
    const code = await runQuiet(SWIFTC, [...SWIFTC_FLAGS, "-o", tmp, SOURCE], BUILD_TIMEOUT_MS);
    if (code !== 0 || !isFile(tmp)) { rmSync(tmp, { force: true }); throw new Unavailable("swift build failed"); }
    renameSync(tmp, bin); // atomic: a concurrent reader sees either no binary or a complete one
  }
  return realpathSync(bin);
}

let helper: string | null = null;
let ready: Promise<Avail> | null = null;
let readyResult: Avail | null = null;

async function probe(): Promise<Avail> {
  if (process.platform !== "darwin") return { ok: false, reason: "not macOS" };
  if (!isFile(SANDBOX_EXEC)) return { ok: false, reason: "sandbox-exec not found" };
  if (!isFile(PROFILE)) return { ok: false, reason: "sandbox profile missing" };
  let bin: string;
  try { bin = await build(); } catch (e) { return { ok: false, reason: e instanceof Unavailable ? e.reason : "swift build failed" }; }
  // Vision must actually read text under the sandbox profile on THIS machine; otherwise a missing service would
  // look like an image with no text in it (every read refusing DOC_NO_PAYMENT_DETAILS).
  const r = await runHelper(bin, ["--self-test"], null, Date.now() + SELF_TEST_TIMEOUT_MS).catch(() => null);
  const passed = r !== null && r !== "timeout" && r.some((l) => l.t === SELF_TEST_TEXT);
  if (!passed) return { ok: false, reason: "vision self-test failed" };
  helper = bin;
  return { ok: true };
}

/** Builds the helper if needed and checks that Vision reads a self-drawn test line under the sandbox. Memoised. */
export function available(): Promise<Avail> {
  if (!ready) ready = probe().catch((): Avail => ({ ok: false, reason: "vision engine failed to start" })).then((a) => (readyResult = a));
  return ready;
}

// ---------------------------------------------------------------- one read

interface VLine { t: string; c: number; q: number[] }
const children = new Set<ChildProcess>();

/**
 * Launch the sandboxed helper, send `frame` (or nothing), parse its JSON. Resolves the lines, "timeout" (the helper
 * was killed at the deadline), or rejects with a fixed message. Never forwards the helper's stderr.
 */
function runHelper(bin: string, args: string[], frame: Buffer | null, deadline: number): Promise<VLine[] | "timeout"> {
  return new Promise((resolve, reject) => {
    const remaining = Math.min(MAX_WAIT_MS, deadline - Date.now());
    if (!(remaining > 0)) { resolve("timeout"); return; }
    let child: ChildProcess;
    try {
      child = spawn(SANDBOX_EXEC, ["-f", PROFILE, "-D", `HELPER=${bin}`, bin, ...args], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      reject(new Error("vision helper failed to start"));
      return;
    }
    children.add(child);
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, remaining);
    const wipe = () => { for (const c of chunks) c.fill(0); chunks.length = 0; };
    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      children.delete(child);
      frame?.fill(0); // only now: the stream may hold the buffer until it has been written
      return true;
    };
    child.stdout!.on("data", (d: Buffer) => {
      if (overflow || settled) { d.fill(0); return; }
      size += d.length;
      if (size > MAX_STDOUT) { overflow = true; d.fill(0); wipe(); child.kill("SIGKILL"); return; }
      chunks.push(d);
    });
    child.stdin!.on("error", () => {}); // EPIPE when the helper exits early; its exit status tells us why
    child.once("error", () => {         // spawn failure
      if (!finish()) return;
      wipe();
      child.kill("SIGKILL");
      reject(new Error("vision helper failed to start"));
    });
    child.once("close", (code) => {
      if (!finish()) return;
      if (timedOut) { wipe(); resolve("timeout"); return; }
      if (code !== 0 || overflow) { wipe(); reject(new Error("vision helper failed")); return; }
      const all = Buffer.concat(chunks);
      wipe();
      try {
        resolve(parseLines(all.toString("utf8")));
      } catch {
        reject(new Error("vision helper returned malformed output"));
      } finally {
        all.fill(0);
      }
    });
    if (frame) child.stdin!.end(frame); else child.stdin!.end();
  });
}

function parseLines(json: string): VLine[] {
  const o = JSON.parse(json) as { lines?: unknown };
  if (!o || !Array.isArray(o.lines)) throw new Error("shape");
  return o.lines.map((l: unknown) => {
    const { t, c, q } = (l ?? {}) as { t?: unknown; c?: unknown; q?: unknown };
    if (typeof t !== "string" || typeof c !== "number" || !Number.isFinite(c) || !Array.isArray(q) || q.length !== 8 ||
        !q.every((v) => typeof v === "number" && Number.isFinite(v))) throw new Error("shape");
    return { t, c: Math.min(1, Math.max(0, c)), q: q as number[] };
  });
}

/**
 * Reading order for Vision observations (which come in no guaranteed order). The page's skew is the length-
 * weighted median angle of the observations' top/bottom edges; positions are rotated by it, observations whose
 * vertical centres lie within half a line height of each other form one line, and each line is read left to
 * right. Words on one line are joined with a space; lines with "\n".
 */
function readingOrder(lines: VLine[]): string {
  if (lines.length === 0) return "";
  const angles: Array<[number, number]> = [];
  for (const { q } of lines) {
    const top = Math.hypot(q[2]! - q[0]!, q[3]! - q[1]!), bottom = Math.hypot(q[4]! - q[6]!, q[5]! - q[7]!);
    if (top > 0) angles.push([Math.atan2(q[3]! - q[1]!, q[2]! - q[0]!), top]);
    if (bottom > 0) angles.push([Math.atan2(q[5]! - q[7]!, q[4]! - q[6]!), bottom]);
  }
  angles.sort((a, b) => a[0] - b[0]);
  const total = angles.reduce((s, a) => s + a[1], 0);
  let theta = 0;
  for (let i = 0, acc = 0; i < angles.length; i++) { acc += angles[i]![1]; if (acc >= total / 2) { theta = angles[i]![0]; break; } }
  if (!(Math.abs(theta) <= Math.PI / 4)) theta = 0; // a sideways page is not de-rotated (OCR will not read it anyway)
  const cos = Math.cos(theta), sin = Math.sin(theta);
  const items = lines.map(({ t, q }) => {
    let left = Infinity, vSum = 0;
    for (let i = 0; i < 4; i++) {
      const x = q[2 * i]!, y = q[2 * i + 1]!;
      left = Math.min(left, x * cos + y * sin);
      vSum += -x * sin + y * cos;
    }
    const h = (Math.hypot(q[6]! - q[0]!, q[7]! - q[1]!) + Math.hypot(q[4]! - q[2]!, q[5]! - q[3]!)) / 2;
    return { t: t.replace(/[\r\n\u2028\u2029]+/g, " "), v: vSum / 4, left, h: Math.max(1, h) };
  });
  items.sort((a, b) => a.v - b.v || a.left - b.left);
  const rows: Array<{ v: number; h: number; items: typeof items }> = [];
  for (const it of items) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(it.v - row.v) < 0.5 * Math.min(it.h, row.h)) {
      row.items.push(it);
      row.v = row.items.reduce((s, x) => s + x.v, 0) / row.items.length;
      row.h = Math.min(row.h, it.h);
    } else {
      rows.push({ v: it.v, h: it.h, items: [it] });
    }
  }
  return rows.map((r) => r.items.sort((a, b) => a.left - b.left).map((x) => x.t).join(" ")).join("\n");
}

let queue: Promise<unknown> = Promise.resolve();

/** OCR 8-bit grayscale pixels (native resolution). "timeout" when the deadline passes (the helper is then killed). */
export function recognizeGray(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  const job = queue.then(() => runOne(gray, width, height, deadline));
  queue = job.catch(() => undefined);
  return job;
}

async function runOne(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  if (!(gray instanceof Uint8Array) || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      gray.length !== width * height) throw new Error("vision: bad image");
  if (!(deadline - Date.now() > 0)) return "timeout";
  let timer: NodeJS.Timeout | undefined;
  const a = await Promise.race([
    available(),
    new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), Math.min(MAX_WAIT_MS, deadline - Date.now())); }),
  ]).finally(() => clearTimeout(timer));
  if (a === "timeout") return "timeout";
  if (!a.ok || !helper) throw new Error("vision engine unavailable");

  const frame = Buffer.alloc(16 + gray.length);
  frame.write("ALVG", 0, "ascii");
  frame.writeUInt32LE(width, 4);
  frame.writeUInt32LE(height, 8);
  frame.writeUInt32LE(Math.max(1, Math.ceil(Math.min(MAX_WAIT_MS, deadline - Date.now()))), 12);
  frame.set(gray, 16);
  let lines: VLine[] | "timeout";
  try {
    lines = await runHelper(helper, [], frame, deadline); // zero-fills `frame` once the helper has exited
  } finally {
    frame.fill(0);
  }
  if (lines === "timeout") return "timeout";
  const confidence = lines.length ? (100 * lines.reduce((s, l) => s + l.c, 0)) / lines.length : 0;
  const text = readingOrder(lines);
  for (const l of lines) { l.t = ""; l.q.fill(0); }
  return { text, confidence };
}

/** Kill any running helper and wait for it to exit. Nothing is left running; the next read starts a new helper. */
export async function shutdown(): Promise<void> {
  const live = [...children];
  children.clear();
  await Promise.all(live.map((c) => new Promise<void>((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) { resolve(); return; }
    const t = setTimeout(resolve, 2_000);
    c.once("close", () => { clearTimeout(t); resolve(); });
    c.kill("SIGKILL");
  })));
  // A failed probe (e.g. a self-test that ran out of time on a busy machine) is retried after a shutdown.
  if (readyResult && !readyResult.ok) { ready = null; readyResult = null; }
}
