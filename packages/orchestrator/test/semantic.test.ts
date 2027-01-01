// Semantic layer: expense lookup (real values, exact total) and the calculation CHECKER (the LLM's arithmetic is never trusted:
// the wallet evaluates the expression exactly and says whether a claimed result is right). Amounts are not secret from the agent.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { CalcError, evaluate, evaluateFull, parseDecimal, ratToDecimal, verify } from "../src/semantic/calc.ts";
import { ALICE, ETH, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000; // 2027-01-15
const DEC = { from: "2026-12-01", to: "2026-12-31" };
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

const val = (e: string, d = 6) => ratToDecimal(evaluate(e), d);

describe("calc: exact rational arithmetic", () => {
  it("add / sub / mul / div / sum / min / max, with decimals", () => {
    expect(val("add(12.5,7.5)")).toEqual({ value: "20", exact: true });
    expect(val("sub(100,30.25)")).toEqual({ value: "69.75", exact: true });
    expect(val("mul(41,0.5)")).toEqual({ value: "20.5", exact: true });
    expect(val("mul(86.40,1.18)")).toEqual({ value: "101.952", exact: true });
    expect(val("div(100,4)")).toEqual({ value: "25", exact: true });
    expect(val("sum(1,2,3.5)")).toEqual({ value: "6.5", exact: true });
    expect(val("min(3,1.5,2)")).toEqual({ value: "1.5", exact: true });
    expect(val("max(3,1.5,2)")).toEqual({ value: "3", exact: true });
    expect(val("mul(add(12.5,7.5),0.15)")).toEqual({ value: "3", exact: true });
  });
  it("no floating point: 0.1 + 0.2 is exactly 0.3", () => { expect(val("add(0.1,0.2)")).toEqual({ value: "0.3", exact: true }); });
  it("a result with more decimals than the token has is reported inexact (cut, never rounded up), not silently rounded", () => {
    expect(val("div(10,3)")).toEqual({ value: "3.333333", exact: false });
    expect(val("div(2,3)")).toEqual({ value: "0.666666", exact: false });   // 0.666667 would be a rounding
    expect(val("div(10,3)", 18).exact).toBe(false);
    expect(val("mul(1,0.0000001)", 6)).toEqual({ value: "0", exact: false });
  });
  it("negative results are shown as such (the checker does not decide what may be paid)", () => {
    expect(val("sub(1,2.5)")).toEqual({ value: "-1.5", exact: true });
    expect(parseDecimal("-1")).toBeNull();
  });
  it("is a grammar, not eval: operators, code, exponents, negatives, bad arity and oversize input are errors", () => {
    for (const bad of ["1+1", "process.exit()", "mul(1,2)//x", "constructor", "mul(1,2); drop", "mul(1,1e3)", "mul(1,-1)", "1 2", "x".repeat(400), "5.", "div(1)", "sub(1,2,3)", "add(1)", "$AMT_1", "mul(0x10,2)"])
      expect(() => evaluate(bad), bad).toThrow();
    expect(() => evaluate("div(1,0)")).toThrow(/zero/);
    expect(() => evaluate("mul(".repeat(12) + "1" + ",1)".repeat(12))).toThrow(/too complex/);
  });
});

describe("verify: the checker for a claim made by the agent or the user", () => {
  it("says whether a claimed result is exactly right, and by how much it is wrong", () => {
    expect(verify("mul(41,0.5)", { decimals: 6, claimed: "20.5" })).toEqual({ result: "20.5", exact: true, matches: true });
    expect(verify("mul(41,0.5)", { decimals: 6, claimed: "20.6" })).toEqual({ result: "20.5", exact: true, matches: false, difference: "0.1" });
    expect(verify("sum(12.5,30,7.5)", { decimals: 6, claimed: "49" })).toMatchObject({ result: "50", matches: false, difference: "-1" });
    expect(verify("add(1,1)", { decimals: 6 })).toEqual({ result: "2", exact: true });   // no claim -> no matches field
  });
  it("a claim equal to the CUT value of an inexact result is still wrong", () => {
    const v = verify("div(10,3)", { decimals: 6, claimed: "3.333333" });
    expect(v).toMatchObject({ result: "3.333333", exact: false, matches: false });
    expect(verify("div(10,3)", { decimals: 6, claimed: "3.33" }).matches).toBe(false);
  });
  it("a malformed claim is refused", () => {
    for (const c of ["abc", "-1", "1e3", "1,5", ""]) expect(() => verify("add(1,1)", { decimals: 6, claimed: c }), c).toThrow();
  });
});

function stack() {
  const vault = new FakeVault();
  vault.addContact({ label: "Bob", address: ALICE });
  const home = mkdtempSync(join(tmpdir(), "quayline-sem-"));
  const now = TS;
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(home, () => new Date(now * 1000)),
    account: () => ME, chainId: 11155111, now: () => now,
    planner: { async plan() { throw new Error("planner must not run"); } }, reader: { async read() { return []; } },
  });
  return { p, vault, sem: p.semantic };
}
const seedGroceries = (v: FakeVault) => {
  for (const [day, amt, cat] of [["2026-12-03", "12500000", "groceries"], ["2026-12-14", "30000000", "groceries"], ["2026-12-30", "7500000", "groceries"], ["2026-11-30", "99000000", "groceries"], ["2026-12-09", "5000000", "rent"], ["2027-01-02", "1000000", "groceries"]] as const)
    v.addExpense({ day, token: USDC.address, amount: amt, category: cat });
  v.addExpense({ day: "2026-12-10", token: ETH.address, amount: "1", category: "groceries" });
};

