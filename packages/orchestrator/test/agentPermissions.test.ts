// V-015 / V-033: ongoing permissions over the agent channel. propose (grant_allowance via /api/agent/intent, optionally WITH schedule
// terms) -> the user grants it in the approval window (schedule terms bound into the approval id; "pay automatically" required) ->
// the orchestrator's scheduler pays through the full Mode B chain (permission, budget, daily cap, the session daemon's kernel and
// simulation, the onchain allowance) -> list -> revoke (a proposal the user confirms). The agent itself can never pay.
// Fakes only; the REAL session daemon + private kernel + Sepolia fork run in test/scheduler.daemon.test.ts.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { getAddress } from "viem";
import type { Contact, Intent, Schedule } from "../../shared/src/index.ts";
import { AGENT_MAX_PENDING, grantPeriods, periodWindow } from "../src/agent.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline, SCHEDULE_MAX_START_HOURS, grantDigest, parseAgentSchedule } from "../src/pipeline.ts";
import { MAX_LATE_S, RETRY_S, SCHEDULE_MAX, Scheduler } from "../src/scheduler.ts";
import { createApiServer, listen } from "../src/server.ts";
import { newWindowTokens } from "../src/windowAuth.ts";
import { ALICE, ATTACKER, BOB_K, ME, SESSION, USDC, FakeChain, FakeKernel, FakeSessionDaemon, FakeSim, FakeVault } from "./fakes.ts";
import { grantCaveats } from "./grantHelpers.ts";

const T0 = 1_800_000_000;
const DAY = 86400;
const CAROL = "0x5555555555555555555555555555555555555555";
const ROOT = "0x" + "ff".repeat(32);
const RAW_ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const C = (id: string, label: string, address: string): Contact => ({ id, label, address: address as any, prov: "ADDRESS_BOOK", confirmed: true });
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const G = (p: Partial<Intent> = {}): Intent => I({ action: "grant_allowance", to: "contact:alice", amount: "10", token: "USDC", period_days: 7, duration_days: 30, ...p });
/** "Pay Alice 2 USDC per day for 30 days": a 2 USDC / 1 day permission for 30 days, with 2 USDC paid every day from the start. */
const DAILY = G({ amount: "2", period_days: 1, duration_days: 30 });
const DAILY_S = { amount: "2", every_days: 1 };
const isoAt = (t: number) => new Date(t * 1000).toISOString();

const homes: string[] = [];
function rig(o: { chatIntent?: Intent } = {}) {
  const home = mkdtempSync(join(tmpdir(), "quayline-agentperm-")); homes.push(home);
  const vault = new FakeVault();
  for (const c of [C("contact:alice", "Alice", ALICE), C("contact:bob-kumar", "Bob Kumar", BOB_K)]) vault.addContact(c);
  const clock = { now: T0, chain: null as number | null };
  const now = () => clock.now;
  const kernel = new FakeKernel(); const sim = new FakeSim(); const chain = new FakeChain();
  // the daemon's clock is the CHAIN's (block time); it follows the orchestrator's unless a test sets clock.chain
  const daemon = new FakeSessionDaemon(kernel, () => clock.chain ?? clock.now);
  const audit = new AuditLogger(home, () => new Date(clock.now * 1000));
  const p = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now, sessionDaemon: daemon,
    planner: { async plan() { if (o.chatIntent) return o.chatIntent; throw new Error("the planner must never run on the agent path"); } },
    reader: { async read() { return []; } },
  });
  const sched = new Scheduler({ vault, pipeline: p, audit, now });
  /** TEST-ONLY human stand-in: approve in the approval window (+ "pay automatically" when asked), then a fake MetaMask ERC-7715 grant. */
  const userGrants = async (approvalId: string, acceptSchedule?: boolean) => {
    const v = p.getApproval(approvalId)!;
    const ap = await p.approve(approvalId, v.confirm.type === "amount" ? v.decoded.amount : v.confirm.type === "last4" ? v.decoded.toChecksum!.slice(-4) : undefined, acceptSchedule === undefined ? {} : { acceptSchedule });
    if (!ap.ok) return { ok: false as const, reason: ap.reason };
    const ctx = encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234", caveats: grantCaveats(v.typedData!) } as any]);
    return p.grantConfirmed({ approvalId, permissionsContext: ctx, delegationManager: ME, grants: [] });
  };
  /** propose through the agent channel (with schedule terms if given) and let the user grant it */
  const granted = async (intent: Intent = G(), schedule?: Record<string, unknown>) => {
    const t = await p.agentIntent({ intent, skill: "propose_permission", ...(schedule ? { schedule } : {}) });
    expect(t.status, JSON.stringify(t.verdict)).toBe("pending_approval");
    const g = await userGrants(t.approval!.approvalId, schedule ? true : undefined);
    expect(g.ok, (g as any).reason).toBe(true);
    return { approvalId: t.approval!.approvalId, perm: (g as any).permissionId as string, scheduleId: (g as any).scheduleId as string | undefined, grant: g as any };
  };
  /** TEST-ONLY human stand-in: approve a revoke and "mine" its disableDelegation */
  const userConfirmsRevoke = async (approvalId: string) => {
    const ap = await p.approve(approvalId);
    expect(ap.ok, ap.reason).toBe(true);
    const h = ("0x" + "cd".repeat(32)) as `0x${string}`;
    chain.txs.set(h, { from: ME, to: ap.tx!.to, value: 0n, input: ap.tx!.data });
    const sg = await p.signed(approvalId, { txHash: h });
    expect(sg.ok, sg.reason).toBe(true);
  };
  const lines = () => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  const schedOf = (perm: string): Schedule | undefined => vault.schedules().find((s) => s.permissionId === perm);
  return { p, vault, kernel, sim, chain, daemon, audit, home, clock, sched, userGrants, granted, userConfirmsRevoke, lines, schedOf };
}

