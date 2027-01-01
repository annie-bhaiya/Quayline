import type { Api } from "./api.ts";
import { connectAccount, sameAddr, utf8Hex, type Eip1193 } from "./eth.ts";
import type { Policy } from "./types.ts";

/**
 * Policy change flow (PDF §9): ask the orchestrator for the canonical message; if the change widens any limit,
 * the owner signs it with their wallet (personal_sign); narrowing posts directly.
 */
export async function submitPolicy(
  api: Pick<Api, "policyMessage" | "setPolicy">, eth: Eip1193 | null, next: Policy, owner: string,
): Promise<{ ok: boolean; reason?: string; widened: boolean }> {
  const { message, widening } = await api.policyMessage(next);
  if (!widening) {
    const r = await api.setPolicy(next);
    return { ...r, widened: false };
  }
  if (!eth) return { ok: false, reason: "Widening a limit needs the owner's wallet signature, but no wallet is selected or detected (choose one under Wallet)", widened: true };
  const account = await connectAccount(eth);
  if (!sameAddr(account, owner)) return { ok: false, reason: `connected account ${account} is not the owner ${owner}`, widened: true };
  const sig = (await eth.request({ method: "personal_sign", params: [utf8Hex(message), account] })) as string;
  const r = await api.setPolicy(next, sig);
  return { ...r, widened: true };
}