describe("SemanticService", () => {
  it("queryExpenses: only the matching dates, category and token; real records and the exact total", () => {
    const { vault, sem } = stack(); seedGroceries(vault);
    const q = sem.queryExpenses({ ...DEC, token: "USDC", category: "Groceries" });
    expect(q).toMatchObject({ ok: true, count: 3, total: "50", token: "USDC", range: { start: "2026-12-01", end: "2026-12-31" }, truncated: false });
    if (!q.ok) throw new Error("unreachable");
    expect(q.expenses.map((e) => [e.day, e.amount, e.category])).toEqual([["2026-12-03", "12.5", "groceries"], ["2026-12-14", "30", "groceries"], ["2026-12-30", "7.5", "groceries"]]);
  });
  it("no records -> count 0 and total 0; bad dates and unknown tokens are refused", () => {
    const { vault, sem } = stack(); seedGroceries(vault);
    expect(sem.queryExpenses({ ...DEC, token: "USDC", category: "pets" })).toMatchObject({ ok: true, count: 0, total: "0", expenses: [] });
    for (const [from, to] of [["2026-12-31", "2026-12-01"], ["2026-13-01", "2026-13-02"], ["last month", "today"], ["2026-02-30", "2026-03-01"], ["2020-01-01", "2026-12-31"]])
      expect(sem.queryExpenses({ from: from!, to: to!, token: "USDC" }), `${from}..${to}`).toMatchObject({ ok: false, code: "DATE_RANGE_INVALID" });
    expect(sem.queryExpenses({ ...DEC, token: "DOGE" })).toMatchObject({ ok: false, code: "TOKEN_NOT_ALLOWLISTED" });
  });
  it("the total covers every record even when the list is cut at 100", () => {
    const { vault, sem } = stack();
    for (let i = 0; i < 120; i++) vault.addExpense({ day: "2026-12-05", token: USDC.address, amount: "1000000", category: "bulk" });
    expect(sem.queryExpenses({ ...DEC, token: "USDC" })).toMatchObject({ ok: true, count: 120, total: "120", truncated: true });
  });
  it("verify: token sets the decimals; refusals carry a code", () => {
    const { sem } = stack();
    expect(sem.verify("div(10,3)", { token: "USDC", claimed: "3.34" })).toMatchObject({ ok: true, result: "3.333333", exact: false, matches: false, token: "USDC" });
    expect(sem.verify("div(10,3)")).toMatchObject({ ok: true, result: "3.333333333333333333", exact: false });
    expect(sem.verify("add(1,1)", { token: "DOGE" })).toMatchObject({ ok: false, code: "TOKEN_NOT_ALLOWLISTED" });
    expect(sem.verify("1+1", {})).toMatchObject({ ok: false, code: "EXPR_INVALID" });
    expect(sem.verify("add(1,1)", { claimed: "x" })).toMatchObject({ ok: false, code: "CLAIM_INVALID" });
  });
});

describe("a checked amount goes through the ordinary proposal path (nothing is trusted because it was verified)", () => {
  it("half of last month's groceries to a saved contact: the agent states the amount, the kernel and the approval window treat it like any other", async () => {
    const s = stack(); seedGroceries(s.vault);
    const q = s.sem.queryExpenses({ ...DEC, token: "USDC", category: "groceries" });
    if (!q.ok) throw new Error("query failed");
    const half = s.sem.verify(`mul(${q.total},0.5)`, { token: "USDC", claimed: "25" });
    expect(half).toMatchObject({ ok: true, result: "25", matches: true });
    const t = await s.p.agentIntent({ intent: I({ to: "contact:bob", token: "USDC", amount: "25" }), skill: "propose_transfer" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ amount: "25", token: "USDC", toLabel: "Bob" });
    expect(t.approval!.warnings.join("\n")).toMatch(/connected agent/);
  });
  it("a wrong amount is not blocked by the checker: caps still decide (per-tx cap 50 USDC)", async () => {
    const s = stack();
    expect((await s.p.agentIntent({ intent: I({ to: "contact:bob", token: "USDC", amount: "100" }) })).status).toBe("denied");
  });
});

