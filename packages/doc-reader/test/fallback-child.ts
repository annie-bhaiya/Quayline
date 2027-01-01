// Run by ocrSelector.test.ts in a child process under test/noOnnx.cjs (the paddle engine cannot load onnxruntime's
// native binding there), with QUAYLINE_OCR_ENGINE as the parent sets it. Prints only the engine name, status and result
// fields on stdout; the reader's own stderr line is what the parent checks.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ocrEngineName, ocrEngineStatus, readDocument, shutdown } from "../src/index.ts";
import { A, CFG } from "./fixtures/data.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const before = ocrEngineName();
const r = await readDocument(new Uint8Array(readFileSync(join(FIX, "invoice_clean.png"))), CFG);
const after = ocrEngineName();
const status = await ocrEngineStatus();
const qr = await readDocument(new Uint8Array(readFileSync(join(FIX, "qr_native.png"))), CFG);
await shutdown();
const out = {
  before, after, status,
  ocr: r.ok ? { ok: true, isA: r.fields.to === A, amountOk: r.fields.amountBase === "5000000" } : { ok: false, code: r.code },
  qrOk: qr.ok && qr.fields.to === A,
};
process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
