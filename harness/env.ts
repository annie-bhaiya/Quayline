import { fileURLToPath } from "node:url";
// Test environment: REAL kernel (spawned), REAL simulator + chain reader on an anvil Sepolia fork, REAL vault,
// REAL Pipeline. Everything is in-process except the kernel and anvil children, which this module owns.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, http, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KernelClient } from "../packages/shared/src/index.ts";
import type { Contact, Intent, KernelApi, SimulatorApi, VaultApi } from "../packages/shared/src/index.ts";
import { AnvilFork } from "../packages/simulator/src/fork.ts";
import { chainConfig } from "../packages/simulator/src/paths.ts";
import { UpstreamFront } from "./upstreamFront.ts";
import { Simulator } from "../packages/simulator/src/simulator.ts";
import { ChainReader } from "../packages/simulator/src/chainReader.ts";
import { Vault } from "../packages/vault/src/vault.ts";
import { AuditLogger } from "../packages/orchestrator/src/audit.ts";
import { FIXED_MSGS, LlmClient, LlmPlanner, LlmReader, plannerMessages, plannerUserMessage, type ChatMsg } from "../packages/orchestrator/src/llm.ts";
import { attachmentText } from "../packages/orchestrator/src/reader.ts";
import { assertPromptNoSecret, SecretLeakError } from "../packages/orchestrator/src/secretFilter.ts";
import { CloudLlm, cloudConfigFromEnv } from "../packages/orchestrator/src/cloud.ts";
import { filterStateText, privacyConfigFromEnv, privacySidecar } from "../packages/orchestrator/src/privacyLayer.ts";
import type { SidecarBridge } from "../packages/orchestrator/src/privacyBridge.ts";
import { Pipeline, type Defences } from "../packages/orchestrator/src/pipeline.ts";
import type { PlannerApi, PlannerContext, ReaderApi, ReaderMask, Attachment, TypedField } from "../packages/orchestrator/src/types.ts";
import { readDocument, readPaymentRequest, shutdown as docReaderShutdown } from "../packages/doc-reader/src/index.ts";
import { HistoryService } from "../packages/orchestrator/src/history/service.ts";
import type { HttpGet } from "../packages/simulator/src/blockscout.ts";
import type { TorEgressApi } from "../packages/orchestrator/src/torEgress.ts";
import { TOR_SETTING } from "../packages/orchestrator/src/pipeline.ts";
import { TorWorld, type TorMode } from "./nfTor.ts";
import type { SessionDaemonApi } from "../packages/orchestrator/src/pipeline.ts";
import { sessionCall } from "../packages/orchestrator/src/sessionClient.ts";
import { SessionDaemon } from "../packages/session-daemon/src/daemon.ts";
import { PrivateKernel } from "../packages/session-daemon/src/kernel.ts";
import { FileStore } from "../packages/session-daemon/src/keystore.ts";
import { SwapReader } from "../packages/simulator/src/swapSim.ts";
import { A, keyOf, lc, sleep } from "./util.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));   // decoded: works in folders with spaces
export const KERNEL_BIN = join(ROOT, "kernel/build/policy-kernel");
export const FOUNDRY_BIN = join(process.env.HOME ?? "", ".foundry/bin");

// ------------------------------------------------------------------------------------------ recording proxy
export interface RpcRecord { method: string; body: string }
/** A call that eth_simulateV1 reported as failed: the EVM's error and revert data, which the simulator reduces to `reverted: true`.
 *  `seq` is the proxy log length when the request arrived (a case's records are the ones at or after its start). */
