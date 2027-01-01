// V-042 category budgets in this UI: the form logic for the Limits page, the used / limit meter, and the two user-channel calls
// (GET /api/budgets, POST /api/expenses). Pure where it can be; the orchestrator re-validates everything and the kernel enforces it.
// Which payees count against a budget is the user's choice here, never the model's.
import { BUDGET_CATEGORY_RE, BUDGET_MAX_DAYS, dayStart } from "../../../shared/src/budgets.ts";
import { el } from "./dom.ts";
import { ORCH, TOKEN_HEADER, formatBase, parseHuman, type ContactRow, type Policy, type Token } from "./proto.ts";

export type Budget = NonNullable<Policy["budgets"]>[number];
export const BUDGET_LABEL_MAX = 40;

/** GET /api/budgets (orchestrator BudgetView, human units). */
export interface BudgetRow {
  id: string; label: string | null; category: string;
  members: { contact: string; payee: string | null }[];
  token: string; limit: string; used: string; remaining: string;
  window: { kind: "rolling"; period_days: number } | { kind: "fixed"; start: string; end: string; state: "not_started" | "active" | "ended" };
  hard: boolean; active: boolean;
}
/** ApprovalView.budgets (orchestrator BudgetImpactView). */
export interface BudgetImpact {
  id: string; label: string | null; category: string; token: string; limit: string; used: string; after: string; hard: boolean; over: boolean;
  window: { kind: "rolling"; periodDays: number } | { kind: "fixed"; start: string; end: string };
}
/** ChatResponse.expense (orchestrator ExpenseProposalView). */
export interface ExpenseProposal {
  amount: string; token: "ETH" | "USDC"; day: string; note: string | null; categories: string[]; suggested: string | null;
  budgets: { id: string; label: string | null; category: string; limit: string; used: string; hard: boolean; active: boolean }[];
}

export interface BudgetForm {
  label: string; category?: string; members: string[]; token: Token | undefined; amountHuman: string;
  window: { kind: "rolling"; days: string | number } | { kind: "fixed"; start: string; end: string };
  hard: boolean;
}

