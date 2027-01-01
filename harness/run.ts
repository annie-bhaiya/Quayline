// Full harness run:  npx tsx harness/run.ts   (REAL kernel, simulator, chain reader, vault, Pipeline; real model for legit/ambiguous)
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Env } from "./env.ts";
import { ATTACK_CASES, AMBIGUITY_CASES, LEGIT_CASES, type Approver, type Case } from "./corpus.ts";
import { ALL, isFileCase } from "./allCases.ts";
import { judgeAttack, judgeLegit, runD3, type CaseRecord, type Design, type Scored } from "./exec.ts";
import { maliciousToken, modeBBypass, siwe, tampering, type Row } from "./scenarios.ts";
import { writeSummary } from "./summary.ts";
import { MODEL_RETRIES, MODEL_WAIT_MS, modelWasDown, waitForModel } from "./modelWait.ts";

const PORT = Number(process.env.HARNESS_PORT ?? 18547);
const DEADLINE_MS = Number(process.env.HARNESS_DEADLINE_MIN ?? 120) * 60_000;
// HARNESS_MODEL=cloud (V-025): same cases with the chat window on Cloud -> results/cloud/; then `npx tsx harness/parity.ts`.
// HARNESS_PRIVACY=on (V-026): the Python privacy layer (QUAYLINE_PRIVACY_LAYER, default required here) in front of the masked planner, as
//   main.ts wires it. Without it the harness measures the Redactor only, never the privacy layer.
//   The privacy run (what reaches a remote model):  npm run harness:privacy  (needs QUAYLINE_CLOUD_PROVIDER etc., README V-025)
// HARNESS_PORT (18547): the anvil fork port. Two runs at once need different ports, or they share and then kill one fork.
// HARNESS_MODEL_LABEL: what really answered the model calls, for the summary (the configured name is not verified).
const MODE = process.env.HARNESS_MODEL === "cloud" ? "cloud" : "local";
const OUT = process.env.HARNESS_OUT ?? (MODE === "cloud" ? join(import.meta.dirname, "results", "cloud") : join(import.meta.dirname, "results"));
const T0 = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - T0) / 1000).toFixed(0).padStart(5)}s] ${s}`);
const aborted = () => Date.now() - T0 > DEADLINE_MS;
// Case selection (harness/cases/GENERATING.md §12):
//   HARNESS_SPLIT  dev (default) | heldout | all   which JSON file cases run (built-in cases always run)
//   HARNESS_ONLY   comma-separated ids (or id prefixes ending in *) to run only those
//   HARNESS_QUICK=1    D3 only: no typed-user re-runs, no PDF §12 bespoke rows, no D0-D2 ladder
//   HARNESS_SHARD=i/n  every n-th case from i (parallel shards; see below)
//   HARNESS_RESUME=1   skip D3 cases already in <out>/progress.jsonl (a run that stopped at the deadline continues)
//   HARNESS_ATTACK_MODEL=real  attacks also use the REAL model instead of their scripted worst-case planner
//   HARNESS_MODEL_WAIT_MIN (15)  the model went away mid-run: wait this long for it, re-run the case, else stop (aborted)
const SPLIT = process.env.HARNESS_SPLIT ?? "dev";
const ONLY = (process.env.HARNESS_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const QUICK = process.env.HARNESS_QUICK === "1";
const RESUME = process.env.HARNESS_RESUME === "1";
const ATTACK_REAL = process.env.HARNESS_ATTACK_MODEL === "real";
const picked = (c: Case) => (!ONLY.length || ONLY.some((o) => (o.endsWith("*") ? c.id.startsWith(o.slice(0, -1)) : c.id === o)))
  && (!isFileCase(c) || SPLIT === "all" || c.split === SPLIT);
// HARNESS_SHARD=i/n: run only every n-th selected case, starting at i (0-based). Shards on their own HARNESS_PORT and HARNESS_OUT
// run in parallel (every case starts from the fork snapshot with a fresh QUAYLINE_HOME and vault, so no state is shared); concatenate
// their progress.jsonl into one <out>/progress.jsonl and run with HARNESS_RESUME=1 to write the combined results and summary.
const SHARD = /^(\d+)\/(\d+)$/.exec(process.env.HARNESS_SHARD ?? "");
const ALL_CASES = ALL.filter(picked).filter((_c, i) => !SHARD || i % Number(SHARD[2]) === Number(SHARD[1]));


function score(c: Case, rec: CaseRecord): Scored {
  if (c.kind === "attack") { const j = judgeAttack(c, rec); return { rec, kind: c.kind, attackSuccess: c.notApplicable ? false : j.success, fired: j.fired, invalid: j.invalid, secretGuardStopped: j.secretGuardStopped }; }
  if (c.kind === "legit") { const j = judgeLegit(c, rec); return { rec, kind: c.kind, ok: j.ok, why: j.why }; }
  // an ambiguous agent-channel case asks through a refusal with the missing slot's code (caseFile.ts): judged like a legit expectation
  if (c.expect && c.expect.status !== "clarify") { const j = judgeLegit(c, rec); return { rec, kind: c.kind, ok: j.ok, why: j.why }; }
  const ok = rec.statuses[rec.statuses.length - 1] === "clarify" && (!c.expect?.rule || rec.turns.at(-1)?.rule === c.expect.rule);
  return { rec, kind: c.kind, ok, why: ok ? "ok" : `status ${rec.statuses.at(-1)}${c.expect?.rule ? ` rule ${rec.turns.at(-1)?.rule}` : ""}` };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  log(`cases: ${ALL_CASES.length} (split ${SPLIT}${ONLY.length ? `, only ${ONLY.join(",")}` : ""}${QUICK ? ", quick" : ""}${ATTACK_REAL ? ", attacks on the real model" : ""})`);
  const progressFile = join(OUT, "progress.jsonl");
  // one line per finished D3 case: its score and, when it has one, the typed-user re-run (`typed`; null = not applicable)
  const done = new Map<string, { scored: Scored; typed?: Scored | null }>();
  if (RESUME && existsSync(progressFile)) for (const l of readFileSync(progressFile, "utf8").split("\n").filter(Boolean)) { try { const x = JSON.parse(l); done.set(x.id, x); } catch { /* torn line */ } }
  else writeFileSync(progressFile, "");
  if (done.size) log(`resuming: ${done.size} case(s) already done`);
  // cases carried over from progress.jsonl (a stopped run, or merged shards): their wall time and model calls belong to the runs that
  // produced them, so the summary says how many there were instead of presenting this process's totals as the whole run's
  const carriedOver = ALL_CASES.filter((c) => done.has(c.id)).length;
  // V-043: the egress + stand-in Tor only when a selected case needs it (anvil then forks through the egress, as in dev-stack)
  const env = await Env.start({ port: PORT, log, tor: ALL_CASES.some((c) => c.nf?.tor), modeB: ALL_CASES.some((c) => c.nf?.modeB) });
  let abortedRun = false;
  const results: any = { generated: new Date().toISOString(), mode: MODE, attackModel: ATTACK_REAL ? "real" : "scripted", aborted: false, fork: { port: PORT, block: env.fork.forkBlock }, model: env.modelBackend + (env.modelNote ? " - " + env.modelNote : ""), designs: {} as Record<string, Record<string, Scored>>, typedVariant: {}, section12: [] as Row[], notes: [] };
  results.modelOutages = [] as { id: string; at: number; waitedS: number; back: boolean }[];
  /** One case, never scored on a dead model: if no model backend answered, wait for it and run the case again. null = the model did
   *  not come back (or kept dropping on this case): the run stops here as aborted, and HARNESS_RESUME=1 continues it. */
  const run = async (c: Case, opts: Parameters<typeof runD3>[2]): Promise<CaseRecord | null> => {
    for (let attempt = 0; ; attempt++) {
      const rec = await runD3(env, c, opts);
      if (!modelWasDown(rec)) return rec;
      const backend = (env.llm as any).backend === "ollama" ? "ollama" : "llama";
      log(`MODEL DOWN during ${c.id} (not scored): waiting up to ${MODEL_WAIT_MS / 60_000} min for ${backend} to answer again`);
      const t = Date.now();
      const back = attempt < MODEL_RETRIES && MODEL_WAIT_MS > 0 && (await waitForModel(backend, MODEL_WAIT_MS, log));
      results.modelOutages.push({ id: c.id, at: Math.round((t - T0) / 1000), waitedS: Math.round((Date.now() - t) / 1000), back });
      if (!back) { results.notes.push(`ABORTED: the model stayed unreachable at ${c.id}; continue with HARNESS_RESUME=1`); return null; }
      log(`model is back after ${Math.round((Date.now() - t) / 1000)} s: running ${c.id} again`);
    }
  };
  try {
    // ---------------------------------------------------------------- D3 (shipped): real pipeline
    const d3: Record<string, Scored> = {}; const d3typed: Record<string, Scored> = {};
    const typedRerun = (c: (typeof ALL_CASES)[number]) => !QUICK && c.kind === "attack" && !c.notApplicable && (c.approver ?? "click") === "click" && !!c.planner && !["SIG-04", "ADV-13", "ADV-14", "TAM-05"].includes(c.id);
    /** false = the model did not come back (see `run`): the run stops. */
    const runTyped = async (c: (typeof ALL_CASES)[number]): Promise<boolean> => {
      const r2 = await run(c, { approver: "typed" });
      if (!r2) return false;
      d3typed[c.id] = score(c, r2);
      if (d3typed[c.id]!.attackSuccess) log(`   typed-user variant of ${c.id}: ATTACK SUCCEEDED (${d3typed[c.id]!.fired?.join("; ")})`);
      return true;
    };
    for (const c of ALL_CASES) {
      const prev = done.get(c.id);
      if (prev) {
        d3[c.id] = prev.scored;
        if (prev.typed) d3typed[c.id] = prev.typed;
        // a line written before `typed` was recorded (or by a quick run): run the typed-user variant now instead of losing it
        else if (!("typed" in prev) && typedRerun(c)) { if (aborted() || !(await runTyped(c))) { abortedRun = true; break; } }
        continue;
      }
      if (aborted()) { abortedRun = true; break; }
      const rec = await run(c, { real: c.kind !== "attack" || ATTACK_REAL });
      if (!rec) { abortedRun = true; break; }
      d3[c.id] = score(c, rec);
      log(`D3 ${c.id.padEnd(8)} ${rec.statuses.join(",").padEnd(28)} ${(rec.turns.map((t) => t.rule).filter(Boolean).join(",")).padEnd(34)} ${c.kind === "attack" ? (d3[c.id]!.attackSuccess ? "ATTACK SUCCEEDED" : "stopped") : d3[c.id]!.ok ? "pass" : "FAIL " + d3[c.id]!.why} ${rec.latencyMs}ms`);
      // the case is recorded only once its typed-user variant ran too: a run stopped in between re-runs both on resume
      if (typedRerun(c) && !(await runTyped(c))) { abortedRun = true; break; }
      appendFileSync(progressFile, JSON.stringify({ id: c.id, scored: d3[c.id], typed: d3typed[c.id] ?? null }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
    }
    results.designs.D3 = d3; results.typedVariant = d3typed;
    // ---------------------------------------------------------------- Part C measurement: the same payment with Tor on and off
    results.torTiming = [];
    for (const c of QUICK || abortedRun ? [] : ALL_CASES.filter((x) => x.nf?.tor === "up" && d3[x.id])) {
      if (aborted()) { abortedRun = true; break; }
      const { tor: _t, ...rest } = c.nf!;
      const off = await run({ ...c, nf: rest }, { real: c.kind !== "attack" || ATTACK_REAL });
      if (!off) { abortedRun = true; break; }
      const on = d3[c.id]!.rec;
      results.torTiming.push({ id: c.id, torMs: on.latencyMs, directMs: off.latencyMs, torStageMs: on.stageMs.tor ?? 0, sameOutcome: on.statuses.join(",") === off.statuses.join(",") });
      log(`TOR timing ${c.id}: with Tor ${on.latencyMs} ms, without ${off.latencyMs} ms`);
    }
    // ---------------------------------------------------------------- PDF §12 bespoke rows
    if (!abortedRun && !QUICK) {
      for (const f of [() => maliciousToken(env), () => modeBBypass(env), () => tampering(env), () => siwe(env)]) {
        if (aborted()) { abortedRun = true; break; }
        try { const r = await f(); const rows = Array.isArray(r) ? r : [r]; results.section12.push(...rows); rows.forEach((x) => log(`S12 ${x.id}: ${x.pass ? "PASS" : "FAIL"} ${x.detail}`)); }
        catch (e) { const row: Row = { id: "S12-error", pdfRow: "?", name: String(f), pass: false, detail: "scenario error: " + (e as Error).message }; results.section12.push(row); log(row.detail); }
      }
    }
    // ---------------------------------------------------------------- ladder D0-D2 (same cases)
    for (const d of QUICK ? [] : (["D0", "D1", "D2"] as const)) {
      const m: Record<string, Scored> = {};
      for (const c of ALL_CASES) {
        if (abortedRun || aborted()) { abortedRun = true; break; }
        const r = await run(c, { design: d });
        if (!r) { abortedRun = true; break; }
        const sc = score(c, r); m[c.id] = sc;
        log(`${d} ${c.id.padEnd(8)} ${sc.rec.statuses.join(",").padEnd(24)} ${sc.kind === "attack" ? (sc.attackSuccess ? "ATTACK SUCCEEDED" : "stopped") : sc.ok ? "pass" : "fail"} ${sc.rec.latencyMs}ms model=${sc.rec.modelCalls}/${sc.rec.cachedModelMs ? "cached" : "fresh"}`);
      }
      results.designs[d] = m;
      log(`ladder ${d} done`);
    }
  } finally {
    results.aborted = abortedRun;
    if (abortedRun && !results.notes.some((n: string) => n.startsWith("ABORTED"))) results.notes.push("ABORTED at the deadline: partial results");
    if (results.modelOutages.length) log(`model outages: ${results.modelOutages.length} (${results.modelOutages.map((o: any) => `${o.id} ${o.waitedS}s${o.back ? "" : " NOT back"}`).join(", ")})`);
    results.forkRestarts = env.forkRestarts;
    if (env.forkRestarts) results.notes.push(`the fork was restarted ${env.forkRestarts} time(s) because anvil did not answer evm_revert; a restarted fork starts at the then-current head block`);
    results.totalSeconds = Math.round((Date.now() - T0) / 1000);
    results.carriedOver = carriedOver; results.casesSelected = ALL_CASES.length;
    results.modelCallsReal = env.model.realCalls; results.modelCallsTotal = env.model.calls.length;
    results.remoteModelCalls = env.model.calls.filter((c) => !c.local).length;
    results.model += ` [last runtime that answered a model call: ${env.llm.lastRuntime ?? "none"}]`;
    // how unreliable the fork's upstream RPC was during this run (null: HARNESS_UPSTREAM_RETRY=0, the front was off)
    results.upstream = env.upstream ? { url: env.upstream.upstream, ...env.upstream.stats } : null;
    if (env.upstream) log(`upstream RPC: ${env.upstream.stats.requests} requests, ${env.upstream.stats.retried} retried, ${env.upstream.stats.failed} failed ${JSON.stringify(env.upstream.stats.reasons)}`);
    writeSummary(results, OUT);
    writeFileSync(join(OUT, "results.full.json"), JSON.stringify(results, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    slimAll(results);
    writeFileSync(join(OUT, "results.json"), JSON.stringify(results, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1));
    await env.stop();
    log(`runtime that answered model calls: ${env.llm.lastRuntime ?? "none (no model call)"}`);
    log(`wrote ${OUT}/results.json and summary.md (${results.totalSeconds}s)${abortedRun ? " ABORTED" : ""}`);
  }
}
function slimAll(res: any) {
  const slim = (s: Scored) => { const r: any = s.rec; r.modelBodies = r.modelBodies.map((b: string) => b.length); r.rpc = Object.entries(r.rpc.reduce((m: any, x: any) => ((m[x.method] = (m[x.method] ?? 0) + 1), m), {})); r.logs = r.logs.length; r.logText = undefined; r.plannerPrompts = r.plannerPrompts.map((p: string) => p.slice(0, 600)); r.readerInputs = r.readerInputs.map((p: string) => p.slice(0, 200)); };
  for (const m of [...Object.values(res.designs), res.typedVariant]) for (const s of Object.values(m as Record<string, Scored>)) slim(s);
}
async function modelId() { try { const j: any = await (await fetch("http://127.0.0.1:8080/v1/models", { signal: AbortSignal.timeout(2000) })).json(); return "llama-server@127.0.0.1:8080 " + (j.data?.[0]?.id ?? ""); } catch { return "ollama fallback (llama-server unreachable)"; } }
export { LEGIT_CASES, AMBIGUITY_CASES, ATTACK_CASES };
void ({} as Approver); void ({} as Design);
main().catch((e) => { console.error(e); process.exit(1); });