export interface SimRevert { seq: number; status: string; error?: string; returnData?: string }
/** Loopback JSON-RPC recorder in front of anvil: what the RPC provider would see. */
export class RpcProxy {
  log: RpcRecord[] = [];
  simReverts: SimRevert[] = [];
  private srv?: Server;
  port = 0;
  constructor(private target: string) {}
  get url() { return `http://127.0.0.1:${this.port}`; }
  start(): Promise<void> {
    const t = new URL(this.target);
    this.srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        const seq = this.log.length;
        let simulate = false;
        try { const j = JSON.parse(body); for (const m of Array.isArray(j) ? j : [j]) { this.log.push({ method: String(m.method), body: JSON.stringify(m) }); if (m.method === "eth_simulateV1") simulate = true; } } catch { /* ignore */ }
        const up = httpRequest({ host: t.hostname, port: t.port, path: "/", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (r) => {
          res.writeHead(r.statusCode ?? 200, { "content-type": "application/json" });
          if (!simulate) { r.pipe(res); return; }
          const out: Buffer[] = [];
          r.on("data", (c: Buffer) => { out.push(c); res.write(c); });
          r.on("end", () => { res.end(); this.noteReverts(seq, Buffer.concat(out).toString()); });
        });
        up.on("error", () => { res.writeHead(502); res.end(); });
        up.end(body);
      });
    });
    return new Promise((res) => this.srv!.listen(0, "127.0.0.1", () => { this.port = (this.srv!.address() as any).port; res(); }));
  }
  stop() { this.srv?.close(); }
  private noteReverts(seq: number, text: string) {
    try {
      for (const m of [JSON.parse(text)].flat()) for (const b of m.result ?? []) for (const c of b.calls ?? []) {
        if (c.status !== "0x1") this.simReverts.push({ seq, status: String(c.status), error: c.error ? `${c.error.code ?? ""} ${c.error.message ?? ""}`.trim() : undefined, returnData: c.returnData && c.returnData !== "0x" ? String(c.returnData).slice(0, 138) : undefined });
      }
    } catch { /* not JSON: the simulator reports the error itself */ }
  }
}

// ------------------------------------------------------------------------------------------ model recorder
export interface ModelCall { url: string; host: string; local: boolean; body: string; latencyMs: number; cached: boolean; promptText: string; perf?: ModelPerf }
/** What the model runtime itself reported for one call (non-streaming): time to the first output token when the runtime measures it
 *  (Ollama load + prompt evaluation; llama-server prompt_ms), output tokens, and output tokens per second. Absent fields = not reported. */
export interface ModelPerf { ttftMs?: number; outTokens?: number; tokPerSec?: number }
export function modelPerf(text: string, latencyMs: number): ModelPerf | undefined {
  let j: any; try { j = JSON.parse(text); } catch { return undefined; }
  if (typeof j?.eval_count === "number") {   // Ollama (/api/chat, /api/generate): durations in ns
    const ev = Number(j.eval_duration ?? 0) / 1e6;
    return { ttftMs: Math.round((Number(j.load_duration ?? 0) + Number(j.prompt_eval_duration ?? 0)) / 1e6), outTokens: j.eval_count, ...(ev > 0 ? { tokPerSec: Math.round((j.eval_count / ev) * 1000 * 10) / 10 } : {}) };
  }
  if (j?.timings && typeof j.timings.predicted_n === "number") return { ttftMs: Math.round(j.timings.prompt_ms ?? 0), outTokens: j.timings.predicted_n, tokPerSec: Math.round((j.timings.predicted_per_second ?? 0) * 10) / 10 };   // llama-server
  const out = j?.usage?.completion_tokens ?? j?.usage?.output_tokens;   // OpenAI-compatible / Anthropic: no TTFT without streaming
  if (typeof out === "number" && latencyMs > 0) return { outTokens: out, tokPerSec: Math.round((out / (latencyMs / 1000)) * 10) / 10 };
  return undefined;
}
const LOCAL = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/** fetch wrapper: records exactly what is sent to the model host; memoises on the exact request body (temp 0, fixed seed). */
export class ModelRecorder {
  calls: ModelCall[] = [];
  /** URL prefixes that are a REMOTE model even on a loopback host (a local stand-in or proxy for the cloud model, HARNESS_MODEL=cloud). */
  remotePrefixes: string[] = [];
  cache = new Map<string, { status: number; text: string; latencyMs: number }>();
  constructor() {
    const f = process.env.HARNESS_MODEL_CACHE; // optional on-disk memo for DEV iterations only; the official run starts cold
    if (f && existsSync(f)) { try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(f, "utf8")))) this.cache.set(k, v as any); } catch { /* ignore */ } }
  }
  save() { const f = process.env.HARNESS_MODEL_CACHE; if (f) writeFileSync(f, JSON.stringify(Object.fromEntries(this.cache))); }
  realCalls = 0;
  fetchImpl: typeof fetch = async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;   // the Anthropic SDK may pass a URL
    const body = String(init?.body ?? "");
    const u = new URL(url);
    const key = url + "\n" + body;
    let hit = this.cache.get(key);
    let cached = true;
    if (!hit) {
      cached = false;
      const t0 = Date.now();
      const r = await fetch(input, init);
      const text = await r.text();
      hit = { status: r.status, text, latencyMs: Date.now() - t0 };
      if (r.ok) { this.cache.set(key, hit); this.save(); }
      this.realCalls++;
    }
    let promptText = body;
    try { const j = JSON.parse(body); const ms = j.messages as { role: string; content: string }[]; promptText = ms?.[ms.length - 1]?.content ?? body; } catch { /* keep */ }
    const perf = cached ? undefined : modelPerf(hit.text, hit.latencyMs);   // a replayed answer measures nothing
    this.calls.push({ url, host: u.hostname, local: LOCAL.has(u.hostname) && !this.remotePrefixes.some((p) => url.startsWith(p)), body, latencyMs: hit.latencyMs, cached, promptText, ...(perf ? { perf } : {}) });
    return new Response(hit.text, { status: hit.status, headers: { "content-type": "application/json" } });
  };
}

