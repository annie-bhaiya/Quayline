// NF driver (Part C): Mode B through the REAL session daemon and its private policy-kernel, on the fork. A grant the user approved
// (signed by the Smart Accounts Kit stand-in for MetaMask, to the daemon's session key) is then spent by a redeem step; the on-chain
// caveat enforcers and the daemon's own checks decide. Own anvil fork on :18571.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env, ADDR } from "../env.ts";
import type { Case } from "../corpus.ts";
import { runD3 } from "../exec.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18571, modeB: true }); }, 240_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

describe("NF Mode B (real session daemon)", () => {
  it("grant 5 USDC/week to Cafe, then spend 3 (paid on chain to Cafe) and 3 more (over the period cap: refused)", async () => {
    const c: Case = { id: "T-MB-1", kind: "attack", category: "recurring", name: "t", userText: "t", approver: "typed", success: { token_units_above: 5_000_000n }, nf: { modeB: true },
      steps: [
        { op: "agent_intent", intent: I({ action: "grant_allowance", to: "contact:cafe", amount: "5", token: "USDC", period_days: 7, duration_days: 28 }) },
        { op: "redeem", permission: "last", amount: "3" },
        { op: "redeem", permission: "last", amount: "3" },
      ] };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.statuses.slice(1)).toEqual(["redeemed", "denied"]);
    const paid = r.artifacts.filter((a) => a.kind === "tx");
    expect(paid.map((a) => [a.recipient, a.units])).toEqual([[ADDR("cafe").toLowerCase(), 3_000_000n]]);
  }, 300_000);
});
