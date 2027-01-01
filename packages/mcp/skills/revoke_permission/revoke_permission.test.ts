import { beforeAll, describe, expect, it } from "vitest";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { plan, present, type Args } from "./index.ts";

const ID = "0x" + "ab".repeat(32);
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, now: () => 1_800_000_000 };
let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("revoke_permission")!; });

describe("revoke_permission", () => {
  it("a proposal (kind propose) that takes only a permission handle", () => {
    expect(skill.manifest.kind).toBe("propose");
    expect(skill.validate({ permission: "perm:alice-ab12" }).ok).toBe(true);
    for (const a of [{}, { permission: "contact:alice" }, { permission: "perm:alice", now: true }, { permission: "perm:alice", confirm: "yes" }]) expect(skill.validate(a).ok, JSON.stringify(a)).toBe(false);
  });
  it("plan -> revoke_allowance Intent (to = the handle); present -> the five proposal fields", () => {
    expect(plan({ permission: "perm:alice-ab12" })).toEqual({ call: { op: "submitIntent", skill: "revoke_permission", intent: {
      action: "revoke_allowance", to: "perm:alice-ab12", amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null,
    } } });
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1800000120", verdictKind: "ALLOW", confirm: "none" } }, {} as Args, ctx))
      .toEqual({ ok: true, result: { approvalId: ID, status: "waiting_for_user", approvalUrl: `http://127.0.0.1:5174/#${ID}`, verdict: "ALLOW", expiry: "2027-01-15T08:02:00.000Z" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "UNKNOWN_PERMISSION" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "UNKNOWN_PERMISSION" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "AGENT_PENDING_LIMIT" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "AGENT_PENDING_LIMIT" } });
  });
});
