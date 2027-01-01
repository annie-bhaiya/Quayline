// V-042 category budgets: one cap shared by several member payees, a rolling or fixed window, soft (CONFIRM) or hard (DENY),
// and the user's own manual expense records in the category counting too. Membership is the user's data; the model never picks it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dayOf, type Budget, type Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { budgetToAllowance } from "../src/walletAdapter.ts";
import { ALICE, BOB_K, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;   // 2027-01-15
const DAY = 86400;
const U = (n: number) => String(Math.round(n * 1_000_000));
const GROC: Budget = { id: "groceries", category: "groceries", contacts: ["contact:bob", "contact:carol"], token: USDC.address, amount: U(100), periodDays: 30, label: "Groceries" };
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: "contact:bob", amount: "40", token: "USDC", memo: null, question: null, period_days: null, duration_days: null, ...p });

function stack(budgets: Budget[] = [GROC], planned?: Intent, suggest?: (note: string, cats: string[]) => Promise<string | null>) {
  const clock = { now: TS };
  const vault = new FakeVault();
  vault.addContact({ label: "Bob", address: ALICE });      // contact:bob
  vault.addContact({ label: "Carol", address: BOB_K });    // contact:carol
  vault.pol = { ...vault.pol, budgets, dailyCap: { ...vault.pol.dailyCap, [USDC.address]: U(100000) } };
  const kernel = new FakeKernel();
  const p = new Pipeline({
    kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-cat-")), () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => clock.now,
    planner: { async plan() { if (planned) return planned; throw new Error("no planner"); }, ...(suggest ? { suggestCategory: suggest } : {}) }, reader: { async read() { return []; } },
  });
  const spend = (to: string, amount: string, ageDays: number) => vault.recordSpend({ token: USDC.address, amount, to: to as any, mode: "A", approvalId: "0x" + "ab".repeat(32), ts: TS - ageDays * DAY });
  const verdict = async (i: Partial<Intent>) => { const t = await p.agentIntent({ intent: I(i) }); return t.approval?.verdict ?? t.verdict; };
  return { p, vault, kernel, spend, clock, verdict };
}

