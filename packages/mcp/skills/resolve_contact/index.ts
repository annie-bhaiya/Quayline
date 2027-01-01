// resolve_contact: name -> one handle, or ALL candidates when ambiguous (the server never picks one).
import { validateName } from "../../../shared/src/index.ts";
import { HANDLE_RE, call, cleanLabel, deny, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { name: string }

export function plan(args: Args): Plan {
  const vn = validateName(args.name, { strict: true });
  if (!vn.ok) return deny(vn.code);
  return call({ op: "resolveContact", name: vn.value });
}

const cand = (c: unknown) => {
  const label = isObj(c) ? cleanLabel(c.label) : null;
  return isObj(c) && typeof c.handle === "string" && HANDLE_RE.test(c.handle) && label !== null ? { handle: c.handle, label, trusted: c.trusted === true } : null;
};

export function present(body: unknown): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  switch (body.status) {
    case "found": {
      const c = cand(body);
      return c ? ok({ status: "found", ...c, match: body.match === "exact" ? "exact" : "word" }) : refuse("ORCHESTRATOR_ERROR");
    }
    case "ambiguous": {
      if (!Array.isArray(body.candidates) || body.candidates.length < 2) return refuse("ORCHESTRATOR_ERROR");
      const cs = body.candidates.map(cand);
      if (cs.some((c) => c === null)) return refuse("ORCHESTRATOR_ERROR");
      return ok({ status: "ambiguous", candidates: cs, hint: "More than one saved contact matches. Ask the user which one they mean; do not pick." });
    }
    case "not_found": return ok({ status: "not_found", hint: "No saved contact matches. Ask the user; a new recipient needs a raw address and a typed confirmation in the approval window." });
    case "refused": return refuse(body.code === "HOMOGLYPH" ? "HOMOGLYPH" : "ORCHESTRATOR_ERROR");
    default: return refuse("ORCHESTRATOR_ERROR");
  }
}
