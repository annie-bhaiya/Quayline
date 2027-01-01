// Scheduled payments (V-031): the scheduler is a TRIGGER over a standing permission. These tests prove the triggering rules (once per slot,
// no catch-up, bounded retries, self-disable, one tick at a time) and that every run is still bounded by the permission, the payee's
// budget and the daily cap, and that only the approval window can create or delete a schedule. Fakes only; the real daemon is covered by
// packages/session-daemon.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Budget, StandingPermission } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { MAX_ATTEMPTS, MAX_LATE_S, MAX_MISSED, RETRY_S, SCHEDULE_MAX_INTERVAL_S, SCHEDULE_MIN_INTERVAL_S, Scheduler, clockNow, nextSlotAfter, wellFormed } from "../src/scheduler.ts";
import { createApiServer, listen } from "../src/server.ts";
import { newWindowTokens } from "../src/windowAuth.ts";
import { ALICE, ME, SESSION, USDC, FakeChain, FakeKernel, FakeSessionDaemon, FakeSim, FakeVault } from "./fakes.ts";

const T0 = 1_800_000_000;
const DAY = 86400;
const U = (n: number) => String(Math.round(n * 1_000_000));
const PERM: StandingPermission = {
  id: "perm:alice-ab12", delegate: SESSION, payee: ALICE, token: USDC.address, periodAmount: U(10), periodSeconds: 7 * DAY,
  startTs: T0 - DAY, expiryTs: T0 + 90 * DAY, delegationJson: JSON.stringify({ delegate: SESSION }), revoked: false, createdAt: T0 - DAY,
};

const homes: string[] = [];
function rig(o: { budgets?: Budget[]; perm?: Partial<StandingPermission> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "quayline-sched-")); homes.push(home);
  const vault = new FakeVault();
  vault.addContact({ label: "Alice", address: ALICE });
  vault.pol = { ...vault.pol, ...(o.budgets ? { budgets: o.budgets } : {}), dailyCap: { ...vault.pol.dailyCap, [USDC.address]: U(100000) } };
  vault.savePermission({ ...PERM, ...(o.perm ?? {}) });
  const clock = { now: T0 }; const now = () => clock.now;
  const kernel = new FakeKernel(); const daemon = new FakeSessionDaemon(kernel, now);
  const audit = new AuditLogger(home, () => new Date(clock.now * 1000));
  const p = new Pipeline({
    kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit, account: () => ME, chainId: 11155111, now, sessionDaemon: daemon,
    planner: { async plan() { throw new Error("no planner"); } }, reader: { async read() { return []; } },
  });
  const sched = new Scheduler({ vault, pipeline: p, audit, now });
  const auditLines = () => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  /** create the usual schedule: 2 USDC every day (7 runs per period = 14 > 10 would be refused, so 1 USDC) */
  const create = (over: Record<string, unknown> = {}) => p.createSchedule({ permission: PERM.id, amount: "1", intervalSeconds: DAY, ...over });
  return { p, vault, kernel, daemon, audit, sched, clock, create, auditLines, home };
}
const only = (r: ReturnType<typeof rig>) => r.vault.schedules()[0]!;

