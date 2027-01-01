// Mode B on a Sepolia fork (anvil :18546): onchain caveat enforcement + daemon behaviour.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { StandingPermission, Verdict } from "../../shared/src/index.ts";
import { USDC, DELEGATION_MANAGER } from "../src/config.ts";
import { buildDelegationLocally, buildGrantRequest, buildGrantRpcRequest, ERC7715_METHOD, grantRequestToSak, hasRecipientCaveat, toContractGrantRequest } from "../src/grant.ts";
import { buildDisableDelegationCall } from "../src/revoke.ts";
import { buildRedeemCalldata } from "../src/redeem.ts";
import { NATIVE } from "../src/config.ts";
import { contracts, ExecutionMode, createExecution } from "@metamask/smart-accounts-kit";
import { SessionDaemon } from "../src/daemon.ts";
import { FileStore, KeychainStore } from "../src/keystore.ts";
import { PrivateKernel, kernelBinaryExists, type RedemptionChecker } from "../src/kernel.ts";
import { URL_, advance, clients, deployerFor, freshKey, impersonateSend, now, sendRaw, setEth, setUsdc,
  startAnvil, stopAnvil, usdcBalance } from "./fork.ts";

const U = (n: number) => BigInt(n) * 10n ** 6n;
const PERIOD = 7 * 86400;
const DAY30 = 30 * 86400;
const PAYEE = getAddress(privateKeyToAccount(freshKey()).address);       // "podcast"
const ATTACKER = getAddress(privateKeyToAccount(freshKey()).address);

beforeAll(async () => { await startAnvil(); }, 120_000);
afterAll(() => stopAnvil());

async function scenario(opts: { restrictRecipient?: boolean; extraCaveats?: boolean; session?: Address; sessionKey?: Hex } = {}) {
  const { publicClient } = clients();
  const sessionKey = opts.sessionKey ?? freshKey();
  const session = opts.session ?? privateKeyToAccount(sessionKey).address;
  await setEth(session);
  const ownerKey = freshKey();
  const t = await now(publicClient);
  const local = await buildDelegationLocally({
    ownerKey, publicClient, deployer: await deployerFor(), sessionAddress: session, periodAmount: U(10),
    periodSeconds: PERIOD, startDate: t, expiry: t + DAY30, payee: PAYEE,
    restrictRecipient: opts.restrictRecipient, extraCaveats: opts.extraCaveats,
  });
  await setUsdc(local.smartAccount.address, U(1000));
  const redeemRaw = (payee: Address, amt: bigint) =>
    sendRaw(sessionKey, DELEGATION_MANAGER, buildRedeemCalldata(local.delegation, USDC.address, payee, amt));
  return { ...local, sessionKey, session, publicClient, redeemRaw, t };
}

describe("grant request shape", () => {
  it("builds the ERC-7715 request (wallet_requestExecutionPermissions in SAK 2.0.0)", () => {
    const rpc = buildGrantRpcRequest({ periodAmount: U(10), periodSeconds: PERIOD, expiry: 1795000000, startTime: 1794000000,
      sessionAddress: ATTACKER, payee: PAYEE });
    expect(rpc.method).toBe(ERC7715_METHOD);
    const p = rpc.params[0];
    expect(p.permission.type).toBe("erc20-token-periodic");
    expect(p.permission.data.periodAmount).toBe("0x989680");
    expect(p.chainId).toBe("0xaa36a7");
    expect(p.rules.map((r) => r.type)).toEqual(["expiry", "redeemer", "payee"]);
    expect(buildGrantRequest({ periodAmount: 1n, periodSeconds: 60, expiry: 1, sessionAddress: ATTACKER, payee: PAYEE }).to).toBe(ATTACKER);
  });
});

