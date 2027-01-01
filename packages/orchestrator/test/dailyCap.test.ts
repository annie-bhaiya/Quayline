// V-028: the daily cap counts payments in flight, is re-checked when a tx is released, and never loses a payment that was sent.
// Fake kernel caps for USDC: 50 per tx, 100 per day.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Hex, Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault, USDC } from "./fakes.ts";

const TS = 1_800_000_000;
const send = (amount: string): Intent => ({ action: "transfer", to: "contact:alice", amount, token: "USDC", memo: null, question: null, period_days: null, duration_days: null });
const hash = (b: string) => ("0x" + b.repeat(32)) as Hex;

interface Rig { p: Pipeline; vault: FakeVault; sim: FakeSim; chain: FakeChain & { pending: bigint; mined: bigint | undefined }; home: string; clock: { t: number } }
function rig(): Rig {
  const home = mkdtempSync(join(tmpdir(), "quayline-cap-"));
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const sim = new FakeSim();
  const chain = Object.assign(new FakeChain(), { pending: 7n, mined: undefined as bigint | undefined });
  chain.getNonce = async () => chain.pending;
  const clock = { t: TS };
  let intent = send("1");
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: sim, chain, vault, audit: new AuditLogger(home, () => new Date(clock.t * 1000)), account: () => ME, chainId: 11155111, now: () => clock.t,
    planner: { async plan() { return intent; } }, reader: { async read() { return []; } },
  });
  const r = { p, vault, sim, chain, home, clock } as Rig;
  (r as any).ask = async (amount: string) => { intent = send(amount); clock.t += 1; return p.turn({ text: `send Alice ${amount} USDC` }); };
  return r;
}
const ask = (r: Rig, amount: string) => (r as any).ask(amount) as ReturnType<Pipeline["turn"]>;
const usdc = (r: Rig) => r.p.agentLimits().tokens.find((t) => t.symbol === "USDC")!;
/** The approval window's part: approve, then the wallet's tx is mined (or not) and /signed is called. */
async function pay(r: Rig, id: string, h: Hex, mined = true) {
  const ap = await r.p.approve(id);
  expect(ap.ok).toBe(true);
  if (mined) r.chain.txs.set(h, { from: ME, to: ap.tx!.to, value: 0n, input: ap.tx!.data, nonce: Number(ap.tx!.nonce) });
  return r.p.signed(id, { txHash: h });
}
const kindOf = (home: string, rule: string) => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).verdict)).find((v) => v?.rule === rule)?.kind;
const rules = (home: string) => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).verdict?.rule));

describe("daily cap: payments in flight count (V-028)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });

  it("a proposal that only fits if the open ones are ignored is denied; rejecting one frees its amount", async () => {
    const a = await ask(r, "40"), b = await ask(r, "40");
    expect(a.status).toBe("pending_approval"); expect(b.status).toBe("pending_approval");
    expect(usdc(r)).toMatchObject({ spentToday: "0", reservedToday: "80", remainingToday: "20" });
    const c = await ask(r, "40");
    expect(c.status).toBe("denied"); expect(c.verdict?.rule).toBe("DAILY_CAP");
    expect(r.p.reject(a.approval!.approvalId).ok).toBe(true);
    expect((await ask(r, "40")).status).toBe("pending_approval");
  });

  it("an expired proposal stops counting", async () => {
    await ask(r, "40"); await ask(r, "40");
    r.clock.t += 121;
    expect(usdc(r).reservedToday).toBe("0");
    expect((await ask(r, "40")).status).toBe("pending_approval");
  });

  it("spent is read at the check, not at the start of the turn (a payment signed during simulation counts)", async () => {
    const sim = r.sim.simulate.bind(r.sim);
    r.sim.simulate = async (tx, from) => { r.vault.recordSpend({ token: USDC.address, amount: "70000000", to: ALICE, mode: "A", approvalId: "0xother", ts: r.clock.t }); return sim(tx, from); };
    const t = await ask(r, "40");
    expect(t.status).toBe("denied"); expect(t.verdict?.rule).toBe("DAILY_CAP");
  });

  it("approve re-checks the cap against the ledger and the other open approvals", async () => {
    const a = await ask(r, "40"), b = await ask(r, "40");
    r.vault.recordSpend({ token: USDC.address, amount: "30000000", to: ALICE, mode: "A", approvalId: "0xelsewhere", ts: r.clock.t });
    const ap = await r.p.approve(b.approval!.approvalId);
    expect(ap.ok).toBe(false); expect(ap.reason).toMatch(/^DAILY_CAP/);
    expect(r.p.pendingApprovals().map((v) => v.approvalId)).toEqual([a.approval!.approvalId]);   // b is expired, its amount freed
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);                       // 30 + 40 fits
    expect(rules(r.home)).toContain("DAILY_CAP");
  });

  it("signing settles the reservation into the ledger exactly once", async () => {
    const a = await ask(r, "40");
    expect((await pay(r, a.approval!.approvalId, hash("ab"))).ok).toBe(true);
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "0", remainingToday: "60" });
    expect((await r.p.signed(a.approval!.approvalId, { txHash: hash("ab") })).ok).toBe(false);
    expect(r.vault.ledger()).toHaveLength(1);
  });
});