describe("pure helpers", () => {
  it("periods and worst case: ceil(duration / period); period windows start at the grant's start", () => {
    expect(grantPeriods(7 * DAY, T0, T0 + 30 * DAY)).toBe(5);
    expect(grantPeriods(7 * DAY, T0, T0 + 28 * DAY)).toBe(4);
    expect(grantPeriods(30 * DAY, T0, T0 + 7 * DAY)).toBe(1);
    expect(periodWindow({ startTs: T0, periodSeconds: 7 * DAY }, T0 + 8 * DAY)).toEqual({ start: T0 + 7 * DAY, end: T0 + 14 * DAY });
  });
  it("parseAgentSchedule: exactly amount / every_days / starts_in_hours, whole numbers in range, nothing else", () => {
    expect(parseAgentSchedule({ amount: "2", every_days: 1 })).toEqual({ ok: true, value: { amount: "2", every_days: 1, starts_in_hours: 0 } });
    expect(parseAgentSchedule({ amount: "2", every_days: 7, starts_in_hours: SCHEDULE_MAX_START_HOURS }).ok).toBe(true);
    for (const bad of [null, [], "2/day", { amount: 2, every_days: 1 }, { amount: "2" }, { amount: "2", every_days: 0 }, { amount: "2", every_days: 366 }, { amount: "2", every_days: 1.5 },
      { amount: "2", every_days: "1" }, { amount: "2", every_days: 1, starts_in_hours: -1 }, { amount: "2", every_days: 1, starts_in_hours: SCHEDULE_MAX_START_HOURS + 1 },
      { amount: "2", every_days: 1, starts_in_hours: 0.5 }, { amount: "2", every_days: 1, to: ATTACKER }, { amount: "2", every_days: 1, permission: "perm:x" }])
      expect(parseAgentSchedule(bad).ok, JSON.stringify(bad)).toBe(false);
  });
  it("the grant digest covers the schedule terms: any change gives another digest (so another approval id)", () => {
    const gr = { chainId: 1, expiry: 2, signer: { type: "account", data: { address: SESSION } }, permission: { type: "erc20-token-periodic", data: { periodAmount: "1" } }, payee: ALICE } as any;
    const t = { amount: "2000000", intervalSeconds: DAY, firstAt: T0 };
    const d = new Set([grantDigest(gr), grantDigest(gr, t), grantDigest(gr, { ...t, amount: "2000001" }), grantDigest(gr, { ...t, intervalSeconds: 2 * DAY }), grantDigest(gr, { ...t, firstAt: T0 + 1 })]);
    expect(d.size).toBe(5);
    expect(grantDigest(gr, { firstAt: T0, intervalSeconds: DAY, amount: "2000000" })).toBe(grantDigest(gr, t));   // canonical (JCS): key order does not matter
  });
});

describe("propose_permission without a schedule: a permission only; nothing is paid automatically and the agent cannot pay", () => {
  it("contact payee -> pending Mode B grant; the window states payee, cap, end date, worst case, and that nothing pays by itself", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: G(), skill: "propose_permission" });
    expect(t.status).toBe("pending_approval");
    const a = t.approval!;
    expect(a).toMatchObject({ kind: "grant", mode: "B" });
    expect(a.schedule).toBeUndefined();
    expect(a.typedData).toMatchObject({ payee: ALICE, expiry: T0 + 30 * DAY, permission: { data: { periodAmount: "10000000", periodDuration: 7 * DAY, startTime: T0 } } });
    expect(a.decoded.grant).toMatchObject({ periodAmount: "10 USDC", periodDays: 7, durationDays: 30, periods: 5, worstCaseTotal: "50 USDC" });
    expect(a.agentGrant!.summary).toContain(`"Alice" ${getAddress(ALICE)}`);   // label + the full checksummed address
    expect(a.agentGrant!.summary).toMatch(/up to 10 USDC every 7 day\(s\) until 2027-02-14T08:00:00.000Z \(worst case 50 USDC/);
    expect(a.agentGrant!.summary).toMatch(/No payment is made automatically and the agent cannot pay from it/);
    expect(a.warnings.some((w) => /connected agent \(MCP tool propose_permission\)/.test(w))).toBe(true);
    expect(r.p.approvalStatus(a.approvalId)).toMatchObject({ state: "pending", kind: "grant" });
    expect(r.lines().find((l) => l.approval_id === a.approvalId)).toMatchObject({ task: "T3", source: "agent", skill: "propose_permission" });
    // granted: a permission, no schedule
    const g = await r.userGrants(a.approvalId);
    expect(g).toMatchObject({ ok: true });
    expect((g as any).scheduleId).toBeUndefined();
    expect(r.vault.schedules()).toEqual([]);
    expect(await r.sched.tick()).toEqual([]);
    expect(r.daemon.calls).toBe(0);
  });
  it("every term is required on the agent channel: nothing defaulted (no `period_days ?? 0`)", async () => {
    const go = async (i: Intent) => (await rig().p.agentIntent({ intent: i })).verdict?.rule;
    expect(await go(G({ period_days: null }))).toBe("SLOT_PERIOD");
    expect(await go(G({ duration_days: null }))).toBe("SLOT_DURATION");
    expect(await go(G({ amount: null }))).toBe("SLOT_AMOUNT");
    expect(await go(G({ token: null }))).toBe("SLOT_TOKEN");
    expect(await go(G({ to: null }))).toBe("SLOT_TO");
    expect(await go({ ...G(), period_days: 0 } as Intent)).toBe("INTENT_INVALID");        // contract range 1..365
    expect(await go({ ...G(), period_days: 7.5 } as unknown as Intent)).toBe("INTENT_INVALID");
    expect((await rig().p.agentIntent({ intent: G({ token: "ETH", amount: "0.01" }) })).status).toBe("pending_approval");   // V-022: native ETH is supported
    expect(await go(G({ amount: "1.1234567" }))).toBe("AMOUNT_PRECISION");
    expect(await go(G({ amount: "60" }))).toBe("PER_TX_CAP");                              // kernel cap on the per-period amount
    expect(await go(G({ period_days: 60 }))).toBe("GRANT_PERIOD");                        // policy: max 30-day period
    expect(await go(G({ duration_days: 120 }))).toBe("GRANT_EXPIRY");                     // policy: max 90 days
  });
  it("ATTACK: saved name + a different address as payee -> RECIPIENT_MISMATCH, nothing pending; raw address -> UNTRUSTED (typed confirmation)", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: G({ to: ATTACKER }), claimedName: "Alice" });
    expect(t).toMatchObject({ status: "denied", verdict: { rule: "RECIPIENT_MISMATCH" } });
    expect(r.p.pendingApprovals()).toEqual([]);
    const u = await r.p.agentIntent({ intent: G({ to: CAROL, amount: "5" }), claimedName: "Carol" });
    expect(u.approval!.decoded).toMatchObject({ toProv: "UNTRUSTED" });
    expect(u.approval!.decoded.toLabel).toBeUndefined();
    expect(u.approval!.confirm.type).toBe("last4");
    expect(u.approval!.warnings.some((w) => /payee address was supplied by the agent/.test(w))).toBe(true);
  });
});

