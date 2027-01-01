import { beforeAll, describe, expect, it } from "vitest";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { plan, present } from "./index.ts";

const DOC = "doc:" + "abcdefghijklmnopqrstuvwxyz";
const ID = "0x" + "ab".repeat(32);
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, intakeUrl: (d) => `http://127.0.0.1:5176/?doc=${d}`, now: () => 1_800_000_000 };
let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("propose_document_payment")!; });
const valid = (a: unknown) => skill.validate(a).ok;

describe("propose_document_payment: the handle (+ amount / token only when the document lacks them), never a recipient", () => {
  it("kind propose; the documented shapes", () => {
    expect(skill.manifest.kind).toBe("propose");
    for (const a of [{ document: DOC }, { document: DOC, amount: "5", token: "USDC" }, { document: DOC, memo: "rent" }]) expect(valid(a), JSON.stringify(a)).toBe(true);
  });
  it("ATTACK: a recipient, an address, a chain or a lowercase token is rejected by the schema", () => {
    for (const extra of [{ to: "0x" + "66".repeat(20) }, { address: "0x" + "66".repeat(20) }, { contact: "contact:mallory" }, { name: "Alice" }, { chainId: 1 }, { token: "usdc" }, { amount: "1e3" }, { amount: 5 }])
      expect(valid({ document: DOC, ...extra }), JSON.stringify(extra)).toBe(false);
    expect(valid({ amount: "5" })).toBe(false);
  });
  it("plan -> one submitDocument call; zero amount and invisible characters in the memo refused early", () => {
    expect(plan({ document: DOC })).toEqual({ call: { op: "submitDocument", document: DOC } });
    expect(plan({ document: DOC, amount: "5", token: "USDC", memo: " rent " })).toEqual({ call: { op: "submitDocument", document: DOC, amount: "5", token: "USDC", memo: "rent" } });
    expect(plan({ document: DOC, amount: "0.00" })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
    expect(plan({ document: DOC, memo: "a‮b" })).toMatchObject({ deny: { code: "INVALID_MEMO" } });
  });
  it("present = propose_transfer's result; denials keep the rule with its fixed hint", () => {
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1800000120", verdictKind: "CONFIRM", confirm: "amount+last4" } }, { document: DOC }, ctx))
      .toEqual({ ok: true, result: { approvalId: ID, status: "waiting_for_user", approvalUrl: `http://127.0.0.1:5174/#${ID}`, verdict: "CONFIRM", expiry: "2027-01-15T08:02:00.000Z" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "DOC_AMOUNT_CONFLICT" } }, { document: DOC }, ctx)).toMatchObject({ ok: false, denial: { code: "DOC_AMOUNT_CONFLICT", hint: expect.stringMatching(/different one/) } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "RECIPIENT_MISMATCH" } }, { document: DOC }, ctx)).toMatchObject({ ok: false, denial: { hint: expect.stringMatching(/forged/) } });
  });
});
