// The extended privacy filter (docs/PRIVACY_LAYER_INTEGRATION.md, DECISIONS V-019, V-026): the orchestrator's bridge to the Python
// privacy layer (privacy_layer/sidecar.py), used by the chat window's Cloud planner (privacyLayer.ts, pipeline.ts). Moved here from
// the removed agent host unchanged. The orchestrator starts the sidecar as its own child process (no port, no network) and talks to
// it in JSON lines over stdin / stdout, one request at a time. Python FINDS (a verdict and the UTF-16 spans it would mask); the
// Redactor (redactor.ts) SUBSTITUTES, restores and runs the final leak check, in its one bracket format.
//   start      spawn `<python> -I privacy_layer/sidecar.py`, `hello` within the start timeout (the model can take seconds to load)
//   request    one at a time; a reply must carry the request's id; a timeout, a malformed reply, a crash or an exit kills the child
//              and that request FAILS (the caller blocks it: fail closed). The next request restarts the child (bounded), checks
//              that it came back with the same layers (else it stays failed: never a silent downgrade) and re-sends the vault.
//   close      kills the child (main.ts on SIGINT / SIGTERM; and on process exit as a safety net)
// The child's stderr is ignored (never copied to the host log) and it gets a minimal environment (no API keys) with the
// Hugging Face offline flags set. Errors here carry fixed reasons only: never the text that was being checked.
import { spawn, type ChildProcess } from "node:child_process";
import { basename } from "node:path";

export const PROTOCOL = 1;
export type PrivacyMode = "auto" | "required" | "off";
export type Verdict = "PASS" | "REVIEW" | "BLOCK";
/** A span the pipeline would mask, in UTF-16 code units of the scanned text (JavaScript string indices), end exclusive. */
export interface Span { type: string; start: number; end: number; layer: string }
export interface ScanResult { verdict: Verdict; blockedBy: "L0" | "L6" | "ERROR" | null; kinds: string[]; spans: Span[]; ms: number }
export interface EgressCheck { allowed: boolean; kinds: string[] }
export type FilterState =
  | { state: "starting" }
  | { state: "running"; ner: boolean; nerStatus: string; layers: string[] }
  /** The first start failed: in `auto` the host runs as before (basic placeholders), in `required` remote backends send nothing. */
  | { state: "unavailable"; reason: string }
  /** It ran in this host process and then failed: every request is blocked until a restart brings it back with the same layers. */
  | { state: "failed"; reason: string; ner: boolean };

/** What withPlaceholders (privacy.ts) needs from the filter; tests use a fake. */
export interface PrivacyFilter {
  readonly mode: "auto" | "required";
  status(): FilterState;
  /** Settles (never rejects) when the first start attempt has finished. */
  ready(): Promise<void>;
  /** True once the sidecar has started in this host process: from then on any failure blocks, it never falls back. */
  started(): boolean;
  /** The user's known values for L1 / L6: [type, value] (person, wallet_address, ...). Sent before the next request when changed. */
  setVault(entries: readonly (readonly [string, string])[]): void;
  scan(text: string, publicHex: Iterable<string>): Promise<ScanResult>;
  egress(payload: string, publicHex: Iterable<string>): Promise<EgressCheck>;
  /** A new conversation: the layer's per-session state (round 3: secret memory, multi-turn window) starts empty. */
  newSession?(): Promise<void>;
  close(): Promise<void>;
}

/** Any failure of the filter. The message is a fixed reason, never the text being checked. */
export class PrivacyFilterError extends Error {}
/** The text is longer than the sidecar checks (hello max_text / max_payload): that text is refused, the filter itself is fine. */
export class TextTooLongError extends PrivacyFilterError {}

export interface SidecarOptions {
  mode: "auto" | "required";
  python: string;
  /** privacy_layer/sidecar.py */
  script: string;
  cwd: string;
  /** Extra sidecar arguments, e.g. ["--ner", "off"]. */
  args?: string[];
  /** Interpreter flags before the script (default ["-I"]: isolated mode, no cwd / user site / PYTHON* variables). Tests run a fake under node with []. */
  interpreterArgs?: string[];
  /** Per request (default 15 s). */
  timeoutMs?: number;
  /** For `hello` after a (re)start: the model may take a while to load (default 120 s). */
  startTimeoutMs?: number;
  /** Restarts allowed after the first start, per host process (default 5). */
  maxRestarts?: number;
  /** stderr logger: states and fixed reasons only. */
  log?: (line: string) => void;
}