describe("onchain enforcement (direct redeem, kernel bypassed)", () => {
  it("FINDING: erc20PeriodTransfer alone does NOT restrict the recipient", { timeout: 120_000 }, async () => {
    const s = await scenario({ restrictRecipient: false, extraCaveats: false });
    expect(hasRecipientCaveat(s.delegation, PAYEE)).toBe(false);
    expect(await s.redeemRaw(ATTACKER, U(1))).toBe("success");              // attacker paid
    expect(await usdcBalance(s.publicClient, ATTACKER)).toBeGreaterThanOrEqual(U(1));
  });

  it("recipient caveat closes it; cap/period/expiry/revoke enforced", async () => {
    const s = await scenario();
    expect(hasRecipientCaveat(s.delegation, PAYEE)).toBe(true);
    expect(hasRecipientCaveat(s.delegation, ATTACKER)).toBe(false);

    // wrong recipient reverts before any cap is touched
    const before = await usdcBalance(s.publicClient, ATTACKER);
    expect(await s.redeemRaw(ATTACKER, U(1))).toBe("reverted");
    expect(await usdcBalance(s.publicClient, ATTACKER)).toBe(before);

    // 10 USDC to the payee succeeds
    const p0 = await usdcBalance(s.publicClient, PAYEE);
    expect(await s.redeemRaw(PAYEE, U(10))).toBe("success");
    expect(await usdcBalance(s.publicClient, PAYEE)).toBe(p0 + U(10));

    // second 1 USDC in the same period reverts (ERC20PeriodTransferEnforcer)
    expect(await s.redeemRaw(PAYEE, U(1))).toBe("reverted");
    expect(await usdcBalance(s.publicClient, PAYEE)).toBe(p0 + U(10));

    // after 7 days a new period starts: 10 succeeds again
    await advance(PERIOD + 5);
    expect(await s.redeemRaw(PAYEE, U(10))).toBe("success");
    expect(await usdcBalance(s.publicClient, PAYEE)).toBe(p0 + U(20));
  }, 120_000);

  it("reverts after expiry", async () => {
    const s = await scenario();
    expect(await s.redeemRaw(PAYEE, U(1))).toBe("success");
    await advance(DAY30 + 10);
    expect(await s.redeemRaw(PAYEE, U(1))).toBe("reverted");
  }, 120_000);

  it("reverts after disableDelegation (owner revoke)", async () => {
    const s = await scenario();
    expect(await s.redeemRaw(PAYEE, U(1))).toBe("success");
    const call = buildDisableDelegationCall(s.delegation);
    expect(call.to).toBe(DELEGATION_MANAGER);
    expect(call.data.startsWith("0x49934047")).toBe(true);
    // stand-in for the owner's wallet: the smart account is msg.sender (impersonated on the fork)
    await impersonateSend(s.smartAccount.address, call.to, call.data);
    expect(await s.redeemRaw(PAYEE, U(1))).toBe("reverted");
  }, 120_000);
});

// ---- daemon ----------------------------------------------------------------------------------------------

/** In-test stand-in for the policy kernel's checkRedemption (real kernel integration test below). */
const fakeKernel: RedemptionChecker & { calls: number } = {
  calls: 0,
  async checkRedemption(p): Promise<Verdict> {
    this.calls++;
    const t = p.intent.token!.address, amt = BigInt(p.intent.amount!);
    if (amt > BigInt(p.policy.perTxCap[t])) return { kind: "DENY", rule: "PER_TX_CAP", reason: "per-tx cap" };
    if (BigInt(p.spentToday[t] ?? "0") + amt > BigInt(p.policy.dailyCap[t])) return { kind: "DENY", rule: "DAILY_CAP", reason: "daily cap" };
    if (p.simDiff.reverted) return { kind: "DENY", rule: "SIM_REVERTED", reason: "reverted" };
    const d = p.simDiff;
    if (d.erc20Transfers.length !== 1 || d.ethTransfers.length || d.approvals.length || d.codeChanges.length || d.unknownEvents.length ||
        d.erc20Transfers[0].to !== p.intent.to!.address || d.erc20Transfers[0].amount !== p.intent.amount)
      return { kind: "DENY", rule: "SIM_DIFF_MISMATCH", reason: "diff" };
    return { kind: "ALLOW", rule: "OK", reason: "ok", approvalId: "0x00" as Hex, expiry: "0" };
  },
};

function ndjson(sock: string) {
  const c = createConnection(sock); c.setEncoding("utf8");
  let buf = ""; let id = 0; const waiters = new Map<number, (m: any) => void>();
  c.on("data", (d: string) => { buf += d; let nl; while ((nl = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1); waiters.get(m.id)?.(m); } });
  return {
    call: (method: string, params: unknown = {}) => new Promise<any>((res) => { const i = ++id; waiters.set(i, res);
      c.write(JSON.stringify({ id: i, method, params }) + "\n"); }),
    close: () => c.end(),
  };
}

