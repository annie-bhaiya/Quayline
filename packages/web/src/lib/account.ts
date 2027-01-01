// V-049 the wallet account, user channel (chat-window token): GET /api/account, the two messages to sign, the switch, fork test funds.
import { call } from "./http.ts";

export interface AccountView {
  account: string; owner: string | null; chainId: number; network: "fork" | "sepolia";
  balances: { token: string; amount: string | null }[];
  ownerGenerated: boolean; canSwitch: boolean; canFund: boolean; forkRpc: string | null;
  pendingApprovals: number; activeStandingOrders: number;
}

export function accountApi(token: () => string | null) {
  return {
    get: () => call<AccountView>(token, "GET", "/api/account"),
    messages: (address: string) => call<{ claim: string; ownerChange: string | null; owner: string | null }>(token, "POST", "/api/account/message", { address }),
    switchTo: (address: string, claimSignature: string, ownerSignature?: string) =>
      call<{ ok: boolean; reason?: string }>(token, "POST", "/api/account", { address, claimSignature, ...(ownerSignature ? { ownerSignature } : {}) }),
    fund: () => call<{ ok: boolean; eth: string; tokens: string[] }>(token, "POST", "/api/account/fund", {}),
  };
}
