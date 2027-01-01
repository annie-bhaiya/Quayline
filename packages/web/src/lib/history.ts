// V-045 History in this UI: the three user-channel calls (window token) and the words each entry is shown with. Pure where it can be.
// The wallet history and NFT names come from Blockscout: anyone can write them. They are shown as text (never HTML), marked as
// such, and a name never stands in for an address. NFT images are never loaded until the user asks for one (the image host
// would learn the user's IP address).
import { ORCH, TOKEN_HEADER } from "./proto.ts";

export interface ContactRef { id: string; label: string }
export interface FrameworkEntry {
  ts: number; time: string; action: "payment" | "standing order payment" | "swap"; token: string; amount: string;
  counterparty: { address: string | null; contact: ContactRef | null; text: string | null };
  mode: "A" | "B" | null; status: "paid" | "sent" | "approved" | "waiting" | "expired" | "rejected" | "refused" | "failed";
  rule: string | null; txHash: string | null; approvalId: string | null; source: "chat" | "agent" | "scheduler";
}
export interface FrameworkView { entries: FrameworkEntry[]; coverage: { ledgerDays: number; auditDays: number; oldestLedger: string | null; oldestAudit: string | null; text: string } }
export interface WalletEntry {
  id: string; ts: number | null; time: string | null; status: "ok" | "failed" | "pending"; kind: "native" | "internal" | "token"; direction: "in" | "out" | "self";
  counterparty: { address: string; contact: ContactRef | null; lookalikeOf: ContactRef | null; flagged: boolean } | null;
  asset: { kind: "ETH" | "token"; address: string | null; standard: string; listed: string | null; untrusted: { name: string | null; symbol: string | null } | null; impersonates: string | null; flagged: boolean };
  amount: string; amountBase: string; unit: string; decimals: number | null; tokenId: string | null; zeroValue: boolean; txHash: string;
  viaApp: { approvalId: string; mode: "A" | "B" } | null;
}
export interface WalletPage { account: string; via: "direct" | "tor"; source: string; entries: WalletEntry[]; next: string | null; skipped: number }
export interface NftView {
  collection: { address: string; standard: string; untrusted: { name: string | null; symbol: string | null }; flagged: boolean; impersonates: string | null };
  tokenId: string; amount: string; untrusted: { name: string | null; description: string | null; imageUrl: string | null; imageHost: string | null };
  receivedAt: string | null; receivedTx: string | null;
}
export interface NftList { account: string; via: "direct" | "tor"; source: string; holdings: NftView[]; truncated: boolean; mostRecent: NftView | null; mostRecentNote: string | null; skipped: number }