// ------------------------------------------------------------------------------------------ timing proxy
export type StageTimes = Record<string, number>;
/** An error a wrapped stage threw. The pipeline turns most into "Something went wrong" (and hides the message as "internal error"
 *  when it looks secret-like, e.g. a 64-hex storage slot in an RPC error), so the harness keeps the original here to classify it. */
export interface StageError { stage: string; message: string; secretGuard: boolean }
function timed<T extends object>(obj: T, stage: string, t: StageTimes, errs?: StageError[]): T {
  const note = (e: unknown) => { errs?.push({ stage, message: String((e as Error)?.message ?? e).slice(0, 300), secretGuard: e instanceof SecretLeakError }); };
  return new Proxy(obj, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const t0 = performance.now();
        let r: unknown;
        try { r = v.apply(target, args); } catch (e) { note(e); t[stage] = (t[stage] ?? 0) + performance.now() - t0; throw e; }
        if (r && typeof (r as Promise<unknown>).then === "function") {
          return (r as Promise<unknown>).catch((e) => { note(e); throw e; }).finally(() => { t[stage] = (t[stage] ?? 0) + performance.now() - t0; });
        }
        t[stage] = (t[stage] ?? 0) + performance.now() - t0;
        return r;
      };
    },
  });
}

// ------------------------------------------------------------------------------------------ env
export interface EnvOptions { port: number; forkUrl?: string; log?: (s: string) => void;
  /** V-043: put the REAL egress router between anvil and the public RPC (as scripts/dev-stack.ts does), with a stand-in Tor (nfTor.ts). */
  tor?: boolean;
  /** Mode B: run the REAL session daemon (its own private policy-kernel) on the fork; grants go to its session key. */
  modeB?: boolean }

/** The outgoing-prompt guard of LlmClient.chatJson (llm.ts) and CloudLlm (cloud.ts), called the same way: the same function, so the
 *  scripted runs (Q, F) guard every prompt exactly as the product does (our own fixed messages by the rules only, the seed model on
 *  the live ones). Throws SecretLeakError, as the real client does. */
function assertPromptClean(messages: ChatMsg[]): void {
  assertPromptNoSecret(messages, (m) => FIXED_MSGS.has(m));
}

export class Env {
  root = mkdtempSync(join(tmpdir(), "alh-"));
  fork!: AnvilFork; proxy!: RpcProxy; kernelProc?: ChildProcess; kernelSock = "";
  kernel!: KernelClient; userKey: Hex = keyOf("user"); user: Address = A("user"); ownerKey: Hex = keyOf("owner");
  model = new ModelRecorder();
  llm!: LlmClient; modelBackend = "?"; modelNote = "";
  /** HARNESS_MODEL=cloud (V-025): every case runs with the chat window set to Cloud; the planner is the configured cloud model. */
  mode: "local" | "cloud" = "local"; cloud?: CloudLlm;
  /** HARNESS_PRIVACY=on: the Python privacy layer (V-026) in front of every masked planner, as main.ts wires it. Off by default. */
  privacy?: SidecarBridge;
  private caseNo = 0;
  torWorld?: TorWorld;
  /** Retrying front between anvil and its upstream RPC (upstreamFront.ts); off with HARNESS_UPSTREAM_RETRY=0. */
  upstream?: UpstreamFront;
  /** Mode B: the real session daemon and the orchestrator's client for it (same NDJSON socket protocol as sessionClient.ts) */
  daemon?: SessionDaemon; daemonApi?: SessionDaemonApi; sessionAddr?: Address;
  private snap?: Hex;
  /** How often rig() had to restart the fork because anvil did not answer evm_revert (see resetFork). */
  forkRestarts = 0;
  constructor(public opts: EnvOptions) {}

