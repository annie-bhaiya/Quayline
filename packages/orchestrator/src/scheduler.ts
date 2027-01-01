// Scheduler (V-031): the one thing that makes a recurring payment happen by itself.
//
// WHAT IT IS: a trigger. A schedule comes from one of two places, both decided by the USER in the approval window:
//   - the schedules panel ("pay Alice 10 USDC every 7 days from perm:alice-ab12"), or
//   - V-033: a connected agent's grant proposal that carried schedule terms (amount, interval, first payment). Those terms are bound
//     into the grant's approval id, shown in the approval window with a required "pay automatically" tick, and turned into a schedule
//     by Pipeline.grantConfirmed once the permission exists. The agent proposes; it never pays and never touches a schedule afterwards.
// This loop wakes up, finds the slots that are due and asks the pipeline to make that one payment. Nothing else.
// WHAT IT CANNOT DO: each run goes through Pipeline.scheduledSpend -> redeemCore, the same path as any Mode B payment, so it is bounded by
// the standing permission (cap per period, expiry, payee: also enforced onchain), the payee's budget, the daily cap, the session daemon's
// private kernel and the simulation. An agent has no way to create, change or trigger a schedule (no MCP tool, no /api/agent route).
// THE CLOCK: this loop trusts the orchestrator's clock for WHEN to pay. It does not trust it for HOW MUCH: the session daemon reads
// expiry from the chain's block time and what is left of the period from the onchain enforcer, so a wrong orchestrator clock can delay
// or skip a payment but cannot pay more than the permission allows per onchain period. A clock that is not a positive finite number
// stops the tick entirely; a clock that goes backwards only delays (a slot moves forward only after it ends).
//
// RULES (all in tick(), all covered by test/scheduler.test.ts):
//   - a slot runs at most once: after a payment `nextDue` moves past `now`, so a restart or a second tick cannot pay it again;
//   - missed slots are never "caught up": a slot more than MAX_LATE_S (or one interval, if shorter) late is skipped, not paid;
//   - a failed attempt is retried after RETRY_S, at most MAX_ATTEMPTS times per slot, then the slot is skipped;
//   - MAX_MISSED consecutive missed slots, or a terminal failure (permission revoked / expired / unknown), disable the schedule;
//   - one tick at a time (a slow redemption cannot be started twice), and one payment in flight (shares the pipeline's spend lock);
//   - a stored schedule that is not well formed (non-finite slot, interval out of range, bad amount) is disabled, never run.
import type { Hex, Schedule, VaultApi } from "../../shared/src/index.ts";
import type { AuditLogger } from "./audit.ts";

export const SCHEDULE_MIN_INTERVAL_S = 3600;
export const SCHEDULE_MAX_INTERVAL_S = 365 * 86400;
export const SCHEDULE_MAX = 20;
export const RETRY_S = 900;
export const MAX_ATTEMPTS = 3;
export const MAX_MISSED = 3;
export const MAX_LATE_S = 6 * 3600;
/** Failures that will not fix themselves: the schedule is switched off at once. */
export const TERMINAL_CODES: ReadonlySet<string> = new Set(["UNKNOWN_PERMISSION", "PERMISSION_REVOKED", "PERMISSION_EXPIRED", "TOKEN_NOT_ALLOWLISTED", "SCHEDULE_EXCEEDS_CAP"]);

export type ScheduledResult = { ok: true; txHash: Hex } | { ok: false; code: string; /** not the schedule's fault: try again at the next tick, do not count it */ transient?: boolean };
export interface ScheduleView {
  id: string; permission: string; payee: string | null; token: string | null; amount: string; everySeconds: number;
  nextDue: string; lastRun: string | null; lastTx: string | null; enabled: boolean; missed: number; lastCode: string | null;
}
export interface SchedulerDeps {
  vault: Pick<VaultApi, "schedules" | "saveSchedule" | "deleteSchedule">;
  pipeline: { scheduledSpend(permissionId: string, amountBase: string): Promise<ScheduledResult> };
  audit: Pick<AuditLogger, "write">;
  now: () => number;
}
export type TickEvent = { schedule: string; outcome: "paid" | "failed" | "skipped" | "disabled" | "retry-later"; code?: string; txHash?: string };

/** A stored schedule the loop may act on: whole-second slot and interval in range, amount a positive base-unit integer. */
export const wellFormed = (s: Schedule): boolean =>
  Number.isSafeInteger(s.nextDue) && s.nextDue > 0 && Number.isSafeInteger(s.intervalSeconds)
  && s.intervalSeconds >= SCHEDULE_MIN_INTERVAL_S && s.intervalSeconds <= SCHEDULE_MAX_INTERVAL_S && /^[1-9][0-9]{0,77}$/.test(s.amount)
  && Number.isSafeInteger(s.attempts) && s.attempts >= 0 && Number.isSafeInteger(s.missed) && s.missed >= 0
  && (s.lastAttempt === null || Number.isFinite(s.lastAttempt));
/** The orchestrator's clock as the loop will use it, or null when it is not a usable unix time (then nothing runs). */
export const clockNow = (raw: number): number | null => (Number.isFinite(raw) && raw > 0 && raw < 2 ** 40 ? Math.floor(raw) : null);