interface Hello { layers: string[]; ner: boolean; nerStatus: string; maxText: number; maxPayload: number }
interface Pending { id: number; resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const WORD = /^[a-z][a-z0-9_]{0,39}$/;
const HEX64 = /^0x[0-9a-f]{64}$/;
const MAX_REPLY = 8 * 1024 * 1024;
const MAX_PUBLIC = 1000;
const VERDICTS = new Set(["PASS", "REVIEW", "BLOCK"]);
const ERROR_CODES = new Set(["E_JSON", "E_ENCODING", "E_REQUEST", "E_OP", "E_ARGS", "E_TOO_LONG", "E_DEPS", "E_USAGE", "E_INTERNAL"]);

/** Every live sidecar of this process, killed on exit (a safety net: main.ts closes the bridge on SIGINT / SIGTERM). */
const LIVE = new Set<ChildProcess>();
let exitHook = false;
function track(c: ChildProcess): void {
  LIVE.add(c);
  c.once("exit", () => LIVE.delete(c));
  if (!exitHook) { exitHook = true; process.once("exit", () => { for (const x of LIVE) { try { x.kill("SIGKILL"); } catch { /* gone */ } } }); }
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isInt = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0;
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** An offset that does not fall between the two halves of a surrogate pair. */
const onCodePoint = (s: string, i: number) => i <= 0 || i >= s.length || !(isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i)));

/** The environment the sidecar gets: no API keys, the offline flags forced (the sidecar forces them again itself). */
export function sidecarEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SystemRoot", "SYSTEMROOT", "windir"];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keep) if (env[k] !== undefined) out[k] = env[k];
  return { ...out, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_DATASETS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", TOKENIZERS_PARALLELISM: "false" };
}

/** Public 64-hex values for `scan` / `egress`: lower-case 0x + 64 hex, at most the last 1000. */
function publicList(xs: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const x of xs) if (typeof x === "string" && HEX64.test(x.toLowerCase())) out.add(x.toLowerCase());
  return [...out].slice(-MAX_PUBLIC);
}

export class SidecarBridge implements PrivacyFilter {
  readonly mode: "auto" | "required";
  private child: ChildProcess | null = null;
  private alive = false;
  private buf = "";
  private pending: Pending | null = null;
  private nextId = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private first: Hello | null = null;
  private restarts = 0;
  private closed = false;
  private st: FilterState = { state: "starting" };
  private startP: Promise<void> | null = null;
  private wantVault = "[]";
  private sentVault: string | null = null;
  private readonly timeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly maxRestarts: number;

  constructor(private o: SidecarOptions) {
    this.mode = o.mode;
    this.timeoutMs = o.timeoutMs ?? 15_000;
    this.startTimeoutMs = Math.max(o.startTimeoutMs ?? 120_000, this.timeoutMs);
    this.maxRestarts = o.maxRestarts ?? 5;
  }

  status(): FilterState { return this.st; }
  started(): boolean { return this.first !== null; }

  /** First start (once). Never rejects: the outcome is in status(). */
  start(): Promise<void> {
    this.startP ??= this.exclusive(async () => {
      try {
        const h = await this.spawnChild();
        this.first = h;
        this.st = { state: "running", ner: h.ner, nerStatus: h.nerStatus, layers: h.layers };
        this.o.log?.(`privacy filter running: layers ${h.layers.join(",")}, model ${h.nerStatus}`);
      } catch (e) {
        const reason = e instanceof PrivacyFilterError ? e.message : "could not start";
        this.st = { state: "unavailable", reason };
        this.o.log?.(`privacy filter not running: ${reason}`);
      }
    }).catch(() => {});
    return this.startP;
  }
  ready(): Promise<void> { return this.startP ?? this.start(); }
  /** True once a start was attempted (it starts lazily on the first turn that needs it, V-027). */
  attempted(): boolean { return this.startP !== null; }

  setVault(entries: readonly (readonly [string, string])[]): void {
    this.wantVault = JSON.stringify(entries.map(([t, v]) => [t, v]));
  }

  scan(text: string, publicHex: Iterable<string>): Promise<ScanResult> {
    return this.exclusive(async () => {
      const { child, hello } = await this.ensure();
      if (text.length > hello.maxText) throw new TextTooLongError("text too long to check");
      await this.syncVault(child);
      const r = await this.call(child, { op: "scan", text, public: publicList(publicHex) }, this.timeoutMs);
      const res = parseScan(r, text);
      if (!res) throw this.fail(child, "malformed scan reply");
      return res;
    });
  }

