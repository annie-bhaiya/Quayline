// V-045 History: two separate histories and the NFTs the wallet holds.
//   framework() : payments made THROUGH THIS APP, from the vault spend ledger + the audit log (local, nothing is fetched)
//   walletPage(): ALL on-chain activity of the wallet, from Blockscout (packages/simulator/src/blockscout.ts), newest first
//   nfts()      : NFTs the wallet holds (Blockscout's claim) and the most recent one received that is still held
// The wallet history is UNTRUSTED data: it is shown and summarised, never used as a source of a payment's recipient or amount
// (semantic/walletTools.ts refuses that, the agent views carry no full address). Counterparties are labelled only by an exact
// saved-contact match; an address that only LOOKS like a saved contact (same first/last characters) is flagged (address poisoning).
// Transport: direct HTTPS by default; with the user's "history_via_tor" setting on, through the Tor egress, and never directly
// when Tor is not available (fail closed: TOR_UNAVAILABLE, nothing sent).
import { BLOCKSCOUT_HOST, BlockscoutClient, BlockscoutError, cleanParams, directGet, type ChainMove, type HttpGet, type NftHolding, type Page, type PageParams, type Transport, type Via } from "../../../simulator/src/blockscout.ts";
import type { Address, AuditLine, Contact, VaultApi } from "../../../shared/src/index.ts";
import type { AuditLogger } from "../audit.ts";
import type { TorEgressApi } from "../torEgress.ts";
import { findSavedContact } from "../agent.ts";
import { OUTPUT_SCAN, scanSecret } from "../secretFilter.ts";
import { checksum, fromBaseUnits, isLookalike, lower, shortAddr } from "../util.ts";

export const HISTORY_TOR_SETTING = "history_via_tor";
export const WALLET_PAGE = 25;
export const NFT_PAGES = 4;                 // at most 4 x 50 holdings are read
const NFT_IN_PAGES = 3;                     // incoming NFT transfers read to find "most recent"
const AGENT_PER_MINUTE = 12;
const LEDGER_DAYS = 30;
const SOURCES = ["transactions", "internal", "tokens"] as const;
type Src = (typeof SOURCES)[number];

export type HistoryCode = "TOR_UNAVAILABLE" | "HISTORY_UNAVAILABLE" | "HISTORY_BAD_RESPONSE" | "CURSOR_INVALID" | "RATE_LIMITED";
export class HistoryError extends Error { constructor(public code: HistoryCode, message: string) { super(message); } }

export interface HistoryDeps {
  vault: Pick<VaultApi, "setting" | "ledger" | "contacts" | "policy">;
  audit: Pick<AuditLogger, "read" | "write">;
  account: () => Address;
  tor?: TorEgressApi;
  now?: () => number;                 // seconds
  /** Direct transport (tests inject a fake; default: fetch with a byte cap). */
  direct?: HttpGet;
  base?: string;
}
/** Who asked: the user's chat window (page or chat tool) or a connected agent (rate-limited). */
export type Asker = { source: "user" } | { source: "agent"; skill: string };

