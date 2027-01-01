// Redemption pipeline (PDF §7 Mode B, Figure 4): build redeemDelegations -> simulate -> re-run kernel -> sign+send.
import {
  createWalletClient, http, encodeFunctionData, parseAbi, type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ExecutionMode, contracts, createExecution, type Delegation,
} from "@metamask/smart-accounts-kit";
import { hashDelegation } from "@metamask/smart-accounts-kit/utils";
import type { Policy, ResolvedIntent, StandingPermission, Verdict } from "../../shared/src/index.ts";
import { CHAIN_ID, DELEGATION_MANAGER, TRANSFER_SELECTOR, isNative, lc, tokenMeta } from "./config.ts";
import { chain, environment } from "./chain.ts";
import { simulateCall } from "./sim.ts";
import type { RedemptionChecker } from "./kernel.ts";
import type { KeyStore } from "./keystore.ts";
import { hasRecipientCaveat } from "./grant.ts";

const erc20 = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const periodEnforcerAbi = parseAbi(["function getAvailableAmount(bytes32 _delegationHash, address _delegationManager, bytes _terms) view returns (uint256 availableAmount_, bool isNewPeriod_, uint256 currentPeriod_)"]);

/** What the delegation's period enforcer (ERC20PeriodTransferEnforcer, or NativeTokenPeriodTransferEnforcer for native ETH; both
 *  expose the same getAvailableAmount) still allows in the CURRENT period, read from the enforcer itself (the source of truth
 *  onchain). Read directly with viem rather than through SAK's helpers, which also send a usage event to MetaMask's SDK analytics
 *  endpoint unless DO_NOT_TRACK is set. Throws if the delegation does not carry exactly one period caveat of that kind. */
export async function periodAvailable(publicClient: PublicClient, delegation: Delegation, token: string = "0x1"): Promise<bigint> {
  const kind = isNative(token) ? "NativeTokenPeriodTransferEnforcer" : "ERC20PeriodTransferEnforcer";
  const enforcer = (environment().caveatEnforcers as Record<string, string>)[kind] as Address;
  const cav = delegation.caveats.filter((c) => lc(c.enforcer) === lc(enforcer));
  if (cav.length !== 1) throw new Error(`delegation must carry exactly one ${kind} caveat`);
  const [available] = await publicClient.readContract({
    address: enforcer, abi: periodEnforcerAbi, functionName: "getAvailableAmount", args: [hashDelegation(delegation), DELEGATION_MANAGER, cav[0]!.terms],
  });
  return available;
}

/** ERC-20: the delegator calls token.transfer(payee, amount). Native ETH: the delegator sends `amount` wei to the payee, no calldata. */
export function buildRedeemCalldata(delegation: Delegation, token: Address, payee: Address, amount: bigint): Hex {
  const execution = isNative(token)
    ? createExecution({ target: payee, value: amount, callData: "0x" })
    : createExecution({ target: token, value: 0n, callData: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [payee, amount] }) });
  return contracts.DelegationManager.encode.redeemDelegations({
    delegations: [[delegation]],
    modes: [ExecutionMode.SingleDefault],
    executions: [[execution]],
  });
}

/** Minimal policy derived from the permission when the orchestrator does not pass one. */
export function derivePolicy(perm: StandingPermission): Policy {
  const token = lc(perm.token);
  const meta = tokenMeta(token);
  return {
    chainIds: [CHAIN_ID], tokens: [{ symbol: meta.symbol, address: token, decimals: meta.decimals }],
    perTxCap: { [token]: perm.periodAmount }, dailyCap: { [token]: perm.periodAmount }, newRecipientCap: { [token]: "0" },
    maxFeeWei: "50000000000000000", maxGas: "1500000",
    contracts: [
      { address: lc(DELEGATION_MANAGER), selectors: ["0xcef6d209"] },
      ...(isNative(token) ? [] : [{ address: token, selectors: [TRANSFER_SELECTOR] }]),
    ],
    book: [{ address: lc(perm.payee), label: "granted payee", prov: "ADDRESS_BOOK" }],
    lookalike: { prefix: 3, suffix: 4 }, approvalTtlSeconds: 120,
    grant: { maxPeriodSeconds: "2592000", maxExpirySeconds: "7776000" }, siwe: { maxValiditySeconds: 600 },
  };
}

