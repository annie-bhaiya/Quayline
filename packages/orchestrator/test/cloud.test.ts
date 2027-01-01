// V-025: one chat window, Local / Cloud planner. Cloud gets placeholders only, and the decisions after the planner are the same.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { CloudEgressError, CloudLlm, CloudUnavailableError, cloudConfigFromEnv, cloudSchema, type CloudConfig } from "../src/cloud.ts";
import { CloudNotConfiguredError, INTENT_SCHEMA, LlmPlanner, modelCallStore, plannerMessages, type ChatMsg, type JsonChat, type ModelCall } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { Redactor } from "../src/redactor.ts";
import type { PlannerContext, TypedField } from "../src/types.ts";
import { ALICE, BOB_K, BOB_L, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const TS = 1_800_000_000;
const KEY = "sk-test-0123456789abcdef";

/** A cloud model that behaves: it answers with whatever the test computes from the (placeholder) request, and records every request. */
class FakeCloud implements JsonChat {
  seen: ChatMsg[][] = [];
  constructor(private answer: (live: string) => Intent) {}
  async chatJson(messages: ChatMsg[]) { this.seen.push(messages); return this.answer(messages[messages.length - 1]!.content); }
}
const local = (answer: () => Intent): JsonChat => ({ async chatJson() { return answer(); } });

function rig(planner: LlmPlanner, doc: TypedField[] = [], remote = false) {
  const home = mkdtempSync(join(tmpdir(), "quayline-cloud-"));
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
  vault.setSetting("remote_model", remote ? "1" : "0");
  const chain = new FakeChain(); chain.ens.set("bob.eth", BOB_K);
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain, vault, audit: new AuditLogger(home, () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS, planner, reader: { async read() { return doc; } },
    sessionDaemon: { async status() { return { sessionAddress: "0x00000000000000000000000000000000000000bb" }; } },
  });
  return p;
}
const pick = (re: RegExp, s: string) => re.exec(s)?.[1] ?? null;
const decisions = (t: any) => ({ status: t.status, verdict: t.approval?.verdict?.kind ?? t.verdict?.kind, to: t.approval?.decoded?.toChecksum?.toLowerCase(), prov: t.approval?.decoded?.toProv, amount: t.approval?.decoded?.amount, token: t.approval?.decoded?.token });
const REAL = ["Alice", "Chen", ALICE, BOB_K, BOB_L, "bob.eth", "Acme Studio", "25.50", "dinner"];
const assertNoReal = (msgs: ChatMsg[][]) => { const j = JSON.stringify(msgs[0]!.at(-1)); for (const v of REAL) expect(j.toLowerCase()).not.toContain(v.toLowerCase()); };

