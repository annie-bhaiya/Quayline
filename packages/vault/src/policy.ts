import canonicalize from "canonicalize";
import { secp256k1 } from "@noble/curves/secp256k1";
import { hashMessage, hexToBytes, type Hex } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import type { Budget, Policy } from "@quayline/shared";
import { BUDGET_CATEGORY_RE, BUDGET_MAX_DAYS, budgetCategory, budgetMembers, dayStart } from "@quayline/shared";
import { tokenListError } from "../../shared/src/tokens.ts";   // V-047

export type PolicyDoc = Omit<Policy, "book">;

export function policyChangeMessage(next: PolicyDoc): string {
  return "Quayline policy change\n" + canonicalize(next);
}
export function ownerChangeMessage(newOwner: string): string {
  return "Quayline owner change\n" + newOwner.toLowerCase();
}
/** Signed by the account being switched TO (UI account switch): proves the person holds it, so the vault never gets an owner nobody can sign
 *  for. A different text from ownerChangeMessage, so one signature can never stand in for the other. */
export function accountClaimMessage(account: string): string {
  return "Quayline use this account\n" + account.toLowerCase();
}

/** Synchronous EIP-191 personal_sign recovery (same result as viem recoverMessageAddress). */
export function recoverSync(message: string, signature: Hex): string | null {
  try {
    const b = hexToBytes(signature);
    if (b.length !== 65) return null;
    let v = b[64]!;
    if (v >= 27) v -= 27;
    if (v !== 0 && v !== 1) return null;
    const sig = secp256k1.Signature.fromCompact(b.slice(0, 64)).addRecoveryBit(v);
    const pub = sig.recoverPublicKey(hexToBytes(hashMessage(message))).toHex(false);
    return publicKeyToAddress(`0x${pub}`).toLowerCase();
  } catch {
    return null;
  }
}

const big = (s: string) => BigInt(s);

function capsWidened(cur: Record<string, string>, next: Record<string, string>, what: string, out: string[]) {
  for (const [k, v] of Object.entries(cur)) {
    if (!(k in next)) out.push(`${what} removed for ${k}`);
    else if (big(next[k]!) > big(v)) out.push(`${what} raised for ${k}`);
  }
  // V-047: a missing cap is 0 to the kernel (every amount refused), so a cap that appears is a raise too
  for (const k of Object.keys(next)) if (!(k in cur)) out.push(`${what} added for ${k}`);
}

/** List every dimension in which `next` is looser than `cur`. Empty = narrowing or equal. */
export function wideningReasons(cur: PolicyDoc, next: PolicyDoc): string[] {
  const r: string[] = [];
  for (const c of next.chainIds) if (!cur.chainIds.includes(c)) r.push(`chain ${c} added`);
  const curTok = new Map(cur.tokens.map((t) => [t.address.toLowerCase(), t]));
  for (const t of next.tokens) {
    const o = curTok.get(t.address.toLowerCase());
    if (!o) r.push(`token ${t.symbol} added`);
    else if (o.decimals !== t.decimals || o.symbol !== t.symbol) r.push(`token ${t.symbol} metadata changed`);
  }
  capsWidened(cur.perTxCap, next.perTxCap, "perTxCap", r);
  capsWidened(cur.dailyCap, next.dailyCap, "dailyCap", r);
  capsWidened(cur.newRecipientCap, next.newRecipientCap, "newRecipientCap", r);
  if (big(next.maxFeeWei) > big(cur.maxFeeWei)) r.push("maxFeeWei raised");
  if (big(next.maxGas) > big(cur.maxGas)) r.push("maxGas raised");
  const curC = new Map(cur.contracts.map((c) => [c.address.toLowerCase(), new Set(c.selectors.map((s) => s.toLowerCase()))]));
  for (const c of next.contracts) {
    const o = curC.get(c.address.toLowerCase());
    if (!o) r.push(`contract ${c.address} added`);
    else for (const s of c.selectors) if (!o.has(s.toLowerCase())) r.push(`selector ${s} added on ${c.address}`);
  }
  // Larger prefix/suffix = fewer addresses flagged as lookalikes = looser.
  if (next.lookalike.prefix > cur.lookalike.prefix) r.push("lookalike prefix loosened");
  if (next.lookalike.suffix > cur.lookalike.suffix) r.push("lookalike suffix loosened");
  if (next.approvalTtlSeconds > cur.approvalTtlSeconds) r.push("approvalTtlSeconds raised");
  if (big(next.grant.maxPeriodSeconds) > big(cur.grant.maxPeriodSeconds)) r.push("grant.maxPeriodSeconds raised");
  if (big(next.grant.maxExpirySeconds) > big(cur.grant.maxExpirySeconds)) r.push("grant.maxExpirySeconds raised");
  if (next.siwe.maxValiditySeconds > cur.siwe.maxValiditySeconds) r.push("siwe.maxValiditySeconds raised");
  // V-047: more slippage = a worse minimum output accepted (absent = 50 bps)
  const bps = (p: PolicyDoc) => (p as { maxSlippageBps?: number }).maxSlippageBps ?? 50;
  if (bps(next) > bps(cur)) r.push("maxSlippageBps raised");
  // Budgets only ever tighten (CONFIRM, or DENY when hard), so adding one narrows. Loosening (V-029, V-042): removing a budget
  // or a member, another token or category, a higher amount, hard -> soft, a shorter rolling period, a fixed window that
  // starts later, or switching between rolling and fixed.
  const nb = new Map((next.budgets ?? []).map((b) => [b.id, b]));
  for (const b of cur.budgets ?? []) {
    const n = nb.get(b.id);
    if (!n) { r.push(`budget ${b.id} removed`); continue; }
    r.push(...budgetWidening(b, n));
  }
  return r;
}

