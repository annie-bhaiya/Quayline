import { erc7715ProviderActions } from "@metamask/smart-accounts-kit/actions";
import { createWalletClient, custom } from "viem";
import { sepolia } from "viem/chains";
import type { Eip1193 } from "../common/eth.ts";
import type { PermissionRequestJson } from "./grant.ts";
import { optOutOfSdkAnalyticsBrowser } from "../../shared/src/doNotTrack.ts";

// Turn off the kit's usage analytics before its first call (DECISIONS, residual risks).
optOutOfSdkAnalyticsBrowser();

export async function requestExecutionPermissions(eth: Eip1193, requests: PermissionRequestJson[]): Promise<unknown[]> {
  const client = createWalletClient({ chain: sepolia, transport: custom(eth as never) }).extend(erc7715ProviderActions());
  return client.requestExecutionPermissions(requests as never);
}