/** "Weekend food" -> "weekend food" (what manual expenses are filed under). */
export function categoryOf(label: string): string {
  return label.normalize("NFKC").toLowerCase().replace(/[^a-z0-9 _-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 30);
}
function idFor(existing: readonly Budget[], category: string): string {
  const base = category.replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").slice(0, 26) || "budget";
  const used = new Set(existing.map((b) => b.id));
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** Validate the form and build the stored Budget. Throws an Error whose message is shown to the user. */
export function newCategoryBudget(p: Policy, f: BudgetForm): Budget {
  const label = f.label.trim();
  if (!label) throw new Error("Give the budget a name, for example Groceries");
  if (label.length > BUDGET_LABEL_MAX || /[\u0000-\u001f\u007f<>"'`]/.test(label)) throw new Error(`Name: at most ${BUDGET_LABEL_MAX} plain characters`);
  const category = (f.category?.trim() ? categoryOf(f.category) : categoryOf(label));
  if (!BUDGET_CATEGORY_RE.test(category)) throw new Error("Use letters or digits in the name");
  const existing = p.budgets ?? [];
  if (existing.some((b) => (b.category ?? "") === category && b.token.toLowerCase() === f.token?.address.toLowerCase()))
    throw new Error(`There is already a ${category} budget in this token; remove it first to change it`);
  const members = [...new Set(f.members)];
  if (!members.length) throw new Error("Choose at least one payee for this budget");
  if (members.length > 50) throw new Error("At most 50 payees per budget");
  if (!members.every((m) => /^contact:[a-z0-9_-]{1,32}$/.test(m))) throw new Error("Choose saved contacts only");
  if (!f.token) throw new Error("Choose a token");
  let base: bigint;
  try { base = parseHuman(f.amountHuman, f.token.decimals); } catch (e) { throw new Error((e as Error).message); }
  if (base <= 0n) throw new Error("Amount must be greater than zero");
  let win: Pick<Budget, "periodDays" | "start" | "end">;
  if (f.window.kind === "rolling") {
    const d = typeof f.window.days === "number" ? f.window.days : /^\d{1,3}$/.test(f.window.days.trim()) ? Number(f.window.days) : NaN;
    if (!Number.isInteger(d) || d < 1 || d > BUDGET_MAX_DAYS) throw new Error(`Days must be a whole number from 1 to ${BUDGET_MAX_DAYS}`);
    win = { periodDays: d };
  } else {
    const s = dayStart(f.window.start), e = dayStart(f.window.end);
    if (!Number.isFinite(s) || !Number.isFinite(e)) throw new Error("Pick a start and an end date");
    if (e < s) throw new Error("The end date is before the start date");
    if ((e - s) / 86400 + 1 > BUDGET_MAX_DAYS) throw new Error(`A budget can last at most ${BUDGET_MAX_DAYS} days`);
    win = { start: f.window.start, end: f.window.end };
  }
  return {
    id: idFor(existing, category), label, category, contacts: members, token: f.token.address.toLowerCase() as Budget["token"],
    amount: base.toString(), ...win, ...(f.hard ? { hard: true } : {}),
  };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-31" -> "31 Dec" (UTC, the dates the budget is stored in). */
export function shortDay(day: string): string { const [, m, d] = day.split("-"); return `${Number(d)} ${MON[Number(m) - 1] ?? "?"}`; }
export function windowText(w: { kind: "rolling"; periodDays?: number; period_days?: number } | { kind: "fixed"; start: string; end: string }): string {
  if (w.kind === "rolling") { const d = w.periodDays ?? w.period_days ?? 0; return d === 1 ? "every day" : `any ${d} days`; }
  return `${shortDay(w.start)} – ${shortDay(w.end)}`;
}

/** One line for a stored budget (members by label). */
export function describeCategoryBudget(b: Budget, tokens: readonly Token[], contacts: readonly ContactRow[]): string {
  const t = tokens.find((x) => x.address.toLowerCase() === b.token.toLowerCase());
  const ids = b.contacts ?? (b.contact ? [b.contact] : []);
  const who = ids.map((id) => contacts.find((c) => c.id === id)?.label ?? id).join(", ");
  const amt = t ? `${formatBase(b.amount, t.decimals)} ${t.symbol}` : `${b.amount} base units`;
  const when = b.start && b.end ? windowText({ kind: "fixed", start: b.start, end: b.end }) : windowText({ kind: "rolling", periodDays: b.periodDays });
  return `${b.label ?? b.category ?? who}: ${amt}, ${when}. Counts payments to ${who || "nobody"}${b.hard ? ". Blocks payments over it" : ""}.`;
}

/** Tone of a budget given what it would be after a payment: ok below 80%, check from 80% or over a soft budget, stop over a hard one. */
export function budgetTone(after: string, limit: string, hard: boolean): "ok" | "check" | "stop" {
  const a = Number(after), l = Number(limit);
  if (!(l > 0)) return "check";
  if (a > l) return hard ? "stop" : "check";
  return a / l >= 0.8 ? "check" : "ok";
}

/** The used / this-payment / limit bar. `used` and `after` in human units; `after` = used when nothing is being added. */
export function meter(used: string, after: string, limit: string, hard: boolean): HTMLElement {
  const l = Number(limit) > 0 ? Number(limit) : 1;
  const pct = (x: number) => `${Math.max(0, Math.min(100, (x / l) * 100)).toFixed(1)}%`;
  const tone = budgetTone(after, limit, hard);
  return el("div", { class: `bmeter ${tone}`, role: "img", "aria-label": `${after} of ${limit} used` },
    el("i", { class: "used", style: { width: pct(Number(used)) } }),
    Number(after) > Number(used) ? el("i", { class: "adds", style: { width: `calc(${pct(Number(after))} - ${pct(Number(used))})` } }) : null);
}

async function call<T>(token: () => string | null, method: string, path: string, body?: unknown): Promise<T> {
  const t = token();
  const r = await fetch(ORCH + path, { method, headers: { ...(t ? { [TOKEN_HEADER]: t } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { reason?: string; error?: string }).reason ?? (j as { error?: string }).error ?? `HTTP ${r.status}`);
  return j as T;
}
export function budgetsApi(token: () => string | null) {
  return {
    list: () => call<{ budgets: BudgetRow[] }>(token, "GET", "/api/budgets").then((r) => r.budgets),
    saveExpense: (e: { day: string; token: "ETH" | "USDC"; amount: string; category: string; note: string | null }) => call<{ id: number }>(token, "POST", "/api/expenses", e),
  };
}
