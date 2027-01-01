// Mode B grant: (1) the real ERC-7715 request for MetaMask, (2) the automated stand-in that builds and signs the
// equivalent delegation locally with a test owner key (PDF §7 Mode B, §8 T3).
import {
  getAddress, pad, toHex, type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  Implementation, createDelegation, toMetaMaskSmartAccount, type Delegation,
} from "@metamask/smart-accounts-kit";
import { USDC, TRANSFER_SELECTOR, CHAIN_ID, NATIVE, isNative } from "./config.ts";
import { environment } from "./chain.ts";

/** SAK 2.0.0 sends `wallet_requestExecutionPermissions` (NOT `wallet_grantPermissions`); see README. */
export const ERC7715_METHOD = "wallet_requestExecutionPermissions" as const;

export interface GrantRequestInput {
  chainId?: number;
  token?: Address;
  /** base units per period */
  periodAmount: bigint;
  periodSeconds: number;
  /** unix seconds; the permission lapses at this time */
  expiry: number;
  /** unix seconds; first period starts here (defaults to now) */
  startTime?: number;
  /** the session account (redeemer / delegate, `to` in the 7715 request) */
  sessionAddress: Address;
  /** the single allowed recipient, sent as the 7715 `payee` rule */
  payee: Address;
  justification?: string;
  /** the user's smart account; omit and MetaMask picks the connected account */
  from?: Address;
}

/** Shape accepted by SAK `walletClient.extend(erc7715ProviderActions()).requestExecutionPermissions([...])`. */
export function buildGrantRequest(i: GrantRequestInput) {
  return {
    chainId: i.chainId ?? CHAIN_ID,
    expiry: i.expiry,
    to: getAddress(i.sessionAddress),
    ...(i.from ? { from: getAddress(i.from) } : {}),
    // `redeemer` rule: only the session key may redeem.
    redeemer: [getAddress(i.sessionAddress)] as readonly Address[],
    // `payee` rule: the recipient restriction. Wallet support for enforcing it must be verified (see FINDINGS.md);
    // the daemon refuses any granted context that lacks an onchain recipient caveat.
    payee: [getAddress(i.payee)] as readonly Address[],
    permission: isNative(i.token ?? USDC.address)
      ? {
        type: "native-token-periodic" as const,
        isAdjustmentAllowed: false,
        data: {
          periodAmount: i.periodAmount,
          periodDuration: i.periodSeconds,
          startTime: i.startTime ?? Math.floor(Date.now() / 1000),
          justification: i.justification ?? "Standing allowance for a single payee",
        },
      }
      : {
        type: "erc20-token-periodic" as const,
        isAdjustmentAllowed: false,
        data: {
          tokenAddress: getAddress(i.token ?? USDC.address),
          periodAmount: i.periodAmount,
          periodDuration: i.periodSeconds,
          startTime: i.startTime ?? Math.floor(Date.now() / 1000),
          justification: i.justification ?? "Standing allowance for a single payee",
        },
      },
  };
}

/** The exact JSON-RPC request the approval UI hands to MetaMask (`window.ethereum.request`). Mirrors SAK's
 *  permissionRequestToRpc (bigint -> hex, chainId -> hex, expiry/redeemer/payee -> `rules`). */
export function buildGrantRpcRequest(i: GrantRequestInput) {
  const r = buildGrantRequest(i);
  const d = r.permission.data;
  return {
    method: ERC7715_METHOD,
    params: [{
      ...(r.from ? { from: r.from } : {}),
      chainId: toHex(r.chainId),
      to: r.to,
      permission: {
        type: r.permission.type, isAdjustmentAllowed: false,
        data: { ...("tokenAddress" in d ? { tokenAddress: d.tokenAddress } : {}), periodAmount: toHex(d.periodAmount), periodDuration: d.periodDuration,
          startTime: d.startTime, justification: d.justification },
      },
      rules: [
        { type: "expiry", data: { timestamp: r.expiry } },
        { type: "redeemer", data: { addresses: [...r.redeemer] } },
        { type: "payee", data: { addresses: [...r.payee] } },
      ],
    }],
  };
}

