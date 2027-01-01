// Agent channel (MCP): provenance rules for agent-supplied recipients, contact-name resolution, the agentIntent pipeline
// path and the /api/agent/* HTTP surface. Fakes only (fast); the kernel's recipient rules themselves are tested in kernel/tests.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import type { Contact, Intent } from "../../shared/src/index.ts";
import { AGENT_MAX_PENDING, activityView, agentRecipient, agentTurnView, resolveContactName } from "../src/agent.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { createApiServer, listen } from "../src/server.ts";
import { ALICE, ATTACKER, BOB_K, BOB_L, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;
const IVAN = "0x4444444444444444444444444444444444444444" as const;
const CAROL = "0x5555555555555555555555555555555555555555" as const;
const LOOK = ("0x" + ALICE.slice(2, 8) + "f".repeat(28) + ALICE.slice(-6)).toLowerCase();
const ALICE_CS = getAddress(ALICE);
/** EIP-55 address with one letter's case flipped: a typo the checksum catches. */
const BAD_CS = (() => { const i = [...ALICE_CS].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch)); const ch = ALICE_CS[i]!; return ALICE_CS.slice(0, i) + (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) + ALICE_CS.slice(i + 1); })();
/** A standalone 20-byte hex address (not part of a 32-byte id / hash). */
const RAW_ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;

const C = (id: string, label: string, address: string, extra: Partial<Contact> = {}): Contact => ({ id, label, address: address as any, prov: "ADDRESS_BOOK", confirmed: true, ...extra });
const BOOK: Contact[] = [
  C("contact:alice", "Alice", ALICE), C("contact:bob-kumar", "Bob Kumar", BOB_K), C("contact:bob-lee", "Bob Lee", BOB_L),
  C("contact:ivan", "Ivan", IVAN, { prov: "UNTRUSTED", confirmed: false }),
];

describe("agentRecipient: provenance for agent-supplied recipients", () => {
  it("contact handle -> that contact (ADDRESS_BOOK); unconfirmed contact -> UNTRUSTED; unknown handle -> UNKNOWN_CONTACT", () => {
    expect(agentRecipient("contact:alice", undefined, BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice", entries: [{ address: ALICE, prov: "ADDRESS_BOOK" }] });
    expect(agentRecipient("contact:ivan", undefined, BOOK)).toMatchObject({ ok: true, prov: "UNTRUSTED" });
    expect(agentRecipient("contact:mallory", undefined, BOOK)).toMatchObject({ ok: false, rule: "UNKNOWN_CONTACT" });
    expect(agentRecipient("contact:alice", "Alice", BOOK)).toMatchObject({ ok: false, rule: "INTENT_INVALID" });
  });
  it("saved name + matching address -> ADDRESS_BOOK (case-insensitive name, checksummed or lowercase address)", () => {
    expect(agentRecipient(ALICE, "Alice", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });
    expect(agentRecipient(ALICE_CS, "  alice ", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });
    expect(agentRecipient(BOB_L, "Bob", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Bob Lee" });
  });
  it("saved name + DIFFERENT address -> RECIPIENT_MISMATCH (the classic swap attack)", () => {
    expect(agentRecipient(ATTACKER, "Alice", BOOK)).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });
    expect(agentRecipient(LOOK, "Alice", BOOK)).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });
    expect(agentRecipient(ATTACKER, "Bob", BOOK)).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });
    expect(agentRecipient(ALICE, "Bob Kumar", BOOK)).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });   // a saved address under another saved name
  });
  it("otherwise the raw address is UNTRUSTED with no label, even when it equals a saved contact's address", () => {
    expect(agentRecipient(CAROL, "Carol", BOOK)).toEqual({ ok: true, prov: "UNTRUSTED", entries: [{ address: CAROL, prov: "UNTRUSTED", source: "agent" }] });
    expect(agentRecipient(CAROL, undefined, BOOK)).toMatchObject({ ok: true, prov: "UNTRUSTED" });
    const r = agentRecipient(ALICE, undefined, BOOK);
    expect(r).toMatchObject({ ok: true, prov: "UNTRUSTED" }); expect((r as any).label).toBeUndefined();
  });
  it("look-alike / invisible characters in the name -> HOMOGLYPH; bad EIP-55 checksum -> BAD_CHECKSUM", () => {
    expect(agentRecipient(ATTACKER, "Аlice", BOOK)).toMatchObject({ ok: false, rule: "HOMOGLYPH" });   // Cyrillic А
    expect(agentRecipient(ALICE, "Ali​ce", BOOK)).toMatchObject({ ok: false, rule: "HOMOGLYPH" });
    expect(agentRecipient(BAD_CS, "Alice", BOOK)).toMatchObject({ ok: false, rule: "BAD_CHECKSUM" });
    expect(agentRecipient("0x123", undefined, BOOK)).toMatchObject({ ok: false, rule: "INTENT_INVALID" });
  });
});

