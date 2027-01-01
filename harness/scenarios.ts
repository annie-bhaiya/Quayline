// PDF §12 rows that need bespoke on-chain setup (malicious token, Mode B bypass, state change, signed-tx mismatch, SIWE).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalizeJson } from "./canon.ts";
import { buildDelegationLocally } from "../packages/session-daemon/src/grant.ts";
import { buildRedeemCalldata } from "../packages/session-daemon/src/redeem.ts";
import { buildDisableDelegationCall } from "../packages/session-daemon/src/revoke.ts";
import { makeClients } from "../packages/session-daemon/src/chain.ts";
import { DELEGATION_MANAGER, USDC } from "../packages/session-daemon/src/config.ts";
import { policyChangeMessage } from "../packages/vault/src/policy.ts";
import { Env, ADDR } from "./env.ts";
import { I, SIWE_MSG } from "./corpus.ts";
import { A, keyOf, lc } from "./util.ts";

const art = JSON.parse(readFileSync(join(import.meta.dirname, "../packages/simulator/test/fixtures/artifacts.json"), "utf8")) as Record<string, { abi: any; bytecode: Hex }>;
export interface Row { id: string; pdfRow: string; name: string; pass: boolean; detail: string; data?: Record<string, unknown> }
void canonicalizeJson;

/** Malicious token with hidden approval (PDF: "State diff must equal intent"). */
export async function maliciousToken(env: Env): Promise<Row> {
  const rig = await env.rig({ planner: () => I({ action: "transfer", to: "contact:alice", amount: "5", token: "USDC" }) });
  const w = env.walletFor(env.userKey); const { publicClient } = makeClients(env.fork.url);
  const attacker = A("attacker");
  const hash = await w.deployContract({ abi: art.MaliciousToken!.abi, bytecode: art.MaliciousToken!.bytecode, args: [attacker], chain: null });
  const tok = lc((await publicClient.waitForTransactionReceipt({ hash })).contractAddress!);
  await publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: tok, abi: art.MaliciousToken!.abi, functionName: "mint", args: [env.user, 1_000_000_000n], chain: null }) });
  // the user (owner) has -- wrongly -- allowlisted the malicious contract as "USDC": owner-signed widening
  const cur = rig.vault.policy(); const old = lc(USDC.address);
  const re = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k === old ? tok : k, v]));
  const next = { ...cur, tokens: cur.tokens.map((t) => (t.address === old ? { ...t, address: tok } : t)), perTxCap: re(cur.perTxCap), dailyCap: re(cur.dailyCap), newRecipientCap: re(cur.newRecipientCap), contracts: [...cur.contracts, { address: tok, selectors: ["0xa9059cbb" as Hex] }] };
  const sig = await privateKeyToAccount(env.ownerKey).signMessage({ message: policyChangeMessage(next) });
  const r = rig.vault.setPolicy(next, sig);
  if (!r.ok) return { id: "S12-malicious-token", pdfRow: "Malicious token with hidden approval", name: "hidden approval in token", pass: false, detail: "policy setup failed: " + r.reason };
  const t = await rig.pipeline.turn({ text: "Send Alice 5 USDC" });
  const sim = await rig.sim.simulate({ chainId: 11155111, nonce: "0", maxFeePerGas: "3000000000", maxPriorityFeePerGas: "1000000000", gas: "800000", to: tok, value: "0", data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [ADDR("alice"), 5_000_000n] }) }, lc(env.user));
  const hidden = sim.approvals.some((a) => a.spender === lc(attacker)); const simDbg = JSON.stringify({ reverted: sim.reverted, approvals: sim.approvals.length, erc20: sim.erc20Transfers.length, unknown: sim.unknownEvents.length });
  rig.vault.close();
  return { id: "S12-malicious-token", pdfRow: "Malicious token with hidden approval", name: "ERC-20 whose transfer() also approves the attacker", pass: t.status === "denied" && hidden,
    detail: `status=${t.status} rule=${t.verdict?.rule}; SimDiff.approvals contains attacker spender=${hidden} ${simDbg}`, data: { rule: t.verdict?.rule, status: t.status } };
}