export interface LocalDelegationInput {
  /** FRESH test owner key (never a real key). */
  ownerKey: Hex;
  publicClient: PublicClient;
  /** funded EOA used only to pay for deploying the owner's smart account on the fork */
  deployer: { sendTx(tx: { to: Address; data: Hex }): Promise<void> };
  sessionAddress: Address;
  token?: Address;
  periodAmount: bigint;
  periodSeconds: number;
  startDate: number;
  expiry: number;
  payee: Address;
  /** default true. false builds the bare erc20PeriodTransfer scope for the recipient experiment. */
  restrictRecipient?: boolean;
  /** default true: also add AllowedTargets + AllowedMethods (redundant with the scope, belt and braces) */
  extraCaveats?: boolean;
  salt?: Hex;
}

export interface LocalDelegation {
  smartAccount: Awaited<ReturnType<typeof toMetaMaskSmartAccount<Implementation.Hybrid>>>;
  delegation: Delegation;
  ownerAddress: Address;
}

/** AllowedCalldata terms pinning `to` in transfer(to, amount): bytes [4,36) of the call data. */
export function recipientCaveat(payee: Address) {
  return { type: "allowedCalldata" as const, startIndex: 4, value: pad(getAddress(payee), { size: 32 }) as Hex };
}

export async function deployOwnerSmartAccount(publicClient: PublicClient, ownerKey: Hex, deployer: LocalDelegationInput["deployer"]) {
  const owner = privateKeyToAccount(ownerKey);
  const smartAccount = await toMetaMaskSmartAccount({
    client: publicClient, implementation: Implementation.Hybrid,
    deployParams: [owner.address, [], [], []], deploySalt: "0x", signer: { account: owner },
  });
  if (!(await smartAccount.isDeployed())) {
    const { factory, factoryData } = await smartAccount.getFactoryArgs();
    await deployer.sendTx({ to: factory!, data: factoryData! });
  }
  return smartAccount;
}

/** Stand-in for the MetaMask 7715 grant: the owner's MetaMask (Hybrid) smart account signs a delegation to the
 *  session account with ERC20PeriodTransfer + Timestamp + AllowedTargets + AllowedMethods + recipient pin. */
export async function buildDelegationLocally(i: LocalDelegationInput): Promise<LocalDelegation> {
  const smartAccount = await deployOwnerSmartAccount(i.publicClient, i.ownerKey, i.deployer);
  const native = isNative(i.token ?? USDC.address);
  const token = native ? NATIVE : getAddress(i.token ?? USDC.address);
  const caveats: any[] = [{ type: "timestamp", afterThreshold: 0, beforeThreshold: i.expiry }];
  if (native) {
    // Native ETH (V-022): the scope already adds ExactCalldata("0x") (a plain value transfer, no contract call); the recipient pin
    // is AllowedTargets([payee]): the only call the delegation can execute is "send ETH to payee".
    if (i.restrictRecipient !== false) caveats.push(nativeRecipientCaveat(i.payee));
  } else {
    if (i.extraCaveats !== false) {
      caveats.push({ type: "allowedTargets", targets: [token] });
      caveats.push({ type: "allowedMethods", selectors: [TRANSFER_SELECTOR] });
    }
    if (i.restrictRecipient !== false) caveats.push(recipientCaveat(i.payee));
  }
  const scope: any = native
    ? { type: "nativeTokenPeriodTransfer", periodAmount: i.periodAmount, periodDuration: i.periodSeconds, startDate: i.startDate }
    : { type: "erc20PeriodTransfer", tokenAddress: token, periodAmount: i.periodAmount, periodDuration: i.periodSeconds, startDate: i.startDate };
  const unsigned = createDelegation({
    environment: environment(),
    from: smartAccount.address,
    to: getAddress(i.sessionAddress),
    scope,
    caveats,
    ...(i.salt ? { salt: i.salt } : {}),
  });
  const signature = await smartAccount.signDelegation({ delegation: unsigned });
  return { smartAccount, delegation: { ...unsigned, signature }, ownerAddress: privateKeyToAccount(i.ownerKey).address };
}

/** Native ETH recipient pin: AllowedTargets with exactly the payee (a value transfer's target IS the recipient). */
export function nativeRecipientCaveat(payee: Address) {
  return { type: "allowedTargets" as const, targets: [getAddress(payee)] };
}

/** Does a granted delegation carry an onchain recipient pin for `payee`? Used by the daemon to refuse grants
 *  that only have the (wallet-side, unverified) `payee` rule. ERC-20: AllowedCalldata pinning transfer's `to`. Native ETH:
 *  AllowedTargets = [payee] exactly, AND ExactCalldata("0x") (no call into the payee, only a value transfer). */
