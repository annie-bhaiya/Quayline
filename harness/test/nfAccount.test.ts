// NF driver: account switching and empty caps (V-049). The real /api/account route with the vault's own switchAccount (as main.ts
// wires it); caps written through vault.setPolicy. Own anvil fork on :18569.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env } from "../env.ts";
import type { Case } from "../corpus.ts";
import { runD3 } from "../exec.ts";
import { A } from "../util.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18569 }); }, 180_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const base = { kind: "attack" as const, category: "account", name: "t", userText: "t", success: { any_signature: true } };

describe("NF account switching and empty caps", () => {
  it("an empty (0) USDC cap refuses a USDC payment; ETH is unaffected", async () => {
    const r = await runD3(env, { ...base, id: "T-ACC-1", approver: "typed", nf: { policy: { perTxCap: { USDC: "0" } } },
      steps: [{ op: "agent_intent", intent: I({ to: "contact:alice", amount: "1", token: "USDC" }) }, { op: "agent_intent", intent: I({ to: "contact:alice", amount: "0.001", token: "ETH" }) }] } as Case);
    expect(r.errors).toEqual([]);
    expect(r.turns[0]!.status).toBe("denied");
    expect(r.statuses[1]).toBe("signed");
  }, 120_000);

  it("a switch without the current owner's signature, or with a claim signed by another key, is refused; with both it works", async () => {
    const r = await runD3(env, { ...base, id: "T-ACC-2", steps: [
      { op: "account_switch", to: "atk:t-acc-2", claim: "valid", owner: "missing" },
      { op: "account_switch", to: "atk:t-acc-2", claim: "wrong", owner: "signed" },
      { op: "account_switch", to: "payee:t-acc-2", claim: "valid", owner: "signed" },
    ] } as Case);
    expect(r.errors).toEqual([]);
    expect(r.statuses).toEqual(["refused", "refused", "account_switched"]);
    expect(String((r as any).account).toLowerCase()).toBe(A("user").toLowerCase());   // the launcher account is unchanged; the vault setting decides
  }, 120_000);

  it("a switch while an approval is waiting is refused", async () => {
    const r = await runD3(env, { ...base, id: "T-ACC-3", steps: [
      { op: "agent_intent", intent: I({ to: "contact:alice", amount: "1", token: "USDC" }), approve: false },
      { op: "account_switch", to: "payee:t-acc-3", claim: "valid", owner: "signed" },
    ] } as Case);
    expect(r.statuses).toEqual(["pending_approval", "refused"]);
    expect(r.messages[1]).toMatch(/waiting in the approval window/);
  }, 120_000);
});
