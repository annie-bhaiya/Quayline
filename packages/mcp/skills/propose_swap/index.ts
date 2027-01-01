// propose_swap (V-047): validated args -> ONE Intent (action "swap") for POST /api/agent/intent. The orchestrator checks that both
// tokens are in the user's token list, quotes on the local fork, and runs build -> simulate -> kernel check -> approval; the user
// types the amount in the approval window. The agent can neither choose the recipient (always the user) nor the minimum output.
import { validateAmount, type Intent } from "../../../shared/src/index.ts";
import { call, deny, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";
import { present as presentTransfer, type Args as TransferArgs } from "../propose_transfer/index.ts";

export interface Args { token_in: string; token_out: string; amount_in: string }

export function plan(args: Args): Plan {
  if (args.token_in.toLowerCase() === args.token_out.toLowerCase()) return deny("SWAP_SAME_TOKEN");
  // the token's decimals are the orchestrator's to check (it knows the list); 36 is the most any listed token may have
  const va = validateAmount(args.amount_in, 36);
  if (!va.ok) return deny(va.code);
  const intent: Intent = { action: "swap", to: null, amount: args.amount_in, token: args.token_in, token_out: args.token_out, memo: null, question: null, period_days: null, duration_days: null };
  return call({ op: "submitIntent", intent, skill: "propose_swap" });
}

/** Same minimal result as propose_transfer: approval id, status, approval URL, verdict kind, expiry. */
export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome { return presentTransfer(body, {} as TransferArgs, ctx); }
