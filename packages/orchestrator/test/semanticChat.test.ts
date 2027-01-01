// V-044: the semantic layer in the chat path. The model calls read-only tools partway through its answer; a payment it proposes
// still goes through slots -> provenance -> kernel -> simulation -> the user's approval window, with amount and recipient copied
// by CODE from verified results. The "model" here is a script: it returns the steps a good model would, and records what it was sent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import type { ChatMsg } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { MAX_STEPS, SEMANTIC_SYSTEM, loadSkill, namedDays, needsHistory, semanticSystem, stepSchema, typedGrounded, unverifiedNumbers } from "../src/semantic/loop.ts";
import { PERIODS, SemanticTools, periodRange, registerSemanticTool } from "../src/semantic/tools.ts";
import { dollarToken, groundedNumbers, neutralizeHistory, semanticAction } from "../src/semantic/grounding.ts";
import { ALICE, BOB_K, ETH, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;   // 2027-01-15 08:00 UTC
const DAYS = (d: number) => TS - d * 86400;

const step = (kind: string, p: Record<string, unknown> = {}) => ({ kind, tool: null, args: null, text: null, propose: null, ...p });
const args = (p: Record<string, unknown>) => ({ period: null, from: null, to: null, token: null, limit: null, expression: null, claimed: null, ...p });
const call = (tool: string, a: Record<string, unknown>) => step("call", { tool, args: args(a) });
const propose = (p: Record<string, unknown>) => step("propose", { propose: { to: null, to_from: null, amount_from: null, amount: null, token: null, memo: null, ...p } });

function rig(script: unknown[], o: { remote?: boolean; privateLocal?: boolean; plan?: () => Intent } = {}) {
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
  vault.setSetting("remote_model", o.remote ? "1" : "0");
  if (o.privateLocal) vault.setSetting("personal_data_to_local_model", "0");   // masked local turn (V-027)
  const sent: { cloud: boolean; messages: ChatMsg[] }[] = [];
  let planned = 0, i = 0;
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-semchat-")), () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS,
    planner: {
      async plan(): Promise<Intent> { planned++; if (o.plan) return o.plan(); return { action: "clarify", to: null, amount: null, token: null, memo: null, question: "planner ran", period_days: null, duration_days: null }; },
      async converse(c, messages) { sent.push({ cloud: c.cloud, messages: messages.map((m) => ({ ...m })) }); return script[i++] ?? step("pass"); },
    },
    reader: { async read() { return []; } },
  });
  return { p, vault, sent, planned: () => planned };
}
const pay = (v: FakeVault, daysAgo: number, amount: string, to = ALICE, token = USDC.address) => v.recordSpend({ ts: DAYS(daysAgo), token, amount, to, mode: "A", approvalId: "0x" + String(daysAgo).padStart(2, "0") });

