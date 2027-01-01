import { beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { checksumOk, plan, present, type Args } from "./index.ts";

const ALICE = "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const ALICE_CS = getAddress(ALICE);
const BAD_CS = ALICE_CS.replace(/[a-f]/, (c) => c.toUpperCase());   // one letter's case flipped
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, now: () => 1_800_000_000 };
const ID = "0x" + "ab".repeat(32);

let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("propose_transfer")!; });
const valid = (a: unknown) => skill.validate(a).ok;

describe("propose_transfer: argument schema (strict, no defaults, no coercion)", () => {
  it("accepts the documented shapes", () => {
    expect(valid({ amount: "10", token: "USDC", contact: "contact:alice" })).toBe(true);
    expect(valid({ amount: "0.05", token: "ETH", address: ALICE_CS, name: "Alice", memo: "rent" })).toBe(true);
  });
  it("token is required and must be exactly ETH or USDC", () => {
    expect(valid({ amount: "10", contact: "contact:alice" })).toBe(false);
    for (const token of ["usdc", "Usdc", "DAI", "", null, 1]) expect(valid({ amount: "10", token, contact: "contact:alice" }), String(token)).toBe(false);
  });
  it("amount is a plain decimal string: no numbers, signs, exponents, leading zeros, spaces or bare dots", () => {
    for (const amount of ["10", "0.5", "1.000001", "999999999999"]) expect(valid({ amount, token: "ETH", contact: "contact:alice" }), amount).toBe(true);
    for (const amount of [10, "-1", "+1", "1e3", "01", "1.", ".5", " 10", "10 ", "1,000", "0x10", "1000000000000", "NaN", ""]) expect(valid({ amount, token: "ETH", contact: "contact:alice" }), String(amount)).toBe(false);
  });
  it("unknown fields, malformed handles/addresses and oversized memo/name are rejected", () => {
    expect(valid({ amount: "1", token: "ETH", contact: "contact:alice", to: ALICE })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", contact: "alice" })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", contact: "contact:Alice" })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", address: "0x123" })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", address: "alice.eth" })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", address: ALICE, memo: "x".repeat(141) })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", address: ALICE, name: "x".repeat(41) })).toBe(false);
    expect(valid({ amount: "1", token: "ETH", address: ALICE, name: "" })).toBe(false);
  });
});

describe("propose_transfer: plan (recipient rules on the MCP side)", () => {
  const P = (a: Partial<Args>) => plan({ amount: "10", token: "USDC", ...a } as Args);
  it("contact handle -> Intent.to = handle, no claimed name", () => {
    expect(P({ contact: "contact:alice", memo: "  rent  " })).toEqual({ call: { op: "submitIntent", skill: "propose_transfer", intent: {
      action: "transfer", to: "contact:alice", amount: "10", token: "USDC", memo: "rent", question: null, period_days: null, duration_days: null,
    } } });
  });
  it("raw address (+ optional name) -> Intent.to = address, the name travels separately as a claim the orchestrator checks", () => {
    expect(P({ address: ALICE_CS, name: " Alice " })).toMatchObject({ call: { intent: { to: ALICE_CS, memo: null }, claimedName: "Alice" } });
    expect((P({ address: ALICE }) as any).call.claimedName).toBeUndefined();
  });
  it("exactly one recipient form; a name only with an address", () => {
    expect(P({})).toMatchObject({ deny: { code: "RECIPIENT_REQUIRED" } });
    expect(P({ contact: "contact:alice", address: ALICE })).toMatchObject({ deny: { code: "RECIPIENT_REQUIRED" } });
    expect(P({ contact: "contact:alice", name: "Alice" })).toMatchObject({ deny: { code: "NAME_WITHOUT_ADDRESS" } });
  });
  it("zero amounts, too many decimals for the token, the zero address and bad checksums are refused", () => {
    expect(P({ amount: "0", contact: "contact:alice" })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
    expect(P({ amount: "0.000", contact: "contact:alice" })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
    expect(P({ amount: "1.1234567", contact: "contact:alice" })).toMatchObject({ deny: { code: "AMOUNT_PRECISION" } });
    expect(plan({ amount: "1.123456789012345678", token: "ETH", contact: "contact:alice" })).toHaveProperty("call");
    expect(P({ address: "0x" + "0".repeat(40) })).toMatchObject({ deny: { code: "INVALID_ADDRESS" } });
    expect(BAD_CS).not.toBe(ALICE_CS); expect(checksumOk(BAD_CS)).toBe(false);
    expect(P({ address: BAD_CS })).toMatchObject({ deny: { code: "BAD_CHECKSUM" } });
    expect(P({ address: ALICE.toUpperCase().replace("0X", "0x") })).toHaveProperty("call");
  });
  it("control / invisible characters in name or memo are refused", () => {
    expect(P({ address: ALICE, name: "Ali​ce" })).toMatchObject({ deny: { code: "INVALID_NAME" } });
    expect(P({ address: ALICE, name: "Alice‮" })).toMatchObject({ deny: { code: "INVALID_NAME" } });
    expect(P({ contact: "contact:alice", memo: "line1\nline2" })).toMatchObject({ deny: { code: "INVALID_MEMO" } });
  });
});

describe("propose_transfer: present (only five fields; structured denials)", () => {
  it("pending approval -> exactly approvalId, status, approvalUrl, verdict, expiry", () => {
    const r = present({ turnId: "t", status: "pending_approval", verdict: { kind: "CONFIRM", rule: "NEW_OR_UNTRUSTED_RECIPIENT" }, approval: { approvalId: ID, expiry: "1800000120", verdictKind: "CONFIRM", confirm: "last4" } }, {} as Args, ctx);
    expect(r).toEqual({ ok: true, result: { approvalId: ID, status: "waiting_for_user", approvalUrl: `http://127.0.0.1:5174/#${ID}`, verdict: "CONFIRM", expiry: "2027-01-15T08:02:00.000Z" } });
  });
  it("denied / clarify -> the kernel or agent-channel rule as the code, with the fixed hint", () => {
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "RECIPIENT_MISMATCH" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "RECIPIENT_MISMATCH", hint: expect.stringMatching(/saved contact/) } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "NEW_RECIPIENT_CAP" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "NEW_RECIPIENT_CAP" } });
    expect(present({ status: "clarify", verdict: { kind: "CLARIFY", rule: "AMOUNT_MISSING" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "AMOUNT_MISSING" } });
    expect(present({ status: "secret_blocked" }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "SECRET_FILTER" } });
    expect(present({ status: "error" }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "ORCHESTRATOR_ERROR" } });
  });
  it("a pending answer without a valid approval fails closed", () => {
    expect(present({ status: "pending_approval", approval: { approvalId: "0x12", expiry: "1", verdictKind: "ALLOW" } }, {} as Args, ctx)).toMatchObject({ ok: false });
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1", verdictKind: "DENY" } }, {} as Args, ctx)).toMatchObject({ ok: false });
  });
});
