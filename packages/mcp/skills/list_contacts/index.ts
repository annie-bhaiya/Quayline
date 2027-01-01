// list_contacts: handles + labels, never addresses.
import { HANDLE_RE, call, cleanLabel, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

export function plan(): Plan { return call({ op: "contacts" }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.contacts)) return refuse("ORCHESTRATOR_ERROR");
  const contacts = [];
  for (const c of body.contacts) {
    const label = isObj(c) ? cleanLabel(c.label) : null;
    if (!isObj(c) || typeof c.handle !== "string" || !HANDLE_RE.test(c.handle) || label === null || typeof c.trusted !== "boolean") return refuse("ORCHESTRATOR_ERROR");
    contacts.push({ handle: c.handle, label, trusted: c.trusted });
  }
  return ok({ contacts });
}
