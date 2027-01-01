import { beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill, SkillContext } from "../../src/skill.ts";
import { plan, present, type Args } from "./index.ts";

const ALICE = "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const ALICE_CS = getAddress(ALICE);
const BAD_CS = ALICE_CS.replace(/[a-f]/, (c) => c.toUpperCase());
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, now: () => 1_800_000_000 };
const ID = "0x" + "ab".repeat(32);
const BASE = { amount: "10", token: "USDC", period_days: 7, duration_days: 30 };

let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("propose_permission")!; });
const valid = (a: unknown) => skill.validate(a).ok;

describe("propose_permission: argument schema (every term required, nothing defaulted, USDC or ETH)", () => {
  it("accepts the documented shapes", () => {
    expect(skill.manifest.kind).toBe("propose");
    expect(valid({ ...BASE, contact: "contact:alice" })).toBe(true);
    expect(valid({ ...BASE, address: ALICE_CS, name: "Alice" })).toBe(true);
  });
  it("amount, token, period_days and duration_days are each required", () => {
    for (const k of ["amount", "token", "period_days", "duration_days"]) {
      const a: Record<string, unknown> = { ...BASE, contact: "contact:alice" }; delete a[k];
      expect(valid(a), k).toBe(false);
    }
  });
  it("token is exactly ETH or USDC (V-022); terms are integers 1..365 (no strings, no fractions, no zero)", () => {
    for (const token of ["ETH", "USDC"]) expect(valid({ ...BASE, token, contact: "contact:alice" }), token).toBe(true);
    for (const token of ["eth", "usdc", "DAI", ""]) expect(valid({ ...BASE, token, contact: "contact:alice" }), token).toBe(false);
    for (const v of [0, 366, 7.5, "7", -1, null]) {
      expect(valid({ ...BASE, period_days: v, contact: "contact:alice" }), `period ${v}`).toBe(false);
      expect(valid({ ...BASE, duration_days: v, contact: "contact:alice" }), `duration ${v}`).toBe(false);
    }
  });
  it("unknown fields (an agent flag, a spender, a memo) are rejected", () => {
    expect(valid({ ...BASE, contact: "contact:alice", agentSpend: true })).toBe(false);
    expect(valid({ ...BASE, contact: "contact:alice", spender: ALICE })).toBe(false);
    expect(valid({ ...BASE, contact: "contact:alice", memo: "rent" })).toBe(false);
  });
});