describe("propose_permission WITH a schedule: the agent proposes the terms, the user approves them with the grant", () => {
  it("'Pay Alice 2 USDC per day for 30 days' -> one approval: the permission AND the payments (amount, interval, first payment, count, total)", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: DAILY, skill: "propose_permission", schedule: DAILY_S });
    expect(t.status, JSON.stringify(t.verdict)).toBe("pending_approval");
    const a = t.approval!;
    expect(a.schedule).toEqual({ amount: "2 USDC", everyDays: 1, firstAt: isoAt(T0), payments: 30, total: "60 USDC" });
    expect(a.typedData).toMatchObject({ expiry: T0 + 30 * DAY, permission: { data: { periodAmount: "2000000", periodDuration: DAY, startTime: T0 } } });
    expect(a.agentGrant!.summary).toMatch(/AUTOMATIC PAYMENTS/);
    expect(a.agentGrant!.summary).toMatch(/this app \(not the agent\) pays "Alice" 0x[0-9a-fA-F]{40} 2 USDC every 1 day\(s\), first at 2027-01-15T08:00:00.000Z, at most 30 payment\(s\) = 60 USDC in total/);
    expect(a.agentGrant!.summary).toMatch(/The agent cannot pay from it/);
    expect(a.warnings.join(" ")).toMatch(/Automatic payments: 2 USDC every 1 day\(s\).*Tick "pay automatically"/);
    // the schedule terms are bound into the approval id: the same grant without them has another id
    const plain = await rig().p.agentIntent({ intent: DAILY, skill: "propose_permission" });
    expect(plain.approval!.approvalId).not.toBe(a.approvalId);
  });
  it("starts_in_hours: the permission starts with the first payment and lasts duration_days from there", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: DAILY, skill: "propose_permission", schedule: { ...DAILY_S, starts_in_hours: 48 } });
    const a = t.approval!;
    expect(a.typedData).toMatchObject({ expiry: T0 + 2 * DAY + 30 * DAY, permission: { data: { startTime: T0 + 2 * DAY } } });
    expect(a.schedule).toMatchObject({ firstAt: isoAt(T0 + 2 * DAY), payments: 30 });
  });
  it("terms that could never be kept inside the permission are refused, and nothing is pending", async () => {
    const go = async (intent: Intent, schedule: unknown) => {
      const r = rig(); const t = await r.p.agentIntent({ intent, schedule, skill: "propose_permission" });
      if (t.status === "pending_approval") return undefined;
      expect(r.p.pendingApprovals()).toEqual([]);          // refused: nothing reaches the approval window
      return t.verdict?.rule;
    };
    expect(await go(G(), { amount: "11", every_days: 7 })).toBe("SCHEDULE_EXCEEDS_CAP");                 // one payment > the cap per period
    expect(await go(G(), { amount: "2", every_days: 1 })).toBe("SCHEDULE_EXCEEDS_CAP");                  // 7 payments x 2 = 14 > 10 per 7 days
    expect(await go(G(), { amount: "1.4", every_days: 1 })).toBeUndefined();                             // 7 x 1.4 = 9.8: fine (pending)
    expect(await go(G(), { amount: "1", every_days: 3 })).toBe("SCHEDULE_PERIOD_MISMATCH");              // 3 and 7 do not nest
    expect(await go(G(), { amount: "10", every_days: 14 })).toBeUndefined();                             // every 2nd period: fine
    expect(await go(G(), { amount: "1.1234567", every_days: 7 })).toBe("SCHEDULE_AMOUNT_PRECISION");
    expect(await go(G(), { amount: "0", every_days: 7 })).toBe("SCHEDULE_INVALID");
    expect(await go(G(), { amount: "1", every_days: 7, to: ATTACKER })).toBe("SCHEDULE_INVALID");          // no payee / token / permission in a schedule
    expect(await go(G(), { amount: "1", every_days: 0 })).toBe("SCHEDULE_INVALID");
    expect(await go(G(), "every day")).toBe("SCHEDULE_INVALID");
    expect(await go(I({ to: "contact:alice", amount: "1", token: "USDC" }), DAILY_S)).toBe("SCHEDULE_NOT_SUPPORTED");   // only with a grant
  });
  it("a secret in the schedule is caught by the secret filter like any other agent string", async () => {
    const r = rig();
    const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const t = await r.p.agentIntent({ intent: G(), schedule: { amount: seed, every_days: 7 }, skill: "propose_permission" });
    expect(t.status).toBe("secret_blocked");
    expect(JSON.stringify(r.lines())).not.toContain("abandon ability");
  });
  it(`at most ${SCHEDULE_MAX} schedules: a proposal beyond that is refused SCHEDULE_LIMIT`, async () => {
    const r = rig();
    for (let i = 0; i < SCHEDULE_MAX; i++) r.vault.saveSchedule({ id: `sched:x-${i}`, permissionId: `perm:x-${i}`, amount: "1", intervalSeconds: DAY, nextDue: T0 + 99 * DAY, lastRun: null, lastTx: null, lastAttempt: null, attempts: 0, missed: 0, lastCode: null, enabled: true, createdAt: T0 });
    expect((await r.p.agentIntent({ intent: DAILY, schedule: DAILY_S })).verdict?.rule).toBe("SCHEDULE_LIMIT");
  });
  it("approve: the user must tick 'pay automatically' (acceptSchedule: true); it cannot be smuggled onto other approvals", async () => {
    const r = rig({ chatIntent: G() });
    const t = await r.p.agentIntent({ intent: DAILY, schedule: DAILY_S, skill: "propose_permission" });
    const id = t.approval!.approvalId;
    expect(await r.p.approve(id)).toMatchObject({ ok: false, reason: expect.stringMatching(/pay automatically/) });
    expect(await r.p.approve(id, undefined, { acceptSchedule: false })).toMatchObject({ ok: false });
    expect(await r.p.approve(id, undefined, { acceptSchedule: "yes" as any })).toMatchObject({ ok: false });
    expect(r.p.approvalStatus(id)).toMatchObject({ state: "pending" });
    // not on a grant without schedule terms, a chat grant or a transfer
    const plain = await r.p.agentIntent({ intent: G({ amount: "5" }), skill: "propose_permission" });
    expect((await r.p.approve(plain.approval!.approvalId, undefined, { acceptSchedule: true })).ok).toBe(false);
    const chat = await r.p.turn({ text: "let Alice spend 10 USDC per week for a month" });
    expect(chat.approval!.schedule).toBeUndefined();
    expect((await r.p.approve(chat.approval!.approvalId, "10", { acceptSchedule: true })).ok).toBe(false);
    const tx = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "1", token: "USDC" }) });
    expect((await r.p.approve(tx.approval!.approvalId, undefined, { acceptSchedule: true })).ok).toBe(false);
    // the approved terms are exactly the bound ones: changing them in memory after the approval was shown fails the binding
    const rec = (r.p as any).recs.get(id.toLowerCase());
    rec.schedule = { ...rec.schedule, amount: "2000001" };
    expect(await r.p.approve(id, undefined, { acceptSchedule: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/changed after the approval was shown/) });
    expect(r.p.approvalStatus(id)).toMatchObject({ state: "expired" });
  });
  it("granted -> the schedule exists with the approved terms and the approval id; the audit log records what the user authorised", async () => {
    const r = rig();
    const g = await r.granted(DAILY, DAILY_S);
    expect(g.scheduleId).toMatch(/^sched:alice-[0-9a-f]{4}-[0-9a-f]{4}$/);
    expect(r.schedOf(g.perm)).toMatchObject({ id: g.scheduleId, amount: "2000000", intervalSeconds: DAY, nextDue: T0, enabled: true, approvalId: g.approvalId, missed: 0, attempts: 0 });
    expect(r.vault.permissions()[0]).toMatchObject({ id: g.perm, source: "agent", startTs: T0, periodAmount: "2000000", periodSeconds: DAY });
    expect((r.vault.permissions()[0] as any).agentSpend).toBeUndefined();
    const auth = r.lines().find((l) => l.approval_id === g.approvalId && l.user_authorised && l.user_authorised.automatic_payments);
    expect(auth.user_authorised.automatic_payments).toBe(`2 USDC every 1 day(s) from ${isoAt(T0)}, up to 30 (60 USDC)`);
    expect(r.lines().find((l) => l.approval_id === g.approvalId && l.signed).signed.data).toMatch(new RegExp(`scheduled payments ${g.scheduleId}`));
    expect(r.lines().some((l) => l.verdict?.rule === "SCHEDULE_CREATED" && l.approval_id === g.approvalId && /terms approved with the grant/.test(l.verdict.reason))).toBe(true);
  });
  it("confirmed late (after the grace): the first slot of the SAME grid that is still on time; missed slots are never paid", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: DAILY, schedule: DAILY_S, skill: "propose_permission" });
    expect((await r.p.approve(t.approval!.approvalId, undefined, { acceptSchedule: true })).ok).toBe(true);
    r.clock.now = T0 + MAX_LATE_S - 1;                        // the wallet grant arrives within the grace: the approved first slot stands
    const c1 = encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234", caveats: grantCaveats(t.approval!.typedData!) } as any]);
    const ok = await r.p.grantConfirmed({ approvalId: t.approval!.approvalId, permissionsContext: c1, delegationManager: ME, grants: [] });
    expect(r.schedOf(ok.permissionId!)!.nextDue).toBe(T0);
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);   // a little late, still on time: paid once
    const r2 = rig();
    const t2 = await r2.p.agentIntent({ intent: DAILY, schedule: DAILY_S, skill: "propose_permission" });
    expect((await r2.p.approve(t2.approval!.approvalId, undefined, { acceptSchedule: true })).ok).toBe(true);
    r2.clock.now = T0 + MAX_LATE_S + 1;                       // the wallet took too long: the T0 slot is gone
    const ctx = encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234", caveats: grantCaveats(t2.approval!.typedData!) } as any]);
    const gc = await r2.p.grantConfirmed({ approvalId: t2.approval!.approvalId, permissionsContext: ctx, delegationManager: ME, grants: [] });
    expect(gc.ok).toBe(true);
    expect(r2.schedOf(gc.permissionId!)!.nextDue).toBe(T0 + DAY);
  });
  it("no slot left before the permission expires: the permission is still stored (it is live onchain), the schedule is not, and the log says so", async () => {
    const r = rig();
    const t = await r.p.agentIntent({ intent: G({ amount: "2", period_days: 1, duration_days: 1 }), schedule: DAILY_S, skill: "propose_permission" });
    expect((await r.p.approve(t.approval!.approvalId, undefined, { acceptSchedule: true })).ok).toBe(true);
    r.clock.now = T0 + DAY;
    const ctx = encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234", caveats: grantCaveats(t.approval!.typedData!) } as any]);
    const gc = await r.p.grantConfirmed({ approvalId: t.approval!.approvalId, permissionsContext: ctx, delegationManager: ME, grants: [] });
    expect(gc).toMatchObject({ ok: true, scheduleError: expect.stringMatching(/no payment slot is left/) });
    expect(r.vault.permissions()).toHaveLength(1);
    expect(r.vault.schedules()).toEqual([]);
    expect(r.lines().some((l) => l.verdict?.rule === "SCHEDULE_NOT_CREATED")).toBe(true);
  });
});

