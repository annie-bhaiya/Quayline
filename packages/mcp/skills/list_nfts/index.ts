// list_nfts (V-045): NFTs held (Blockscout's claim) and the most recent one received. No names, descriptions or image links: those
// are attacker-settable text. Collections are short contract addresses.
import { ISO_RE, call, isObj, ok, refuse, semanticRefusal, type Plan, type ToolOutcome } from "../../src/skill.ts";

const SHORT = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const ID = /^[0-9]{1,80}$/;
const STD = new Set(["ERC-721", "ERC-1155", "ERC-404"]);

export function plan(): Plan { return call({ op: "nfts" }); }

function nft(n: unknown) {
  if (!isObj(n) || typeof n.collection !== "string" || !SHORT.test(n.collection) || !STD.has(n.standard) || typeof n.tokenId !== "string" || !ID.test(n.tokenId)
    || typeof n.amount !== "string" || !ID.test(n.amount) || !(n.receivedAt === null || (typeof n.receivedAt === "string" && ISO_RE.test(n.receivedAt)))) return null;
  return { collection: n.collection, standard: n.standard, tokenId: n.tokenId, amount: n.amount, receivedAt: n.receivedAt,
    ...(typeof n.claimsToBe === "string" && /^[A-Za-z0-9]{1,12}$/.test(n.claimsToBe) ? { claimsToBe: n.claimsToBe } : {}) };
}

export function present(body: unknown): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  const bad = semanticRefusal(body); if (bad) return bad;
  if (!Array.isArray(body.holdings) || body.holdings.length > 30 || typeof body.more !== "boolean") return refuse("ORCHESTRATOR_ERROR");
  const holdings = body.holdings.map(nft);
  if (holdings.some((h) => h === null)) return refuse("ORCHESTRATOR_ERROR");
  const mostRecent = body.mostRecent == null ? null : nft(body.mostRecent);
  if (body.mostRecent != null && !mostRecent) return refuse("ORCHESTRATOR_ERROR");
  return ok({ holdings, more: body.more, mostRecent,
    hint: holdings.length ? "Ownership is the explorer's claim. Names are not shown here on purpose; the user can see them in the app's History page." : "The explorer lists no NFTs for this wallet." });
}
