// Mode B: ERC-7715 permission request through MetaMask, via @metamask/smart-accounts-kit.
import { getAddress } from "viem";
import type { Eip1193 } from "../common/eth.ts";
import { isMetaMaskRdns, MODE_B_ONLY_METAMASK } from "../common/wallets.ts";

export { MODE_B_ONLY_METAMASK };

export type PermissionRequestJson = Record<string, unknown>;

const BIGINT_FIELDS = ["periodAmount", "allowanceAmount", "initialAmount", "maxAmount", "amountPerSecond"];

/**
 * The orchestrator's `typedData` for a grant is JSON: a permission request object, an array of them, or
 * `{ requests: [...] }`. Amount fields arrive as decimal/0x strings (JSON has no bigint); convert them.
 */
export function normalizePermissionRequests(typedData: unknown): PermissionRequestJson[] {
  const root = typedData as { requests?: unknown } | unknown[] | null;
  const list = Array.isArray(root) ? root : root && Array.isArray((root as { requests?: unknown }).requests)
    ? (root as { requests: unknown[] }).requests : root ? [root] : [];
  if (!list.length) throw new Error("grant approval has no typedData permission request");
  return list.map((r) => {
    const req = toSakRequest(structuredClone(r)) as { permission?: { data?: Record<string, unknown>; isAdjustmentAllowed?: boolean } };
    const p = req.permission;
    if (!p || typeof p !== "object") throw new Error("permission request missing `permission`");
    p.isAdjustmentAllowed ??= false;
    for (const k of BIGINT_FIELDS) {
      const v = p.data?.[k];
      if (typeof v === "string" || typeof v === "number") p.data![k] = BigInt(v);
    }
    return req as PermissionRequestJson;
  });
}

/** contracts/http-api.md `GrantRequest` (`signer`, single `payee`) -> SAK `requestExecutionPermissions` shape (`to` + `redeemer` rule,
 *  `payee` array). Requests already in SAK shape (no `signer`) pass through unchanged. */
function toSakRequest(r: unknown): unknown {
  const q = r as { signer?: { data?: { address?: string } }; payee?: unknown; to?: string; redeemer?: unknown } & Record<string, unknown>;
  if (!q || typeof q !== "object" || !q.signer) return r;
  const session = q.signer.data?.address;
  if (typeof session !== "string") throw new Error("grant request signer has no address");
  const { signer: _s, ...rest } = q;
  return { ...rest, to: getAddress(session), redeemer: [getAddress(session)], payee: (Array.isArray(q.payee) ? q.payee : [q.payee]).map((a) => getAddress(String(a))) };
}


/** The permission types a grant asks for (`permission.type` of each request), e.g. ["erc20-token-periodic"]. */
export function grantPermissionTypes(typedData: unknown): string[] {
  const root = typedData as { requests?: unknown } | unknown[] | null;
  const list = Array.isArray(root) ? root : root && Array.isArray((root as { requests?: unknown }).requests) ? (root as { requests: unknown[] }).requests : root ? [root] : [];
  return [...new Set(list.map((r) => (r as { permission?: { type?: unknown } } | null)?.permission?.type).filter((t): t is string => typeof t === "string"))];
}

/**
 * May Mode B (an ERC-7715 grant) be offered with this wallet? Both must hold:
 *   1. the wallet announced (EIP-6963) MetaMask's rdns: io.metamask or io.metamask.flask. The name is never used. A wallet found only as
 *      window.ethereum (no announcement) has no rdns and is refused.
 *   2. the wallet itself says it supports every permission type the grant needs on `chainId`, asked with
 *      `wallet_getSupportedExecutionPermissions` (ERC-7715; read-only, changes nothing, opens no prompt in MetaMask).
 * An extension can lie about its rdns AND answer the probe, so this is not a proof; the orchestrator's grant-terms check (the delegation's
 * caveats must equal the approved terms) stays the final check.
 */
export async function modeBSupport(rdns: string | null | undefined, eth: Eip1193, chainId: number, neededTypes: readonly string[]): Promise<{ ok: true } | { ok: false; reason: string; retry?: boolean }> {
  if (!isMetaMaskRdns(rdns)) return { ok: false, reason: MODE_B_ONLY_METAMASK };
  let res: unknown;
  try { res = await eth.request({ method: "wallet_getSupportedExecutionPermissions", params: [] }); }
  catch (e) {
    // 4100 = not authorised yet (the page is not connected): worth asking again after connecting. Anything else: treated as no support.
    const unauth = (e as { code?: number })?.code === 4100;
    return { ok: false, retry: unauth, reason: unauth
      ? `${MODE_B_ONLY_METAMASK} (Connect this page to MetaMask so it can check ERC-7715 support.)`
      : `${MODE_B_ONLY_METAMASK} (This MetaMask did not answer the ERC-7715 support check; it may be too old.)` };
  }
  if (!res || typeof res !== "object" || Array.isArray(res)) return { ok: false, reason: `${MODE_B_ONLY_METAMASK} (This MetaMask gave no ERC-7715 support list.)` };
  const hex = "0x" + chainId.toString(16);
  const types = neededTypes.length ? neededTypes : ["erc20-token-periodic"];
  for (const t of types) {
    const info = (res as Record<string, unknown>)[t] as { chainIds?: unknown } | undefined;
    const ids = Array.isArray(info?.chainIds) ? info!.chainIds.map((c) => String(c).toLowerCase()) : [];
    if (!ids.includes(hex)) return { ok: false, reason: `${MODE_B_ONLY_METAMASK} (This wallet does not support "${t}" permissions on chain ${chainId}.)` };
  }
  return { ok: true };
}

export interface GrantResult { context: string; delegationManager?: string; raw: unknown[] }

export function loadGrantClient() {
  return import("./grantClient.ts");
}

export async function requestGrant(eth: Eip1193, typedData: unknown): Promise<GrantResult> {
  const requests = normalizePermissionRequests(typedData);
  const { requestExecutionPermissions } = await loadGrantClient();
  const granted = await requestExecutionPermissions(eth, requests);
  const first = granted[0] as { context: string; delegationManager?: string } | undefined;
  if (!first?.context) throw new Error("the wallet returned no permission context");
  const toJson = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
  return { context: first.context, delegationManager: first.delegationManager, raw: JSON.parse(JSON.stringify(granted, toJson)) };
}
