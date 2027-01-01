import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

const id = "0x" + "ab".repeat(32), h = "0x" + "cd".repeat(32);
describe("get_approval_status", () => {
  it("maps orchestrator states; tx hash only once mined", () => {
    expect(plan({ approvalId: id })).toEqual({ call: { op: "approvalStatus", approvalId: id } });
    expect(present({ approvalId: id, state: "pending", expiry: "1800000120", txHash: h }, { approvalId: id })).toEqual({ ok: true, result: { approvalId: id, status: "pending", expiry: "2027-01-15T08:02:00.000Z" } });
    expect(present({ approvalId: id, state: "signed", expiry: "1800000120", txHash: h }, { approvalId: id })).toMatchObject({ ok: true, result: { status: "mined", txHash: h } });
  });
  it("a granted ongoing permission -> granted + its handle (V-015)", () => {
    expect(present({ approvalId: id, state: "signed", kind: "grant", expiry: "1800000120", permission: "perm:alice-ab12" }, { approvalId: id }))
      .toEqual({ ok: true, result: { approvalId: id, status: "granted", expiry: "2027-01-15T08:02:00.000Z", permission: "perm:alice-ab12" } });
    expect(present({ approvalId: id, state: "signed", kind: "grant", expiry: "1", permission: "0x" + "11".repeat(20) }, { approvalId: id })).toMatchObject({ ok: false });
    expect(present({ approvalId: id, state: "approved", kind: "grant", expiry: "1800000120" }, { approvalId: id })).toMatchObject({ ok: true, result: { status: "approved" } });
  });
  it("unknown state or another id is refused", () => {
    expect(present({ approvalId: id, state: "weird", expiry: "1" }, { approvalId: id })).toMatchObject({ ok: false });
    expect(present({ approvalId: h, state: "pending", expiry: "1" }, { approvalId: id })).toMatchObject({ ok: false });
  });
});
