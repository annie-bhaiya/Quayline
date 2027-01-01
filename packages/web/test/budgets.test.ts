import { describe, expect, it } from "vitest";
import { validatePolicy } from "../../vault/src/policy.ts";
import { budgetTone, categoryOf, newCategoryBudget, shortDay, windowText } from "../src/lib/budgets.ts";

const ETH = { symbol: "ETH", address: "0x0000000000000000000000000000000000000000" as const, decimals: 18 };
const USDC = { symbol: "USDC", address: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238" as const, decimals: 6 };
const P = {
  chainIds: [11155111], tokens: [ETH, USDC], perTxCap: {}, dailyCap: {}, newRecipientCap: {}, maxFeeWei: "1", maxGas: "1", contracts: [],
  lookalike: { prefix: 3, suffix: 4 }, approvalTtlSeconds: 120, grant: { maxPeriodSeconds: "1", maxExpirySeconds: "1" }, siwe: { maxValiditySeconds: 600 },
} as any;
const F = { label: "Groceries", members: ["contact:ram", "contact:veg"], token: ETH, amountHuman: "5", window: { kind: "rolling" as const, days: "30" }, hard: false };

describe("V-042 budget form (Limits page)", () => {
  it("builds a category budget the vault accepts", () => {
    const b = newCategoryBudget(P, F);
    expect(b).toEqual({ id: "groceries", label: "Groceries", category: "groceries", contacts: ["contact:ram", "contact:veg"], token: ETH.address, amount: "5000000000000000000", periodDays: 30 });
    expect(validatePolicy({ ...P, budgets: [b] })).toBeNull();
    const fixed = newCategoryBudget(P, { ...F, label: "December food", token: USDC, amountHuman: "120.5", window: { kind: "fixed", start: "2026-12-01", end: "2026-12-31" }, hard: true });
    expect(fixed).toMatchObject({ id: "december-food", category: "december food", amount: "120500000", start: "2026-12-01", end: "2026-12-31", hard: true });
    expect(validatePolicy({ ...P, budgets: [b, fixed] })).toBeNull();
  });
  it("says what is wrong in words", () => {
    for (const [f, msg] of [
      [{ ...F, label: "" }, /name/], [{ ...F, members: [] }, /at least one payee/], [{ ...F, amountHuman: "0" }, /greater than zero/],
      [{ ...F, window: { kind: "rolling", days: "0" } }, /Days/], [{ ...F, window: { kind: "fixed", start: "2026-12-31", end: "2026-12-01" } }, /before the start/],
      [{ ...F, window: { kind: "fixed", start: "2026-01-01", end: "2027-06-01" } }, /at most 366 days/], [{ ...F, token: undefined }, /token/],
    ] as const) expect(() => newCategoryBudget(P, f as any), JSON.stringify(f)).toThrow(msg);
    const p2 = { ...P, budgets: [newCategoryBudget(P, F)] };
    expect(() => newCategoryBudget(p2, F)).toThrow(/already a groceries budget/);
    expect(newCategoryBudget(p2, { ...F, token: USDC }).id).toBe("groceries-2");   // same category, other token
  });
  it("helpers", () => {
    expect(categoryOf("  Kids' Snacks!! ")).toBe("kids snacks");
    expect(shortDay("2026-12-31")).toBe("31 Dec");
    expect(windowText({ kind: "rolling", periodDays: 30 })).toBe("any 30 days");
    expect(windowText({ kind: "fixed", start: "2026-12-01", end: "2026-12-31" })).toBe("1 Dec – 31 Dec");
    expect([budgetTone("1", "5", false), budgetTone("4", "5", false), budgetTone("6", "5", false), budgetTone("6", "5", true)]).toEqual(["ok", "check", "check", "stop"]);
  });
});
