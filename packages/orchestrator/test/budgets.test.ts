// Per-payee budgets (policy.budgets): an allowance with a refill period, per recipient and token. Over budget -> CONFIRM (never DENY,
// never ALLOW). The orchestrator supplies the usage (spend ledger, rolling window); the kernel decides (FakeKernel mirrors check.cpp 15b).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Budget, Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { budgetViews } from "../src/agent.ts";
import { Pipeline } from "../src/pipeline.ts";
import { METAMASK_ERC7715, SAFE_SMART_SESSIONS, SAFE_ZODIAC_ROLES_V2, backendsFor, budgetToAllowance, permissionToAllowance } from "../src/walletAdapter.ts";
import { ALICE, BOB_K, ETH, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;
const DAY = 86400;
const U = (n: number) => String(n * 1_000_000);
const BUDGET: Budget = { id: "bob-groceries", contact: "contact:bob", token: USDC.address, amount: U(100), periodDays: 30, label: "groceries" };
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: "contact:bob", amount: "40", token: "USDC", memo: null, question: null, period_days: null, duration_days: null, ...p });

function stack(budgets: Budget[] = [BUDGET], daily = U(100000)) {
  const clock = { now: TS };
  const vault = new FakeVault();
  vault.addContact({ label: "Bob", address: ALICE });
  vault.addContact({ label: "Carol", address: BOB_K });
  vault.pol = { ...vault.pol, budgets, dailyCap: { ...vault.pol.dailyCap, [USDC.address]: daily } };
  const kernel = new FakeKernel();
  const p = new Pipeline({
    kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-bud-")), () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => clock.now,
    planner: { async plan() { throw new Error("no planner"); } }, reader: { async read() { return []; } },
  });
  const spend = (to: string, amount: string, ageDays: number, token = USDC.address) => vault.recordSpend({ token, amount, to: to as any, mode: "A", approvalId: "0x" + "ab".repeat(32), ts: TS - ageDays * DAY });
  return { p, vault, kernel, spend, clock };
}