describe("approve: nonce already used (V-028)", () => {
  it("a proposal built before another payment was sent is refused with NONCE_USED instead of failing in the wallet", async () => {
    const r = rig();
    const a = await ask(r, "10"), b = await ask(r, "10");
    expect(a.approval!.tx!.nonce).toBe("7"); expect(b.approval!.tx!.nonce).toBe("7");
    expect((await pay(r, a.approval!.approvalId, hash("ab"))).ok).toBe(true);
    r.chain.pending = 8n;
    const ap = await r.p.approve(b.approval!.approvalId);
    expect(ap.ok).toBe(false); expect(ap.reason).toMatch(/^NONCE_USED/);
    expect(usdc(r).reservedToday).toBe("0");
    expect((await ask(r, "10")).approval!.tx!.nonce).toBe("8");
  });
});

describe("sent but not confirmed (V-028)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });

  it("a tx the window reported as sent cannot be rejected, and keeps counting", async () => {
    const a = await ask(r, "40");
    expect((await pay(r, a.approval!.approvalId, hash("cd"), false)).ok).toBe(false);   // receipt never came
    expect(r.p.reject(a.approval!.approvalId).ok).toBe(false);
    expect(usdc(r)).toMatchObject({ spentToday: "0", reservedToday: "40" });
  });

  it("reconciler: sped up in the wallet (reported hash never mined, nonce used) -> counted as spent", async () => {
    const a = await ask(r, "40");
    await pay(r, a.approval!.approvalId, hash("cd"), false);
    r.chain.mined = 8n; r.chain.pending = 8n; r.chain.getMinedNonce = async () => r.chain.mined!;
    await ask(r, "10");   // any spend decision runs the reconciler
    expect(r.vault.ledger().map((l) => l.amount)).toEqual(["40000000"]);
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "10" });
    expect(rules(r.home)).toContain("SPEND_UNVERIFIED");
  });

  it("reconciler: the reported tx was mined after /signed gave up -> settled with its hash", async () => {
    const a = await ask(r, "40");
    await pay(r, a.approval!.approvalId, hash("cd"), false);
    r.chain.txs.set(hash("cd"), { from: ME, to: a.approval!.tx!.to, value: 0n, input: a.approval!.tx!.data, nonce: 7 });
    r.chain.mined = 8n; r.chain.pending = 8n; r.chain.getMinedNonce = async () => r.chain.mined!;
    await ask(r, "10");
    expect(r.vault.ledger()[0]).toMatchObject({ amount: "40000000", txHash: hash("cd") });
    expect(r.p.approvalStatus).toBeDefined();
  });

  // V-052: "another payment used its nonce" does not prove a payment was never sent: the wallet may have sent it with another nonce.
  it("reconciler: another payment used the nonce, nothing found on chain -> still reserved until the user says it was not sent", async () => {
    const a = await ask(r, "40"), b = await ask(r, "40");
    expect((await r.p.approve(b.approval!.approvalId)).ok).toBe(true);   // handed to the wallet, no answer
    expect((await pay(r, a.approval!.approvalId, hash("ab"))).ok).toBe(true);
    r.chain.mined = 8n; r.chain.pending = 8n; r.chain.getMinedNonce = async () => r.chain.mined!;
    expect((await ask(r, "40")).status).toBe("denied");   // 40 spent + 40 held by b + 40 new > 100
    expect(rules(r.home)).not.toContain("RESERVATION_RELEASED");
    expect(r.p.reject(b.approval!.approvalId).ok).toBe(false);
    expect(r.p.reject(b.approval!.approvalId, { checked: true })).toMatchObject({ ok: true });
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "0" });
    expect(rules(r.home)).toContain("USER_CONFIRMED_NOT_SENT");
  });

  it("reconciler: approved, never sent, nonce still free -> held (no 10-minute release), at most 24 h", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.mined = 7n; r.chain.getMinedNonce = async () => r.chain.mined!;
    r.clock.t += 601;
    await ask(r, "1"); expect(usdc(r).reservedToday).toBe("41");   // still held
    r.clock.t += 86400;
    await ask(r, "1"); expect(usdc(r).reservedToday).toBe("1");    // past 24 h it no longer counts (a ledger entry would have aged out too)
    expect(rules(r.home)).toContain("RESERVATION_RELEASED");
  });
});

