// V-050: set up the cloud model from the chat window. One set of rules with the env variables, a slot the planner reads at each
// message, and routes that take a key but never give one back.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { CloudConfigError, CloudSlot, cloudConfigFromSetup } from "../src/cloud.ts";
import { CloudNotConfiguredError, LlmPlanner, type JsonChat } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { createApiServer, listen, type CloudModelDeps } from "../src/server.ts";
import { FakeChain, FakeKernel, FakeSim, FakeVault, ME } from "./fakes.ts";

const KEY = "sk-test-0123456789abcdef";
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

describe("cloud setup (V-050)", () => {
  it("follows the env variables' rules", () => {
    expect(cloudConfigFromSetup({ provider: "claude", apiKey: KEY })).toMatchObject({ provider: "claude", model: "claude-opus-5-5", baseUrl: "https://api.anthropic.com" });
    expect(cloudConfigFromSetup({ provider: "openai", apiKey: KEY, model: "gpt-x", baseUrl: "https://api.example.com/v1/" })).toMatchObject({ baseUrl: "https://api.example.com/v1", model: "gpt-x" });
    expect(() => cloudConfigFromSetup({ provider: "openai", apiKey: KEY })).toThrow(CloudConfigError);
    expect(() => cloudConfigFromSetup({ provider: "openai", apiKey: KEY, model: "m", baseUrl: "http://api.example.com" })).toThrow(/https/);
    expect(() => cloudConfigFromSetup({ provider: "claude", apiKey: "" })).toThrow(/API key/);
    expect(() => cloudConfigFromSetup({ provider: "claude", apiKey: "a\nb" })).toThrow(CloudConfigError);
    expect(() => cloudConfigFromSetup({ provider: "gemini" as "claude", apiKey: KEY })).toThrow(/claude/);
  });

  it("the planner follows the slot: refused while empty, used once set, refused again after removal", async () => {
    const slot = new CloudSlot();
    const local: JsonChat = { async chatJson() { throw new Error("local must not answer a cloud turn"); } };
    const planner = new LlmPlanner(local, slot);
    const ctx = { cloud: true } as unknown as Parameters<LlmPlanner["plan"]>[0];
    await expect(planner.plan(ctx)).rejects.toBeInstanceOf(CloudNotConfiguredError);
    slot.set(cloudConfigFromSetup({ provider: "claude", apiKey: KEY }), "ui");
    expect(slot.available()).toBe(true); expect(slot.source()).toBe("ui");
    expect(JSON.stringify(slot.info())).not.toContain(KEY);
    slot.clear();
    await expect(planner.plan(ctx)).rejects.toBeInstanceOf(CloudNotConfiguredError);
  });

  it("HTTP: chat-window token, the key never comes back, Cloud can be chosen only once one is set up", async () => {
    const vault = new FakeVault();
    const audit = new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-cs-")));
    const p = new Pipeline({ kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit, account: () => ME, chainId: 11155111,
      planner: { async plan() { return I({}); } }, reader: { async read() { return []; } } });
    const slot = new CloudSlot();
    const seen: unknown[] = [];
    const deps: CloudModelDeps = {
      info: () => slot.info(), source: () => slot.source(),
      async set(x, test) { seen.push({ x, test }); try { slot.set(cloudConfigFromSetup(x as never), "ui"); return { ok: true }; } catch (e) { return { ok: false, reason: (e as Error).message }; } },
      clear: () => { slot.clear(); vault.setSetting("remote_model", "0"); return { ok: true }; }, forget: () => slot.clear(),
    };
    const tokens = { approval: "a".repeat(43), chat: "c".repeat(43), intake: "i".repeat(43) };
    const srv = createApiServer({ pipeline: p, vault, audit, chain: new FakeChain(), kernel: new FakeKernel(), simulator: new FakeSim(), windowTokens: tokens, cloudModel: deps,
      modelHealthy: async () => true, sessionDaemonHealthy: async () => false });
    const base = `http://127.0.0.1:${await listen(srv, 0)}`;
    const H = (t: string | null = tokens.chat) => ({ "content-type": "application/json", origin: "http://127.0.0.1:5173", ...(t ? { "x-quayline-token": t } : {}) });
    try {
      expect(await (await fetch(`${base}/api/cloud`, { headers: H() })).json()).toEqual({ cloud: null, canSetUp: true });
      expect((await fetch(`${base}/api/settings`, { method: "POST", headers: H(), body: JSON.stringify({ k: "remote_model", v: "1" }) })).status).toBe(400);
      expect((await fetch(`${base}/api/cloud`, { method: "POST", headers: H(null), body: JSON.stringify({ setup: { provider: "claude", apiKey: KEY } }) })).status).toBe(401);
      const bad = await (await fetch(`${base}/api/cloud`, { method: "POST", headers: H(), body: JSON.stringify({ setup: { provider: "openai", apiKey: KEY } }) })).json();
      expect(bad.ok).toBe(false);
      const res = await fetch(`${base}/api/cloud`, { method: "POST", headers: H(), body: JSON.stringify({ setup: { provider: "claude", apiKey: KEY } }) });
      const text = await res.text();
      expect(text).not.toContain(KEY);
      expect(JSON.parse(text)).toMatchObject({ ok: true, cloud: { provider: "claude", model: "claude-opus-5-5", host: "api.anthropic.com", source: "ui" } });
      expect(seen.at(-1)).toMatchObject({ test: true });
      expect((await fetch(`${base}/api/settings`, { method: "POST", headers: H(), body: JSON.stringify({ k: "remote_model", v: "1" }) })).status).toBe(200);
      const pol = await (await fetch(`${base}/api/policy`, { headers: H() })).text();
      expect(pol).not.toContain(KEY);
      expect(await (await fetch(`${base}/api/cloud`, { method: "DELETE", headers: H() })).json()).toEqual({ ok: true });
      expect(vault.setting("remote_model")).toBe("0");
    } finally { srv.close(); }
  });
});
