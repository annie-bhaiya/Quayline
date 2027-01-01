// V-033 against the REAL stack: an agent proposes "pay Alice 2 USDC per day for 30 days" WITH a schedule, the user approves it (schedule
// terms bound into the approval id), a real delegation is granted on an anvil Sepolia fork, and the orchestrator's Scheduler pays through
// the full Mode B chain: Pipeline pre-checks -> payee budget -> the REAL session daemon over its unix socket -> its PRIVATE policy-kernel
// (checkRedemption on the simulated redeemDelegations) -> the onchain period allowance -> the onchain caveats. The orchestrator's own
// kernel is the real binary too (check_grant, approval id, verify). Only two things are stand-ins: MetaMask (a local owner key signs the
// delegation, exactly as scripts/e2e.ts does) and the orchestrator's CLOCK, which the test drives so it can be wrong on purpose.
// Needs: anvil (~/.foundry/bin/anvil or ANVIL_BIN), kernel/build/policy-kernel, network access to a Sepolia RPC for the fork.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, encodeAbiParameters, getAddress, http, keccak256, pad, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { KernelClient } from "../../shared/src/index.ts";
import { defaultPolicy as vaultDefaultPolicy } from "../../vault/src/vault.ts";
import { makeClients } from "../../session-daemon/src/chain.ts";
import { DELEGATION_MANAGER, USDC } from "../../session-daemon/src/config.ts";
import { SessionDaemon } from "../../session-daemon/src/daemon.ts";
import { buildDelegationLocally } from "../../session-daemon/src/grant.ts";
import { KERNEL_BINARY, PrivateKernel, kernelBinaryExists } from "../../session-daemon/src/kernel.ts";
import { FileStore } from "../../session-daemon/src/keystore.ts";
import { buildDisableDelegationCall } from "../../session-daemon/src/revoke.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline, type SessionDaemonApi } from "../src/pipeline.ts";
import { RETRY_S, Scheduler } from "../src/scheduler.ts";
import { sessionCall } from "../src/sessionClient.ts";
import { FakeChain, FakeSim, FakeVault } from "./fakes.ts";

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");
const PORT = 18547;                                        // not 18546: packages/session-daemon's fork tests may run at the same time
const URL_ = `http://127.0.0.1:${PORT}`;
const FORK_URL = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const DAY = 86400;
const U = (n: number) => BigInt(Math.round(n * 1e6));
const ready = kernelBinaryExists() && existsSync(ANVIL);

let anvil: ChildProcess | undefined;
let pub: PublicClient;
const rpc = (m: string, p: unknown[]) => pub.request({ method: m as any, params: p as any });
const setEth = (a: Address, wei = 10n ** 19n) => rpc("anvil_setBalance", [a, toHex(wei)]);
/** USDC (Circle FiatToken v2.2) keeps balances in `balanceAndBlacklistStates`, mapping at storage slot 9 (as packages/session-daemon/test/fork.ts). */
const setUsdc = (a: Address, amount: bigint) =>
  rpc("anvil_setStorageAt", [USDC.address, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n])), pad(toHex(amount), { size: 32 })]);
const usdc = async (a: Address) => (await pub.readContract({ address: USDC.address, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [a] })) as bigint;
const chainNow = async () => Number((await pub.getBlock()).timestamp);
const advanceChain = async (s: number) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };
async function deployer() {
  const acct = privateKeyToAccount(generatePrivateKey()); await setEth(acct.address);
  const w = createWalletClient({ account: acct, chain: makeClients(URL_).chain, transport: http(URL_) });
  return { async sendTx(tx: { to: Address; data: Hex }) { const h = await w.sendTransaction({ ...tx, value: 0n }); await pub.waitForTransactionReceipt({ hash: h }); } };
}
async function impersonateSend(from: Address, to: Address, data: Hex) {
  await rpc("anvil_impersonateAccount", [from]); await setEth(from);
  const h = (await rpc("eth_sendTransaction", [{ from, to, data, gas: "0x7a120" }])) as Hex;
  await pub.waitForTransactionReceipt({ hash: h });
  await rpc("anvil_stopImpersonatingAccount", [from]);
}

