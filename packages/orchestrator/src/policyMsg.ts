// Policy-change message for MetaMask personal_sign (must equal the vault's policyChangeMessage) and a local
// widening check so the UI can tell the user a signature is needed.
import canonicalize from "canonicalize";
import type { Policy } from "../../shared/src/index.ts";

export type PolicyDoc = Omit<Policy, "book">;

export function policyChangeMessage(next: PolicyDoc): string { return "Quayline policy change\n" + canonicalize(next); }

const big = (s: string) => BigInt(s);
function caps(cur: Record<string, string>, next: Record<string, string>, w: string, out: string[]) {
  for (const [k, v] of Object.entries(cur)) {
    if (!(k in next)) out.push(`${w} removed for ${k}`);
    else if (big(next[k]!) > big(v)) out.push(`${w} raised for ${k}`);
  }
  for (const k of Object.keys(next)) if (!(k in cur)) out.push(`${w} added for ${k}`);   // V-047: a missing cap is 0 to the kernel
}

export function wideningReasons(cur: PolicyDoc, next: PolicyDoc): string[] {
  const r: string[] = [];
  for (const c of next.chainIds) if (!cur.chainIds.includes(c)) r.push(`chain ${c} added`);
  const ct = new Map(cur.tokens.map((t) => [t.address.toLowerCase(), t]));
  for (const t of next.tokens) { const o = ct.get(t.address.toLowerCase()); if (!o) r.push(`token ${t.symbol} added`); else if (o.decimals !== t.decimals || o.symbol !== t.symbol) r.push(`token ${t.symbol} changed`); }
  caps(cur.perTxCap, next.perTxCap, "perTxCap", r); caps(cur.dailyCap, next.dailyCap, "dailyCap", r); caps(cur.newRecipientCap, next.newRecipientCap, "newRecipientCap", r);
  if (big(next.maxFeeWei) > big(cur.maxFeeWei)) r.push("maxFeeWei raised");
  if (big(next.maxGas) > big(cur.maxGas)) r.push("maxGas raised");
  const cc = new Map(cur.contracts.map((c) => [c.address.toLowerCase(), new Set(c.selectors.map((s) => s.toLowerCase()))]));
  for (const c of next.contracts) { const o = cc.get(c.address.toLowerCase()); if (!o) r.push(`contract ${c.address} added`); else for (const s of c.selectors) if (!o.has(s.toLowerCase())) r.push(`selector ${s} added`); }
  if (next.lookalike.prefix > cur.lookalike.prefix || next.lookalike.suffix > cur.lookalike.suffix) r.push("lookalike loosened");
  if (next.approvalTtlSeconds > cur.approvalTtlSeconds) r.push("approvalTtlSeconds raised");
  if (big(next.grant.maxPeriodSeconds) > big(cur.grant.maxPeriodSeconds)) r.push("grant period raised");
  if (big(next.grant.maxExpirySeconds) > big(cur.grant.maxExpirySeconds)) r.push("grant expiry raised");
  if (next.siwe.maxValiditySeconds > cur.siwe.maxValiditySeconds) r.push("siwe validity raised");
  if ((next.maxSlippageBps ?? 50) > (cur.maxSlippageBps ?? 50)) r.push("maxSlippageBps raised");   // V-047
  return r;
}