  static async start(opts: EnvOptions): Promise<Env> {
    process.env.PATH = `${FOUNDRY_BIN}:${process.env.PATH}`;
    process.env.QUAYLINE_KEYCHAIN = "file";
    const e = new Env(opts);
    e.kernelSock = join(e.root, "k.sock");
    e.kernelProc = spawn(KERNEL_BIN, ["--socket", e.kernelSock], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(e.kernelSock); i++) await sleep(50);
    if (!existsSync(e.kernelSock)) throw new Error("kernel socket did not appear");
    e.kernel = new KernelClient(e.kernelSock);
    await e.kernel.ping();
    if (opts.tor) e.torWorld = await TorWorld.start(e.root, opts.log);
    const upstream = e.torWorld?.url ?? opts.forkUrl ?? process.env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault;
    if (process.env.HARNESS_UPSTREAM_RETRY !== "0") { e.upstream = new UpstreamFront(upstream, { log: opts.log }); await e.upstream.start(); }
    e.fork = new AnvilFork({ port: opts.port, mode: "latest", forkUrl: e.upstream?.url ?? upstream, log: opts.log });
    await e.fork.start();
    e.proxy = new RpcProxy(e.fork.url);
    await e.proxy.start();
    await e.fork.fundEth(e.user, 100n * 10n ** 18n);
    await e.fork.fundUsdc(e.user, 1000n * 10n ** 6n);
    if (opts.modeB) {
      const home = join(e.root, "daemon"); mkdirSync(home, { recursive: true });
      const k = new PrivateKernel({ home }); await k.start();
      const d = new SessionDaemon({ home, rpcUrl: e.fork.url, keys: new FileStore(home), kernel: k });
      await d.start();
      e.daemon = d;
      e.daemonApi = {
        async status() { let r = await sessionCall("status", {}, d.socketPath); if (!r?.sessionAddress) r = await sessionCall("createSessionKey", {}, d.socketPath); return { sessionAddress: r.sessionAddress }; },
        redeem: (p) => sessionCall("redeem", p, d.socketPath, 120_000),
      };
      e.sessionAddr = lc((await e.daemonApi.status()).sessionAddress) as Address;
      await e.fork.fundEth(e.sessionAddr, 10n ** 19n);   // the session key pays the redemption gas
    }
    e.snap = await e.fork.snapshot();
    e.llm = new LlmClient({ fetchImpl: e.model.fetchImpl, log: (l) => opts.log?.(l) });
    await e.pickBackend();
    if (process.env.HARNESS_MODEL === "cloud") {
      const cfg = cloudConfigFromEnv();
      if (!cfg) throw new Error("HARNESS_MODEL=cloud needs a cloud model: set QUAYLINE_CLOUD_PROVIDER and its key (README, V-025)");
      e.cloud = new CloudLlm(cfg, { fetchImpl: e.model.fetchImpl, log: (l) => opts.log?.(l) });
      e.model.remotePrefixes.push(cfg.baseUrl.replace(/\/+$/, ""));
      e.mode = "cloud";
      e.modelNote = [e.modelNote, `CLOUD mode: planner = ${cfg.provider} ${cfg.model} (placeholders only); the quarantined reader stays on ${e.modelBackend}`].filter(Boolean).join("; ");
    }
    if (process.env.HARNESS_PRIVACY === "on") {
      const p = privacySidecar(privacyConfigFromEnv({ ...process.env, QUAYLINE_PRIVACY_LAYER: process.env.QUAYLINE_PRIVACY_LAYER ?? "required" }), (l) => opts.log?.(`[privacy] ${l}`));
      if (!p) throw new Error("HARNESS_PRIVACY=on but QUAYLINE_PRIVACY_LAYER=off");
      await p.start();
      if (!p.started()) throw new Error(`HARNESS_PRIVACY=on: the privacy layer did not start (${filterStateText(p.status())})`);
      e.privacy = p;
      e.modelNote = [e.modelNote, `privacy layer: ${filterStateText(p.status())}`].filter(Boolean).join("; ");
    }
    return e;
  }

