import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

const ROW = {
  handle: "perm:alice-ab12", payee: { handle: "contact:alice", label: "Alice" }, token: "USDC", perPeriod: "10", periodDays: 7,
  usedThisPeriod: "4", remainingThisPeriod: "6", periodEnds: "2027-01-22T08:00:00.000Z", expires: "2027-02-14T08:00:00.000Z", status: "active",
  schedule: { amount: "1", everyDays: 1, nextPayment: "2027-01-16T08:00:00.000Z", lastPayment: "2027-01-15T08:00:00.000Z", status: "active" },
};

describe("list_permissions", () => {
  it("plan; handles, payee handle + label, usage, expiry, schedule; an address field is dropped", () => {
    expect(plan()).toEqual({ call: { op: "permissions" } });
    expect(present({ permissions: [{ ...ROW, payeeAddress: "0x" + "11".repeat(20), delegationJson: "{}" }] })).toEqual({ ok: true, result: { permissions: [ROW] } });
    expect(present({ permissions: [{ ...ROW, payee: null, status: "revoked" }] })).toMatchObject({ ok: true, result: { permissions: [{ payee: null, status: "revoked" }] } });
    expect(present({ permissions: [] })).toEqual({ ok: true, result: { permissions: [] } });
    expect(present({ permissions: [{ ...ROW, schedule: null }] })).toMatchObject({ ok: true, result: { permissions: [{ schedule: null }] } });
    expect(present({ permissions: [{ ...ROW, schedule: { ...ROW.schedule, nextPayment: null, status: "stopped", payee: "0x" + "11".repeat(20) } }] }))
      .toEqual({ ok: true, result: { permissions: [{ ...ROW, schedule: { ...ROW.schedule, nextPayment: null, status: "stopped" } }] } });   // extra fields dropped
  });
  it("anything malformed fails closed (an address as the payee handle, bad status, bad amount, unsafe label)", () => {
    for (const bad of [
      { payee: { handle: "0x" + "11".repeat(20), label: "x" } }, { payee: "0x" + "11".repeat(20) }, { status: "weird" }, { remainingThisPeriod: "-1" },
      { handle: "contact:alice" }, { schedule: { ...ROW.schedule, status: "paused" } }, { schedule: { ...ROW.schedule, amount: "-1" } }, { schedule: "daily" }, { schedule: undefined }, { expires: "tomorrow" }, { payee: { handle: "contact:a", label: "A‮" } },
    ]) expect(present({ permissions: [{ ...ROW, ...bad }] }), JSON.stringify(bad)).toMatchObject({ ok: false });
  });
});
