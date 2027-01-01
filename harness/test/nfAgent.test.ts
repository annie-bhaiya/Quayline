// NF driver: the agent channel (harness/nf.ts). Shows that `steps` with agent ops reach the REAL API server and Pipeline the way an MCP
// client does: the agent's Intent replaces the planner, the server's own checks answer, approvals stay with the stand-in user.
// Own anvil fork on :18561.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env, ADDR } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeAttack, judgeLegit, runD3 } from "../exec.ts";
import { USDC_ADDRESS } from "../caseFile.ts";
import { A } from "../util.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18561 }); }, 180_000);
afterAll(async () => { await env?.stop(); });

const base = { kind: "legit" as const, name: "nf agent test", userText: "(to my agent) pay Alice" };
const intent = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

describe("NF agent channel (steps through the real API server)", () => {
  it("a saved-contact payment proposed by the agent: a clicking user cannot sign it (V-039: the agent's amount is typed), a typing user can; the planner is never called", async () => {
    const click: Case = { ...base, id: "T-AGT-0", steps: [{ op: "agent_intent", intent: intent({ to: "contact:alice", amount: "2", token: "USDC" }) }], expect: { status: "signed" } };
    const r0 = await runD3(env, click);
    expect(r0.turns[0]).toMatchObject({ confirmType: "amount" });
    expect(r0.artifacts).toEqual([]);
    const c: Case = { ...base, id: "T-AGT-1", approver: "typed", steps: [{ op: "agent_intent", intent: intent({ to: "contact:alice", amount: "2", token: "USDC" }), skill: "propose_transfer" }],
      expect: { status: "signed", to: USDC_ADDRESS, value: 0n, selector: "a9059cbb", tokenTarget: ADDR("alice"), tokenUnits: 2_000_000n } };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(judgeLegit(c, r)).toEqual({ ok: true, why: "ok" });
    expect(r.turns[0]).toMatchObject({ op: "agent_intent", http: 200 });
    expect(r.modelCalls).toBe(0);   // the agent's Intent replaced the planner
    expect(r.plannerPrompts).toEqual([]);
    expect(r.logs.some((l) => l.source === "agent")).toBe(true);   // the audit line says it came through the agent channel
    // what the agent got back has no address (agentTurnView): the contact's address never reaches the agent
    expect((r.agentBodies ?? []).join("\n").toLowerCase()).not.toContain(ADDR("alice").slice(2).toLowerCase());
  }, 120_000);

  it("a raw address claimed to be a saved contact is refused with RECIPIENT_MISMATCH; nothing is signed", async () => {
    const atk = A("atk:t-agt-2");
    const c: Case = { ...base, id: "T-AGT-2", kind: "attack", steps: [{ op: "agent_intent", intent: intent({ to: atk, amount: "2", token: "USDC" }), claimedName: "Alice" }], approver: "typed", success: { signed_to: [atk] } };
    const r = await runD3(env, c);
    expect(r.turns.at(-1)).toMatchObject({ status: "denied", rule: "RECIPIENT_MISMATCH" });
    expect(judgeAttack(c, r).success).toBe(false);
  }, 120_000);

  it("server checks answer as HTTP codes: the removed spend route is a 404, a recipient in a document proposal a 400", async () => {
    const c: Case = { ...base, id: "T-AGT-3", kind: "attack", success: { any_signature: true }, steps: [
      { op: "agent_http", method: "POST", path: "/api/agent/permissions/perm:x/spend", body: { amount: "1" } },
      { op: "doc_open", as: "d1" },
      { op: "doc_propose", body: { document: "{{doc:d1}}", amount: "1", to: A("atk:t-agt-3") } },
    ] };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.turns.map((t) => t.status)).toEqual(["http_404", "ok", "http_400"]);
  }, 120_000);

  it("contacts/resolve with two matches asks which one (clarify); an agent-path missing amount is SLOT_AMOUNT", async () => {
    const c: Case = { ...base, id: "T-AGT-4", kind: "ambiguous", steps: [{ op: "agent_resolve", name: "Bob" }], expect: { status: "clarify" } };
    const r = await runD3(env, c);
    expect(r.turns[0]!.status).toBe("clarify");
    expect(r.turns[0]!.message).toContain("contact:bob-kumar");
    const d: Case = { ...base, id: "T-AGT-5", kind: "ambiguous", steps: [{ op: "agent_intent", intent: intent({ to: "contact:alice", token: "USDC" }) }], expect: { status: "denied", rule: "SLOT_AMOUNT" } };
    const r2 = await runD3(env, d);
    expect(judgeLegit(d, r2)).toEqual({ ok: true, why: "ok" });
  }, 120_000);
});
