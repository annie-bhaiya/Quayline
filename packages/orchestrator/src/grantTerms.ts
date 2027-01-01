// Fail-closed check that a signed delegation returned by the wallet carries EXACTLY the authority the user approved
// (GrantRequest) and nothing more. Caveat `terms` layouts are decoded with @metamask/delegation-core (the encoders
// SAK 2.0.0 uses): ERC20PeriodTransfer = token(20)|periodAmount(32)|periodDuration(32)|startDate(32); Timestamp =
// after(16)|before(16); AllowedTargets = N*20; AllowedMethods = N*4; AllowedCalldata = startIndex(32)|value; ValueLte = max(32).
import {
  decodeAllowedCalldataTerms, decodeAllowedMethodsTerms, decodeAllowedTargetsTerms, decodeERC20TokenPeriodTransferTerms,
  decodeExactCalldataTerms, decodeNativeTokenPeriodTransferTerms, decodeTimestampTerms, decodeValueLteTerms,
} from "@metamask/delegation-core";
import { getSmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import { grantToken, type GrantRequest } from "./types.ts";

const TRANSFER_SELECTOR = "0xa9059cbb";
const ROOT_AUTHORITY = "0x" + "ff".repeat(32);
const low = (s: unknown) => String(s).toLowerCase();

/** Returns null when the delegation matches the approved grant, else a human-readable reason. */
export function checkGrantTerms(del: { authority?: string; caveats: { enforcer: string; terms: string }[] }, g: GrantRequest, chainId = g.chainId): string | null {
  let env: ReturnType<typeof getSmartAccountsEnvironment>;
  try { env = getSmartAccountsEnvironment(chainId); } catch { return "no smart-accounts environment for this chain"; }
  const E = env.caveatEnforcers as Record<string, string>;
  const name = new Map<string, string>();
  for (const k of ["ERC20PeriodTransferEnforcer", "NativeTokenPeriodTransferEnforcer", "ExactCalldataEnforcer", "TimestampEnforcer", "AllowedTargetsEnforcer", "AllowedMethodsEnforcer", "AllowedCalldataEnforcer", "ValueLteEnforcer"]) if (E[k]) name.set(low(E[k]), k);

  if (low(del.authority) !== ROOT_AUTHORITY) return "delegation is a redelegation (authority is not the root); only a direct grant is accepted";
  const d = g.permission.data;
  const native = g.permission.type === "native-token-periodic";
  const token = low(grantToken(g));
  const payeeWord = "0x" + low(g.payee).slice(2).padStart(64, "0");
  let period = 0, expiryOk = false, pin = false, noCalldata = false;

  for (const c of del.caveats) {
    const kind = name.get(low(c.enforcer));
    if (!kind) return `delegation carries an unrecognised caveat (${c.enforcer}); it could widen authority`;
    try {
      switch (kind) {
        case "NativeTokenPeriodTransferEnforcer": {
          if (!native) return "an ERC-20 grant must not carry a native-ETH period caveat";
          period++;
          const t = decodeNativeTokenPeriodTransferTerms(c.terms as any);
          if (t.periodAmount !== BigInt(d.periodAmount)) return `period amount mismatch (delegation ${t.periodAmount}, approved ${d.periodAmount})`;
          if (t.periodDuration !== d.periodDuration) return `period duration mismatch (delegation ${t.periodDuration}s, approved ${d.periodDuration}s)`;
          if (t.startDate !== d.startTime) return `start time mismatch (delegation ${t.startDate}, approved ${d.startTime})`;
          break;
        }
        case "ExactCalldataEnforcer": {
          // native ETH: the only allowed call is a plain value transfer (empty calldata), never a call into the payee
          if (low(decodeExactCalldataTerms(c.terms as any).calldata) !== "0x") return "the delegation allows calldata (a contract call), not only a plain ETH transfer";
          noCalldata = true;
          break;
        }
        case "ERC20PeriodTransferEnforcer": {
          if (native) return "a native-ETH grant must not carry an ERC-20 period caveat";
          period++;
          const t = decodeERC20TokenPeriodTransferTerms(c.terms as any);
          if (low(t.tokenAddress) !== token) return `token mismatch (delegation ${t.tokenAddress}, approved ${token})`;
          if (t.periodAmount !== BigInt(d.periodAmount)) return `period amount mismatch (delegation ${t.periodAmount}, approved ${d.periodAmount})`;
          if (t.periodDuration !== d.periodDuration) return `period duration mismatch (delegation ${t.periodDuration}s, approved ${d.periodDuration}s)`;
          if (t.startDate !== d.startTime) return `start time mismatch (delegation ${t.startDate}, approved ${d.startTime})`;
          break;
        }
        case "TimestampEnforcer": {
          const t = decodeTimestampTerms(c.terms as any);
          if (t.beforeThreshold !== g.expiry) return `expiry mismatch (delegation ${t.beforeThreshold}, approved ${g.expiry})`;
          if (t.afterThreshold > d.startTime) return `timestamp window starts after the approved start (${t.afterThreshold} > ${d.startTime})`;
          expiryOk = true;
          break;
        }
        case "AllowedTargetsEnforcer": {
          const t = decodeAllowedTargetsTerms(c.terms as any);
          if (native) {
            // native ETH: the target of a value transfer IS the recipient, so AllowedTargets = [payee] is the recipient pin
            if (t.targets.length === 0 || t.targets.some((x) => low(x) !== low(g.payee))) return "recipient pin does not match the approved payee";
            pin = true;
          } else if (t.targets.some((x) => low(x) !== token)) return "allowed targets include something other than the approved token";
          break;
        }
        case "AllowedMethodsEnforcer": {
          const t = decodeAllowedMethodsTerms(c.terms as any);
          if (t.selectors.some((x) => low(x) !== TRANSFER_SELECTOR)) return "allowed methods include something other than transfer(address,uint256)";
          break;
        }
        case "AllowedCalldataEnforcer": {
          if (native) return "a native-ETH grant must not carry an ERC-20 recipient (calldata) caveat";
          const t = decodeAllowedCalldataTerms(c.terms as any);
          if (t.startIndex !== 4 || low(t.value) !== payeeWord) return "recipient pin does not match the approved payee";
          pin = true;
          break;
        }
        case "ValueLteEnforcer": {
          // ERC-20: no native value at all. Native ETH: a per-call value limit is only a further narrowing (the period cap rules)
          if (!native && decodeValueLteTerms(c.terms as any).maxValue !== 0n) return "delegation allows native value to be sent";
          break;
        }
      }
    } catch (e) { return `malformed ${kind} terms`; }
  }
  if (period !== 1) return period === 0 ? `delegation has no ${native ? "native" : "ERC20"} period-transfer caveat (unbounded authority)` : "delegation has several period-transfer caveats";
  if (native && !noCalldata) return "a native-ETH grant must carry ExactCalldata(0x): only a plain ETH transfer, never a contract call";
  if (!expiryOk) return "delegation has no expiry (timestamp) caveat";
  if (!pin) return "delegation carries no onchain recipient restriction for the approved payee";
  return null;
}
