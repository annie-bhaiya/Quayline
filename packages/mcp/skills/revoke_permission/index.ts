// revoke_permission (V-015): ONE v3 Intent (action "revoke_allowance", to = perm:<id>) for POST /api/agent/intent. The
// orchestrator accepts only agent-channel permissions, keeps one open revoke per permission (a repeat returns the pending one),
// applies the agent's 5-pending cap, and builds disableDelegation for the delegator; the kernel's revoke rule checks it; the user
// approves in the approval window and their wallet sends it. An agent can never revoke silently.
import type { Intent } from "../../../shared/src/index.ts";
import { call, presentProposal, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export interface Args { permission: string }

export function plan(args: Args): Plan {
  const intent: Intent = { action: "revoke_allowance", to: args.permission, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
  return call({ op: "submitIntent", intent, skill: "revoke_permission" });
}

export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome { return presentProposal(body, ctx); }