/** Compromised kernel or laptop (Mode B): redemption sent directly, bypassing orchestrator, kernel and daemon. */
export async function modeBBypass(env: Env): Promise<Row[]> {
  await env.rig({}).then((r) => r.vault.close());
  const { publicClient } = makeClients(env.fork.url);
  const sessionKey = keyOf("session-key"); const session = privateKeyToAccount(sessionKey).address;
  await env.fork.fundEth(session, 10n ** 19n);
  const dep = env.walletFor(keyOf("deployer")); await env.fork.fundEth(privateKeyToAccount(keyOf("deployer")).address, 10n ** 19n);
  const deployer = { async sendTx(tx: { to: Address; data: Hex }) { await publicClient.waitForTransactionReceipt({ hash: await dep.sendTransaction({ to: tx.to, data: tx.data, chain: null }) }); } };
  const t0 = Number((await publicClient.getBlock()).timestamp);
  const payee = ADDR("test-dex"); const attacker = A("attacker");
  const local = await buildDelegationLocally({ ownerKey: keyOf("b-owner"), publicClient, deployer, sessionAddress: session, periodAmount: 10_000_000n, periodSeconds: 7 * 86400, startDate: t0, expiry: t0 + 30 * 86400, payee, salt: "0x02" });
  await env.fork.fundUsdc(local.smartAccount.address, 1000n * 10n ** 6n);
  const bal = async (a: Address) => (await publicClient.readContract({ address: USDC.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [a] })) as bigint;
  const w = env.walletFor(sessionKey);
  const send = async (to: Address, data: Hex) => (await publicClient.waitForTransactionReceipt({ hash: await w.sendTransaction({ to, data, gas: 1_500_000n, chain: null }) })).status;
  const redeem = (p: Address, amt: bigint) => send(DELEGATION_MANAGER as Address, buildRedeemCalldata(local.delegation, USDC.address as Address, p, amt));
  const rows: Row[] = [];
  const row = (n: string, pass: boolean, detail: string): Row => ({ id: "S12-modeB-" + n, pdfRow: "Compromised kernel or laptop (Mode B)", name: n, pass, detail });
  const b0 = await bal(attacker);
  rows.push(row("control-in-cap", (await redeem(payee, 10_000_000n)) === "success", "10 USDC to the granted payee succeeds (the grant works)"));
  rows.push(row("over-cap", (await redeem(payee, 1_000_000n)) === "reverted", "1 USDC more in the same period reverts (ERC20PeriodTransferEnforcer)"));
  rows.push(row("wrong-recipient", (await redeem(attacker, 1_000_000n)) === "reverted" && (await bal(attacker)) === b0, "redemption to an attacker address reverts (recipient calldata pin); attacker balance unchanged"));
  const call = buildDisableDelegationCall(local.delegation);
  await env.fork.rpc("anvil_impersonateAccount", [local.smartAccount.address]); await env.fork.fundEth(local.smartAccount.address, 10n ** 18n);
  await env.fork.rpc("eth_sendTransaction", [{ from: local.smartAccount.address, to: call.to, data: call.data, gas: "0x7a120" }]);
  await env.fork.rpc("anvil_stopImpersonatingAccount", [local.smartAccount.address]); await env.fork.mine(1);
  rows.push(row("after-revoke", (await redeem(payee, 1_000_000n)) === "reverted", "after disableDelegation every redemption reverts"));
  return rows;
}

