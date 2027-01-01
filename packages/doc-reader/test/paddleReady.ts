// What the tests of the "paddle" OCR engine (the default) need, and how they react when it is missing.
//  - The model files are committed with the repository, so a missing or altered file is a BROKEN CHECKOUT:
//    requirePaddleModels() throws a clear error and the suites that call it in beforeAll FAIL (they never skip).
//  - A platform for which onnxruntime-node ships no native binary (e.g. Intel macOS) cannot run the engine at all:
//    paddleSkipReason() names it, the paddle suites are skipped and the reason is printed (like vision off macOS).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PADDLE_MODELS = join(dirname(fileURLToPath(import.meta.url)), "..", "models", "paddle");

/** Why the paddle engine cannot run on this platform at all (no onnxruntime-node binary for it), or null. */
export function paddleSkipReason(): string | null {
  let pkg: string;
  try {
    pkg = dirname(createRequire(import.meta.url).resolve("onnxruntime-node/package.json"));
  } catch {
    return null; // a declared dependency that is not installed is a broken install: let requirePaddleModels() fail
  }
  // The path onnxruntime-node 1.31.1's dist/binding.js requires.
  const bin = join(pkg, "bin", "napi-v6", process.platform, process.arch, "onnxruntime_binding.node");
  if (existsSync(bin)) return null;
  const reason = `onnxruntime-node ships no binary for ${process.platform}/${process.arch}`;
  process.stderr.write(`[doc-reader] paddle engine tests skipped: ${reason}\n`);
  return reason;
}

/** Throws a clear error unless onnxruntime-node resolves and every model file is present with the sha256 in models.json. */
export function requirePaddleModels(dir: string = PADDLE_MODELS): void {
  const broken = (what: string) => new Error(
    `paddle OCR models: ${what}. The model files are committed with the repository (packages/doc-reader/models/paddle), ` +
    "so this checkout is broken: restore them (git checkout -- packages/doc-reader/models/paddle) or re-download and " +
    "verify them with: npx tsx packages/doc-reader/bench/fetch-models.ts",
  );
  try { createRequire(import.meta.url).resolve("onnxruntime-node"); } catch {
    throw new Error("onnxruntime-node is not installed (a dependency in the root package.json): run npm install");
  }
  let m: Record<string, { file?: unknown; sha256?: unknown }>;
  try { m = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) as typeof m; } catch { throw broken("models.json is missing or unreadable"); }
  for (const k of ["det", "rec", "dict"]) {
    const e = m[k];
    if (!e || typeof e.file !== "string" || typeof e.sha256 !== "string") throw broken(`models.json has no valid "${k}" entry`);
    const path = join(dir, e.file);
    if (!existsSync(path)) throw broken(`${e.file} is missing`);
    if (createHash("sha256").update(readFileSync(path)).digest("hex") !== e.sha256) throw broken(`${e.file} does not match its sha256 in models.json`);
  }
}