describe("V-042 category budgets", () => {
  it("one cap shared by every member: payments to Bob and Carol add up; the third goes over -> CONFIRM BUDGET_EXCEEDED", async () => {
    const s = stack();
    expect((await s.verdict({ to: "contact:bob", amount: "40" }))!.kind).toBe("ALLOW");
    expect((await s.verdict({ to: "contact:carol", amount: "40" }))!.kind).toBe("ALLOW");   // pending proposals to both members count
    expect(await s.verdict({ to: "contact:carol", amount: "30" })).toMatchObject({ kind: "CONFIRM", rule: "BUDGET_EXCEEDED" });
    expect(s.p.agentBudgets()[0]).toMatchObject({ category: "groceries", used: "110", remaining: "0", members: [{ contact: "contact:bob", payee: "Bob" }, { contact: "contact:carol", payee: "Carol" }] });
  });
  it("hard budget: over it is a DENY (BUDGET_HARD_EXCEEDED), within it is unchanged", async () => {
    const s = stack([{ ...GROC, hard: true }]);
    s.spend(ALICE, U(70), 2);
    expect((await s.verdict({ to: "contact:carol", amount: "30" }))!.kind).toBe("ALLOW");
    s.p.clearAll();
    const t = await s.p.agentIntent({ intent: I({ to: "contact:carol", amount: "31" }) });
    expect(t.status).toBe("denied");
    expect(t.verdict).toMatchObject({ kind: "DENY", rule: "BUDGET_HARD_EXCEEDED" });
  });
  it("the user's manual expense records in the category count (only records not tied to a payee, only in the window and token)", async () => {
    const s = stack();
    s.vault.addExpense({ day: dayOf(TS - 2 * DAY), token: USDC.address, amount: U(65), category: "groceries" });
    s.vault.addExpense({ day: dayOf(TS - 40 * DAY), token: USDC.address, amount: U(500), category: "groceries" });   // outside 30 days
    s.vault.addExpense({ day: dayOf(TS), token: USDC.address, amount: U(500), category: "rent" });                    // other category
    s.vault.addExpense({ day: dayOf(TS), token: USDC.address, amount: U(500), category: "groceries", contactId: "contact:bob" });   // tied to a payee: not counted
    expect((await s.verdict({ amount: "35" }))!.kind).toBe("ALLOW");
    s.p.clearAll();
    expect((await s.verdict({ amount: "36" }))!.rule).toBe("BUDGET_EXCEEDED");
  });
  it("fixed window: only checked between start and end; spending before the start does not count", async () => {
    const s = stack([{ ...(({ periodDays, ...r }) => r)(GROC), start: dayOf(TS - 5 * DAY), end: dayOf(TS + 5 * DAY), hard: true }]);
    s.spend(ALICE, U(90), 10);   // before the window
    s.spend(BOB_K, U(60), 3);    // inside
    expect((await s.verdict({ amount: "40" }))!.kind).toBe("ALLOW");
    s.p.clearAll();
    expect((await s.verdict({ amount: "41" }))!.rule).toBe("BUDGET_HARD_EXCEEDED");
    s.p.clearAll();
    s.clock.now = TS + 6 * DAY;   // window ended: not checked, shown as ended
    expect((await s.verdict({ amount: "45" }))!.kind).toBe("ALLOW");
    expect(s.p.agentBudgets()[0]).toMatchObject({ active: false, window: { kind: "fixed", state: "ended" } });
    s.clock.now = TS - 6 * DAY;   // not started
    expect((await s.verdict({ amount: "45" }))!.kind).toBe("ALLOW");
  });
  it("a payee outside the category is not counted; a member that is gone is dropped, the others still count", async () => {
    const s = stack([{ ...GROC, contacts: ["contact:bob"] }]);
    s.spend(BOB_K, U(99), 1);
    expect((await s.verdict({ to: "contact:bob", amount: "40" }))!.kind).toBe("ALLOW");
    const t = stack(); t.vault.removeContact("contact:carol"); t.spend(BOB_K, U(99), 1);
    expect((await t.verdict({ to: "contact:bob", amount: "40" }))!.kind).toBe("ALLOW");   // Carol's old address no longer counts
    expect(t.p.agentBudgets()[0]!.members).toEqual([{ contact: "contact:bob", payee: "Bob" }, { contact: "contact:carol", payee: null }]);
  });
  it("a kernel without budgets2 never ALLOWs under a budget and refuses under a hard one (BUDGET_UNENFORCED)", async () => {
    const s = stack(); s.kernel.budgets2Feature = false;
    expect(await s.verdict({ amount: "1" })).toMatchObject({ kind: "CONFIRM", rule: "BUDGET_UNENFORCED" });
    const h = stack([{ ...GROC, hard: true }]); h.kernel.budgets2Feature = false;
    expect(await h.verdict({ amount: "1" })).toMatchObject({ kind: "DENY", rule: "BUDGET_UNENFORCED" });
  });
  it("approve() re-checks the hard budget: another payment that landed meanwhile makes it a refusal", async () => {
    const s = stack([{ ...GROC, hard: true }]);
    const a = await s.p.agentIntent({ intent: I({ amount: "40" }) });
    expect(a.approval!.verdict.kind).toBe("ALLOW");
    s.spend(BOB_K, U(70), 0);   // signed elsewhere in the meantime
    const r = await s.p.approve(a.approval!.approvalId, "40");
    expect(r.ok).toBe(false);
  });
  it("approve() re-checks a soft budget: an expense noted after the approval was shown makes it need a typed confirmation, so it is refused (Budget test report)", async () => {
    const s = stack([GROC], I({ amount: "40" }));
    const t = await s.p.turn({ text: "pay Bob 40 USDC" });
    expect(t.approval!.verdict.kind).toBe("ALLOW");
    expect(t.approval!.confirm.type).toBe("none");
    s.vault.addExpense({ day: dayOf(TS), token: USDC.address, amount: U(70), category: "groceries" });   // noted before approving
    const r = await s.p.approve(t.approval!.approvalId);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/BUDGET_EXCEEDED.*ask again/);
    expect((await s.p.approve(t.approval!.approvalId)).reason).toBe("approval expired");   // typing it now does not revive it
  });
  it("approve() still releases a chat payment whose budget is unchanged", async () => {
    const s = stack([GROC], I({ amount: "40" }));
    const t = await s.p.turn({ text: "pay Bob 40 USDC" });
    expect((await s.p.approve(t.approval!.approvalId)).ok).toBe(true);
  });
  it("the approval view shows each budget the payee is in, with the total after this payment; a payee in none gets []", async () => {
    const s = stack([GROC, { ...GROC, id: "eth", token: "0x0000000000000000000000000000000000000000" as any }]);
    s.spend(BOB_K, U(70), 1);
    const a = await s.p.agentIntent({ intent: I({ to: "contact:bob", amount: "40" }) });
    expect(a.approval!.budgets).toEqual([{ id: "groceries", label: "Groceries", category: "groceries", token: "USDC", limit: "100", used: "70", after: "110", hard: false, over: true, window: { kind: "rolling", periodDays: 30 } }]);
    const n = stack([{ ...GROC, contacts: ["contact:carol"] }]);
    expect((await n.p.agentIntent({ intent: I({ to: "contact:bob", amount: "1" }) })).approval!.budgets).toEqual([]);
    expect((await stack([]).p.agentIntent({ intent: I({ amount: "1" }) })).approval!.budgets).toBeUndefined();
  });
  it("wallet adapter: a multi-payee budget is not an Allowance (one shared cap cannot pin one recipient); a single member is", () => {
    expect(budgetToAllowance({ ...GROC, addresses: [ALICE, BOB_K] })).toBeNull();
    expect(budgetToAllowance({ ...GROC, addresses: [ALICE] })).toMatchObject({ recipient: ALICE, periodSeconds: 30 * DAY });
    const { periodDays: _p, ...fixed } = GROC;
    expect(budgetToAllowance({ ...fixed, start: "2027-01-01", end: "2027-01-31", addresses: [ALICE] })).toMatchObject({ periodSeconds: 31 * DAY, startTs: Date.parse("2027-01-01T00:00:00Z") / 1000 });
  });
});