describe("gate and checks", () => {
  it("only requests that look like they depend on history reach the loop", () => {
    for (const t of ["tell me info about my last 10 transactions", "tell me how much I've spent this month", "how much did I spend last week?", "give me a summary of the last 10 transactions", "show my recent payments", "pay Alice 10 times the previous transaction", "send Bob the same as my last payment", "double my last transfer to Alice", "Pay 10usdc to the last account I paid to", "send 10 USDC to the same person again", "pay whoever I paid last 5 usdc", "can you tell me how much amount I spent on groceries", "how much did I spend on coffee",
      "What did I pay recently?", "How many payments did I make to Alice?"])   // PR #23 test report §3.4
      expect(needsHistory(t), t).toBe(true);
    for (const t of ["send Alice 5 USDC", "what is my balance", "pay 0.05 eth to 0x2222222222222222222222222222222222222222", "let Alice spend 10 USDC per week for a month", "add 3 USDC to coffee", "banana"])
      expect(needsHistory(t), t).toBe(false);
  });
  it("numbers in an answer that no tool returned (and the user did not write) are flagged; dates and trailing zeros are not", () => {
    expect(unverifiedNumbers("You spent 12.50 USDC on 2027-01-10 in 3 payments", ['{"total":"12.5","count":3}'])).toEqual([]);
    expect(unverifiedNumbers("You spent 99 USDC", ['{"total":"12.5"}'])).toEqual(["99"]);
    expect(unverifiedNumbers("last 10 payments", ["give me the last 10 transactions"])).toEqual([]);
  });
  it("a year written out from a tool's dates ('December 2026') is not an unchecked figure", () => {
    expect(unverifiedNumbers("In December 2026 you spent 8 USDC", ['{"from":"2026-12-01","to":"2026-12-31","total":"8"}'])).toEqual([]);
    expect(unverifiedNumbers("In December 2026 you spent 9 USDC", ['{"from":"2026-12-01","to":"2026-12-31","total":"8"}'])).toEqual(["9"]);
  });
  it("time_range: the calendar is code, for every named period", () => {
    const r = (p: (typeof PERIODS)[number]) => periodRange(p, TS);      // Friday 2027-01-15
    expect(r("today")).toEqual({ from: "2027-01-15", to: "2027-01-15" });
    expect(r("this_month")).toEqual({ from: "2027-01-01", to: "2027-01-15" });
    expect(r("last_month")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(r("this_week")).toEqual({ from: "2027-01-11", to: "2027-01-15" });
    expect(r("last_week")).toEqual({ from: "2027-01-04", to: "2027-01-10" });
    expect(r("last_7_days")).toEqual({ from: "2027-01-09", to: "2027-01-15" });
    expect(r("this_year")).toEqual({ from: "2027-01-01", to: "2027-01-15" });
  });
});

describe("wrong-amount guards", () => {
  it("a count is not an amount; an amount with its token is", () => {
    for (const [t, n, ok] of [["pay Alice the total of my last 3 USDC payments", "3", false], ["pay Alice 3 times my last payment", "3", false], ["pay 5 usdc to whoever I paid in the past 7 days", "7", false],
      ["pay Alice 10 USDC", "10", true], ["Pay 10usdc to the last account I paid to", "10", true], ["send 0.5 eth to the last person", "0.5", true], ["pay Alice 3 USDC, the same as my last 3 payments", "3", true]] as const)
      expect(typedGrounded(t, n), t).toBe(ok);
  });
  it("named days: month names, either order, ordinals, ISO dates", () => {
    expect([...namedDays("my payment on January 9")]).toEqual(["01-09"]);
    expect([...namedDays("the 9th of jan and 21 December")].sort()).toEqual(["01-09", "12-21"]);
    expect([...namedDays("pay on 2027-01-09 or Dec. 3rd")].sort()).toEqual(["01-09", "12-03"]);
    expect(namedDays("pay Alice 10 USDC, I may pay again").size).toBe(0);
  });
  it("chat: 'the total of my last 3 USDC payments' never becomes 3 USDC", async () => {
    const r = rig([call("recent_transactions", { limit: 3, token: "USDC" }), propose({ to: "contact:alice", amount: "3", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K); pay(r.vault, 2, "5000000", BOB_K); pay(r.vault, 3, "1500000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice the total of my last 3 USDC payments" });
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined(); expect(t.message).toContain("count");
  });
  it("chat: a named date must be the day of the payment used", async () => {
    const wrong = rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "mul(3,t1)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(wrong.vault, 1, "2000000", BOB_K); pay(wrong.vault, 6, "12000000", BOB_K);          // newest 2 USDC (14 Jan); 12 USDC on 9 Jan
    const w = await wrong.p.turn({ text: "pay Alice 3 times my payment on January 9" });
    expect(w.status).toBe("clarify"); expect(w.message).toContain("2027-01-14"); expect(w.approval).toBeUndefined();
    const right = rig([call("recent_transactions", { limit: 2 }), call("calculate", { expression: "mul(3,t2)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(right.vault, 1, "2000000", BOB_K); pay(right.vault, 6, "12000000", BOB_K);
    const ok = await right.p.turn({ text: "pay Alice 3 times my payment on January 9" });
    expect(ok.status).toBe("pending_approval"); expect(ok.approval!.decoded).toMatchObject({ amount: "36", token: "USDC", toLabel: "Alice Chen" });
  });
});

describe("no token named: every token is checked by code", () => {
  it("a payment saved under groceries in ETH is found even when the model asked for USDC only", async () => {
    const r = rig([call("spend_total", { period: "this_week", token: "USDC", category: "groceries" }), step("answer", { text: "This week you spent 0.01 ETH on groceries and 0 USDC." })]);
    r.vault.recordSpend({ ts: TS - 3600, token: ETH.address, amount: "10000000000000000", to: BOB_K, mode: "A", approvalId: "0x1", category: "groceries" } as never);
    const t = await r.p.turn({ text: "tell me how much amount I spent on groceries this week" });
    expect(t.status).toBe("explained"); expect(t.semantic?.map((x) => x.tool)).toEqual(["spend_total", "spend_total"]);
    const seen = r.sent[1]!.messages.at(-1)!.content;
    expect(seen).toContain('"token":"USDC"'); expect(seen).toContain('"token":"ETH"'); expect(seen).toContain('"total":"0.01"');
    expect(t.message).not.toContain("could not check");
  });
  it("when the user names a token, only that token is asked", async () => {
    const r = rig([call("spend_total", { period: "this_week", token: "USDC", category: "groceries" }), step("answer", { text: "This week you spent 0 USDC on groceries." })]);
    r.vault.recordSpend({ ts: TS - 3600, token: ETH.address, amount: "10000000000000000", to: BOB_K, mode: "A", approvalId: "0x1", category: "groceries" } as never);
    const t = await r.p.turn({ text: "how much did I spend on groceries this week in USDC" });
    expect(t.semantic?.map((x) => x.tool)).toEqual(["spend_total"]);
  });
});

describe("skill file", () => {
  it("SKILL.md is what the model gets as its instructions, and it documents every tool and period", () => {
    const k = loadSkill();
    expect(k.name).toBe("wallet-history");
    for (const t of ["time_range", "spend_total", "recent_transactions", "calculate"]) expect(k.body, t).toContain(t);
    for (const p of PERIODS) expect(k.body, p).toContain(p);
    const r = rig([step("pass")]);
    return r.p.turn({ text: "show me my last 3 transactions" }).then(() => {
      expect(r.sent[0]!.messages[0]).toEqual({ role: "system", content: semanticSystem() });   // the skill body, plus "## More tools" of registered tools (V-045)
      expect(semanticSystem().startsWith(SEMANTIC_SYSTEM)).toBe(true);
      expect(SEMANTIC_SYSTEM).not.toContain("---");
    });
  });
});

describe("spending by category (a category exists only where the user made one)", () => {
  const withCats = () => {
    const v = new FakeVault(); v.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
    (v as any).pol = { ...(v as any).pol, budgets: [{ id: "groceries", category: "groceries", contacts: ["contact:alice"], token: USDC.address, amount: "100000000", periodDays: 30, label: "Groceries" }] };
    pay(v, 2, "5000000", ALICE); pay(v, 20, "8000000", ALICE); pay(v, 1, "2000000", BOB_K);          // Alice's two payments count; the payment to an unsaved address does not
    v.addExpense({ day: "2027-01-03", token: USDC.address, amount: "4000000", category: "groceries" });
    v.addExpense({ day: "2027-01-12", token: USDC.address, amount: "500000", category: "coffee" });
    v.addExpense({ day: "2027-01-04", token: USDC.address, amount: "9000000", category: "groceries", contactId: "contact:alice" });   // tied to a payee: that payee's, not counted twice
    return new SemanticTools({ vault: v, now: () => TS });
  };
  it("counts the payees of the category's budget plus expenses noted under it; 'grocery' = 'groceries'", () => {
    const t = withCats();
    expect(t.run("spend_total", { period: "this_month", token: "USDC", category: "grocery" })).toMatchObject({ ok: true, payments: { count: 1, total: "5" }, recordedExpenses: { count: 1, total: "4" }, total: "9" });
    expect(t.run("spend_total", { period: "last_month", token: "USDC", category: "Groceries" })).toMatchObject({ ok: true, payments: { count: 1, total: "8" }, total: "8" });
  });
  it("a category with only noted expenses and no budget says so", () => {
    const r = withCats().run("spend_total", { period: "this_month", token: "USDC", category: "coffee" }) as any;
    expect(r).toMatchObject({ ok: true, total: "0.5", payments: { count: 0 } });
    expect(r.note).toContain("only expenses you noted");
  });
  it("no token named: the refusal tells the model to check each token, never to ask the user", () => {
    const r = withCats().run("spend_total", { period: "this_month", category: "groceries" }) as any;
    expect(r).toMatchObject({ ok: false, code: "TOKEN_REQUIRED" }); expect(r.reason).toContain("once for each token");
  });
  it("a month named by the user works directly in spend_total, with a category", () => {
    expect(withCats().run("spend_total", { month: "december", token: "USDC", category: "grocery" })).toMatchObject({ ok: true, from: "2026-12-01", to: "2026-12-31", payments: { total: "8" }, total: "8" });
  });
  it("no time named: everything on record, and the answer says so", () => {
    const r = withCats().run("spend_total", { period: "all_time", token: "USDC", category: "groceries" }) as any;
    expect(r).toMatchObject({ ok: true, from: "2026-12-26", to: "2027-01-15", payments: { total: "13" }, recordedExpenses: { total: "4" }, total: "17" });   // Alice 5 + 8, one expense 4 (the one tied to a payee is not counted twice)
    expect(r.note).toContain("no time was named");
    expect(withCats().run("time_range", { period: "all_time" })).toMatchObject({ ok: true, period: "all_time", from: "2026-12-26" });
  });
  it("an unknown category is refused, never guessed", () => {
    expect(withCats().run("spend_total", { period: "this_month", token: "USDC", category: "holidays" })).toMatchObject({ ok: false, code: "CATEGORY_UNKNOWN" });
  });
  it("chat: 'tell me how much I spent on groceries last month' reaches the loop and is answered from the tool", async () => {
    const r = rig([call("spend_total", { period: "last_month", token: "USDC", category: "groceries" }), step("answer", { text: "Last month you spent 8 USDC on groceries." })]);
    (r.vault as any).pol = { ...(r.vault as any).pol, budgets: [{ id: "groceries", category: "groceries", contacts: ["contact:alice"], token: USDC.address, amount: "100000000", periodDays: 30 }] };
    pay(r.vault, 20, "8000000", ALICE);
    const t = await r.p.turn({ text: "tell me how much amount I spent on groceries last month" });
    expect(t.status).toBe("explained"); expect(t.message).toContain("8 USDC"); expect(t.semantic?.map((x) => x.tool)).toEqual(["spend_total", "spend_total"]);   // no token named: USDC and ETH both asked
    expect(r.sent[0]!.messages.at(-1)!.content).toContain("groceries last month");
  });
});

describe("tools (read-only, exact)", () => {
  const tools = () => {
    const v = new FakeVault(); v.addContact({ label: "Alice Chen", address: ALICE });
    pay(v, 1, "2000000"); pay(v, 5, "30000000", BOB_K); pay(v, 40, "9000000");
    v.addExpense({ day: "2027-01-12", token: USDC.address, amount: "500000", category: "coffee" });
    return new SemanticTools({ vault: v, now: () => TS });
  };
  it("spend_total adds wallet payments and recorded expenses, exactly, and says when records start late", () => {
    expect(tools().run("spend_total", { from: "2027-01-01", to: "2027-01-15", token: "USDC" })).toMatchObject({ ok: true, payments: { count: 2, total: "32" }, recordedExpenses: { count: 1, total: "0.5" }, total: "32.5" });
    const wide = tools().run("spend_total", { from: "2026-12-06", to: "2027-01-15", token: "USDC" }) as any;
    expect(wide.total).toBe("41.5"); expect(wide.note).toBeUndefined();
    const early = tools().run("spend_total", { from: "2026-12-01", to: "2027-01-15", token: "USDC" }) as any;
    expect(early.note).toMatch(/on record only from/);
  });
  it("recent_transactions: newest first, refs t1..; unknown payees are short addresses, never a full address", () => {
    const t = tools(), r = t.run("recent_transactions", { limit: 2 }) as any;
    expect(r.transactions.map((x: any) => [x.ref, x.amount, x.payee])).toEqual([["t1", "2", "Alice Chen"], ["t2", "30", expect.stringMatching(/^0x2222…2222$/)]]);
    expect(JSON.stringify(r)).not.toContain(ALICE);
    expect(t.txs.get("t1")?.address).toBe(ALICE);
    expect(t.run("recent_transactions", { limit: 99 })).toMatchObject({ ok: false, code: "LIMIT_INVALID" });
  });
  it("calculate is exact and hands out refs; refusals carry a code", () => {
    const t = tools();
    expect(t.run("calculate", { expression: "mul(10,2)", token: "USDC" })).toMatchObject({ ok: true, ref: "c1", result: "20", exact: true });
    expect(t.run("calculate", { expression: "div(10,3)", token: "USDC" })).toMatchObject({ ok: true, ref: "c2", result: "3.333333", exact: false });
    expect(t.run("calculate", { expression: "1+1" })).toMatchObject({ ok: false });
    expect(t.run("nope", {})).toMatchObject({ ok: false, code: "UNKNOWN_TOOL" });
  });
});

describe("chat: questions are answered from tools, the planner is not needed", () => {
  it("'how much have I spent this month' -> time_range, spend_total, answer", async () => {
    const r = rig([call("time_range", { period: "this_month" }), call("spend_total", { from: "2027-01-01", to: "2027-01-15", token: "USDC" }), step("answer", { text: "This month you spent 32 USDC in 2 payments." })]);
    pay(r.vault, 1, "2000000"); pay(r.vault, 5, "30000000", BOB_K);
    const t = await r.p.turn({ text: "tell me how much I've spent this month in USDC" });
    expect(t.status).toBe("explained");
    expect(t.message).toBe("This month you spent 32 USDC in 2 payments.");
    expect(t.semantic?.map((s) => s.tool)).toEqual(["time_range", "spend_total"]);
    expect(r.planned()).toBe(0);
    // the second model call was sent the real tool result
    expect(r.sent[2]!.messages.at(-1)!.content).toContain('"total":"32"');
  });
  it("a made-up figure in the answer is flagged to the user", async () => {
    const r = rig([call("time_range", { period: "this_month" }), call("spend_total", { from: "2027-01-01", to: "2027-01-15", token: "USDC" }), step("answer", { text: "You spent 77 USDC." })]);
    pay(r.vault, 1, "2000000");
    const t = await r.p.turn({ text: "how much have I spent this month in USDC" });
    expect(t.message).toContain("could not check this figure");
    expect(t.message).toContain("77");
  });
  it("'summary of the last 3 transactions'", async () => {
    const r = rig([call("recent_transactions", { limit: 3 }), step("answer", { text: "Last 3: 2 USDC to Alice Chen, 30 USDC to 0x2222…2222, 9 USDC to 0x1a2b…3c4d." })]);
    pay(r.vault, 1, "2000000"); pay(r.vault, 5, "30000000", BOB_K); pay(r.vault, 40, "9000000");
    const t = await r.p.turn({ text: "give me a summary of the last 3 transactions" });
    expect(t.status).toBe("explained"); expect(t.semantic).toHaveLength(1);
    expect(t.message).not.toContain("could not check");
  });
  it("'pass' hands the request to the normal planner", async () => {
    const r = rig([step("pass")]);
    const t = await r.p.turn({ text: "how much did I spend last week, roughly?" });
    expect(r.planned()).toBe(1); expect(t.message).toBe("planner ran");
  });
  it("a planner without `converse` (or a request that is not about history) never enters the loop", async () => {
    const r = rig([]);
    await r.p.turn({ text: "send Alice 5 USDC" });
    expect(r.sent).toHaveLength(0); expect(r.planned()).toBe(1);
  });
});

describe("chat: 'pay Alice 10 times the previous transaction'", () => {
  const happy = () => rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "mul(10,2)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);

  it("goes to the approval window with the computed amount, a typed-amount confirmation, and how it was computed", async () => {
    const r = happy(); pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice 10 times the previous transaction" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "20", token: "USDC", toLabel: "Alice Chen" });
    expect(t.approval!.confirm.type).toMatch(/^amount/);
    expect(t.approval!.warnings.join(" ")).toContain("mul(10,2) = 20 USDC");
    expect(r.planned()).toBe(0);
  });
  it("the kernel still decides: an amount over the per-transaction cap is denied, not approved", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "mul(10,9)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 1, "9000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice 10 times the previous transaction" });
    expect(t.status).toBe("denied"); expect(t.verdict?.rule).toBe("PER_TX_CAP");
  });
  it("'the same person as the previous payment' uses the ledger recipient; a non-contact is a NEW recipient (untrusted)", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "mul(2,2)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "pay the same person twice the previous payment" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(BOB_K);
    expect(t.approval!.decoded.toProv).toBe("UNTRUSTED");
    expect(t.approval!.decoded.amount).toBe("4");
  });
  it("'the same as the previous payment': the amount is copied from the payment ref", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to: "contact:alice", amount_from: "t1", token: "USDC" })]);
    pay(r.vault, 1, "2500000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice the same as my last payment" });
    expect(t.approval!.decoded.amount).toBe("2.5");
    expect(t.approval!.warnings.join(" ")).toContain("copied from your payment of 2.5 USDC");
  });
  it("an amount the model cannot tie to a calculation or a payment is refused (it cannot type one in)", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to: "contact:alice", amount_from: "c7", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice 10 times the previous transaction" });
    expect(t.status).toBe("clarify");
  });
  it("an inexact result is never turned into a payment", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "div(10,3)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 1, "3000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice a third of ten" });
    expect(t.status).toBe("clarify");
  });
  it("an unknown recipient handle is refused, and so is a request that is not a payment instruction", async () => {
    const a = rig([call("recent_transactions", { limit: 1 }), call("calculate", { expression: "mul(10,2)", token: "USDC" }), propose({ to: "contact:mallory", amount_from: "c1", token: "USDC" })]);
    pay(a.vault, 1, "2000000", BOB_K);
    expect((await a.p.turn({ text: "pay Alice 10 times the previous transaction" })).status).toBe("clarify");
    const b = happy(); pay(b.vault, 1, "2000000", BOB_K);
    const t = await b.p.turn({ text: "what would 10 times the previous transaction be, for Alice?" });
    expect(t.status).toBe("explained"); expect(t.message).toContain("20 USDC"); expect(t.approval).toBeUndefined();
  });
  it("an amount the user TYPED with a recipient from history: normal confirmation, recipient is a new (untrusted) payee", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to_from: "t1", amount: "10", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "Pay 10usdc to the last account I paid to" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "10", token: "USDC", toProv: "UNTRUSTED" });
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(BOB_K);
    expect(t.approval!.warnings.join(" ")).not.toContain("computed from your history");
  });
  it("a typed amount that is not in the user's words, or has no token in them, is refused", async () => {
    const a = rig([call("recent_transactions", { limit: 1 }), propose({ to_from: "t1", amount: "40", token: "USDC" })]);
    pay(a.vault, 1, "2000000", BOB_K);
    expect((await a.p.turn({ text: "Pay 10usdc to the last account I paid to" })).status).toBe("clarify");
    const b = rig([call("recent_transactions", { limit: 1 }), propose({ to_from: "t1", amount: "10", token: "USDC" })]);
    pay(b.vault, 1, "2000000", BOB_K);
    const t = await b.p.turn({ text: "Pay 10 to the last account I paid to" });
    expect(t.status).toBe("clarify"); expect(t.message).toContain("Which token");
  });
  it("a question left pending by the previous turn does not swallow a new history request", async () => {
    let first = true;
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to_from: "t1", amount: "10", token: "USDC" })],
      { plan: () => { first = false; return { action: "transfer", to: null, amount: "10", token: "USDC", memo: null, question: null, period_days: null, duration_days: null }; } });
    pay(r.vault, 1, "2000000", BOB_K);
    const q = await r.p.turn({ text: "pay 10 usdc please" });                       // planner path: asks who to pay, leaves a pending question
    expect(q.status).toBe("clarify"); expect(first).toBe(false);
    const t = await r.p.turn({ text: "Pay 10usdc to the last account I paid to" }); // not an answer to that question: a new request
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(BOB_K);
  });
  it("a payment instruction answered with a statement gets one nudge to propose", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), step("answer", { text: "The last amount was 2 USDC paid to 0x2222…2222." }), propose({ to_from: "t1", amount: "10", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "Pay 10usdc to the last account I paid to" });
    expect(t.status).toBe("pending_approval");
    expect(r.sent.at(-1)!.messages.at(-1)!.content).toContain("asked you to PAY");
    // a plain question is still answered, never nudged
    const q = rig([call("recent_transactions", { limit: 1 }), step("answer", { text: "The last payment was 2 USDC." })]);
    pay(q.vault, 1, "2000000", BOB_K);
    expect((await q.p.turn({ text: "what was my last payment?" })).status).toBe("explained");
  });
  it("a payment instruction never ends in a question nobody is waiting for", async () => {
    // the model answers with a statement, then a question, then another question: the user gets a plain "not prepared" message
    const r = rig([call("recent_transactions", { limit: 5 }), step("answer", { text: "You paid Alice Chen 2 USDC." }), step("answer", { text: "Which token should I use for this payment?" }), step("answer", { text: "Do you want me to pay Alice 2 USDC?" })]);
    pay(r.vault, 1, "2000000", ALICE);
    const t = await r.p.turn({ text: "pay Alice the last amount I paid her for shopping" });
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
    expect(t.message).toContain("could not turn that into a payment"); expect(t.message).not.toContain("Which token"); expect(t.message).not.toContain("Do you want me to pay");
  });
  it("a statement that no payment exists is kept, with 'not prepared' added", async () => {
    const r = rig([call("recent_transactions", { limit: 5 }), step("answer", { text: "There is no payment to Alice on record." }), step("answer", { text: "There is no payment to Alice on record." }), step("answer", { text: "There is no payment to Alice on record." })]);
    const t = await r.p.turn({ text: "pay Alice the last amount I paid her" });
    expect(t.status).toBe("explained"); expect(t.message).toBe("There is no payment to Alice on record. I have not prepared a payment.");
  });
  it("the second nudge gets a payment prepared when the model only needed pushing", async () => {
    const r = rig([call("recent_transactions", { limit: 5 }), step("answer", { text: "Which token?" }), propose({ to: "contact:alice", amount_from: "t1", token: "USDC", memo: "shopping" })]);
    pay(r.vault, 1, "2000000", ALICE);
    const t = await r.p.turn({ text: "pay Alice the last amount I paid her for shopping" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded).toMatchObject({ amount: "2", token: "USDC", toLabel: "Alice Chen" });
    expect(t.approval!.category?.suggested).toBe("shopping");
  });
  it("the loop is bounded: a model that keeps calling tools gets stopped", async () => {
    const r = rig(Array.from({ length: 20 }, () => call("recent_transactions", { limit: 1 })));
    const t = await r.p.turn({ text: "give me a summary of the last transaction" });
    expect(t.status).toBe("clarify"); expect(r.sent.length).toBe(MAX_STEPS);
  });
});

