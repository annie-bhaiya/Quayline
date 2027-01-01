import { describe, expect, it } from "vitest";
import { budgetId, describeBudget, newBudget } from "../common/budgetEdit.ts";
import { checkSchedule, describeSchedule, formatInterval, intervalSeconds, schedulable } from "../common/scheduleEdit.ts";
import { createApi } from "../common/api.ts";
import { submitPolicy } from "../common/policyFlow.ts";
import type { ContactRow, PermissionRow, Policy, ScheduleRow, Token } from "../common/types.ts";

const USDC: Token = { symbol: "USDC", address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6 };
const ETH: Token = { symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 };
const policy = (budgets?: Policy["budgets"]): Policy => ({
  chainIds: [11155111], tokens: [ETH, USDC], perTxCap: {}, dailyCap: {}, newRecipientCap: {}, maxFeeWei: "1", maxGas: "1", contracts: [], book: [],
  lookalike: { prefix: 4, suffix: 4 }, approvalTtlSeconds: 300, grant: { maxPeriodSeconds: "1", maxExpirySeconds: "1" }, siwe: { maxValiditySeconds: 600 }, ...(budgets ? { budgets } : {}),
});
const ALICE: ContactRow = { id: "contact:alice", label: "Alice", address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", prov: "ADDRESS_BOOK", confirmed: true };

describe("budget form", () => {
  it("builds a budget in base units with a lowercase token and a fresh id", () => {
    const b = newBudget(policy(), { contact: "contact:alice", token: USDC, amountHuman: "6", periodDays: "30", label: " groceries " });
    expect(b).toEqual({ id: "alice", contact: "contact:alice", token: USDC.address.toLowerCase(), amount: "6000000", periodDays: 30, label: "groceries" });
    expect(newBudget(policy([b]), { contact: "contact:alice", token: USDC, amountHuman: "1", periodDays: 7 }).id).toBe("alice-2");
    expect(newBudget(policy(), { contact: "contact:alice", token: ETH, amountHuman: "0.5", periodDays: 1 }).amount).toBe("500000000000000000");
  });
  it("refuses what the orchestrator would refuse, with a readable reason", () => {
    const f = { contact: "contact:alice", token: USDC, amountHuman: "6", periodDays: "30" };
    expect(() => newBudget(policy(), { ...f, contact: "" })).toThrow(/saved contact/);
    expect(() => newBudget(policy(), { ...f, contact: "alice" })).toThrow(/saved contact/);
    expect(() => newBudget(policy(), { ...f, token: undefined })).toThrow(/token/);
    expect(() => newBudget(policy(), { ...f, periodDays: "0" })).toThrow(/1 to 30/);
    expect(() => newBudget(policy(), { ...f, periodDays: "31" })).toThrow(/1 to 30/);
    expect(() => newBudget(policy(), { ...f, periodDays: "1.5" })).toThrow(/1 to 30/);
    expect(() => newBudget(policy(), { ...f, amountHuman: "0" })).toThrow(/greater than zero/);
    expect(() => newBudget(policy(), { ...f, amountHuman: "1.1234567" })).toThrow(/decimals/);
    expect(() => newBudget(policy(), { ...f, amountHuman: "abc" })).toThrow(/invalid amount/);
    expect(() => newBudget(policy(), { ...f, label: "x".repeat(41) })).toThrow(/Label/);
    expect(() => newBudget(policy(), { ...f, label: "<b>" })).toThrow(/Label/);
    const b = newBudget(policy(), f);
    expect(() => newBudget(policy([b]), f)).toThrow(/already exists/);
  });
  it("budgetId never repeats and always matches the id pattern", () => {
    const ids: string[] = []; const ex = () => ids.map((id) => ({ id } as never));
    for (let i = 0; i < 5; i++) ids.push(budgetId(ex(), "contact:Alice Smith!"));
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9_-]{1,32}$/);
    expect(budgetId([], "contact:")).toBe("budget");
  });
  it("describes a budget with the contact label and the token's human amount", () => {
    const b = newBudget(policy(), { contact: "contact:alice", token: USDC, amountHuman: "6", periodDays: 30, label: "groceries" });
    expect(describeBudget(b, [ETH, USDC], [ALICE])).toBe("Alice: 6 USDC per 30 days (groceries)");
    expect(describeBudget({ ...b, periodDays: 1, label: undefined }, [ETH, USDC], [])).toBe("contact:alice: 6 USDC per 1 day");
  });
  it("saving goes through the owner-signature flow only when the orchestrator says it widens", async () => {
    const calls: string[] = [];
    const api = { policyMessage: async () => ({ message: "m", widening: false }), setPolicy: async (_p: Policy, sig?: string) => { calls.push(sig ?? "no-sig"); return { ok: true }; } };
    const r = await submitPolicy(api, null, policy([newBudget(policy(), { contact: "contact:alice", token: USDC, amountHuman: "6", periodDays: 30 })]), "0xowner");
    expect(r).toMatchObject({ ok: true, widened: false });
    expect(calls).toEqual(["no-sig"]);
  });
});

