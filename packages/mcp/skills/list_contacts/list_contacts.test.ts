import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

describe("list_contacts", () => {
  it("handles and labels only; an address field is dropped", () => {
    expect(plan()).toEqual({ call: { op: "contacts" } });
    expect(present({ contacts: [{ handle: "contact:alice", label: "Alice", trusted: true, address: "0x" + "1".repeat(40) }] }))
      .toEqual({ ok: true, result: { contacts: [{ handle: "contact:alice", label: "Alice", trusted: true }] } });
  });
  it("bad handles are refused", () => {
    expect(present({ contacts: [{ handle: "0x" + "1".repeat(40), label: "x", trusted: true }] })).toMatchObject({ ok: false });
  });
});
