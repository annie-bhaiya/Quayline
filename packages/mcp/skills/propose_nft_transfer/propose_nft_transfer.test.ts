import { beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { plan, present, type Args } from "./index.ts";

const COLL = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3");
const BOB = getAddress("0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d");
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, now: () => 1_800_000_000 };
const ID = "0x" + "ab".repeat(32);

let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("propose_nft_transfer")!; });
const valid = (a: unknown) => skill.validate(a).ok;

describe("propose_nft_transfer: schema", () => {
  it("collection and token_id are required; the token id is a plain decimal string", () => {
    expect(valid({ collection: COLL, token_id: "42", contact: "contact:alice" })).toBe(true);
    expect(valid({ token_id: "42", contact: "contact:alice" })).toBe(false);
    expect(valid({ collection: COLL, contact: "contact:alice" })).toBe(false);
    for (const token_id of [42, "#42", "042", "-1", "1e3", "4 2", ""]) expect(valid({ collection: COLL, token_id, contact: "contact:alice" }), String(token_id)).toBe(false);
    expect(valid({ collection: COLL, token_id: "42", contact: "contact:alice", amount: "1" })).toBe(false);     // no amount, no token
    expect(valid({ collection: COLL, token_id: "42", contact: "contact:alice", operator: BOB })).toBe(false);   // nothing approval-shaped
  });
});

describe("propose_nft_transfer: plan", () => {
  const P = (a: Partial<Args>) => plan({ collection: COLL, token_id: "42", ...a } as Args);
  it("-> one nft_transfer Intent with no amount and no token", () => {
    expect(P({ contact: "contact:alice", memo: " gift " })).toEqual({ call: { op: "submitIntent", skill: "propose_nft_transfer", intent: {
      action: "nft_transfer", to: "contact:alice", amount: null, token: null, memo: "gift", question: null, period_days: null, duration_days: null, collection: COLL, token_id: "42",
    } } });
    expect(P({ address: BOB, name: "Bob" })).toMatchObject({ call: { intent: { to: BOB }, claimedName: "Bob" } });
  });
  it("refuses what can never be valid", () => {
    expect(P({})).toMatchObject({ deny: { code: "RECIPIENT_REQUIRED" } });
    expect(P({ contact: "contact:alice", name: "x" })).toMatchObject({ deny: { code: "NAME_WITHOUT_ADDRESS" } });
    expect(P({ address: COLL })).toMatchObject({ deny: { code: "NFT_RECIPIENT_INVALID" } });
    expect(P({ contact: "contact:alice", collection: COLL.replace(/[a-f]/, (c) => c.toUpperCase()) })).toMatchObject({ deny: { code: "BAD_CHECKSUM" } });
    expect(P({ contact: "contact:alice", token_id: (2n ** 256n).toString() })).toMatchObject({ deny: { code: "NFT_INVALID" } });
  });
  it("present: the five-field proposal view, or a stable code", () => {
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1800000120", verdictKind: "CONFIRM" } }, {} as Args, ctx)).toMatchObject({ ok: true, result: { status: "waiting_for_user", verdict: "CONFIRM" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "NFT_NOT_OWNED" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "NFT_NOT_OWNED", hint: expect.stringMatching(/does not own/) } });
  });
});
