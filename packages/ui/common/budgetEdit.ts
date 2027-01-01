// Budget editing for the settings page (pure; the orchestrator re-validates everything and the kernel enforces it).
// A budget is a per-recipient allowance that refills: "Alice may receive at most 6 USDC in any rolling 30 days". Adding or lowering one
// only tightens the policy, so it needs no signature; raising or removing one widens it and needs the owner's MetaMask signature,
// exactly like a cap (policyFlow.ts decides that from the orchestrator's `widening` answer).
import { formatBase, parseHuman } from "./format.ts";
import type { Budget, ContactRow, Policy, Token } from "./types.ts";

export const BUDGET_MAX_DAYS = 30;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
export const BUDGET_LABEL_MAX = 40;

/** A fresh id from the contact handle ("contact:alice" -> "alice", "alice-2", ...). */
export function budgetId(existing: readonly Budget[], contact: string): string {
  const base = (contact.replace(/^contact:/, "").replace(/[^a-z0-9_-]/g, "").slice(0, 26) || "budget");
  const used = new Set(existing.map((b) => b.id));
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Validate the form fields and build the Budget. Throws an Error whose message is shown to the user. */
export function newBudget(p: Policy, f: { contact: string; token: Token | undefined; amountHuman: string; periodDays: string | number; label?: string }): Budget {
  if (!/^contact:[a-z0-9_-]{1,32}$/.test(f.contact)) throw new Error("Choose a saved contact");
  if (!f.token) throw new Error("Choose a token");
  const days = typeof f.periodDays === "number" ? f.periodDays : /^\d{1,2}$/.test(f.periodDays.trim()) ? Number(f.periodDays) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > BUDGET_MAX_DAYS) throw new Error(`Period must be a whole number of days from 1 to ${BUDGET_MAX_DAYS}`);
  let base: bigint;
  try { base = parseHuman(f.amountHuman, f.token.decimals); } catch (e) { throw new Error((e as Error).message); }
  if (base <= 0n) throw new Error("Amount must be greater than zero");
  const label = f.label?.trim() || undefined;
  if (label && (label.length > BUDGET_LABEL_MAX || /[\u0000-\u001f\u007f<>"'`]/.test(label))) throw new Error(`Label: at most ${BUDGET_LABEL_MAX} plain characters`);
  const token = f.token.address.toLowerCase() as Budget["token"];
  const existing = p.budgets ?? [];
  if (existing.some((b) => b.contact === f.contact && b.token.toLowerCase() === token && b.periodDays === days))
    throw new Error("A budget for this contact, token and period already exists; remove it first to change it");
  const id = budgetId(existing, f.contact);
  if (!ID_RE.test(id)) throw new Error("Could not make a budget id");
  return { id, contact: f.contact, token, amount: base.toString(), periodDays: days, ...(label ? { label } : {}) };
}

/** One line for the list: "Alice: 6 USDC per 30 days (groceries)". Unknown contact / token fall back to what is stored. */
export function describeBudget(b: Budget, tokens: readonly Token[], contacts: readonly ContactRow[]): string {
  const t = tokens.find((x) => x.address.toLowerCase() === b.token.toLowerCase());
  // V-042 budgets name several `contacts` and may have a fixed window (start..end) instead of periodDays.
  const ids = b.contacts ?? (b.contact ? [b.contact] : []);
  const who = ids.map((id) => contacts.find((x) => x.id === id)?.label ?? id).join(", ");
  const when = b.start && b.end ? `from ${b.start} to ${b.end}` : `per ${b.periodDays} day${b.periodDays === 1 ? "" : "s"}`;
  return `${who}: ${t ? `${formatBase(b.amount, t.decimals)} ${t.symbol}` : `${b.amount} base units of ${b.token}`} ${when}${b.hard ? ", blocks payments over it" : ""}${b.label ? ` (${b.label})` : ""}`;
}
