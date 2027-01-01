// Scheduled payments form (pure). A schedule is only a TRIGGER over a standing permission you already granted: every run still passes the
// permission's on-chain cap, the payee budget, the daily cap and the session daemon's checks. The orchestrator re-validates all of this.
import { formatBase, parseHuman } from "./format.ts";
import type { PermissionRow, ScheduleRow, Token } from "./types.ts";

export const SCHEDULE_MIN_S = 3600;            // = orchestrator SCHEDULE_MIN_INTERVAL_S (1 hour)
export const SCHEDULE_MAX_S = 365 * 86400;     // = SCHEDULE_MAX_INTERVAL_S
export const UNITS = { hours: 3600, days: 86400 } as const;
export type IntervalUnit = keyof typeof UNITS;

/** "every <n> <hours|days>" -> seconds. Throws a message for the user. */
export function intervalSeconds(n: string, unit: IntervalUnit): number {
  if (!/^\d{1,4}$/.test(n.trim())) throw new Error("Interval must be a whole number");
  const s = Number(n) * UNITS[unit];
  if (s < SCHEDULE_MIN_S) throw new Error("The shortest interval is 1 hour");
  if (s > SCHEDULE_MAX_S) throw new Error("The longest interval is 365 days");
  return s;
}

export function formatInterval(sec: number): string {
  if (sec % 86400 === 0) { const d = sec / 86400; return `${d} day${d === 1 ? "" : "s"}`; }
  if (sec % 3600 === 0) { const h = sec / 3600; return `${h} hour${h === 1 ? "" : "s"}`; }
  return `${sec} s`;
}

/** Permissions a schedule can be attached to: active, not expired, and without a schedule already (one per permission). */
export function schedulable(perms: readonly PermissionRow[], schedules: readonly ScheduleRow[], nowSec: number): PermissionRow[] {
  const taken = new Set(schedules.map((s) => s.permission));
  return perms.filter((p) => !p.revoked && p.expiryTs > nowSec && !taken.has(p.id));
}

/** Same arithmetic the orchestrator applies, so the form can say no before asking: amount <= cap and amount x runs-per-period <= cap. */
export function checkSchedule(p: PermissionRow, token: Token, amountHuman: string, everyS: number): { ok: true; amountBase: string } | { ok: false; reason: string } {
  let amount: bigint;
  try { amount = parseHuman(amountHuman, token.decimals); } catch (e) { return { ok: false, reason: (e as Error).message }; }
  if (amount <= 0n) return { ok: false, reason: "Amount must be greater than zero" };
  const cap = BigInt(p.periodAmount);
  if (amount > cap) return { ok: false, reason: `More than the permission's cap of ${formatBase(cap, token.decimals)} ${token.symbol} per period` };
  const runs = BigInt(Math.max(1, Math.ceil(p.periodSeconds / everyS)));
  if (amount * runs > cap) return { ok: false, reason: `That is up to ${runs} payments per period, more than the cap allows; pay less or less often` };
  return { ok: true, amountBase: amount.toString() };
}

export function describeSchedule(s: ScheduleRow): string {
  const state = !s.enabled ? "stopped" : s.lastCode ? `last run: ${s.lastCode}` : s.lastRun ? "ok" : "not run yet";
  return `${s.amount} ${s.token ?? ""} to ${s.payee ?? "?"} every ${formatInterval(s.everySeconds)} (${state}); next ${s.nextDue}`;
}
