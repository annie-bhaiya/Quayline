// V-047: adding a token to the user's token list by its contract address. The page sends only the address; decimals() and symbol()
// are read on the local fork. What a token contract returns is untrusted: the symbol is cleaned and capped, never trusted as a name,
// and a symbol another token already uses ("USDC" for a clone) needs a different label from the user. Adding the token is a policy
// widening, so the vault accepts it only with the owner's signature; POST /api/policy reads the decimals again before it saves.
import type { Address, Policy, Token } from "../../../shared/src/index.ts";
import { TOKEN_SYMBOL_RE, cleanOnchainSymbol, symbolTaken } from "../../../shared/src/index.ts";
import type { SwapReaderApi } from "../../../simulator/src/swapSim.ts";

export interface TokenInspectView {
  address: Address;
  decimals: number;
  /** symbol() as the contract returned it, cleaned for display (untrusted). "" = none or unreadable. */
  onchainSymbol: string;
  /** The name to use in the list: the on-chain symbol when it is well formed and free; null = the user must type a label. */
  suggested: string | null;
  /** Why the on-chain symbol cannot be used as it is (taken by another token, malformed, reserved). */
  conflict: string | null;
  /** Already in the token list. */
  listed: boolean;
}

export type InspectResult = { ok: true; token: TokenInspectView } | { ok: false; reason: string };

const ADDR = /^0x[0-9a-fA-F]{40}$/;

export async function inspectToken(reader: SwapReaderApi | undefined, raw: unknown, policy: Pick<Policy, "tokens">): Promise<InspectResult> {
  if (!reader) return { ok: false, reason: "token lookups need the local fork; this start has none" };
  if (typeof raw !== "string" || !ADDR.test(raw.trim()) || /^0x0{40}$/i.test(raw.trim())) return { ok: false, reason: "give the token's contract address (0x + 40 hex)" };
  const address = raw.trim().toLowerCase() as Address;
  let info: Awaited<ReturnType<SwapReaderApi["tokenInfo"]>>;
  try { info = await reader.tokenInfo(address); } catch { return { ok: false, reason: "could not read the contract on the fork" }; }
  if (!info || !info.hasCode) return { ok: false, reason: info && !info.hasCode ? "there is no contract at that address on Sepolia" : "that contract does not answer decimals(): it is not an ERC-20 token" };
  if (!Number.isInteger(info.decimals) || info.decimals < 0 || info.decimals > 36) return { ok: false, reason: `the contract reports ${info.decimals} decimals; only 0 to 36 are accepted` };
  const onchainSymbol = cleanOnchainSymbol(info.symbol);
  const listed = policy.tokens.some((t) => t.address.toLowerCase() === address);
  let conflict: string | null = null;
  if (!onchainSymbol) conflict = "the contract has no readable symbol";
  else if (!TOKEN_SYMBOL_RE.test(onchainSymbol)) conflict = "its symbol has characters a token name may not have (1-16 letters, digits, . _ -)";
  else conflict = symbolTaken(onchainSymbol, policy.tokens, address);
  return { ok: true, token: { address, decimals: info.decimals, onchainSymbol, suggested: conflict ? null : onchainSymbol, conflict, listed } };
}

/** For POST /api/policy: every token the new policy ADDS must be a contract whose decimals() equals the listed decimals. */
export async function checkAddedTokens(reader: SwapReaderApi | undefined, cur: Pick<Policy, "tokens">, next: { tokens?: unknown }): Promise<string | null> {
  if (!Array.isArray(next.tokens)) return null;   // the vault's validation answers
  const have = new Set(cur.tokens.map((t) => t.address.toLowerCase()));
  const added = (next.tokens as Token[]).filter((t) => t && typeof t.address === "string" && !have.has(t.address.toLowerCase()));
  if (!added.length) return null;
  if (!reader) return "a new token can only be added while the local fork runs (its decimals are read there)";
  for (const t of added) {
    if (/^0x0{40}$/i.test(t.address)) return "the zero address is the network's own coin, not a token to add";
    const info = await reader.tokenInfo(t.address.toLowerCase() as Address).catch(() => null);
    if (!info || !info.hasCode) return `no ERC-20 contract at ${t.address}`;
    if (info.decimals !== t.decimals) return `${t.address} reports ${info.decimals} decimals, not ${t.decimals}`;
  }
  return null;
}
