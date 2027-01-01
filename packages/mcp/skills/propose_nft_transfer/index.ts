// propose_nft_transfer (V-046): validated args -> ONE v3 Intent (action "nft_transfer") for POST /api/agent/intent. The orchestrator
// assigns the recipient's provenance itself (agent.ts, the same rules as propose_transfer), checks ownership on chain and runs
// build -> simulate -> kernel check -> approval; the user types the token id in the approval window. This script only refuses early
// what can never be valid; it can make nothing MORE trusted than the orchestrator decides.
import { validateAddress, validateMemo, validateName, type Intent } from "../../../shared/src/index.ts";
import { call, deny, presentProposal, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export interface Args { collection: string; token_id: string; contact?: string; address?: string; name?: string; memo?: string }

export function plan(args: Args): Plan {
  if ((args.contact === undefined) === (args.address === undefined)) return deny("RECIPIENT_REQUIRED");
  if (args.name !== undefined && args.address === undefined) return deny("NAME_WITHOUT_ADDRESS");
  const vc = validateAddress(args.collection);
  if (!vc.ok) return deny(vc.code);
  if (!/^(0|[1-9][0-9]{0,77})$/.test(args.token_id) || BigInt(args.token_id) >= 2n ** 256n) return deny("NFT_INVALID");
  let claimedName: string | undefined;
  if (args.address !== undefined) {
    const va = validateAddress(args.address);
    if (!va.ok) return deny(va.code);
    if (args.address.toLowerCase() === args.collection.toLowerCase()) return deny("NFT_RECIPIENT_INVALID");
    if (args.name !== undefined) {
      const vn = validateName(args.name, { strict: true });
      if (!vn.ok) return deny(vn.code);
      claimedName = vn.value;
    }
  }
  const vm = validateMemo(args.memo);
  if (!vm.ok) return deny(vm.code);
  const intent: Intent = {
    action: "nft_transfer", to: (args.contact ?? args.address)!, amount: null, token: null, memo: vm.value,
    question: null, period_days: null, duration_days: null, collection: args.collection, token_id: args.token_id,
  };
  return call({ op: "submitIntent", intent, ...(claimedName !== undefined ? { claimedName } : {}), skill: "propose_nft_transfer" });
}

export function present(body: unknown, _args: Args, ctx: SkillContext): ToolOutcome { return presentProposal(body, ctx); }
