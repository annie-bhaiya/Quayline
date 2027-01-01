// V-046: "do I own this NFT?", answered by code from the chain, never by a model or an API. Used before an import into MetaMask
// (wallet_watchAsset) and before an NFT transfer is built. ERC-165 first (is it an ERC-721 / ERC-1155 contract at all), then
// ownerOf(id) == the user's account (ERC-721) or balanceOf(account, id) > 0 (ERC-1155, import only).
// name() / symbol() are the CONTRACT's own words: anyone can deploy a contract called "Bored Ape Yacht Club". They are capped,
// stripped of control / bidi / invisible characters and labelled as untrusted wherever they are shown; they never reach a model,
// a recipient label, the intent or the approval id.
import { decodeAbiParameters, type Hex } from "viem";
import { UNSAFE_CHARS, type Address, type ChainReaderApi } from "../../../shared/src/index.ts";

export const IFACE_ERC721 = "0x80ac58cd";
export const IFACE_ERC1155 = "0xd9b67a26";
const SEL = { supportsInterface: "0x01ffc9a7", ownerOf: "0x6352211e", balanceOf1155: "0x00fdd58e", name: "0x06fdde03", symbol: "0x95d89b41" } as const;
/** Longest raw name()/symbol() return we decode (bytes, as hex characters after 0x). A longer one is dropped, not truncated. */
const MAX_STRING_RETURN_HEX = 2 * (64 + 32 * 4);   // offset + length + up to 128 bytes of string
export const LABEL_MAX = 40;
export const TOKEN_ID_RE = /^(0|[1-9][0-9]{0,77})$/;
const MAX_U256 = 2n ** 256n - 1n;

export type NftStandard = "ERC721" | "ERC1155";
export interface NftOwned {
  ok: true; standard: NftStandard; collection: Address; tokenId: string; owner: Address;
  /** The contract's name() / symbol(), cleaned. UNTRUSTED display data. null if absent or unusable. */
  name: string | null; symbol: string | null;
  /** ERC-1155 only: how many of this id the account holds. */
  balance?: string;
}
export type NftCheck = NftOwned | { ok: false; code: "NFT_UNVERIFIED" | "NFT_NOT_SUPPORTED" | "NFT_NOT_OWNED" | "NFT_INVALID"; reason: string };

const word = (n: bigint) => n.toString(16).padStart(64, "0");
const addrWord = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");

/** A token id as the user may type it ("42", "#42", "0042" is not accepted: the kernel's canonical decimal form only). */
export function canonicalTokenId(raw: unknown): string | null {
  if (typeof raw !== "string" || !TOKEN_ID_RE.test(raw)) return null;
  return BigInt(raw) <= MAX_U256 ? raw : null;
}

