// V-046, wallet layer for NFTs. Pure logic with the wallet injected (unit-tested with a fake provider).
//  - addToWallet: "Add to wallet" for an NFT the orchestrator verified on chain. It runs ONLY from the user's click in the chat
//    window (the model has no way to reach it: a chat reply can only carry the verified card data). It refuses unless the wallet's
//    connected account is the verified owner and the wallet is on Sepolia, then calls wallet_watchAsset
//    { type: "ERC721" | "ERC1155", options: { address, tokenId } }; the wallet shows its own confirmation. `walletName` only words the messages.
//    MetaMask documents NFT support in wallet_watchAsset as experimental and extension-only (not mobile); docs.metamask.com, checked 2026-11-24.
//  - nftConfirmMatches: the approval window's live "matches" hint for the NFT confirmation types (the orchestrator decides).
import { connectAccount, ensureChain, sameAddr, SEPOLIA, type Eip1193 } from "./eth.ts";
import type { Confirm, NftImport } from "./types.ts";

export type WatchResult = { ok: true; added: boolean } | { ok: false; reason: string };

export async function addToWallet(eth: Eip1193 | null, card: Pick<NftImport, "standard" | "collection" | "tokenId" | "owner" | "chainId">, walletName = "your wallet"): Promise<WatchResult> {
  if (!eth) return { ok: false, reason: "No wallet selected or detected" };
  if (card.chainId !== SEPOLIA) return { ok: false, reason: `unsupported chain ${card.chainId}` };
  if (!/^0x[0-9a-fA-F]{40}$/.test(card.collection) || !/^(0|[1-9][0-9]{0,77})$/.test(card.tokenId) || (card.standard !== "ERC721" && card.standard !== "ERC1155"))
    return { ok: false, reason: "the NFT details are malformed; refusing" };
  try {
    const account = await connectAccount(eth);
    if (!sameAddr(account, card.owner)) return { ok: false, reason: `The wallet's account ${account} is not the account that owns this NFT (${card.owner}); switch account in ${walletName}` };
    await ensureChain(eth, SEPOLIA);
    // tokenId as a string: ids above 2^53 must not pass through a JS number
    const added = await eth.request({ method: "wallet_watchAsset", params: { type: card.standard, options: { address: card.collection, tokenId: card.tokenId } } });
    return { ok: true, added: added === true };
  } catch (e) {
    const err = e as { code?: number; message?: string };
    if (err.code === 4001) return { ok: false, reason: `You declined it in ${walletName}. Nothing was changed.` };
    return { ok: false, reason: `${walletName} could not add it: ${err.message ?? String(e)}${err.code !== undefined ? ` (code ${err.code})` : ""}` };
  }
}

/** Live hint for the NFT confirmation: does what was typed match (token id; address characters)? */
export function nftConfirmMatches(c: Confirm, typed: string, typedTokenId: string, toChecksum: string, tokenId: string): boolean {
  const id = (s: string) => s.trim().replace(/^#\s*/, "") === tokenId;
  if (c.type === "token_id") return id(typed);
  if (!id(typedTokenId) || !/^0x[0-9a-fA-F]{40}$/.test(toChecksum)) return false;
  const want = c.type === "token_id+last4" ? toChecksum.slice(-4)
    : c.type === "token_id+segment" && Number.isInteger(c.start) && Number.isInteger(c.length) && c.start! >= 0 && c.start! + c.length! <= 40 ? toChecksum.slice(2 + c.start!, 2 + c.start! + c.length!) : null;
  return want !== null && typed.trim().toLowerCase() === want.toLowerCase();
}
