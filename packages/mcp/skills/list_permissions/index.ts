// list_permissions (V-015): agent-channel permissions only, payee as a contact handle + label, never an address.
// V-033: each with the schedule the user approved with it (amount, interval, next / last payment, active or stopped), or null.
import { AMOUNT_RE, HANDLE_RE, ISO_RE, PERM_RE, call, cleanLabel, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

const STATUS = new Set(["active", "expired", "revoked", "revoking"]);
const TOKEN = /^[A-Z][A-Z0-9]{1,9}$/;
const SCHED_STATUS = new Set(["active", "stopped"]);

export function plan(): Plan { return call({ op: "permissions" }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.permissions) || body.permissions.length > 200) return refuse("ORCHESTRATOR_ERROR");
  const permissions = [];
  for (const p of body.permissions) {
    if (!isObj(p) || typeof p.handle !== "string" || !PERM_RE.test(p.handle) || typeof p.token !== "string" || !TOKEN.test(p.token)) return refuse("ORCHESTRATOR_ERROR");
    for (const k of ["perPeriod", "usedThisPeriod", "remainingThisPeriod"]) if (typeof p[k] !== "string" || !AMOUNT_RE.test(p[k])) return refuse("ORCHESTRATOR_ERROR");
    for (const k of ["periodEnds", "expires"]) if (typeof p[k] !== "string" || !ISO_RE.test(p[k])) return refuse("ORCHESTRATOR_ERROR");
    if (typeof p.periodDays !== "number" || !(p.periodDays > 0) || !STATUS.has(p.status)) return refuse("ORCHESTRATOR_ERROR");
    let schedule: { amount: string; everyDays: number; nextPayment: string | null; lastPayment: string | null; status: string } | null = null;
    if (p.schedule !== null) {
      const s = p.schedule;
      if (!isObj(s) || typeof s.amount !== "string" || !AMOUNT_RE.test(s.amount) || typeof s.everyDays !== "number" || !(s.everyDays > 0) || !SCHED_STATUS.has(s.status)) return refuse("ORCHESTRATOR_ERROR");
      for (const k of ["nextPayment", "lastPayment"]) if (s[k] !== null && (typeof s[k] !== "string" || !ISO_RE.test(s[k]))) return refuse("ORCHESTRATOR_ERROR");
      schedule = { amount: s.amount, everyDays: s.everyDays, nextPayment: s.nextPayment, lastPayment: s.lastPayment, status: s.status };
    }
    let payee: { handle: string; label: string } | null = null;
    if (p.payee !== null) {
      const label = isObj(p.payee) ? cleanLabel(p.payee.label) : null;
      if (!isObj(p.payee) || typeof p.payee.handle !== "string" || !HANDLE_RE.test(p.payee.handle) || label === null) return refuse("ORCHESTRATOR_ERROR");
      payee = { handle: p.payee.handle, label };
    }
    permissions.push({
      handle: p.handle, payee, token: p.token, perPeriod: p.perPeriod, periodDays: p.periodDays,
      usedThisPeriod: p.usedThisPeriod, remainingThisPeriod: p.remainingThisPeriod, periodEnds: p.periodEnds, expires: p.expires,
      status: p.status, schedule,
    });
  }
  return ok({ permissions });
}
