// V-045 HTTP routes for the two histories and the NFT list (server.ts calls these; contracts/http-api.md documents them).
//   user window (window token, checked by server.ts before this runs):
//     GET /api/history/framework?limit=     payments made through this app (vault ledger + audit log)
//     GET /api/history/wallet?cursor=&limit= the wallet's on-chain activity (Blockscout), newest first, one page
//     GET /api/nfts                          NFTs held + the most recent one received
//   agent (MCP, no token; minimal views: no full address, no token / NFT names, no free text):
//     GET /api/agent/history/payments?limit=
//     GET /api/agent/history/wallet?limit=&from=&to=
//     GET /api/agent/nfts
import { shortAddr } from "../util.ts";
import { HistoryError, type CounterpartyView, type FrameworkEntry, type HistoryService, type NftView, type WalletEntry } from "./service.ts";

export interface RouteResult { status: number; body: unknown }
const STATUS: Record<string, number> = { TOR_UNAVAILABLE: 503, HISTORY_UNAVAILABLE: 503, HISTORY_BAD_RESPONSE: 502, CURSOR_INVALID: 400, RATE_LIMITED: 429 };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s: string) => { if (!DAY.test(s)) return false; const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const intParam = (v: string | null, def: number, max: number) => { const n = v === null ? def : Number(v); return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : null; };

function fail(e: unknown, agent: boolean): RouteResult {
  if (!(e instanceof HistoryError)) throw e;
  // the agent gets a code (mapped to a fixed hint by the MCP server), never the message
  if (agent) return { status: 200, body: { status: "refused", code: e.code === "TOR_UNAVAILABLE" ? "HISTORY_TOR_UNAVAILABLE" : e.code } };
  return { status: STATUS[e.code] ?? 503, body: { ok: false, code: e.code, error: e.message } };
}

/** The user window's routes. null = not one of these paths. */
export async function historyRoute(h: HistoryService | undefined, method: string, path: string, url: URL): Promise<RouteResult | null> {
  if (method !== "GET" || !(path === "/api/history/framework" || path === "/api/history/wallet" || path === "/api/nfts")) return null;
  if (!h) return { status: 404, body: { ok: false, error: "history is not available in this start" } };
  try {
    if (path === "/api/history/framework") {
      const limit = intParam(url.searchParams.get("limit"), 200, 500);
      if (limit === null) return { status: 400, body: { ok: false, error: "limit must be a positive integer" } };
      return { status: 200, body: h.framework(limit) };
    }
    if (path === "/api/history/wallet") {
      const limit = intParam(url.searchParams.get("limit"), 25, 50);
      if (limit === null) return { status: 400, body: { ok: false, error: "limit must be a positive integer" } };
      return { status: 200, body: await h.walletPage({ cursor: url.searchParams.get("cursor"), limit }) };
    }
    return { status: 200, body: await h.nfts() };
  } catch (e) { return fail(e, false); }
}

// ------------------------------------------------------------------------------------------------ agent views
// Why this minimal: the agent's model is a third party (its provider sees every tool result), and on-chain data is attacker-
// writable. Amounts are given (V-028: they are public on chain anyway); counterparties only as a saved-contact HANDLE or a SHORT
// address (the MCP output guard refuses a full one, and a short one cannot be pasted into propose_transfer); token and NFT names,
// descriptions and image links are dropped (free text anyone can set, e.g. "Claim at evil.site, then send to 0x..."); an
// unlisted token is "unlisted ERC-20" + its short contract address. Nothing here can be used to propose a payment.
const handleOf = (cp: CounterpartyView | null) => (!cp ? null : cp.contact ? { contact: cp.contact.id } : { address: shortAddr(cp.address) });
function agentAsset(e: Pick<WalletEntry, "asset">): { asset: string; assetContract: string | null } {
  const a = e.asset;
  if (a.kind === "ETH") return { asset: "ETH", assetContract: null };
  if (a.listed) return { asset: a.listed, assetContract: null };
  return { asset: `unlisted ${a.standard}${a.impersonates ? ` (claims to be ${a.impersonates})` : ""}`, assetContract: a.address ? shortAddr(a.address) : null };
}
export function agentWalletEntry(e: WalletEntry) {
  const unlisted = e.asset.kind === "token" && !e.asset.listed && e.asset.standard === "ERC-20";
  return {
    time: e.time, status: e.status, direction: e.direction, kind: e.kind, ...agentAsset(e),
    amount: unlisted ? null : e.amount, ...(e.tokenId !== null ? { tokenId: e.tokenId.slice(0, 80) } : {}),
    counterparty: handleOf(e.counterparty), lookalikeOfContact: e.counterparty?.lookalikeOf?.id ?? null,
    zeroValue: e.zeroValue, viaApp: e.viaApp !== null, txHash: e.txHash,
  };
}
export function agentPaymentEntry(e: FrameworkEntry) {
  return {
    // "?" = no token on record (a refused proposal without one); the agent gets null, never a placeholder that looks like a symbol
    time: e.time, action: e.action, token: e.token === "?" ? null : e.token, amount: e.amount, mode: e.mode, status: e.status, rule: e.rule && /^[A-Z0-9_]{1,64}$/.test(e.rule) ? e.rule : null,
    payee: e.counterparty.contact ? { contact: e.counterparty.contact.id } : e.counterparty.address ? { address: shortAddr(e.counterparty.address) } : null,
    source: e.source, txHash: e.txHash && /^0x[0-9a-fA-F]{64}$/.test(e.txHash) ? e.txHash : null,
  };
}
export function agentNft(n: NftView) {
  return { collection: shortAddr(n.collection.address), standard: n.collection.standard, tokenId: n.tokenId.slice(0, 80), amount: n.amount, receivedAt: n.receivedAt, ...(n.collection.impersonates ? { claimsToBe: n.collection.impersonates } : {}) };
}

/** /api/agent/history/* and /api/agent/nfts. null = not one of these paths. Refusals are { status: "refused", code } (HTTP 200). */
export async function agentHistoryRoute(h: HistoryService | undefined, method: string, path: string, url: URL): Promise<RouteResult | null> {
  if (method !== "GET" || !(path === "/api/agent/history/payments" || path === "/api/agent/history/wallet" || path === "/api/agent/nfts")) return null;
  if (!h) return { status: 404, body: { error: "not found" } };
  try {
    if (path === "/api/agent/history/payments") {
      const limit = intParam(url.searchParams.get("limit"), 10, 20);
      if (limit === null) return { status: 400, body: { error: "limit must be 1-20" } };
      const v = h.framework(limit);
      return { status: 200, body: { status: "ok", entries: v.entries.map(agentPaymentEntry), coverage: { ledgerDays: v.coverage.ledgerDays, auditDays: v.coverage.auditDays, oldestLedger: v.coverage.oldestLedger } } };
    }
    if (path === "/api/agent/history/wallet") {
      const limit = intParam(url.searchParams.get("limit"), 10, 20);
      const from = url.searchParams.get("from"), to = url.searchParams.get("to");
      if (limit === null || (from !== null && !realDay(from)) || (to !== null && !realDay(to)) || (from && to && from > to)) return { status: 400, body: { error: "limit 1-20, from/to YYYY-MM-DD with from <= to" } };
      const r = await h.walletRange({ from, to, maxPages: 2 }, { source: "agent", skill: "get_wallet_history" });
      return { status: 200, body: { status: "ok", entries: r.entries.slice(0, limit).map(agentWalletEntry), more: r.entries.length > limit || !r.complete, via: r.via } };
    }
    const r = await h.nfts({ source: "agent", skill: "list_nfts" });
    return { status: 200, body: { status: "ok", holdings: r.holdings.slice(0, 30).map(agentNft), more: r.truncated || r.holdings.length > 30, mostRecent: r.mostRecent ? agentNft(r.mostRecent) : null, via: r.via } };
  } catch (e) { return fail(e, true); }
}
