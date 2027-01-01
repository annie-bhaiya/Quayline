// Agent channel (MCP adapter, packages/mcp). An external agent's model replaces the planner LLM as the untrusted proposer:
// it hands us a typed Intent through POST /api/agent/intent. Everything after the planner runs unchanged (pipeline.ts
// agentIntent -> transfer: kernel build, simulation, kernel check, approval). This file holds the pure parts:
//   - provenance for the agent channel (tags assigned HERE by code when the data enters; never parsed from content),
//   - contact-name resolution for resolve_contact (handles, never addresses),
//   - the minimal read views returned to the agent (it may be cloud-hosted: no raw addresses, no free-text reasons).
import { budgetCategory, budgetMembers, budgetWindow, validateAddress, validateName, type AuditLine, type Budget, type Contact, type Policy, type Prov, type Schedule, type StandingPermission, type Token } from "../../shared/src/index.ts";
import { homoglyphReason, skeleton } from "./homoglyph.ts";
import type { Tagged } from "./provenance.ts";
import type { TurnResponse } from "./types.ts";
import { fromBaseUnits, lower, validAddressLiteral } from "./util.ts";

/** Intent actions an agent may propose. Adding one is a deliberate orchestrator change: a skill folder alone can never enable a
 *  new action. V-015 added the ongoing-permission pair: grant_allowance (propose_permission; the user grants it in the approval
 *  window through the Mode B flow) and revoke_allowance (revoke_permission; the user confirms the revoke there too). V-033: an agent
 *  never spends from a granted permission. It may attach a SCHEDULE to its grant proposal (amount, interval, first payment); the
 *  user approves those terms together with the grant, and the orchestrator's scheduler makes the payments. */
export const AGENT_ACTIONS: ReadonlySet<string> = new Set(["transfer", "grant_allowance", "revoke_allowance", "nft_transfer", "swap"]);   // V-046: nft_transfer (propose_nft_transfer); V-047: swap (propose_swap)
/** At most this many agent proposals wait in the approval window at once (an untrusted proposer must not be able to flood
 *  the user into approval fatigue). Further proposals are refused with AGENT_PENDING_LIMIT until the user decides or they expire. */
export const AGENT_MAX_PENDING = 5;


/** Label comparison form: NFKC, lower case, single spaces. */
export function normName(s: string): string { return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim(); }
const words = (s: string) => normName(s).split(" ").filter(Boolean);
const trusted = (c: Contact) => c.confirmed && c.prov !== "UNTRUSTED";

/** Contacts a name refers to: exact (normalised) label matches win; otherwise contacts whose label contains every word of the name. */
export function contactsNamed(name: string, contacts: Contact[]): { match: "exact" | "word"; hits: Contact[] } {
  const n = normName(name);
  const exact = contacts.filter((c) => normName(c.label) === n);
  if (exact.length || !n) return { match: "exact", hits: exact };
  const w = words(name);
  return { match: "word", hits: contacts.filter((c) => { const lw = words(c.label); return w.every((x) => lw.includes(x)); }) };
}

/** A name that is (or imitates) a saved contact name with look-alike / invisible / control characters. */
function lookalikeName(name: string, contacts: Contact[]): boolean {
  if (homoglyphReason(name)) return true;
  if (!/[^\x00-\x7f]/.test(name)) return false;
  const sk = skeleton(name), n = normName(name);
  return contacts.some((c) => normName(c.label) !== n && (skeleton(c.label) === sk || words(c.label).some((w) => skeleton(w) === sk)));
}

export type AgentRecipient =
  | { ok: true; entries: Tagged[]; prov: Prov; label?: string }
  | { ok: false; rule: string; reason: string };