describe("propose_permission: plan", () => {
  const P = (a: Partial<Args>) => plan({ ...BASE, ...a } as Args);
  it("contact -> grant_allowance Intent with every term, no claimed name", () => {
    expect(P({ contact: "contact:alice" })).toEqual({ call: { op: "submitIntent", skill: "propose_permission", intent: {
      action: "grant_allowance", to: "contact:alice", amount: "10", token: "USDC", memo: null, question: null, period_days: 7, duration_days: 30,
    } } });
  });
  it("raw address (+ optional name): the name travels as a claim the orchestrator checks (RECIPIENT_MISMATCH there)", () => {
    expect(P({ address: ALICE_CS, name: " Alice " })).toMatchObject({ call: { intent: { to: ALICE_CS }, claimedName: "Alice" } });
    expect((P({ address: ALICE }) as any).call.claimedName).toBeUndefined();
  });
  it("exactly one payee; zero / over-precise amounts, zero address, bad checksum, unsafe names refused", () => {
    expect(P({})).toMatchObject({ deny: { code: "RECIPIENT_REQUIRED" } });
    expect(P({ contact: "contact:alice", address: ALICE })).toMatchObject({ deny: { code: "RECIPIENT_REQUIRED" } });
    expect(P({ contact: "contact:alice", name: "Alice" })).toMatchObject({ deny: { code: "NAME_WITHOUT_ADDRESS" } });
    expect(P({ contact: "contact:alice", amount: "0.00" })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
    expect(P({ contact: "contact:alice", amount: "1.1234567" })).toMatchObject({ deny: { code: "AMOUNT_PRECISION" } });
    // ETH has 18 decimals: the precision limit follows the token
    expect(P({ contact: "contact:alice", token: "ETH", amount: "0.1234567" })).toMatchObject({ call: { intent: { action: "grant_allowance", token: "ETH", amount: "0.1234567" } } });
    expect(P({ contact: "contact:alice", token: "ETH", amount: "0.000000000000000001" })).toHaveProperty("call");
    expect(P({ address: "0x" + "0".repeat(40) })).toMatchObject({ deny: { code: "INVALID_ADDRESS" } });
    expect(P({ address: BAD_CS })).toMatchObject({ deny: { code: "BAD_CHECKSUM" } });
    expect(P({ address: ALICE, name: "Ali​ce" })).toMatchObject({ deny: { code: "INVALID_NAME" } });
  });
});

describe("propose_permission: present (exactly five fields)", () => {
  it("pending -> approvalId, status, approvalUrl, verdict, expiry; denials carry the rule code", () => {
    const r = present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1800000120", verdictKind: "CONFIRM", confirm: "amount" } }, {} as Args, ctx);
    expect(r).toEqual({ ok: true, result: { approvalId: ID, status: "waiting_for_user", approvalUrl: `http://127.0.0.1:5174/#${ID}`, verdict: "CONFIRM", expiry: "2027-01-15T08:02:00.000Z" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "RECIPIENT_MISMATCH" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "RECIPIENT_MISMATCH" } });
    expect(present({ status: "denied", verdict: { kind: "DENY", rule: "GRANT_PERIOD" } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code: "GRANT_PERIOD", hint: expect.stringMatching(/period/) } });
    expect(present({ status: "pending_approval", approval: { approvalId: ID, expiry: "1", verdictKind: "DENY" } }, {} as Args, ctx)).toMatchObject({ ok: false });
  });
});

describe("propose_permission: schedule (V-033): the agent PROPOSES automatic payments; the user approves them with the grant", () => {
  const P = (a: Partial<Args>) => plan({ ...BASE, contact: "contact:alice", ...a } as Args);
  const DAILY = { amount: "2", period_days: 1, duration_days: 30 };
  it("schema: amount + every_days required, starts_in_hours optional 0..720; nothing else (no payee, token or permission in a schedule)", () => {
    expect(valid({ ...BASE, ...DAILY, contact: "contact:alice", schedule: { amount: "2", every_days: 1 } })).toBe(true);
    expect(valid({ ...BASE, ...DAILY, contact: "contact:alice", schedule: { amount: "2", every_days: 1, starts_in_hours: 720 } })).toBe(true);
    for (const s of [{}, { amount: "2" }, { every_days: 1 }, { amount: 2, every_days: 1 }, { amount: "2", every_days: 0 }, { amount: "2", every_days: 1.5 }, { amount: "2", every_days: "1" },
      { amount: "2", every_days: 1, starts_in_hours: 721 }, { amount: "2", every_days: 1, starts_in_hours: -1 }, { amount: "2", every_days: 1, to: ALICE_CS },
      { amount: "2", every_days: 1, permission: "perm:x" }, { amount: "1e3", every_days: 1 }, "daily", null, []])
      expect(valid({ ...BASE, contact: "contact:alice", schedule: s }), JSON.stringify(s)).toBe(false);
  });
  it("'pay Alice 2 USDC per day for 30 days' -> one submitIntent carrying the grant and the schedule", () => {
    expect(P({ ...DAILY, schedule: { amount: "2", every_days: 1 } })).toEqual({ call: { op: "submitIntent", skill: "propose_permission", intent: {
      action: "grant_allowance", to: "contact:alice", amount: "2", token: "USDC", memo: null, question: null, period_days: 1, duration_days: 30,
    }, schedule: { amount: "2", every_days: 1 } } });
    expect(P({ ...DAILY, schedule: { amount: "2", every_days: 1, starts_in_hours: 24 } })).toMatchObject({ call: { schedule: { amount: "2", every_days: 1, starts_in_hours: 24 } } });
  });
  it("the schedule amount follows the same rules as any amount, with the token's precision", () => {
    expect(P({ schedule: { amount: "0", every_days: 7 } })).toMatchObject({ deny: { code: "INVALID_AMOUNT" } });
    expect(P({ schedule: { amount: "1.1234567", every_days: 7 } })).toMatchObject({ deny: { code: "AMOUNT_PRECISION" } });
    expect(P({ token: "ETH", amount: "0.05", schedule: { amount: "0.0123456789", every_days: 7 } })).toHaveProperty("call");
  });
  it("orchestrator refusals of a schedule come back as their codes with fixed hints", () => {
    for (const code of ["SCHEDULE_EXCEEDS_CAP", "SCHEDULE_PERIOD_MISMATCH", "SCHEDULE_INVALID", "SCHEDULE_LIMIT"])
      expect(present({ status: "denied", verdict: { kind: "DENY", rule: code } }, {} as Args, ctx)).toMatchObject({ ok: false, denial: { code, hint: expect.stringMatching(/\w/) } });
  });
});