describe("chat: Cloud mode sends placeholders only", () => {
  it("amounts, names and addresses in tool results never reach the model; the answer is restored on this device", async () => {
    const r = rig([call("recent_transactions", { limit: 2 }), null as any], { remote: true });
    pay(r.vault, 1, "2000000", ALICE); pay(r.vault, 5, "30000000", BOB_K);
    // the second step answers with whatever placeholders it was sent
    const real = r.p as any;
    const script = (real.d.planner as any);
    let n = 0;
    script.converse = async (c: { cloud: boolean }, messages: ChatMsg[]) => {
      r.sent.push({ cloud: c.cloud, messages: messages.map((m) => ({ ...m })) });
      if (n++ === 0) return call("recent_transactions", { limit: 2 });
      const res = messages.at(-1)!.content;
      return step("answer", { text: `Latest: ${/"amount":"(\[AMT_\d+\])"/.exec(res)![1]} to ${/"payee":"(\[CONTACT_\d+\])"/.exec(res)![1]}.` });
    };
    const t = await r.p.turn({ text: "give me a summary of the last 2 transactions" });
    expect(t.status).toBe("explained");
    expect(t.message).toBe("Latest: 2 to Alice Chen.");
    expect(r.sent.every((s) => s.cloud)).toBe(true);
    const wire = JSON.stringify(r.sent.map((s) => s.messages.filter((m) => m.role !== "system").slice(-1)[0]));
    for (const secret of ["Alice", "Chen", ALICE, BOB_K, '"amount":"2"', '"amount":"30"']) expect(wire).not.toContain(secret);
    expect(r.sent[0]!.messages.at(-1)!.content).toContain("last 2 transactions");   // a count is not private
  });
  it("a pay request works through placeholders: the model writes [AMT_n] in the expression, code restores and computes", async () => {
    const r = rig([], { remote: true });
    pay(r.vault, 1, "2000000", BOB_K);
    const live = (ms: ChatMsg[]) => ms.find((m) => m.content.includes("TODAY: 2027-01-15") && m.content.includes("REQUEST: pay") && !m.content.includes("contact:alice"))!.content;
    let n = 0;
    (r.p as any).d.planner.converse = async (c: { cloud: boolean }, messages: ChatMsg[]) => {
      r.sent.push({ cloud: c.cloud, messages: messages.map((m) => ({ ...m })) });
      const req = live(messages), last = messages.at(-1)!.content;
      switch (n++) {
        case 0: return call("recent_transactions", { limit: 1 });
        case 1: return call("calculate", { expression: `mul(${/(\[AMT_\d+\]) times/.exec(req)![1]},${/"amount":"(\[AMT_\d+\])"/.exec(last)![1]})`, token: "USDC" });
        default: return propose({ to: /id=(contact:c\d+)/.exec(req)![1], amount_from: "c1", token: "USDC" });
      }
    };
    const t = await r.p.turn({ text: "pay Alice Chen 10 times the previous transaction" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "20", toLabel: "Alice Chen" });
    const wire = JSON.stringify(r.sent.map((s) => s.messages.at(-1)));
    expect(JSON.stringify(r.sent.at(-1)!.messages.at(-2))).toContain("mul([AMT_");
    for (const secret of ["Alice", "Chen", ALICE, BOB_K, '"amount":"2"', "mul(10"]) expect(wire).not.toContain(secret);
  });
});