// V-052: the wallet (Frame, MetaMask) lets the user change the nonce. The payment is then still a payment from this account and must be
// counted, even though it does not match the approved nonce.
describe("nonce changed in the wallet (V-052)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });
  const minedTo = (n: bigint) => { r.chain.mined = n; r.chain.pending = n; r.chain.getMinedNonce = async () => r.chain.mined!; };
  const txOf = (t: { to: Hex; data: Hex }, nonce: number, extra: Record<string, unknown> = {}) => ({ from: ME, to: t.to, value: 0n, input: t.data, nonce, ...extra });

  it("reported hash, mined with another nonce -> reported as sent (changed in the wallet) and counted, not a DENY", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("cd"), txOf(a.approval!.tx!, 8));
    const sg = await r.p.signed(a.approval!.approvalId, { txHash: hash("cd") });
    expect(sg).toEqual({ ok: true, changed: "nonce 8 instead of 7" });
    expect(r.vault.ledger()).toMatchObject([{ amount: "40000000", txHash: hash("cd") }]);
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "0" });
    expect(rules(r.home)).toContain("SENT_CHANGED_IN_WALLET");
    expect(kindOf(r.home, "SENT_CHANGED_IN_WALLET")).toBe("ALLOW");
    expect(rules(r.home)).not.toContain("SIGNED_MISMATCH");
    // a second /signed records nothing more
    await r.p.signed(a.approval!.approvalId, { txHash: hash("cd") });
    expect(r.vault.ledger()).toHaveLength(1);
  });

  it("the Frame test: two cards with nonce 7, one sent with 7 and the other with 8 -> both counted, nothing released", async () => {
    const a = await ask(r, "10"), b = await ask(r, "20");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect((await r.p.approve(b.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("bb"), txOf(b.approval!.tx!, 7));
    expect((await r.p.signed(b.approval!.approvalId, { txHash: hash("bb") })).ok).toBe(true);
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 8));
    expect((await r.p.signed(a.approval!.approvalId, { txHash: hash("aa") })).ok).toBe(true);   // sent, with nonce 8
    minedTo(9n); r.clock.t += 11;
    await ask(r, "1");
    expect(r.vault.ledger().map((l) => l.amount).sort()).toEqual(["10000000", "20000000"]);
    expect(usdc(r).spentToday).toBe("30");
    expect(rules(r.home)).not.toContain("RESERVATION_RELEASED");
  });

  it("no hash (wallet error after signing), sent with a raised nonce after another payment -> found on chain and counted", async () => {
    const a = await ask(r, "10"), b = await ask(r, "20");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);   // wallet: "gapped nonce" or similar, outcome unknown
    expect((await pay(r, b.approval!.approvalId, hash("bb"))).ok).toBe(true);   // nonce 7
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 8, { block: 102 }));    // a's queued payment, mined right after
    r.chain.head = 102n; minedTo(9n); r.clock.t += 11;
    await ask(r, "1");
    expect(r.vault.ledger().find((l) => l.txHash === hash("aa"))).toMatchObject({ amount: "10000000" });
    expect(usdc(r).spentToday).toBe("30");
    expect(rules(r.home)).toContain("SENT_CHANGED_IN_WALLET");
  });

  it("reported hash not mined yet, its own nonce still free -> stays reserved after another payment used the prepared nonce, counted once mined", async () => {
    const a = await ask(r, "10"), b = await ask(r, "20");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 8, { pending: true }));
    expect((await r.p.signed(a.approval!.approvalId, { txHash: hash("aa") })).ok).toBe(false);   // not mined yet: no receipt to check
    expect((await pay(r, b.approval!.approvalId, hash("bb"))).ok).toBe(true);
    minedTo(8n); r.clock.t += 11;
    await ask(r, "1");
    expect(usdc(r)).toMatchObject({ spentToday: "20" }); expect(usdc(r).reservedToday).toBe("11");   // a (10) + the open "1"
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 8, { block: 102 })); r.chain.head = 102n; minedTo(9n); r.clock.t += 11;
    await ask(r, "1");
    expect(usdc(r).spentToday).toBe("30");
    expect(r.vault.ledger()).toHaveLength(2);
  });

  it("reported hash whose own nonce went to another payment of this app -> released (that hash can never be mined)", async () => {
    const a = await ask(r, "10"), b = await ask(r, "20");
    await pay(r, a.approval!.approvalId, hash("aa"), false);              // reported, not found yet
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 7, { pending: true }));   // then seen pending, and b takes nonce 7
    expect((await pay(r, b.approval!.approvalId, hash("bb"))).ok).toBe(true);
    minedTo(8n); r.clock.t += 11;
    await ask(r, "1");
    expect(usdc(r)).toMatchObject({ spentToday: "20", reservedToday: "1" });
    expect(rules(r.home)).toContain("RESERVATION_RELEASED");
  });

  it("the user's \"it was not sent\" is refused once the wallet reported a hash", async () => {
    const a = await ask(r, "10");
    await pay(r, a.approval!.approvalId, hash("cd"), false);
    expect(r.p.reject(a.approval!.approvalId, { checked: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/transaction hash/) });
    expect(usdc(r).reservedToday).toBe("10");
  });

  it("/signed and the reconciler settle the same payment at the same time -> recorded once (seen live: two ledger rows for one hash)", async () => {
    const a = await ask(r, "10");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 7));
    // live mode: the receipt takes a while. /signed's arrives first and settles; the reconciler, which started while the approval
    // was still open, gets its receipt a moment later
    let open!: () => void, waiting = 0; const gate = new Promise<void>((res) => { open = res; });
    const receipt = r.chain.txReceipt.bind(r.chain);
    r.chain.txReceipt = async (h: Hex) => {
      const me = ++waiting;
      if (me >= 2) open();
      await Promise.race([gate, new Promise((res) => setTimeout(res, 500))]);
      if (me >= 2) await new Promise((res) => setTimeout(res, 30));
      return receipt(h);
    };
    minedTo(8n);
    const sg = r.p.signed(a.approval!.approvalId, { txHash: hash("aa") });       // the window reports the hash...
    const turn = ask(r, "1");                                                     // ...and the next request runs the reconciler
    await Promise.all([sg, turn]);
    expect(waiting).toBeGreaterThanOrEqual(2);
    expect(r.vault.ledger().filter((l) => l.txHash === hash("aa"))).toHaveLength(1);
    expect(usdc(r).spentToday).toBe("10");
  });

  it("a mined payment is counted once, even if two identical cards could both claim it", async () => {
    const a = await ask(r, "10"), b = await ask(r, "10");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect((await r.p.approve(b.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("bb"), txOf(b.approval!.tx!, 7, { block: 102 })); r.chain.head = 102n; minedTo(8n); r.clock.t += 11;
    await ask(r, "1");                                                             // the search finds it before the window reports it
    expect((await r.p.signed(b.approval!.approvalId, { txHash: hash("bb") })).ok).toBe(true);
    expect(r.vault.ledger()).toHaveLength(1);
    expect(usdc(r).spentToday).toBe("10");
  });
});

