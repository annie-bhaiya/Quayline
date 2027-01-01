// verify_calculation: expression (+ optional claimed result) -> the exact result and whether the claim is right. The orchestrator
// evaluates it (semantic/calc.ts); this script only shapes the request and validates the answer.
import { call, isObj, ok, refuse, semanticRefusal, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { expression: string; claimed?: string; token?: "ETH" | "USDC" }
const NUM = /^-?[0-9]{1,40}(\.[0-9]{1,40})?$/;
const BOOL = /^(true|false)$/;

export function plan(args: Args): Plan {
  return call({ op: "semanticVerify", expr: args.expression.trim(), ...(args.claimed !== undefined ? { claimed: args.claimed } : {}), ...(args.token ? { token: args.token } : {}) });
}
export function present(body: unknown, args: Args): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  const bad = semanticRefusal(body); if (bad) return bad;
  if (typeof body.result !== "string" || !(NUM.test(body.result) || BOOL.test(body.result)) || typeof body.exact !== "boolean") return refuse("ORCHESTRATOR_ERROR");
  // V-048: a comparison (lt, gt, ..., and/or/not) answers "true" or "false"; it has no number and no claim to check
  if (BOOL.test(body.result)) return args.claimed !== undefined ? refuse("ORCHESTRATOR_ERROR") : ok({ result: body.result, exact: true, hint: `The comparison is ${body.result}. Use it exactly as returned.` });
  const out: Record<string, unknown> = { result: body.result, exact: body.exact, ...(args.token ? { token: args.token } : {}) };
  if (args.claimed !== undefined) {
    if (typeof body.matches !== "boolean") return refuse("ORCHESTRATOR_ERROR");
    out.claimed = args.claimed; out.matches = body.matches;
    if (!body.matches) { if (typeof body.difference !== "string" || !NUM.test(body.difference)) return refuse("ORCHESTRATOR_ERROR"); out.difference = body.difference; }
  }
  out.hint = !body.exact
    ? "The exact result has more decimals than this token allows, so it cannot be paid exactly. Tell the user; do not round it yourself."
    : args.claimed !== undefined && body.matches === false
      ? "The claimed result is WRONG. Use `result`, and tell the user the figure they gave does not add up."
      : "Use `result` exactly as returned.";
  return ok(out);
}
