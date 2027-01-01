// V-046: the NFT part of the SimDiff. ERC-721 logs are told apart from ERC-20 ones by their topic count (the token id is indexed):
//   Transfer(address indexed from, address indexed to, uint256 indexed tokenId)      -> nftTransfers
//   Approval(address indexed owner, address indexed approved, uint256 indexed id)   -> approvals, kind "erc721", amount = token id
// For every NFT that moved, ownerOf(tokenId) is read right AFTER the tx in the same simulated block (one eth_simulateV1 with the
// tx followed by the reads), so the diff states who owns it afterwards, not only what the contract chose to log.
import type { Hex } from "viem";
import type { Address, SimDiff } from "../../shared/src/index.ts";
import { rpcCall } from "./rpc.ts";

export const ERC721_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const ERC721_APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
/** ownerOf(uint256) */
export const OWNER_OF = "0x6352211e";
/** At most this many moved NFTs get an ownerOf read (more than one already fails the kernel's NFT check). */
export const MAX_OWNER_READS = 8;

type NftTransfer = NonNullable<SimDiff["nftTransfers"]>[number];
const lc = (s: string) => s.toLowerCase() as Address;
const topicAddr = (t: string) => lc("0x" + t.slice(-40));

/** A 4-topic ERC-721 log, or null if the log is something else. */
export function decodeNftLog(l: { address: string; topics: string[]; data: string }): { transfer: NftTransfer } | { approval: SimDiff["approvals"][number] } | null {
  const t0 = l.topics[0]?.toLowerCase();
  if (l.topics.length !== 4 || !/^0x[0-9a-fA-F]{64}$/.test(l.topics[3] ?? "")) return null;
  const tokenId = BigInt(l.topics[3]!).toString();
  if (t0 === ERC721_TRANSFER) return { transfer: { token: lc(l.address), from: topicAddr(l.topics[1]!), to: topicAddr(l.topics[2]!), tokenId } };
  if (t0 === ERC721_APPROVAL) return { approval: { token: lc(l.address), owner: topicAddr(l.topics[1]!), spender: topicAddr(l.topics[2]!), amount: tokenId, kind: "erc721" } };
  return null;
}

export function ownerOfData(tokenId: string): Hex { return (OWNER_OF + BigInt(tokenId).toString(16).padStart(64, "0")) as Hex; }

/** A 32-byte ABI address word (upper 12 bytes zero), or null. */
export function addressWord(ret: unknown): Address | null {
  if (typeof ret !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(ret) || !/^0x0{24}/.test(ret)) return null;
  return lc("0x" + ret.slice(26));
}

/** Fill `ownerAfter` on each moved NFT: one eth_simulateV1 of [tx, ownerOf(id) ...] at the same block. A read that reverts or returns
 *  something that is not an address leaves `ownerAfter` out (the kernel then refuses an NFT transfer). */
export async function attachOwnersAfter(url: string, call: Record<string, unknown>, blockTag: Hex, moved: NftTransfer[]): Promise<void> {
  const items = moved.slice(0, MAX_OWNER_READS);
  if (!items.length) return;
  const reads = items.map((m) => ({ from: call.from, to: m.token, data: ownerOfData(m.tokenId) }));
  const sim = await rpcCall<{ calls: { status: string; returnData?: string }[] }[]>(url, "eth_simulateV1", [
    { blockStateCalls: [{ calls: [call, ...reads] }], validation: false },
    blockTag,
  ]);
  const res = sim[0]?.calls ?? [];
  if (res[0]?.status !== "0x1") return;   // the tx itself reverted here: no owner is claimed
  items.forEach((m, i) => {
    const r = res[i + 1];
    const owner = r?.status === "0x1" ? addressWord(r.returnData) : null;
    if (owner) m.ownerAfter = owner;
  });
}