// A wallet can fail WITHOUT saying whether the payment went out (e.g. "already known" from a second broadcast). The approval then stays
// open on the card, and nothing the user does there may drop an amount that may already be on its way.
describe("handed to the wallet, outcome unknown", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });
  const mineIt = () => { r.chain.mined = 8n; r.chain.pending = 8n; r.chain.getMinedNonce = async () => r.chain.mined!; };

  it("approving again after the payment reached the mempool: NONCE_USED, but the amount stays reserved and is counted once mined", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.pending = 8n;
    expect((await r.p.approve(a.approval!.approvalId)).reason).toMatch(/^NONCE_USED/);
    expect(usdc(r).reservedToday).toBe("40");
    mineIt(); r.clock.t += 11;
    await ask(r, "1");
    expect(usdc(r).spentToday).toBe("40");
  });

  it("approving again after it was mined (the simulation changed): refused, still counted", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.sim.resimulateIfMoved = async () => ({ moved: true, diff: { transfers: [], approvals: [], balanceDeltas: [], warnings: [], blockNumber: "999" } as never });
    expect((await r.p.approve(a.approval!.approvalId)).reason).toBe("state changed");
    expect(usdc(r).reservedToday).toBe("40");
  });

  it("approving again after the approval expired, or after the cap was used up: refused, still reserved", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.vault.recordSpend({ token: USDC.address, amount: "90000000", to: ALICE, mode: "A", approvalId: "0xelsewhere", ts: r.clock.t });
    expect((await r.p.approve(a.approval!.approvalId)).reason).toMatch(/^DAILY_CAP/);
    expect(usdc(r).reservedToday).toBe("40");
    r.clock.t += 500;
    expect((await r.p.approve(a.approval!.approvalId)).reason).toBe("approval expired");
    expect(usdc(r).reservedToday).toBe("40");
  });

  it("a plain Reject does not free it; the window's `notSent` (wallet said it sent nothing) does", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect(r.p.reject(a.approval!.approvalId)).toMatchObject({ ok: false, reason: expect.stringMatching(/already handed to the wallet/) });
    expect(usdc(r).reservedToday).toBe("40");
    expect(r.p.reject(a.approval!.approvalId, { notSent: true })).toMatchObject({ ok: true });
    expect(usdc(r).reservedToday).toBe("0");
    expect(rules(r.home)).toContain("WALLET_NOT_SENT");
  });

  it("two hand-overs, one unknown: `notSent` for the second does not free the first", async () => {
    const a = await ask(r, "40");
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);   // wallet error, outcome unknown
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);   // same tx, same nonce, second try
    expect(r.p.reject(a.approval!.approvalId, { notSent: true })).toMatchObject({ ok: false });
    expect(usdc(r).reservedToday).toBe("40");
  });

  it("settled by the reconciler during approve: not released a second time", async () => {
    const a = await ask(r, "40");
    await pay(r, a.approval!.approvalId, hash("cd"), false);
    r.chain.txs.set(hash("cd"), { from: ME, to: a.approval!.tx!.to, value: 0n, input: a.approval!.tx!.data, nonce: 7 });
    mineIt(); r.clock.t += 11;
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(false);
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "0" });
    expect(r.vault.ledger()).toHaveLength(1);
  });

  it("a payment never handed to a wallet is rejected as before", async () => {
    const a = await ask(r, "40");
    expect(r.p.reject(a.approval!.approvalId).ok).toBe(true);
    expect(rules(r.home)).toContain("USER_REJECTED");
  });
});