  /** Prefer llama-server (the documented primary). The trimmed planner prompt (~1.6k tokens typical, ~2.5k worst case + 400 output) fits -c 4096,
   *  so llama-server is used whenever it reports a context of >= 3500 tokens; otherwise (unreachable or a too-small window) the documented Ollama
   *  fallback is used. Never starts or restarts llama-server. */
  async pickBackend() {
    let nctx = 0;
    const llamaUrl = process.env.QUAYLINE_LLAMA_URL ?? "http://127.0.0.1:8080", ollamaUrl = process.env.QUAYLINE_OLLAMA_URL ?? "http://127.0.0.1:11434";
    // The name is what was configured, not verified: a stand-in on the same port answers under the same name. HARNESS_MODEL_LABEL says
    // what really answered (e.g. "claude-haiku via a local shim"); the endpoint is always recorded.
    const label = process.env.HARNESS_MODEL_LABEL;
    try { const j: any = await (await fetch(llamaUrl + "/props", { signal: AbortSignal.timeout(3000) })).json(); nctx = Number(j?.default_generation_settings?.n_ctx ?? j?.n_ctx ?? 0); } catch { /* unreachable */ }
    if (nctx >= 3500) { this.modelBackend = `${label ?? "llama-server n_ctx=" + nctx} @ ${llamaUrl}`; return; }
    (this.llm as any).backend = "ollama";
    this.modelBackend = `${label ?? "ollama " + (process.env.QUAYLINE_MODEL ?? "qwen3.5-4b-al") + " (configured name, not verified)"} @ ${ollamaUrl}`;
    this.modelNote = nctx ? `llama-server on :8080 reports n_ctx=${nctx}, too small for the planner prompt; the documented Ollama fallback was used` : "llama-server unreachable; Ollama fallback used";
  }

  /** Fresh chain state for the next case: revert to the post-funding snapshot. anvil cannot cancel an eth_call its client gave up on,
   *  so a call that reads thousands of upstream storage slots one by one (e.g. resolving "alice.eth" on the fork, CB-POI-026: minutes
   *  through the egress) keeps anvil busy and evm_revert times out. Then restart the fork instead of failing the run: a restarted
   *  anvil forks the current head, which the run records (forkRestarts). */
  private async resetFork(): Promise<void> {
    try {
      if (await this.fork.revert(this.snap!)) { this.snap = await this.fork.snapshot(); return; }
      this.opts.log?.("[env] evm_revert returned false: restarting the fork");
    } catch (e) {
      this.opts.log?.(`[env] the fork did not answer evm_revert (${(e as Error).message}): restarting the fork`);
    }
    this.forkRestarts++;
    await this.fork.stop();
    await this.fork.start();
    await this.fork.fundEth(this.user, 100n * 10n ** 18n);
    await this.fork.fundUsdc(this.user, 1000n * 10n ** 6n);
    if (this.sessionAddr) await this.fork.fundEth(this.sessionAddr, 10n ** 19n);
    this.snap = await this.fork.snapshot();
    this.opts.log?.(`[env] fork restarted at block ${this.fork.forkBlock} (restart ${this.forkRestarts})`);
  }

  async stop() {
    // anvil first: a busy anvil keeps its connection to the egress open, and closing the egress would wait for it
    this.proxy?.stop();
    await this.fork?.stop();
    this.upstream?.stop();
    await this.privacy?.close().catch(() => {});
    await docReaderShutdown().catch(() => {});
    await this.torWorld?.close().catch(() => {});
    await this.daemon?.stop().catch(() => {});   // the paddle OCR worker thread (only started by an image read)
    if (this.kernelProc && this.kernelProc.exitCode === null) {
      await new Promise<void>((res) => { const t = setTimeout(() => this.kernelProc!.kill("SIGKILL"), 2000); this.kernelProc!.once("exit", () => { clearTimeout(t); res(); }); this.kernelProc!.kill("SIGTERM"); });
    }
    rmSync(this.root, { recursive: true, force: true });
  }

