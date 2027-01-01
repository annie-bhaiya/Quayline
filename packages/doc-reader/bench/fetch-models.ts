// Re-downloads the PaddleOCR engine's model files listed in packages/doc-reader/models/paddle/models.json and
// verifies each against its sha256. The files are committed with the repository, so a checkout needs no download;
// this script is for restoring them or (--check) verifying them. The reader itself never downloads anything; with a
// file absent or altered the "paddle" engine reports itself unavailable (the unset default then falls back to
// tesseract; an explicit QUAYLINE_OCR_ENGINE=paddle refuses OCR reads).
//   npx tsx packages/doc-reader/bench/fetch-models.ts [--check]
// --check: verify what is on disk, download nothing. Exit code 0 = all files present and verified.
// Files already present with the right hash are not downloaded again. A download whose hash differs is discarded
// (never written under its final name).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "models", "paddle");
const ALLOWED_HOSTS = new Set(["www.modelscope.cn", "modelscope.cn"]);
const MAX_BYTES = 64 * 1024 * 1024;

interface Entry { file: string; url: string; sha256: string; bytes?: number }

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function download(e: Entry): Promise<Uint8Array> {
  const u = new URL(e.url);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname)) throw new Error(`refusing to download from ${u.origin}`);
  const res = await fetch(u, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${e.file}`);
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > MAX_BYTES) throw new Error(`${e.file}: larger than ${MAX_BYTES} bytes`);
    chunks.push(c);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

async function main(): Promise<number> {
  const check = process.argv.includes("--check");
  const m = JSON.parse(readFileSync(join(DIR, "models.json"), "utf8")) as Record<string, Entry>;
  let bad = 0, total = 0;
  for (const key of ["det", "rec", "dict"]) {
    const e = m[key];
    if (!e || !/^[0-9a-f]{64}$/.test(e.sha256) || /[\\/]/.test(e.file)) { console.error(`models.json: bad entry "${key}"`); return 2; }
    const path = join(DIR, e.file);
    if (existsSync(path)) {
      const b = readFileSync(path);
      if (sha(b) === e.sha256) { total += b.length; console.log(`ok        ${e.file}  ${b.length} bytes`); continue; }
      console.error(`MISMATCH  ${e.file} on disk (sha256 ${sha(b)})`);
      if (check) { bad++; continue; }
    } else if (check) { console.error(`MISSING   ${e.file}`); bad++; continue; }
    const b = await download(e);
    const got = sha(b);
    if (got !== e.sha256) { console.error(`REJECTED  ${e.file}: downloaded sha256 ${got}, expected ${e.sha256}`); bad++; continue; }
    const tmp = `${path}.part`;
    writeFileSync(tmp, b);
    renameSync(tmp, path);
    total += b.length;
    console.log(`fetched   ${e.file}  ${b.length} bytes  sha256 verified`);
  }
  console.log(bad ? `${bad} file(s) missing or wrong` : `all files verified, ${(total / 2 ** 20).toFixed(1)} MiB in ${DIR}`);
  return bad ? 1 : 0;
}

main().then((c) => process.exit(c), (e: unknown) => { console.error(e instanceof Error ? e.message : "fetch failed"); process.exit(1); });
