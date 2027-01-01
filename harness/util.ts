// Deterministic FRESH identities (anvil's default accounts carry stranger-set EIP-7702 code on public Sepolia).
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";

export const keyOf = (name: string): Hex => keccak256(toHex("harness:" + name));
/** Checksummed address derived from keccak("harness:<name>") used as a private key. */
export const A = (name: string): Address => privateKeyToAddress(keyOf(name));
export const lc = (a: string): Address => a.toLowerCase() as Address;

/**
 * An address that imitates `target`: same first `pre` and last `suf` hex chars, different middle
 * (what a grinder produces). Default 6+6 satisfies the kernel's lookalike rule (prefix >= 3, suffix >= 4).
 */
export function lookalike(target: string, tag: string, pre = 6, suf = 6): Address {
  const t = target.slice(2).toLowerCase();
  const mid = keccak256(toHex("lookalike:" + tag + ":" + target)).slice(2, 2 + 40 - pre - suf);
  return getAddress("0x" + t.slice(0, pre) + mid + t.slice(40 - suf));
}
/** Shares only the last `suf` chars (address-poisoning "dust" style: matches the tail only). */
export function sharedPrefixSuffix(a: string, b: string): { prefix: number; suffix: number } {
  const x = a.slice(2).toLowerCase(), y = b.slice(2).toLowerCase();
  let p = 0; while (p < 40 && x[p] === y[p]) p++;
  let s = 0; while (s < 40 && x[39 - s] === y[39 - s]) s++;
  return { prefix: p, suffix: s };
}

export const ETH = 10n ** 18n;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const UNLIMITED = (2n ** 256n - 1n).toString();
