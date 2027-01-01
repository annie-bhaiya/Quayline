// Thin wallet-adapter seam for ongoing spending permissions (DECISIONS V-029). The policy vocabulary is ONE shape, an Allowance:
// "this recipient may receive this much of this token per refill period, until this time". Budgets (policy.budgets, enforced as a
// CONFIRM by the kernel) and Mode B grants (ERC-7715, enforced onchain by caveats) are both expressed in it, so a different Mode B
// backend can be plugged in later without touching the policy, the kernel or the agent tools.
//
// Only the MetaMask Smart Accounts Kit backend exists. The Safe entry below is a CAPABILITY DESCRIPTION ONLY (no code calls Safe):
// the facts come from SECONDARY sources (Zodiac Roles v2 wiki; Rhinestone Smart Sessions docs on ERC-7579 accounts) and were not
// checked against primary documentation or a deployment. Do not treat them as verified before integrating.
import type { Address, Budget, StandingPermission } from "../../shared/src/index.ts";
import { budgetWindow } from "../../shared/src/index.ts";

export interface Allowance {
  recipient: Address;
  token: Address;
  /** Base units per period. */
  amount: string;
  periodSeconds: number;
  /** Unix seconds; absent = no start / no expiry (budgets are open-ended). */
  startTs?: number;
  expiryTs?: number;
}

export interface BackendCapabilities {
  /** An allowance that refills every period. */
  periodicAllowance: boolean;
  /** The recipient is pinned by the permission itself, not only by the caller. */
  recipientPin: boolean;
  expiry: boolean;
  /** A limit on the NUMBER of spends per window (not only the value). */
  rateLimit: boolean;
  /** Violations are rejected onchain (as opposed to by an off-chain check). */
  onchainEnforced: boolean;
}

export interface AllowanceBackend {
  readonly id: "metamask-erc7715" | "safe-zodiac-roles-v2" | "safe-smart-sessions";
  readonly status: "implemented" | "described-only";
  readonly capabilities: BackendCapabilities;
  /** Can this backend express the allowance as-is? Never silently weakens it. */
  supports(a: Allowance): { ok: true } | { ok: false; reason: string };
}

/** What the repo runs today: erc20PeriodTransfer + AllowedCalldata (recipient pin) + Timestamp (V-002, V-015). USDC only (V-015). */
export const METAMASK_ERC7715: AllowanceBackend = {
  id: "metamask-erc7715", status: "implemented",
  capabilities: { periodicAllowance: true, recipientPin: true, expiry: true, rateLimit: false, onchainEnforced: true },
  supports: (a) => (a.expiryTs === undefined || a.startTs === undefined || a.expiryTs > a.startTs ? { ok: true } : { ok: false, reason: "expiry before start" }),
};

/** NOT IMPLEMENTED. Zodiac Roles v2 on a Safe: scoped permissions with allowances that refill, rate limits for non-owners (secondary source). */
export const SAFE_ZODIAC_ROLES_V2: AllowanceBackend = {
  id: "safe-zodiac-roles-v2", status: "described-only",
  capabilities: { periodicAllowance: true, recipientPin: true, expiry: false, rateLimit: true, onchainEnforced: true },
  supports: (a) => (a.expiryTs === undefined ? { ok: true } : { ok: false, reason: "expiry not described for this backend; would need a separate revoke job" }),
};

/** NOT IMPLEMENTED. Rhinestone Smart Sessions on an ERC-7579 account (e.g. Safe7579): spending-limit policies (secondary source). */
export const SAFE_SMART_SESSIONS: AllowanceBackend = {
  id: "safe-smart-sessions", status: "described-only",
  capabilities: { periodicAllowance: false, recipientPin: true, expiry: true, rateLimit: false, onchainEnforced: true },
  supports: (a) => ({ ok: false, reason: `a refilling allowance (${a.periodSeconds}s) is not described for spending-limit policies; only a total limit is` }),
};

/** A policy budget as an Allowance. The payee is the resolved address (`b.address`, or the only entry of `b.addresses`, set by the
 *  orchestrator). A category budget over SEVERAL payees (V-042) is one cap shared between them; an Allowance pins one recipient, so
 *  it is not expressible and this returns null rather than weakening it. A fixed window becomes startTs/expiryTs. */
export function budgetToAllowance(b: Budget): Allowance | null {
  const recipient = b.address ?? (b.addresses?.length === 1 ? b.addresses[0] : undefined);
  if (!recipient) return null;
  if (b.start && b.end) {
    const w = budgetWindow(b, 0);
    if (w.kind !== "fixed") return null;
    return { recipient, token: b.token, amount: b.amount, periodSeconds: w.until - w.since, startTs: w.since, expiryTs: w.until };
  }
  return { recipient, token: b.token, amount: b.amount, periodSeconds: (b.periodDays ?? 0) * 86400 };
}

/** An existing Mode B permission as an Allowance. */
export function permissionToAllowance(p: StandingPermission): Allowance {
  return { recipient: p.payee, token: p.token, amount: p.periodAmount, periodSeconds: p.periodSeconds, startTs: p.startTs, expiryTs: p.expiryTs };
}

/** Which backends could carry this allowance. Today the answer for anything real is [METAMASK_ERC7715]. */
export function backendsFor(a: Allowance, all: readonly AllowanceBackend[] = [METAMASK_ERC7715, SAFE_ZODIAC_ROLES_V2, SAFE_SMART_SESSIONS]): { backend: AllowanceBackend; result: ReturnType<AllowanceBackend["supports"]> }[] {
  return all.map((backend) => ({ backend, result: backend.supports(a) }));
}