/** The first slot strictly after `now` on this schedule's grid (nextDue + k * interval). */
export const nextSlotAfter = (s: Pick<Schedule, "nextDue" | "intervalSeconds">, now: number): number =>
  s.nextDue + s.intervalSeconds * (Math.floor(Math.max(0, now - s.nextDue) / s.intervalSeconds) + 1);

export class Scheduler {
  private busy = false;
  private clockBad = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private d: SchedulerDeps) {}

  /** One pass over every due schedule. Safe to call concurrently: a second call while one runs returns at once. */
  async tick(): Promise<TickEvent[]> {
    if (this.busy) return [];
    this.busy = true;
    const events: TickEvent[] = [];
    try {
      for (let s of this.d.vault.schedules()) {
        const now = clockNow(this.d.now());
        if (now === null) {
          // fail closed: no slot is due, none is skipped or counted; one audit line per bad stretch, not one per tick
          if (!this.clockBad) this.d.audit.write({ task: "T3", approval_id: null, verdict: { kind: "DENY", rule: "SCHEDULER_CLOCK_INVALID", reason: "the system clock is not a valid time; no scheduled payment runs until it is" }, source: "scheduler" });
          this.clockBad = true;
          break;
        }
        this.clockBad = false;
        if (!s.enabled) continue;
        if (!wellFormed(s)) {
          // a record the vault cannot even store back (e.g. a bad amount) is removed instead: it must never run
          try { this.d.vault.saveSchedule({ ...s, enabled: false, lastCode: "SCHEDULE_CORRUPT" }); } catch { this.d.vault.deleteSchedule(s.id); }
          this.log(s, "SCHEDULE_DISABLED", `${s.id} disabled: the stored schedule is not well formed`);
          events.push({ schedule: s.id, outcome: "disabled", code: "SCHEDULE_CORRUPT" });
          continue;
        }
        if (s.nextDue > now) continue;
        // retry gate: only for the slot that already had an attempt
        if (s.lastAttempt !== null && s.lastAttempt >= s.nextDue && now - s.lastAttempt < RETRY_S) continue;
        // too late to pay for this slot: skip it, never catch up
        if (now - s.nextDue > Math.min(MAX_LATE_S, s.intervalSeconds)) { events.push(this.endSlot(s, now, "SLOT_TOO_LATE", "skipped")); continue; }
        let r: ScheduledResult;
        try { r = await this.d.pipeline.scheduledSpend(s.permissionId, s.amount); } catch { r = { ok: false, code: "SCHEDULER_ERROR" }; }
        // the slot is closed with the clock read BEFORE the payment if the clock went bad (or backwards) meanwhile
        const after = clockNow(this.d.now());
        const at = after !== null && after >= now ? after : now;
        // the user may have deleted (or switched off) the schedule while the payment was in flight: never bring it back
        const cur = this.d.vault.schedules().find((x) => x.id === s.id);
        if (!cur) { events.push(r.ok ? { schedule: s.id, outcome: "paid", txHash: r.txHash } : { schedule: s.id, outcome: "failed", code: r.code }); continue; }
        if (!cur.enabled) s = { ...s, enabled: false };
        if (r.ok) {
          this.d.vault.saveSchedule({ ...s, lastRun: at, lastTx: r.txHash, lastAttempt: at, attempts: 0, missed: 0, lastCode: null, nextDue: nextSlotAfter(s, at) });
          events.push({ schedule: s.id, outcome: "paid", txHash: r.txHash });
        } else if (r.transient) {
          events.push({ schedule: s.id, outcome: "retry-later", code: r.code });   // not counted, not gated: the next tick tries again
        } else if (TERMINAL_CODES.has(r.code)) {
          this.d.vault.saveSchedule({ ...s, enabled: false, lastAttempt: at, lastCode: r.code });
          this.log(s, "SCHEDULE_DISABLED", `${s.id} disabled: ${r.code}`);
          events.push({ schedule: s.id, outcome: "disabled", code: r.code });
        } else if (s.attempts + 1 >= MAX_ATTEMPTS) {
          events.push(this.endSlot({ ...s, attempts: s.attempts + 1 }, at, r.code, "failed"));
        } else {
          this.d.vault.saveSchedule({ ...s, attempts: s.attempts + 1, lastAttempt: at, lastCode: r.code });
          events.push({ schedule: s.id, outcome: "failed", code: r.code });
        }
      }
    } finally { this.busy = false; }
    return events;
  }

  /** The slot ends WITHOUT a payment: move to the next slot, count it as missed, and disable after MAX_MISSED in a row. */
  private endSlot(s: Schedule, now: number, code: string, outcome: "skipped" | "failed"): TickEvent {
    const missed = s.missed + 1, disable = missed >= MAX_MISSED;
    this.d.vault.saveSchedule({ ...s, nextDue: nextSlotAfter(s, now), attempts: 0, missed, lastAttempt: now, lastCode: code, enabled: !disable });
    this.log(s, outcome === "skipped" ? "SCHEDULE_SKIPPED" : "SCHEDULE_MISSED", `${s.id}: slot not paid (${code}); ${missed} missed in a row${disable ? "; disabled" : ""}`);
    return { schedule: s.id, outcome: disable ? "disabled" : outcome, code };
  }
  private log(s: Schedule, rule: string, reason: string) {
    this.d.audit.write({ task: "T3", approval_id: null, verdict: { kind: "DENY", rule, reason }, source: "scheduler" });
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, intervalMs);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
