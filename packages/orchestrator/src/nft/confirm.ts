// V-046: the typed confirmation of an NFT transfer. The kernel never ALLOWs one (it cannot value an NFT), so the user always types
// the token id; for a new, untrusted or ENS-unsaved recipient also the last 4 characters of the address, for a look-alike of a saved
// contact the window of the address where it differs (the same address rules as a payment, from recipientConfirm).
// Wire format (POST /api/approvals/:id/approve): "token_id" -> `typed` = the token id; "token_id+last4" / "token_id+segment" ->
// `typedAmount` = the token id and `typed` = the address characters (the same two inputs as "amount+last4" / "amount+segment").
import type { ApprovalView, ConfirmType } from "../types.ts";

export const NFT_CONFIRMS: ReadonlySet<ConfirmType> = new Set<ConfirmType>(["token_id", "token_id+last4", "token_id+segment"]);
export const isNftConfirm = (t: ConfirmType): boolean => NFT_CONFIRMS.has(t);

type Confirm = ApprovalView["confirm"];

/** The NFT confirmation built from the address confirmation a payment to this recipient would need. */
export function nftConfirm(addr: Confirm, tokenId: string, why?: string): Confirm {
  const id = `the token id (${tokenId})`;
  const lead = why ? `${why}: type ${id}` : `An NFT has no amount the wallet can check, so you confirm which one moves: type ${id}`;
  if (addr.type === "segment" || addr.type === "amount+segment") return { type: "token_id+segment", start: addr.start, length: addr.length, hint: `${addr.hint} Also type ${id}.` };
  if (addr.type === "last4" || addr.type === "amount+last4") return { type: "token_id+last4", hint: `${lead}, and the last 4 characters of the recipient address shown above: it is not a saved contact.` };
  return { type: "token_id", hint: `${lead}.` };
}

const sameId = (typed: string | undefined, tokenId: string): boolean => typeof typed === "string" && typed.trim().replace(/^#\s*/, "") === tokenId;

/** Why the typed confirmation does not match (null = it matches). Fails closed on anything it does not recognise. */
export function nftConfirmError(view: ApprovalView, typed: string | undefined, typedTokenId: string | undefined): string | null {
  const c = view.confirm, nft = view.nft, to = view.decoded.toChecksum ?? "";
  if (!nft || !/^0x[0-9a-fA-F]{40}$/.test(to)) return "confirmation window is invalid; refusing";
  if (c.type === "token_id") return sameId(typed, nft.tokenId) ? null : "typed token id does not match";
  if (!sameId(typedTokenId, nft.tokenId)) return "typed token id does not match";
  const want = c.type === "token_id+last4" ? to.slice(-4)
    : c.type === "token_id+segment" && Number.isInteger(c.start) && Number.isInteger(c.length) && c.start! >= 0 && c.length! >= 1 && c.start! + c.length! <= 40 ? to.slice(2 + c.start!, 2 + c.start! + c.length!)
    : null;
  if (want === null) return "confirmation window is invalid; refusing";
  return typeof typed === "string" && typed.trim().toLowerCase() === want.toLowerCase() ? null : "typed characters do not match the recipient address";
}
