// ONE place for the format rules of every value that can end up in a payment: recipient address, amount, token, day counts, memo and
// the name a caller claims for an address. Pure and deterministic: no model, no network, no clock. The chat path, the agent path
// (orchestrator) and the MCP skills all call these instead of keeping their own copies, so a rule changed here changes everywhere.
// (packages/orchestrator/test/validators.agreement.test.ts proves the layers agree.)
//
// A validator takes an UNTRUSTED value and returns { ok: true, value } with the cleaned value, or { ok: false, code } with a stable
// reject code (the same codes the kernel, the orchestrator and the MCP denial table already use). It only says whether a value is
// WELL-FORMED. Whether it is the RIGHT value is for the kernel (caps, budgets), the simulation and the user's approval.
import { isAddress } from "viem";

export type Valid<T> = { ok: true; value: T } | { ok: false; code: string };
const good = <T>(value: T): Valid<T> => ({ ok: true, value });
const bad = (code: string): { ok: false; code: string } => ({ ok: false, code });

/** C0 / C1 control characters. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
/** Control, bidi and zero-width / invisible characters: never accepted in a name, memo or label by the early (MCP) layer. */
export const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f­͏؜᠎​-‏‪-‮⁠-⁯︀-️﻿]/;

// ---------------------------------------------------------------------------------------------- address
export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;

/** Is `a` a well-formed address literal: 0x + 40 hex, all-lower, all-upper (after 0x) or a correct EIP-55 mixed case? (The zero
 *  address IS a literal; validateAddress refuses it.) Used for text the user typed, where a zero address must still be recognised. */
export function isAddressLiteral(a: string): boolean {
  if (!ADDRESS_RE.test(a)) return false;
  const body = a.slice(2);
  return body === body.toLowerCase() || body === body.toUpperCase() || isAddress(a, { strict: true });
}

/** A recipient address a caller proposes: an address literal that is not the zero address.
 *  Codes: INVALID_ADDRESS (malformed or zero), BAD_CHECKSUM (mixed case that fails EIP-55). value = the literal unchanged. */
export function validateAddress(a: unknown): Valid<string> {
  if (typeof a !== "string" || !ADDRESS_RE.test(a) || ZERO_ADDRESS.test(a)) return bad("INVALID_ADDRESS");
  return isAddressLiteral(a) ? good(a) : bad("BAD_CHECKSUM");
}

// ---------------------------------------------------------------------------------------------- contact handle / permission handle
export const CONTACT_HANDLE_RE = /^contact:[a-z0-9_-]{1,32}$/;
export const PERMISSION_HANDLE_RE = /^perm:[a-z0-9_-]{1,40}$/;

// ---------------------------------------------------------------------------------------------- amount
/** Canonical decimal amount: no sign, no exponent, no leading zeros ("01" is refused), at most 12 integer and 18 fraction digits. */
export const AMOUNT_STRICT_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,18})?$/;

/** A positive amount in whole token units with no more decimals than the token has. Never rounded: too many decimals is a refusal.
 *  value = the amount unchanged. */
export function validateAmount(a: unknown, decimals: number): Valid<string> {
  if (typeof a !== "string" || !AMOUNT_STRICT_RE.test(a)) return bad("INVALID_AMOUNT");
  if (!/[1-9]/.test(a)) return bad("INVALID_AMOUNT");
  if ((a.split(".")[1]?.length ?? 0) > decimals) return bad("AMOUNT_PRECISION");
  return good(a);
}

// ---------------------------------------------------------------------------------------------- token
/** The token symbol must be one of `allowed` (exact, case-sensitive). */
export function validateToken(t: unknown, allowed: readonly string[]): Valid<string> {
  return typeof t === "string" && allowed.includes(t) ? good(t) : bad("TOKEN_NOT_ALLOWLISTED");
}

// ---------------------------------------------------------------------------------------------- day counts
export const MIN_DAYS = 1;
export const MAX_DAYS = 365;
/** period_days / duration_days: an integer 1..365. Nothing is defaulted; a missing value is the caller's SLOT_* question. */
export function validateDays(v: unknown, kind: "period" | "duration"): Valid<number> {
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_DAYS && v <= MAX_DAYS ? good(v) : bad(kind === "period" ? "SLOT_PERIOD" : "SLOT_DURATION");
}

// ---------------------------------------------------------------------------------------------- memo / name
export const MEMO_MAX = 140;
export const NAME_MAX = 40;

/** A note for the user's own records: at most 140 characters, no unsafe characters. Empty / whitespace-only -> null. */
export function validateMemo(m: unknown): Valid<string | null> {
  if (m === undefined || m === null) return good(null);
  if (typeof m !== "string") return bad("INVALID_MEMO");
  const s = m.trim();
  if (s.length > MEMO_MAX || UNSAFE_CHARS.test(s)) return bad("INVALID_MEMO");
  return good(s === "" ? null : s);
}

/** The name a caller claims for a raw address: 1-40 characters after trimming.
 *  strict (the early MCP layer) also refuses bidi / zero-width / invisible characters; the orchestrator is not strict because its
 *  provenance layer judges those (and look-alikes) with a richer rule, HOMOGLYPH. So strict accepts a SUBSET of what non-strict does. */
export function validateName(n: unknown, opts: { strict: boolean }): Valid<string> {
  if (typeof n !== "string") return bad("INVALID_NAME");
  const s = n.trim();
  if (!s || s.length > NAME_MAX || (opts.strict ? UNSAFE_CHARS : CONTROL_CHARS).test(s)) return bad("INVALID_NAME");
  return good(s);
}