// ------------------------------------------------------------------------------------------------ views (user window)
export interface ContactRef { id: string; label: string }
export interface CounterpartyView {
  address: string;                    // EIP-55
  contact: ContactRef | null;         // exact saved, confirmed contact only
  lookalikeOf: ContactRef | null;     // NOT that contact: same first/last characters (address poisoning)
  flagged: boolean;                   // Blockscout marks it as a scam (a hint)
}
export interface AssetView {
  kind: "ETH" | "token";
  /** the token contract (EIP-55), tokens only */
  address: string | null;
  standard: "ETH" | "ERC-20" | "ERC-721" | "ERC-1155" | "ERC-404";
  /** the symbol from YOUR token list when the contract is on it; null otherwise */
  listed: string | null;
  /** what the token contract calls itself (sanitised; anyone can pick any name) */
  untrusted: { name: string | null; symbol: string | null } | null;
  /** an unlisted token whose name or symbol claims to be one of yours (e.g. a fake "USDC") */
  impersonates: string | null;
  flagged: boolean;
}
export interface WalletEntry {
  id: string;
  ts: number | null; time: string | null;
  status: "ok" | "failed" | "pending";
  kind: "native" | "internal" | "token";
  direction: "in" | "out" | "self";
  counterparty: CounterpartyView | null;
  asset: AssetView;
  /** human units when the decimals are known (your list, ETH, or the token's own claim), else base units with `unit: "base units"` */
  amount: string; amountBase: string; unit: string;
  /** the decimals `amount` was formatted with: 18 for ETH, your list's for a listed token, the token's own claim, or null (base units / items) */
  decimals: number | null;
  tokenId: string | null;
  zeroValue: boolean;
  txHash: string;
  /** this transaction is one of the payments made through this app (matched by tx hash) */
  viaApp: { approvalId: string; mode: "A" | "B" } | null;
}
export interface WalletPageView {
  account: string; via: Via; source: string;
  entries: WalletEntry[];
  next: string | null;
  /** items Blockscout returned that did not parse (skipped, never guessed) */
  skipped: number;
}
export interface FrameworkEntry {
  ts: number; time: string;
  action: "payment" | "standing order payment" | "swap";
  token: string; amount: string;
  counterparty: { address: string | null; contact: ContactRef | null; text: string | null };
  mode: "A" | "B" | null;
  /** paid = in the spend ledger (confirmed); sent = signed, not (yet) in the ledger; approved = approved, never reported sent;
   *  waiting = proposed, still open; expired = proposed, never approved; rejected = you rejected it; refused = the policy kernel
   *  refused it; failed = stopped after approval (e.g. the simulation changed, or the mined tx did not match). */
  status: "paid" | "sent" | "approved" | "waiting" | "expired" | "rejected" | "refused" | "failed";
  rule: string | null;
  txHash: string | null; approvalId: string | null;
  source: "chat" | "agent" | "scheduler";
}
export interface FrameworkView {
  entries: FrameworkEntry[];
  coverage: { ledgerDays: number; auditDays: number; oldestLedger: string | null; oldestAudit: string | null; text: string };
}
export interface NftView {
  collection: { address: string; standard: string; untrusted: { name: string | null; symbol: string | null }; flagged: boolean; impersonates: string | null };
  tokenId: string; amount: string;
  untrusted: { name: string | null; description: string | null; imageUrl: string | null; imageHost: string | null };
  /** from the incoming transfers read (null = not among them) */
  receivedAt: string | null; receivedTx: string | null;
}
export interface NftListView {
  account: string; via: Via; source: string;
  holdings: NftView[];
  /** more holdings than were read (NFT_PAGES pages) */
  truncated: boolean;
  /** the latest incoming ERC-721 / ERC-1155 transfer whose token is still held (Blockscout's claim; V-046 checks ownership on chain) */
  mostRecent: NftView | null;
  mostRecentNote: string | null;
  skipped: number;
}

// ------------------------------------------------------------------------------------------------ cursor
interface SrcState { p: PageParams | null; k: number; d: boolean }
type CursorState = Record<Src, SrcState>;
const fresh = (): CursorState => ({ transactions: { p: null, k: 0, d: false }, internal: { p: null, k: 0, d: false }, tokens: { p: null, k: 0, d: false } });
export function encodeCursor(s: CursorState): string { return Buffer.from(JSON.stringify({ v: 1, s }), "utf8").toString("base64url"); }
/** A cursor from a client: re-validated key by key; anything else is refused (never forwarded to Blockscout as text). */
export function decodeCursor(c: string): CursorState {
  const bad = () => new HistoryError("CURSOR_INVALID", "bad cursor");
  if (typeof c !== "string" || c.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(c)) throw bad();
  let o: any; try { o = JSON.parse(Buffer.from(c, "base64url").toString("utf8")); } catch { throw bad(); }
  if (!o || o.v !== 1 || !o.s || typeof o.s !== "object" || Object.keys(o.s).sort().join() !== [...SOURCES].sort().join()) throw bad();
  const out = fresh();
  for (const k of SOURCES) {
    const x = o.s[k];
    if (!x || typeof x !== "object" || Object.keys(x).some((y) => !["p", "k", "d"].includes(y)) || typeof x.d !== "boolean" || !Number.isInteger(x.k) || x.k < 0 || x.k > 200) throw bad();
    const p = x.p === null ? null : cleanParams(x.p);
    if (x.p !== null && p === null) throw bad();
    out[k] = { p, k: x.k, d: x.d };
  }
  return out;
}