describe("the scheduler pays what the user approved, through the full Mode B check chain", () => {
  it("30 days of 'pay Alice 2 USDC per day': exactly 30 payments of 2 USDC to the pinned payee, then it stops (60 USDC, the approved total)", async () => {
    const r = rig();
    const g = await r.granted(DAILY, DAILY_S);
    for (let d = 0; d <= 31; d++) {
      r.clock.now = T0 + d * DAY + 60;                         // a minute after each slot
      await r.sched.tick(); await r.sched.tick();             // a second tick in the same slot never pays again
    }
    expect(r.daemon.sent).toHaveLength(30);
    expect(r.daemon.sent.every((s) => s.payee === ALICE && s.amount === "2000000" && s.permission === g.perm)).toBe(true);
    expect(r.vault.ledgerRows.filter((l) => l.mode === "B").reduce((a, l) => a + BigInt(l.amount), 0n)).toBe(60_000_000n);
    expect(r.schedOf(g.perm)).toMatchObject({ enabled: false, lastCode: "PERMISSION_EXPIRED" });
    expect(r.kernel.calls.filter((c) => c === "checkRedemption")).toHaveLength(30);   // the daemon's kernel saw every one
    const pay = r.lines().filter((l) => l.signed?.data?.startsWith(`redeem ${g.perm}`));
    expect(pay).toHaveLength(30);
    expect(pay.every((l) => l.source === "scheduler" && /scheduled payment the user approved/.test(l.signed.data))).toBe(true);
  });
  it("the payee's budget: refused BUDGET_EXCEEDED before the session daemon is ever called", async () => {
    const r = rig(); const g = await r.granted(DAILY, DAILY_S);
    r.vault.pol = { ...r.vault.pol, budgets: [{ id: "alice", contact: "contact:alice", token: USDC.address, amount: "3000000", periodDays: 30 }] };
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    r.clock.now = T0 + DAY;
    const calls = r.daemon.calls;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "BUDGET_EXCEEDED" }]);   // 2 + 2 > 3
    expect(r.daemon.calls).toBe(calls);
    expect(r.schedOf(g.perm)).toMatchObject({ attempts: 1, lastCode: "BUDGET_EXCEEDED" });
  });
  it("the daily cap: the daemon's kernel refuses (DAILY_CAP); other spending today counts", async () => {
    const r = rig(); await r.granted(DAILY, DAILY_S);
    r.vault.pol = { ...r.vault.pol, dailyCap: { ...r.vault.pol.dailyCap, [USDC.address]: "3000000" } };
    r.vault.recordSpend({ token: USDC.address, amount: "2000000", to: BOB_K, mode: "A", approvalId: "0x" + "ab".repeat(32), ts: T0 - 60 });
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "DAILY_CAP" }]);
    expect(r.daemon.sent).toHaveLength(0);
  });
  it("defence in depth: if the orchestrator's ledger is wrong, the daemon (onchain allowance, simulation) still refuses before signing", async () => {
    const r = rig(); const g = await r.granted(G(), { amount: "5", every_days: 7 });
    expect((await r.p.redeemPermission(g.perm, "6")).ok).toBe(true);   // the user paid 6 by hand this period
    r.vault.ledgerRows.length = 0;                                     // ... and the orchestrator "forgets" it
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "SIM_REVERTED" }]);   // 6 + 5 > 10 onchain
    expect(r.daemon.sent).toHaveLength(1);
  });
  it("THE CLOCK: an orchestrator clock running ahead of the chain cannot pay a period twice (the onchain allowance is per CHAIN period)", async () => {
    const r = rig(); const g = await r.granted(DAILY, DAILY_S);
    r.clock.chain = T0 + 60;
    r.clock.now = T0 + 60;              expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    r.clock.now = T0 + DAY + 60;        // the orchestrator thinks a day passed; the chain is still in the first period
    expect(await r.sched.tick()).toMatchObject([{ outcome: "failed", code: "SIM_REVERTED" }]);
    expect(r.daemon.sent).toHaveLength(1);
    r.clock.chain = T0 + DAY + 60;      // the chain catches up: the retry pays
    r.clock.now = T0 + DAY + 60 + RETRY_S;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent).toHaveLength(2);
    expect(r.schedOf(g.perm)!.nextDue).toBe(T0 + 2 * DAY);
  });
  it("THE CLOCK: past expiry by the chain's clock the daemon refuses even if the orchestrator's clock says otherwise", async () => {
    const r = rig(); const g = await r.granted(G({ amount: "2", period_days: 1, duration_days: 2 }), DAILY_S);
    r.clock.chain = T0 + 2 * DAY;       // expired onchain
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "PERMISSION_EXPIRED" }]);
    expect(r.daemon.sent).toHaveLength(0);
    expect(r.schedOf(g.perm)!.enabled).toBe(false);
  });
  it("a revoke the user approved stops the schedule at once (before the disableDelegation is mined); a deleted schedule stops too", async () => {
    const r = rig(); const g = await r.granted(DAILY, DAILY_S);
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    const rv = await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: g.perm }), skill: "revoke_permission" });
    expect(rv.approval!.decoded.descriptor).toMatch(/its scheduled payments stop too/);
    expect((await r.p.approve(rv.approval!.approvalId)).ok).toBe(true);
    r.clock.now = T0 + DAY;
    expect(await r.sched.tick()).toMatchObject([{ outcome: "disabled", code: "PERMISSION_REVOKED" }]);
    const r2 = rig(); const g2 = await r2.granted(DAILY, DAILY_S);
    expect(r2.p.deleteSchedule(g2.scheduleId!)).toBe(true);
    expect(await r2.sched.tick()).toEqual([]);
    expect(r2.daemon.calls).toBe(0);
    // the permission itself is untouched: the user can still pay from it by hand (way 2)
    expect((await r2.p.redeemPermission(g2.perm, "2")).ok).toBe(true);
  });
  it("one payment in flight: the user's own redeem and a scheduled payment never overlap (the second waits for the spend lock)", async () => {
    const r = rig(); const g = await r.granted(G(), { amount: "5", every_days: 7 });
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const orig = r.daemon.redeem.bind(r.daemon);
    let entered = 0;
    r.daemon.redeem = async (x: any) => { entered++; await gate; return orig(x); };
    const manual = r.p.redeemPermission(g.perm, "1");
    await new Promise((res) => setTimeout(res, 20));             // the manual redeem is inside the daemon, holding the lock
    expect(entered).toBe(1);
    const tick = r.sched.tick();
    await new Promise((res) => setTimeout(res, 50));
    expect(entered).toBe(1);                                     // the scheduled payment has not reached the daemon yet
    release(); expect((await manual).ok).toBe(true);
    expect(await tick).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent.map((s) => s.amount)).toEqual(["1000000", "5000000"]);
  });
  it("the user deletes the schedule while its payment is in flight: the payment completes, the schedule is NOT brought back", async () => {
    const r = rig(); const g = await r.granted(DAILY, DAILY_S);
    const orig = r.daemon.redeem.bind(r.daemon);
    r.daemon.redeem = async (x: any) => { r.p.deleteSchedule(g.scheduleId!); return orig(x); };
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(r.vault.schedules()).toEqual([]);
  });
  it("native ETH: the same flow pays ETH to the pinned payee", async () => {
    const r = rig();
    const g = await r.granted(G({ token: "ETH", amount: "0.05", period_days: 7 }), { amount: "0.05", every_days: 7 });
    expect(r.p.getApproval(g.approvalId)!.schedule).toMatchObject({ amount: "0.05 ETH", payments: 5, total: "0.25 ETH" });
    expect(await r.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    expect(r.daemon.sent[0]).toMatchObject({ payee: ALICE, amount: "50000000000000000" });
    expect(r.vault.ledger()[0]).toMatchObject({ token: "0x0000000000000000000000000000000000000000", mode: "B" });
  });
});