/** Contract-supplied text, made safe to show: no control, bidi or invisible characters, single spaces, at most LABEL_MAX characters. */
export function cleanLabel(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const g = new RegExp(UNSAFE_CHARS.source, "gu");
  const t = s.replace(g, "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  const chars = [...t];
  return chars.length > LABEL_MAX ? chars.slice(0, LABEL_MAX).join("") + "…" : t;
}

function decodeString(ret: Hex): string | null {
  if (ret.length < 2 + 128 || ret.length > 2 + MAX_STRING_RETURN_HEX) return null;
  try { return decodeAbiParameters([{ type: "string" }], ret)[0] as string; } catch { return null; }
}
/** A contract that reverted answered "no"; anything else (network, timeout, RPC error) means we could not ask. */
export function isRevert(e: unknown): boolean {
  const m = `${(e as Error)?.name ?? ""} ${(e as Error)?.message ?? ""} ${String((e as { details?: unknown })?.details ?? "")}`;
  return /revert|invalid opcode|out of gas|execution failed/i.test(m);
}
function decodeBool(ret: Hex): boolean { return /^0x0{63}1$/.test(ret); }
function decodeAddress(ret: Hex): Address | null {
  return /^0x0{24}[0-9a-fA-F]{40}$/.test(ret) ? ("0x" + ret.slice(26).toLowerCase()) as Address : null;
}

/** Ask the chain whether `account` owns `tokenId` of `collection`. `allow1155`: an ERC-1155 balance also counts (import only;
 *  the kernel's transfer template is ERC-721 only). Fail closed: anything unreadable is "not verified", never "owned". */
export async function checkNftOwnership(chain: Pick<ChainReaderApi, "call">, account: Address, collectionRaw: string, tokenIdRaw: string, allow1155: boolean): Promise<NftCheck> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(collectionRaw) || /^0x0{40}$/i.test(collectionRaw)) return { ok: false, code: "NFT_INVALID", reason: "the collection must be a 0x contract address" };
  const tokenId = canonicalTokenId(tokenIdRaw);
  if (tokenId === null) return { ok: false, code: "NFT_INVALID", reason: "the token id must be a whole number (0 to 2^256-1, no leading zeros)" };
  if (typeof chain.call !== "function") return { ok: false, code: "NFT_UNVERIFIED", reason: "this chain reader cannot make contract calls, so ownership cannot be checked" };
  const collection = collectionRaw.toLowerCase() as Address;
  const call = (data: string) => chain.call!(collection, data as Hex);
  // a revert (or a non-contract answering "0x") is "no"; any other failure throws and is reported as not verified
  const supports = async (iface: string) => { try { return decodeBool(await call(SEL.supportsInterface + iface.slice(2) + "0".repeat(56))); } catch (e) { if (isRevert(e)) return false; throw e; } };
  let standard: NftStandard | null = null;
  try {
    if (await supports(IFACE_ERC721)) standard = "ERC721";
    else if (allow1155 && (await supports(IFACE_ERC1155))) standard = "ERC1155";
  } catch { return { ok: false, code: "NFT_UNVERIFIED", reason: "the chain could not be read, so the collection could not be checked" }; }
  if (!standard) return { ok: false, code: "NFT_NOT_SUPPORTED", reason: allow1155 ? "the contract does not say it is an ERC-721 or ERC-1155 collection (ERC-165)" : "the contract does not say it is an ERC-721 collection (ERC-165)" };
  let balance: string | undefined;
  try {
    if (standard === "ERC721") {
      const owner = decodeAddress(await call(SEL.ownerOf + word(BigInt(tokenId))));
      if (!owner) return { ok: false, code: "NFT_UNVERIFIED", reason: "ownerOf returned no address" };
      if (owner !== account.toLowerCase()) return { ok: false, code: "NFT_NOT_OWNED", reason: `token #${tokenId} of this collection is not owned by your account` };
    } else {
      const ret = await call(SEL.balanceOf1155 + addrWord(account) + word(BigInt(tokenId)));
      if (!/^0x[0-9a-fA-F]{64}$/.test(ret)) return { ok: false, code: "NFT_UNVERIFIED", reason: "balanceOf returned no number" };
      const b = BigInt(ret);
      if (b === 0n) return { ok: false, code: "NFT_NOT_OWNED", reason: `your account holds none of token #${tokenId} of this collection` };
      balance = b.toString();
    }
  } catch (e) {
    if (!isRevert(e)) return { ok: false, code: "NFT_UNVERIFIED", reason: "the chain could not be read, so ownership could not be checked" };
    return { ok: false, code: standard === "ERC721" ? "NFT_NOT_OWNED" : "NFT_UNVERIFIED", reason: standard === "ERC721" ? `ownerOf(${tokenId}) reverted: the token does not exist or is not readable` : "balanceOf could not be read" };
  }
  const text = async (sel: string) => { try { return cleanLabel(decodeString(await call(sel))); } catch { return null; } };
  const [name, symbol] = await Promise.all([text(SEL.name), text(SEL.symbol)]);
  return { ok: true, standard, collection, tokenId, owner: account.toLowerCase() as Address, name, symbol: symbol && [...symbol].length > 12 ? null : symbol, ...(balance ? { balance } : {}) };
}