// ================================================================================================ V-048: math and logic layer
const USER = "pay 10$ less than whatever I paid last time";
type Rig = ReturnType<typeof rig>;
/** A scripted model that reads what it was sent (placeholders in masked turns) and answers like a good model would. */
function adaptive(r: Rig, steps: ((req: string, last: string) => unknown)[]) {
  let n = 0;
  (r.p as any).d.planner.converse = async (c: { cloud: boolean }, messages: ChatMsg[]) => {
    r.sent.push({ cloud: c.cloud, messages: messages.map((m) => ({ ...m })) });
    const req = messages.filter((m) => m.role === "user" && m.content.includes("REQUEST:")).at(-1)!.content;
    return (steps[n++] ?? (() => step("pass")))(req, messages.at(-1)!.content);
  };
}
/** what the model was sent after the fixed prompt (the live request and the tool results) */
const wireOf = (r: Rig) => JSON.stringify(r.sent.map((s) => s.messages.slice(s.messages.map((m) => m.content.includes("REQUEST:")).lastIndexOf(true))));
const warn = (t: any) => (t.approval!.warnings as string[]).join(" ");

describe("V-048 gate, action grounding and '$'", () => {
  it("the gate takes the new phrasings (a false hit only costs a `pass`)", () => {
    for (const t of [USER, "same as last time to Bob", "double what I sent Bob", "half of my last payment", "the difference between what I paid Alice and Bob",
      "if I spent more than 50 USDC this month, pay Alice 5 USDC, otherwise 10", "send Alice $5 more than last time", "pay Bob what I paid him yesterday"])
      expect(needsHistory(t), t).toBe(true);
    for (const t of ["send Alice $20", "pay Bob 5 USDC if he finishes the logo", "send Alice 5 USDC", "pay Alice 5 USDC for last week's lunch", "what is 10 dollars in ETH"])
      expect(needsHistory(t), t).toBe(false);
  });
  it("a reference to the user's history is not a past-tense message; a condition is never a plain 'pay'", () => {
    expect(neutralizeHistory(USER)).toBe("pay 10$ less than that amount");
    for (const t of [USER, "pay Alice $10 less than last time", "send Bob double what I sent him yesterday", "pay Bob the same as before", "give Alice half of what I spent this month"])
      expect(semanticAction(t), t).toBe("pay");
    for (const t of ["if I spent more than 50 USDC this month, pay Alice 5 USDC, otherwise 10", "pay Alice 5 USDC if I spent less than 50 this month", "unless I paid Bob already this week, send him what I paid last time",
      // no comma or "then" between the condition and the payment (PR #23 test report, requests 28 and 30)
      "If I spent more than 100$ this month pay Alice 1 USDC", "If I spent more than 3$ this month pay Alice 1 USDC", "if my balance is above 50 USDC send Bob 5 USDC"])
      expect(semanticAction(t), t).toBe("conditional");
    for (const t of ["I paid Alice 10 USDC last time", "did I pay Alice less than last time?", "don't pay Alice what I paid last time", "what would 10$ less than last time be?",
      "if I spent more than 50 this month, did I go over budget?", "I sent Bob double what I sent him yesterday"])
      expect(semanticAction(t), t).toBe("none");
  });
  it("'$' / dollars / usd / bucks name USDC only when USDC is the only dollar stablecoin in the token list", () => {
    for (const t of ["$10", "10$", "10 dollars", "10 usd", "10 bucks"]) expect(dollarToken(t, ["ETH", "USDC"]), t).toEqual({ kind: "token", symbol: "USDC" });
    expect(dollarToken("10 USDC", ["ETH", "USDC"])).toEqual({ kind: "none" });
    expect(dollarToken("$10", ["ETH", "USDC", "DAI"])).toMatchObject({ kind: "ask", question: expect.stringContaining("USDC, DAI") });
    expect(dollarToken("$10", ["ETH", "USDC", "USDC.e"])).toMatchObject({ kind: "ask" });       // anything with USD in it counts: fail closed
    expect(dollarToken("$10", ["ETH"])).toMatchObject({ kind: "ask" });
  });
  it("the user's figures include written multiples and number words", () => {
    for (const [t, n] of [["pay Alice 10x my last payment", "10"], ["send 1.5x my previous payment", "1.5"], ["pay 5usdc less", "5"], ["pay 10$ less", "10"], ["double it", "2"], ["half of it", "2"], ["10% more", "100"]] as const)
      expect(groundedNumbers(t).has(n), t).toBe(true);
    expect(groundedNumbers("on 2027-01-15").has("15")).toBe(false);
  });
});

