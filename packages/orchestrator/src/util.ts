import { createHash } from "node:crypto";
import { getAddress, parseUnits, formatUnits } from "viem";
import { isAddressLiteral, type Address, type Hex } from "../../shared/src/index.ts";

export const ADDR_RE = /0x[0-9a-fA-F]{40}/g;
/** An address literal not embedded in a longer hex run. */
export const ADDR_STANDALONE = /(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g;
export const AMOUNT_RE = /^[0-9]{1,12}(\.[0-9]{1,18})?$/;

export function lower(a: string): Address { return a.toLowerCase() as Address; }
export function checksum(a: string): string { return getAddress(a.toLowerCase()); }
export function shortAddr(a: string): string { const c = checksum(a); return `${c.slice(0, 6)}…${c.slice(-4)}`; }

/** Valid address literal: all-lower, all-upper (after 0x) or correct EIP-55 mixed case (the rule lives in shared/validators.ts). */
export function validAddressLiteral(a: string): boolean { return isAddressLiteral(a); }

export function sha256Hex(s: string): string { return createHash("sha256").update(s, "utf8").digest("hex"); }
export function memoHash(s: string): string { return "sha256:" + sha256Hex(s).slice(0, 16); }

export function toBaseUnits(amount: string, decimals: number): string { return parseUnits(amount, decimals).toString(); }
export function fromBaseUnits(v: string | bigint, decimals: number): string { return formatUnits(BigInt(v), decimals); }

export function nowSec(): number { return Math.floor(Date.now() / 1000); }
export function isHex(s: unknown): s is Hex { return typeof s === "string" && /^0x[0-9a-fA-F]*$/.test(s); }

export function slug(s: string, max = 32): string {
  const r = s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);
  return r || "x";
}

export function decEq(a: string, b: string): boolean {
  const norm = (x: string) => { const [i, f = ""] = x.trim().split("."); return (BigInt(i || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18))).toString(); };
  try { return norm(a) === norm(b); } catch { return false; }
}

/** Full contact id `contact:<slug>` (same convention as the vault's makeContactId; ASCII, slug <= 32 chars, optional suffix). */
export function contactId(label: string, suffix?: string): string {
  let sl = label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "x";
  if (suffix) sl = `${sl.slice(0, 27)}-${suffix}`;
  return `contact:${sl}`;
}

/** Port of kernel is_lookalike: different address, same first `prefix` and last `suffix` hex digits. */
export function isLookalike(a: string, b: string, prefix: number, suffix: number): boolean {
  a = a.toLowerCase(); b = b.toLowerCase();
  if (a === b || a.length !== 42 || b.length !== 42) return false;
  prefix = Math.min(prefix, 40); suffix = Math.min(suffix, 40);
  for (let i = 0; i < prefix; i++) if (a[2 + i] !== b[2 + i]) return false;
  for (let i = 0; i < suffix; i++) if (a[41 - i] !== b[41 - i]) return false;
  return true;
}
