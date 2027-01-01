// Cloud planner (DECISIONS V-025): the chat window's optional "Cloud" model. Only the PLANNER call goes here, and only with the
// Redactor's placeholders (pipeline.ts remote branch): the quarantined reader, slots, provenance, kernel, simulation and approval
// stay on this device and see the real values, exactly as in local mode. Off unless the user starts the stack with a cloud config
// AND picks "Cloud" in the chat window's settings.
//
// Providers (env, read once at startup; the key never goes into the vault, the UI, a log or an error):
//   QUAYLINE_CLOUD_PROVIDER=claude  ANTHROPIC_API_KEY  [QUAYLINE_CLOUD_MODEL=claude-opus-5-5] [QUAYLINE_CLOUD_EFFORT=low] [ANTHROPIC_BASE_URL]
//   QUAYLINE_CLOUD_PROVIDER=openai  QUAYLINE_CLOUD_BASE_URL  QUAYLINE_CLOUD_API_KEY  QUAYLINE_CLOUD_MODEL      (any OpenAI-compatible API: Gemini,
//                             e.g. https://generativelanguage.googleapis.com/v1beta/openai, OpenRouter, ...)
// Egress (fail closed, before anything is sent): the secret filter over every message and the prompt as a whole (same as LlmClient),
// and no full 0x address in the live request (the Redactor replaces them all; the fixed few-shots hold only dummy addresses).
import Anthropic from "@anthropic-ai/sdk";
import { assertPromptNoSecret } from "./secretFilter.ts";
import { FIXED_MSGS, LlmUnavailableError, modelCallStore, type ChatMsg, type ModelCall } from "./llm.ts";

export type CloudProvider = "claude" | "openai";
export interface CloudConfig { provider: CloudProvider; model: string; apiKey: string; baseUrl: string; effort?: string; fallbacks: boolean }
/** What the chat window may show about the cloud model (never the key). */
export interface CloudInfo { provider: CloudProvider; model: string; host: string }

export class CloudConfigError extends Error {}
/** The cloud model could not answer (network, HTTP error, refusal). Handled like an unreachable local model. */
export class CloudUnavailableError extends LlmUnavailableError {}
/** The request was stopped on this device: nothing was sent. */
export class CloudEgressError extends Error {}

/** Models that take `fallbacks: "default"` on the Claude API (server-side refusal fallback). */
const FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Models that take output_config.effort. */
const EFFORT_MODELS = /^claude-(?:fable|mythos)-5|^claude-opus-(?:5|4-[5-8])|^claude-sonnet-5|^claude-haiku-5/;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529]);
const MAX_TOKENS = 4096;
const TIMEOUT_MS = 120_000;
const FULL_ADDRESS = /0x[0-9a-fA-F]{40}/;

const isLoopback = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
function httpsUrl(raw: string, name: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new CloudConfigError(`${name} is not a URL`); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) throw new CloudConfigError(`${name} must be https (http only on loopback)`);
  return u;
}

/** null = no cloud model configured (the chat window then offers Local only). Throws on a half-set or bad configuration. */
export function cloudConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CloudConfig | null {
  const p = env.QUAYLINE_CLOUD_PROVIDER?.trim();
  if (!p) return null;
  const effort = env.QUAYLINE_CLOUD_EFFORT?.trim() || undefined;
  if (p === "claude") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) throw new CloudConfigError("QUAYLINE_CLOUD_PROVIDER=claude needs ANTHROPIC_API_KEY");
    const base = httpsUrl(env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com", "ANTHROPIC_BASE_URL");
    return { provider: "claude", model: env.QUAYLINE_CLOUD_MODEL?.trim() || "claude-opus-5-5", apiKey, baseUrl: base.origin, ...(effort ? { effort } : {}), fallbacks: env.QUAYLINE_CLOUD_FALLBACKS !== "off" };
  }
  if (p === "openai") {
    const apiKey = env.QUAYLINE_CLOUD_API_KEY?.trim(), model = env.QUAYLINE_CLOUD_MODEL?.trim(), base = env.QUAYLINE_CLOUD_BASE_URL?.trim();
    if (!base || !apiKey || !model) throw new CloudConfigError("QUAYLINE_CLOUD_PROVIDER=openai needs QUAYLINE_CLOUD_BASE_URL, QUAYLINE_CLOUD_API_KEY and QUAYLINE_CLOUD_MODEL");
    const u = httpsUrl(base, "QUAYLINE_CLOUD_BASE_URL");
    return { provider: "openai", model, apiKey, baseUrl: u.origin + u.pathname.replace(/\/+$/, ""), fallbacks: false };
  }
  throw new CloudConfigError(`QUAYLINE_CLOUD_PROVIDER must be "claude" or "openai", not "${p}"`);
}