describe("createSchedule: refuses what could never keep its promise", () => {
  it("a valid schedule is stored, due now, with the amount in base units", () => {
    const r = rig(); const c = r.create();
    expect(c.ok).toBe(true);
    expect(only(r)).toMatchObject({ permissionId: PERM.id, amount: U(1), intervalSeconds: DAY, nextDue: T0, lastRun: null, enabled: true, attempts: 0, missed: 0 });
    expect(r.p.schedules()[0]).toMatchObject({ permission: PERM.id, payee: "Alice", token: "USDC", amount: "1", everySeconds: DAY, enabled: true });
  });
  it("unknown / revoked / expired permission, bad handle", () => {
    const r = rig();
    expect(r.create({ permission: "perm:nope" })).toMatchObject({ ok: false });
    expect(r.create({ permission: "contact:alice" })).toMatchObject({ ok: false });
    expect(r.create({ permission: 5 })).toMatchObject({ ok: false });
    r.vault.revokePermission(PERM.id); expect(r.create()).toMatchObject({ ok: false, reason: expect.stringMatching(/no active permission/) });
    const e = rig({ perm: { expiryTs: T0 - 1 } }); expect(e.create()).toMatchObject({ ok: false, reason: expect.stringMatching(/expired/) });
  });
  it("amount: positive, canonical, within the token's precision, not above the permission's cap per period", () => {
    const r = rig();
    for (const a of ["0", "-1", "1e3", "01", "1.1234567", "", 5, null]) expect(r.create({ amount: a }), String(a)).toMatchObject({ ok: false });
    expect(r.create({ amount: "10.01", intervalSeconds: 30 * DAY })).toMatchObject({ ok: false, reason: expect.stringMatching(/more than the permission's cap/) });
    expect(r.create({ amount: "10", intervalSeconds: 30 * DAY }).ok).toBe(true);
  });
  it("interval: whole seconds between 1 hour and 365 days", () => {
    const r = rig();
    for (const i of [0, 59, SCHEDULE_MIN_INTERVAL_S - 1, SCHEDULE_MAX_INTERVAL_S + 1, 1.5, "86400", null, undefined, NaN]) expect(r.create({ intervalSeconds: i }), String(i)).toMatchObject({ ok: false });
    expect(r.create({ intervalSeconds: SCHEDULE_MIN_INTERVAL_S, amount: "0.01" }).ok).toBe(true);   // 168 runs a week x 0.01 = 1.68 <= 10
  });
  it("too many runs per period for the cap: refused, with the arithmetic in the reason", () => {
    const r = rig();
    // every day for a 7-day period = 7 runs; 2 USDC x 7 = 14 > 10
    expect(r.create({ amount: "2" })).toMatchObject({ ok: false, reason: expect.stringMatching(/up to 7 payments/) });
    expect(r.create({ amount: "1.4" }).ok).toBe(true);                                             // 7 x 1.4 = 9.8
  });
  it("one schedule per permission; the first payment cannot be in the past or after expiry; startsAt is honoured", () => {
    const r = rig();
    expect(r.create({ startsAt: T0 - 1 })).toMatchObject({ ok: false });
    expect(r.create({ startsAt: PERM.expiryTs })).toMatchObject({ ok: false });
    expect(r.create({ startsAt: T0 + 3 * DAY }).ok).toBe(true);
    expect(only(r).nextDue).toBe(T0 + 3 * DAY);
    expect(r.create()).toMatchObject({ ok: false, reason: expect.stringMatching(/already has a schedule/) });
    expect(r.p.deleteSchedule(only(r).id)).toBe(true);
    expect(r.p.deleteSchedule("sched:gone")).toBe(false);
    expect(r.create().ok).toBe(true);
  });
});

describe("tick: when a payment is triggered", () => {
  it("not due -> nothing; due -> exactly one payment, recorded in the ledger as Mode B, and the slot moves forward", async () => {
    const r = rig(); r.create({ startsAt: T0 + 100 });
    expect(await r.sched.tick()).toEqual([]);
    expect(r.daemon.sent).toHaveLength(0);
    r.clock.now = T0 + 100;
    const ev = await r.sched.tick();
    expect(ev).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent).toHaveLength(1);
    expect(r.daemon.sent[0]).toMatchObject({ permission: PERM.id, amount: U(1), payee: ALICE });
    expect(r.vault.ledgerRows[0]).toMatchObject({ mode: "B", amount: U(1), approvalId: PERM.id });
    expect(only(r)).toMatchObject({ nextDue: T0 + 100 + DAY, lastRun: T0 + 100, attempts: 0, missed: 0, lastCode: null });
  });
  it("idempotent: a second tick, or a tick after a restart (a new Scheduler over the same vault), cannot pay the same slot again", async () => {
    const r = rig(); r.create();
    await r.sched.tick(); await r.sched.tick();
    await new Scheduler({ vault: r.vault, pipeline: r.p, audit: r.audit, now: () => r.clock.now }).tick();
    expect(r.daemon.sent).toHaveLength(1);
  });
  it("concurrent ticks: one pays, the other returns at once (no double payment, no second redeem in flight)", async () => {
    const r = rig(); r.create();
    const [a, b] = await Promise.all([r.sched.tick(), r.sched.tick()]);
    expect(r.daemon.sent).toHaveLength(1);
    expect([a.length, b.length].sort()).toEqual([0, 1]);
  });
  it("runs every slot of the grid, one per slot: 3 days later it has paid 3 times, not 4", async () => {
    const r = rig(); r.create();
    for (let d = 0; d < 3; d++) { r.clock.now = T0 + d * DAY; await r.sched.tick(); }
    expect(r.daemon.sent).toHaveLength(3);
    expect(only(r).nextDue).toBe(T0 + 3 * DAY);
  });
  it("never catches up: after a long outage the missed slots are skipped, not paid", async () => {
    const r = rig(); r.create();
    r.clock.now = T0 + 5 * DAY;                     // the orchestrator was off for 5 days
    expect(await r.sched.tick()).toMatchObject([{ outcome: "skipped", code: "SLOT_TOO_LATE" }]);
    expect(r.daemon.sent).toHaveLength(0);
    expect(only(r)).toMatchObject({ nextDue: T0 + 6 * DAY, missed: 1 });
    r.clock.now = T0 + 6 * DAY;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);   // the next slot runs normally and resets the count
    expect(only(r).missed).toBe(0);
  });
  it("a slot a little late (within the grace) is still paid, once", async () => {
    const r = rig(); r.create();
    r.clock.now = T0 + MAX_LATE_S - 1;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent).toHaveLength(1);
    expect(only(r).nextDue).toBe(T0 + DAY);
  });
  it("nextSlotAfter keeps the original grid", () => {
    expect(nextSlotAfter({ nextDue: T0, intervalSeconds: DAY }, T0)).toBe(T0 + DAY);
    expect(nextSlotAfter({ nextDue: T0, intervalSeconds: DAY }, T0 + 2.5 * DAY)).toBe(T0 + 3 * DAY);
  });
});