describe("the agent can never pay", () => {
  it("the pipeline has no agent spend method and the approval has no 'agent may spend' choice", () => {
    const r = rig();
    expect((r.p as any).agentSpend).toBeUndefined();
  });
});

describe("revoke_permission path: a proposal the user confirms; not silent, not spammable, not blockable", () => {
  it("proposal -> pending tx approval (disableDelegation, from the delegator) with an agent warning; repeat returns the same one", async () => {
    const r = rig();
    const { perm } = await r.granted();
    const a = await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }), skill: "revoke_permission" });
    expect(a.status).toBe("pending_approval");
    expect(a.approval).toMatchObject({ kind: "tx", mode: "A", verdict: { kind: "ALLOW", rule: "REVOKE_OK" }, decoded: { action: "revoke_allowance", from: ME } });
    expect(a.approval!.tx!.data.startsWith("0x49934047")).toBe(true);
    expect(a.approval!.warnings.join(" ")).toMatch(/asks you to REVOKE perm:/);
    expect(a.approval!.decoded.descriptor).toMatch(/10 USDC every 7 day\(s\) to "Alice"/);
    const b = await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }), skill: "revoke_permission" });
    expect(b.approval!.approvalId).toBe(a.approval!.approvalId);
    expect(r.p.pendingApprovals()).toHaveLength(1);
    // nothing is revoked until the user approves AND the wallet's tx is verified
    expect(r.vault.permissions()[0]!.revoked).toBe(false);
    await r.userConfirmsRevoke(a.approval!.approvalId);
    expect(r.vault.permissions()[0]!.revoked).toBe(true);
    expect(r.p.agentPermissions()[0]!.status).toBe("revoked");
    expect((await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }) })).verdict?.rule).toBe("PERMISSION_REVOKED");
    expect(r.lines().filter((l) => l.approval_id === a.approval!.approvalId).every((l) => l.source === "agent")).toBe(true);
  });
  it("only agent-channel permissions; malformed or named revokes refused", async () => {
    const r = rig({ chatIntent: G() });
    const t = await r.p.turn({ text: "let Alice spend 10 USDC per week for a month" });
    const chatPerm = (await r.userGrants(t.approval!.approvalId) as any).permissionId;
    const go = async (to: string | null, claimedName?: string) => (await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to }), claimedName })).verdict?.rule;
    expect(await go(chatPerm)).toBe("UNKNOWN_PERMISSION");
    expect(await go("perm:nope")).toBe("UNKNOWN_PERMISSION");
    expect(await go(null)).toBe("SLOT_TO");
    expect(await go("contact:alice")).toBe("INTENT_INVALID");
    const { perm } = await r.granted();
    expect(await go(perm, "Alice")).toBe("INTENT_INVALID");
  });
  it("the 5-pending cap applies to new revoke proposals, but never blocks the user's own revoke or the already-pending one", async () => {
    const r = rig();
    const { perm } = await r.granted();
    const first = await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }) });
    for (let i = 1; i < AGENT_MAX_PENDING; i++) expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: String(i), token: "USDC" }) })).status).toBe("pending_approval");
    expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "9", token: "USDC" }) })).verdict?.rule).toBe("AGENT_PENDING_LIMIT");
    expect((await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }) })).approval!.approvalId).toBe(first.approval!.approvalId);
    expect((await r.p.agentIntent({ intent: G({ amount: "3" }) })).verdict?.rule).toBe("AGENT_PENDING_LIMIT");
    expect((await r.p.agentIntent({ intent: DAILY, schedule: DAILY_S })).verdict?.rule).toBe("AGENT_PENDING_LIMIT");
    r.p.reject(first.approval!.approvalId);
    const own = await r.p.revokePermission(perm);
    expect(own.ok).toBe(true);
    expect((await r.p.agentIntent({ intent: I({ action: "revoke_allowance", to: perm }) })).verdict?.rule).toBe("REVOKE_PENDING");
  });
});

