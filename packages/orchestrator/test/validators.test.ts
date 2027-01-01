// The shared validator registry (packages/shared/src/validators.ts), table-driven: every field, valid and invalid inputs, exact codes.
import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { isAddressLiteral, validateAddress, validateAmount, validateDays, validateMemo, validateName, validateToken } from "../../shared/src/index.ts";
import { validAddressLiteral } from "../src/util.ts";

const A = "0x5555555555555555555555555555555555555555";
const CS = getAddress("0xcd044f40dbb1599a6b997fdaff5cf44abfa8318f");   // EIP-55 mixed case
const flip = (a: string) => { const i = a.slice(2).search(/[a-fA-F]/) + 2; const c = a[i]!; return a.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + a.slice(i + 1); };

describe("validateAddress", () => {
  it("accepts all-lower, all-upper (after 0x) and a correct EIP-55 checksum; the value is returned unchanged", () => {
    for (const a of [A, CS, CS.toLowerCase(), "0x" + CS.slice(2).toUpperCase()]) expect(validateAddress(a)).toEqual({ ok: true, value: a });
  });
  it("a wrong checksum is BAD_CHECKSUM; malformed, wrong length, no 0x, non-hex, padding and the zero address are INVALID_ADDRESS", () => {
    expect(validateAddress(flip(CS))).toEqual({ ok: false, code: "BAD_CHECKSUM" });
    for (const a of ["", "0x", A.slice(0, -1), A + "5", A.slice(2), "0X" + A.slice(2), "0x" + "g".repeat(40), ` ${A}`, `${A}\n`, "0x" + "0".repeat(40), null, undefined, 5, {}, [A]])
      expect(validateAddress(a), String(a)).toEqual({ ok: false, code: "INVALID_ADDRESS" });
  });
  it("isAddressLiteral / validAddressLiteral (used for typed text) recognise the zero address as a literal; validateAddress refuses it", () => {
    const Z = "0x" + "0".repeat(40);
    expect(isAddressLiteral(Z)).toBe(true); expect(validAddressLiteral(Z)).toBe(true); expect(validateAddress(Z).ok).toBe(false);
    for (const a of [A, CS, flip(CS), "0x12", ""]) expect(validAddressLiteral(a)).toBe(isAddressLiteral(a));
  });
});

describe("validateAmount", () => {
  it("canonical positive decimals within the token's precision", () => {
    for (const a of ["1", "0.5", "10.123456", "0.000001", "999999999999", "1.100"]) expect(validateAmount(a, 6), a).toEqual({ ok: true, value: a });
    expect(validateAmount("0.000000000000000001", 18).ok).toBe(true);
  });
  it("too many decimals is AMOUNT_PRECISION, never rounded", () => {
    expect(validateAmount("1.1234567", 6)).toEqual({ ok: false, code: "AMOUNT_PRECISION" });
    expect(validateAmount("0.0000000000000000001", 18)).toEqual({ ok: false, code: "INVALID_AMOUNT" });   // > 18 fraction digits is not a valid amount at all
  });
  it("zero, signs, exponents, leading zeros, whitespace, separators, non-ASCII digits and non-strings are INVALID_AMOUNT", () => {
    for (const a of ["0", "0.0", "0.000000", "-1", "+1", "1e3", "1E3", "01", "00.5", " 1", "1 ", "1.", ".5", "1,5", "0x10", "", "NaN", "Infinity", "１", "1_000", "1234567890123", 1, null, undefined, {}])
      expect(validateAmount(a, 6), String(a)).toEqual({ ok: false, code: "INVALID_AMOUNT" });
  });
});

describe("validateToken / validateDays", () => {
  it("token: exact, case-sensitive membership", () => {
    expect(validateToken("USDC", ["ETH", "USDC"])).toEqual({ ok: true, value: "USDC" });
    for (const t of ["usdc", "DOGE", "", "USDC ", null, undefined, 1]) expect(validateToken(t, ["ETH", "USDC"]), String(t)).toEqual({ ok: false, code: "TOKEN_NOT_ALLOWLISTED" });
  });
  it("days: integers 1..365, never defaulted; the code names the slot", () => {
    for (const d of [1, 7, 30, 365]) expect(validateDays(d, "period")).toEqual({ ok: true, value: d });
    for (const d of [0, -1, 366, 1.5, NaN, Infinity, "7", null, undefined]) {
      expect(validateDays(d, "period"), String(d)).toEqual({ ok: false, code: "SLOT_PERIOD" });
      expect(validateDays(d, "duration"), String(d)).toEqual({ ok: false, code: "SLOT_DURATION" });
    }
  });
});

describe("validateMemo / validateName", () => {
  it("memo: absent or blank -> null; text is trimmed; at most 140 characters; no control, bidi or zero-width characters", () => {
    for (const m of [undefined, null, "", "   "]) expect(validateMemo(m)).toEqual({ ok: true, value: null });
    expect(validateMemo("  lunch ")).toEqual({ ok: true, value: "lunch" });
    expect(validateMemo("x".repeat(140)).ok).toBe(true);
    for (const m of ["x".repeat(141), "a\u0000b", "a\nb", "a‮b", "a​b", "a﻿b", 5, {}]) expect(validateMemo(m), JSON.stringify(m)).toEqual({ ok: false, code: "INVALID_MEMO" });
  });
  it("name: 1-40 characters after trimming; strict also refuses bidi / zero-width, non-strict leaves those to the provenance layer", () => {
    expect(validateName("  Dave ", { strict: true })).toEqual({ ok: true, value: "Dave" });
    expect(validateName("x".repeat(40), { strict: true }).ok).toBe(true);
    for (const n of ["", "   ", "x".repeat(41), "Da\nve", "Da\u0000ve", 5, null]) for (const strict of [true, false]) expect(validateName(n, { strict }), `${JSON.stringify(n)} strict=${strict}`).toEqual({ ok: false, code: "INVALID_NAME" });
    for (const n of ["Da​ve", "Da‮ve", "⁠Dave"]) {
      expect(validateName(n, { strict: true })).toEqual({ ok: false, code: "INVALID_NAME" });
      expect(validateName(n, { strict: false }).ok).toBe(true);   // layered: HOMOGLYPH decides later
    }
  });
});