describe("schedule form", () => {
  it("interval: whole hours or days, 1 hour to 365 days", () => {
    expect(intervalSeconds("1", "hours")).toBe(3600);
    expect(intervalSeconds("2", "days")).toBe(172800);
    expect(intervalSeconds("365", "days")).toBe(365 * 86400);
    expect(() => intervalSeconds("0", "hours")).toThrow(/1 hour/);
    expect(() => intervalSeconds("366", "days")).toThrow(/365/);
    expect(() => intervalSeconds("1.5", "days")).toThrow(/whole/);
    expect(() => intervalSeconds("", "days")).toThrow(/whole/);
    expect(formatInterval(86400)).toBe("1 day"); expect(formatInterval(7 * 86400)).toBe("7 days"); expect(formatInterval(7200)).toBe("2 hours"); expect(formatInterval(90)).toBe("90 s");
  });
  const perm = (o: Partial<PermissionRow> = {}): PermissionRow => ({
    id: "perm:alice-1a2b", token: USDC.address.toLowerCase(), payee: ALICE.address, periodAmount: "2000000", periodSeconds: 86400, startTs: 0, expiryTs: 2_000_000_000, revoked: false, ...o,
  } as PermissionRow);
  it("only active, unexpired, unscheduled permissions can get a schedule", () => {
    const sch = { permission: "perm:taken-0000" } as ScheduleRow;
    const list = schedulable([perm(), perm({ id: "perm:old-0000", revoked: true }), perm({ id: "perm:exp-0000", expiryTs: 5 }), perm({ id: "perm:taken-0000" })], [sch], 1_000_000_000);
    expect(list.map((p) => p.id)).toEqual(["perm:alice-1a2b"]);
  });
  it("checkSchedule applies the orchestrator's cap arithmetic (amount <= cap; amount x runs per period <= cap)", () => {
    const p = perm();   // 2 USDC per 1 day
    expect(checkSchedule(p, USDC, "2", 86400)).toEqual({ ok: true, amountBase: "2000000" });
    expect(checkSchedule(p, USDC, "0.5", 21600)).toEqual({ ok: true, amountBase: "500000" });     // 4 runs x 0.5 = 2
    expect(checkSchedule(p, USDC, "0.6", 21600)).toMatchObject({ ok: false, reason: expect.stringMatching(/4 payments per period/) });
    expect(checkSchedule(p, USDC, "2.1", 86400)).toMatchObject({ ok: false, reason: expect.stringMatching(/cap of 2 USDC/) });
    expect(checkSchedule(p, USDC, "0", 86400)).toMatchObject({ ok: false });
    expect(checkSchedule(p, USDC, "1.0000001", 86400)).toMatchObject({ ok: false, reason: expect.stringMatching(/decimals/) });
  });
  it("describes a schedule's state in words", () => {
    const s: ScheduleRow = { id: "sched:a-1", permission: "perm:a", payee: "Alice", token: "USDC", amount: "0.5", everySeconds: 86400, nextDue: "2026-11-19T00:00:00.000Z", lastRun: null, lastTx: null, enabled: true, missed: 0, lastCode: null };
    expect(describeSchedule(s)).toBe("0.5 USDC to Alice every 1 day (not run yet); next 2026-11-19T00:00:00.000Z");
    expect(describeSchedule({ ...s, lastRun: "x", lastCode: "BUDGET_EXCEEDED" })).toContain("last run: BUDGET_EXCEEDED");
    expect(describeSchedule({ ...s, enabled: false })).toContain("(stopped)");
  });
  it("the api sends schedules to the routes the orchestrator serves, ids URL-encoded", async () => {
    const seen: { m?: string; u: string; b?: unknown }[] = [];
    const f = (async (u: string, init: RequestInit) => { seen.push({ m: init.method, u: String(u), b: init.body ? JSON.parse(String(init.body)) : undefined }); return new Response("{\"ok\":true}"); }) as unknown as typeof fetch;
    const api = createApi("http://x", f, () => "tok");
    await api.schedules(); await api.createSchedule({ permission: "perm:a-1", amount: "0.5", intervalSeconds: 3600 }); await api.deleteSchedule("sched:a-1");
    expect(seen).toEqual([
      { m: "GET", u: "http://x/api/schedules" },
      { m: "POST", u: "http://x/api/schedules", b: { permission: "perm:a-1", amount: "0.5", intervalSeconds: 3600 } },
      { m: "POST", u: "http://x/api/schedules/sched%3Aa-1/delete", b: {} },
    ]);
  });
});