describe("list_permissions view: no addresses, usage this period, the schedule's status", () => {
  it("handle, payee contact handle + label, cap, used/remaining, period end, expiry, status, schedule", async () => {
    const r = rig();
    const { perm } = await r.granted(DAILY, DAILY_S);
    await r.sched.tick();
    const { perm: raw } = await r.granted(G({ to: CAROL, amount: "5" }));
    const list = r.p.agentPermissions();
    expect(list.find((p) => p.handle === perm)).toEqual({
      handle: perm, payee: { handle: "contact:alice", label: "Alice" }, token: "USDC", perPeriod: "2", periodDays: 1,
      usedThisPeriod: "2", remainingThisPeriod: "0", periodEnds: isoAt(T0 + DAY), expires: isoAt(T0 + 30 * DAY), status: "active",
      schedule: { amount: "2", everyDays: 1, nextPayment: isoAt(T0 + DAY), lastPayment: isoAt(T0), status: "active" },
    });
    expect(list.find((p) => p.handle === raw)).toMatchObject({ payee: null, schedule: null });   // payee not a saved contact: no label, and never the address
    expect(JSON.stringify(list)).not.toMatch(RAW_ADDR);
    r.clock.now = T0 + 31 * DAY;
    expect(r.p.agentPermissions().find((p) => p.handle === perm)).toMatchObject({ status: "expired", remainingThisPeriod: "0", schedule: { status: "stopped", nextPayment: null } });
  });
});

