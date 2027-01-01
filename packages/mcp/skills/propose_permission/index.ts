// propose_permission (V-015): validated args -> ONE v3 Intent (action "grant_allowance") for POST /api/agent/intent. The
// orchestrator assigns the payee's provenance itself (agent.ts: same rules as propose_transfer), requires every term (no
// `period_days ?? 0` on the agent channel), runs the kernel's check_grant, builds the ERC-7715 request and creates the approval.
// The user grants it in the approval window (Mode B, MetaMask). V-033: an optional `schedule` (amount per payment, every_days,
// starts_in_hours) rides along; its terms are bound into the same approval, and once granted the orchestrator's scheduler pays them.
// The agent never pays from a permission.
// This script only refuses early what can never be valid; it can make nothing MORE trusted than the orchestrator decides.
import { validateAddress, validateAmount, validateDays, validateName, type Intent } from "../../../shared/src/index.ts";
import { call, deny, presentProposal, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export interface ScheduleArgs { amount: string; every_days: number; starts_in_hours?: number }
export interface Args { amount: string; token: "ETH" | "USDC"; period_days: number; duration_days: number; contact?: string; address?: string; name?: string; schedule?: ScheduleArgs }
/** V-022: ETH (native-token-periodic) or USDC (erc20-token-periodic). */
const DECIMALS: Record<Args["token"], number> = { ETH: 18, USDC: 6 };

export function plan(args: Args): Plan {
  // payee: exactly one form
  if ((args.contact === undefined) === (args.address === undefined)) return deny("RECIPIENT_REQUIRED");
  if (args.name !== undefined && args.address === undefined) return deny("NAME_WITHOUT_ADDRESS");
  // amount per period: positive, never rounded
  const va = validateAmount(args.amount, DECIMALS[args.token]);
  if (!va.ok) return deny(va.code);
  // terms: integers 1..365 (also enforced by the schema and the intent contract); never defaulted
  const vp = validateDays(args.period_days, "period"); if (!vp.ok) return deny(vp.code);
  const vd = validateDays(args.duration_days, "duration"); if (!vd.ok) return deny(vd.code);
  // schedule: the amount per payment with the same rule as any amount (the orchestrator checks it fits the permission)
  if (args.schedule !== undefined) {
    const vs = validateAmount(args.schedule.amount, DECIMALS[args.token]);
    if (!vs.ok) return deny(vs.code);
  }
  let claimedName: string | undefined;
  if (args.address !== undefined) {
    const vadr = validateAddress(args.address);
    if (!vadr.ok) return deny(vadr.code);
    if (args.name !== undefined) {
      const vn = validateName(args.name, { strict: true });
      if (!vn.ok) return deny(vn.code);
      claimedName = vn.value;
    }
  }
  const intent: Intent = {
    action: "grant_allowance", to: (args.contact ?? args.address)!, amount: args.amount, token: args.token, memo: null,
    question: null, period_days: args.period_days, duration_days: args.duration_days,
  };
  const schedule = args.schedule === undefined ? undefined
    : { amount: args.schedule.amount, every_days: args.schedule.every_days, ...(args.schedule.starts_in_hours !== undefined ? { starts_in_hours: args.schedule.starts_in_hours } : {}) };
  return call({ op: "submitIntent", intent, ...(claimedName !== undefined ? { claimedName } : {}), ...(schedule ? { schedule } : {}), skill: "propose_permission" });
}

export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome { return presentProposal(body, ctx); }