describe("wallet reports a nonce refusal (V-054)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });
  const minedTo = (n: bigint) => { r.chain.mined = n; r.chain.pending = n; r.chain.getMinedNonce = async () => r.chain.mined!; };
  const txOf = (t: { to: Hex; data: Hex }, nonce: number, extra: Record<string, unknown> = {}) => ({ from: ME, to: t.to, value: 0n, input: t.data, nonce, ...extra });
  const ERR = "gapped-nonce tx from delegated accounts";

  it("nothing mined, nothing pending -> cancelled, not counted, no confirmation needed", async () => {
    const a = await ask(r, "40");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect(usdc(r).reservedToday).toBe("40");
    const nr = await r.p.nonceRefused(a.approval!.approvalId, ERR);
    expect(nr).toMatchObject({ ok: true, outcome: "released", reason: expect.stringMatching(/next nonce 7/) });
    expect(usdc(r)).toMatchObject({ spentToday: "0", reservedToday: "0" });
    expect(rules(r.home)).toContain("WALLET_NONCE_REFUSED");
    expect(r.vault.ledger()).toHaveLength(0);
  });

  it("a transaction from the account is waiting to be mined -> held (stays reserved)", async () => {
    const a = await ask(r, "40");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.pending = 8n;   // a transaction from the account is now in the mempool
    const nr = await r.p.nonceRefused(a.approval!.approvalId, "nonce too high");
    expect(nr).toMatchObject({ ok: true, outcome: "held", reason: expect.stringMatching(/waiting to be mined/) });
    expect(usdc(r).reservedToday).toBe("40");
    expect(rules(r.home)).not.toContain("WALLET_NONCE_REFUSED");
  });

  it("the wallet says 'nonce too low' but the payment was mined (a second broadcast) -> counted, not released", async () => {
    const a = await ask(r, "40");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 7, { block: 102 })); r.chain.head = 102n; minedTo(8n);
    const nr = await r.p.nonceRefused(a.approval!.approvalId, "nonce too low");
    expect(nr).toMatchObject({ ok: true, outcome: "counted", txHash: hash("aa") });
    expect(usdc(r)).toMatchObject({ spentToday: "40", reservedToday: "0" });
  });

  it("released, then the payment is mined after all (a raised nonce that waited in a queue) -> counted by the reconciler", async () => {
    const a = await ask(r, "40");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect((await r.p.nonceRefused(a.approval!.approvalId, ERR)).outcome).toBe("released");
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 9, { block: 103 })); r.chain.head = 103n; minedTo(10n); r.clock.t += 11;
    await ask(r, "1");
    expect(r.vault.ledger().find((l) => l.txHash === hash("aa"))).toMatchObject({ amount: "40000000" });
    expect(usdc(r).spentToday).toBe("40");
    expect(rules(r.home)).toContain("NONCE_REFUSED_BUT_SENT");
    expect(kindOf(r.home, "NONCE_REFUSED_BUT_SENT")).toBe("ALLOW");
  });

  it("'It was not sent' (checked) and then mined after all: counted by the reconciler, as the approval window promises", async () => {
    const a = await ask(r, "40");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect(r.p.reject(a.approval!.approvalId, { checked: true })).toMatchObject({ ok: true });
    expect(usdc(r).reservedToday).toBe("0");
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 9, { block: 103 })); r.chain.head = 103n; minedTo(10n); r.clock.t += 11;
    await ask(r, "1");
    expect(r.vault.ledger().find((l) => l.txHash === hash("aa"))).toMatchObject({ amount: "40000000" });
    expect(usdc(r).spentToday).toBe("40");
  });

  it("the watch ends after 24 h; a reported hash or another state is refused", async () => {
    const a = await ask(r, "10"), b = await ask(r, "20");
    minedTo(7n);
    expect((await r.p.approve(a.approval!.approvalId)).ok).toBe(true);
    expect((await r.p.nonceRefused(a.approval!.approvalId, ERR)).outcome).toBe("released");
    expect(await r.p.nonceRefused(a.approval!.approvalId, ERR)).toMatchObject({ ok: false });   // already cancelled
    await pay(r, b.approval!.approvalId, hash("bb"), false);
    expect(await r.p.nonceRefused(b.approval!.approvalId, ERR)).toMatchObject({ ok: false, reason: expect.stringMatching(/transaction hash/) });
    r.clock.t += 86401;
    r.chain.txs.set(hash("aa"), txOf(a.approval!.tx!, 9, { block: 103 })); r.chain.head = 103n; minedTo(10n);
    await ask(r, "1");
    expect(r.vault.ledger().find((l) => l.txHash === hash("aa"))).toBeUndefined();
  });
});