describe("tick: failures are bounded and visible", () => {
  it("a failed attempt is retried only after the retry delay, at most 3 times, then the slot is skipped", async () => {
    const r = rig({ budgets: [{ id: "b", contact: "contact:alice", token: USDC.address, amount: U(0.5), periodDays: 30, address: ALICE } as Budget] }); r.create();   // 1 USDC > the 0.5 budget
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "BUDGET_EXCEEDED" }]);
    expect(r.daemon.calls).toBe(0);                                  // refused before the daemon was called
    expect(await r.sched.tick()).toEqual([]);                        // retry gate
    r.clock.now = T0 + RETRY_S;     expect(await r.sched.tick()).toMatchObject([{ outcome: "failed" }]);
    r.clock.now = T0 + 2 * RETRY_S; expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "BUDGET_EXCEEDED" }]);   // 3rd attempt: slot ends
    expect(only(r)).toMatchObject({ nextDue: T0 + DAY, attempts: 0, missed: 1, lastCode: "BUDGET_EXCEEDED", enabled: true });
    expect(MAX_ATTEMPTS).toBe(3);
  });
  it("three missed slots in a row disable the schedule, and it stays disabled", async () => {
    const r = rig({ budgets: [{ id: "b", contact: "contact:alice", token: USDC.address, amount: U(0.5), periodDays: 30, address: ALICE } as Budget] }); r.create();
    for (let slot = 0; slot < MAX_MISSED; slot++) for (let a = 0; a < MAX_ATTEMPTS; a++) { r.clock.now = T0 + slot * DAY + a * RETRY_S; await r.sched.tick(); }
    expect(only(r)).toMatchObject({ enabled: false, missed: MAX_MISSED });
    r.clock.now = T0 + 10 * DAY; expect(await r.sched.tick()).toEqual([]);
    expect(r.auditLines().some((l) => l.verdict?.rule === "SCHEDULE_MISSED" && /disabled/.test(l.verdict.reason))).toBe(true);
  });
  it("terminal failures disable at once: revoked, expired, unknown permission", async () => {
    const r = rig(); r.create(); r.vault.revokePermission(PERM.id);
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "PERMISSION_REVOKED" }]);
    expect(only(r)).toMatchObject({ enabled: false, lastCode: "PERMISSION_REVOKED" });
    const e = rig(); e.create(); e.clock.now = PERM.expiryTs;
    expect(await e.sched.tick()).toMatchObject([{ outcome: "skipped" }]);   // too late for the slot AND expired: the slot is skipped first
  });
  it("PERIOD_CAP: when the permission's own cap for this period is used up, nothing is sent", async () => {
    const r = rig(); r.create({ amount: "1.4" });                       // 7 runs x 1.4 <= 10
    r.vault.recordSpend({ token: USDC.address, amount: U(9), to: ALICE, mode: "B", approvalId: PERM.id, ts: T0 - 10 });   // someone already used 9 of the 10 this period
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "PERIOD_CAP" }]);
    expect(r.daemon.sent).toHaveLength(0);
  });
  it("another spend decision holds the lock (V-028): the scheduled payment WAITS for it, nothing is sent meanwhile, then it pays once", async () => {
    const r = rig(); r.create();
    const release = await (r.p as any).spendLock();            // a Mode A approval / the user's own redeem is in progress
    let done = false;
    const tick = r.sched.tick().then((e) => { done = true; return e; });
    await new Promise((res) => setTimeout(res, 50));
    expect(done).toBe(false); expect(r.daemon.calls).toBe(0);   // waiting, not refused and not counted
    expect(only(r)).toMatchObject({ attempts: 0, missed: 0, lastAttempt: null });
    release();
    expect(await tick).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent).toHaveLength(1);
  });
  it("a missing session daemon is transient: not counted as a failure", async () => {
    const r = rig(); r.create();
    (r.p as any).d.sessionDaemon = undefined;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "retry-later", code: "SESSION_DAEMON_UNAVAILABLE" }]);
    expect(only(r)).toMatchObject({ attempts: 0, missed: 0, lastAttempt: null });
  });
});

