// propose_transfer: validated args -> ONE v3 Intent (action "transfer") for POST /api/agent/intent. The orchestrator assigns
// the recipient's provenance itself (agent.ts: saved name + same address -> ADDRESS_BOOK, saved name + other address ->
// RECIPIENT_MISMATCH, otherwise UNTRUSTED) and runs build -> simulate -> kernel check -> approval. This script only refuses
// early what can never be valid; it can make nothing MORE trusted than the orchestrator decides.
import { isAddressLiteral, validateAddress, validateAmount, validateMemo, validateName, type Intent } from "../../../shared/src/index.ts";
import { call, deny, isObj, ok, refuse, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export interface Args { amount?: string; percent_of_balance?: string; token: "ETH" | "USDC"; contact?: string; address?: string; name?: string; memo?: string }
const DECIMALS = { ETH: 18, USDC: 6 } as const;

/** Kept for the tests and other skills: the rule itself lives in shared/validators.ts. */
export function checksumOk(a: string): boolean { return isAddressLiteral(a); }

export function plan(args: Args): Plan {
  // recipient: exactly one form
  if ((args.contact === undefined) === (args.address === undefined)) return deny("RECIPIENT_REQUIRED");
  if (args.name !== undefined && args.address === undefined) return deny("NAME_WITHOUT_ADDRESS");
  // amount: exactly one of an amount (positive, never rounded) or a percentage of the balance (the orchestrator computes the amount)
  if ((args.amount === undefined) === (args.percent_of_balance === undefined)) return deny("AMOUNT_REQUIRED");
  if (args.amount !== undefined) {
    const va = validateAmount(args.amount, DECIMALS[args.token]);
    if (!va.ok) return deny(va.code);
  } else {
    const pct = Number(args.percent_of_balance);
    if (!(pct > 0) || pct > 100) return deny("INVALID_PERCENT");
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
  const vm = validateMemo(args.memo);
  if (!vm.ok) return deny(vm.code);
  const memo = vm.value;
  const intent: Intent = {
    action: "transfer", to: (args.contact ?? args.address)!, amount: args.amount ?? null, token: args.token, memo,
    question: null, period_days: null, duration_days: null,
  };
  return call({ op: "submitIntent", intent, ...(claimedName !== undefined ? { claimedName } : {}), ...(args.percent_of_balance !== undefined ? { percentOfBalance: args.percent_of_balance } : {}), skill: "propose_transfer" });
}

export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  if (body.status === "pending_approval") {
    const a = body.approval;
    if (!isObj(a) || typeof a.approvalId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(a.approvalId) || typeof a.expiry !== "string" || !/^\d{1,12}$/.test(a.expiry)
      || (a.verdictKind !== "ALLOW" && a.verdictKind !== "CONFIRM")) return refuse("ORCHESTRATOR_ERROR");
    return ok({
      approvalId: a.approvalId, status: "waiting_for_user", approvalUrl: ctx.approvalUrl(a.approvalId),
      verdict: a.verdictKind, expiry: new Date(Number(a.expiry) * 1000).toISOString(),
    });
  }
  if (body.status === "secret_blocked") return refuse("SECRET_FILTER");
  if ((body.status === "denied" || body.status === "clarify") && isObj(body.verdict) && typeof body.verdict.rule === "string") return refuse(body.verdict.rule);
  return refuse("ORCHESTRATOR_ERROR");
}