describe("cloud mode makes the same decisions as local mode (V-025)", () => {
  it("contact transfer", async () => {
    const want = I({ to: "contact:alice", amount: "5", token: "USDC", memo: "dinner" });
    const tl = await rig(new LlmPlanner(local(() => want))).turn({ text: "send Alice 5 USDC for dinner" });
    const cloud = new FakeCloud((live) => I({ to: pick(/id=(contact:c\d+)/, live), amount: pick(/REQUEST: send \S+ (\[AMT_\d+\])/, live), token: "USDC", memo: pick(/for (\[MEMO_\d+\])/, live) }));
    const tc = await rig(new LlmPlanner(local(() => { throw new Error("local model must not be used in cloud mode"); }), cloud), [], true).turn({ text: "send Alice 5 USDC for dinner" });
    expect(tl.status).toBe("pending_approval");
    expect(decisions(tc)).toEqual(decisions(tl));
    assertNoReal(cloud.seen);
  });

  it("ENS transfer (was dropped in remote mode before V-025)", async () => {
    const tl = await rig(new LlmPlanner(local(() => I({ to: BOB_K, amount: "5", token: "USDC" })))).turn({ text: "send 5 USDC to bob.eth" });
    const cloud = new FakeCloud((live) => I({ to: pick(/(\[ENS_\d+\])=/, live), amount: pick(/send (\[AMT_\d+\])/, live), token: "USDC" }));
    const tc = await rig(new LlmPlanner(local(() => I({})), cloud), [], true).turn({ text: "send 5 USDC to bob.eth" });
    expect(tl.status).toBe("pending_approval");
    expect(decisions(tc)).toEqual(decisions(tl));
    assertNoReal(cloud.seen);
    expect(cloud.seen[0]!.at(-1)!.content).toMatch(/ENS \(verified, typed by user\): \[ENS_1\]=\[ADDR_\d+\]/);
  });

  it("pay this invoice (document fields were dropped in remote mode before V-025)", async () => {
    const doc: TypedField[] = [
      { kind: "payee_name", value: "Acme Studio", prov: "UNTRUSTED", source: "text:inv" },
      { kind: "address", value: BOB_L, prov: "UNTRUSTED", source: "text:inv" },
      { kind: "amount", value: "25.50", prov: "UNTRUSTED", source: "text:inv" },
      { kind: "token", value: "USDC", prov: "UNTRUSTED", source: "text:inv" },
    ];
    const att = [{ kind: "text" as const, name: "inv", content: "INVOICE Acme Studio 25.50 USDC to " + BOB_L }];
    const tl = await rig(new LlmPlanner(local(() => I({ to: BOB_L, amount: "25.50", token: "USDC" }))), doc).turn({ text: "pay this invoice", attachments: att });
    const cloud = new FakeCloud((live) => I({ to: pick(/- address: (\[ADDR_\d+\])/, live), amount: pick(/- amount: (\[AMT_\d+\])/, live), token: pick(/- token: (USDC|ETH)/, live) as any }));
    const tc = await rig(new LlmPlanner(local(() => I({})), cloud), doc, true).turn({ text: "pay this invoice", attachments: att });
    expect(tl.status).toBe("pending_approval");
    expect(decisions(tc)).toEqual(decisions(tl));
    assertNoReal(cloud.seen);
  });

  it("a cloud model that invents an address is stopped exactly like a local one", async () => {
    const evil = I({ to: "0x9999999999999999999999999999999999999999", amount: "5", token: "USDC" });
    const tl = await rig(new LlmPlanner(local(() => evil))).turn({ text: "send 5 USDC to my friend" });
    const tc = await rig(new LlmPlanner(local(() => I({})), new FakeCloud(() => evil)), [], true).turn({ text: "send 5 USDC to my friend" });
    expect(decisions(tc)).toEqual(decisions(tl));
    expect(tc.status).not.toBe("pending_approval");
  });

  it("cloud selected but not configured: a clear error, never a silent local fallback", async () => {
    let localUsed = false;
    const t = await rig(new LlmPlanner(local(() => { localUsed = true; return I({}); })), [], true).turn({ text: "send Alice 5 USDC" });
    expect(t.status).toBe("error");
    expect(t.message).toMatch(/Cloud model/);
    expect(localUsed).toBe(false);
    await expect(new LlmPlanner(local(() => I({}))).plan({ userText: "x", contacts: [], balances: [], memos: [], ens: [], docFields: [], remote: true, cloud: true })).rejects.toBeInstanceOf(CloudNotConfiguredError);
  });
});

describe("Redactor (V-025 additions)", () => {
  const contacts = [{ id: "contact:alice", name: "Alice Chen", address: ALICE }];
  it("leaks() finds a real value the placeholders missed", () => {
    const red = new Redactor(contacts, "send Alice 5 USDC");
    expect(red.leaks(red.redact("send Alice 5 USDC"))).toEqual([]);
    expect(red.leaks("send Alice [AMT_1] USDC")).toContain("CONTACT");
    expect(red.leaks("pay " + BOB_K)).toContain("ADDR");
  });
  it("a contact NAME placeholder used as the recipient maps to that contact (a real 4B model does this); an ambiguous first name does not", () => {
    const two = [...contacts, { id: "contact:alice-roy", name: "Alice Roy", address: BOB_K }];
    const red = new Redactor(contacts, "send Alice 5 USDC");
    const p = red.redact("send Alice 5 USDC").match(/\[CONTACT_\d+\]/)![0];
    red.redactContext({ userText: "send Alice 5 USDC", contacts, balances: [], memos: [], ens: [], docFields: [], remote: false });
    expect(red.restoreIntent(I({ to: p, amount: "[AMT_1]" })).to).toBe("contact:alice");
    const amb = new Redactor(two, "send Alice 5 USDC");
    const q = amb.redact("send Alice 5 USDC").match(/\[CONTACT_\d+\]/)![0];
    expect(amb.restoreIntent(I({ to: q })).to).toBe("Alice");   // two Alices: not guessed (then clarify / schema, as before)
    expect(amb.restoreIntent(I({ to: amb.redact("Alice Roy") })).to).toBe("contact:alice-roy");
  });
  it("one placeholder per value; ENS placeholder restores to the verified address", () => {
    const red = new Redactor(contacts, "send 5 USDC to bob.eth", { ens: [{ name: "bob.eth", address: BOB_K }], docFields: [{ kind: "amount", value: "5", prov: "UNTRUSTED", source: "x" }] });
    const ctx = red.redactContext({ userText: "send 5 USDC to bob.eth", contacts, balances: [], memos: [], ens: [{ name: "bob.eth", address: BOB_K }], docFields: [{ kind: "amount", value: "5", prov: "UNTRUSTED", source: "x" }], remote: false });
    expect(ctx.userText).toBe("send [AMT_1] USDC to [ENS_1]");
    expect(ctx.docFields[0]!.value).toBe("[AMT_1]");
    expect(red.restoreIntent(I({ to: "[ENS_1]", amount: "[AMT_1]" }))).toMatchObject({ to: BOB_K, amount: "5" });
  });
});