describe("every run is still bounded (nothing here is a new way to spend)", () => {
  it("the payee's budget applies: payments up to the budget go through, the next is refused BUDGET_EXCEEDED before the daemon", async () => {
    const r = rig({ budgets: [{ id: "b", contact: "contact:alice", token: USDC.address, amount: U(2), periodDays: 30, address: ALICE } as Budget] }); r.create();
    r.clock.now = T0;            expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    r.clock.now = T0 + DAY;      expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);     // 2 of 2
    r.clock.now = T0 + 2 * DAY;  expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "BUDGET_EXCEEDED" }]);
    expect(r.daemon.sent).toHaveLength(2);
  });
  it("the daily cap applies (the session daemon's kernel gets spentToday)", async () => {
    const r = rig(); r.create();
    r.vault.pol = { ...r.vault.pol, dailyCap: { ...r.vault.pol.dailyCap, [USDC.address]: U(1) } };
    r.vault.recordSpend({ token: USDC.address, amount: U(1), to: "0x9999999999999999999999999999999999999999", mode: "A", approvalId: "0x" + "ab".repeat(32), ts: T0 - 60 });
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "DAILY_CAP" }]);
    expect(r.daemon.sent).toHaveLength(0);
  });
  it("a schedule cannot pay anyone but the permission's payee, in any token but its own: it only carries a permission id and an amount", async () => {
    const r = rig(); r.create();
    await r.sched.tick();
    expect(r.daemon.sent[0]).toMatchObject({ payee: ALICE });
    expect(Object.keys(only(r)).sort()).toEqual(["amount", "attempts", "createdAt", "enabled", "id", "intervalSeconds", "lastAttempt", "lastCode", "lastRun", "lastTx", "missed", "nextDue", "permissionId"]);
  });
  it("audit: the payment line says it was a scheduled payment, from source 'scheduler'", async () => {
    const r = rig(); r.create(); await r.sched.tick();
    const l = r.auditLines().find((x) => x.signed);
    expect(l).toMatchObject({ source: "scheduler" });
    expect(l.signed.data).toMatch(/scheduled payment/);
  });
  it("a scheduler has no way to run without the permission: deleting the schedule stops payments", async () => {
    const r = rig(); r.create(); r.p.deleteSchedule(only(r).id);
    expect(await r.sched.tick()).toEqual([]);
    expect(r.daemon.sent).toHaveLength(0);
  });
});

