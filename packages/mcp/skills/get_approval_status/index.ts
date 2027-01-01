// get_approval_status: pending / approved / mined (+ tx hash) / rejected / expired for an approval created through MCP.
// V-015: a granted ongoing permission (propose_permission) reports "granted" + its permission handle instead of "mined".
import { PERM_RE, call, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { approvalId: string }
const STATES: Record<string, string> = { pending: "pending", approved: "approved", signed: "mined", rejected: "rejected", expired: "expired" };
const HEX32 = /^0x[0-9a-fA-F]{64}$/;

export function plan(args: Args): Plan { return call({ op: "approvalStatus", approvalId: args.approvalId }); }

export function present(body: unknown, args: Args): ToolOutcome {
  if (!isObj(body) || typeof body.state !== "string" || !(body.state in STATES) || typeof body.expiry !== "string" || !/^\d{1,12}$/.test(body.expiry)
    || typeof body.approvalId !== "string" || body.approvalId.toLowerCase() !== args.approvalId.toLowerCase()) return refuse("ORCHESTRATOR_ERROR");
  const expiry = new Date(Number(body.expiry) * 1000).toISOString();
  if (body.kind === "grant" && body.state === "signed") {
    if (typeof body.permission !== "string" || !PERM_RE.test(body.permission)) return refuse("ORCHESTRATOR_ERROR");
    return ok({ approvalId: body.approvalId, status: "granted", expiry, permission: body.permission });
  }
  const status = STATES[body.state]!;
  const tx = status === "mined" && typeof body.txHash === "string" && HEX32.test(body.txHash) ? { txHash: body.txHash } : {};
  return ok({ approvalId: body.approvalId, status, expiry, ...tx });
}
