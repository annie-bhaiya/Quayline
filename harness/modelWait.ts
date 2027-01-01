// The local model going away mid-run (llama-server crashed, restarted, or was busy loading) is the rig's problem, not the
// product's: a case that met it is not scored. The run waits for the model to answer again and re-runs that case; if it does not
// come back in time, the run stops as aborted (continue it later with HARNESS_RESUME=1). 29 Nov report: 16 cases in Run Q and
// 16 in Run F were scored as product failures with "The local model is not reachable".
import { MODEL_UNREACHABLE } from "../packages/orchestrator/src/llm.ts";
import type { CaseRecord } from "./exec.ts";

/** HARNESS_MODEL_WAIT_MIN (15): how long to wait for the model to come back before the run stops. 0 = do not wait. */
export const MODEL_WAIT_MS = Number(process.env.HARNESS_MODEL_WAIT_MIN ?? 15) * 60_000;
/** How many times one case is re-run after the model came back (it may drop again on the same case). */
export const MODEL_RETRIES = 2;
const POLL_MS = 5_000;

/** True if a stage of this case failed because no model backend answered (not a bad answer: an empty or non-JSON reply is the
 *  model's own behaviour and stays scored). */
export function modelWasDown(rec: CaseRecord): boolean {
  return rec.stageErrors.some((e) => e.message.startsWith(MODEL_UNREACHABLE));
}

/** The backend the run uses answers its health check: llama-server /health (200 only once the model is loaded), Ollama /api/tags. */
export async function modelUp(backend: "llama" | "ollama"): Promise<boolean> {
  const url = backend === "ollama"
    ? (process.env.QUAYLINE_OLLAMA_URL ?? "http://127.0.0.1:11434") + "/api/tags"
    : (process.env.QUAYLINE_LLAMA_URL ?? "http://127.0.0.1:8080") + "/health";
  try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

/** Poll until the model answers, up to `maxMs`. Logs once a minute so a waiting run is visibly waiting, not hung. */
export async function waitForModel(backend: "llama" | "ollama", maxMs: number, log: (s: string) => void): Promise<boolean> {
  const t0 = Date.now();
  let said = 0;
  while (Date.now() - t0 < maxMs) {
    if (await modelUp(backend)) return true;
    const min = Math.floor((Date.now() - t0) / 60_000);
    if (min > said) { said = min; log(`   still waiting for the model (${min} of ${Math.round(maxMs / 60_000)} min)`); }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return modelUp(backend);
}
