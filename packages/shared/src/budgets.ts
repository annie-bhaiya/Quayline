// V-042 category budgets: pure helpers shared by the vault (validation, retention), the orchestrator (usage, kernel policy) and the UI.
import type { Budget } from "./types.ts";

export const DAY_SECONDS = 86400;
/** Longest rolling period and longest fixed window, in days. The spend ledger keeps rows this far back when a budget needs them. */
export const BUDGET_MAX_DAYS = 366;
export const BUDGET_CATEGORY_RE = /^[a-z0-9 _-]{1,30}$/;
/** A category as the user typed it -> the stored form (lower case, single spaces), or null when it is not a valid category name. */
export function normalizeCategory(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const c = raw.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  return BUDGET_CATEGORY_RE.test(c) ? c : null;
}
/** The word two category names are compared by: "grocery", "Groceries" and "groceries" are one category; so are "coffee" and "coffees".
 *  Only a plural ending is dropped: never from a short word ("gas", "pies" -> "pie") or after s / u / i ("glass", "bus", "tennis"), so
 *  those keep their own key instead of turning into a different word. */
export function categoryKey(x: string): string {
  const c = x.trim().toLowerCase().replace(/\s+/g, " ");
  if (/[a-z]{3}ies$/.test(c)) return c.slice(0, -3) + "y";
  return /[a-z]{2}[^siu\s]s$/.test(c) ? c.slice(0, -1) : c;
}
export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Member contact ids of a budget (legacy budgets name one `contact`). */
export function budgetMembers(b: Pick<Budget, "contacts" | "contact">): string[] {
  if (Array.isArray(b.contacts)) return b.contacts;
  return b.contact ? [b.contact] : [];
}

/** The category a budget counts manual expenses under (legacy budgets: the contact's id slug). */
export function budgetCategory(b: Pick<Budget, "category" | "contact" | "contacts" | "id">): string {
  if (b.category) return b.category;
  const m = budgetMembers(b)[0];
  return m ? m.slice("contact:".length) : b.id;
}

/** Day string (UTC) -> unix seconds at 00:00 UTC. NaN if not a real date. */
export function dayStart(day: string): number {
  if (!DAY_RE.test(day)) return NaN;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day ? t / 1000 : NaN;
}
export function dayOf(ts: number): string { return new Date(ts * 1000).toISOString().slice(0, 10); }

export type BudgetWindow =
  | { kind: "rolling"; active: true; since: number; periodDays: number }
  | { kind: "fixed"; active: boolean; since: number; until: number; start: string; end: string; state: "not_started" | "active" | "ended" };

/** The time window a budget counts over at `now`. Rolling: the last periodDays days. Fixed: start 00:00 UTC to the end of `end`. */
export function budgetWindow(b: Pick<Budget, "periodDays" | "start" | "end">, now: number): BudgetWindow {
  if (b.start && b.end) {
    const since = dayStart(b.start), until = dayStart(b.end) + DAY_SECONDS;
    const state = now < since ? "not_started" : now >= until ? "ended" : "active";
    return { kind: "fixed", active: state === "active", since, until, start: b.start, end: b.end, state };
  }
  const d = b.periodDays ?? 0;
  return { kind: "rolling", active: true, since: now - d * DAY_SECONDS, periodDays: d };
}

/** Earliest unix time any of these budgets still needs ledger rows from (for retention). Fixed windows that ended are ignored. */
export function budgetsKeepSince(budgets: Budget[] | undefined, now: number): number | null {
  let keep: number | null = null;
  for (const b of budgets ?? []) {
    const w = budgetWindow(b, now);
    if (w.kind === "fixed" && w.state === "ended") continue;
    const s = Math.max(w.since, now - BUDGET_MAX_DAYS * DAY_SECONDS);
    if (Number.isFinite(s) && (keep === null || s < keep)) keep = s;
  }
  return keep;
}