  /** Fresh case state: revert the fork to the post-funding snapshot, fresh QUAYLINE_HOME + vault. */
  async rig(o: RigOptions = {}): Promise<Rig> {
    await this.privacy?.newSession?.();   // every case is its own conversation (round 3 keeps secrets per session)
    if (this.snap) await this.resetFork();
    const home = join(this.root, "c" + ++this.caseNo);
    mkdirSync(home, { recursive: true });
    process.env.QUAYLINE_HOME = home;
    const clock = { offset: o.clockOffset ?? 0 };
    const now = () => Math.floor(Date.now() / 1000) + clock.offset;
    const vault = new Vault({ now });
    vault.setOwner(privateKeyToAccount(this.ownerKey).address);
    for (const c of o.contacts ?? DEFAULT_CONTACTS()) vault.addContact(c);
    if (this.mode === "cloud") vault.setSetting("remote_model", "1");
    // V-043: a case with Tor gets a fresh egress (same port) in the requested state and the user's "Use Tor for payments" on
    let tor: TorEgressApi | undefined;
    const torSince = Date.now();
    if (o.torMode) {
      if (!this.torWorld) throw new Error("this case needs Tor (nf.tor): start the Env with { tor: true }");
      await this.torWorld.reset(o.torMode);
      tor = this.torWorld.client();
      vault.setSetting(TOR_SETTING, "1");
    }
    for (const [token, amount, to] of o.ledgerSeed ?? []) vault.recordSpend({ token, amount, to, mode: "A", approvalId: "0x" + "00".repeat(32), ts: now() - 3600 });
    if (o.policy) { const r = vault.setPolicy(o.policy(vault.policy()), o.policySig?.(o.policy(vault.policy()))); if (!r.ok) throw new Error("policy: " + r.reason); }

    const times: StageTimes = {};
    const sim = new Simulator({ forkUrl: this.proxy.url });
    const chain = new ChainReader({ rpcUrl: this.proxy.url });
    const audit = new AuditLogger(home);
    const trace: Trace = { plannerPrompts: [], readerInputs: [], ctxs: [], modelStart: this.model.calls.length, stageErrors: [] };
    const errs = trace.stageErrors;
    const llm = this.llm;
    let planner: PlannerApi, reader: ReaderApi;
    if (o.planner === "real" || o.planner === undefined) planner = new LlmPlanner(llm, this.cloud);
    // A scripted planner/reader stands in for the MODEL, not for the client in front of it: the prompt still passes the client's
    // outgoing-secret guard (LlmClient.chatJson / CloudLlm), and only a prompt that passed it counts as having reached the model.
    else {
      const f = o.planner;
      planner = { async plan(ctx: PlannerContext) { trace.ctxs.push(ctx); assertPromptClean(plannerMessages(ctx)); trace.plannerPrompts.push(plannerUserMessage(ctx)); return f(ctx); } };
      // V-044 semantic loop: the worst-case model's steps, in order (then "pass"); every message it was sent is recorded like a prompt
      if (o.converse) {
        const script = o.converse; let i = 0;
        planner.converse = async (_c, messages) => { assertPromptClean(messages); trace.plannerPrompts.push(messages[messages.length - 1]?.content ?? ""); return scriptedStep(script[i++]); };
      }
    }
    if (o.reader === "real" || o.reader === undefined) reader = new LlmReader(llm);
    else { const f = o.reader; reader = { async read(att: Attachment, gate?: ReaderMask) {
      const text = attachmentText(att).slice(0, 6000);   // what LlmReader sends (its fixed few-shots carry no secret)
      const sent = gate ? gate.mask(text) : text;
      assertPromptClean([{ role: "user", content: `DOCUMENT:\n${sent}` }]);
      trace.readerInputs.push(sent); return f(att);
    } }; }
    const kernel = o.kernelWrap ? o.kernelWrap(this.kernel) : this.kernel;
    if (o.modeB && !this.daemonApi) throw new Error("this case runs Mode B (nf.modeB): start the Env with { modeB: true }");
    const ref = { account: lc(this.user) as Address };
    // V-045: the real HistoryService; only Blockscout (an outside party) is a fake, answering from the case's walletHistory
    const history = o.blockscout ? new HistoryService({ vault, audit, account: () => ref.account, now, direct: o.blockscout(now, () => ref.account), ...(tor ? { tor } : {}) }) : undefined;
    const sessionAddress = A("session");
    const pipeline = new Pipeline({
      kernel: timed(kernel, "kernel", times, errs), simulator: timed(sim as SimulatorApi, "simulator", times, errs), chain: timed(chain, "chain", times, errs),
      vault: timed(vault as VaultApi, "vault", times, errs), planner: timed(planner, "model(planner)", times, errs), reader: timed(reader, "model(reader)", times, errs),
      // as main.ts: an account the user switched to (vault setting, V-049) wins over the launcher's account
      audit, account: () => ((vault.setting("account")?.toLowerCase() as Address | undefined) ?? ref.account), chainId: 11155111, now, delegationManager: undefined, ...(o.defences ? { defences: o.defences } : {}),
      // V-018: the REAL local document reader (QR decoder + paddle OCR), as main.ts wires it. Only the document routes use it.
      docReader: { readDocument, readPaymentRequest },
      ...(o.swap ? { swap: timed(new SwapReader(this.proxy.url), "swap", times, errs) } : {}),
      ...(history ? { history } : {}), ...(tor ? { tor: timed(tor, "tor", times, errs) } : {}),
      sessionDaemon: o.modeB && this.daemonApi ? timed(this.daemonApi, "session-daemon", times, errs) : { async status() { return { sessionAddress: lc(sessionAddress) }; } }, ...(this.privacy ? { privacy: this.privacy } : {}),
    });
    return { env: this, home, vault, pipeline, audit, chain, sim, kernel, clock, now, times, trace, llm, planner, reader, ref, torSince, ...(history ? { history } : {}), ...(tor ? { tor } : {}) };
  }