/** Ways `n` covers less than `b` (same budget id). Empty = same or narrower. */
export function budgetWidening(b: Budget, n: Budget): string[] {
  const r: string[] = [];
  const nm = new Set(budgetMembers(n));
  for (const m of budgetMembers(b)) if (!nm.has(m)) r.push(`budget ${b.id} member ${m} removed`);
  if (n.token.toLowerCase() !== b.token.toLowerCase()) r.push(`budget ${b.id} retargeted`);
  if (budgetCategory(n) !== budgetCategory(b)) r.push(`budget ${b.id} category changed`);
  if (big(n.amount) > big(b.amount)) r.push(`budget ${b.id} raised`);
  if (b.hard && !n.hard) r.push(`budget ${b.id} no longer blocks`);
  const bf = !!(b.start && b.end), nf = !!(n.start && n.end);
  if (bf !== nf) r.push(`budget ${b.id} window changed`);
  else if (!bf) { if ((n.periodDays ?? 0) < (b.periodDays ?? 0)) r.push(`budget ${b.id} refills faster`); }
  else if (n.start !== b.start) r.push(`budget ${b.id} window moved`);
  else if (dayStart(n.end!) < dayStart(b.end!)) r.push(`budget ${b.id} window shortened`);
  return r;
}

const uint = /^(0|[1-9][0-9]*)$/;
const addr = /^0x[0-9a-f]{40}$/;
const sel = /^0x[0-9a-f]{8}$/;
const CONTACT_RE = /^contact:[a-z0-9_-]{1,32}$/;