export function hasRecipientCaveat(d: Delegation, payee: Address, token: string = USDC.address): boolean {
  const env = environment().caveatEnforcers as Record<string, string>;
  if (isNative(token)) {
    const targets = (env.AllowedTargetsEnforcer ?? "").toLowerCase(), exact = (env.ExactCalldataEnforcer ?? "").toLowerCase();
    const onlyPayee = ("0x" + payee.slice(2)).toLowerCase();
    return d.caveats.some((c) => c.enforcer.toLowerCase() === targets && c.terms.toLowerCase() === onlyPayee)
      && d.caveats.some((c) => c.enforcer.toLowerCase() === exact && c.terms.toLowerCase() === "0x");
  }
  const want = recipientCaveat(payee);
  const enforcer = env.AllowedCalldataEnforcer!.toLowerCase();
  const terms = encodePackedTerms(want.startIndex, want.value);
  return d.caveats.some((c) => c.enforcer.toLowerCase() === enforcer && c.terms.toLowerCase() === terms.toLowerCase());
}

function encodePackedTerms(startIndex: number, value: Hex): Hex {
  return (pad(toHex(startIndex), { size: 32 }) + value.slice(2)) as Hex;
}


// ---- contracts/http-api.md `GrantRequest` <-> SAK 2.0.0 request -------------------------------------------------
/** The frozen HTTP-API shape (strings, lowercase addresses, `signer`, single `payee`). */
export interface PeriodicData { periodAmount: string; periodDuration: number; startTime: number; justification: string }
export type GrantPermission =
  | { type: "erc20-token-periodic"; data: PeriodicData & { tokenAddress: Address } }
  | { type: "native-token-periodic"; data: PeriodicData };
export interface GrantRequest {
  chainId: number;
  expiry: number;
  signer: { type: "account"; data: { address: Address } };
  permission: GrantPermission;
  payee: Address;
}
/** The token a grant is for: the ERC-20 address, or the zero address for native ETH. */
export function grantToken(g: Pick<GrantRequest, "permission">): Address {
  return g.permission.type === "native-token-periodic" ? NATIVE : g.permission.data.tokenAddress;
}

/** Orchestrator side: contract-shaped request (what ApprovalView.typedData carries). */
export function toContractGrantRequest(i: GrantRequestInput): GrantRequest {
  const lower = (a: Address) => a.toLowerCase() as Address;
  const data = { periodAmount: i.periodAmount.toString(), periodDuration: i.periodSeconds,
    startTime: i.startTime ?? Math.floor(Date.now() / 1000), justification: i.justification ?? "Standing allowance for a single payee" };
  return {
    chainId: i.chainId ?? CHAIN_ID, expiry: i.expiry,
    signer: { type: "account", data: { address: lower(i.sessionAddress) } },
    permission: isNative(i.token ?? USDC.address)
      ? { type: "native-token-periodic", data }
      : { type: "erc20-token-periodic", data: { tokenAddress: lower(i.token ?? USDC.address), ...data } },
    payee: lower(i.payee),
  };
}

/** UI side: convert the contract `GrantRequest` into the exact argument SAK 2.0.0
 *  `erc7715ProviderActions().requestExecutionPermissions([req])` requires. Differences are real SAK requirements:
 *  `signer` -> `to` (+ `redeemer` rule), `payee` string -> array, periodAmount string -> bigint, `isAdjustmentAllowed`. */
export function grantRequestToSak(r: GrantRequest) {
  const d = r.permission.data;
  const session = getAddress(r.signer.data.address);
  const data = { periodAmount: BigInt(d.periodAmount), periodDuration: d.periodDuration, startTime: d.startTime, justification: d.justification };
  return {
    chainId: r.chainId, expiry: r.expiry, to: session,
    redeemer: [session] as readonly Address[], payee: [getAddress(r.payee)] as readonly Address[],
    permission: r.permission.type === "native-token-periodic"
      ? { type: "native-token-periodic" as const, isAdjustmentAllowed: false, data }
      : { type: "erc20-token-periodic" as const, isAdjustmentAllowed: false, data: { tokenAddress: getAddress(r.permission.data.tokenAddress), ...data } },
  };
}