type Key = [number, number, number];
const keyOf = (m: ChainMove): Key => [m.ts ?? Number.MAX_SAFE_INTEGER, m.blockNumber ?? Number.MAX_SAFE_INTEGER, m.index];
const cmp = (a: Key, b: Key) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const kindRank = { native: 2, internal: 1, token: 0 } as const;

const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Untrusted text that looks like a seed phrase or a key is not passed on (it would trip the secret filter at every exit anyway). */
const safe = (s: string | null): string | null => (s && scanSecret(s, OUTPUT_SCAN).blocked ? "[hidden: looked like a secret]" : s);

/** An unlisted token's own name or symbol claims to be the listed `sym`: equal to it once punctuation and case are dropped ("U.S.D.C"),
 *  or one of its words is exactly `sym` ("Fake USDC", "USDC.e" -> words USDC, E). A word that merely contains the symbol ("Tether USD"
 *  contains ETH, "Method") is not a claim: a substring test flags ordinary tokens and teaches the user to ignore the warning. */
export function claimsSymbol(claims: (string | null | undefined)[], sym: string): boolean {
  const compact = sym.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!compact) return false;
  return claims.some((raw) => {
    const s = (raw ?? "").normalize("NFKC").toUpperCase();
    return s.replace(/[^A-Z0-9]/g, "") === compact || s.split(/[^A-Z0-9]+/).includes(compact);
  });
}

export class HistoryService {
  readonly client: BlockscoutClient;
  private now: () => number;
  private agentCalls: number[] = [];
  private sent: { n: number; via: Via | null; failed: number } = { n: 0, via: null, failed: 0 };
  constructor(private d: HistoryDeps) {
    this.now = d.now ?? (() => Math.floor(Date.now() / 1000));
    this.client = new BlockscoutClient({
      ...(d.base ? { base: d.base } : {}), now: this.now, transport: () => this.transport(),
      onRequest: (e) => { this.sent.n++; this.sent.via = e.via; if (!e.ok) this.sent.failed++; },
    });
  }

  /** The user's choice (vault setting; missing = off = direct). */
  via(): Via { return this.d.vault.setting(HISTORY_TOR_SETTING) === "1" ? "tor" : "direct"; }
  torAvailable(): boolean { return !!this.d.tor?.fetch; }
  private transport(): Transport {
    if (this.via() === "direct") return { via: "direct", get: this.d.direct ?? directGet };
    const tor = this.d.tor;
    if (!tor?.fetch) throw new BlockscoutError("TOR_UNAVAILABLE", "History lookups are set to go through Tor, and Tor is not available in this start; nothing was sent.");
    return { via: "tor", get: async (url, o) => {
      const r = await tor.fetch!(url);
      if (typeof r?.status !== "number" || typeof r.body !== "string") throw new Error("bad answer from the Tor egress");
      if (Buffer.byteLength(r.body) > o.maxBytes) throw new Error("response too large");
      return r;
    } };
  }
  clear(): void { this.client.clear(); this.agentCalls = []; }