describe("HTTP: only the approval window can create or delete a schedule; the agent channel has no schedule route", () => {
  const r = rig();
  const T = newWindowTokens();
  const server = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: new FakeChain(), kernel: r.kernel, simulator: new FakeSim(), modelHealthy: async () => false, sessionDaemonHealthy: async () => true, now: () => r.clock.now, windowTokens: T });
  let base = "";
  const up = async () => { if (!base) base = `http://127.0.0.1:${await listen(server, 0)}`; return base; };
  afterAll(() => { server.close(); });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch((await up()) + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); return { status: res.status, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const APPROVAL = { origin: "http://127.0.0.1:5174", "x-quayline-token": T.approval };
  const body = { permission: PERM.id, amount: "1", everyDays: 1 };

  it("create: needs the approval window's Origin AND its token", async () => {
    expect((await call("POST", "/api/schedules", body)).status).toBe(403);                                                          // no Origin
    expect((await call("POST", "/api/schedules", body, { origin: "http://127.0.0.1:5173", "x-quayline-token": T.chat })).status).toBe(403);  // chat window
    expect((await call("POST", "/api/schedules", body, { origin: "http://127.0.0.1:5174", "x-quayline-token": T.chat })).status).toBe(401);  // forged Origin, wrong token
    expect((await call("POST", "/api/schedules", body, { "x-quayline-token": T.approval })).status).toBe(403);                              // token without the Origin
    expect(r.vault.schedules()).toHaveLength(0);
  });
  it("create from the approval window; bad terms are a 400 with the reason; list works from the chat window; delete is approval-only", async () => {
    expect((await call("POST", "/api/schedules", { ...body, amount: "5" }, APPROVAL))).toMatchObject({ status: 400 });             // 7 x 5 > 10
    const ok = await call("POST", "/api/schedules", body, APPROVAL);
    expect(ok).toMatchObject({ status: 200, json: { ok: true } });
    const list = await call("GET", "/api/schedules", undefined, { origin: "http://127.0.0.1:5173", "x-quayline-token": T.chat });
    expect(list.status).toBe(200); expect(list.json).toMatchObject([{ permission: PERM.id, amount: "1", everySeconds: DAY }]);
    expect(JSON.stringify(list.json)).not.toMatch(/0x[0-9a-fA-F]{40}/);
    const id = encodeURIComponent(ok.json.id);
    expect((await call("POST", `/api/schedules/${id}/delete`, {}, { origin: "http://127.0.0.1:5173", "x-quayline-token": T.chat })).status).toBe(403);
    expect((await call("POST", `/api/schedules/${id}/delete`, {}, APPROVAL)).status).toBe(200);
    expect(r.vault.schedules()).toHaveLength(0);
  });
  it("/api/agent/schedules does not exist, for any method", async () => {
    for (const m of ["GET", "POST", "DELETE", "PUT"]) expect((await call(m, "/api/agent/schedules", m === "GET" || m === "DELETE" ? undefined : {})).status, m).toBe(404);
    expect((await call("POST", "/api/agent/schedules/sched:x/delete", {})).status).toBe(404);
  });
});