// ---- the stack
const home = mkdtempSync(join(tmpdir(), "quayline-sched-daemon-"));
let mainKernelProc: ChildProcess | undefined;
let kernel: KernelClient;
let daemon: SessionDaemon;
let session: Address;
/** the orchestrator's side of the daemon socket: the same NDJSON protocol as src/sessionClient.ts, on this test's socket */
const daemonApi = (): SessionDaemonApi => ({
  async status() { let r = await sessionCall("status", {}, daemon.socketPath); if (!r?.sessionAddress) r = await sessionCall("createSessionKey", {}, daemon.socketPath); return { sessionAddress: r.sessionAddress }; },
  redeem: (p) => sessionCall("redeem", p, daemon.socketPath, 120_000),
});
async function startDaemon() {
  daemon = new SessionDaemon({ home, rpcUrl: URL_, keys: new FileStore(home), kernel: await (async () => { const k = new PrivateKernel({ home }); await k.start(); return k; })() });
  await daemon.start();
}

beforeAll(async () => {
  if (!ready) return;
  process.env.QUAYLINE_KEYCHAIN = "file";
  anvil = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "11155111", "--silent"], { stdio: "ignore" });
  pub = makeClients(URL_).publicClient;
  let up = false;
  for (let i = 0; i < 240 && !up; i++) { try { await pub.getBlockNumber(); up = true; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  if (!up) throw new Error("anvil did not start");
  // the orchestrator's own policy-kernel (check_grant, approval id, verify), on its own socket
  const sock = join(home, "run", "kernel.sock");
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  mainKernelProc = spawn(KERNEL_BINARY, ["--socket", sock], { env: { ...process.env, QUAYLINE_HOME: home, QUAYLINE_KERNEL_SOCK: sock }, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100; i++) {
    if (existsSync(sock)) { try { const c = new KernelClient(sock, 5000); await c.ping(); kernel = c; break; } catch { /* retry */ } }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!kernel) throw new Error("orchestrator policy-kernel did not come up");
  await startDaemon();
  session = (await daemonApi().status()).sessionAddress;
  await setEth(session);
}, 180_000);
afterAll(async () => {
  if (!ready) return;
  await daemon?.stop().catch(() => undefined);
  kernel?.close(); mainKernelProc?.kill("SIGTERM"); anvil?.kill("SIGTERM");
  rmSync(home, { recursive: true, force: true });
});

/** One user, one payee, one approved "pay 2 USDC per day for 30 days" grant with its schedule, live on the fork. */
async function scenario(o: { budget?: bigint } = {}) {
  const ALICE = getAddress(privateKeyToAccount(generatePrivateKey()).address);
  const vault = new FakeVault();
  vault.pol = { ...(vaultDefaultPolicy() as any), ...(o.budget !== undefined ? { budgets: [{ id: "alice", contact: "contact:alice", token: USDC.address.toLowerCase(), amount: o.budget.toString(), periodDays: 30 }] } : {}) };
  vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const clock = { now: await chainNow() };
  const now = () => clock.now;
  const audit = new AuditLogger(mkdtempSync(join(home, "audit-")), () => new Date(Number.isFinite(clock.now) ? clock.now * 1000 : 0));
  const ownerKey = generatePrivateKey();
  let owner: Address = "0x0000000000000000000000000000000000000000";
  const p = new Pipeline({
    kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit, account: () => owner, chainId: 11155111, now, sessionDaemon: daemonApi(),
    planner: { async plan() { throw new Error("no planner on the agent path"); } }, reader: { async read() { return []; } },
  });
  const sched = new Scheduler({ vault, pipeline: p, audit, now });
  // ---- the agent proposes; the user approves the grant AND the schedule terms in the approval window
  const t = await p.agentIntent({ intent: { action: "grant_allowance", to: "contact:alice", amount: "2", token: "USDC", memo: null, question: null, period_days: 1, duration_days: 30 }, schedule: { amount: "2", every_days: 1 }, skill: "propose_permission" });
  expect(t.status, JSON.stringify(t.verdict)).toBe("pending_approval");
  const view = t.approval!;
  expect(view.schedule).toEqual({ amount: "2 USDC", everyDays: 1, firstAt: new Date(clock.now * 1000).toISOString(), payments: 30, total: "60 USDC" });
  // the human types what the approval window asks for (the real kernel asks for the amount on a grant)
  const typed = view.confirm.type === "amount" ? view.decoded.amount : view.confirm.type === "last4" ? view.decoded.toChecksum!.slice(-4) : undefined;
  expect((await p.approve(view.approvalId, typed)).ok).toBe(false);                            // no "pay automatically" tick: refused
  const ap = await p.approve(view.approvalId, typed, { acceptSchedule: true });                // real kernel verify of the bound approval id
  expect(ap.ok, ap.reason).toBe(true);
  // ---- MetaMask stand-in: the owner's smart account signs exactly the approved ERC-7715 terms
  const td: any = view.typedData;
  const local = await buildDelegationLocally({
    ownerKey, publicClient: pub, deployer: await deployer(), sessionAddress: getAddress(td.signer.data.address),
    periodAmount: BigInt(td.permission.data.periodAmount), periodSeconds: td.permission.data.periodDuration, startDate: td.permission.data.startTime, expiry: td.expiry, payee: getAddress(td.payee),
  });
  owner = local.smartAccount.address;
  await setUsdc(owner, U(1000));
  const g = await p.grantConfirmed({ approvalId: view.approvalId, permissionsContext: encodeDelegations([local.delegation]), delegationManager: DELEGATION_MANAGER, grants: [] });
  expect(g, JSON.stringify(g)).toMatchObject({ ok: true, permissionId: expect.stringMatching(/^perm:/), scheduleId: expect.stringMatching(/^sched:/) });
  return { p, vault, sched, clock, audit, ALICE, owner, delegation: local.delegation, perm: g.permissionId!, scheduleId: g.scheduleId! };
}

describe.skipIf(!ready)("V-033 scheduled payments against the REAL session daemon, private kernel and Sepolia fork", () => {
  it("pays the approved 2 USDC to the pinned payee once per slot; a second tick or a new Scheduler (restart) does not pay again", async () => {
    const s = await scenario();
    const a0 = await usdc(s.ALICE), o0 = await usdc(s.owner);
    const ev = await s.sched.tick();
    expect(ev, JSON.stringify(ev)).toMatchObject([{ outcome: "paid", txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) }]);
    expect(await usdc(s.ALICE) - a0).toBe(U(2));
    expect(o0 - await usdc(s.owner)).toBe(U(2));
    const rcpt = await pub.getTransactionReceipt({ hash: (ev[0] as any).txHash });
    expect(rcpt.status).toBe("success");
    expect(getAddress(rcpt.from)).toBe(getAddress(session));                 // the device's session key signed it, nobody else
    expect(getAddress(rcpt.to!)).toBe(getAddress(DELEGATION_MANAGER));
    expect(await s.sched.tick()).toEqual([]);
    expect(await new Scheduler({ vault: s.vault, pipeline: s.p, audit: s.audit, now: () => s.clock.now }).tick()).toEqual([]);
    expect(await usdc(s.ALICE) - a0).toBe(U(2));
    expect(s.vault.ledger()).toMatchObject([{ mode: "B", amount: "2000000", approvalId: s.perm, to: s.ALICE.toLowerCase() }]);
  }, 240_000);

  it("THE CLOCK: the orchestrator's clock runs a day ahead of the chain -> the daemon refuses (onchain period not renewed), no funds move; when the chain catches up, the retry pays", async () => {
    const s = await scenario();
    expect(await s.sched.tick()).toMatchObject([{ outcome: "paid" }]);
    const a1 = await usdc(s.ALICE);
    s.clock.now += DAY;                                                       // the orchestrator believes a day passed; the chain does not
    const ev = await s.sched.tick();
    expect(ev[0]!.outcome, JSON.stringify(ev)).toBe("failed");
    expect(["SIM_REVERTED", "PERIOD_CAP"]).toContain(ev[0]!.code);           // the daemon's kernel (simulation) or its onchain-allowance check
    expect(await usdc(s.ALICE)).toBe(a1);
    await advanceChain(DAY);                                                   // the chain reaches the next period
    s.clock.now += RETRY_S;
    const retry = await s.sched.tick();
    expect(retry, JSON.stringify(retry)).toMatchObject([{ outcome: "paid" }]);
    expect(await usdc(s.ALICE) - a1).toBe(U(2));
  }, 240_000);

  it("THE CLOCK: a broken clock (NaN) runs nothing at all; a clock far BEHIND the chain only delays", async () => {
    const s = await scenario();
    const a0 = await usdc(s.ALICE);
    s.clock.now = NaN;
    expect(await s.sched.tick()).toEqual([]);
    s.clock.now = (await chainNow()) - 3 * DAY;                               // before the first slot
    expect(await s.sched.tick()).toEqual([]);
    expect(await usdc(s.ALICE)).toBe(a0);
    s.clock.now = await chainNow();
    expect(await s.sched.tick()).toMatchObject([{ outcome: "paid" }]);
  }, 240_000);

  it("the daily cap is enforced by the daemon's PRIVATE kernel (DAILY_CAP), the payee budget by the orchestrator before the daemon", async () => {
    const s = await scenario();
    s.vault.pol = { ...s.vault.pol, dailyCap: { ...s.vault.pol.dailyCap, [USDC.address.toLowerCase()]: U(3).toString() } };
    s.vault.recordSpend({ token: USDC.address.toLowerCase(), amount: U(2).toString(), to: "0x9999999999999999999999999999999999999999", mode: "A", approvalId: "0x" + "ab".repeat(32), ts: s.clock.now - 60 });
    const a0 = await usdc(s.ALICE);
    expect(await s.sched.tick()).toMatchObject([{ outcome: "failed", code: "DAILY_CAP" }]);     // 2 + 2 > 3
    expect(await usdc(s.ALICE)).toBe(a0);
    const b = await scenario({ budget: U(1) });                                                   // Alice may receive 1 USDC per 30 days
    const b0 = await usdc(b.ALICE);
    expect(await b.sched.tick()).toMatchObject([{ outcome: "failed", code: "BUDGET_EXCEEDED" }]);
    expect(await usdc(b.ALICE)).toBe(b0);
  }, 240_000);

  it("revoked ONCHAIN behind the orchestrator's back (disableDelegation mined, the vault still says active): the daemon refuses before signing", async () => {
    const s = await scenario();
    const call = buildDisableDelegationCall(s.delegation as any);
    await impersonateSend(s.owner, call.to, call.data);
    const a0 = await usdc(s.ALICE);
    const n0 = await pub.getTransactionCount({ address: session });
    const ev = await s.sched.tick();
    expect(ev[0]!.outcome, JSON.stringify(ev)).toBe("failed");
    expect(await usdc(s.ALICE)).toBe(a0);
    expect(await pub.getTransactionCount({ address: session })).toBe(n0);     // nothing was even sent
  }, 240_000);

  it("the session daemon is down for a while: attempts fail without paying; once it is back, the retry pays exactly once", async () => {
    const s = await scenario();
    const a0 = await usdc(s.ALICE);
    await daemon.stop();
    try {
      const ev = await s.sched.tick();
      expect(ev).toMatchObject([{ outcome: "failed", code: "SESSION_DAEMON_ERROR" }]);
      expect(await usdc(s.ALICE)).toBe(a0);
    } finally { await startDaemon(); }
    s.clock.now += RETRY_S;
    const retry = await s.sched.tick();
    expect(retry, JSON.stringify(retry)).toMatchObject([{ outcome: "paid" }]);
    expect(await s.sched.tick()).toEqual([]);
    expect(await usdc(s.ALICE) - a0).toBe(U(2));
  }, 240_000);

  it("the agent proposes terms the permission could not keep -> refused before anything reaches the user, the chain or the daemon", async () => {
    const vault = new FakeVault(); vault.pol = vaultDefaultPolicy() as any;
    vault.addContact({ id: "contact:alice", label: "Alice", address: "0x1111111111111111111111111111111111111111" });
    const p = new Pipeline({ kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(home, "audit-"))), account: () => "0x00000000000000000000000000000000000000aa",
      chainId: 11155111, now: () => Math.floor(Date.now() / 1000), sessionDaemon: daemonApi(), planner: { async plan() { throw new Error("x"); } }, reader: { async read() { return []; } } });
    const t = await p.agentIntent({ intent: { action: "grant_allowance", to: "contact:alice", amount: "10", token: "USDC", memo: null, question: null, period_days: 7, duration_days: 30 }, schedule: { amount: "2", every_days: 1 }, skill: "propose_permission" });
    expect(t).toMatchObject({ status: "denied", verdict: { rule: "SCHEDULE_EXCEEDS_CAP" } });
    expect(p.pendingApprovals()).toEqual([]);
  }, 60_000);
});