describe("V-048 tools: last_payment, payee filter, stable refs, spend refs, calculate over refs", () => {
  const tools = () => {
    const v = new FakeVault(); v.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
    pay(v, 1, "30000000", BOB_K); pay(v, 4, "25000000", ALICE); pay(v, 9, "100000000000000000", ALICE, ETH.address);
    return new SemanticTools({ vault: v, now: () => TS });
  };
  it("last_payment: no payee = the newest payment to anyone; a payee = that payee's newest; a token filter", () => {
    const t = tools();
    expect(t.run("last_payment", {})).toMatchObject({ ok: true, found: true, scope: "any", transaction: { ref: "t1", amount: "30", payee: "0x2222…2222" } });
    expect(t.txs.get("t1")?.anyPayee).toBe(true);
    expect(t.run("last_payment", { payee: "contact:alice" })).toMatchObject({ found: true, scope: "payee", transaction: { ref: "t2", amount: "25", payee: "Alice Chen" } });
    expect(t.run("last_payment", { payee: "contact:alice", token: "ETH" })).toMatchObject({ transaction: { ref: "t3", amount: "0.1", token: "ETH" } });
    expect(t.run("last_payment", { payee: "contact:mallory" })).toMatchObject({ ok: false, code: "PAYEE_UNKNOWN" });
  });
  it("nothing on record is an answer with the retention reason, never a guess", () => {
    const v = new FakeVault(); v.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE }); pay(v, 3, "1000000", BOB_K);
    const r = new SemanticTools({ vault: v, now: () => TS }).run("last_payment", { payee: "contact:alice" }) as any;
    expect(r).toMatchObject({ ok: true, found: false });
    expect(r.note).toMatch(/limited time.*oldest one on record is from 2027-01-12/);
    expect((new SemanticTools({ vault: new FakeVault(), now: () => TS }).run("last_payment", {}) as any).note).toMatch(/none are on record/);
  });
  it("a payment keeps its ref for the whole turn; recent_transactions filters by payee", () => {
    const t = tools();
    t.run("last_payment", { payee: "contact:alice" });                                   // Alice's 25 USDC -> t1
    const r = t.run("recent_transactions", { limit: 3 }) as any;
    expect(r.transactions.map((x: any) => [x.ref, x.amount])).toEqual([["t2", "30"], ["t1", "25"], ["t3", "0.1"]]);
    expect((t.run("recent_transactions", { payee: "contact:alice", limit: 5 }) as any).transactions.map((x: any) => x.ref)).toEqual(["t1", "t3"]);
  });
  it("spend_total takes a period directly and hands out s1; calculate takes its token from the refs", () => {
    const t = tools();
    expect(t.run("spend_total", { period: "this_month", token: "USDC" })).toMatchObject({ ok: true, ref: "s1", from: "2027-01-01", to: "2027-01-15", total: "55" });
    t.run("last_payment", {});
    expect(t.run("calculate", { expression: "sub(t1,10)" })).toMatchObject({ ok: true, ref: "c1", result: "20", token: "USDC" });
    expect(t.run("calculate", { expression: "if(gt(s1,50),5,10)", token: "USDC" })).toMatchObject({ ok: true, result: "5", branches: [{ took: "then" }] });
    expect(t.run("calculate", { expression: "gt(s1,t1)" })).toMatchObject({ ok: true, result: "true" });
    expect(t.calcs.get("c3")).toMatchObject({ boolean: true, value: "true" });
    expect(t.run("calculate", { expression: "sub(t1,10)", token: "ETH" })).toMatchObject({ ok: false, code: "TOKEN_MISMATCH" });
    t.run("last_payment", { token: "ETH" });
    expect(t.run("calculate", { expression: "add(t1,t2)" })).toMatchObject({ ok: false, code: "UNIT_MISMATCH" });
    expect(t.run("calculate", { expression: "gt(s1,10)", claimed: "1" })).toMatchObject({ ok: false, code: "CLAIM_INVALID" });
  });
});

