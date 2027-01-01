import { describe, expect, it } from "vitest";
import { statusFrom } from "../src/chat/tracker.ts";
import type { AuditLine } from "../src/lib/proto.ts";

const ID = `0x${"a".repeat(64)}`;
const line = (o: Partial<AuditLine>): AuditLine => ({ ts: "2026-11-23T00:00:00Z", task: "T2", approval_id: ID, model_proposed: null, verdict: null, user_authorised: null, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] }, ...o });

describe("cheque status from the audit log", () => {
  it("waits while nothing happened and it has not expired", () => {
    expect(statusFrom([], ID, 200, 100).state).toBe("waiting");
  });
  it("expires after the approval's expiry", () => {
    expect(statusFrom([], ID, 200, 200).state).toBe("expired");
  });
  it("is signed once a signed line exists, whatever came before (ids compared case-insensitively)", () => {
    const s = statusFrom([line({ approval_id: ID.toUpperCase().replace("0X", "0x"), signed: { tx_hash: "0x1234567890abcdef", to: "", data: "" } }), line({ user_authorised: { typed: "x" } })], ID, 200, 300);
    expect(s.state).toBe("paid");
    expect(s.detail).toContain("0x123456…cdef");
  });
  it("is voided by the user's rejection, refused by any other DENY", () => {
    expect(statusFrom([line({ verdict: { kind: "DENY", rule: "USER_REJECTED", reason: "user rejected" } })], ID, 200, 100).state).toBe("voided");
    expect(statusFrom([line({ verdict: { kind: "DENY", rule: "DAILY_CAP", reason: "over the daily limit" } })], ID, 200, 100)).toMatchObject({ state: "refused", tone: "stop" });
  });
  it("is signing once approved but not yet signed", () => {
    expect(statusFrom([line({ user_authorised: { typed: "x" } })], ID, 200, 100).state).toBe("approved");
  });
  it("ignores other approvals' lines", () => {
    expect(statusFrom([line({ approval_id: `0x${"b".repeat(64)}`, signed: { tx_hash: null, to: "", data: "" } })], ID, 200, 100).state).toBe("waiting");
  });
});