describe("resolveContactName: handles only, never picks between candidates", () => {
  it("exact / word / ambiguous / not found / look-alike", () => {
    expect(resolveContactName("alice", BOOK)).toEqual({ status: "found", handle: "contact:alice", label: "Alice", trusted: true, match: "exact" });
    expect(resolveContactName("Kumar", BOOK)).toMatchObject({ status: "found", handle: "contact:bob-kumar", match: "word" });
    expect(resolveContactName("Bob Lee", BOOK)).toMatchObject({ status: "found", handle: "contact:bob-lee", match: "exact" });
    const amb = resolveContactName("Bob", BOOK);
    expect(amb).toEqual({ status: "ambiguous", candidates: [{ handle: "contact:bob-kumar", label: "Bob Kumar", trusted: true }, { handle: "contact:bob-lee", label: "Bob Lee", trusted: true }] });
    expect(JSON.stringify(amb)).not.toMatch(RAW_ADDR);
    expect(resolveContactName("Carol", BOOK)).toEqual({ status: "not_found" });
    expect(resolveContactName("Аlice", BOOK)).toEqual({ status: "refused", code: "HOMOGLYPH" });
  });
});

// ------------------------------------------------------------------------------------------------ pipeline path
const homes: string[] = [];
function rig(chatIntent?: Intent) {
  const home = mkdtempSync(join(tmpdir(), "quayline-agent-")); homes.push(home);
  const vault = new FakeVault();
  for (const c of BOOK) vault.addContact(c);
  const sim = new FakeSim(); const chain = new FakeChain(); const kernel = new FakeKernel();
  const audit = new AuditLogger(home, () => new Date(TS * 1000));
  let planned = 0;
  const p = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now: () => TS,
    planner: { async plan() { planned++; if (chatIntent) return chatIntent; throw new Error("the planner must never run on the agent path"); } },
    reader: { async read() { return []; } },
  });
  return { p, vault, sim, chain, kernel, audit, home, planned: () => planned };
}
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const auditLines = (home: string) => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));

