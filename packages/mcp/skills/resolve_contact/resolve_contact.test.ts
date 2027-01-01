import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

describe("resolve_contact", () => {
  it("trims; invisible / control characters are refused before any lookup", () => {
    expect(plan({ name: "  Alice " })).toEqual({ call: { op: "resolveContact", name: "Alice" } });
    expect(plan({ name: "Ali​ce" })).toMatchObject({ deny: { code: "INVALID_NAME" } });
    expect(plan({ name: "   " })).toMatchObject({ deny: { code: "INVALID_NAME" } });
  });
  it("found / ambiguous (all candidates, no pick) / not_found / refused", () => {
    expect(present({ status: "found", handle: "contact:alice", label: "Alice", trusted: true, match: "exact" }))
      .toEqual({ ok: true, result: { status: "found", handle: "contact:alice", label: "Alice", trusted: true, match: "exact" } });
    const amb = present({ status: "ambiguous", candidates: [{ handle: "contact:bob-kumar", label: "Bob Kumar", trusted: true }, { handle: "contact:bob-lee", label: "Bob Lee", trusted: true }] });
    expect(amb).toMatchObject({ ok: true, result: { status: "ambiguous", candidates: [{ handle: "contact:bob-kumar" }, { handle: "contact:bob-lee" }] } });
    expect((amb as any).result.handle).toBeUndefined();
    expect(present({ status: "not_found" })).toMatchObject({ ok: true, result: { status: "not_found" } });
    expect(present({ status: "refused", code: "HOMOGLYPH" })).toMatchObject({ ok: false, denial: { code: "HOMOGLYPH" } });
  });
  it("an 'ambiguous' answer with fewer than two candidates, or a malformed handle, fails closed", () => {
    expect(present({ status: "ambiguous", candidates: [{ handle: "contact:bob-lee", label: "Bob Lee" }] })).toMatchObject({ ok: false });
    expect(present({ status: "found", handle: "0x" + "1".repeat(40), label: "Alice" })).toMatchObject({ ok: false });
  });
});
