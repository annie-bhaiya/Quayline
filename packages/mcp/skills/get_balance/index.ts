// get_balance: ETH / USDC balance of the configured account, human units.
import { call, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { token?: "ETH" | "USDC" }
const DEC = /^\d{1,40}(\.\d{1,18})?$/;

export function plan(): Plan { return call({ op: "balances" }); }

export function present(body: unknown, args: Args): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.balances)) return refuse("ORCHESTRATOR_ERROR");
  const out: { token: string; amount: string | null }[] = [];
  for (const b of body.balances) {
    if (!isObj(b) || (b.token !== "ETH" && b.token !== "USDC") || !(b.amount === null || (typeof b.amount === "string" && DEC.test(b.amount)))) return refuse("ORCHESTRATOR_ERROR");
    if (!args.token || args.token === b.token) out.push({ token: b.token, amount: b.amount });
  }
  return ok({ balances: out });
}