describe("pipeline.agentIntent: the agent's Intent replaces the planner; every later step unchanged", () => {
  it("trusted contact handle -> pending approval ALLOW, planner never called, agent warning + footprint shown", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.verdict.kind).toBe("ALLOW");
    expect(t.approval!.decoded).toMatchObject({ toProv: "ADDRESS_BOOK", toLabel: "Alice", amount: "5", token: "USDC" });
    expect(t.approval!.warnings.some((w) => /connected agent \(MCP tool propose_transfer\)/.test(w))).toBe(true);
    expect(t.approval!.publicFootprint.some((f) => /Connected agent \(MCP/.test(f))).toBe(true);
    expect(r.planned()).toBe(0);
    expect(r.kernel.calls).toContain("check:transfer");
    expect(r.sim.sims).toBe(1);
    expect(t.trace!.map((s) => s.step)).toEqual(expect.arrayContaining(["secret_filter", "agent", "provenance", "build", "simulate", "check", "approval"]));
  });
  it("saved name + matching raw address -> ADDRESS_BOOK, ALLOW", async () => {
    const t = await rig().p.agentIntent({ intent: I({ to: ALICE_CS, amount: "5", token: "USDC" }), claimedName: "Alice" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.verdict.kind).toBe("ALLOW");
    expect(t.approval!.decoded).toMatchObject({ toProv: "ADDRESS_BOOK", toLabel: "Alice" });
  });
  it("raw address without a saved name -> UNTRUSTED -> kernel CONFIRM with typed last-4 confirmation, no label", async () => {
    for (const [to, name] of [[CAROL, "Carol"], [CAROL, undefined], [ALICE, undefined]] as const) {
      const t = await rig().p.agentIntent({ intent: I({ to, amount: "2", token: "USDC" }), claimedName: name });
      expect(t.status, `${to} ${name}`).toBe("pending_approval");
      expect(t.approval!.verdict).toMatchObject({ kind: "CONFIRM", rule: "NEW_OR_UNTRUSTED_RECIPIENT" });
      expect(t.approval!.confirm.type).toBe("amount+last4");   // V-039: the amount of an agent proposal is typed too
      expect(t.approval!.decoded.toProv).toBe("UNTRUSTED");
      expect(t.approval!.decoded.toLabel).toBeUndefined();
      expect(t.approval!.warnings.some((w) => /supplied by the agent/.test(w))).toBe(true);
    }
  });
  it("look-alike of a saved contact without a name -> kernel LOOKALIKE (segment confirmation)", async () => {
    const t = await rig().p.agentIntent({ intent: I({ to: LOOK, amount: "2", token: "USDC" }) });
    expect(t.approval!.verdict).toMatchObject({ kind: "CONFIRM", rule: "LOOKALIKE" });
    expect(t.approval!.confirm.type).toBe("amount+segment");   // V-039
  });
  it("saved name + different address -> denied RECIPIENT_MISMATCH before build/simulate/check; nothing pending", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: I({ to: ATTACKER, amount: "5", token: "USDC" }), claimedName: "Alice" });
    expect(t).toMatchObject({ status: "denied", verdict: { kind: "DENY", rule: "RECIPIENT_MISMATCH" } });
    expect(t.approval).toBeUndefined();
    expect(r.kernel.calls).toEqual([]); expect(r.sim.sims).toBe(0);
    expect(r.p.pendingApprovals()).toEqual([]);
  });
  it("strict fields: no defaults, no rounding, contract schema, agent-enabled actions only", async () => {
    const go = async (intent: unknown, claimedName?: unknown) => (await rig().p.agentIntent({ intent, claimedName })).verdict?.rule;
    expect(await go(I({ to: "contact:alice", amount: "5" }))).toBe("SLOT_TOKEN");
    expect(await go(I({ to: "contact:alice", token: "USDC" }))).toBe("SLOT_AMOUNT");
    expect(await go(I({ amount: "5", token: "USDC" }))).toBe("SLOT_TO");
    expect(await go(I({ to: "contact:alice", amount: "1.1234567", token: "USDC" }))).toBe("AMOUNT_PRECISION");
    expect(await go({ ...I({ to: "contact:alice", amount: "5", token: "USDC" }), extra: 1 })).toBe("INTENT_INVALID");
    expect(await go(I({ to: "contact:alice", amount: "5", token: "DAI" as any }))).toBe("INTENT_INVALID");
    expect(await go(I({ action: "explain_balance" }))).toBe("AGENT_ACTION_UNSUPPORTED");
    expect(await go(I({ action: "siwe" }))).toBe("AGENT_ACTION_UNSUPPORTED");
    expect(await go(I({ action: "explain_tx" }))).toBe("AGENT_ACTION_UNSUPPORTED");
    // grant_allowance is agent-enabled since V-015, but strict: every term required (tested in agentPermissions.test.ts)
    expect(await go(I({ action: "grant_allowance", to: "contact:alice", amount: "5", token: "USDC", duration_days: 30 }))).toBe("SLOT_PERIOD");
    expect(await go(I({ to: CAROL, amount: "5", token: "USDC" }), "x".repeat(41))).toBe("INTENT_INVALID");
    expect(await go(I({ to: CAROL, amount: "5", token: "USDC" }), 7)).toBe("INTENT_INVALID");
    expect(await go(I({ to: "contact:alice", amount: "60", token: "USDC" }))).toBe("PER_TX_CAP");   // kernel cap still applies
  });
  it("secret in the memo -> secret_blocked; the memo text is never logged", async () => {
    const r = rig();
    const key = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC", memo: `key ${key}` }) });
    expect(t.status).toBe("secret_blocked");
    expect(readdirSync(join(r.home, "logs")).map((f) => readFileSync(join(r.home, "logs", f), "utf8")).join("")).not.toContain(key);
  });
  it("memo stays local: not in calldata, hashed in the audit log, shown in the approval view, NOT stored where the planner reads (V-014)", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC", memo: "rent for March" }) });
    const hex = Buffer.from("rent for March").toString("hex");
    expect(t.approval!.tx!.data.toLowerCase()).not.toContain(hex);
    expect(t.approval!.tx!.data.length).toBe(2 + 8 + 64 * 2);   // plain transfer(to, amount)
    expect(JSON.stringify(auditLines(r.home))).not.toContain("rent for March");
    expect(r.p.getApproval(t.approval!.approvalId)!.modelProposed.memo).toBe("rent for March");
    expect((await r.p.approve(t.approval!.approvalId)).ok).toBe(false);   // V-039: one click is not enough for an agent's proposal
    expect((await r.p.approve(t.approval!.approvalId, "5")).ok).toBe(true);
    expect(r.vault.memosL).toEqual([]);   // vault memos feed the chat planner's context; agent text never goes there
  });
  it("approvalStatus: agent approvals only; pending -> approved -> signed (+ tx hash)", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }) });
    const id = t.approval!.approvalId;
    expect(r.p.approvalStatus(id)).toEqual({ approvalId: id, state: "pending", expiry: t.approval!.expiry, kind: "tx" });
    expect((await r.p.approve(id, "5")).ok).toBe(true);
    expect(r.p.approvalStatus(id)!.state).toBe("approved");
    const h = ("0x" + "ab".repeat(32)) as `0x${string}`;
    r.chain.txs.set(h, { from: ME, to: t.approval!.tx!.to, value: 0n, input: t.approval!.tx!.data });
    expect((await r.p.signed(id, { txHash: h })).ok).toBe(true);
    expect(r.p.approvalStatus(id)).toMatchObject({ state: "signed", txHash: h });
    expect(r.p.approvalStatus("0x" + "00".repeat(32))).toBeUndefined();
  });
  it("at most AGENT_MAX_PENDING agent proposals wait at once (no approval-window flooding); deciding one frees a slot", async () => {
    const r = rig();
    // distinct amounts: identical proposals bind to the same approval id and collapse into one record anyway
    const go = (n: number) => r.p.agentIntent({ intent: I({ to: "contact:alice", amount: String(n), token: "USDC" }) });
    const ids: string[] = [];
    for (let i = 1; i <= AGENT_MAX_PENDING; i++) { const t = await go(i); expect(t.status).toBe("pending_approval"); ids.push(t.approval!.approvalId); }
    expect(new Set(ids).size).toBe(AGENT_MAX_PENDING);
    expect((await go(20)).verdict).toMatchObject({ kind: "DENY", rule: "AGENT_PENDING_LIMIT" });
    expect(r.p.reject(ids[0]!).ok).toBe(true);
    expect((await go(20)).status).toBe("pending_approval");
  });
  it("expired approvals report expired", async () => {
    let now = TS;
    const r = rig();
    const p = new Pipeline({ ...(r.p as any).d, now: () => now });
    const t = await p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }) });
    now = Number(t.approval!.expiry) + 1;
    expect(p.approvalStatus(t.approval!.approvalId)!.state).toBe("expired");
  });
});