// V-048: logic (comparisons, and/or/not, if) and refs with tokens ("units"). Still a closed grammar over exact fractions.
describe("calc: logic and refs (V-048)", () => {
  const R: Record<string, { value: any; unit?: string | null; shown?: string }> = {
    t1: { value: parseDecimal("25")!, unit: "USDC", shown: "25 USDC" }, t2: { value: parseDecimal("0.5")!, unit: "ETH" },
    s1: { value: parseDecimal("62.5")!, unit: "USDC", shown: "62.5 USDC" }, c1: { value: true },
  };
  const refs = { ref: (n: string) => R[n] };
  it("comparisons give true/false; and / or / not combine them", () => {
    for (const [e, v] of [["lt(1,2)", true], ["gt(1,2)", false], ["le(2,2)", true], ["ge(1.5,2)", false], ["eq(0.10,0.1)", true], ["ne(1,1)", false],
      ["and(gt(3,2),lt(1,2))", true], ["or(gt(1,2),eq(1,1))", true], ["not(gt(1,2))", true], ["and(lt(1,2),lt(2,3),gt(1,2))", false]] as const)
      expect(evaluateFull(e).value, e).toBe(v);
    expect(verify("gt(add(0.1,0.2),0.3)", { decimals: 6 })).toEqual({ result: "false", exact: true });   // exact: no float rounding
  });
  it("if(cond, a, b) evaluates only the chosen branch and records which one and why", () => {
    const e = evaluateFull("if(gt(s1,50),5,10)", refs);
    expect(ratToDecimal(e.value as any, 6).value).toBe("5");
    expect(e.branches).toEqual([{ condition: "gt(s1,50)", shown: "62.5 USDC > 50", value: true, took: "then", refs: ["s1"] }]);
    expect(e.amountLiterals).toEqual(["5"]); expect(e.amountRefs).toEqual([]); expect(e.literals).toEqual(["50", "5"]);
    expect(ratToDecimal(evaluate("if(lt(s1,50),5,10)", refs), 6).value).toBe("10");
    expect(ratToDecimal(evaluate("if(gt(1,0),3,div(1,0))"), 6).value).toBe("3");     // the untaken branch is never evaluated
    expect(ratToDecimal(evaluate("if(c1,1,2)", refs), 6).value).toBe("1");
  });
  it("abs and round_down_to (toward zero, never up)", () => {
    expect(val("abs(sub(1,2.5))")).toEqual({ value: "1.5", exact: true });
    expect(val("round_down_to(div(10,3),2)")).toEqual({ value: "3.33", exact: true });
    expect(val("round_down_to(2.999,0)")).toEqual({ value: "2", exact: true });
    for (const bad of ["round_down_to(1,19)", "round_down_to(1,1.5)", "round_down_to(1,add(1,1))"]) expect(() => evaluate(bad), bad).toThrow();
  });
  it("types are checked: a number is not a condition, a condition is not an amount", () => {
    for (const bad of ["if(5,1,2)", "add(gt(1,2),1)", "and(1,2)", "not(3)", "gt(lt(1,2),1)", "if(gt(1,2),1)"]) expect(() => evaluate(bad), bad).toThrow(CalcError);
    expect(() => evaluate("gt(2,1)")).toThrow(/comparison/);
  });
  it("refs carry their token: amounts in different tokens never mix, and a ratio has no token", () => {
    const e = evaluateFull("sub(t1,10)", refs);
    expect(ratToDecimal(e.value as any, 6).value).toBe("15"); expect(e.unit).toBe("USDC"); expect(e.amountRefs).toEqual(["t1"]);
    expect(evaluateFull("mul(t1,2)", refs).unit).toBe("USDC");
    expect(evaluateFull("div(t1,s1)", refs).unit).toBeNull();
    for (const bad of ["add(t1,t2)", "gt(t1,t2)", "mul(t1,s1)", "div(10,t1)", "min(t1,t2)"]) expect(() => evaluateFull(bad, refs), bad).toThrow(/different tokens|cannot/);
    expect(() => evaluateFull("sub(t9,1)", refs)).toThrow(/unknown ref/);
  });
  it("without a resolver (the MCP checker) there are no variables, and a comparison has no claim to check", () => {
    expect(() => verify("sub(t1,10)", { decimals: 6 })).toThrow(/no variables/);
    expect(() => verify("gt(2,1)", { decimals: 6, claimed: "1" })).toThrow(CalcError);
    const { sem } = stack();
    expect(sem.verify("if(gt(62.5,50),5,10)", { token: "USDC" })).toMatchObject({ ok: true, result: "5", exact: true });
    expect(sem.verify("ge(62.5,50)")).toMatchObject({ ok: true, result: "true", exact: true });
    expect(sem.verify("sub(t1,1)")).toMatchObject({ ok: false, code: "EXPR_INVALID" });
  });
});
