// Tesseract engine: offline OCR with tesseract.js (English, LSTM). Nothing is fetched at runtime:
//  - workerPath: tesseract.js's own Node worker script inside node_modules;
//  - core: in Node the worker require()s the WASM core from the `tesseract.js-core` package (corePath is
//    passed for completeness but Node ignores it);
//  - langPath: a LOCAL directory (`@tesseract.js-data/eng/4.0.0_best_int`). tesseract.js treats a langPath
//    that is not a URL as a file path and reads `eng.traineddata.gz` with fs; gzip:true matches that file;
//  - cacheMethod "none": no read from and no write to the default cache (which is the current directory).
// One reusable worker; jobs are serialised; a job that overruns the deadline terminates the worker.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Worker as Thread } from "node:worker_threads";
import type Tesseract from "tesseract.js";
import type { OcrOut } from "../ocr.ts";

export const name = "tesseract";

const require = createRequire(import.meta.url);

// tesseract.js 7 swallows load/initialize errors: createWorker() then never settles and its thread stays alive
// (keeping the host process from exiting). We (1) turn errorHandler into a rejection and (2) record every
// thread tesseract.js spawns, so shutdown() can always terminate it. (2) wraps the Node spawnWorker export
// before tesseract.js is first required; createWorker.js destructures it at load time.
const threads = new Set<Thread>();
let tesseractMod: typeof Tesseract | null = null;
function tesseract(): typeof Tesseract {
  if (!tesseractMod) {
    const impl = require("tesseract.js/src/worker/node/index.js") as { spawnWorker: (o: unknown) => Thread };
    const spawn = impl.spawnWorker;
    impl.spawnWorker = (o: unknown) => {
      const t = spawn(o);
      threads.add(t);
      t.once("exit", () => threads.delete(t));
      return t;
    };
    tesseractMod = require("tesseract.js") as typeof Tesseract;
  }
  return tesseractMod;
}

export function ocrPaths(): { langPath: string; workerPath: string; corePath: string } {
  return {
    langPath: join(dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int"),
    workerPath: require.resolve("tesseract.js/src/worker-script/node/index.js"),
    corePath: dirname(require.resolve("tesseract.js-core/package.json")),
  };
}

/** Cheap check that the packages and the local language data resolve; the worker itself starts on first use. */
export async function available(): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    ocrPaths();
    require.resolve("tesseract.js");
    return { ok: true };
  } catch {
    return { ok: false, reason: "tesseract.js or its English data is not installed" };
  }
}

let worker: Promise<Tesseract.Worker> | null = null;
let queue: Promise<unknown> = Promise.resolve();

function getWorker(): Promise<Tesseract.Worker> {
  if (!worker) {
    const T = tesseract();
    let fail!: (e: unknown) => void;
    const failed = new Promise<never>((_, rej) => { fail = rej; });
    const created = T.createWorker("eng", T.OEM.LSTM_ONLY, {
      ...ocrPaths(), cacheMethod: "none", gzip: true, workerBlobURL: false,
      logger: () => {}, errorHandler: (e: unknown) => fail(e),
    });
    const w = Promise.race([created, failed]).then(async (wk) => {
      // Re-encoded PGM carries no resolution; state one so tesseract does not guess (and print about it).
      await wk.setParameters({ user_defined_dpi: "300" });
      return wk;
    });
    worker = w;
    w.catch(() => { if (worker === w) void shutdown(); });
  }
  return worker;
}

/** Terminate the OCR worker (tests and host shutdown). The next OCR read starts a fresh one. */
export async function shutdown(): Promise<void> {
  worker = null;
  const ts = [...threads];
  threads.clear();
  await Promise.all(ts.map((t) => t.terminate().catch(() => 0)));
}

const TIMEOUT = Symbol("timeout");

/**
 * Tesseract misreads long hex strings at screen resolution (a 21 px font gave "...Ef1 BeAed" and "0xX5aAeb...").
 * Measured on the fixtures: bilinear upscaling to ~2700 px wide reads every clean address exactly, 2x did not.
 * Narrow images are therefore upscaled to OCR_TARGET_WIDTH (at most 4x). (index.ts already halved > 12 MP.)
 */
const OCR_TARGET_WIDTH = 2700;

/** Run OCR on 8-bit grayscale pixels at native resolution. Returns "timeout" if the deadline passes (the worker is then killed). */
export function recognizeGray(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  const job = queue.then(() => {
    const up = width < OCR_TARGET_WIDTH / 1.5 ? upscale(gray, width, height, Math.min(4, OCR_TARGET_WIDTH / width)) : null;
    return runOne(up?.data ?? gray, up?.width ?? width, up?.height ?? height, deadline).finally(() => up?.data.fill(0));
  });
  queue = job.catch(() => undefined);
  return job;
}

function upscale(g: Uint8Array, w: number, h: number, k: number): { data: Uint8Array; width: number; height: number } {
  const W = Math.round(w * k), H = Math.round(h * k);
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(h - 1, Math.max(0, (y + 0.5) / k - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < W; x++) {
      const sx = Math.min(w - 1, Math.max(0, (x + 0.5) / k - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(w - 1, x0 + 1), fx = sx - x0;
      const top = g[y0 * w + x0]! * (1 - fx) + g[y0 * w + x1]! * fx;
      const bot = g[y1 * w + x0]! * (1 - fx) + g[y1 * w + x1]! * fx;
      out[y * W + x] = top * (1 - fy) + bot * fy + 0.5;
    }
  }
  return { data: out, width: W, height: H };
}

async function runOne(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return "timeout";
  // Binary PGM (P5) built from the decoded pixels: no metadata can survive into the OCR engine.
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, "ascii");
  const pgm = Buffer.alloc(header.length + gray.length);
  pgm.set(header, 0);
  pgm.set(gray, header.length);
  let timer: NodeJS.Timeout | undefined;
  const work = (async (): Promise<OcrOut> => {
    const w = await getWorker();
    try {
      const r = await w.recognize(pgm, {}, { text: true });
      return { text: r.data.text ?? "", confidence: r.data.confidence ?? 0 };
    } finally {
      // Drop the input image from the worker's in-memory FS (tesseract.js names it /input).
      await (w as unknown as { removeFile(p: string): Promise<unknown> }).removeFile("/input").catch(() => {});
    }
  })();
  try {
    const out = await Promise.race([
      work,
      new Promise<typeof TIMEOUT>((res) => { timer = setTimeout(() => res(TIMEOUT), remaining); }),
    ]);
    if (out === TIMEOUT) {
      work.catch(() => {});
      await shutdown();
      return "timeout";
    }
    return out;
  } finally {
    if (timer) clearTimeout(timer);
    pgm.fill(0);
  }
}