  egress(payload: string, publicHex: Iterable<string>): Promise<EgressCheck> {
    return this.exclusive(async () => {
      const { child, hello } = await this.ensure();
      if (payload.length > hello.maxPayload) throw new TextTooLongError("payload too long to check");
      await this.syncVault(child);
      const r = await this.call(child, { op: "egress", payload, public: publicList(publicHex) }, this.timeoutMs);
      if (typeof r.allowed !== "boolean" || !Array.isArray(r.kinds) || !r.kinds.every((k) => typeof k === "string" && WORD.test(k))) throw this.fail(child, "malformed egress reply");
      return { allowed: r.allowed, kinds: r.kinds as string[] };
    });
  }

  newSession(): Promise<void> {
    return this.exclusive(async () => {
      const { child } = await this.ensure();
      const r = await this.call(child, { op: "session" }, this.timeoutMs);
      if (typeof r.reset !== "boolean") throw this.fail(child, "malformed session reply");
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const c = this.child;
    if (c && this.alive) this.fail(c, "closed");
  }

  // ---------------------------------------------------------------------------------------------- internals

  /** One request at a time, in order; a failed one does not stop the next. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  private async ensure(): Promise<{ child: ChildProcess; hello: Hello }> {
    if (this.closed) throw new PrivacyFilterError("the privacy filter was closed");
    if (!this.first) throw new PrivacyFilterError(this.st.state === "unavailable" ? this.st.reason : "the privacy filter is not running");
    if (this.child && this.alive) return { child: this.child, hello: this.first };
    if (this.restarts >= this.maxRestarts) throw new PrivacyFilterError(`the privacy filter stopped after ${this.maxRestarts} restarts; restart the stack`);
    this.restarts++;
    this.o.log?.(`privacy filter restarting (${this.restarts}/${this.maxRestarts})`);
    let h: Hello;
    try { h = await this.spawnChild(); }
    catch (e) {
      const reason = e instanceof PrivacyFilterError ? e.message : "could not restart";
      this.st = { state: "failed", reason, ner: this.first.ner };
      throw new PrivacyFilterError(`the privacy filter could not restart (${reason})`);
    }
    const f = this.first;
    if (h.ner !== f.ner || h.layers.join(",") !== f.layers.join(",")) {
      this.restarts = this.maxRestarts;            // never run with fewer layers than it started with
      this.fail(this.child!, "restarted with different layers");
      throw new PrivacyFilterError("the privacy filter restarted with different layers (e.g. without the model)");
    }
    this.st = { state: "running", ner: h.ner, nerStatus: h.nerStatus, layers: h.layers };
    return { child: this.child!, hello: f };
  }

  private async syncVault(child: ChildProcess): Promise<void> {
    if (this.sentVault === this.wantVault) return;
    const want = this.wantVault;
    const r = await this.call(child, { op: "vault", entries: JSON.parse(want) }, this.timeoutMs);
    if (!isInt(r.count)) throw this.fail(child, "malformed vault reply");
    this.sentVault = want;
  }

  /** Spawn a child and wait for a valid `hello`. Throws PrivacyFilterError with a fixed reason. */
  private async spawnChild(): Promise<Hello> {
    let child: ChildProcess;
    try {
      child = spawn(this.o.python, [...(this.o.interpreterArgs ?? ["-I"]), this.o.script, ...(this.o.args ?? [])], { cwd: this.o.cwd, stdio: ["pipe", "pipe", "ignore"], env: sidecarEnv(), windowsHide: true });
    } catch { throw new PrivacyFilterError(`could not run ${basename(this.o.python)}`); }
    this.child = child; this.alive = true; this.buf = ""; this.sentVault = null;
    track(child);
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => this.onData(child, d));
    child.stdin!.on("error", () => { /* EPIPE: the exit handler reports it */ });
    child.on("error", (e: NodeJS.ErrnoException) => this.fail(child, e.code === "ENOENT" ? `no Python at ${this.o.python} (run scripts/privacy-setup.sh or set QUAYLINE_PRIVACY_PYTHON)` : `could not run ${basename(this.o.python)} (${e.code ?? "error"})`));
    child.on("exit", (code, sig) => this.fail(child, `the sidecar exited (${code ?? sig})`));
    let r: Record<string, unknown>;
    try { r = await this.call(child, { op: "hello" }, this.startTimeoutMs); }
    catch (e) { throw this.fail(child, e instanceof PrivacyFilterError ? e.message : "no hello"); }   // e.g. E_DEPS: do not leave it running
    if (r.protocol !== PROTOCOL || r.units !== "utf16" || !Array.isArray(r.layers) || !r.layers.every((l) => typeof l === "string" && /^L[0-9]$/.test(l))
      || typeof r.ner !== "boolean" || typeof r.ner_status !== "string" || !WORD.test(r.ner_status) || !isInt(r.max_text) || !isInt(r.max_payload)
      || !["L0", "L1", "L2", "L4", "L6"].every((l) => (r.layers as string[]).includes(l)) || r.ner !== (r.layers as string[]).includes("L3"))
      throw this.fail(child, "unexpected hello reply (protocol or layers)");
    return { layers: r.layers as string[], ner: r.ner, nerStatus: r.ner_status, maxText: r.max_text, maxPayload: r.max_payload };
  }

  /** Send one request to `child` and wait for its reply. An error reply ({ok:false}) rejects without killing the child. */
  private call(child: ChildProcess, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (child !== this.child || !this.alive) return Promise.reject(new PrivacyFilterError("the privacy filter is not running"));
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { this.fail(child, "timed out"); }, timeoutMs);
      this.pending = { id, timer, reject, resolve: (v) => {
        if (v.ok === true) { resolve(v); return; }
        const code = typeof v.error === "string" && ERROR_CODES.has(v.error) ? v.error : "E_UNKNOWN";
        const missing = code === "E_DEPS" && typeof v.missing === "string" && WORD.test(v.missing) ? ` (${v.missing})` : "";
        reject(code === "E_TOO_LONG" ? new TextTooLongError("text too long to check")
          : new PrivacyFilterError(code === "E_DEPS" ? `Python packages are missing${missing}: run scripts/privacy-setup.sh` : `the privacy filter refused the request (${code})`));
      } };
      try { child.stdin!.write(JSON.stringify({ id, ...body }) + "\n"); }
      catch { this.fail(child, "could not write to the sidecar"); }
    });
  }

  private onData(child: ChildProcess, d: string): void {
    if (child !== this.child) return;
    this.buf += d;
    if (this.buf.length > MAX_REPLY) { this.fail(child, "reply too long"); return; }
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0 && child === this.child && this.alive) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim() === "") continue;
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { this.fail(child, "malformed reply (not JSON)"); return; }
      const p = this.pending;
      if (!isObj(msg) || typeof msg.ok !== "boolean" || !p || msg.id !== p.id) { this.fail(child, "malformed reply (unexpected id)"); return; }
      clearTimeout(p.timer);
      this.pending = null;
      p.resolve(msg);
    }
  }

  /** The child is unusable: kill it, fail the pending request. Returns the error for `throw this.fail(...)`. */
  private fail(child: ChildProcess, reason: string): PrivacyFilterError {
    const err = new PrivacyFilterError(reason);
    if (child !== this.child || !this.alive) return err;
    this.alive = false;
    try { child.kill("SIGKILL"); } catch { /* gone */ }
    const p = this.pending;
    this.pending = null;
    if (p) { clearTimeout(p.timer); p.reject(err); }
    if (this.first && !this.closed) {
      this.st = { state: "failed", reason, ner: this.first.ner };
      this.o.log?.(`privacy filter failed: ${reason}`);
    }
    return err;
  }
}