/**
 * Step 4 for the agent channel. `to` is the Intent's `to` (contact:<id> or 0x address); `claimedName` is the name the agent
 * says belongs to a raw address. Rules (the agent is not under our control, so it never earns USER_TYPED):
 *   contact:<id>                       -> that contact (ADDRESS_BOOK if confirmed, else UNTRUSTED); unknown id -> UNKNOWN_CONTACT
 *   0x… + name of a saved contact      -> address must equal that contact's (ADDRESS_BOOK), else RECIPIENT_MISMATCH
 *   0x… otherwise (no name / unknown)  -> UNTRUSTED, no label (an agent-supplied name is never shown as a contact label)
 * The kernel then treats UNTRUSTED as a new recipient: NEW_RECIPIENT_CAP first, else CONFIRM with typed confirmation (LOOKALIKE before NEW_OR_UNTRUSTED_RECIPIENT).
 */
export function agentRecipient(to: string, claimedName: string | undefined, contacts: Contact[]): AgentRecipient {
  const deny = (rule: string, reason: string): AgentRecipient => ({ ok: false, rule, reason });
  if (to.startsWith("contact:")) {
    if (claimedName !== undefined) return deny("INTENT_INVALID", "a name may only accompany a raw address");
    const c = contacts.find((x) => x.id === to);
    if (!c) return deny("UNKNOWN_CONTACT", "no saved contact has this handle");
    const prov: Prov = trusted(c) ? "ADDRESS_BOOK" : "UNTRUSTED";
    return { ok: true, prov, label: c.label, entries: [{ address: lower(c.address), prov, label: c.label, source: c.id }] };
  }
  const va = validateAddress(to);
  if (!va.ok) return va.code === "BAD_CHECKSUM" ? deny("BAD_CHECKSUM", "the address fails its EIP-55 checksum") : deny("INTENT_INVALID", "recipient must be a contact handle or a 0x address");
  const a = lower(to);
  if (claimedName !== undefined) {
    if (lookalikeName(claimedName, contacts)) return deny("HOMOGLYPH", "the recipient name uses look-alike, invisible or control characters");
    const { hits } = contactsNamed(claimedName, contacts);
    if (hits.length) {
      const hit = hits.find((c) => lower(c.address) === a);
      if (!hit) return deny("RECIPIENT_MISMATCH", "the name is a saved contact but the address differs from the saved one");
      const prov: Prov = trusted(hit) ? "ADDRESS_BOOK" : "UNTRUSTED";
      return { ok: true, prov, label: hit.label, entries: [{ address: a, prov, label: hit.label, source: hit.id }] };
    }
  }
  return { ok: true, prov: "UNTRUSTED", entries: [{ address: a, prov: "UNTRUSTED", source: "agent" }] };
}

/**
 * Step 4 for a document-origin payment (V-018). The recipient address was READ FROM THE DOCUMENT by the local reader; the payee name
 * printed in it (if any) is passed as the claimed name, so agentRecipient's rules apply unchanged:
 *   printed name of a saved contact + that contact's address    -> ADDRESS_BOOK
 *   printed name of a saved contact + a DIFFERENT address       -> RECIPIENT_MISMATCH (the invoice-fraud case: "ACME" but not ACME's address)
 *   printed name with look-alike / invisible characters         -> HOMOGLYPH
 *   printed name that CONTAINS a saved contact's whole name + an address that is none of those contacts'  -> RECIPIENT_MISMATCH
 *                                                               ("ACME Corp Ltd" for the saved "ACME": a forger adds words to a name)
 * Otherwise the address is ADDRESS_BOOK only if it equals a saved, confirmed contact's address exactly (the user's own record says
 * who that is; as in the chat path, where a document address that byte-matches a contact resolves to the contact), else UNTRUSTED.
 * No new kernel tag: the kernel sees ADDRESS_BOOK or UNTRUSTED as for any other payment.
 */