export class HistoryError extends Error { constructor(public code: string | null, msg: string) { super(msg); } }
async function get<T>(token: () => string | null, path: string): Promise<T> {
  const t = token();
  const r = await fetch(ORCH + path, { headers: t ? { [TOKEN_HEADER]: t } : {} });
  const j = await r.json().catch(() => ({})) as { code?: string; error?: string };
  if (!r.ok) throw new HistoryError(j.code ?? null, errorText(j.code ?? null, j.error ?? `HTTP ${r.status}`));
  return j as T;
}
export function historyApi(token: () => string | null) {
  return {
    framework: () => get<FrameworkView>(token, "/api/history/framework"),
    wallet: (cursor?: string | null) => get<WalletPage>(token, `/api/history/wallet${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
    nfts: () => get<NftList>(token, "/api/nfts"),
  };
}
export type HistoryApi = ReturnType<typeof historyApi>;

/** The refusal, in words. */
export function errorText(code: string | null, fallback: string): string {
  if (code === "TOR_UNAVAILABLE") return "History lookups are set to go through Tor, and Tor isn't available right now, so nothing was looked up. Try again in a minute, or turn that off in Privacy and data.";
  if (code === "HISTORY_UNAVAILABLE") return "Blockscout (the public Sepolia explorer this history comes from) could not be reached. Try again later.";
  if (code === "HISTORY_BAD_RESPONSE") return "Blockscout answered something this app does not accept, so nothing is shown.";
  return fallback;
}

export const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
/** "2026-11-24T10:05:00Z" -> "24 Nov 2026, 10:05 UTC" */
export function when(iso: string | null): string {
  if (!iso) return "pending";
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return iso;
  const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${M[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

export const FRAMEWORK_STATUS: Record<FrameworkEntry["status"], { tone: "ok" | "check" | "stop" | "query" | ""; text: string }> = {
  paid: { tone: "ok", text: "Paid" }, sent: { tone: "ok", text: "Sent" }, approved: { tone: "check", text: "Approved, not confirmed" },
  waiting: { tone: "query", text: "Waiting for you" }, expired: { tone: "", text: "Not approved (expired)" }, rejected: { tone: "", text: "You rejected it" },
  refused: { tone: "stop", text: "Refused by your limits" }, failed: { tone: "stop", text: "Stopped after approval" },
};
export function frameworkWho(e: FrameworkEntry): string {
  const c = e.counterparty;
  if (c.contact) return c.contact.label;
  if (c.address) return c.address;
  return c.text ?? "unknown";
}
export const sourceText = (s: FrameworkEntry["source"]) => (s === "agent" ? "via your agent" : s === "scheduler" ? "automatic payment" : "from this chat");

/** What the asset is, in words. A token that is not on your list is never shown with your token's name. */
export function assetText(e: Pick<WalletEntry, "asset">): string {
  const a = e.asset;
  if (a.kind === "ETH") return "ETH";
  if (a.listed) return a.listed;
  const own = a.untrusted?.symbol ?? a.untrusted?.name;
  const std = a.standard === "ERC-20" ? "token" : `NFT (${a.standard})`;
  return own ? `${std} calling itself "${own}"` : `unnamed ${std}`;
}
/** Warnings for one entry: poisoning look-alikes, fake copies of your tokens, zero-value transfers, Blockscout scam flags. */
export function warnings(e: WalletEntry): string[] {
  const w: string[] = [];
  if (e.counterparty?.lookalikeOf) w.push(`This address only looks like your contact ${e.counterparty.lookalikeOf.label}: it is a different address. Never copy it from here.`);
  if (e.asset.impersonates) w.push(`Not your ${e.asset.impersonates}: a different token that uses the same name.`);
  if (e.zeroValue && e.kind === "token") w.push("A transfer of 0: often sent to plant a look-alike address in your history.");
  if (e.counterparty?.flagged || e.asset.flagged) w.push("Blockscout marks this as a likely scam.");
  return w;
}
export function directionText(e: Pick<WalletEntry, "direction">): string { return e.direction === "in" ? "Received" : e.direction === "out" ? "Sent" : "To yourself"; }
export function amountText(e: WalletEntry): string {
  if (e.asset.standard === "ERC-721") return e.tokenId ? `#${shortId(e.tokenId)}` : "1 item";
  if (e.asset.standard === "ERC-1155") return `${e.amount} × #${shortId(e.tokenId ?? "?")}`;
  if (e.asset.kind === "ETH" || e.asset.listed) return `${e.amount} ${e.unit}`;
  return e.decimals !== null ? `${e.amount} (decimals as the token claims)` : `${e.amountBase} base units`;
}
export const shortId = (id: string) => (id.length > 16 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id);
/** The NFT's display name: its own (untrusted) name, else collection + id. */
export function nftTitle(n: NftView): string {
  return n.untrusted.name ?? `${n.collection.untrusted.name ?? n.collection.untrusted.symbol ?? short(n.collection.address)} #${shortId(n.tokenId)}`;
}
/** The click-to-load line for an NFT image: what loading it reveals. */
export function imageNotice(n: NftView): string | null {
  return n.untrusted.imageUrl && n.untrusted.imageHost ? `Load image from ${n.untrusted.imageHost}: that site will see your IP address and that you own this NFT.` : null;
}