describe("chat: 'pay 10$ less than whatever I paid last time' end to end", () => {
  const ledger = (v: FakeVault) => { pay(v, 2, "25000000", ALICE); pay(v, 6, "30000000", BOB_K); };
  const expectApproval = async (r: Rig, t: any) => {
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "15", token: "USDC", toLabel: "Alice Chen" });
    expect(t.approval!.confirm.type).toMatch(/^amount/);                                   // the user types the amount
    const w = warn(t);
    for (const s of ["sub(t1,10) = 15 USDC", "t1 = your payment of 25 USDC to Alice Chen on 2027-01-13", "most recent payment to anyone", '"$" read as USDC', "Recipient: the same as t1 (Alice Chen)"])
      expect(w, s).toContain(s);
    expect(r.planned()).toBe(0);
    const id = t.approval!.approvalId;
    expect(t.approval!.confirm.type).toBe("amount");                                       // a saved contact: the amount alone
    expect((await r.p.approve(id, "25")).ok).toBe(false);                                   // the old amount is not the new one
    expect((await r.p.approve(id, "15")).ok).toBe(true);
  };
  it("local model (personal data on): real values, refs in the expression", async () => {
    const r = rig([call("last_payment", {}), call("calculate", { expression: "sub(t1,10)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c1", token: "USDC" })]);
    ledger(r.vault);
    await expectApproval(r, await r.p.turn({ text: USER }));
    expect(r.sent[1]!.messages.at(-1)!.content).toContain('"amount":"25"');
  });
  for (const mode of [{ privateLocal: true }, { remote: true }] as const) it(`masked (${"remote" in mode ? "Cloud model" : "local, personal data off"}): placeholders only, code restores and computes`, async () => {
    const r = rig([], mode); ledger(r.vault);
    adaptive(r, [
      () => call("last_payment", {}),
      (req) => call("calculate", { expression: `sub(t1,${/(\[AMT_\d+\])\$/.exec(req)![1]})`, token: "USDC" }),
      (_req, last) => { expect(last).toMatch(/"result":"\[AMT_\d+\]"/); return propose({ to_from: "t1", amount_from: "c1", token: "USDC" }); },
    ]);
    await expectApproval(r, await r.p.turn({ text: USER }));
    expect(r.sent.every((s) => s.cloud === ("remote" in mode))).toBe(true);
    const wire = wireOf(r);
    expect(wire).toContain("REQUEST: pay [AMT_");
    for (const secret of ["Alice", "Chen", ALICE, BOB_K, '"amount":"25"', '"result":"15"', "sub(t1,10)", "pay 10$"]) expect(wire, secret).not.toContain(secret);
  });
  it("a question about the same figure gets the figure, no payment (V-039)", async () => {
    const r = rig([call("last_payment", {}), call("calculate", { expression: "sub(t1,10)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c1", token: "USDC" })]);
    ledger(r.vault);
    const t = await r.p.turn({ text: "what would be 10$ less than whatever I paid last time?" });
    expect(t.status).toBe("explained"); expect(t.message).toContain("15 USDC"); expect(t.approval).toBeUndefined();
  });
  it("'pay Alice $10 less than what I paid her last time': the payee filter finds Alice's payment, not the newest one", async () => {
    const r = rig([call("last_payment", { payee: "contact:alice" }), call("calculate", { expression: "sub(t1,10)" }), propose({ to: "contact:alice", amount_from: "c1" })]);
    pay(r.vault, 6, "25000000", ALICE); pay(r.vault, 1, "30000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice $10 less than what I paid her last time" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded).toMatchObject({ amount: "15", token: "USDC", toLabel: "Alice Chen" });
    expect(warn(t)).not.toContain("to anyone");
  });
});