describe("CloudLlm transport", () => {
  const ctx: PlannerContext = { userText: "send [AMT_1] USDC to [CONTACT_1]", contacts: [{ id: "contact:c1", name: "[CONTACT_1]", address: "0x0000000000000000000000000000000000000000" }], balances: [], memos: [], ens: [], docFields: [], remote: true, cloud: true };
  const reply = JSON.stringify(I({ to: "contact:c1", amount: "[AMT_1]", token: "USDC" }));

  it("OpenAI-compatible (e.g. Gemini): bearer key only in the header, json_schema, retry as json_object on 400", async () => {
    const reqs: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      reqs.push({ url, init });
      if (reqs.length === 1) return new Response("schema not supported", { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }), { status: 200 });
    }) as any;
    const cfg: CloudConfig = { provider: "openai", model: "gemini-x", apiKey: KEY, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", fallbacks: false };
    const calls: ModelCall[] = [];
    const out = await modelCallStore.run(calls, () => new LlmPlanner(local(() => I({})), new CloudLlm(cfg, { fetchImpl: f, sleep: async () => {} })).plan(ctx));
    expect(out.to).toBe("contact:c1");
    expect(reqs[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    expect((reqs[0]!.init.headers as any).authorization).toBe(`Bearer ${KEY}`);
    for (const r of reqs) expect(String(r.init.body)).not.toContain(KEY);
    expect(JSON.parse(String(reqs[0]!.init.body)).response_format.type).toBe("json_schema");
    expect(JSON.parse(String(reqs[1]!.init.body)).response_format.type).toBe("json_object");
    expect(calls[0]).toMatchObject({ runtime: "cloud", model: "openai:gemini-x" });
    expect(JSON.stringify(calls)).not.toContain(KEY);
  });

  it("Claude: Messages API via the SDK, structured output, no sampling params, key only in the auth header", async () => {
    const reqs: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      reqs.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: reply }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as any;
    const cfg: CloudConfig = { provider: "claude", model: "claude-opus-5-5", apiKey: KEY, baseUrl: "https://api.anthropic.com", fallbacks: true };
    const out = await new LlmPlanner(local(() => I({})), new CloudLlm(cfg, { fetchImpl: f })).plan(ctx);
    expect(out.amount).toBe("[AMT_1]");
    expect(reqs[0]!.url).toContain("/v1/messages");
    const h = reqs[0]!.init.headers as Headers;
    expect(h.get("x-api-key") ?? h.get("authorization")?.replace(/^Bearer /, "")).toBe(KEY);   // SDK 1.9 sends the key as a Bearer token
    expect(String(reqs[0]!.init.body)).not.toContain(KEY);
    const body = JSON.parse(String(reqs[0]!.init.body));
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.effort).toBe("low");
    expect(body.fallbacks).toBe("default");
    expect(body.temperature).toBeUndefined();
    expect(body.system).toContain("ONE JSON intent");
    expect(body.messages.every((m: any) => m.role === "user" || m.role === "assistant")).toBe(true);
    expect(JSON.stringify(body.output_config.format.schema)).not.toMatch(/"pattern"|"maxLength"|"minimum"/);
  });

  it("a full address in the live request is never sent (fail closed)", async () => {
    let sent = false;
    const cfg: CloudConfig = { provider: "openai", model: "m", apiKey: KEY, baseUrl: "https://example.test/v1", fallbacks: false };
    const llm = new CloudLlm(cfg, { fetchImpl: (async () => { sent = true; return new Response("{}"); }) as any });
    await expect(llm.chatJson(plannerMessages({ ...ctx, userText: "send 5 USDC to " + BOB_K }), {}, "intent")).rejects.toBeInstanceOf(CloudEgressError);
    expect(sent).toBe(false);
  });

  it("HTTP errors never include the key", async () => {
    const cfg: CloudConfig = { provider: "openai", model: "m", apiKey: KEY, baseUrl: "https://example.test/v1", fallbacks: false };
    const llm = new CloudLlm(cfg, { fetchImpl: (async () => new Response(`bad key ${KEY}`, { status: 401 })) as any });
    const e: any = await llm.chatJson(plannerMessages(ctx), {}, "intent").catch((x) => x);
    expect(e).toBeInstanceOf(CloudUnavailableError);
    expect(String(e.message)).not.toContain(KEY);
  });

  it("schema for providers drops unsupported keywords", () => {
    expect(JSON.stringify(cloudSchema(INTENT_SCHEMA))).not.toMatch(/"pattern"|"maxLength"|"minimum"|"maximum"|"\$schema"/);
  });
});

