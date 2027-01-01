// Run by offline.test.ts in a child process under test/netguard.cjs. Prints only booleans and codes, never
// document content, so the parent can also assert that nothing from the document reached stdout/stderr.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readDocument, shutdown } from "../src/index.ts";
import { A, CFG } from "./fixtures/data.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const log = (s: string) => process.stderr.write(`[child] ${s}\n`);

log("reads-start");
const ocr = await readDocument(new Uint8Array(readFileSync(join(FIX, "invoice_clean.png"))), CFG);
const qr = await readDocument(new Uint8Array(readFileSync(join(FIX, "qr_native.png"))), CFG);
log("reads-end");
await shutdown();
const ocrOk = ocr.ok && ocr.fields.kind === "image" && ocr.fields.to === A && ocr.fields.amountBase === "5000000";
const qrOk = qr.ok && qr.fields.kind === "qr" && qr.fields.to === A;
process.stdout.write(`RESULT ocr=${ocrOk} qr=${qrOk}\n`);

// Control: the same tesseract.js, pointed at its default CDN, must trip the guard inside the worker thread.
// This shows the guard really covers the OCR worker (so the silence above means something).
log("control-start");
const require = createRequire(import.meta.url);
const T = require("tesseract.js") as typeof import("tesseract.js");
// (tesseract.js never settles createWorker when the language download fails, hence the timer.)
const loaded = await Promise.race([
  T.createWorker("eng", 1, {
    langPath: "https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int", cacheMethod: "none",
    workerPath: require.resolve("tesseract.js/src/worker-script/node/index.js"), logger: () => {}, errorHandler: () => {},
  }).then(() => true, () => false),
  new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
]);
process.stdout.write(`CONTROL ${loaded ? "loaded" : "refused"}\n`);
log("control-end");
process.exit(0);