  /** Run one lookup: rate limit for agents, one audit line if anything left this machine, BlockscoutError -> HistoryError. */
  private async lookup<T>(what: string, who: Asker, fn: () => Promise<T>): Promise<T> {
    if (who.source === "agent") {
      const t = Date.now();
      this.agentCalls = this.agentCalls.filter((x) => t - x < 60_000);
      if (this.agentCalls.length >= AGENT_PER_MINUTE) throw new HistoryError("RATE_LIMITED", "too many history lookups from the agent in the last minute");
      this.agentCalls.push(t);
    }
    const before = { ...this.sent };
    try { return await fn(); }
    catch (e) { if (e instanceof BlockscoutError) throw new HistoryError(e.code, e.message); throw e; }
    finally {
      const n = this.sent.n - before.n;
      if (n > 0) {
        const via = this.sent.via ?? this.via();
        this.d.audit.write({
          task: "T1", verdict: { kind: "ALLOW", rule: "HISTORY_LOOKUP", reason: `${what}: ${n} request(s) to Blockscout ${via === "tor" ? "through Tor" : "directly"}${this.sent.failed - before.failed ? `, ${this.sent.failed - before.failed} failed` : ""}` },
          disclosed: { public_chain: [], rpc: [`${BLOCKSCOUT_HOST}: this wallet's address, ${via === "tor" ? "from a Tor exit (not your IP address)" : "from your IP address"}`], model: [], logs: ["lookup kind and count"] },
          ...(who.source === "agent" ? { source: "agent" as const, skill: who.skill } : {}),
        });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------- helpers
  private contacts(): Contact[] { return this.d.vault.contacts(); }
  private tokens(): { symbol: string; address: Address; decimals: number }[] { return this.d.vault.policy().tokens as any; }
  /** tx hash -> the app payment it belongs to (ledger rows, and audit lines that recorded a signed tx). */
  private appTxs(): Map<string, { approvalId: string; mode: "A" | "B" }> {
    const m = new Map<string, { approvalId: string; mode: "A" | "B" }>();
    for (const l of this.d.vault.ledger(100_000)) if (l.txHash) m.set(l.txHash.toLowerCase(), { approvalId: l.approvalId, mode: l.mode });
    for (const a of this.d.audit.read(20_000)) {
      const h = a.signed?.tx_hash;
      if (h && /^0x[0-9a-fA-F]{64}$/.test(h) && !m.has(h.toLowerCase())) m.set(h.toLowerCase(), { approvalId: a.approval_id ?? "", mode: a.task === "T3" ? "B" : "A" });
    }
    return m;
  }
  private counterparty(a: Address, cs: Contact[]): CounterpartyView {
    const c = findSavedContact(a, cs);
    const lk = this.d.vault.policy().lookalike ?? { prefix: 3, suffix: 4 };
    const look = c ? undefined : cs.find((x) => x.confirmed && x.prov !== "UNTRUSTED" && isLookalike(a, x.address, lk.prefix, lk.suffix));
    return { address: checksum(a), contact: c ? { id: c.id, label: c.label } : null, lookalikeOf: look ? { id: look.id, label: look.label } : null, flagged: false };
  }
  private asset(m: { token: ChainMove["token"] }): AssetView {
    if (!m.token) return { kind: "ETH", address: null, standard: "ETH", listed: "ETH", untrusted: null, impersonates: null, flagged: false };
    const t = m.token, listed = this.tokens().find((x) => lower(x.address) === t.address);
    const imp = listed ? null : this.tokens().map((x) => x.symbol).find((sym) => claimsSymbol([t.untrusted.symbol, t.untrusted.name], sym)) ?? null;
    return { kind: "token", address: checksum(t.address), standard: t.standard, listed: listed?.symbol ?? null,
      untrusted: { name: safe(t.untrusted.name), symbol: safe(t.untrusted.symbol) }, impersonates: imp, flagged: t.flagged };
  }
  private entry(m: ChainMove, me: Address, cs: Contact[], app: Map<string, { approvalId: string; mode: "A" | "B" }>): WalletEntry {
    const out = m.from.address === me, inn = m.to?.address === me;
    const direction = out && inn ? "self" : out ? "out" : "in";
    const other = direction === "out" ? m.to : direction === "in" ? m.from : m.to;
    const cp = other ? { ...this.counterparty(other.address, cs), flagged: other.flagged } : null;
    const asset = this.asset(m);
    const listed = m.token ? this.tokens().find((x) => lower(x.address) === m.token!.address) : undefined;
    let amount = m.value, unit = "base units", decimals: number | null = null;
    if (!m.token) { amount = fromBaseUnits(m.value, 18); unit = "ETH"; decimals = 18; }
    else if (m.token.standard === "ERC-721" || m.token.standard === "ERC-1155") unit = "items";
    else if (listed) { amount = fromBaseUnits(m.value, listed.decimals); unit = listed.symbol; decimals = listed.decimals; }
    else if (m.token.decimals !== null) { amount = fromBaseUnits(m.value, m.token.decimals); unit = "units (decimals as the token claims)"; decimals = m.token.decimals; }
    return {
      id: `${m.txHash}:${m.kind}:${m.index}`, ts: m.ts, time: m.ts === null ? null : iso(m.ts), status: m.status, kind: m.kind, direction, counterparty: cp, asset,
      amount, amountBase: m.value, unit, decimals, tokenId: m.tokenId, zeroValue: m.value === "0", txHash: m.txHash, viaApp: app.get(m.txHash) ?? null,
    };
  }

  // ---------------------------------------------------------------------------------------------- wallet history
  /** One page of the wallet's on-chain activity, newest first, merged from three Blockscout lists. The cursor carries each list's own
   *  position; a merged page only goes down to the oldest item every unfinished list has reached (the rest waits for the next page). */
  async walletPage(o: { cursor?: string | null; limit?: number } = {}, who: Asker = { source: "user" }): Promise<WalletPageView> {
    const st = o.cursor ? decodeCursor(o.cursor) : fresh();
    const limit = Math.min(Math.max(1, o.limit ?? WALLET_PAGE), 50);
    const me = lower(this.d.account());
    return this.lookup("wallet history", who, async () => {
      const r = await this.mergedPage(me, st, limit);
      const cs = this.contacts(), app = this.appTxs();
      return { account: checksum(me), via: this.via(), source: BLOCKSCOUT_HOST, entries: r.moves.map((m) => this.entry(m, me, cs, app)), next: r.next, skipped: r.skipped };
    });
  }

  private async mergedPage(me: Address, st0: CursorState, limit: number): Promise<{ moves: ChainMove[]; next: string | null; skipped: number }> {
    const st: CursorState = structuredClone(st0);
    let pages: Partial<Record<Src, Page<ChainMove>>> = {};
    let skipped = 0;
    // stale: lists that moved on in the LAST round, so pages[s] is the used-up page while st[s] already points at its successor.
    // bound: the key of the last item seen in a list; each list is newest first, so everything it has not shown yet is at most that.
    let stale = new Set<Src>();
    const bound: Partial<Record<Src, Key | null>> = {};
    // fetch the current page of every unfinished list; a page with nothing left (all parsed items used or all malformed) moves on
    for (let round = 0; round < 6; round++) {
      pages = {}; stale = new Set();
      const live = SOURCES.filter((s) => !st[s].d);
      const got = await Promise.all(live.map((s) => this.client.moves(s, me, st[s].p)));
      live.forEach((s, i) => { pages[s] = got[i]!; });
      for (const s of live) {
        const p = pages[s]!;
        if (p.items.length - st[s].k > 0) continue;
        if (st[s].k === 0) skipped += p.skipped;
        const last = p.items[p.items.length - 1];
        if (last) bound[s] = keyOf(last); else if (!(s in bound)) bound[s] = null;
        st[s] = p.next ? { p: p.next, k: 0, d: false } : { p: null, k: 0, d: true };
        if (!st[s].d) stale.add(s);
      }
      if (!stale.size) break;
    }
    // a list still moving after the last round was not read past its used-up page: its next page is fetched by the next call (st[s]
    // already points there). Nothing older than what it may still hold is shown now; when that is unknown, nothing is shown.
    if ([...stale].some((s) => !bound[s])) return { moves: [], next: encodeCursor(st), skipped };
    const live = SOURCES.filter((s) => !st[s].d && pages[s] && !stale.has(s));
    for (const s of live) if (st[s].k === 0) skipped += pages[s]!.skipped;
    // the watermark: a list with more pages may still hold items newer than anything below its last item on this page
    let floor: Key | null = null;
    for (const s of stale) { const k = bound[s]!; if (!floor || cmp(k, floor) > 0) floor = k; }
    for (const s of live) {
      const p = pages[s]!, last = p.items[p.items.length - 1];
      if (p.next && last) { const k = keyOf(last); if (!floor || cmp(k, floor) > 0) floor = k; }
    }
    const cand = live.flatMap((s) => pages[s]!.items.slice(st[s].k).map((m) => ({ s, m })))
      .filter((x) => !floor || cmp(keyOf(x.m), floor) >= 0)
      .sort((a, b) => cmp(keyOf(b.m), keyOf(a.m)) || kindRank[b.m.kind] - kindRank[a.m.kind])
      .slice(0, limit);
    const used: Record<Src, number> = { transactions: 0, internal: 0, tokens: 0 };
    for (const x of cand) used[x.s]++;
    for (const s of live) {
      const p = pages[s]!, k = st[s].k + used[s];
      st[s] = k < p.items.length ? { p: st[s].p, k, d: false } : p.next ? { p: p.next, k: 0, d: false } : { p: null, k: 0, d: true };
    }
    const done = SOURCES.every((s) => st[s].d);
    return { moves: cand.map((x) => x.m), next: done ? null : encodeCursor(st), skipped };
  }

  /** Wallet activity between two UTC days (inclusive), newest first, for the chat tool and the agent: reads pages until it is past
   *  `from`, at most `maxPages` merged pages. `complete` is false when it stopped before reaching `from`. */
  async walletRange(o: { from?: string | null; to?: string | null; maxPages?: number }, who: Asker = { source: "user" }): Promise<{ entries: WalletEntry[]; complete: boolean; via: Via }> {
    const fromTs = o.from ? Date.parse(`${o.from}T00:00:00Z`) / 1000 : null, toTs = o.to ? Date.parse(`${o.to}T23:59:59Z`) / 1000 : null;
    const me = lower(this.d.account());
    return this.lookup("wallet history (range)", who, async () => {
      const cs = this.contacts(), app = this.appTxs();
      let st = fresh(); const out: WalletEntry[] = []; let complete = false;
      for (let i = 0; i < (o.maxPages ?? 4); i++) {
        const r = await this.mergedPage(me, st, 50);
        for (const m of r.moves) {
          if (fromTs !== null && m.ts !== null && m.ts < fromTs) { complete = true; break; }
          if (toTs !== null && m.ts !== null && m.ts > toTs) continue;
          if (m.ts === null && toTs !== null) continue;     // pending: not "in" a past range
          out.push(this.entry(m, me, cs, app));
        }
        if (complete || !r.next) { complete = true; break; }
        st = decodeCursor(r.next);
      }
      return { entries: out, complete, via: this.via() };
    });
  }

  // ---------------------------------------------------------------------------------------------- NFTs
  /** The NFTs Blockscout says this wallet holds, and the most recent one received that is still held. Reusable (V-046). */
  async nfts(who: Asker = { source: "user" }): Promise<NftListView> {
    const me = lower(this.d.account());
    return this.lookup("NFT holdings", who, async () => {
      const held: NftHolding[] = []; let p: PageParams | null = null, truncated = false, skipped = 0;
      for (let i = 0; i < NFT_PAGES; i++) {
        const pg = await this.client.nfts(me, p);
        held.push(...pg.items); skipped += pg.skipped;
        if (!pg.next) break;
        p = pg.next;
        if (i === NFT_PAGES - 1) truncated = true;
      }
      const key = (c: string, id: string) => `${c}:${id}`;
      const heldKeys = new Set(held.map((h) => key(h.collection.address, h.tokenId)));
      // incoming NFT transfers, newest first: the first one whose token is still held is "the most recent NFT"
      const received = new Map<string, ChainMove>();
      let ip: PageParams | null = null;
      for (let i = 0; i < NFT_IN_PAGES; i++) {
        const pg = await this.client.moves("nftTransfersIn", me, ip);
        for (const m of pg.items) if (m.to?.address === me && m.token && m.tokenId !== null && !received.has(key(m.token.address, m.tokenId))) received.set(key(m.token.address, m.tokenId), m);
        if (!pg.next || [...received.keys()].some((k) => heldKeys.has(k))) break;
        ip = pg.next;
      }
      const view = (h: NftHolding): NftView => {
        const m = received.get(key(h.collection.address, h.tokenId));
        const a = this.asset({ token: h.collection });
        let host: string | null = null; try { host = h.untrusted.imageUrl ? new URL(h.untrusted.imageUrl).hostname : null; } catch { host = null; }
        return {
          collection: { address: checksum(h.collection.address), standard: h.collection.standard, untrusted: { name: safe(h.collection.untrusted.name), symbol: safe(h.collection.untrusted.symbol) }, flagged: h.collection.flagged, impersonates: a.impersonates },
          tokenId: h.tokenId, amount: h.amount,
          untrusted: { name: safe(h.untrusted.name), description: safe(h.untrusted.description), imageUrl: h.untrusted.imageUrl, imageHost: host },
          receivedAt: m?.ts != null ? iso(m.ts) : null, receivedTx: m?.txHash ?? null,
        };
      };
      const holdings = held.map(view).sort((a, b) => (b.receivedAt ?? "").localeCompare(a.receivedAt ?? ""));
      let recent = holdings.find((h) => h.receivedAt) ?? null;
      let note = recent ? null : held.length ? "None of the NFTs held was among the incoming transfers read, so the most recent one is not known." : "Blockscout lists no NFTs for this wallet.";
      // not every holding was read: a newer incoming NFT that is not in the pages read may still be held, so "most recent" is not certain
      if (truncated) {
        const after = recent?.receivedAt ? Date.parse(recent.receivedAt) / 1000 : -1;
        if ([...received.entries()].some(([k, m]) => !heldKeys.has(k) && (m.ts ?? 0) > after)) {
          recent = null; note = "You hold more NFTs than were read, and a newer one you received may be among them, so the most recent one is not certain.";
        }
      }
      return { account: checksum(me), via: this.via(), source: BLOCKSCOUT_HOST, holdings, truncated, mostRecent: recent, mostRecentNote: note, skipped };
    });
  }

  // ---------------------------------------------------------------------------------------------- framework history (local)
  /** Payments made through this app: the spend ledger (what was paid) joined with the audit log (what was proposed, approved,
   *  rejected or refused). Nothing is fetched. The records only reach back as far as the retention rules keep them (V-020). */
  framework(limit = 200): FrameworkView {
    const cs = this.contacts(), toks = this.tokens();
    const tokAddr = (a: string) => toks.find((t) => lower(t.address) === lower(a));
    const tokSym = (s: string | null | undefined) => toks.find((t) => t.symbol === (s ?? "").toUpperCase());
    const lines = this.d.audit.read(20_000);   // newest first
    type G = { proposed?: AuditLine; authorised?: AuditLine; signed?: AuditLine; deny?: AuditLine; source: FrameworkEntry["source"] };
    const groups = new Map<string, G>();
    const byTx = new Map<string, AuditLine>();
    const srcOf = (l: AuditLine): FrameworkEntry["source"] => (l.source === "agent" ? "agent" : l.source === "scheduler" ? "scheduler" : "chat");
    const refused: FrameworkEntry[] = [];
    for (const l of [...lines].reverse()) {     // oldest first, so the last line of a group wins
      if (l.task !== "T2" && l.task !== "T3") continue;
      if (l.signed?.tx_hash) byTx.set(l.signed.tx_hash.toLowerCase(), l);
      const id = l.approval_id?.toLowerCase();
      if (!id) {
        if (l.task === "T2" && l.verdict?.kind === "DENY" && l.model_proposed?.action === "transfer") refused.push(this.auditEntry(l, undefined, "refused", cs, tokSym));
        continue;
      }
      const g = groups.get(id) ?? { source: srcOf(l) };
      if (l.signed) g.signed = l;
      else if (l.user_authorised) g.authorised = l;
      else if (l.verdict?.kind === "DENY") g.deny = l;
      else if (l.model_proposed) g.proposed = l;
      if (l.source) g.source = srcOf(l);
      groups.set(id, g);
    }
    const out: FrameworkEntry[] = [];
    const seen = new Set<string>();
    for (const r of this.d.vault.ledger(100_000)) {
      const t = tokAddr(r.token), c = findSavedContact(r.to, cs), g = groups.get(r.approvalId.toLowerCase());
      seen.add(r.approvalId.toLowerCase());
      const src = g?.source ?? (r.txHash ? (byTx.get(r.txHash.toLowerCase()) ? srcOf(byTx.get(r.txHash.toLowerCase())!) : "chat") : "chat");
      // V-047: a swap is listed as a swap (paid into the router, received back by you), never as a payment to the router
      const swap = r.kind === "swap";
      out.push({ ts: r.ts, time: iso(r.ts), action: swap ? "swap" : r.mode === "B" ? "standing order payment" : "payment", token: t?.symbol ?? shortAddr(r.token),
        amount: t ? fromBaseUnits(r.amount, t.decimals) : r.amount,
        counterparty: swap ? { address: null, contact: null, text: "Uniswap swap (to your own account)" } : { address: checksum(r.to), contact: c ? { id: c.id, label: c.label } : null, text: null },
        mode: r.mode, status: "paid", rule: null, txHash: r.txHash, approvalId: r.mode === "A" ? r.approvalId : null, source: src });
    }
    for (const [id, g] of groups) {
      if (seen.has(id)) continue;
      const base = g.proposed ?? g.authorised ?? g.signed ?? g.deny;
      if (!base || (g.proposed?.model_proposed && g.proposed.model_proposed.action !== "transfer")) continue;
      if (!g.proposed && !(g.authorised?.model_proposed?.action === "transfer")) continue;
      const last = g.signed ?? g.deny ?? g.authorised ?? g.proposed!;
      const open = Date.parse(last.ts) / 1000 > this.now() - (this.d.vault.policy().approvalTtlSeconds ?? 120) - 30;
      const status: FrameworkEntry["status"] = g.signed ? "sent" : g.deny?.verdict?.rule === "USER_REJECTED" ? "rejected" : g.deny ? "failed" : g.authorised ? "approved" : open ? "waiting" : "expired";
      out.push({ ...this.auditEntry(g.proposed ?? g.authorised!, g.authorised, status, cs, tokSym), ts: Math.floor(Date.parse(last.ts) / 1000) || 0, time: last.ts,
        rule: g.deny?.verdict?.rule ?? null, txHash: g.signed?.signed?.tx_hash ?? null, approvalId: id, source: g.source });
    }
    out.push(...refused);
    out.sort((a, b) => b.ts - a.ts);
    // the window these records cover
    const ledgerRows = this.d.vault.ledger(100_000), auditDays = Number(this.d.vault.setting("audit_retention_days") ?? 30) || 30;
    const oldestLedger = ledgerRows.length ? iso(Math.min(...ledgerRows.map((r) => r.ts))) : null;
    const auditTs = lines.filter((l) => /^\d{4}-/.test(l.ts)).map((l) => l.ts).sort()[0] ?? null;
    const text = `Payments are kept on this device for ${LEDGER_DAYS} days (longer only while a budget window needs them) and the audit log for ${auditDays} days (Settings → Privacy), then deleted. ` +
      `Older payments made through this app are not listed here; the wallet's full on-chain history is in the other tab.`;
    return { entries: out.slice(0, limit), coverage: { ledgerDays: LEDGER_DAYS, auditDays, oldestLedger, oldestAudit: auditTs, text } };
  }
  private auditEntry(l: AuditLine, auth: AuditLine | undefined, status: FrameworkEntry["status"], cs: Contact[], tokSym: (s: string | null) => { symbol: string } | undefined): FrameworkEntry {
    const i = l.model_proposed;
    const to = i?.to ?? null;
    const byId = to ? cs.find((c) => c.id === to) : undefined;
    const authTo = auth?.user_authorised?.to?.match(/0x[0-9a-fA-F]{40}/)?.[0] ?? null;
    const addr = byId?.address ?? (to && /^0x[0-9a-fA-F]{40}$/.test(to) ? to : authTo);
    const c = byId ?? (addr ? findSavedContact(addr, cs) : undefined);
    const amt = auth?.user_authorised?.amount?.split(" ")[0] ?? i?.amount ?? "?";
    return { ts: Math.floor(Date.parse(l.ts) / 1000) || 0, time: l.ts, action: "payment", token: tokSym(i?.token ?? null)?.symbol ?? i?.token ?? "?", amount: amt,
      counterparty: { address: addr ? checksum(addr) : null, contact: c ? { id: c.id, label: c.label } : null, text: !addr && !c && to ? to.slice(0, 40) : null },
      mode: l.task === "T3" ? "B" : "A", status, rule: l.verdict?.kind === "DENY" ? l.verdict.rule : null, txHash: null, approvalId: l.approval_id, source: l.source === "agent" ? "agent" : l.source === "scheduler" ? "scheduler" : "chat" };
  }
}