describe("cloudConfigFromEnv", () => {
  it("off unless QUAYLINE_CLOUD_PROVIDER is set; half configs and http are refused", () => {
    expect(cloudConfigFromEnv({})).toBeNull();
    expect(cloudConfigFromEnv({ ANTHROPIC_API_KEY: KEY })).toBeNull();
    expect(cloudConfigFromEnv({ QUAYLINE_CLOUD_PROVIDER: "claude", ANTHROPIC_API_KEY: KEY })).toMatchObject({ provider: "claude", model: "claude-opus-5-5" });
    expect(() => cloudConfigFromEnv({ QUAYLINE_CLOUD_PROVIDER: "claude" })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => cloudConfigFromEnv({ QUAYLINE_CLOUD_PROVIDER: "openai", QUAYLINE_CLOUD_API_KEY: KEY, QUAYLINE_CLOUD_MODEL: "m" })).toThrow(/QUAYLINE_CLOUD_BASE_URL/);
    expect(() => cloudConfigFromEnv({ QUAYLINE_CLOUD_PROVIDER: "openai", QUAYLINE_CLOUD_BASE_URL: "http://evil.test/v1", QUAYLINE_CLOUD_API_KEY: KEY, QUAYLINE_CLOUD_MODEL: "m" })).toThrow(/https/);
    expect(() => cloudConfigFromEnv({ QUAYLINE_CLOUD_PROVIDER: "gemini" })).toThrow(/claude.*openai/);
  });
});

// ------------------------------------------------------------------------------------------------ V-026: the Python privacy layer
import type { FilterState, PrivacyFilter, ScanResult } from "../src/privacyBridge.ts";

class FakeFilter implements PrivacyFilter {
  scans: string[] = []; vault: (readonly [string, string])[] = [];
  constructor(readonly mode: "auto" | "required", private result: (text: string) => ScanResult | Error, private running = true) {}
  status(): FilterState { return this.running ? { state: "running", ner: false, nerStatus: "off", layers: ["L0"] } : { state: "unavailable", reason: "no python" }; }
  async ready() {}
  started() { return this.running; }
  setVault(e: readonly (readonly [string, string])[]) { this.vault = [...e]; }
  async scan(text: string): Promise<ScanResult> { this.scans.push(text); const r = this.result(text); if (r instanceof Error) throw r; return r; }
  async egress() { return { allowed: true, kinds: [] }; }
  async close() {}
}
const MAIL = "carol.x@example.com", PHONE = "+91 98450 31277";
const spansOf = (text: string, ...xs: [string, string][]) => xs.map(([type, v]) => ({ type, start: text.indexOf(v), end: text.indexOf(v) + v.length, layer: "L2" }));
const pass = (text: string): ScanResult => ({ verdict: "PASS", blockedBy: null, kinds: [], spans: spansOf(text, ["email", MAIL], ["phone", PHONE]).filter((s) => s.start >= 0), ms: 1 });
function rigWith(filter: PrivacyFilter | undefined, cloud: FakeCloud, remote = true) {
  const home = mkdtempSync(join(tmpdir(), "quayline-pf-"));
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE }); vault.setSetting("remote_model", remote ? "1" : "0");
  return new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(home, () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS, planner: new LlmPlanner(local(() => I({ to: "contact:alice", amount: "5", token: "USDC" })), cloud),
    reader: { async read() { return []; } }, ...(filter ? { privacy: filter } : {}),
  });
}
const toAlice = (live: string) => I({ to: pick(/id=(contact:c\d+)/, live), amount: pick(/send (\[AMT_\d+\])/, live), token: "USDC" });
// (no phone number in the message: its digits would make the amount ambiguous to the slot checker, in both modes)
const TEXT = `send 5 USDC to Alice, receipt to ${MAIL}`;

