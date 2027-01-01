import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

const usdc = { symbol: "USDC", perTx: "50", daily: "100", newRecipient: "10", spentToday: "5", remainingToday: "95" };
describe("get_limits", () => {
  it("copies only the known fields", () => {
    expect(plan()).toEqual({ call: { op: "limits" } });
    const r = present({ chainIds: [11155111], approvalTtlSeconds: 120, tokens: [{ ...usdc, address: "0x" + "1".repeat(40) }] });
    expect(r).toEqual({ ok: true, result: { chainIds: [11155111], allowedTokens: ["USDC"], tokens: [usdc], approvalTtlSeconds: 120, note: expect.any(String) } });
  });
  it("malformed numbers are refused", () => {
    expect(present({ chainIds: [1], approvalTtlSeconds: 120, tokens: [{ ...usdc, perTx: "-1" }] })).toMatchObject({ ok: false });
  });
});