// The orchestrator and its clock are TRUSTED for when to pay, so the loop is tested hard against a clock that misbehaves: it may delay or
// skip a payment, but it must never pay a slot twice, catch up, run on garbage, or resurrect a schedule the user removed.
describe("THE CLOCK: a misbehaving orchestrator clock can delay or skip, never double-pay", () => {
  it("clockNow: a positive finite unix time (floored), anything else is null", () => {
    expect(clockNow(T0)).toBe(T0);
    expect(clockNow(T0 + 0.9)).toBe(T0);
    for (const bad of [NaN, Infinity, -Infinity, 0, -1, 2 ** 40, Number.MAX_VALUE]) expect(clockNow(bad), String(bad)).toBeNull();
  });
  it("NaN / Infinity / 0 / negative / absurd clock: nothing runs, nothing is skipped or counted, ONE audit line per bad stretch; it recovers", async () => {
    const r = rig(); r.create();
    const before = JSON.stringify(r.vault.schedules());
    for (const bad of [NaN, Infinity, 0, -5, 2 ** 41, NaN]) { r.clock.now = bad; expect(await r.sched.tick(), String(bad)).toEqual([]); }
    expect(r.daemon.calls).toBe(0);
    expect(JSON.stringify(r.vault.schedules())).toBe(before);
    expect(r.auditLines().filter((l) => l.verdict?.rule === "SCHEDULER_CLOCK_INVALID")).toHaveLength(1);
    r.clock.now = T0;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    r.clock.now = NaN; await r.sched.tick();
    expect(r.auditLines().filter((l) => l.verdict?.rule === "SCHEDULER_CLOCK_INVALID")).toHaveLength(2);   // a new bad stretch is logged again
    expect(r.daemon.sent).toHaveLength(1);
  });
  it("a fractional clock is floored: the slot math stays in whole seconds", async () => {
    const r = rig(); r.create({ startsAt: T0 + 10 });
    r.clock.now = T0 + 9.999; expect(await r.sched.tick()).toEqual([]);
    r.clock.now = T0 + 10.5;  expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(Number.isInteger(only(r).nextDue) && Number.isInteger(only(r).lastRun!)).toBe(true);
  });
  it("the clock goes BACKWARDS after a payment: nothing is paid again until the next slot comes round", async () => {
    const r = rig(); r.create();
    r.clock.now = T0 + 60; await r.sched.tick();
    for (const t of [T0 - 3600, T0, T0 + 30, T0 + 60, T0 + DAY - 1]) { r.clock.now = t; expect(await r.sched.tick(), String(t - T0)).toEqual([]); }
    r.clock.now = T0 + DAY; expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent).toHaveLength(2);
  });
  it("the clock goes backwards WHILE a payment is in flight: the slot is still closed (nextDue moves forward), never left open to be paid again", async () => {
    const r = rig(); r.create();
    const orig = r.daemon.redeem.bind(r.daemon);
    r.daemon.redeem = async (x: any) => { const res = await orig(x); r.clock.now = T0 - 10 * DAY; return res; };
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(only(r)).toMatchObject({ nextDue: T0 + DAY, lastRun: T0 });
    r.daemon.redeem = orig;
    r.clock.now = T0 + 1; expect(await r.sched.tick()).toEqual([]);
  });
  it("the clock goes bad (NaN) WHILE a payment is in flight: the slot is closed with the time read before the payment", async () => {
    const r = rig(); r.create();
    const orig = r.daemon.redeem.bind(r.daemon);
    r.daemon.redeem = async (x: any) => { const res = await orig(x); r.clock.now = NaN; return res; };
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(only(r)).toMatchObject({ nextDue: T0 + DAY, lastRun: T0, lastAttempt: T0 });
  });
  it("a far jump FORWARD (years) then back: the one slot is skipped (no catch-up), then it waits on the far grid point; nothing extra is paid", async () => {
    const r = rig({ perm: { expiryTs: T0 + 10 * 365 * DAY } }); r.create();
    r.clock.now = T0 + 3 * 365 * DAY + 5;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "skipped", code: "SLOT_TOO_LATE" }]);
    expect(only(r).nextDue).toBe(T0 + (3 * 365 + 1) * DAY);
    for (let d = 0; d < 5; d++) { r.clock.now = T0 + d * DAY + 60; expect(await r.sched.tick()).toEqual([]); }
    expect(r.daemon.calls).toBe(0);
  });
  it("RANDOM WALK: 3000 ticks of a clock that jumps forwards, backwards and goes bad: every slot is paid at most once, slots only move forward", async () => {
    let seed = 0x5eed;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const r = rig({ perm: { periodAmount: U(1000), expiryTs: T0 + 3650 * DAY } }); r.create({ intervalSeconds: 3600 * 6, amount: "1" });
    const paidSlots: number[] = [];
    let lastDue = only(r).nextDue;
    let t = T0;
    for (let i = 0; i < 3000; i++) {
      const x = rnd();
      t = x < 0.55 ? t + Math.floor(rnd() * 3 * 3600)      // small steps forward
        : x < 0.75 ? t - Math.floor(rnd() * 2 * DAY)       // backwards
        : x < 0.85 ? t + Math.floor(rnd() * 20 * DAY)      // a big jump forward
        : x < 0.9 ? t + 0.5                                // fractional
        : t;                                               // same second again
      r.clock.now = rnd() < 0.03 ? NaN : t;
      const due = only(r).nextDue;
      const ev = await r.sched.tick();
      if (ev.some((e) => e.outcome === "paid")) paidSlots.push(due);
      expect(only(r).nextDue).toBeGreaterThanOrEqual(lastDue);
      lastDue = only(r).nextDue;
      if (!only(r).enabled) break;                         // three skipped slots in a row (big jumps) switch it off: also fine
    }
    expect(paidSlots.length).toBeGreaterThan(5);
    expect(new Set(paidSlots).size).toBe(paidSlots.length);           // no slot paid twice
    expect(r.daemon.sent).toHaveLength(paidSlots.length);
  });
});