describe("V-042 log_expense (\"add 5 USDC to chocolate\")", () => {
  const LOG = I({ action: "log_expense", to: null, amount: "5", token: "USDC", memo: "chocolate" });
  it("returns an expense card for the user to confirm: amount grounded, the local model's guess among the user's categories, nothing stored", async () => {
    let seen: string[] = [];
    const s = stack([GROC, { ...GROC, id: "fun", category: "fun", label: "Fun" }], LOG, async (_n, cats) => { seen = cats; return "groceries"; });
    const t = await s.p.turn({ text: "add 5 usdc to chocolate" });
    expect(t.status).toBe("explained");
    expect(t.expense).toMatchObject({ amount: "5", token: "USDC", note: "chocolate", suggested: "groceries", categories: ["groceries", "fun"] });
    expect(t.expense!.budgets.map((b) => b.category)).toEqual(["groceries", "fun"]);
    expect(seen).toEqual(["groceries", "fun"]);
    expect(s.vault.expRows).toHaveLength(0);           // the chat window saves it, after the user picks the category
    expect(s.kernel.calls).toHaveLength(0);             // nothing goes to the kernel: nothing is signed
  });
  it("an amount the user did not write is asked for, not taken from the model", async () => {
    const s = stack([GROC], { ...LOG, amount: "50" });
    const t = await s.p.turn({ text: "add 5 usdc to chocolate" });
    expect(t.status).toBe("clarify");
  });
  it("masked mode (personal data off for the local model): no suggestion call", async () => {
    let called = false;
    const s = stack([GROC], LOG, async () => { called = true; return "groceries"; });
    s.vault.setSetting("personal_data_to_local_model", "0");
    const t = await s.p.turn({ text: "add 5 usdc to chocolate" });
    expect(called).toBe(false);
    expect(t.expense?.suggested ?? null).toBeNull();
  });
  it("the agent cannot propose a log_expense", async () => {
    const s = stack();
    const t = await s.p.agentIntent({ intent: LOG });
    expect(t.status).toBe("denied");
  });
});
