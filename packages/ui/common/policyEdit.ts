import type { Policy, Token } from "./types.ts";
import { formatBase, parseHuman } from "./format.ts";

export type CapKind = "perTxCap" | "dailyCap" | "newRecipientCap";

export function capKey(rec: Record<string, string>, token: Token): string {
  return Object.keys(rec).find((k) => k.toLowerCase() === token.address.toLowerCase()) ?? token.address.toLowerCase();
}

/** Current cap in human units, or "" if unset. */
export function getCapHuman(p: Policy, kind: CapKind, token: Token): string {
  const v = p[kind][capKey(p[kind], token)];
  return v === undefined ? "" : formatBase(v, token.decimals);
}

/** Returns a new policy with the cap set (human units); empty string removes the cap entry. */
export function setCapHuman(p: Policy, kind: CapKind, token: Token, human: string): Policy {
  const rec = { ...p[kind] };
  const k = capKey(rec, token);
  if (human.trim() === "") delete rec[k]; else rec[k] = parseHuman(human, token.decimals).toString();
  return { ...p, [kind]: rec };
}

export function parseSelectors(s: string): `0x${string}`[] {
  const parts = s.split(/[\s,]+/).filter(Boolean);
  for (const x of parts) if (!/^0x[0-9a-fA-F]{8}$/.test(x)) throw new Error(`bad selector "${x}" (need 0x + 8 hex)`);
  return parts.map((x) => x.toLowerCase() as `0x${string}`);
}