/** Structured-output schemas accept only part of JSON Schema: drop the keywords providers reject. The caller validates the
 *  reply against the full schema after restoring the real values, so nothing is lost. */
export function cloudSchema(schema: Record<string, any>): Record<string, any> {
  const DROP = new Set(["pattern", "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "$schema", "$id", "title", "description"]);
  const strip = (n: any): any => {
    if (Array.isArray(n)) return n.map(strip);
    if (n && typeof n === "object") { const o: any = {}; for (const [k, v] of Object.entries(n)) if (!DROP.has(k)) o[k] = strip(v); return o; }
    return n;
  };
  return strip(schema);
}

/** Why the live request may not leave the device (null = fine). Only the LAST message is live: system + few-shots are fixed text. */
export function liveRequestProblem(messages: ChatMsg[]): string | null {
  const live = messages[messages.length - 1];
  if (!live || live.role !== "user") return "the request is malformed";
  if (FULL_ADDRESS.test(live.content)) return "a full address would have been sent";
  return null;
}

export interface CloudOptions { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void }

export class CloudLlm {
  constructor(private readonly cfg: CloudConfig, private readonly o: CloudOptions = {}) {}

  info(): CloudInfo { return { provider: this.cfg.provider, model: this.cfg.model, host: new URL(this.cfg.baseUrl).host }; }
  private endpoint() { return this.cfg.provider === "claude" ? this.cfg.baseUrl + "/v1/messages" : this.cfg.baseUrl + "/chat/completions"; }
  private scrub(s: string) { return s.replaceAll(this.cfg.apiKey, "[key]"); }
  private sleep(ms: number) { return (this.o.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t))))(ms); }

  /** Constrained-JSON chat, same contract as LlmClient.chatJson. */
  async chatJson(messages: ChatMsg[], schema: Record<string, any>, name: string): Promise<unknown> {
    assertPromptNoSecret(messages, (m) => FIXED_MSGS.has(m));
    const problem = liveRequestProblem(messages);
    if (problem) throw new CloudEgressError(`Not sent to the cloud model: ${problem}.`);

    const calls = modelCallStore.getStore();
    const rec: ModelCall | undefined = calls ? { kind: name, runtime: "cloud", endpoint: this.endpoint(), model: `${this.cfg.provider}:${this.cfg.model}`, messages, schema, ms: 0 } : undefined;
    if (rec) calls!.push(rec);
    const t0 = Date.now();
    try {
      const raw = this.cfg.provider === "claude" ? await this.claude(messages, cloudSchema(schema)) : await this.openai(messages, cloudSchema(schema), name);
      if (rec) rec.raw = raw;
      const parsed = parseJson(raw);
      if (rec) { rec.parsed = parsed; rec.ms = Date.now() - t0; }
      this.o.log?.(`[llm] ${name} answered by cloud (${this.cfg.provider} ${this.cfg.model}) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return parsed;
    } catch (e) {
      if (rec) { rec.ms = Date.now() - t0; rec.error = this.scrub((e as Error).message ?? "error").slice(0, 200); }
      this.o.log?.(`[llm] ${name}: cloud failed after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      if (e instanceof CloudUnavailableError || e instanceof CloudEgressError) throw e;
      throw new CloudUnavailableError(this.scrub(`cloud model call failed: ${(e as Error).message ?? "error"}`).slice(0, 300));
    }
  }

  // ------------------------------------------------------------------------------------------ Claude (official SDK)
  private async claude(messages: ChatMsg[], schema: Record<string, any>): Promise<string> {
    const client = new Anthropic({ apiKey: this.cfg.apiKey, baseURL: this.cfg.baseUrl, maxRetries: 0, timeout: TIMEOUT_MS, ...(this.o.fetchImpl ? { fetch: this.o.fetchImpl as any } : {}) });
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const turns = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));
    const effort = this.cfg.effort ?? (EFFORT_MODELS.test(this.cfg.model) ? "low" : undefined);
    const fallbacks = this.cfg.fallbacks && FALLBACK_MODELS.has(this.cfg.model);
    const body = (withFormat: boolean) => ({
      model: this.cfg.model, max_tokens: MAX_TOKENS, system, messages: turns,
      ...(withFormat || effort ? { output_config: { ...(withFormat ? { format: { type: "json_schema", schema } } : {}), ...(effort ? { effort } : {}) } } : {}),
      ...(fallbacks ? { fallbacks: "default", betas: [FALLBACK_BETA] } : {}),
    });
    let res: any;
    try { res = await this.claudeCall(client, body(true)); }
    catch (e) {
      // a schema the API will not compile: once more without it (the prompt says "JSON only"; the caller validates)
      if (!(e instanceof Anthropic.BadRequestError)) throw e;
      res = await this.claudeCall(client, body(false));
    }
    if (res?.stop_reason === "refusal") throw new CloudUnavailableError(`the cloud model declined this request${res?.stop_details?.category ? ` (${res.stop_details.category})` : ""}`);
    if (res?.stop_reason === "max_tokens") throw new CloudUnavailableError("the cloud model's answer was cut off");
    const text = (Array.isArray(res?.content) ? res.content : []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
    return text;
  }

  private async claudeCall(client: Anthropic, body: Record<string, unknown>): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try { return await client.beta.messages.create(body as any); }
      catch (e) {
        if (e instanceof Anthropic.BadRequestError) throw e;
        if (e instanceof Anthropic.APIConnectionError) {
          if (attempt < 2) { await this.sleep(1000 * 2 ** attempt); continue; }
          throw new CloudUnavailableError("could not reach the Anthropic API (network error)");
        }
        if (e instanceof Anthropic.APIError) {
          const status = e.status ?? 0;
          if (RETRYABLE.has(status) && attempt < 2) {
            const ra = Number(e.headers?.get?.("retry-after"));
            await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : 1000 * 2 ** attempt);
            continue;
          }
          const err = (e.error as any)?.error ?? {};
          throw new CloudUnavailableError(this.scrub(`Anthropic API error ${status} ${err.type ?? ""}: ${err.message ?? ""}`).slice(0, 300));
        }
        throw e;
      }
    }
  }

  // ------------------------------------------------------------------------------------------ OpenAI-compatible
  private async openai(messages: ChatMsg[], schema: Record<string, any>, name: string): Promise<string> {
    const base = { model: this.cfg.model, messages, temperature: 0, max_tokens: MAX_TOKENS, stream: false };
    let j: any;
    try { j = await this.openaiPost({ ...base, response_format: { type: "json_schema", json_schema: { name, strict: true, schema } } }); }
    catch (e) {
      // some providers (Gemini) accept only part of JSON Schema: once more in plain JSON mode (the caller validates)
      if (!(e instanceof HttpStatusError) || e.status !== 400) throw e;
      j = await this.openaiPost({ ...base, response_format: { type: "json_object" } });
    }
    const c = j?.choices?.[0];
    if (c?.finish_reason === "length") throw new CloudUnavailableError("the cloud model's answer was cut off");
    return c?.message?.content;
  }

  private async openaiPost(body: unknown): Promise<any> {
    const f = this.o.fetchImpl ?? fetch;
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try {
        r = await f(this.endpoint(), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.apiKey}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        if (attempt < 2) { await this.sleep(1000 * 2 ** attempt); continue; }
        throw new CloudUnavailableError(`could not reach ${new URL(this.cfg.baseUrl).host} (network error)`);
      }
      if (r.ok) return r.json();
      if (RETRYABLE.has(r.status) && attempt < 2) {
        const ra = Number(r.headers.get("retry-after"));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      const text = this.scrub((await r.text().catch(() => "")).slice(0, 200));
      if (r.status === 400) throw new HttpStatusError(400, text);
      throw new CloudUnavailableError(`cloud provider HTTP ${r.status}: ${text}`);
    }
  }
}