export interface RedeemRequest {
  permission: StandingPermission;
  amount: string;           // base units
  payee: Address;
  policy?: Policy;
  spentToday?: Record<string, string>;
}
export interface RedeemResult { ok: boolean; txHash?: Hex; verdict: Verdict; reason?: string }

export interface RedeemDeps {
  publicClient: PublicClient; rpcUrl: string; keys: KeyStore; kernel: RedemptionChecker;
}

const deny = (rule: string, reason: string): RedeemResult => ({ ok: false, reason, verdict: { kind: "DENY", rule, reason } });

export async function redeem(deps: RedeemDeps, req: RedeemRequest): Promise<RedeemResult> {
  const { publicClient, kernel } = deps;
  const perm = req.permission;
  const delegation = JSON.parse(perm.delegationJson) as Delegation;
  const block = await publicClient.getBlock();
  const now = block.timestamp;

  // Cheap local refusals (the chain would also refuse; the kernel is the authority on policy).
  if (perm.revoked) return deny("PERMISSION_REVOKED", "permission revoked");
  if (now >= BigInt(perm.expiryTs)) return deny("PERMISSION_EXPIRED", "permission expired");
  if (lc(req.payee) !== lc(perm.payee)) return deny("PAYEE_MISMATCH", "payee differs from the granted payee");
  if (!hasRecipientCaveat(delegation, perm.payee, perm.token)) return deny("NO_RECIPIENT_CAVEAT", "delegation has no onchain recipient pin");

  const amount = BigInt(req.amount);
  const session = await deps.keys.address();
  if (!session) return deny("NO_SESSION_KEY", "no session key");
  if (lc(session) !== lc(delegation.delegate)) return deny("DELEGATE_MISMATCH", "delegation was not granted to this session key");

  const redeemCalldata = buildRedeemCalldata(delegation, perm.token as Address, req.payee, amount);
  const env = environment();
  const sim = await simulateCall(publicClient, { from: session, to: DELEGATION_MANAGER, data: redeemCalldata },
    [DELEGATION_MANAGER, ...Object.values(env.caveatEnforcers)] as Address[]);

  // what is left of this period, read from the enforcer itself (source of truth). Without an orchestrator-supplied spentToday the
  // period's usage stands in for it (derivePolicy: dailyCap = period amount), as before.
  let available: bigint | null = null;
  try { available = await periodAvailable(publicClient, delegation, perm.token); } catch { available = null; }
  let spentToday = req.spentToday;
  if (!spentToday) spentToday = available !== null ? { [lc(perm.token)]: (BigInt(perm.periodAmount) - available).toString() } : {};

  const intent: ResolvedIntent = {
    action: "transfer", chainId: CHAIN_ID, from: lc(delegation.delegator),
    token: tokenMeta(perm.token),
    to: { address: lc(req.payee), prov: "ADDRESS_BOOK" },
    amount: amount.toString(),
  } as ResolvedIntent;

  const verdict = await kernel.checkRedemption({
    intent, redeemCalldata, delegation, policy: req.policy ?? derivePolicy(perm), spentToday, simDiff: sim, now: now.toString(),
  });
  if (verdict.kind !== "ALLOW") return { ok: false, verdict, reason: verdict.reason };
  // V-015: the daemon's own period check against the onchain allowance, after the kernel, before signing. The kernel sees the
  // orchestrator's DAILY spend (all modes); this is the PERIOD spend of this one delegation. Fail closed if it cannot be read.
  if (available === null) return deny("PERIOD_STATE_UNAVAILABLE", "cannot read the period allowance from the enforcer; not signing");
  if (amount > available) return deny("PERIOD_CAP", "amount exceeds what is left of this period's onchain allowance");
  if (sim.reverted) return deny("SIM_REVERTED", "simulation reverted"); // belt and braces: never send a reverting tx

  const key = await deps.keys.load();
  if (!key) return deny("NO_SESSION_KEY", "no session key");
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain, transport: http(deps.rpcUrl) });
  // Session key pays its own gas (no bundler / paymaster).
  const txHash = await wallet.sendTransaction({ to: DELEGATION_MANAGER, data: redeemCalldata, value: 0n });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") return { ok: false, txHash, verdict, reason: "redeem tx reverted onchain" };
  return { ok: true, txHash, verdict };
}