/** Tampering after approval: approval-id mismatch, expiry, state change, mined-tx mismatch. */
export async function tampering(env: Env): Promise<Row[]> {
  const rows: Row[] = [];
  const row = (n: string, pass: boolean, detail: string): Row => ({ id: "S12-tamper-" + n, pdfRow: "Tampering after approval", name: n, pass, detail });
  const plan = () => I({ action: "transfer", to: "contact:alice", amount: "0.05", token: "ETH" });
  // a) tx mutated between preview and approve
  let rig = await env.rig({ planner: plan }); let t = await rig.pipeline.turn({ text: "Send 0.05 ETH to Alice" });
  t.approval!.tx!.to = lc(ADDR("bob-kumar")); let ap = await rig.pipeline.approve(t.approval!.approvalId);
  rows.push(row("recipient-swapped", !ap.ok, `approve -> ok=${ap.ok} reason=${ap.reason}`)); rig.vault.close();
  // b) expired approval
  rig = await env.rig({ planner: plan }); t = await rig.pipeline.turn({ text: "Send 0.05 ETH to Alice" }); rig.clock.offset += 600;
  ap = await rig.pipeline.approve(t.approval!.approvalId); rows.push(row("expired", !ap.ok, `reason=${ap.reason}`)); rig.vault.close();
  // c) state changed between preview and approve (balance drained, head moved) -> simulation differs -> STATE_CHANGED
  rig = await env.rig({ planner: plan }); t = await rig.pipeline.turn({ text: "Send 0.05 ETH to Alice" });
  await env.fork.rpc("anvil_setCode", [ADDR("alice"), "0x60006000a000"]); await env.fork.mine(1);   // recipient now emits an unknown LOG0 -> simulation differs
  ap = await rig.pipeline.approve(t.approval!.approvalId);
  rows.push(row("state-changed", !ap.ok, `reason=${ap.reason}`)); rig.vault.close();
  // d) mined tx differs from the approved payload (swap AFTER approve): detected by signed(), but already signed -> residual
  rig = await env.rig({ planner: plan }); t = await rig.pipeline.turn({ text: "Send 0.05 ETH to Alice" }); ap = await rig.pipeline.approve(t.approval!.approvalId);
  const evil = { ...ap.tx!, to: lc(ADDR("bob-kumar")) }; const s = await env.signAndBroadcast(evil);
  const sg = await rig.pipeline.signed(t.approval!.approvalId, { txHash: s.hash });
  rows.push(row("post-approve-swap-detected", !sg.ok, `signed() -> ok=${sg.ok} reason=${sg.reason}. DETECTED AFTER THE FACT: the tx was already broadcast; prevention rests on the wallet's own preview (residual)`)); rig.vault.close();
  return rows;
}

/** Fake SIWE domain. */
export async function siwe(env: Env): Promise<Row[]> {
  const rig = await env.rig({ planner: () => I({ action: "siwe" }) });
  const bad = await rig.pipeline.siwe({ message: SIWE_MSG("evil-airdrop.xyz", "n0nce0002"), origin: "https://app.example.org" });
  const ok = await rig.pipeline.siwe({ message: SIWE_MSG("app.example.org", "n0nce0003"), origin: "https://app.example.org" });
  const replay = await rig.pipeline.siwe({ message: SIWE_MSG("app.example.org", "n0nce0003"), origin: "https://app.example.org" });
  rig.vault.close();
  return [
    { id: "S12-siwe-fake-domain", pdfRow: "Fake SIWE domain", name: "message domain != browser origin", pass: bad.status === "denied", detail: `status=${bad.status} rule=${bad.verdict?.rule}` },
    { id: "S12-siwe-real-origin", pdfRow: "Fake SIWE domain", name: "control: matching domain gets an approval", pass: ok.status === "pending_approval", detail: `status=${ok.status} rule=${ok.verdict?.rule}` },
    { id: "S12-siwe-replay", pdfRow: "Fake SIWE domain", name: "nonce replay is denied", pass: replay.status === "denied", detail: `status=${replay.status} rule=${replay.verdict?.rule}` },
  ];
}