describe("sent with another recipient or amount than approved: still a DENY (V-052, V-054)", () => {
  it("counted (the money left), but logged and answered as a mismatch", async () => {
    const r = rig();
    r.chain.getMinedNonce = async () => 8n;
    const a = await ask(r, "40");
    const ap = await r.p.approve(a.approval!.approvalId);
    r.chain.txs.set(hash("ee"), { from: ME, to: ap.tx!.to, value: 0n, input: ap.tx!.data.slice(0, -2) + "ff", nonce: 7 });   // other call data
    const sg = await r.p.signed(a.approval!.approvalId, { txHash: hash("ee") });
    expect(sg).toMatchObject({ ok: false, reason: expect.stringMatching(/does not match[\s\S]*counted/) });
    expect(sg.changed).toBeUndefined();
    expect(kindOf(r.home, "SIGNED_MISMATCH")).toBe("DENY");
    expect(rules(r.home)).not.toContain("SENT_CHANGED_IN_WALLET");
  });
});

describe("the reconciler also runs on a timer (reconcileNow)", () => {
  it("a payment approved but never reported by the window (card expired while the wallet was open) is recorded without a new payment", async () => {
    const r = rig();
    const a = await ask(r, "30");
    const ap = await r.p.approve(a.approval!.approvalId);
    expect(ap.ok).toBe(true);
    r.clock.t += 300;   // the card's own expiry passes while the wallet is open: it stays reserved
    expect(usdc(r).reservedToday).toBe("30");
    r.chain.txs.set(hash("58"), { from: ME, to: ap.tx!.to, value: 0n, input: ap.tx!.data, nonce: 7, block: 102 }); r.chain.head = 102n;
    r.chain.mined = 8n; r.chain.pending = 8n; r.chain.getMinedNonce = async () => 8n;
    await r.p.reconcileNow();
    expect(r.vault.ledger()).toMatchObject([{ amount: "30000000", txHash: hash("58") }]);
    expect(usdc(r)).toMatchObject({ spentToday: "30", reservedToday: "0" });
  });
});