/** A scan reply, checked against the text it is about. null = malformed (the caller fails closed). */
export function parseScan(r: Record<string, unknown>, text: string): ScanResult | null {
  if (typeof r.verdict !== "string" || !VERDICTS.has(r.verdict)) return null;
  const verdict = r.verdict as Verdict;
  const bb = r.blocked_by;
  if (!(bb === null || bb === "L0" || bb === "L6" || bb === "ERROR")) return null;
  if ((verdict === "BLOCK") !== (bb !== null)) return null;
  if (!Array.isArray(r.kinds) || !r.kinds.every((k) => typeof k === "string" && WORD.test(k))) return null;
  if (!Array.isArray(r.spans)) return null;
  const spans: Span[] = [];
  let prev = 0;
  for (const s of r.spans) {
    if (!isObj(s) || typeof s.type !== "string" || !WORD.test(s.type) || typeof s.layer !== "string" || !/^L[0-9]$/.test(s.layer)) return null;
    if (!isInt(s.start) || !isInt(s.end) || s.start < prev || s.end <= s.start || s.end > text.length) return null;
    if (!onCodePoint(text, s.start) || !onCodePoint(text, s.end)) return null;
    spans.push({ type: s.type, start: s.start, end: s.end, layer: s.layer });
    prev = s.end;
  }
  if (verdict !== "PASS" && spans.length) return null;
  const ms = typeof r.ms === "number" && Number.isFinite(r.ms) ? r.ms : 0;
  return { verdict, blockedBy: bb as ScanResult["blockedBy"], kinds: r.kinds as string[], spans, ms };
}
