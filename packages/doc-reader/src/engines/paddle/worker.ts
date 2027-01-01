// PaddleOCR worker thread: owns the onnxruntime-node sessions so a read never blocks the host's event loop
// (onnxruntime-node runs inference synchronously on the calling thread).
//
// Start-up: every model file is read once, its SHA-256 compared with models.json, and the session is created from
// those same bytes (no window between the check and the load). On any mismatch the worker reports a fixed reason
// and exits; nothing is ever downloaded.
//
// Jobs: the 8-bit grayscale image arrives in a SharedArrayBuffer. Between ONNX runs the worker checks an abort
// flag (set by the main thread on timeout or shutdown) and its own deadline; an aborted job zero-fills what it
// allocated and reports "aborted" without text. Every intermediate buffer (detector input, probability map,
// crops, recogniser input/output) is zero-filled after use. Nothing is logged: onnxruntime's own logger is set
// to "fatal" only, and this file writes nothing to stdout/stderr.
//
// NEVER terminate this thread while a run is in flight: onnxruntime-node then aborts the whole process
// (measured: libc++abi "uncaught exception of type Napi::Error", exit 134). paddle.ts only terminates it idle.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type * as Ort from "onnxruntime-node";
import { REC, boxesFromProb, cropBox, cropSize, ctcDecode, detSize, detTensor, recTensor, recWidth, assemble, type Recognised } from "./core.ts";

export interface WorkerInit { modelsDir: string; threads: number; ctl: SharedArrayBuffer }
export interface ModelFile { file: string; sha256: string }
export interface Manifest { det: ModelFile; rec: ModelFile; dict: ModelFile }
export type Job = { type: "job"; id: number; buf: SharedArrayBuffer; width: number; height: number; deadline: number };
export type Reply =
  | { type: "ready" }
  | { type: "fail"; reason: string }
  | { type: "done"; id: number; text: string; confidence: number }
  | { type: "aborted"; id: number }
  | { type: "error"; id: number };

const port = parentPort!;
const init = workerData as WorkerInit;
const ctl = new Int32Array(init.ctl); // [0]: jobs with an id <= this value are aborted

class Fail extends Error {}

function verified(m: ModelFile | undefined): Uint8Array {
  if (!m || typeof m.file !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256 ?? "") || m.file.includes("/") || m.file.includes("\\")) {
    throw new Fail("models.json malformed");
  }
  let bytes: Buffer;
  try { bytes = readFileSync(join(init.modelsDir, m.file)); } catch { throw new Fail("model file missing"); }
  if (createHash("sha256").update(bytes).digest("hex") !== m.sha256) throw new Fail("model checksum mismatch");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

let det!: Ort.InferenceSession;
let rec!: Ort.InferenceSession;
let dict!: string[];
let ort!: typeof Ort;

async function start(): Promise<void> {
  let manifest: Manifest;
  try { manifest = JSON.parse(readFileSync(join(init.modelsDir, "models.json"), "utf8")) as Manifest; } catch { throw new Fail("models.json unreadable"); }
  const detBytes = verified(manifest.det), recBytes = verified(manifest.rec), dictBytes = verified(manifest.dict);
  dict = new TextDecoder("utf-8", { fatal: true }).decode(dictBytes).split("\n");
  if (dict[dict.length - 1] === "") dict.pop();
  try {
    ort = createRequire(import.meta.url)("onnxruntime-node") as typeof Ort;
  } catch { throw new Fail("onnxruntime-node failed to load"); }
  ort.env.logLevel = "fatal";
  const opts: Ort.InferenceSession.SessionOptions = {
    executionProviders: ["cpu"], intraOpNumThreads: init.threads, interOpNumThreads: 1, executionMode: "sequential",
    graphOptimizationLevel: "all", logSeverityLevel: 4,
  };
  try {
    det = await ort.InferenceSession.create(detBytes, opts);
    rec = await ort.InferenceSession.create(recBytes, opts);
  } catch { throw new Fail("onnx session creation failed"); }
  const recOut = rec.outputMetadata[0];
  const classes = recOut && recOut.isTensor ? recOut.shape[recOut.shape.length - 1] : undefined;
  if (classes !== dict.length + 2) throw new Fail("dictionary does not match the recogniser");
}

class Aborted extends Error {}

async function runJob(j: Job): Promise<Reply> {
  const owned: Array<{ fill(v: number): unknown }> = []; // every buffer this job allocates, zero-filled at the end
  const keep = <T extends { fill(v: number): unknown }>(b: T): T => { owned.push(b); return b; };
  const check = () => { if (Atomics.load(ctl, 0) >= j.id || Date.now() > j.deadline) throw new Aborted(); };
  try {
    const gray = new Uint8Array(j.buf);
    const { width: w, height: h } = j;
    if (gray.length !== w * h) return { type: "error", id: j.id };
    check();
    const { dw, dh } = detSize(w, h);
    const detIn = keep(detTensor(gray, w, h, dw, dh));
    const detOut = await det.run({ [det.inputNames[0]!]: new ort.Tensor("float32", detIn, [1, 3, dh, dw]) });
    const prob = keep(detOut[det.outputNames[0]!]!.data as Float32Array);
    detIn.fill(0);
    check();
    const boxes = boxesFromProb(prob, dw, dh, w, h);
    prob.fill(0);
    // Recognise in batches of similar aspect ratio (as PaddleOCR does), so padding stays small.
    const order = boxes.map((b, i) => { const s = cropSize(b); return { i, r: s.cw / s.ch }; }).sort((a, b) => a.r - b.r);
    const texts: Recognised[] = [];
    for (let k = 0; k < order.length; k += REC.batch) {
      check();
      const part = order.slice(k, k + REC.batch);
      const crops = part.map(({ i }) => { const c = cropBox(gray, w, h, boxes[i]!); keep(c.data); return c; });
      const W = recWidth(crops);
      const recIn = keep(recTensor(crops, W));
      for (const c of crops) c.data.fill(0);
      const out = await rec.run({ [rec.inputNames[0]!]: new ort.Tensor("float32", recIn, [crops.length, 3, REC.height, W]) });
      recIn.fill(0);
      const t = out[rec.outputNames[0]!]!;
      const probs = keep(t.data as Float32Array);
      const [n, T, C] = t.dims as [number, number, number];
      ctcDecode(probs, n, T, C, dict).forEach((d, x) => texts.push({ box: boxes[part[x]!.i]!, text: d.text, score: d.score }));
      probs.fill(0);
    }
    check();
    const { text, confidence } = assemble(texts);
    for (const t of texts) t.text = "";
    return { type: "done", id: j.id, text, confidence };
  } catch (e) {
    return e instanceof Aborted ? { type: "aborted", id: j.id } : { type: "error", id: j.id };
  } finally {
    for (const b of owned) b.fill(0);
  }
}

let chain: Promise<unknown> = Promise.resolve();
port.on("message", (m: Job) => {
  if (!m || m.type !== "job") return;
  chain = chain.then(async () => port.postMessage(await runJob(m)));
});

start().then(
  () => port.postMessage({ type: "ready" } satisfies Reply),
  (e: unknown) => port.postMessage({ type: "fail", reason: e instanceof Fail ? e.message : "paddle engine failed to start" } satisfies Reply),
);