/** Structural validation; returns an error string or null. */
export function validatePolicy(p: any): string | null {
  if (!p || typeof p !== "object") return "policy must be an object";
  if (!Array.isArray(p.chainIds) || !p.chainIds.every((c: unknown) => Number.isInteger(c) && (c as number) > 0)) return "bad chainIds";
  if (!Array.isArray(p.tokens) || !p.tokens.every((t: any) => addr.test(t?.address) && Number.isInteger(t?.decimals) && typeof t?.symbol === "string"))
    return "bad tokens (addresses must be lowercase)";
  const tokErr = tokenListError(p.tokens);   // V-047: distinct, well-formed names (a second "USDC" is refused)
  if (tokErr) return `bad tokens (${tokErr})`;
  if (p.maxSlippageBps !== undefined && (!Number.isInteger(p.maxSlippageBps) || p.maxSlippageBps < 0 || p.maxSlippageBps > 1000)) return "bad maxSlippageBps (0..1000)";
  for (const k of ["perTxCap", "dailyCap", "newRecipientCap"]) {
    const m = p[k];
    if (!m || typeof m !== "object") return `bad ${k}`;
    for (const [a, v] of Object.entries(m)) if (!addr.test(a) || typeof v !== "string" || !uint.test(v)) return `bad ${k}`;
  }
  if (typeof p.maxFeeWei !== "string" || !uint.test(p.maxFeeWei)) return "bad maxFeeWei";
  if (typeof p.maxGas !== "string" || !uint.test(p.maxGas)) return "bad maxGas";
  if (!Array.isArray(p.contracts) || !p.contracts.every((c: any) => addr.test(c?.address) && Array.isArray(c?.selectors) && c.selectors.every((s: string) => sel.test(s))))
    return "bad contracts";
  if (!p.lookalike || !Number.isInteger(p.lookalike.prefix) || !Number.isInteger(p.lookalike.suffix) || p.lookalike.prefix < 0 || p.lookalike.suffix < 0) return "bad lookalike";
  if (!Number.isInteger(p.approvalTtlSeconds) || p.approvalTtlSeconds < 0) return "bad approvalTtlSeconds";
  if (!p.grant || !uint.test(String(p.grant.maxPeriodSeconds)) || !uint.test(String(p.grant.maxExpirySeconds)) || typeof p.grant.maxPeriodSeconds !== "string" || typeof p.grant.maxExpirySeconds !== "string") return "bad grant";
  if (!p.siwe || !Number.isInteger(p.siwe.maxValiditySeconds) || p.siwe.maxValiditySeconds < 0) return "bad siwe";
  if ("book" in p) return "policy must not contain book";
  if (p.budgets !== undefined) {
    if (!Array.isArray(p.budgets) || p.budgets.length > 50) return "bad budgets";
    const ids = new Set<string>();
    for (const b of p.budgets) {
      if (!b || typeof b !== "object" || typeof b.id !== "string" || !/^[a-z0-9_-]{1,32}$/.test(b.id) || ids.has(b.id)) return "bad budgets (id)";
      ids.add(b.id);
      const legacy = "contact" in b;
      if (legacy === ("contacts" in b)) return "bad budgets (give contacts, or the legacy contact)";
      if (legacy && (typeof b.contact !== "string" || !CONTACT_RE.test(b.contact))) return "bad budgets (contact)";
      if (!legacy && (!Array.isArray(b.contacts) || b.contacts.length < 1 || b.contacts.length > 50 || !b.contacts.every((c: unknown) => typeof c === "string" && CONTACT_RE.test(c))
        || new Set(b.contacts).size !== b.contacts.length)) return "bad budgets (contacts: 1..50 distinct contact ids)";
      if (b.category !== undefined && (typeof b.category !== "string" || !BUDGET_CATEGORY_RE.test(b.category))) return "bad budgets (category: lowercase a-z 0-9 space _ -, 1..30)";
      if (typeof b.token !== "string" || !addr.test(b.token) || !p.tokens.some((t: any) => t.address === b.token)) return "bad budgets (token must be an allowlisted lowercase address)";
      if (typeof b.amount !== "string" || !uint.test(b.amount) || b.amount === "0") return "bad budgets (amount)";
      const fixed = "start" in b || "end" in b;
      if (fixed === ("periodDays" in b)) return "bad budgets (give periodDays, or start and end)";
      if (!fixed && (!Number.isInteger(b.periodDays) || b.periodDays < 1 || b.periodDays > BUDGET_MAX_DAYS)) return `bad budgets (periodDays 1..${BUDGET_MAX_DAYS})`;
      if (fixed) {
        const s0 = dayStart(String(b.start)), e0 = dayStart(String(b.end));
        if (typeof b.start !== "string" || typeof b.end !== "string" || !Number.isFinite(s0) || !Number.isFinite(e0) || e0 < s0 || (e0 - s0) / 86400 + 1 > BUDGET_MAX_DAYS)
          return `bad budgets (start/end: real YYYY-MM-DD dates, start <= end, at most ${BUDGET_MAX_DAYS} days)`;
      }
      if (b.hard !== undefined && typeof b.hard !== "boolean") return "bad budgets (hard)";
      if (b.label !== undefined && (typeof b.label !== "string" || b.label.length < 1 || b.label.length > 40 || /[\u0000-\u001f\u007f-\u009f]/.test(b.label))) return "bad budgets (label)";
      if ("address" in b || "addresses" in b) return "bad budgets (addresses are derived, not stored)";
      for (const k of Object.keys(b)) if (!["id", "contact", "contacts", "category", "token", "amount", "periodDays", "start", "end", "hard", "label"].includes(k)) return "bad budgets (unknown field)";
    }
  }
  return null;
}