// ------------------------------------------------------------------------------------------------ HTTP
describe("HTTP: /api/agent/*, and the approval-window routes stay gated", () => {
  const r = rig();
  const T = newWindowTokens();
  const server = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: r.chain, kernel: r.kernel, simulator: r.sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => true, now: () => r.clock.now, windowTokens: T });
  let base = "";
  const up = async () => { if (!base) base = `http://127.0.0.1:${await listen(server, 0)}`; return base; };
  afterAll(() => { server.close(); });
  const texts: string[] = [];
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch((await up()) + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); texts.push(text);
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  const enc = encodeURIComponent;
  const APPROVAL = { origin: "http://127.0.0.1:5174", "x-quayline-token": T.approval };

  it("propose WITH a schedule -> the human approves it in the approval window (acceptSchedule) -> granted -> list shows the schedule; minimal answers", async () => {
    const t = await call("POST", "/api/agent/intent", { intent: DAILY, schedule: DAILY_S, skill: "propose_permission" });
    expect(t.json).toMatchObject({ status: "pending_approval", approval: { verdictKind: "ALLOW" } });
    expect(Object.keys(t.json.approval).sort()).toEqual(["approvalId", "confirm", "expiry", "verdictKind"]);
    const id = t.json.approval.approvalId;
    expect((await call("POST", `/api/approvals/${id}/approve`, {}, APPROVAL)).json).toMatchObject({ ok: false });                      // no tick
    expect((await call("POST", `/api/approvals/${id}/approve`, { acceptSchedule: "yes" }, APPROVAL)).status).toBe(400);
    expect((await call("POST", `/api/approvals/${id}/approve`, { agentSpend: true }, APPROVAL)).status).toBe(400);                  // V-015 flag is gone
    expect((await call("POST", `/api/approvals/${id}/approve`, { acceptSchedule: true }, APPROVAL)).json).toMatchObject({ ok: true });
    const ctx = encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234", caveats: grantCaveats(r.p.getApproval(id)!.typedData!) } as any]);
    const g = await call("POST", "/api/permissions/grant", { approvalId: id, permissionsContext: ctx, delegationManager: ME, grants: [] }, APPROVAL);
    expect(g.json).toMatchObject({ ok: true, permissionId: expect.stringMatching(/^perm:/), scheduleId: expect.stringMatching(/^sched:/) });
    expect((await call("GET", `/api/agent/approvals/${id}`)).json).toMatchObject({ state: "signed", kind: "grant", permission: g.json.permissionId });
    expect((await call("GET", "/api/agent/permissions")).json.permissions).toMatchObject([{ handle: g.json.permissionId, perPeriod: "2", schedule: { amount: "2", everyDays: 1, status: "active" } }]);
  });
  it("ATTACK: there is no agent spend route (404 for any body), and the agent cannot touch schedules", async () => {
    const perm = r.p.agentPermissions()[0]!.handle;
    for (const body of [{ amount: "1" }, { amount: "1", to: ATTACKER }, {}])
      expect((await call("POST", `/api/agent/permissions/${enc(perm)}/spend`, body)).status, JSON.stringify(body)).toBe(404);
    for (const m of ["GET", "POST"]) expect((await call(m, "/api/agent/schedules", m === "GET" ? undefined : {})).status).toBe(404);
    expect(r.daemon.calls).toBe(0);
  });
  it("ATTACK: the agent cannot use the approval-window redeem route, nor approve its own grant/revoke, nor read the full approval (401)", async () => {
    const perm = r.p.agentPermissions()[0]!.handle;
    const forged = { origin: "http://127.0.0.1:5174" };
    expect((await call("POST", `/api/permissions/${enc(perm)}/redeem`, { amount: "1" }, forged)).status).toBe(401);
    expect((await call("POST", `/api/permissions/${enc(perm)}/redeem`, { amount: "1" }, { ...forged, "x-quayline-token": T.chat })).status).toBe(401);
    expect((await call("POST", `/api/permissions/${enc(perm)}/redeem`, { amount: "1" }, { "x-quayline-token": T.approval })).status).toBe(403);
    const t = await call("POST", "/api/agent/intent", { intent: G({ amount: "5" }), schedule: { amount: "5", every_days: 7 }, skill: "propose_permission" });
    const pend = t.json.approval.approvalId;
    expect((await call("POST", `/api/approvals/${pend}/approve`, { acceptSchedule: true }, forged)).status).toBe(401);
    expect((await call("POST", "/api/permissions/grant", { approvalId: pend, permissionsContext: "0x" }, forged)).status).toBe(401);
    expect((await call("POST", "/api/schedules", { permission: perm, amount: "1", everyDays: 1 }, forged)).status).toBe(401);
    expect((await call("GET", "/api/permissions", undefined, { origin: "http://127.0.0.1:5173" })).status).toBe(401);
  });
  it("no window token and no raw address in any agent response", async () => {
    for (const p of ["/api/agent/permissions", "/api/agent/activity?limit=50"]) await call("GET", p);
    expect(texts.length).toBeGreaterThan(10);
    for (const x of texts) { expect(x).not.toContain(T.approval); expect(x).not.toContain(T.chat); expect(x).not.toMatch(RAW_ADDR); }
  });
  it("V-042: GET /api/budgets needs a window token; a contact in a budget cannot be deleted (that would loosen it unsigned)", async () => {
    const CHAT = { origin: "http://127.0.0.1:5173", "x-quayline-token": T.chat };
    const before = r.vault.pol.budgets;
    r.vault.pol = { ...r.vault.pol, budgets: [{ id: "groceries", category: "groceries", contacts: ["contact:alice"], token: USDC.address, amount: "5000000", periodDays: 30, label: "Groceries" }] };
    expect((await call("GET", "/api/budgets")).status).toBe(401);
    expect((await call("GET", "/api/budgets", undefined, CHAT)).json.budgets[0]).toMatchObject({ id: "groceries", category: "groceries", members: [{ contact: "contact:alice" }] });
    const del = await call("DELETE", "/api/contacts/contact:alice", undefined, CHAT);
    expect(del.status).toBe(409);
    expect(del.json.reason).toMatch(/Groceries/);
    expect(r.vault.contacts().some((c) => c.id === "contact:alice")).toBe(true);
    r.vault.pol = { ...r.vault.pol, budgets: before };
  });
});

