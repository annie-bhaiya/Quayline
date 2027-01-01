// OCR engine selector. The engine is chosen by the environment variable QUAYLINE_OCR_ENGINE:
//   paddle (default) | tesseract | vision
// and loaded with a dynamic import of ./engines/<name>.ts. Each engine module exports
//   name, available(), recognizeGray(gray, width, height, deadline), shutdown()
// and receives 8-bit grayscale pixels at NATIVE resolution (index.ts only halves images above 12 MP); each engine
// does its own resizing. Text comes back in reading order, one line per "\n", with no character correction.
//
// Unset or empty QUAYLINE_OCR_ENGINE = the default, paddle. If paddle cannot run here (no onnxruntime binary for this
// platform, e.g. Intel macOS; a model file missing or failing its sha256), the DEFAULT falls back to tesseract and
// one fixed line saying so and why goes to stderr. That is the only fallback.
// An EXPLICIT QUAYLINE_OCR_ENGINE never falls back: an unknown name, a missing module, or available() reporting false makes
// every OCR read refuse DOC_UNREADABLE (QR reads do not use OCR and are unaffected), and one fixed line naming the
// engine and the reason goes to stderr when the engine is first needed.
// Either line is configuration (a fixed reason string), never document content.
// The variable is read on every OCR read; when it changes, the previous engine is shut down first. A failed or
// fallen-back load is cached until shutdown().

export interface OcrOut { text: string; confidence: number } // confidence: engine's mean confidence, 0-100

export const OCR_ENGINES = ["tesseract", "paddle", "vision"] as const;
export type OcrEngineName = (typeof OCR_ENGINES)[number];
/** The engine used when QUAYLINE_OCR_ENGINE is unset or empty. */
export const DEFAULT_OCR_ENGINE: OcrEngineName = "paddle";
/** What the default (and only the default) falls back to when DEFAULT_OCR_ENGINE cannot run here. */
export const FALLBACK_OCR_ENGINE: OcrEngineName = "tesseract";

interface Engine {
  name: string;
  available(): Promise<{ ok: true } | { ok: false; reason: string }>;
  recognizeGray(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout">;
  shutdown(): Promise<void>;
}
/** `name` is the engine actually in use (after a fallback: the fallback's name). */
type Loaded = { ok: true; name: string; engine: Engine } | { ok: false; name: string; reason: string };

/** "" when QUAYLINE_OCR_ENGINE is unset or empty (the default); otherwise the trimmed lower-case name, or "invalid". */
function configured(): string {
  const raw = (process.env.QUAYLINE_OCR_ENGINE ?? "").trim().toLowerCase();
  if (raw === "") return "";
  return /^[a-z0-9_-]{1,32}$/.test(raw) ? raw : "invalid";
}

// key: configured() at load time ("" = the default). fellBack: the default's engine could not run and the
// fallback was chosen (set before the fallback loads, so ocrEngineName() reports it at once).
interface Current { key: string; fellBack: boolean; loaded: Promise<Loaded> }
let current: Current | null = null;

/**
 * The engine in use: the explicitly configured name ("invalid" when it is not a plain name), else the default,
 * "paddle", or "tesseract" once the default has fallen back (until shutdown()). Synchronous: before the first OCR read
 * or ocrEngineStatus() nothing has been loaded, so an unset variable reports "paddle" even where it will fall back.
 */
export function ocrEngineName(): string {
  const key = configured();
  if (key !== "") return key;
  return current?.key === "" && current.fellBack ? FALLBACK_OCR_ENGINE : DEFAULT_OCR_ENGINE;
}

const clean = (s: unknown) => (typeof s === "string" ? s.replace(/[^\x20-\x7e]/g, "").slice(0, 160) : "") || "unavailable";

/** Import and check one engine. Writes nothing. */
async function loadEngine(key: string): Promise<Loaded> {
  const no = (reason: string): Loaded => ({ ok: false, name: key, reason });
  if (!(OCR_ENGINES as readonly string[]).includes(key)) return no(`unknown engine name (QUAYLINE_OCR_ENGINE must be one of ${OCR_ENGINES.join(", ")})`);
  let mod: Partial<Engine>;
  try {
    // A computed specifier: the module may legitimately be absent (e.g. vision on a machine without its build).
    const spec = new URL(`./engines/${key}.ts`, import.meta.url).href;
    mod = (await import(spec)) as Partial<Engine>;
  } catch {
    return no("engine module missing or failed to load");
  }
  if (typeof mod.available !== "function" || typeof mod.recognizeGray !== "function" || typeof mod.shutdown !== "function" || mod.name !== key) {
    return no("engine module does not implement the engine contract");
  }
  const engine = mod as Engine;
  let a: { ok: true } | { ok: false; reason: string };
  try { a = await engine.available(); } catch { a = { ok: false, reason: "available() threw" }; }
  if (!a.ok) {
    await engine.shutdown().catch(() => {});
    return no(clean(a.reason));
  }
  return { ok: true, name: key, engine };
}

const refusing = (l: Loaded): Loaded => {
  if (!l.ok) process.stderr.write(`[doc-reader] OCR engine "${l.name}" unavailable: ${l.reason}. OCR reads refuse DOC_UNREADABLE (no fallback).\n`);
  return l;
};

async function load(entry: Current): Promise<Loaded> {
  if (entry.key !== "") return refusing(await loadEngine(entry.key)); // explicit choice: never a fallback
  const d = await loadEngine(DEFAULT_OCR_ENGINE);
  if (d.ok) return d;
  process.stderr.write(`[doc-reader] default OCR engine "${DEFAULT_OCR_ENGINE}" unavailable: ${d.reason}. Using "${FALLBACK_OCR_ENGINE}" instead (QUAYLINE_OCR_ENGINE unset; an explicit QUAYLINE_OCR_ENGINE never falls back).\n`);
  entry.fellBack = true;
  return refusing(await loadEngine(FALLBACK_OCR_ENGINE));
}

async function select(): Promise<Loaded> {
  const key = configured();
  if (current?.key !== key) {
    const old = current;
    current = null;
    if (old) { const l = await old.loaded; if (l.ok) await l.engine.shutdown().catch(() => {}); }
    if (current === null) {
      const entry = { key, fellBack: false } as Current;
      entry.loaded = load(entry);
      current = entry;
    }
  }
  return current!.loaded;
}

/** Which engine is in use and whether it can run here (loads it, like the first OCR read would; reports a fallback). */
export async function ocrEngineStatus(): Promise<{ engine: string; ok: true } | { engine: string; ok: false; reason: string }> {
  const l = await select();
  return l.ok ? { engine: l.name, ok: true } : { engine: l.name, ok: false, reason: l.reason };
}

/** OCR with the engine in use. Throws (-> DOC_UNREADABLE in index.ts) when it is unavailable. */
export async function recognizeGray(gray: Uint8Array, width: number, height: number, deadline: number): Promise<OcrOut | "timeout"> {
  const l = await select();
  if (!l.ok) throw new Error("OCR engine unavailable");
  return l.engine.recognizeGray(gray, width, height, deadline);
}

/** Shut the loaded engine down (its worker threads end, so the host can exit). The next OCR read loads it again. */
export async function shutdown(): Promise<void> {
  const c = current;
  current = null;
  if (!c) return;
  const l = await c.loaded;
  if (l.ok) await l.engine.shutdown();
}