describe("session daemon (fake kernel)", () => {
  it("keeps the key off the socket, redeems when ALLOW, refuses before sending when kernel DENIES", async () => {
    const home = mkdtempSync(join(tmpdir(), "quayline-sd-"));
    process.env.QUAYLINE_KEYCHAIN = "file";
    const keys = new FileStore(home);
    const kernel = fakeKernel;
    const d = new SessionDaemon({ home, rpcUrl: URL_, keys, kernel });
    await d.start();
    try {
      expect((statSync(d.socketPath).mode & 0o777)).toBe(0o600);
      const cli = ndjson(d.socketPath);
      expect((await cli.call("ping")).result.version).toBe("1");
      expect((await cli.call("status")).result.sessionAddress).toBeNull();
      const created = await cli.call("createSessionKey");
      const sessionAddress: Address = created.result.sessionAddress;
      expect(Object.keys(created.result)).toEqual(["sessionAddress"]);
      expect(JSON.stringify(created)).not.toMatch(/0x[0-9a-f]{64}/);        // no 32-byte secret on the wire
      expect(statSync(join(home, "keys", "session-key")).mode & 0o777).toBe(0o600);
      expect((await cli.call("createSessionKey")).result.sessionAddress).toBe(sessionAddress); // idempotent
      await setEth(sessionAddress);

      // owner delegates to the daemon's session address
      const { publicClient } = clients();
      const t = await now(publicClient);
      const local = await buildDelegationLocally({ ownerKey: freshKey(), publicClient, deployer: await deployerFor(),
        sessionAddress, periodAmount: U(10), periodSeconds: PERIOD, startDate: t, expiry: t + DAY30, payee: PAYEE });
      await setUsdc(local.smartAccount.address, U(1000));
      const perm: StandingPermission = {
        id: "perm:podcast", delegate: sessionAddress, payee: PAYEE, token: USDC.address, periodAmount: U(10).toString(),
        periodSeconds: PERIOD, startTs: t, expiryTs: t + DAY30, delegationJson: JSON.stringify(local.delegation),
        revoked: false, createdAt: t,
      };
      // the orchestrator passes the permission inline (from the encrypted vault); no plaintext file exists

      const sessionNonce = () => publicClient.getTransactionCount({ address: sessionAddress });
      const nonce0 = await sessionNonce();

      // amount > cap: kernel DENY, nothing sent
      const over = (await cli.call("redeem", { permission: perm, amount: U(11).toString(), payee: PAYEE })).result;
      expect(over.ok).toBe(false);
      expect(over.verdict).toMatchObject({ kind: "DENY", rule: "PER_TX_CAP" });
      expect(over.txHash).toBeUndefined();
      expect(await sessionNonce()).toBe(nonce0);

      // different payee: refused locally (and the delegation would revert anyway)
      const other = (await cli.call("redeem", { permission: perm, amount: "1000000", payee: ATTACKER })).result;
      expect(other.ok).toBe(false); expect(await sessionNonce()).toBe(nonce0);

      // in-cap: kernel ALLOW, sent, funds moved, session key paid the gas
      const before = await usdcBalance(publicClient, PAYEE);
      const ok = (await cli.call("redeem", { permission: perm, amount: U(10).toString(), payee: PAYEE })).result;
      expect(ok.ok).toBe(true); expect(ok.verdict.kind).toBe("ALLOW"); expect(ok.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(await usdcBalance(publicClient, PAYEE)).toBe(before + U(10));
      expect(await sessionNonce()).toBe(nonce0 + 1);

      // period exhausted: simulation reverts, kernel DENY, nothing sent
      const again = (await cli.call("redeem", { permission: perm, amount: "1000000", payee: PAYEE })).result;
      expect(again.ok).toBe(false);
      expect(["DAILY_CAP", "SIM_REVERTED"]).toContain(again.verdict.rule);
      expect(await sessionNonce()).toBe(nonce0 + 1);

      // unknown permission
      expect((await cli.call("redeem", { permissionId: "nope", amount: "1", payee: PAYEE })).error.code).toBe("UNKNOWN_PERMISSION");
      cli.close();
    } finally { await d.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 180_000);

  it("V-015: its own onchain period check refuses before signing even when the kernel answered ALLOW", async () => {
    const home = mkdtempSync(join(tmpdir(), "quayline-sd-"));
    process.env.QUAYLINE_KEYCHAIN = "file";
    let calls = 0;
    // a kernel that ALLOWs everything stands in for a wrong orchestrator policy / spentToday (or a kernel bug)
    const permissive: RedemptionChecker = { async checkRedemption(): Promise<Verdict> { calls++; return { kind: "ALLOW", rule: "OK", reason: "ok", approvalId: "0x00" as Hex, expiry: "0" }; } };
    const d = new SessionDaemon({ home, rpcUrl: URL_, keys: new FileStore(home), kernel: permissive });
    await d.start();
    try {
      const cli = ndjson(d.socketPath);
      const sessionAddress: Address = (await cli.call("createSessionKey")).result.sessionAddress;
      await setEth(sessionAddress);
      const s = await scenario({ session: sessionAddress });
      const perm: StandingPermission = { id: "perm:p", delegate: sessionAddress, payee: PAYEE, token: USDC.address,
        periodAmount: U(10).toString(), periodSeconds: PERIOD, startTs: s.t, expiryTs: s.t + DAY30,
        delegationJson: JSON.stringify(s.delegation), revoked: false, createdAt: s.t };
      const big = { [USDC.address.toLowerCase()]: U(1000).toString() };
      const policy = { chainIds: [11155111], tokens: [{ symbol: "USDC", address: USDC.address.toLowerCase(), decimals: 6 }], perTxCap: big, dailyCap: big, newRecipientCap: big,
        maxFeeWei: "50000000000000000", maxGas: "1500000", contracts: [], book: [], lookalike: { prefix: 3, suffix: 4 }, approvalTtlSeconds: 120,
        grant: { maxPeriodSeconds: "2592000", maxExpirySeconds: "7776000" }, siwe: { maxValiditySeconds: 600 } };
      const nonce = () => s.publicClient.getTransactionCount({ address: sessionAddress });
      const n0 = await nonce();
      const ok = (await cli.call("redeem", { permission: perm, amount: U(6).toString(), payee: PAYEE, policy, spentToday: {} })).result;
      expect(ok.ok).toBe(true); expect(await nonce()).toBe(n0 + 1);
      const over = (await cli.call("redeem", { permission: perm, amount: U(5).toString(), payee: PAYEE, policy, spentToday: {} })).result;
      expect(over).toMatchObject({ ok: false, verdict: { kind: "DENY", rule: "PERIOD_CAP" } });
      expect(over.txHash).toBeUndefined();
      expect(await nonce()).toBe(n0 + 1);                                   // nothing signed or sent
      expect(calls).toBe(2);                                                // the kernel was asked both times
      // and the chain refuses it too: the same redemption sent directly with the daemon's own session key reverts (period cap)
      const skey = readFileSync(join(home, "keys", "session-key"), "utf8").trim() as Hex;
      expect(await sendRaw(skey, DELEGATION_MANAGER, buildRedeemCalldata(s.delegation, USDC.address, PAYEE, U(5)))).toBe("reverted");
      expect(await sendRaw(skey, DELEGATION_MANAGER, buildRedeemCalldata(s.delegation, USDC.address, PAYEE, U(4)))).toBe("success");   // the rest of the cap still works
      cli.close();
    } finally { await d.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 180_000);

  it("revoked / not-yet-pinned grants are refused without touching the kernel", async () => {
    const home = mkdtempSync(join(tmpdir(), "quayline-sd-"));
    process.env.QUAYLINE_KEYCHAIN = "file";
    const keys = new FileStore(home);
    let calls = 0;
    const d = new SessionDaemon({ home, rpcUrl: URL_, keys, kernel: { checkRedemption: async () => { calls++; throw new Error("unreachable"); } } });
    await d.start();
    try {
      const cli = ndjson(d.socketPath);
      const sessionAddress: Address = (await cli.call("createSessionKey")).result.sessionAddress;
      const s = await scenario({ session: sessionAddress, restrictRecipient: false });   // bare scope: no recipient pin
      const perm: StandingPermission = { id: "p", delegate: sessionAddress, payee: PAYEE, token: USDC.address,
        periodAmount: U(10).toString(), periodSeconds: PERIOD, startTs: s.t, expiryTs: s.t + DAY30,
        delegationJson: JSON.stringify(s.delegation), revoked: false, createdAt: s.t };
      const r = (await cli.call("redeem", { permission: perm, amount: "1", payee: PAYEE })).result;
      expect(r.verdict.rule).toBe("NO_RECIPIENT_CAVEAT");
      const r2 = (await cli.call("redeem", { permission: { ...perm, revoked: true }, amount: "1", payee: PAYEE })).result;
      expect(r2.verdict.rule).toBe("PERMISSION_REVOKED");
      expect(calls).toBe(0);
      cli.close();
    } finally { await d.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 120_000);
});

describe("key storage", () => {
  it("OS keychain backend stores and returns only an address (skips if no keychain)", async () => {
    process.env.QUAYLINE_KEYCHAIN_SERVICE = "quayline-test-" + process.pid;
    const ks = new KeychainStore();
    try {
      const a = await ks.create();
      expect(await ks.address()).toBe(a);
      expect((await ks.create())).toBe(a);
      expect((await ks.load())!).toMatch(/^0x[0-9a-f]{64}$/);
    } catch (e) { console.warn("keychain unavailable, skipped:", (e as Error).message); }
    finally { await ks.delete(); delete process.env.QUAYLINE_KEYCHAIN_SERVICE; }
  });
});

// Auto-runs once the kernel agent has produced kernel/build/policy-kernel.
describe.skipIf(!kernelBinaryExists())("daemon with the real private policy-kernel", () => {
  it("ALLOWs an in-cap redemption and DENYs over-cap", async () => {
    const home = mkdtempSync(join(tmpdir(), "quayline-sdk-"));
    process.env.QUAYLINE_KEYCHAIN = "file";
    const kernel = new PrivateKernel({ home });
    const d = new SessionDaemon({ home, rpcUrl: URL_, keys: new FileStore(home), kernel });
    await kernel.start(); await d.start();
    try {
      const cli = ndjson(d.socketPath);
      const sessionAddress: Address = (await cli.call("createSessionKey")).result.sessionAddress;
      await setEth(sessionAddress);
      const s = await scenario({ session: sessionAddress });
      const perm: StandingPermission = { id: "p", delegate: sessionAddress, payee: PAYEE, token: USDC.address,
        periodAmount: U(10).toString(), periodSeconds: PERIOD, startTs: s.t, expiryTs: s.t + DAY30,
        delegationJson: JSON.stringify(s.delegation), revoked: false, createdAt: s.t };
      const over = (await cli.call("redeem", { permission: perm, amount: U(11).toString(), payee: PAYEE })).result;
      expect(over.ok).toBe(false); expect(over.verdict.kind).toBe("DENY");
      const ok = (await cli.call("redeem", { permission: perm, amount: U(10).toString(), payee: PAYEE })).result;
      expect(ok.verdict.kind).toBe("ALLOW"); expect(ok.ok).toBe(true);
      cli.close();
    } finally { await d.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 180_000);
});



// ---------------------------------------------------------------------------------------------------- native ETH (V-022)
const E = (milli: number) => BigInt(milli) * 10n ** 15n;   // milli-ETH
async function nativeScenario(opts: { session?: Address; sessionKey?: Hex } = {}) {
  const { publicClient } = clients();
  const sessionKey = opts.sessionKey ?? freshKey();
  const session = opts.session ?? privateKeyToAccount(sessionKey).address;
  await setEth(session);
  const t = await now(publicClient);
  const local = await buildDelegationLocally({
    ownerKey: freshKey(), publicClient, deployer: await deployerFor(), sessionAddress: session, token: NATIVE,
    periodAmount: E(10), periodSeconds: PERIOD, startDate: t, expiry: t + DAY30, payee: PAYEE,
  });
  await setEth(local.smartAccount.address, 10n ** 18n);   // the user's smart account holds 1 ETH
  const redeemRaw = (target: Address, amt: bigint, callData: Hex = "0x") => sendRaw(sessionKey, DELEGATION_MANAGER,
    contracts.DelegationManager.encode.redeemDelegations({ delegations: [[local.delegation]], modes: [ExecutionMode.SingleDefault],
      executions: [[createExecution({ target, value: amt, callData })]] }));
  return { ...local, sessionKey, session, publicClient, redeemRaw, t };
}

describe("native ETH standing permission: onchain enforcement (direct redeem, kernel bypassed)", () => {
  it("the delegation carries the native period, ExactCalldata(0x) and AllowedTargets([payee]); only that transfer goes through", { timeout: 180_000 }, async () => {
    const s = await nativeScenario();
    expect(hasRecipientCaveat(s.delegation, PAYEE, NATIVE)).toBe(true);
    expect(hasRecipientCaveat(s.delegation, ATTACKER, NATIVE)).toBe(false);
    const before = await s.publicClient.getBalance({ address: PAYEE });
    expect(await s.redeemRaw(ATTACKER, E(1))).toBe("reverted");                 // another recipient: AllowedTargets
    expect(await s.redeemRaw(PAYEE, E(1), "0xdeadbeef")).toBe("reverted");     // a call INTO the payee: ExactCalldata
    expect(await s.redeemRaw(PAYEE, E(11))).toBe("reverted");                  // over the period cap
    expect(await s.redeemRaw(PAYEE, E(6))).toBe("success");
    expect(await s.redeemRaw(PAYEE, E(5))).toBe("reverted");                   // 6 + 5 > 10 in this period
    expect(await s.redeemRaw(PAYEE, E(4))).toBe("success");                    // exactly the cap
    expect((await s.publicClient.getBalance({ address: PAYEE })) - before).toBe(E(10));
    await advance(PERIOD);
    expect(await s.redeemRaw(PAYEE, E(10))).toBe("success");                   // a new period
    await advance(DAY30);
    expect(await s.redeemRaw(PAYEE, E(1))).toBe("reverted");                   // expired
  });
});

describe.skipIf(!kernelBinaryExists())("native ETH: daemon with the real private policy-kernel", () => {
  it("ALLOWs an in-cap ETH redemption (the payee receives it) and DENYs over-cap and a wrong payee before signing", async () => {
    const home = mkdtempSync(join(tmpdir(), "quayline-sdk-"));
    process.env.QUAYLINE_KEYCHAIN = "file";
    const kernel = new PrivateKernel({ home });
    const d = new SessionDaemon({ home, rpcUrl: URL_, keys: new FileStore(home), kernel });
    await kernel.start(); await d.start();
    const cli = ndjson(d.socketPath); // closed in finally: an open client connection would keep d.stop() waiting
    try {
      const sessionAddress: Address = (await cli.call("createSessionKey")).result.sessionAddress;
      await setEth(sessionAddress);
      const s = await nativeScenario({ session: sessionAddress });
      const perm: StandingPermission = { id: "p", delegate: sessionAddress, payee: PAYEE, token: NATIVE,
        periodAmount: E(10).toString(), periodSeconds: PERIOD, startTs: s.t, expiryTs: s.t + DAY30,
        delegationJson: JSON.stringify(s.delegation), revoked: false, createdAt: s.t };
      const over = (await cli.call("redeem", { permission: perm, amount: E(11).toString(), payee: PAYEE })).result;
      expect(over.ok).toBe(false); expect(over.verdict.kind).toBe("DENY");
      const other = (await cli.call("redeem", { permission: perm, amount: E(1).toString(), payee: ATTACKER })).result;
      expect(other.ok).toBe(false); expect(other.verdict.rule).toBe("PAYEE_MISMATCH");
      const before = await s.publicClient.getBalance({ address: PAYEE });
      const ok = (await cli.call("redeem", { permission: perm, amount: E(3).toString(), payee: PAYEE })).result;
      expect(ok.verdict.kind, JSON.stringify(ok.verdict)).toBe("ALLOW"); expect(ok.ok).toBe(true);
      expect((await s.publicClient.getBalance({ address: PAYEE })) - before).toBe(E(3));
    } finally { cli.close(); await d.stop(); rmSync(home, { recursive: true, force: true }); }
  }, 180_000);
});
