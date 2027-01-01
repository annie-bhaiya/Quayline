import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

const body = { balances: [{ token: "ETH", amount: "1.5" }, { token: "USDC", amount: "120" }] };
describe("get_balance", () => {
  it("both tokens by default, one when asked", () => {
    expect(plan()).toEqual({ call: { op: "balances" } });
    expect(present(body, {})).toEqual({ ok: true, result: body });
    expect(present(body, { token: "USDC" })).toEqual({ ok: true, result: { balances: [{ token: "USDC", amount: "120" }] } });
  });
  it("unknown tokens or non-decimal amounts are refused", () => {
    expect(present({ balances: [{ token: "DAI", amount: "1" }] }, {})).toMatchObject({ ok: false });
    expect(present({ balances: [{ token: "ETH", amount: "1e18" }] }, {})).toMatchObject({ ok: false });
    expect(present({ balances: [{ token: "ETH", amount: null }] }, {})).toEqual({ ok: true, result: { balances: [{ token: "ETH", amount: null }] } });
  });
});
