// PaddleOCR engine: PP-OCRv5 mobile detection + recognition (ONNX) on onnxruntime-node, CPU only, in one worker
// thread (./paddle/worker.ts). This is the default engine (src/ocr.ts). Models are committed with the repository in
// packages/doc-reader/models/paddle/ and listed with their SHA-256 in models.json; the worker verifies every file
// before loading it. Nothing is downloaded at run time: a missing file (a broken checkout) makes available() say so;
// bench/fetch-models.ts can re-download or --check them.
//
// Deadline: an ONNX run cannot be interrupted, and terminating the worker mid-run aborts the process (see
// worker.ts). So on overrun this returns "timeout" at the deadline, zero-fills the shared input, and raises an
// abort flag the worker checks between runs; the worker then zero-fills its own buffers and replies without text.
// A late reply is never used. Jobs run one at a time; the next starts when the worker is idle. shutdown() aborts,
// waits for idle (at most one ONNX run), then terminates the thread.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { OcrOut } from "../ocr.ts";
import type { Job, Manifest, Reply, WorkerInit } from "./paddle/worker.ts";

export const name = "paddle";

export const MODELS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "models", "paddle");
/** ONNX intra-op threads: half the cores, at most 4, so one read does not saturate the machine. */
export const THREADS = Math.max(1, Math.min(4, availableParallelism() >> 1));
const ABORT_ALL = 0x7fffffff;

type Avail = { ok: true } | { ok: false; reason: string };
interface State {
  worker: Worker;
  ctl: Int32Array;                        // [0]: jobs with id <= this value are aborted
  ready: Promise<Avail>;
  queue: Promise<void>;                   // settles when the last queued job has left the worker
  pending: Map<number, (r: Reply | null) => void>;
  dead: boolean;
  closing: boolean;
}

let state: State | null = null;
let nextId = 1;

function filesPresent(): Avail {
  try { createRequire(import.meta.url).resolve("onnxruntime-node"); } catch { return { ok: false, reason: "onnxruntime-node is not installed" }; }
  let m: Manifest;
  try { m = JSON.parse(readFileSync(join(MODELS_DIR, "models.json"), "utf8")) as Manifest; } catch { return { ok: false, reason: "models.json missing or unreadable" }; }
  for (const f of [m.det, m.rec, m.dict]) {
    if (!f || typeof f.file !== "string" || !existsSync(join(MODELS_DIR, f.file))) {
      return { ok: false, reason: "model file missing from models/paddle (committed with the repository: restore the checkout)" };
    }
  }
  return { ok: true };
}

/** The worker loads worker.ts. Node with built-in TypeScript runs it directly; a build without it (process.features.typescript
 *  false: the Ubuntu / Debian nodejs package) cannot, and the worker would just exit, so it starts through a JS entry that registers
 *  tsx in the worker thread first. */
const WORKER_ENTRY = (process.features as { typescript?: unknown }).typescript ? "./paddle/worker.ts" : "./paddle/worker-boot.mjs";

function spawn(): State {
  const ctl = new Int32Array(new SharedArrayBuffer(4));
  const init: WorkerInit = { modelsDir: MODELS_DIR, threads: THREADS, ctl: ctl.buffer as SharedArrayBuffer };
  const worker = new Worker(new URL(WORKER_ENTRY, import.meta.url), { workerData: init });
  const pending = new Map<number, (r: Reply | null) => void>();
  let readyResolve!: (v: Avail) => void;
  const ready = new Promise<Avail>((r) => { readyResolve = r; });
  const s: State = { worker, ctl, ready, queue: ready.then(() => undefined), pending, dead: false, closing: false };
  const die = () => {
    s.dead = true;
    readyResolve({ ok: false, reason: "paddle worker exited" });
    for (const f of pending.values()) f(null);
    pending.clear();
    if (state === s) state = null;
  };
  worker.on("message", (m: Reply) => {
    if (m.type === "ready") readyResolve({ ok: true });
    else if (m.type === "fail") readyResolve({ ok: false, reason: m.reason });
    else { const f = pending.get(m.id); pending.delete(m.id); f?.(m); }
  });
  worker.on("error", die);
  worker.on("exit", die);
  return s;
}

/** Spawns the worker if needed and waits for its models to be verified and loaded. */
async function ensure(): Promise<State | { ok: false; reason: string }> {
  if (!state || state.dead) {
    const pre = filesPresent();
    if (!pre.ok) return pre;
    state = spawn(); // synchronous, so concurrent callers share one worker
  }
  const s = state;
  const r = await s.ready;
  if (r.ok) return s;
  if (state === s) state = null;
  await s.worker.terminate().catch(() => 0); // nothing in flight: it never got a job
  return r;
}

export async function available(): Promise<Avail> {
  try {
    const s = await ensure();
    return "worker" in s ? { ok: true } : s;
  } catch {
    return { ok: false, reason: "paddle engine failed to start" };
  }
}

export async function recognizeGray(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  if (deadline - Date.now() <= 0) return "timeout";
  const s = await ensure();
  if (!("worker" in s)) throw new Error("paddle engine unavailable");
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), Math.max(0, deadline - Date.now())); });
  // Take a slot in the queue; it is released when this job's reply arrives (or the worker dies).
  const prev = s.queue;
  let release!: () => void;
  s.queue = new Promise<void>((r) => { release = r; });
  let posted = false;
  let shared: Uint8Array | null = null;
  try {
    if ((await Promise.race([prev, expired])) === "timeout") return "timeout";
    if (s.dead || s.closing) throw new Error("paddle worker unavailable");
    const id = nextId++;
    shared = new Uint8Array(new SharedArrayBuffer(gray.length));
    shared.set(gray);
    const reply = new Promise<Reply | null>((r) => { s.pending.set(id, r); });
    void reply.then(() => release());
    posted = true;
    s.worker.postMessage({ type: "job", id, buf: shared.buffer as SharedArrayBuffer, width, height, deadline } satisfies Job);
    const out = await Promise.race([reply, expired]);
    if (out === "timeout") {
      Atomics.store(s.ctl, 0, Math.max(Atomics.load(s.ctl, 0), id)); // worker stops at its next check; late reply ignored
      return "timeout";
    }
    if (!out || out.type !== "done") throw new Error("paddle recognition failed");
    return { text: out.text, confidence: out.confidence };
  } finally {
    if (timer) clearTimeout(timer);
    shared?.fill(0); // after a timeout the worker may still read it: it then sees zeros, and its reply is dropped
    if (!posted) void prev.then(release, release);
  }
}

/** Abort anything in flight, wait for the worker to be idle (at most one ONNX run), then terminate it. */
export async function shutdown(): Promise<void> {
  const s = state;
  state = null;
  if (!s) return;
  s.closing = true;
  Atomics.store(s.ctl, 0, ABORT_ALL);
  await s.ready;
  await s.queue;
  await s.worker.terminate().catch(() => 0);
}
