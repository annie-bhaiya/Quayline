// scan_document (V-018): open a document slot. The image itself NEVER passes through MCP or the model: the user adds it on the local
// intake page (intakeUrl, its own origin and window token), the local reader turns it into typed fields stored by the orchestrator,
// and the agent only ever holds the handle. The intakeUrl carries the handle and nothing secret.
import { DOC_RE, call, isObj, ok, refuse, type Plan, type SkillContext, type ToolOutcome } from "../../src/skill.ts";

export const NOTE = "Ask the user to open intakeUrl in their own browser and add the QR code or invoice image there (or paste the payment request), not in this chat. Then call get_document_status.";

export function plan(): Plan { return call({ op: "createDocument" }); }

export function present(body: unknown, _args: unknown, ctx: SkillContext): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  if (body.status === "denied" && typeof body.code === "string") return refuse(body.code);
  if (body.status !== "waiting" || typeof body.document !== "string" || !DOC_RE.test(body.document) || typeof body.expires !== "string" || !/^\d{1,12}$/.test(body.expires))
    return refuse("ORCHESTRATOR_ERROR");
  if (!ctx.intakeUrl) return refuse("SKILL_ERROR");
  return ok({
    document: body.document, status: "waiting_for_file", intakeUrl: ctx.intakeUrl(body.document),
    expires: new Date(Number(body.expires) * 1000).toISOString(), note: NOTE,
  });
}