describe("a stored schedule that is not well formed is never run", () => {
  it("wellFormed", () => {
    const ok: any = { nextDue: T0, intervalSeconds: DAY, amount: "1", attempts: 0, missed: 0, lastAttempt: null };
    expect(wellFormed(ok)).toBe(true);
    for (const bad of [{ nextDue: NaN }, { nextDue: Infinity }, { nextDue: 1.5 }, { nextDue: 0 }, { intervalSeconds: 0 }, { intervalSeconds: 59 }, { intervalSeconds: NaN },
      { intervalSeconds: SCHEDULE_MAX_INTERVAL_S + 1 }, { amount: "0" }, { amount: "1.5" }, { amount: "" }, { amount: "-1" }, { attempts: -1 }, { missed: NaN }, { lastAttempt: NaN }])
      expect(wellFormed({ ...ok, ...bad }), JSON.stringify(bad)).toBe(false);
  });
  it("NaN slot / zero interval -> disabled (SCHEDULE_CORRUPT), never paid; an unstorable record (bad amount) is removed", async () => {
    const r = rig(); r.create();
    const s = only(r);
    r.vault.scheds = [{ ...s, nextDue: NaN }];
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "SCHEDULE_CORRUPT" }]);
    expect(only(r)).toMatchObject({ enabled: false, lastCode: "SCHEDULE_CORRUPT" });
    r.vault.scheds = [{ ...s, intervalSeconds: 0 }];
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "SCHEDULE_CORRUPT" }]);
    r.vault.scheds = [{ ...s, amount: "1e6" }];
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "SCHEDULE_CORRUPT" }]);
    expect(r.vault.schedules()).toEqual([]);
    expect(r.daemon.calls).toBe(0);
  });
  it("an amount above the permission's cap per period (e.g. the permission was replaced) is disabled at once, not retried", async () => {
    const r = rig(); r.create({ amount: "1" });
    r.vault.scheds = [{ ...only(r), amount: U(11) }];
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "SCHEDULE_EXCEEDS_CAP" }]);
    expect(r.daemon.calls).toBe(0);
  });
});

describe("the ledger survives a clock that goes bad mid-payment", () => {
  it("the payment is recorded with the last good time, so it still counts toward the period cap", async () => {
    const r = rig(); r.create({ amount: "1.4" });
    const orig = r.daemon.redeem.bind(r.daemon);
    r.daemon.redeem = async (x: any) => { const res = await orig(x); r.clock.now = NaN; return res; };
    await r.sched.tick();
    expect(r.vault.ledgerRows[0]).toMatchObject({ ts: T0, amount: U(1.4), mode: "B" });
  });
});
