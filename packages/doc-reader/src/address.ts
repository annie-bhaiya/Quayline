// Address syntax and EIP-55. Deliberately NOT viem's checksumAddress: that keeps an LRU cache of every
// address it has seen, i.e. document-derived state between calls. No auto-correction of any kind.
import { keccak_256 } from "@noble/hashes/sha3";

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export function toChecksum(addr: string): string {
  const hex = addr.slice(2).toLowerCase();
  const hash = keccak_256(new TextEncoder().encode(hex));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const nibble = (hash[i >> 1]! >> (i % 2 === 0 ? 4 : 0)) & 0x0f;
    const c = hex[i]!;
    out += nibble >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

export type AddressCheck = "checksummed" | "no-checksum" | "bad-checksum";

/** Caller has already matched ADDRESS_RE. All-lower or all-upper: no checksum. Mixed: must be EIP-55 exact. */
export function checkAddress(addr: string): AddressCheck {
  const body = addr.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return "no-checksum";
  return toChecksum(addr) === addr ? "checksummed" : "bad-checksum";
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Looks like an ENS / DNS-style name (alice.eth, pay.example.xyz). Used only to pick the refusal code. */
export function looksLikeName(s: string): boolean {
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z][A-Za-z0-9-]*$/.test(s);
}
