import { beforeAll, describe, expect, it } from "vitest";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { plan, present } from "./index.ts";

const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, now: () => 1_800_000_000 };
const ID = "0x" + "ab".repeat(32);
let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("propose_swap")!; });
const valid = (a: unknown) => skill.validate(a).ok;

describe("propose_swap (V-047): exact input only, both tokens named, nothing else", () => {
  it("argument schema", () => {
    expect(valid({ token_in: "ETH", token_out: "USDC", amount_in: "0.01" })).toBe(true);
    expect(valid({ token_in: "LINK", token_out: "ETH", amount_in: "2" })).toBe(true);
    for (const bad of [{ token_in: "ETH", token_out: "USDC" }, { token_in: "ETH", amount_in: "1" }, { token_in: "ETH", token_out: "USDC", amount_in: "1", recipient: "0x" + "1".repeat(40) },
      { token_in: "ETH", token_out: "USDC", amount_in: "1", min_out: "300" }, { token_in: "ETH", token_out: "USDC", amount_in: "-1" }, { token_in: "E T H", token_out: "USDC", amount_in: "1" }])
      expect(valid(bad), JSON.stringify(bad)).toBe(false);
  });
  it("plan builds one swap intent; the same token twice is refused early", () => {
    expect(plan({ token_in: "ETH", token_out: "USDC", amount_in: "0.01" })).toEqual({ call: { op: "submitIntent", skill: "propose_swap",
      intent: { action: "swap", to: null, amount: "0.01", token: "ETH", token_out: "USDC", memo: null, question: null, period_days: null, duration_days: null } } });
    expect(plan({ token_in: "eth", token_out: "ETH", amount_in: "1" })).toMatchObject({ deny: { code: "SWAP_SAME_TOKEN" } });
    expect(plan({ token_in: "ETH", token_out: "USDC", amount_in: "0" })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
  });
  it("present returns only the approval handle; refusals are codes", () => {
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1800000120", verdictKind: "ALLOW" } }, {} as any, ctx))
      .toEqual({ ok: true, result: { approvalId: ID, status: "waiting_for_user", approvalUrl: `http://127.0.0.1:5174/#${ID}`, verdict: "ALLOW", expiry: new Date(1800000120 * 1000).toISOString() } });
    expect(present({ status: "denied", verdict: { rule: "SWAP_NO_POOL" } }, {} as any, ctx)).toMatchObject({ ok: false, denial: { code: "SWAP_NO_POOL", hint: expect.stringContaining("no Uniswap pool") } });
  });
});