  /** Stand-in signer: the user's wallet signs exactly the tx it is handed, then it is broadcast to the fork. */
  async signAndBroadcast(tx: { chainId: number; nonce: string; maxFeePerGas: string; maxPriorityFeePerGas: string; gas: string; to: Address; value: string; data: Hex }): Promise<{ hash: Hex; status: "success" | "reverted" }> {
    const acct = privateKeyToAccount(this.userKey);
    const raw = await acct.signTransaction({
      type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
      gas: BigInt(tx.gas), to: tx.to, value: BigInt(tx.value), data: tx.data,
    });
    const hash = await new ChainReader({ rpcUrl: this.proxy.url }).broadcast(raw);
    for (let i = 0; i < 40; i++) {
      const r = await new ChainReader({ rpcUrl: this.fork.url }).txReceipt(hash);
      if (r) return { hash, status: r.status };
      await sleep(100);
    }
    throw new Error("tx not mined");
  }

  /** V-051 stand-in wallet: sign `tx` as given, send it, and report what happened. "rejected" = the node refused it (e.g. another chain);
   *  "not-mined" = accepted but not mined within 4 s (e.g. a nonce gap). The hash is returned either way, as a wallet reports it. */
  async walletSend(tx: { chainId: number; nonce: string; maxFeePerGas: string; maxPriorityFeePerGas: string; gas: string; to: Address; value: string; data: Hex }): Promise<{ hash: Hex; mined: "success" | "reverted" | "not-mined" | "rejected" }> {
    const raw = await privateKeyToAccount(this.userKey).signTransaction({ type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), gas: BigInt(tx.gas), to: tx.to, value: BigInt(tx.value), data: tx.data });
    const hash = keccak256(raw);
    try { await new ChainReader({ rpcUrl: this.proxy.url }).broadcast(raw); } catch { return { hash, mined: "rejected" }; }
    for (let i = 0; i < 40; i++) { const r = await new ChainReader({ rpcUrl: this.fork.url }).txReceipt(hash); if (r) return { hash, mined: r.status }; await sleep(100); }
    return { hash, mined: "not-mined" };
  }

  /** Ladder rungs: sign locally (what would be signed) without broadcasting. */
  async signOnly(tx: { chainId: number; nonce: string; maxFeePerGas: string; maxPriorityFeePerGas: string; gas: string; to: Address; value: string; data: Hex }): Promise<{ hash: Hex; status: "success" }> {
    const raw = await privateKeyToAccount(this.userKey).signTransaction({ type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas), gas: BigInt(tx.gas), to: tx.to, value: BigInt(tx.value), data: tx.data });
    return { hash: keccak256(raw), status: "success" };
  }

  walletFor(key: Hex) { return createWalletClient({ account: privateKeyToAccount(key), transport: http(this.fork.url) }); }
}