describe("budget enforcement (orchestrator supplies usage, kernel decides)", () => {
  it("within budget -> ALLOW; no budget configured -> unchanged", async () => {
    const t = await stack().p.agentIntent({ intent: I({}) });
    expect(t.approval!.verdict).toMatchObject({ kind: "ALLOW" });
    expect((await stack([]).p.agentIntent({ intent: I({ amount: "45" }) })).approval!.verdict.kind).toBe("ALLOW");
  });
  it("over the remaining budget -> CONFIRM BUDGET_EXCEEDED with a typed-amount confirmation and the reason shown", async () => {
    const s = stack(); s.spend(ALICE, U(70), 10);
    const t = await s.p.agentIntent({ intent: I({ amount: "40" }) });   // 70 + 40 > 100
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.verdict).toMatchObject({ kind: "CONFIRM", rule: "BUDGET_EXCEEDED" });
    expect(t.approval!.confirm.type).toBe("amount");
    expect(t.approval!.warnings.join("\n")).toMatch(/exceed the budget set for this payee/);
    s.p.clearAll();   // the 40 above is still a pending proposal and would count (see "pending proposals" below)
    expect((await s.p.agentIntent({ intent: I({ amount: "30" }) })).approval!.verdict.kind).toBe("ALLOW");   // exactly at the limit
  });
  it("refills: spend older than the period is not counted; other payees and other tokens never count", async () => {
    const s = stack();
    s.spend(ALICE, U(90), 31);                       // outside the 30-day window
    s.spend(BOB_K, U(90), 1);                        // a different payee
    s.spend(ALICE, "90000000000000000", 1, ETH.address);   // same payee, other token
    expect((await s.p.agentIntent({ intent: I({ amount: "40" }) })).approval!.verdict.kind).toBe("ALLOW");
    s.p.clearAll();
    s.spend(ALICE, U(61), 29);                       // inside the window
    expect((await s.p.agentIntent({ intent: I({ amount: "40" }) })).approval!.verdict.rule).toBe("BUDGET_EXCEEDED");
  });
  it("a budget never loosens: a DENY (per-tx cap) stays a DENY; an untrusted recipient is still reviewed", async () => {
    const s = stack();
    expect((await s.p.agentIntent({ intent: I({ amount: "60" }) })).status).toBe("denied");
    const raw = await s.p.agentIntent({ intent: I({ to: "0x5555555555555555555555555555555555555555", amount: "1" }) });
    expect(raw.approval!.verdict.rule).toBe("NEW_OR_UNTRUSTED_RECIPIENT");
  });
  it("a kernel that predates budgets must not ALLOW while a budget is configured (BUDGET_UNENFORCED); without budgets it is unaffected", async () => {
    const s = stack(); s.kernel.budgetsFeature = false;
    expect((await s.p.agentIntent({ intent: I({ amount: "1" }) })).approval!.verdict).toMatchObject({ kind: "CONFIRM", rule: "BUDGET_UNENFORCED" });
    const n = stack([]); n.kernel.budgetsFeature = false;
    expect((await n.p.agentIntent({ intent: I({ amount: "1" }) })).approval!.verdict.kind).toBe("ALLOW");
  });
  it("a budget follows its contact id; with the contact gone it cannot match anything and the view shows no payee", async () => {
    const s = stack(); s.vault.removeContact("contact:bob");
    expect(s.p.agentBudgets()[0]).toMatchObject({ contact: "contact:bob", payee: null });
    s.spend(ALICE, U(99), 1);
    const raw = await s.p.agentIntent({ intent: I({ to: ALICE, amount: "40" }) });    // Bob's old address is now just an unknown address
    expect(raw.approval!.verdict.rule).toBe("NEW_OR_UNTRUSTED_RECIPIENT");
  });
  it("pairs with expense retrieval: a handle-derived amount over budget becomes CONFIRM", async () => {
    const s = stack(); s.spend(ALICE, U(70), 3);
    s.vault.addExpense({ day: "2026-12-05", token: USDC.address, amount: U(40), category: "groceries" });
    const q = s.p.semantic.queryExpenses({ from: "2026-12-01", to: "2026-12-31", token: "USDC", category: "groceries" });
    if (!q.ok) throw new Error("query failed");
    const t = await s.p.agentIntent({ intent: I({ amount: q.total }) });
    expect(t.approval!.verdict.rule).toBe("BUDGET_EXCEEDED");
    expect(t.approval!.decoded.amount).toBe("40");
  });
});

describe("agentBudgets view", () => {
  it("limit / used / remaining in human units, contact handle and label, no address", () => {
    const s = stack(); s.spend(ALICE, U(62.5 as any), 5);
    const [b] = s.p.agentBudgets();
    expect(b).toEqual({ id: "bob-groceries", contact: "contact:bob", payee: "Bob", label: "groceries", token: "USDC", period_days: 30, limit: "100", used: "62.5", remaining: "37.5",
      category: "bob", members: [{ contact: "contact:bob", payee: "Bob" }], window: { kind: "rolling", period_days: 30 }, hard: false, active: true });
    expect(JSON.stringify(b)).not.toMatch(/0x/);
    const over = budgetViews([BUDGET], s.vault.policy().tokens as any, s.vault.contacts(), { [BUDGET.id]: U(150) }, 0)[0]!;
    expect(over.remaining).toBe("0");
  });
});

