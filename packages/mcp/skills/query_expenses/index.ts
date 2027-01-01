// query_expenses: explicit dates + filters -> the user's recorded expenses and their exact total (amounts are not secret from the agent).
import { call, cleanRange, deny, isObj, ok, refuse, semanticRefusal, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { from: string; to: string; token: "ETH" | "USDC"; category?: string; contact?: string }
const AMT = /^[0-9]{1,12}(\.[0-9]{1,18})?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function plan(args: Args): Plan {
  const category = args.category?.trim();
  if (category !== undefined && !/^[A-Za-z0-9 _-]{1,30}$/.test(category)) return deny("INVALID_ARGUMENTS");
  return call({ op: "semanticQuery", from: args.from, to: args.to, token: args.token, ...(category ? { category } : {}), ...(args.contact ? { contact: args.contact } : {}) });
}
export function present(body: unknown): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  const bad = semanticRefusal(body); if (bad) return bad;
  const r = cleanRange(body.range);
  if (!r || !Number.isInteger(body.count) || body.count < 0 || body.count > 100000 || (body.token !== "ETH" && body.token !== "USDC")
    || typeof body.total !== "string" || !AMT.test(body.total) || !Array.isArray(body.expenses) || body.expenses.length > 100 || typeof body.truncated !== "boolean") return refuse("ORCHESTRATOR_ERROR");
  const expenses: { day: string; amount: string; category: string | null }[] = [];
  for (const e of body.expenses) {
    if (!isObj(e) || typeof e.day !== "string" || !DAY.test(e.day) || typeof e.amount !== "string" || !AMT.test(e.amount)
      || !(e.category === null || (typeof e.category === "string" && /^[A-Za-z0-9 _-]{1,30}$/.test(e.category)))) return refuse("ORCHESTRATOR_ERROR");
    expenses.push({ day: e.day, amount: e.amount, category: e.category });
  }
  if (body.count === 0) return ok({ count: 0, total: "0", range: r, token: body.token, expenses: [], truncated: false, hint: "No recorded expenses match. Tell the user; do not guess an amount." });
  return ok({ count: body.count, total: body.total, range: r, token: body.token, expenses, truncated: body.truncated, hint: "`total` is the exact sum of all matching records. For a fraction or split of it, check the arithmetic with verify_calculation." });
}
