// get_document_status (V-018): the state of a document slot and the KINDS of fields the local reader found. Never a value: no
// address, no amount, no payee name, no invoice number. `recipientKnown` = the address equals a saved contact's (one bit; the same
// bit resolve_contact already reveals). A refused document carries the reader's code and a fixed hint.
import { DOC_RE, call, hintFor, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { document: string }
const STATES = new Set(["waiting", "ready", "refused", "used", "expired"]);
const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function plan(args: Args): Plan { return call({ op: "documentStatus", document: args.document }); }

export function present(body: unknown, args: Args): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  if (body.status === "denied" && typeof body.code === "string") return refuse(body.code);
  const f = body.found;
  if (typeof body.document !== "string" || !DOC_RE.test(body.document) || body.document !== args.document || typeof body.status !== "string" || !STATES.has(body.status)
    || typeof body.expires !== "string" || !/^\d{1,12}$/.test(body.expires) || !isObj(f) || typeof f.recipient !== "boolean" || typeof f.amount !== "boolean" || typeof f.token !== "boolean"
    || (body.kind !== undefined && body.kind !== "qr" && body.kind !== "image") || (body.recipientKnown !== undefined && typeof body.recipientKnown !== "boolean")
    || (body.code !== undefined && (typeof body.code !== "string" || !CODE.test(body.code)))) return refuse("ORCHESTRATOR_ERROR");
  const code = body.status === "refused" && typeof body.code === "string" ? body.code : undefined;
  // built field by field: nothing the orchestrator might add later passes through by accident
  return ok({
    document: body.document, status: body.status, expires: new Date(Number(body.expires) * 1000).toISOString(),
    ...(body.kind ? { kind: body.kind } : {}),
    found: { recipient: f.recipient, amount: f.amount, token: f.token },
    ...(body.status === "ready" && typeof body.recipientKnown === "boolean" ? { recipientKnown: body.recipientKnown } : {}),
    ...(code ? { code, hint: hintFor(code) } : {}),
  });
}
