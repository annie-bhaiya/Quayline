// get_budgets: the user's budgets (policy.budgets): one payee, or a category of payees (V-042), over a rolling or fixed window,
// with what is used in the current window. Contact handles and labels only: no addresses. Amounts are human units like get_limits.
import { AMOUNT_RE, HANDLE_RE, call, cleanLabel, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORY_RE = /^[a-z0-9 _-]{1,30}$/;

export function plan(): Plan { return call({ op: "budgets" }); }

function windowOf(w: unknown): { kind: "rolling"; periodDays: number } | { kind: "fixed"; start: string; end: string; state: string } | null {
  if (!isObj(w)) return null;
  if (w.kind === "rolling" && Number.isInteger(w.period_days) && (w.period_days as number) >= 1 && (w.period_days as number) <= 366) return { kind: "rolling", periodDays: w.period_days as number };
  if (w.kind === "fixed" && typeof w.start === "string" && DAY_RE.test(w.start) && typeof w.end === "string" && DAY_RE.test(w.end)
    && (w.state === "not_started" || w.state === "active" || w.state === "ended")) return { kind: "fixed", start: w.start, end: w.end, state: w.state };
  return null;
}

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.budgets) || body.budgets.length > 50) return refuse("ORCHESTRATOR_ERROR");
  const out = [];
  for (const b of body.budgets) {
    if (!isObj(b) || (b.token !== "ETH" && b.token !== "USDC") || typeof b.category !== "string" || !CATEGORY_RE.test(b.category)
      || typeof b.hard !== "boolean" || typeof b.active !== "boolean" || !Array.isArray(b.members) || b.members.length < 1 || b.members.length > 50
      || [b.limit, b.used, b.remaining].some((v) => typeof v !== "string" || !AMOUNT_RE.test(v))) return refuse("ORCHESTRATOR_ERROR");
    const window = windowOf(b.window);
    if (!window) return refuse("ORCHESTRATOR_ERROR");
    const members = [];
    for (const m of b.members) {
      if (!isObj(m) || typeof m.contact !== "string" || !HANDLE_RE.test(m.contact)) return refuse("ORCHESTRATOR_ERROR");
      const payee = m.payee === null ? null : cleanLabel(m.payee);
      if (payee === null && m.payee !== null) return refuse("ORCHESTRATOR_ERROR");
      members.push({ contact: m.contact, payee });
    }
    const label = b.label === null || b.label === undefined ? null : cleanLabel(b.label);
    out.push({ label, category: b.category, members, token: b.token, window, limit: b.limit, used: b.used, remaining: b.remaining, blocksOver: b.hard, active: b.active });
  }
  return ok({ budgets: out, note: "A payment to a member payee above `remaining` is refused when blocksOver is true (BUDGET_HARD_EXCEEDED); otherwise the user must confirm it in the approval window (BUDGET_EXCEEDED). Payments you propose from a standing permission are always refused over a budget. Only active budgets are checked." });
}