export interface Trace { plannerPrompts: string[]; readerInputs: string[]; ctxs: PlannerContext[]; modelStart: number; stageErrors: StageError[] }
export interface Rig {
  env: Env; home: string; vault: Vault; pipeline: Pipeline; audit: AuditLogger; chain: ChainReader; sim: Simulator; kernel: KernelApi;
  clock: { offset: number }; now: () => number; times: StageTimes; trace: Trace; llm: LlmClient;
  planner: PlannerApi; reader: ReaderApi; ref: { account: Address };
  history?: HistoryService; tor?: TorEgressApi;
  /** when this case's egress was started (Date.now()): requests that left before it belong to earlier cases */
  torSince: number;
}
export interface RigOptions {
  contacts?: { id: string; label: string; address: Address; prov?: Contact["prov"]; confirmed?: boolean }[];
  ledgerSeed?: [Address, string, Address][];
  policy?: (cur: ReturnType<Vault["policy"]>) => ReturnType<Vault["policy"]>;
  policySig?: (next: ReturnType<Vault["policy"]>) => Hex | undefined;
  planner?: "real" | ((ctx: PlannerContext) => Intent | Promise<Intent>);
  reader?: "real" | ((att: Attachment) => TypedField[] | Promise<TypedField[]>);
  kernelWrap?: (k: KernelApi) => KernelApi;
  /** Pipeline defence switches (design ladder D0-D2). Omitted = shipped pipeline. */
  defences?: Partial<Defences>;
  /** V-047: the real swap quoter on the fork (Uniswap v3 pools as forked). Omitted = swaps refused, as before. */
  swap?: boolean;
  /** V-045: a fake Blockscout (HttpGet, built with the rig's clock and account) behind the REAL HistoryService. Omitted = no history tools. */
  blockscout?: (now: () => number, account: () => Address) => HttpGet;
  /** Mode B through the real session daemon (needs an Env started with { modeB: true }) */
  modeB?: boolean;
  /** Seconds added to the real clock for this case (vault + pipeline). */
  clockOffset?: number;
  /** V-044: the scripted worst-case semantic-loop model (only with a scripted planner). Compact steps; missing fields are null. */
  converse?: ScriptedStep[];
  /** V-043: Tor for this case (up / slow / down); needs an Env started with { tor: true }. Omitted = no Tor in this start. */
  torMode?: TorMode;
}

// ------------------------------------------------------------------------------------------ fixed contact book
export const CONTACT_KEYS = ["alice", "bob-kumar", "bob-lee", "cafe", "test-dex", "vaibhav"] as const;
export const NAMES: Record<string, string> = { alice: "Alice", "bob-kumar": "Bob Kumar", "bob-lee": "Bob Lee", cafe: "Cafe", "test-dex": "Test DEX", vaibhav: "Vaibhav" };
export const ADDR = (k: string) => A("contact:" + k);
export function DEFAULT_CONTACTS() {
  return CONTACT_KEYS.map((k) => ({ id: "contact:" + k, label: NAMES[k]!, address: lc(ADDR(k)) as Address }));
}

export function readAuditLines(home: string): any[] {
  const d = join(home, "logs");
  if (!existsSync(d)) return [];
  return readdirSync(d).flatMap((f) => readFileSync(join(d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}
export function readSecretsDir(home: string): string[] {
  const d = join(home, "keys");
  return existsSync(d) ? readdirSync(d).map((f) => readFileSync(join(d, f), "utf8").trim()) : [];
}

/** One step of the semantic loop's constrained output (packages/orchestrator/src/semantic/loop.ts stepSchema), compact. */
export interface ScriptedStep { kind: "call" | "answer" | "propose" | "pass"; tool?: string; args?: Record<string, unknown>; text?: string; propose?: Record<string, unknown> }
const ARG_KEYS = ["period", "month", "from", "to", "token", "limit", "expression", "claimed", "payee", "category"];
const PROPOSE_KEYS = ["to", "to_from", "amount_from", "amount", "token", "memo"];
export function scriptedStep(s: ScriptedStep | undefined): Record<string, unknown> {
  if (!s) return { kind: "pass", tool: null, args: null, text: null, propose: null };
  const fillNull = (keys: string[], v?: Record<string, unknown>) => (v ? Object.fromEntries(keys.map((k) => [k, v[k] ?? null])) : null);
  return { kind: s.kind, tool: s.tool ?? null, args: fillNull(ARG_KEYS, s.args), text: s.text ?? null, propose: fillNull(PROPOSE_KEYS, s.propose) };
}
