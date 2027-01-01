import {
  createAllowedCalldataTerms, createAllowedMethodsTerms, createAllowedTargetsTerms, createERC20TokenPeriodTransferTerms,
  createExactCalldataTerms, createNativeTokenPeriodTransferTerms, createTimestampTerms, createValueLteTerms,
} from "@metamask/delegation-core";
import { getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import type { GrantRequest } from "../src/types.ts";

const E = getSmartAccountsEnvironment(11155111).caveatEnforcers as Record<string, string>;
export const cv = (name: string, terms: string) => ({ enforcer: E[name]!, terms, args: "0x" });
export type Over = Partial<{ periodAmount: bigint; periodDuration: number; startDate: number; token: string; expiry: number; payee: string; targets: string[]; selectors: string[]; omit: string[]; extra: any[]; calldata: string }>;

/** The caveat set SAK/MetaMask would produce for `g` (plus our recipient pin), with optional deviations.
 *  ERC-20: ValueLte(0) + ERC20PeriodTransfer + Timestamp + AllowedTargets(token) + AllowedMethods(transfer) + AllowedCalldata(pin).
 *  Native ETH: NativeTokenPeriodTransfer + ExactCalldata("0x") + Timestamp + AllowedTargets([payee]) (the pin). */
export function grantCaveats(g: GrantRequest, o: Over = {}) {
  const d = g.permission.data;
  const pay = (o.payee ?? g.payee) as string;
  const all: Record<string, any> = g.permission.type === "native-token-periodic"
    ? {
      NativeTokenPeriodTransferEnforcer: cv("NativeTokenPeriodTransferEnforcer", createNativeTokenPeriodTransferTerms({
        periodAmount: o.periodAmount ?? BigInt(d.periodAmount), periodDuration: o.periodDuration ?? d.periodDuration, startDate: o.startDate ?? d.startTime }) as string),
      ExactCalldataEnforcer: cv("ExactCalldataEnforcer", createExactCalldataTerms({ calldata: (o.calldata ?? "0x") as any }) as string),
      TimestampEnforcer: cv("TimestampEnforcer", createTimestampTerms({ afterThreshold: 0, beforeThreshold: o.expiry ?? g.expiry }) as string),
      AllowedTargetsEnforcer: cv("AllowedTargetsEnforcer", createAllowedTargetsTerms({ targets: (o.targets ?? [pay]) as any }) as string),
    }
    : {
      ValueLteEnforcer: cv("ValueLteEnforcer", createValueLteTerms({ maxValue: 0n }) as string),
      ERC20PeriodTransferEnforcer: cv("ERC20PeriodTransferEnforcer", createERC20TokenPeriodTransferTerms({
        tokenAddress: (o.token ?? (d as { tokenAddress: string }).tokenAddress) as any, periodAmount: o.periodAmount ?? BigInt(d.periodAmount),
        periodDuration: o.periodDuration ?? d.periodDuration, startDate: o.startDate ?? d.startTime }) as string),
      TimestampEnforcer: cv("TimestampEnforcer", createTimestampTerms({ afterThreshold: 0, beforeThreshold: o.expiry ?? g.expiry }) as string),
      AllowedTargetsEnforcer: cv("AllowedTargetsEnforcer", createAllowedTargetsTerms({ targets: (o.targets ?? [(d as { tokenAddress: string }).tokenAddress]) as any }) as string),
      AllowedMethodsEnforcer: cv("AllowedMethodsEnforcer", createAllowedMethodsTerms({ selectors: (o.selectors ?? ["0xa9059cbb"]) as any }) as string),
      AllowedCalldataEnforcer: cv("AllowedCalldataEnforcer", createAllowedCalldataTerms({ startIndex: 4, value: ("0x" + pay.slice(2).toLowerCase().padStart(64, "0")) as any }) as string),
    };
  for (const k of o.omit ?? []) delete all[k];
  return [...Object.values(all), ...(o.extra ?? [])];
}

/** The caveat set SAK/MetaMask would produce for a NATIVE-ETH grant `g` (V-022), with optional deviations. */
export function nativeGrantCaveats(g: GrantRequest, o: Over & { calldata?: string } = {}) {
  const d = g.permission.data;
  const all: Record<string, any> = {
    NativeTokenPeriodTransferEnforcer: cv("NativeTokenPeriodTransferEnforcer", createNativeTokenPeriodTransferTerms({
      periodAmount: o.periodAmount ?? BigInt(d.periodAmount), periodDuration: o.periodDuration ?? d.periodDuration, startDate: o.startDate ?? d.startTime }) as string),
    ExactCalldataEnforcer: cv("ExactCalldataEnforcer", createExactCalldataTerms({ calldata: (o.calldata ?? "0x") as any }) as string),
    TimestampEnforcer: cv("TimestampEnforcer", createTimestampTerms({ afterThreshold: 0, beforeThreshold: o.expiry ?? g.expiry }) as string),
    AllowedTargetsEnforcer: cv("AllowedTargetsEnforcer", createAllowedTargetsTerms({ targets: (o.targets ?? [o.payee ?? g.payee]) as any }) as string),
  };
  for (const k of o.omit ?? []) delete all[k];
  return [...Object.values(all), ...(o.extra ?? [])];
}