describe("Mode B payments obey the payee's budget (V-031): the user's own redeem route", () => {
  const budget = (amount: string) => [{ id: "alice-month", contact: "contact:alice", token: USDC.address, amount, periodDays: 30 }];
  it("held to the budget; with no budget nothing changes", async () => {
    const r = rig(); const { perm } = await r.granted();
    expect((await r.p.redeemPermission(perm, "3")).ok).toBe(true);    // no budget configured
    r.vault.pol = { ...r.vault.pol, budgets: budget("4000000") };
    expect(await r.p.redeemPermission(perm, "2")).toMatchObject({ ok: false, verdict: { kind: "DENY", rule: "BUDGET_EXCEEDED" } });   // 3 used + 2 > 4
  });
  it("V-042: a category budget (hard or soft) refuses too, counting the user's manual expenses in the category", async () => {
    const r = rig(); const { perm } = await r.granted();
    r.vault.pol = { ...r.vault.pol, budgets: [{ id: "groceries", category: "groceries", contacts: ["contact:alice"], token: USDC.address, amount: "4000000", periodDays: 30 }] };
    r.vault.addExpense({ day: new Date(r.clock.now * 1000).toISOString().slice(0, 10), token: USDC.address, amount: "3000000", category: "groceries" });
    expect(await r.p.redeemPermission(perm, "2")).toMatchObject({ ok: false, verdict: { kind: "DENY", rule: "BUDGET_EXCEEDED" } });   // 3 logged + 2 > 4
    expect((await r.p.redeemPermission(perm, "1")).ok).toBe(true);
  });
  it("Mode A payments to the same payee count toward it, pending ones included; a budget for another payee does not apply", async () => {
    const r = rig(); const { perm } = await r.granted();
    r.vault.pol = { ...r.vault.pol, budgets: budget("6000000") };
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "4", token: "USDC" }), skill: "propose_transfer" });
    expect(t.status).toBe("pending_approval");                        // not signed yet: it still reserves 4 of the 6
    expect(await r.p.redeemPermission(perm, "3")).toMatchObject({ ok: false, verdict: { rule: "BUDGET_EXCEEDED" } });
    expect((await r.p.redeemPermission(perm, "2")).ok).toBe(true);
    const r2 = rig(); const g2 = await r2.granted();
    r2.vault.pol = { ...r2.vault.pol, budgets: [{ id: "bob", contact: "contact:bob-kumar", token: USDC.address, amount: "1", periodDays: 30 }] };
    expect((await r2.p.redeemPermission(g2.perm, "4")).ok).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ chat path: recurrence wording
describe("chat grant: the period shown to the user is the one they wrote (period / duration parsing, end to end)", () => {
  const turn = async (text: string, model: Partial<Intent>) => {
    const r = rig({ chatIntent: G({ amount: "5", ...model }) });
    return { r, t: await r.p.turn({ text }) };
  };
  it("'every monday for a month': a correct model keeps 7 days (was rewritten to a 30-day period)", async () => {
    const { t } = await turn("pay Alice 5 USDC every monday for a month", { period_days: 7, duration_days: 30 });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.typedData).toMatchObject({ permission: { data: { periodAmount: "5000000", periodDuration: 7 * DAY } }, expiry: T0 + 30 * DAY });
    expect(t.approval!.decoded.grant).toMatchObject({ periodDays: 7, durationDays: 30 });
  });
  it("a model that says 30 days for 'every monday' is ASKED about, nothing is proposed", async () => {
    const { r, t } = await turn("pay Alice 5 USDC every monday for a month", { period_days: 30, duration_days: 30 });
    expect(t.status).toBe("clarify");
    expect(t.verdict?.rule).toBe("SLOT_PERIOD");
    expect(r.p.pendingApprovals()).toEqual([]);
  });
  it("'every month for 3 months, starting a day from now': a 30-day period, not a 1-day one (the old parser read 'a day from now' as the period)", async () => {
    const { t } = await turn("pay Alice 5 USDC every month for 3 months, starting a day from now", { period_days: 30, duration_days: 90 });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.grant).toMatchObject({ periodDays: 30, durationDays: 90 });
  });
  it("'twice a week': asked how often it should reset; 'weekly' is final, and the proposal then shows 7 days with the amount the user gave", async () => {
    const r = rig({ chatIntent: G({ amount: "5", period_days: 7, duration_days: 30 }) });
    const t1 = await r.p.turn({ text: "pay Alice 5 USDC twice a week for a month" });
    expect(t1).toMatchObject({ status: "clarify", verdict: { rule: "SLOT_PERIOD" } });
    expect(t1.message).toMatch(/ONE amount per period/);
    expect(r.p.pendingApprovals()).toEqual([]);
    const t2 = await r.p.turn({ text: "weekly" });
    expect(t2.status).toBe("pending_approval");              // not asked a second time
    expect(t2.approval!.decoded.grant).toMatchObject({ periodAmount: "5 USDC", periodDays: 7, durationDays: 30 });
  });
  it("an answer is final only for the request it answered: a NEW request (here with an attachment) gets its own disagreement check", async () => {
    const intent = G({ amount: "5", period_days: 7, duration_days: null });
    const r = rig({ chatIntent: intent });
    expect((await r.p.turn({ text: "pay Alice 5 USDC twice a week" })).verdict?.rule).toBe("SLOT_PERIOD");
    expect((await r.p.turn({ text: "weekly" })).verdict?.rule).toBe("SLOT_DURATION");      // period answered; now asked for the duration
    Object.assign(intent, { period_days: 30, duration_days: 30 });                            // the model gets the NEW request's period wrong
    const t3 = await r.p.turn({ text: "let Alice spend 5 USDC every monday for a month", attachments: [{ kind: "text", name: "note.txt", content: "see you monday" }] });
    expect(t3).toMatchObject({ status: "clarify", verdict: { rule: "SLOT_PERIOD" } });       // not silently a 30-day period
    expect(r.p.pendingApprovals()).toEqual([]);
  });
  it("an answer that is itself 'twice a week' is not accepted: the question is asked again", async () => {
    const r = rig({ chatIntent: G({ amount: "5", period_days: 7, duration_days: 30 }) });
    await r.p.turn({ text: "pay Alice 5 USDC twice a week for a month" });
    const t2 = await r.p.turn({ text: "twice a week" });
    expect(t2.status).not.toBe("pending_approval");
  });
});