export function documentRecipient(to: string, payeeName: string | null, contacts: Contact[]): AgentRecipient {
  const r = agentRecipient(to, payeeName ?? undefined, contacts);
  if (!r.ok || r.prov !== "UNTRUSTED" || r.label !== undefined) return r;
  const a = lower(to);
  const named = payeeName === null ? [] : contactsInName(payeeName, contacts);
  if (named.length && !named.some((c) => lower(c.address) === a))
    return { ok: false, rule: "RECIPIENT_MISMATCH", reason: "the payee name printed in the document contains a saved contact's name but the address is not that contact's" };
  const hit = findSavedContact(a, contacts);
  if (hit) return { ok: true, prov: "ADDRESS_BOOK", label: hit.label, entries: [{ address: a, prov: "ADDRESS_BOOK", label: hit.label, source: hit.id }] };
  return { ok: true, prov: "UNTRUSTED", entries: [{ address: a, prov: "UNTRUSTED", source: "document" }] };
}

/** Name words for the printed-payee check: letters / digits only, so "ACME," and "acme" compare equal. */
const nameWords = (s: string) => normName(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** Saved contacts whose whole label appears, as consecutive words, in a printed payee name ("ACME" in "ACME Corp Ltd", "Bob Lee" in
 *  "Mr Bob Lee"). A label must have a word of 3+ characters, so a two-letter label does not match every name that holds it. */
export function contactsInName(name: string, contacts: Contact[]): Contact[] {
  const n = nameWords(name);
  return contacts.filter((c) => {
    const l = nameWords(c.label);
    if (!l.length || !l.some((w) => w.length >= 3) || l.length > n.length) return false;
    for (let i = 0; i + l.length <= n.length; i++) if (l.every((w, j) => n[i + j] === w)) return true;
    return false;
  });
}

/** The saved, confirmed contact with exactly this address: one rule for provenance, the agent's `recipientKnown` and the approval window. */
export function findSavedContact(address: string, contacts: Contact[]): Contact | undefined {
  const a = lower(address);
  return contacts.find((c) => trusted(c) && lower(c.address) === a);
}

/** Saved, confirmed contact with exactly this address (get_document_status `recipientKnown`). */
export function isSavedContactAddress(address: string, contacts: Contact[]): boolean {
  return findSavedContact(address, contacts) !== undefined;
}

/** Validate the optional claimed name (string, 1-40 chars after trimming, no control characters). */
export function claimedNameOf(v: unknown): { ok: true; name?: string } | { ok: false } {
  if (v === undefined || v === null) return { ok: true };
  // not strict: invisible / look-alike characters are judged by the provenance layer (HOMOGLYPH), which has a richer rule
  const n = validateName(v, { strict: false });
  return n.ok ? { ok: true, name: n.value } : { ok: false };
}

// ---------------------------------------------------------------------------------------------- read views (minimal)

export interface ContactHandle { handle: string; label: string; trusted: boolean }
export function contactHandles(contacts: Contact[]): ContactHandle[] {
  return contacts.map((c) => ({ handle: c.id, label: c.label, trusted: trusted(c) }));
}

export type ResolveName =
  | { status: "found"; handle: string; label: string; trusted: boolean; match: "exact" | "word" }
  | { status: "ambiguous"; candidates: ContactHandle[] }
  | { status: "not_found" }
  | { status: "refused"; code: "HOMOGLYPH" };

/** resolve_contact: one handle, or ALL candidates when more than one contact matches (never picks one). */
export function resolveContactName(name: string, contacts: Contact[]): ResolveName {
  if (lookalikeName(name, contacts)) return { status: "refused", code: "HOMOGLYPH" };
  if (!normName(name)) return { status: "not_found" };
  const { match, hits } = contactsNamed(name, contacts);
  if (hits.length === 1) { const c = hits[0]!; return { status: "found", handle: c.id, label: c.label, trusted: trusted(c), match }; }
  if (hits.length > 1) return { status: "ambiguous", candidates: contactHandles(hits) };
  return { status: "not_found" };
}

export interface LimitsView {
  chainIds: number[]; approvalTtlSeconds: number;
  tokens: { symbol: string; perTx: string; daily: string; newRecipient: string; spentToday: string; reservedToday: string; remainingToday: string }[];
}
/** `reserved` (V-028): proposed or approved payments not yet in the ledger; they count against the daily cap like spent ones. */
export function limitsView(policy: Omit<Policy, "book">, spentToday: Record<string, string>, reserved: Record<string, string> = {}): LimitsView {
  const get = (m: Record<string, string>, a: string) => m[a.toLowerCase()] ?? m[a] ?? "0";
  return {
    chainIds: [...policy.chainIds], approvalTtlSeconds: policy.approvalTtlSeconds,
    tokens: policy.tokens.map((t) => {
      const daily = BigInt(get(policy.dailyCap, t.address)), spent = BigInt(get(spentToday, t.address)), held = BigInt(get(reserved, t.address));
      const h = (v: bigint | string) => fromBaseUnits(v, t.decimals);
      return {
        symbol: t.symbol, perTx: h(get(policy.perTxCap, t.address)), daily: h(daily), newRecipient: h(get(policy.newRecipientCap, t.address)),
        spentToday: h(spent), reservedToday: h(held), remainingToday: h(daily > spent + held ? daily - spent - held : 0n),
      };
    }),
  };
}

export interface BudgetView {
  id: string; label: string | null; category: string;
  /** Member payees as contact handles + labels (payee null when the contact is gone). Never addresses. */
  members: { contact: string; payee: string | null }[];
  /** Legacy single-payee fields (first member), kept for older clients. */
  contact: string; payee: string | null;
  token: string; limit: string; used: string; remaining: string;
  window: { kind: "rolling"; period_days: number } | { kind: "fixed"; start: string; end: string; state: "not_started" | "active" | "ended" };
  /** Rolling budgets only (legacy field). */
  period_days: number | null;
  hard: boolean; active: boolean;
}
/** Budgets (policy.budgets, per payee or per category) with the current window's usage, in human units. */
export function budgetViews(budgets: Budget[], tokens: Token[], contacts: Contact[], used: Record<string, string>, now: number): BudgetView[] {
  return budgets.flatMap((b) => {
    const t = tokens.find((x) => x.address.toLowerCase() === b.token.toLowerCase()); if (!t) return [];
    const u = BigInt(used[b.id] ?? "0"), lim = BigInt(b.amount), h = (v: bigint) => fromBaseUnits(v.toString(), t.decimals);
    const members = budgetMembers(b).map((id) => ({ contact: id, payee: contacts.find((x) => x.id === id)?.label ?? null }));
    const w = budgetWindow(b, now);
    return [{
      id: b.id, label: b.label ?? null, category: budgetCategory(b), members, contact: members[0]?.contact ?? "", payee: members[0]?.payee ?? null,
      token: t.symbol, limit: h(lim), used: h(u), remaining: h(lim > u ? lim - u : 0n),
      window: w.kind === "rolling" ? { kind: "rolling" as const, period_days: w.periodDays } : { kind: "fixed" as const, start: w.start, end: w.end, state: w.state },
      period_days: w.kind === "rolling" ? w.periodDays : null, hard: b.hard === true, active: w.active,
    }];
  });
}

export interface ActivityEntry { ts: string; task: string; event: "signed" | "approved" | "proposed" | "denied" | "other"; verdict: { kind: string; rule: string } | null; approvalId: string | null; txHash: string | null }
/** Audit lines without addresses, amounts, labels or reasons. */
export function activityView(lines: AuditLine[]): ActivityEntry[] {
  return lines.map((l) => ({
    ts: l.ts, task: l.task,
    event: l.signed ? "signed" : l.user_authorised ? "approved" : l.verdict?.kind === "DENY" || l.verdict?.kind === "SECRET_BLOCKED" ? "denied" : l.approval_id ? "proposed" : "other",
    verdict: l.verdict ? { kind: l.verdict.kind, rule: l.verdict.rule } : null,
    approvalId: l.approval_id, txHash: l.signed?.tx_hash ?? null,
  }));
}

export interface AgentTurnView {
  turnId: string; status: TurnResponse["status"];
  verdict?: { kind: string; rule: string };
  approval?: { approvalId: string; expiry: string; verdictKind: string; confirm: string };
}
/** What POST /api/agent/intent returns: no decoded tx, no addresses, no labels, no free-text reasons (the MCP side maps rule -> fixed hint). */
export function agentTurnView(r: TurnResponse): AgentTurnView {
  return {
    turnId: r.turnId, status: r.status,
    ...(r.verdict ? { verdict: { kind: r.verdict.kind, rule: r.verdict.rule } } : {}),
    ...(r.approval ? { approval: { approvalId: r.approval.approvalId, expiry: r.approval.expiry, verdictKind: r.approval.verdict.kind, confirm: r.approval.confirm.type } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------- ongoing permissions (V-015)

/** The period of `p` that contains `now` (ERC20PeriodTransferEnforcer: periods start at startTs, each periodSeconds long). */
export function periodWindow(p: Pick<StandingPermission, "startTs" | "periodSeconds">, now: number): { start: number; end: number } {
  const k = p.periodSeconds > 0 && now >= p.startTs ? Math.floor((now - p.startTs) / p.periodSeconds) : 0;
  const start = p.startTs + k * p.periodSeconds;
  return { start, end: start + p.periodSeconds };
}

/** Number of periods that overlap [start, expiry): each may be spent up to the cap once, so worst case = periods x cap. */
export function grantPeriods(periodSeconds: number, startTs: number, expiryTs: number): number {
  if (periodSeconds <= 0 || expiryTs <= startTs) return 0;
  return Math.ceil((expiryTs - startTs) / periodSeconds);
}

export type PermissionStatus = "active" | "expired" | "revoked" | "revoking";
export interface AgentPermissionView {
  /** perm:<id>, the handle revoke_permission takes */
  handle: string;
  /** the saved contact whose address is the pinned payee (never the address); null = the payee is not a saved contact */
  payee: { handle: string; label: string } | null;
  token: string; perPeriod: string; periodDays: number;
  usedThisPeriod: string; remainingThisPeriod: string; periodEnds: string;
  expires: string; status: PermissionStatus;
  /** V-033: the automatic payments the user approved with this permission (paid by the orchestrator's scheduler); null = none. */
  schedule: AgentScheduleView | null;
}
export interface AgentScheduleView { amount: string; everyDays: number; nextPayment: string | null; lastPayment: string | null; status: "active" | "stopped" }
const iso = (ts: number) => new Date(ts * 1000).toISOString();
/** list_permissions: one entry, no addresses. `used` = base units spent from THIS permission in the current period. */
export function permissionView(p: StandingPermission, o: { contacts: Contact[]; token: { symbol: string; decimals: number }; used: bigint; now: number; revoking: boolean; schedule?: Schedule }): AgentPermissionView {
  const c = o.contacts.find((x) => lower(x.address) === lower(p.payee));
  const cap = BigInt(p.periodAmount);
  const w = periodWindow(p, o.now);
  const h = (v: bigint) => fromBaseUnits(v, o.token.decimals);
  const status: PermissionStatus = p.revoked ? "revoked" : o.revoking ? "revoking" : o.now >= p.expiryTs ? "expired" : "active";
  return {
    handle: p.id, payee: c ? { handle: c.id, label: c.label } : null,
    token: o.token.symbol, perPeriod: h(cap), periodDays: Math.round(p.periodSeconds / 86400 * 1000) / 1000,
    usedThisPeriod: h(o.used), remainingThisPeriod: h(status === "active" && cap > o.used ? cap - o.used : 0n), periodEnds: iso(Math.min(w.end, p.expiryTs)),
    expires: iso(p.expiryTs), status,
    schedule: o.schedule ? {
      amount: h(BigInt(o.schedule.amount)), everyDays: Math.round(o.schedule.intervalSeconds / 86400 * 1000) / 1000,
      nextPayment: o.schedule.enabled && status === "active" ? iso(o.schedule.nextDue) : null, lastPayment: o.schedule.lastRun === null ? null : iso(o.schedule.lastRun),
      status: o.schedule.enabled && status === "active" ? "active" : "stopped",
    } : null,
  };
}
