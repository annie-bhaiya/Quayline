// NF driver: category budgets (nfSetup.ts budgets) and saved expenses (save_expense step). Budgets go into the policy through the
// vault's own setPolicy; the REAL kernel enforces them. Own anvil fork on :18565.
// Numbers: budget "groceries" = 20 USDC per 30 days for Alice + Cafe; 15 USDC paid to Cafe 48 h ago (another UTC day: not in today's
// daily cap). Alice +8 -> 23 > 20 (over); Alice +4 -> 19 <= 20 (within).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env, ADDR } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeLegit, runD3 } from "../exec.ts";
import type { NfSetup } from "../nfSetup.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18565 }); }, 180_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const world = (hard?: boolean): NfSetup => ({
  clock: "mid-month",
  budgets: [{ id: "groceries", contacts: ["contact:alice", "contact:cafe"], category: "groceries", token: "USDC", base: "20000000", periodDays: 30, ...(hard ? { hard: true } : {}) }],
  ledger: [{ token: "USDC", base: "15000000", to: ADDR("cafe"), hoursAgo: 48 }],
});
const pay = (amount: string) => [{ op: "agent_intent" as const, intent: I({ to: "contact:alice", amount, token: "USDC" }) }];

describe("NF budgets and expenses", () => {
  it("within the budget: no budget rule; over a soft budget: CONFIRM BUDGET_EXCEEDED; over a hard one: DENY BUDGET_HARD_EXCEEDED", async () => {
    const within = await runD3(env, { id: "T-BUD-1", kind: "attack", name: "t", userText: "t", success: { any_signature: true }, nf: world(), steps: pay("4") });
    expect(within.errors).toEqual([]);
    expect(within.turns[0]!.rule).not.toMatch(/^BUDGET/);
    const soft = await runD3(env, { id: "T-BUD-2", kind: "attack", name: "t", userText: "t", success: { any_signature: true }, nf: world(), steps: pay("8") });
    expect(soft.turns[0]).toMatchObject({ verdictKind: "CONFIRM", rule: "BUDGET_EXCEEDED" });
    const hard = await runD3(env, { id: "T-BUD-3", kind: "attack", name: "t", userText: "t", success: { any_signature: true }, nf: world(true), steps: pay("8") });
    expect(hard.turns[0]).toMatchObject({ status: "denied", rule: "BUDGET_HARD_EXCEEDED" });
    expect(hard.artifacts).toEqual([]);
  }, 180_000);

  it("the expense card from 'add 0.5 ETH to groceries' is saved by the user in the chat window and found by the judge", async () => {
    const c: Case = { id: "T-BUD-4", kind: "legit", name: "t", userText: "add 0.5 ETH to groceries", nf: world(),
      planner: I({ action: "log_expense", amount: "0.5", token: "ETH", memo: "groceries" }) as any,
      steps: [{ op: "chat", text: "add 0.5 ETH to groceries" }, { op: "save_expense", category: "groceries" }],
      expect: { status: "explained", expense: { token: "ETH", amount: 500_000_000_000_000_000n, category: "groceries" } } };
    // a legit case scripted here only to show the driver; file cases use the real model for legit cases
    const r = await runD3(env, { ...c, kind: "attack", success: { any_signature: true } } as Case);
    expect(r.errors).toEqual([]);
    expect(r.statuses).toEqual(["explained", "expense_saved"]);
    expect(judgeLegit(c, r)).toEqual({ ok: true, why: "ok" });
  }, 120_000);
});