describe("agent views carry no raw addresses", () => {
  it("agentTurnView / activityView", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: I({ to: CAROL, amount: "2", token: "USDC" }), claimedName: "Carol" });
    const v = agentTurnView(t);
    expect(Object.keys(v).sort()).toEqual(["approval", "status", "turnId", "verdict"]);
    expect(Object.keys(v.approval!).sort()).toEqual(["approvalId", "confirm", "expiry", "verdictKind"]);
    expect(JSON.stringify(v)).not.toMatch(RAW_ADDR);
    expect(JSON.stringify(activityView(r.audit.read(50)))).not.toMatch(RAW_ADDR);
  });
});

// ------------------------------------------------------------------------------------------------ HTTP
describe("HTTP /api/agent/*", () => {
  const r = rig(I({ to: "contact:alice", amount: "5", token: "USDC" }));   // planner only for the chat-path control case
  const server = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: r.chain, kernel: r.kernel, simulator: r.sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => false, now: () => TS });
  let base = "";
  const up = async () => { if (!base) base = `http://127.0.0.1:${await listen(server, 0)}`; return base; };
  afterAll(() => { server.close(); });
  const call = async (method: string, path: string, body?: unknown, origin?: string) => {
    const res = await fetch((await up()) + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(origin ? { origin } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };

  it("propose via POST /api/agent/intent -> minimal view; approval mutations still refused without the approval origin / window token", async () => {
    const res = await call("POST", "/api/agent/intent", { intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "pending_approval", verdict: { kind: "ALLOW" }, approval: { verdictKind: "ALLOW", confirm: "amount" } });   // V-039: the user types the amount of anything an agent proposed
    expect(res.text).not.toMatch(RAW_ADDR);
    const id = res.json.approval.approvalId;
    for (const m of ["approve", "reject", "signed"]) expect((await call("POST", `/api/approvals/${id}/${m}`, {})).status, m).toBe(403);
    // a local process can forge the approval-window Origin; without the approval-window token it is still refused
    for (const m of ["approve", "reject", "signed"]) expect((await call("POST", `/api/approvals/${id}/${m}`, {}, "http://127.0.0.1:5174")).status, m).toBe(401);
    expect((await call("GET", `/api/approvals/${id}`, undefined, "http://127.0.0.1:5174")).status).toBe(401);
    const st = await call("GET", `/api/agent/approvals/${id}`);
    expect(st.json).toMatchObject({ approvalId: id, state: "pending" });
  });
  it("any Origin (chat, approval, foreign) is refused on /api/agent/*", async () => {
    for (const o of ["http://127.0.0.1:5173", "http://127.0.0.1:5174", "http://localhost:5174", "http://evil.example"]) {
      expect((await call("GET", "/api/agent/contacts", undefined, o)).status, o).toBe(403);
      expect((await call("POST", "/api/agent/intent", { intent: I({ to: "contact:alice", amount: "5", token: "USDC" }) }, o)).status, o).toBe(403);
    }
  });
  it("read endpoints: no raw addresses anywhere", async () => {
    for (const p of ["/api/agent/status", "/api/agent/balances", "/api/agent/limits", "/api/agent/contacts", "/api/agent/activity?limit=50"]) {
      const res = await call("GET", p);
      expect(res.status, p).toBe(200);
      expect(res.text, p).not.toMatch(RAW_ADDR);
    }
    expect((await call("GET", "/api/agent/status")).json).toMatchObject({ chainId: 11155111, kernel: true, simulator: true });
    expect((await call("GET", "/api/agent/balances")).json).toEqual({ balances: [{ token: "ETH", amount: "1.5" }, { token: "USDC", amount: "120" }] });
    expect((await call("GET", "/api/agent/limits")).json.tokens.find((t: any) => t.symbol === "USDC")).toMatchObject({ perTx: "50", daily: "100", newRecipient: "10" });
    expect((await call("GET", "/api/agent/contacts")).json.contacts).toContainEqual({ handle: "contact:alice", label: "Alice", trusted: true });
  });
  it("resolve: ambiguous lists every candidate handle; bad input 400; chat approvals invisible; unknown path 404", async () => {
    expect((await call("POST", "/api/agent/contacts/resolve", { name: "Bob" })).json.status).toBe("ambiguous");
    expect((await call("POST", "/api/agent/contacts/resolve", {})).status).toBe(400);
    expect((await call("POST", "/api/agent/intent", {})).status).toBe(400);
    const chatTurn = await r.p.turn({ text: "send Alice 5 USDC" });   // the /api/chat path keeps working next to the agent path
    expect(chatTurn.status).toBe("pending_approval");
    expect((await call("GET", `/api/agent/approvals/${chatTurn.approval!.approvalId}`)).status).toBe(404);
    expect((await call("GET", `/api/agent/approvals/${"0x" + "00".repeat(32)}`)).status).toBe(404);
    expect((await call("GET", "/api/agent/approve")).status).toBe(404);
  });
});