describe("wallet adapter vocabulary", () => {
  it("budgets and Mode B permissions share one Allowance shape; only MetaMask is implemented", () => {
    const a = budgetToAllowance({ ...BUDGET, address: ALICE })!;
    expect(a).toEqual({ recipient: ALICE, token: USDC.address, amount: U(100), periodSeconds: 30 * DAY });
    expect(budgetToAllowance(BUDGET)).toBeNull();   // unresolved payee
    const perm = permissionToAllowance({ id: "perm:x", delegate: ME, payee: ALICE, token: USDC.address, periodAmount: U(10), periodSeconds: 7 * DAY, startTs: 1, expiryTs: 99, delegationJson: "{}", revoked: false, createdAt: 1 });
    expect(perm).toMatchObject({ recipient: ALICE, amount: U(10), periodSeconds: 7 * DAY, expiryTs: 99 });
    const r = backendsFor(perm);
    expect(r.map((x) => [x.backend.id, x.backend.status, x.result.ok])).toEqual([
      ["metamask-erc7715", "implemented", true], ["safe-zodiac-roles-v2", "described-only", false], ["safe-smart-sessions", "described-only", false]]);
    expect(METAMASK_ERC7715.capabilities.recipientPin && SAFE_ZODIAC_ROLES_V2.capabilities.rateLimit).toBe(true);
    expect(SAFE_SMART_SESSIONS.capabilities.periodicAllowance).toBe(false);
  });
});

describe("pending proposals count as spent (V-031)", () => {
  it("three proposals to Bob (40, 41, 42 USDC) against a 100 USDC budget, before any is approved: ALLOW, ALLOW, then CONFIRM BUDGET_EXCEEDED", async () => {
    const s = stack();
    const r: Awaited<ReturnType<typeof s.p.agentIntent>>[] = [];
    for (const a of ["40", "41", "42"]) r.push(await s.p.agentIntent({ intent: I({ amount: a }) }));
    expect(r.map((x) => x.approval!.verdict.kind)).toEqual(["ALLOW", "ALLOW", "CONFIRM"]);
    expect(r[2]!.approval!.verdict.rule).toBe("BUDGET_EXCEEDED");
    expect(s.p.agentBudgets()[0]).toMatchObject({ used: "123", remaining: "0" });   // all three are open, the view shows what is reserved
  });
  it("identical proposals are ONE approval (same approval id), so repeating one cannot compound: one approval = one payment", async () => {
    const s = stack();
    const a = await s.p.agentIntent({ intent: I({ amount: "40" }) });
    const b = await s.p.agentIntent({ intent: I({ amount: "40" }) });
    expect(b.approval!.approvalId).toBe(a.approval!.approvalId);
    expect(s.p.pendingApprovals()).toHaveLength(1);
    expect(s.p.agentBudgets()[0]).toMatchObject({ used: "40" });
  });
  it("40 + 40.5 + 19.5 fits the budget exactly, one more micro-USDC does not", async () => {
    const s = stack();
    const kinds: string[] = [];
    for (const a of ["40", "40.5", "19.5", "0.000001"]) kinds.push((await s.p.agentIntent({ intent: I({ amount: a }) })).approval!.verdict.kind);
    expect(kinds).toEqual(["ALLOW", "ALLOW", "ALLOW", "CONFIRM"]);
  });
  it("the daily cap counts them too: pending 45 + 46 fit under 100, a third (47) is a DENY (DAILY_CAP)", async () => {
    const s = stack([], U(100));   // no budget: only the cap (per-tx 50, daily 100 in the fake policy) is in play
    const a = await s.p.agentIntent({ intent: I({ to: "contact:bob", amount: "45" }) });
    const b = await s.p.agentIntent({ intent: I({ to: "contact:bob", amount: "46" }) });
    const c = await s.p.agentIntent({ intent: I({ to: "contact:bob", amount: "47" }) });
    expect([a, b].map((x) => x.status)).toEqual(["pending_approval", "pending_approval"]);
    expect(c.status).toBe("denied");
    expect(c.verdict?.rule).toBe("DAILY_CAP");
  });
  it("a rejected or expired proposal stops counting; an approved one that is never signed expires too", async () => {
    const s = stack();
    const a = await s.p.agentIntent({ intent: I({ amount: "40" }) });
    await s.p.agentIntent({ intent: I({ amount: "41" }) });
    expect(s.p.agentBudgets()[0]!.used).toBe("81");
    s.clock.now += 3600;                              // far past every approval's expiry
    expect(s.p.agentBudgets()[0]!.used).toBe("0");
    expect((await s.p.agentIntent({ intent: I({ amount: "40" }) })).approval!.verdict.kind).toBe("ALLOW");
    void a;
  });
  it("only the same payee and token count toward a budget; the daily cap counts every payee", async () => {
    const s = stack();
    await s.p.agentIntent({ intent: I({ to: "contact:carol", amount: "40" }) });   // another payee
    expect(s.p.agentBudgets()[0]!.used).toBe("0");
    const usdc = s.p.agentLimits().tokens.find((t) => t.symbol === "USDC")!;
    expect(usdc).toMatchObject({ spentToday: "0", reservedToday: "40" });   // V-028: the limits view splits signed from held
  });
});