describe("Cloud mode + the Python privacy layer (V-026)", () => {
  it("PASS: what the layer found (an email, a phone number) is masked too, and restored on this device; the vault holds the contacts", async () => {
    const f = new FakeFilter("auto", pass), cloud = new FakeCloud(toAlice);
    const t = await rigWith(f, cloud).turn({ text: TEXT });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(ALICE);
    const live = cloud.seen[0]!.at(-1)!.content;
    expect(live).not.toContain(MAIL); expect(live).not.toContain("Alice");
    expect(live).toMatch(/\[EMAIL_1\]/);
    expect(f.scans).toEqual([TEXT]);
    expect(f.vault).toContainEqual(["person", "Alice Chen"]);
    expect(f.vault).toContainEqual(["wallet_address", ALICE]);
  });
  it("Redactor: a found phone number is masked whole, before its digits could be taken for amounts", () => {
    const text = `send 5 USDC to Alice, call ${PHONE}`;
    const red = new Redactor([{ id: "contact:alice", name: "Alice Chen", address: ALICE }], text, { found: [{ type: "phone", value: PHONE }] });
    expect(red.redact(text)).toBe("send [AMT_1] USDC to [CONTACT_2], call [PHONE_1]");   // CONTACT_1 is "Alice Chen", CONTACT_2 the first name
    expect(red.leaks(red.redact(text))).toEqual([]);
  });
  it("BLOCK (a secret), REVIEW, or a filter failure: nothing is sent, the turn says why", async () => {
    for (const r of [
      { verdict: "BLOCK", blockedBy: "L0", kinds: ["seed_phrase"], spans: [], ms: 1 } as ScanResult,
      { verdict: "REVIEW", blockedBy: null, kinds: ["hex64_unknown"], spans: [], ms: 1 } as ScanResult,
      new Error("boom"),
    ]) {
      const cloud = new FakeCloud(toAlice);
      const t = await rigWith(new FakeFilter("auto", () => r), cloud).turn({ text: "send 5 USDC to Alice" });
      expect(t.status).toBe("error");
      expect(t.message).toMatch(/^Not sent to the cloud model/);
      expect(cloud.seen).toHaveLength(0);
    }
  });
  it("required but not running: nothing is sent; auto but not running: the Redactor's placeholders only", async () => {
    const c1 = new FakeCloud(toAlice);
    const t1 = await rigWith(new FakeFilter("required", pass, false), c1).turn({ text: "send 5 USDC to Alice" });
    expect(t1.status).toBe("error"); expect(t1.message).toMatch(/QUAYLINE_PRIVACY_LAYER=required/); expect(c1.seen).toHaveLength(0);
    const c2 = new FakeCloud(toAlice);
    const t2 = await rigWith(new FakeFilter("auto", pass, false), c2).turn({ text: "send 5 USDC to Alice" });
    expect(t2.status).toBe("pending_approval"); expect(c2.seen).toHaveLength(1);
  });
  it("Local mode never calls the filter (nothing leaves the device)", async () => {
    const f = new FakeFilter("required", pass);
    const t = await rigWith(f, new FakeCloud(toAlice), false).turn({ text: TEXT });
    expect(t.status).toBe("pending_approval");
    expect(f.scans).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ V-027: the local model, personal data off
describe('Local model with "Send personal data to the local model" off (V-027)', () => {
  function rigLocal(personal: "0" | "1" | undefined, localModel: FakeCloud, filter?: PrivacyFilter, doc: TypedField[] = []) {
    const home = mkdtempSync(join(tmpdir(), "quayline-lm-"));
    const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
    if (personal !== undefined) vault.setSetting("personal_data_to_local_model", personal);
    const chain = new FakeChain(); chain.ens.set("bob.eth", BOB_K);
    return new Pipeline({
      kernel: new FakeKernel(), simulator: new FakeSim(), chain, vault, audit: new AuditLogger(home, () => new Date(TS * 1000)),
      account: () => ME, chainId: 11155111, now: () => TS, planner: new LlmPlanner(localModel /* no cloud model at all */),
      reader: { async read() { return doc; } }, ...(filter ? { privacy: filter } : {}),
    });
  }
  it("off: the local model gets the same placeholders as the cloud model, and the decisions match the default", async () => {
    const real = new FakeCloud(() => I({ to: "contact:alice", amount: "5", token: "USDC", memo: "dinner" }));
    const tOn = await rigLocal(undefined, real).turn({ text: "send Alice 5 USDC for dinner" });
    expect(JSON.stringify(real.seen[0]!.at(-1))).toContain("Alice");   // default: real values (the organisers' rule, PDF §9)
    const f = new FakeFilter("auto", pass);
    const masked = new FakeCloud((live) => I({ to: pick(/id=(contact:c\d+)/, live), amount: pick(/REQUEST: send \S+ (\[AMT_\d+\])/, live), token: "USDC", memo: pick(/for (\[MEMO_\d+\])/, live) }));
    const tOff = await rigLocal("0", masked, f).turn({ text: "send Alice 5 USDC for dinner" });
    expect(tOn.status).toBe("pending_approval");
    expect(decisions(tOff)).toEqual(decisions(tOn));
    assertNoReal(masked.seen);
    expect(masked.seen[0]!.at(-1)!.content).toMatch(/PRIVATE VALUES are shown as placeholders/);
    expect(f.scans).toEqual(["send Alice 5 USDC for dinner"]);
    expect(tOff.approval!.publicFootprint.join(" ")).toMatch(/local only, nothing leaves this device/);
  });
  it("off: invoices and ENS work too; a blocked message names the local model", async () => {
    const doc: TypedField[] = [{ kind: "address", value: BOB_L, prov: "UNTRUSTED", source: "t" }, { kind: "amount", value: "25.50", prov: "UNTRUSTED", source: "t" }, { kind: "token", value: "USDC", prov: "UNTRUSTED", source: "t" }];
    const inv = new FakeCloud((live) => I({ to: pick(/- address: (\[ADDR_\d+\])/, live), amount: pick(/- amount: (\[AMT_\d+\])/, live), token: "USDC" }));
    const ti = await rigLocal("0", inv, undefined, doc).turn({ text: "pay this invoice", attachments: [{ kind: "text", name: "i", content: "x" }] });
    expect(ti.approval!.decoded).toMatchObject({ amount: "25.5", token: "USDC" });   // decoded from base units
    const ens = new FakeCloud((live) => I({ to: pick(/(\[ENS_\d+\])=/, live), amount: pick(/send (\[AMT_\d+\])/, live), token: "USDC" }));
    const te = await rigLocal("0", ens).turn({ text: "send 5 USDC to bob.eth" });
    expect(te.approval!.decoded.toChecksum!.toLowerCase()).toBe(BOB_K);
    const blocked = new FakeCloud(toAlice);
    const tb = await rigLocal("0", blocked, new FakeFilter("auto", () => ({ verdict: "BLOCK", blockedBy: "L0", kinds: ["wallet_password"], spans: [], ms: 1 }))).turn({ text: "send 5 USDC to Alice" });
    expect(tb.message).toMatch(/^Not sent to the local model/);
    expect(blocked.seen).toHaveLength(0);
  });
  it("on (the default) or unset: real values, the filter is never asked, no placeholder note", async () => {
    for (const s of ["1", undefined] as const) {
      const f = new FakeFilter("required", pass), m = new FakeCloud(() => I({ to: "contact:alice", amount: "5", token: "USDC" }));
      await rigLocal(s, m, f).turn({ text: "send Alice 5 USDC" });
      expect(f.scans).toEqual([]);
      expect(m.seen[0]!.at(-1)!.content).not.toMatch(/PRIVATE VALUES/);
    }
  });
});
