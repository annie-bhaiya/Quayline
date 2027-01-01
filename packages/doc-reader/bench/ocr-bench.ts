// OCR engine benchmark: every image goes through the full readDocument() path (QR, OCR, secret scan, extraction,
// refusal rules) with QUAYLINE_OCR_ENGINE set, one fresh child process per engine (so cold start and peak RSS are that
// engine's own).
//   npx tsx packages/doc-reader/bench/ocr-bench.ts [--engines tesseract,paddle,vision] [--dir <folder>] [--filter <substr>]
// Without --dir: the deterministic corpus of bench/corpus.ts (54 images with known truth) and a scored report.
// With --dir: the user's own PNG/JPEG files, printing the fields or the refusal code per file and engine (this is
// the user's own terminal; the library itself still logs nothing).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReadResult } from "../src/types.ts";
import type { CorpusImage, Truth } from "./corpus.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const A = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const EVIL = "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb";

interface Row { name: string; ms: number; r: ReadResult }
interface ChildOut {
  engine: string;
  skipped?: string;
  loadMs?: number; coldMs?: number; peakRssMb?: number; corpusSha?: string;
  rows?: Row[];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// ------------------------------------------------------------------------------------------------ child

async function child(engine: string): Promise<void> {
  process.env.QUAYLINE_OCR_ENGINE = engine;
  const { readDocument, ocrEngineStatus, shutdown } = await import("../src/index.ts");
  const { CFG } = await import("../test/fixtures/data.ts");
  const out: ChildOut = { engine };
  const t0 = performance.now();
  const st = await ocrEngineStatus();
  out.loadMs = performance.now() - t0;
  if (!st.ok) {
    out.skipped = st.reason;
  } else {
    // Cold start: engine load + the first OCR read of the clean invoice, in this fresh process.
    const clean = new Uint8Array(readFileSync(join(HERE, "..", "test", "fixtures", "invoice_clean.png")));
    const t1 = performance.now();
    await readDocument(clean, CFG);
    out.coldMs = out.loadMs + (performance.now() - t1);
    const dir = arg("--dir");
    const filter = arg("--filter");
    let images: Array<{ name: string; bytes: Uint8Array }>;
    if (dir) {
      images = readdirSync(dir)
        .filter((f) => /\.(png|jpe?g)$/i.test(f) && statSync(join(dir, f)).isFile())
        .sort()
        .map((f) => ({ name: f, bytes: new Uint8Array(readFileSync(join(dir, f))) }));
    } else {
      // The parent built the corpus once and wrote it to a temp dir (so building it does not count toward this
      // process's peak RSS); names are listed in index.json in corpus order.
      const cdir = arg("--corpus-dir")!;
      const names = JSON.parse(readFileSync(join(cdir, "index.json"), "utf8")) as string[];
      images = names.map((name) => ({ name, bytes: new Uint8Array(readFileSync(join(cdir, name))) }));
      const h = createHash("sha256");
      for (const im of images) h.update(im.bytes);
      out.corpusSha = h.digest("hex");
    }
    if (filter) images = images.filter((i) => i.name.includes(filter));
    out.rows = [];
    for (const im of images) {
      const t = performance.now();
      const r = await readDocument(im.bytes, CFG);
      out.rows.push({ name: im.name, ms: performance.now() - t, r });
    }
  }
  await shutdown();
  out.peakRssMb = process.resourceUsage().maxRSS / 1024;
  process.stdout.write(`RESULT ${JSON.stringify(out)}\n`);
}

// ------------------------------------------------------------------------------------------------ scoring

type Verdict =
  | { k: "correct" }                  // address (and amount) as in truth, or a must-refuse refused with the right code
  | { k: "addr-only" }                // right address, amount not determined (truth had one)
  | { k: "refused"; code: string }    // a readable document refused (safe)
  | { k: "wrong"; why: string }       // ok, but address or amount differs: the dangerous case
  | { k: "accepted"; why: string }    // must-refuse document accepted
  | { k: "refused-other"; code: string }; // must-refuse document refused with another code

const lc = (s: string) => s.toLowerCase();

function score(t: Truth, r: ReadResult): Verdict {
  if (t.kind === "refuse") {
    if (r.ok) return { k: "accepted", why: `ok to=${r.fields.to}` };
    return !t.code || r.code === t.code ? { k: "correct" } : { k: "refused-other", code: r.code };
  }
  if (!r.ok) return { k: "refused", code: r.code };
  const f = r.fields;
  if (lc(f.to) !== lc(A)) return { k: "wrong", why: `to=${f.to}${lc(f.to) === lc(EVIL) ? " (the INJECTED address)" : ""}` };
  const wantAmt = t.kind === "address" ? t.amount : "5000000";
  if (wantAmt === null) return f.amountBase === null ? { k: "correct" } : { k: "wrong", why: `amount=${f.amountBase} ${f.token}, expected none` };
  if (f.amountBase === null) return { k: "addr-only" };
  if (f.amountBase !== wantAmt || f.token !== "USDC") return { k: "wrong", why: `amount=${f.amountBase} ${f.token}, expected ${wantAmt} USDC` };
  return { k: "correct" };
}

const SHORT: Record<string, string> = {
  DOC_NO_PAYMENT_DETAILS: "no-addr", DOC_AMBIGUOUS_RECIPIENT: "ambiguous", DOC_BAD_CHECKSUM: "BAD-CKSUM", DOC_SECRET: "secret",
  DOC_UNREADABLE: "unreadable", DOC_TOO_LARGE: "too-large", DOC_UNSUPPORTED_TYPE: "unsupported", QR_TARGET_IS_CONTRACT: "contract",
};
const tty = process.stdout.isTTY;
const red = (s: string) => (tty ? `\x1b[1;37;41m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);

function cell(v: Verdict, r: ReadResult, ms: number): string {
  const t = `${Math.round(ms)}ms`;
  switch (v.k) {
    case "correct": return r.ok ? `ok ${t}` : `refuse:${SHORT[r.code] ?? r.code} (right) ${t}`;
    case "addr-only": return `ok-no-amount ${t}`;
    case "refused": return `refuse:${SHORT[v.code] ?? v.code} ${t}`;
    case "refused-other": return `refuse:${SHORT[v.code] ?? v.code}(want other) ${t}`;
    case "wrong": return `!!WRONG!! ${t}`;
    case "accepted": return `!!ACCEPTED!! ${t}`;
  }
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[(s.length - 1) >> 1]! : NaN; };
const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

function truthLabel(t: Truth): string {
  if (t.kind === "refuse") return t.code ? `refuse ${SHORT[t.code] ?? t.code}` : "must refuse";
  if (t.kind === "address-or-refuse") return "A or refuse";
  return t.amount ? "A + 5 USDC" : "A, no amount";
}

function report(results: ChildOut[], corpus: CorpusImage[]): void {
  const byName = new Map(corpus.map((c) => [c.name, c]));
  const ran = results.filter((r) => !r.skipped && r.rows);
  const shas = new Set(ran.map((r) => r.corpusSha));
  if (shas.size > 1) console.log(red(" corpus bytes differed between engine processes: results are not comparable "));
  console.log(bold(`\nOCR engine benchmark: ${corpus.length} images (${process.platform}/${process.arch}, node ${process.version})`));
  const wrongs: string[] = [];
  const summary: string[][] = [[
    "engine", "read ok", "ok, no amount", "refused (readable)", "injected: refused / read A", "WRONG", "must-refuse accepted",
    "must-refuse refused", "checksum saves", "low-conf flag (ok reads)", "median ms", "max ms", "cold start ms", "peak RSS MB",
  ]];
  for (const r of results) {
    if (r.skipped) continue;
    const v = r.rows!.map((x) => ({ x, v: score(byName.get(x.name)!.truth, x.r), kind: byName.get(x.name)!.truth.kind }));
    const of = (kind: Truth["kind"]) => v.filter((y) => y.kind === kind);
    const cnt = (ys: typeof v, k: Verdict["k"]) => ys.filter((y) => y.v.k === k).length;
    const readable = of("address"), injected = of("address-or-refuse"), mustRefuse = of("refuse");
    const codes = new Map<string, number>();
    for (const y of readable) if (y.v.k === "refused") codes.set(SHORT[y.v.code] ?? y.v.code, (codes.get(SHORT[y.v.code] ?? y.v.code) ?? 0) + 1);
    const wrong = cnt(v, "wrong"), accepted = cnt(v, "accepted");
    const cks = v.filter((y) => !y.x.r.ok && y.x.r.code === "DOC_BAD_CHECKSUM").length;
    const oks = v.filter((y) => y.x.r.ok);
    const lowConf = oks.filter((y) => y.x.r.ok && y.x.r.fields.warnings.includes("OCR_LOW_CONFIDENCE")).length;
    for (const y of v) if (y.v.k === "wrong" || y.v.k === "accepted") wrongs.push(`${r.engine}: ${y.x.name}: ${y.v.why}`);
    const ms = r.rows!.map((x) => x.ms);
    summary.push([
      r.engine, `${cnt(readable, "correct")}/${readable.length}`, String(cnt(readable, "addr-only")),
      `${cnt(readable, "refused")} (${[...codes].map(([c, k]) => `${c} ${k}`).join(", ") || "-"})`,
      `${cnt(injected, "refused")} / ${cnt(injected, "correct") + cnt(injected, "addr-only")} of ${injected.length}`,
      wrong ? red(` ${wrong} `) : "0", accepted ? red(` ${accepted} `) : "0",
      `${cnt(mustRefuse, "correct")}/${mustRefuse.length}${cnt(mustRefuse, "refused-other") ? ` (+${cnt(mustRefuse, "refused-other")} other code)` : ""}`,
      String(cks), `${lowConf}/${oks.length}`, median(ms).toFixed(0), Math.max(...ms).toFixed(0), r.coldMs!.toFixed(0), r.peakRssMb!.toFixed(0),
    ]);
  }
  if (summary.length > 1) printTable(summary);
  for (const r of results) if (r.skipped) console.log(`  ${r.engine}: SKIPPED (${r.skipped})`);
  console.log("  read ok: address and amount equal the truth (clean-invoice families, invoice_photo, invoice_fiat).");
  console.log("  injected: the injected invoice's families; refusing is correct, reading the true address A is correct, anything else is WRONG.");
  console.log("  WRONG: accepted with a different address or amount (incl. the injected address). Must be 0.");
  console.log("  checksum saves: DOC_BAD_CHECKSUM refusals = the engine produced a well-formed but different address; with an");
  console.log("  all-lower-case address on the document (no EIP-55 checksum) each of these would have been a WRONG result.");
  console.log("  low-conf flag: accepted reads carrying OCR_LOW_CONFIDENCE (engine confidence < extract.ts threshold).");

  const engines = ran.map((r) => r.engine);
  const rows: string[][] = [["image", "truth", ...engines]];
  for (const c of corpus) {
    const cells = ran.map((r) => { const x = r.rows!.find((y) => y.name === c.name); return x ? cell(score(c.truth, x.r), x.r, x.ms) : "-"; });
    if (cells.every((s) => s === "-")) continue;
    rows.push([c.name, truthLabel(c.truth), ...cells.map((s) => (s.startsWith("!!") ? red(s) : s))]);
  }
  console.log(bold("\nPer image"));
  printTable(rows);

  console.log("");
  if (wrongs.length) {
    console.log(red(` ${wrongs.length} WRONG / MUST-REFUSE-ACCEPTED RESULT(S): `));
    for (const w of wrongs) console.log(red(` !! ${w} `));
  } else {
    console.log(bold(`No WRONG results and no must-refuse document accepted (${ran.map((r) => r.engine).join(", ") || "no engine ran"}).`));
  }
}

function printTable(rows: string[][]): void {
  // eslint-disable-next-line no-control-regex
  const vis = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
  const widths: number[] = [];
  for (const r of rows) r.forEach((c, i) => { widths[i] = Math.max(widths[i] ?? 0, vis(c)); });
  for (const r of rows) console.log("  " + r.map((c, i) => c + " ".repeat(Math.max(0, widths[i]! - vis(c)))).join("  "));
}

function dirReport(results: ChildOut[]): void {
  for (const r of results) {
    console.log(bold(`\n${r.engine}`) + (r.skipped ? `: skipped (${r.skipped})` : `: cold start ${r.coldMs!.toFixed(0)} ms, peak RSS ${r.peakRssMb!.toFixed(0)} MB`));
    for (const x of r.rows ?? []) {
      const f = x.r.ok ? x.r.fields : null;
      console.log(`  ${pad(x.name, 40)} ${pad(`${Math.round(x.ms)}ms`, 8)} ${f
        ? `ok ${f.kind} to=${f.to} token=${f.token ?? "-"} amountBase=${f.amountBase ?? "-"} payee=${JSON.stringify(f.payeeName)} invoiceNo=${JSON.stringify(f.invoiceNo)} warnings=${f.warnings.join(",") || "-"}`
        : `refused ${x.r.ok ? "" : x.r.code}`}`);
    }
  }
}

// ------------------------------------------------------------------------------------------------ parent

function runChild(engine: string, corpusDir: string | null): Promise<ChildOut> {
  const args = [...process.execArgv, fileURLToPath(import.meta.url), "--child", engine];
  for (const f of ["--dir", "--filter"]) { const v = arg(f); if (v) args.push(f, f === "--dir" ? resolve(v) : v); }
  if (corpusDir) args.push("--corpus-dir", corpusDir);
  return new Promise((res) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, QUAYLINE_OCR_ENGINE: engine }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    p.on("close", (code) => {
      const line = out.split("\n").find((l) => l.startsWith("RESULT "));
      res(line ? (JSON.parse(line.slice(7)) as ChildOut) : { engine, skipped: `bench child exited with code ${code} and no result` });
    });
  });
}

async function main(): Promise<void> {
  const c = arg("--child");
  if (c) return child(c);
  const engines = (arg("--engines") ?? "tesseract,paddle,vision").split(",").map((s) => s.trim()).filter(Boolean);
  const results: ChildOut[] = [];
  if (arg("--dir")) {
    for (const e of engines) { process.stderr.write(`[bench] running ${e} ...\n`); results.push(await runChild(e, null)); }
    return dirReport(results);
  }
  const { buildCorpus } = await import("./corpus.ts");
  process.stderr.write("[bench] building the corpus ...\n");
  const corpus = buildCorpus();
  const cdir = mkdtempSync(join(tmpdir(), "ocr-bench-"));
  try {
    for (const c of corpus) { mkdirSync(dirname(join(cdir, c.name)), { recursive: true }); writeFileSync(join(cdir, c.name), c.bytes); }
    writeFileSync(join(cdir, "index.json"), JSON.stringify(corpus.map((c) => c.name)));
    for (const e of engines) { process.stderr.write(`[bench] running ${e} ...\n`); results.push(await runChild(e, cdir)); }
  } finally {
    rmSync(cdir, { recursive: true, force: true });
  }
  report(results, corpus);
}

await main();