class HttpStatusError extends CloudUnavailableError { constructor(readonly status: number, text: string) { super(`cloud provider HTTP ${status}: ${text}`); } }

function parseJson(s: unknown): unknown {
  if (typeof s !== "string" || !s.trim()) throw new CloudUnavailableError("empty answer from the cloud model");
  const t = s.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try { return JSON.parse(t); } catch { throw new CloudUnavailableError("the cloud model returned non-JSON"); }
}

/** V-050 what the chat window sends to set up a cloud model. Checked with the same rules as the env variables. */
export interface CloudSetup { provider: CloudProvider; model?: string; apiKey: string; baseUrl?: string; effort?: string }

/** A CloudSetup as a CloudConfig, through cloudConfigFromEnv so the UI and the env variables follow one set of rules. */
export function cloudConfigFromSetup(x: CloudSetup): CloudConfig {
  if (!x || typeof x !== "object") throw new CloudConfigError("cloud setup must be an object");
  const str = (v: unknown, name: string, max: number) => {
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) throw new CloudConfigError(`${name} must be text of at most ${max} characters`);
    return v.trim();
  };
  const provider = str(x.provider, "provider", 16), apiKey = str(x.apiKey, "API key", 400);
  if (!apiKey) throw new CloudConfigError("an API key is needed");
  const model = str(x.model, "model", 100), baseUrl = str(x.baseUrl, "base URL", 300), effort = str(x.effort, "effort", 16);
  const env: Record<string, string | undefined> = { QUAYLINE_CLOUD_PROVIDER: provider, QUAYLINE_CLOUD_MODEL: model, QUAYLINE_CLOUD_EFFORT: effort };
  if (provider === "claude") { env.ANTHROPIC_API_KEY = apiKey; env.ANTHROPIC_BASE_URL = baseUrl; }
  else { env.QUAYLINE_CLOUD_API_KEY = apiKey; env.QUAYLINE_CLOUD_BASE_URL = baseUrl; }
  const cfg = cloudConfigFromEnv(env as NodeJS.ProcessEnv);
  if (!cfg) throw new CloudConfigError("choose a provider");
  return cfg;
}

/**
 * V-050 the cloud planner, changeable while the app runs. Set at start from the env variables (source "env", which the chat
 * window cannot change) or from the window's setup form (source "ui", stored by main.ts in the OS keychain). The planner holds
 * this slot, so a model set up in the window is used from the next message on. Never hands out the key.
 */
export class CloudSlot {
  private cur: CloudLlm | undefined;
  private src: "env" | "ui" | null = null;
  constructor(private readonly o: CloudOptions = {}) {}
  set(cfg: CloudConfig, source: "env" | "ui"): void { this.cur = new CloudLlm(cfg, this.o); this.src = source; }
  clear(): void { this.cur = undefined; this.src = null; }
  /** A throw-away client for a test call before saving. */
  candidate(cfg: CloudConfig): CloudLlm { return new CloudLlm(cfg, this.o); }
  available(): boolean { return !!this.cur; }
  source(): "env" | "ui" | null { return this.src; }
  info(): CloudInfo | null { return this.cur?.info() ?? null; }
  chatJson(messages: ChatMsg[], schema: Record<string, any>, name: string): Promise<unknown> {
    if (!this.cur) throw new CloudUnavailableError("no cloud model is set up");
    return this.cur.chatJson(messages, schema, name);
  }
}