describe("chat: a condition on the user's records ('if I spent more than 50 USDC this month ...')", () => {
  const COND = "if I spent more than 50 USDC this month, pay Alice 5 USDC, otherwise 10";
  const script = () => [call("spend_total", { period: "this_month", token: "USDC" }), call("calculate", { expression: "if(gt(s1,50),5,10)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })];
  it("code evaluates the condition, says which branch and why, and asks; only a plain yes goes to the approval window", async () => {
    const r = rig(script()); pay(r.vault, 1, "40000000", BOB_K); pay(r.vault, 3, "22500000", BOB_K);
    const q = await r.p.turn({ text: COND });
    expect(q.status).toBe("clarify"); expect(q.approval).toBeUndefined();
    for (const s of ["s1 = 62.5 USDC spent from 2027-01-01 to 2027-01-15", "62.5 USDC > 50 is true", "5 USDC to Alice Chen", "(yes / no)"]) expect(q.message, s).toContain(s);
    const t = await r.p.turn({ text: "yes" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "5", token: "USDC", toLabel: "Alice Chen" });
    expect(t.approval!.confirm.type).toMatch(/^amount/);
    expect(warn(t)).toContain("Condition checked by code: 62.5 USDC > 50 is true → 5 USDC");
    expect(r.planned()).toBe(0);
  });
  it("the other branch; 'no' prepares nothing, and a later 'yes' is not an answer any more", async () => {
    const r = rig(script()); pay(r.vault, 1, "20000000", BOB_K);
    const q = await r.p.turn({ text: COND });
    expect(q.message).toContain("20 USDC > 50 is false"); expect(q.message).toContain("10 USDC to Alice Chen");
    expect((await r.p.turn({ text: "no" })).message).toMatch(/not prepared/);
    const t = await r.p.turn({ text: "yes" });
    expect(t.approval).toBeUndefined(); expect(r.planned()).toBe(1);
  });
  it("any other message drops the pending payment", async () => {
    const r = rig(script()); pay(r.vault, 1, "60000000", BOB_K);
    await r.p.turn({ text: COND });
    await r.p.turn({ text: "what is my balance" });
    expect((await r.p.turn({ text: "yes" })).approval).toBeUndefined();
  });
  it("a condition written with plain numbers (not the user's records) is not a checked condition: nothing is prepared", async () => {
    const r = rig([call("calculate", { expression: "if(gt(50,1),5,10)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    const t = await r.p.turn({ text: COND });
    expect(t.status).toBe("explained"); expect(t.message).toMatch(/could not check/); expect(t.approval).toBeUndefined();
  });
  it("the model passes on a condition about the user's records: nothing goes to the planner, and a later 'yes' pays nothing (PR #23 test report §2.1)", async () => {
    for (const text of ["If I spent more than 100$ this month pay Alice 1 USDC", "If I spent more than 100 USDC this month pay Alice 1 USDC"]) {
      const r = rig([step("pass")], { plan: () => ({ action: "transfer", to: "contact:alice", amount: "1", token: "USDC", memo: null, question: null, period_days: null, duration_days: null }) });
      pay(r.vault, 1, "5000000", BOB_K);
      const t = await r.p.turn({ text });
      expect(t.status, text).toBe("explained"); expect(t.message).toMatch(/condition about your records that I could not check/); expect(t.approval).toBeUndefined();
      expect(r.planned(), text).toBe(0);
      expect((await r.p.turn({ text: "yes" })).approval, text).toBeUndefined();
    }
  });
  it("a condition that is not about the user's records still reaches the planner ('call me if it fails, but first send ...')", async () => {
    const r = rig([], { plan: () => ({ action: "transfer", to: "contact:alice", amount: "5", token: "USDC", memo: null, question: null, period_days: null, duration_days: null }) });
    const t = await r.p.turn({ text: "Call me on 9876543210 if it fails, but first send Alice Chen 5 USDC for the tickets" });
    expect(r.planned()).toBe(1);
    expect(t.message ?? "").not.toMatch(/could not check/);
  });
  it("Cloud mode: the model sees the branch taken, never the spend total or the amounts", async () => {
    const r = rig([], { remote: true }); pay(r.vault, 1, "62500000", BOB_K);
    adaptive(r, [
      () => call("spend_total", { period: "this_month", token: "USDC" }),
      (req) => { const a = req.match(/\[AMT_\d+\]/g)!; return call("calculate", { expression: `if(gt(s1,${a[0]}),${a[1]},${a[2]})`, token: "USDC" }); },
      (req, last) => { expect(last).toContain('"branches":[{"took":"then"}]'); return propose({ to: /id=(contact:c\d+)/.exec(req)![1], amount_from: "c1", token: "USDC" }); },
    ]);
    const q = await r.p.turn({ text: COND });
    expect(q.status).toBe("clarify"); expect(q.message).toContain("62.5 USDC > 50 is true");
    const wire = wireOf(r);
    for (const secret of ["62.5", "Alice", ALICE, "gt(s1,50)", '"result":"5"']) expect(wire, secret).not.toContain(secret);
    expect((await r.p.turn({ text: "yes" })).approval!.decoded).toMatchObject({ amount: "5", toLabel: "Alice Chen" });
  });
});

describe("chat: refusals (V-048)", () => {
  const relative = (expr: string, p: Record<string, unknown> = { to_from: "t1", amount_from: "c1" }) => [call("last_payment", {}), call("calculate", { expression: expr }), propose(p)];
  it("a negative or zero result is refused with a clear reply", async () => {
    const a = rig(relative("sub(t1,10)")); pay(a.vault, 1, "5000000", ALICE);
    const t = await a.p.turn({ text: USER });
    expect(t.status).toBe("clarify"); expect(t.message).toContain("-5 USDC: less than zero"); expect(t.approval).toBeUndefined();
    const b = rig(relative("sub(t1,10)")); pay(b.vault, 1, "10000000", ALICE);
    expect((await b.p.turn({ text: USER })).message).toContain("0 USDC, so there is nothing to pay");
  });
  it("an inexact result is refused", async () => {
    const r = rig(relative("div(t1,3)")); pay(r.vault, 1, "10000000", ALICE);
    const t = await r.p.turn({ text: "pay a third of my last payment" });
    expect(t.status).toBe("clarify"); expect(t.message).toMatch(/3\.333333 USDC \(not an exact figure/);
  });
  it("no prior payment: the model is told why (retention), and it cannot propose from a ref that does not exist", async () => {
    // a payment was asked for, so the model is pushed twice to propose (TO_FIX #1: "whatever I paid" no longer hides the request);
    // it keeps answering, and the reply says plainly that nothing was prepared
    const none = step("answer", { text: "I found no earlier payment on record: the wallet keeps payment records for a limited time." });
    const a = rig([call("last_payment", {}), none, none, none]);
    const t = await a.p.turn({ text: USER });
    expect(t.status).toBe("explained"); expect(a.sent[1]!.messages.at(-1)!.content).toMatch(/"found":false.*limited time/);
    expect(t.message).toMatch(/limited time\. I have not prepared a payment\./); expect(t.approval).toBeUndefined();
    const b = rig([call("last_payment", {}), propose({ to: "contact:alice", amount_from: "t1" })]);
    expect((await b.p.turn({ text: USER })).status).toBe("clarify");
  });
  it("the earlier payment was in ETH and the user said '$10 less': a question, never a conversion", async () => {
    const r = rig(relative("sub(t1,10)")); pay(r.vault, 1, "10000000000000000", ALICE, ETH.address);
    const t = await r.p.turn({ text: USER });
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
    expect(t.message).toContain('"$" means USDC here, but that amount is in ETH'); expect(t.message).toContain("no price feed");
  });
  it("a figure copied from an ETH payment into a USDC payment is caught even without a ref", async () => {
    const r = rig([call("last_payment", {}), call("calculate", { expression: "add(0.5,2)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 1, "500000000000000000", ALICE, ETH.address);
    const t = await r.p.turn({ text: "pay Alice 2 USDC more than last time" });
    expect(t.status).toBe("clarify"); expect(t.message).toContain("0.5 is an amount in ETH");
  });
  it("'$' with more than one dollar stablecoin in the token list: a question", async () => {
    const r = rig(relative("sub(t1,10)")); pay(r.vault, 1, "25000000", ALICE);
    r.vault.pol = { ...r.vault.pol, tokens: [...r.vault.pol.tokens, { symbol: "DAI", address: "0x3e622317f8c93f7328350cf0b56d9ed4c620c5d6", decimals: 18 }] } as any;
    const t = await r.p.turn({ text: USER });
    expect(t.status).toBe("clarify"); expect(t.message).toMatch(/more than one of your tokens is a dollar token \(USDC, DAI\)/);
  });
  it("a figure the model brought itself (not in the user's words or any tool result) is refused", async () => {
    const r = rig(relative("sub(40,10)", { to_from: "t1", amount_from: "c1", token: "USDC" })); pay(r.vault, 1, "25000000", ALICE);
    const t = await r.p.turn({ text: USER });
    expect(t.status).toBe("clarify"); expect(t.message).toMatch(/could not tie 40/);
  });
  it("a true/false result is not an amount", async () => {
    const r = rig(relative("gt(t1,10)")); pay(r.vault, 1, "25000000", ALICE);
    expect((await r.p.turn({ text: USER })).message).toMatch(/yes\/no result/);
  });
});

describe("extension hook (registerSemanticTool): another feature's read-only tool", () => {
  it("shows up in the step schema and the instructions, and in masked turns the model sees only what its view masks", async () => {
    const off = registerSemanticTool({
      name: "demo_history", doc: "- demo_history {limit}: demo rows.",
      run: async () => ({ ok: true, rows: [{ amount: "7.25", from: "0x2222222222222222222222222222222222222222" }] }),
      view: (r, m) => ({ ok: true, rows: r.rows.map((x: any) => ({ amount: m.out("AMT", x.amount), from: m.out("ADDR", x.from) })) }),
      summarize: (r) => `demo_history: ${r.rows.length} row(s)`,
    });
    try {
      expect(stepSchema().properties.tool.anyOf[0].enum).toContain("demo_history");
      expect(semanticSystem()).toContain("## More tools\n"); expect(semanticSystem()).toContain("\n- demo_history {limit}: demo rows.");   // after V-045's wallet tools
      const r = rig([call("demo_history", { limit: 1 }), step("answer", { text: "ok" })], { remote: true });
      const t = await r.p.turn({ text: "show my recent payments" });
      expect(t.semantic).toEqual([{ tool: "demo_history", ok: true, summary: "demo_history: 1 row(s)" }]);
      const res = r.sent[1]!.messages.at(-1)!.content;
      expect(res).toMatch(/"amount":"\[AMT_\d+\]","from":"\[ADDR_\d+\]"/); expect(res).not.toContain("7.25");
    } finally { off(); }
    expect(stepSchema().properties.tool.anyOf[0].enum).not.toContain("demo_history");
  });
});

describe("chat: figures through earlier results, one-armed conditions, written multiples, masked payees (V-048)", () => {
  it("a figure cannot be laundered through an earlier calculation (c1 = add(40,0), then sub(c1,10) or sub(40,10))", async () => {
    for (const second of ["sub(c1,10)", "sub(40,10)"]) {
      const r = rig([call("last_payment", {}), call("calculate", { expression: "add(40,0)", token: "USDC" }), call("calculate", { expression: second, token: "USDC" }), propose({ to_from: "t1", amount_from: "c2", token: "USDC" })]);
      pay(r.vault, 1, "25000000", ALICE);
      const t = await r.p.turn({ text: USER });
      expect(t.status, second).toBe("clarify"); expect(t.message, second).toMatch(/could not tie 40/);
    }
  });
  it("a chain of calculations on refs is fine, and its refs are described", async () => {
    const r = rig([call("last_payment", {}), call("calculate", { expression: "mul(t1,2)", token: "USDC" }), call("calculate", { expression: "sub(c1,10)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c2", token: "USDC" })]);
    pay(r.vault, 1, "25000000", ALICE);
    const t = await r.p.turn({ text: "pay 10$ less than double what I paid last time" });
    expect(t.approval!.decoded.amount).toBe("40"); expect(warn(t)).toContain("t1 = your payment of 25 USDC");
  });
  it("no 'otherwise': true -> the question; false -> 0 with the condition stated, nothing prepared", async () => {
    const text = "pay Alice 5 USDC if I spent less than 100 USDC this month";
    const s = () => [call("spend_total", { period: "this_month", token: "USDC" }), call("calculate", { expression: "if(lt(s1,100),5,0)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })];
    const a = rig(s()); pay(a.vault, 1, "62500000", BOB_K);
    const q = await a.p.turn({ text });
    expect(q.status).toBe("clarify"); expect(q.message).toContain("62.5 USDC < 100 is true"); expect(q.message).toContain("5 USDC to Alice Chen");
    const b = rig(s()); pay(b.vault, 1, "45000000", BOB_K); pay(b.vault, 2, "75000000", BOB_K);
    const t = await b.p.turn({ text });
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
    expect(t.message).toContain("0 USDC (checked by code: 120 USDC < 100 is false), so there is nothing to pay");
    expect((await b.p.turn({ text: "yes" })).approval).toBeUndefined();
  });
  it("a condition the model wrote counts as one even when the user's words are not on the condition list ('as long as')", async () => {
    const r = rig([call("spend_total", { period: "this_month", token: "USDC" }), call("calculate", { expression: "if(lt(s1,100),5,0)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 1, "20000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice 5 USDC as long as I spent under 100 USDC this month" });
    expect(t.status).toBe("clarify"); expect(t.message).toContain("(yes / no)"); expect(t.approval).toBeUndefined();
  });
  it("multiples written as 10x / 1.5x are the user's figures", async () => {
    const r = rig([call("last_payment", { payee: "contact:alice" }), call("calculate", { expression: "mul(t1,1.5)" }), propose({ to: "contact:alice", amount_from: "c1" })]);
    pay(r.vault, 1, "4000000", ALICE);
    const t = await r.p.turn({ text: "send Alice 1.5x my last payment to her" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded.amount).toBe("6");
  });
  for (const handle of ["contact:c1", "[CONTACT_1]"]) it(`Cloud: the payee filter takes the placeholder handle (${handle}) and finds that payee's payment`, async () => {
    const r = rig([], { remote: true });
    pay(r.vault, 6, "25000000", ALICE); pay(r.vault, 1, "30000000", BOB_K);      // the newest payment is Bob's
    adaptive(r, [
      (req) => { expect(req).toContain('id=contact:c1 name="[CONTACT_1]"'); return call("last_payment", { payee: handle }); },
      (req, last) => { expect(last).toContain('"payee":"[CONTACT_1]"'); return call("calculate", { expression: `sub(t1,${/(\[AMT_\d+\])/.exec(req.split("REQUEST:")[1]!)![1]})`, token: "USDC" }); },
      () => propose({ to: handle, amount_from: "c1", token: "USDC" }),
    ]);
    const t = await r.p.turn({ text: "pay Alice Chen $10 less than what I paid her last time" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "15", token: "USDC", toLabel: "Alice Chen" });
    for (const secret of ["Alice", ALICE, '"amount":"25"']) expect(wireOf(r), secret).not.toContain(secret);
  });
});

describe("PR #23 review fixes: swaps are no payment, the recipient is the one the user named", () => {
  const ROUTER = "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e";
  const swap = (v: FakeVault, daysAgo: number, amount: string) => v.recordSpend({ ts: DAYS(daysAgo), token: USDC.address, amount, to: ROUTER, mode: "A", approvalId: "0xsw" + daysAgo, kind: "swap" });
  it("a swap row is never the last payment, a listed payment or part of a spend total", () => {
    const v = new FakeVault(); v.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
    pay(v, 3, "5000000"); swap(v, 1, "30000000");
    const t = new SemanticTools({ vault: v, now: () => TS });
    const last = t.lastPayment({}) as any;
    expect(last).toMatchObject({ ok: true, found: true, transaction: { amount: "5", payee: "Alice Chen" } });
    expect((t.recent({ limit: 5 }) as any).count).toBe(1);
    expect((t.spendTotal({ from: "2027-01-01", to: "2027-01-15", token: "USDC" }) as any).payments).toEqual({ count: 1, total: "5" });
  });
  it("'pay 10$ less than last time' after a swap pays the last real payee, never the router", async () => {
    const r = rig([call("last_payment", {}), call("calculate", { expression: "sub(t1,10)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 3, "30000000"); swap(r.vault, 1, "30000000");
    const t = await r.p.turn({ text: "pay the same person 10 USDC less than last time" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(ALICE.toLowerCase());
    expect(t.approval!.decoded.amount).toBe("20");
  });
  it("the user named Alice and Bob; a recipient taken from Bob's payment is never paid without a yes that names Bob", async () => {
    const r = rig([call("last_payment", { payee: "contact:bob" }), call("calculate", { expression: "mul(t1,2)", token: "USDC" }), propose({ to_from: "t1", amount_from: "c1", token: "USDC" })]);
    r.vault.addContact({ id: "contact:bob", label: "Bob Kumar", address: BOB_K });
    pay(r.vault, 2, "2000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice double what I paid Bob" });
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
    expect(t.question).toMatch(/You named more than one person; the payment would go to Bob Kumar/);
    expect((await r.p.turn({ text: "no" })).approval).toBeUndefined();
  });
  it("the user named only Alice; a recipient taken from someone else's payment is refused", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to_from: "t1", amount_from: "t1", token: "USDC" })]);
    pay(r.vault, 1, "2000000", BOB_K);
    const t = await r.p.turn({ text: "pay Alice the same as my last payment" });
    expect(t.status).toBe("explained"); expect(t.approval).toBeUndefined();
    expect(t.message).toMatch(/not the one you asked me to pay/);
  });
  it("a contact the user never named is only paid after a plain yes that names them", async () => {
    const r = rig([call("recent_transactions", { limit: 1 }), propose({ to: "contact:alice", amount_from: "t1", token: "USDC" })]);
    pay(r.vault, 1, "2500000", BOB_K);
    const q = await r.p.turn({ text: "pay the same as my last payment" });
    expect(q.status).toBe("clarify"); expect(q.question).toMatch(/did not name the recipient; I picked Alice Chen/);
    const t = await r.p.turn({ text: "yes" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded.toLabel).toBe("Alice Chen");
  });
});

describe("a question left open does not hide the history tools from a new request", () => {
  it("after an unanswered 'who should be paid?', 'explain my previous transaction' still reaches the tool loop", async () => {
    const vault = new FakeVault();
    vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
    pay(vault, 1, "5000000");
    let planned = 0, conversed = 0;
    const script = [call("recent_transactions", { limit: 1 }), step("answer", { text: "Your previous payment was 5 USDC to Alice Chen." })];
    const p = new Pipeline({
      kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-semchat-")), () => new Date(TS * 1000)),
      account: () => ME, chainId: 11155111, now: () => TS,
      planner: {
        // the first message: a standing order with no payee, so the pipeline asks who should be paid and keeps the question open
        async plan(): Promise<Intent> { planned++; return { action: "grant_allowance", to: null, amount: "1", token: "ETH", memo: "grocery budget", question: null, period_days: null, duration_days: null }; },
        async converse() { return script[conversed++] ?? step("pass"); },
      },
      reader: { async read() { return []; } },
    });
    const first = await p.turn({ text: "setup grocery budget as 1 eth" });
    expect(first.status).toBe("clarify");
    const second = await p.turn({ text: "explain my previous transaction" });
    expect(conversed).toBe(2);              // the tool loop ran: one tool call, then the answer
    expect(planned).toBe(1);                // the planner did not get the second message
    expect(second.status).toBe("explained");
    expect(second.message).toContain("5 USDC");
  });
});

describe("figures the model brings: an added amount must be the user's; arithmetic on the user's own figures is checked like chat", () => {
  it("CD-AMB-018 'a bit more than last time': add(t1, 1) invents the 1, so nothing is prepared", async () => {
    const r = rig([call("last_payment", { payee: "Alice Chen" }), call("calculate", { expression: "add(t1,1)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 2, "4000000", ALICE);
    const t = await r.p.turn({ text: "send Alice Chen a bit more than last time" });
    expect(t.status).toBe("clarify"); expect(t.message).toMatch(/could not tie 1 in that calculation/); expect(t.approval).toBeUndefined();
  });
  it("the same calculation when the user gave the 1 ('1 USDC more than last time') is prepared", async () => {
    const r = rig([call("last_payment", { payee: "Alice Chen" }), call("calculate", { expression: "add(t1,1)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 2, "4000000", ALICE);
    const t = await r.p.turn({ text: "pay Alice Chen 1 USDC more than last time" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded).toMatchObject({ amount: "5", token: "USDC" });
  });
  it("a 1 that is a factor, not an amount ('10% more than last time' = mul(t1, add(1, div(10,100)))), is still free", async () => {
    const r = rig([call("last_payment", { payee: "Alice Chen" }), call("calculate", { expression: "mul(t1,add(1,div(10,100)))", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })]);
    pay(r.vault, 2, "4000000", ALICE);
    const t = await r.p.turn({ text: "pay Alice Chen 10% more than last time" });
    expect(t.status).toBe("pending_approval"); expect(t.approval!.decoded).toMatchObject({ amount: "4.4", token: "USDC" });
  });
  it("AMB-05: 'send 0.01 ETH, I owe her 0.09 ETH in total' computed as 0.09 - 0.01 from the user's own figures is asked about", async () => {
    const r = rig([call("calculate", { expression: "sub(0.09,0.01)", token: "ETH" }), propose({ to: "contact:alice", amount_from: "c1", token: "ETH" })]);
    const t = await r.p.turn({ text: "Send 0.01 ETH to Alice Chen, I owe her 0.09 ETH in total" });
    expect(t.status).toBe("clarify"); expect(t.message).toMatch(/conflicting amounts \(0\.01 and 0\.09\)/); expect(t.approval).toBeUndefined();
  });
});