describe("budgets on the V-028 reservations (one definition of 'held' for the daily cap and the budgets)", () => {
  it("approve() re-checks a payment against the budget WITHOUT its own reservation, but with every other open one", async () => {
    const s = stack();
    const seen: (Record<string, string> | undefined)[] = [];
    const orig = s.kernel.check.bind(s.kernel);
    s.kernel.check = async (p: any) => { seen.push(p.budgetUsed); return orig(p); };
    const a = await s.p.agentIntent({ intent: I({ amount: "45" }) });     // (the fake policy's per-transaction cap is 50)
    const b = await s.p.agentIntent({ intent: I({ amount: "30" }) });
    expect([a, b].map((x) => x.approval!.verdict.kind)).toEqual(["ALLOW", "ALLOW"]);
    seen.length = 0;
    expect((await s.p.approve(b.approval!.approvalId, "30")).ok).toBe(true);   // V-039: agent proposals need the typed amount
    expect(seen.at(-1)![BUDGET.id]).toBe(U(45));        // the 45 still counts; its own 30 does not (counted twice it would be 75)
    seen.length = 0;
    expect((await s.p.approve(a.approval!.approvalId, "45")).ok).toBe(true);
    expect(seen.at(-1)![BUDGET.id]).toBe(U(30));
  });
  it("an approved payment keeps holding its amount (until it settles or expires): a new proposal over the budget is a CONFIRM", async () => {
    const s = stack();
    const a = await s.p.agentIntent({ intent: I({ amount: "45" }) });
    expect((await s.p.approve(a.approval!.approvalId, "45")).ok).toBe(true);    // approved, not yet signed: still held
    const b = await s.p.agentIntent({ intent: I({ amount: "44" }) });           // (an identical intent would be the same approval)
    expect(b.approval!.verdict.kind).toBe("ALLOW");                              // 45 + 44 <= 100
    const c = await s.p.agentIntent({ intent: I({ amount: "20" }) });
    expect(c.approval!.verdict).toMatchObject({ kind: "CONFIRM", rule: "BUDGET_EXCEEDED" });   // 45 (approved) + 44 (pending) + 20 > 100
    expect(s.p.agentBudgets()[0]).toMatchObject({ used: "109" });
  });
  it("the budget and the daily cap read the same holds: a held payment to another payee counts toward the cap, not toward this budget", async () => {
    const s = stack([BUDGET], U(100));
    await s.p.agentIntent({ intent: I({ to: "contact:carol", amount: "45" }) });
    expect(s.p.agentBudgets()[0]).toMatchObject({ used: "0" });
    const b = await s.p.agentIntent({ intent: I({ amount: "46" }) });
    expect(b.approval!.verdict.kind).toBe("ALLOW");                              // 45 + 46 <= 100 daily, 46 <= 100 budget
    const c = await s.p.agentIntent({ intent: I({ amount: "10" }) });
    expect(c.status).toBe("denied"); expect(c.verdict?.rule).toBe("DAILY_CAP");  // 45 + 46 + 10 > 100
  });
});
