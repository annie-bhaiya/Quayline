// Blockscout Sepolia client (DECISIONS V-045): the wallet's on-chain history and the NFTs it holds. MetaMask gives a website no
// history and no NFT list, so these come from the public Blockscout API (https://eth-sepolia.blockscout.com/api/v2/, no key).
//
// Everything Blockscout returns is UNTRUSTED input: anyone can send this wallet a token with any name, an NFT with any metadata, or a
// dust transfer from an address that looks like a saved contact (address poisoning). So:
//   - every field is parsed strictly (addresses, hashes, decimal strings, timestamps, small integers); a malformed item is skipped
//     and counted, a malformed page is refused;
//   - token and NFT names are sanitised (control, bidi, zero-width and format characters removed, length capped) and kept under
//     `untrusted`; Blockscout's own labels for addresses (names, ENS names, tags), decoded inputs and method names are dropped;
//   - NFT image URLs are returned as untrusted text and never fetched here (an image host would learn the user's IP);
//   - responses are size-capped and time-limited; a small in-memory cache avoids asking twice within a minute.
// Transport: direct HTTPS by default, or through the Tor egress (packages/simulator/src/egress.ts) when the user chose that; the
// caller decides per request (`transport()`), and a transport that throws (Tor chosen but not available) means no request at all.
import type { Address, Hex } from "../../shared/src/index.ts";

export const BLOCKSCOUT_SEPOLIA = "https://eth-sepolia.blockscout.com/api/v2";
export const BLOCKSCOUT_HOST = "eth-sepolia.blockscout.com";
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DIRECT_TIMEOUT_MS = 30_000;
export const CACHE_TTL_MS = 60_000;
export const CACHE_MAX = 64;
export const RETRY_PAUSE_MS = 500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isTimeout = (e: unknown) => { const x = e as Error; return x?.name === "TimeoutError" || x?.name === "AbortError" || /timed? ?out|aborted/i.test(x?.message ?? ""); };
const MAX_ITEMS = 100;
export const NAME_MAX = 64;
export const SYMBOL_MAX = 16;
export const URL_MAX = 512;

export type Via = "direct" | "tor";
export interface HttpGetResult { status: number; body: string }
/** One GET. Must not follow redirects, must stop reading past `maxBytes`, must give up after `timeoutMs`. */
export type HttpGet = (url: string, o: { timeoutMs: number; maxBytes: number }) => Promise<HttpGetResult>;
export interface Transport { via: Via; get: HttpGet; timeoutMs?: number }

export type BlockscoutCode = "HISTORY_UNAVAILABLE" | "HISTORY_BAD_RESPONSE" | "TOR_UNAVAILABLE";
export class BlockscoutError extends Error {
  constructor(public code: BlockscoutCode, message: string) { super(message); }
}

// ------------------------------------------------------------------------------------------------ strict field parsers
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^(0|[1-9][0-9]{0,77})$/;                  // uint256 fits in 78 digits
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/;
const MIN_TS = Date.UTC(2015, 6, 30) / 1000;            // Ethereum genesis; nothing on Sepolia is older
const UINT256_MAX = (1n << 256n) - 1n;

export const addr = (v: unknown): Address | null => (typeof v === "string" && ADDR.test(v) ? (v.toLowerCase() as Address) : null);
export const hash = (v: unknown): Hex | null => (typeof v === "string" && HASH.test(v) ? (v.toLowerCase() as Hex) : null);
/** A non-negative integer as a decimal string, at most 2^256-1. Numbers are refused (JSON numbers lose precision). */
export function uint(v: unknown): string | null {
  if (typeof v !== "string" || !UINT.test(v)) return null;
  return BigInt(v) <= UINT256_MAX ? v : null;
}
/** Small non-negative integer (block numbers, log indexes): a JSON integer or a decimal string. */
export function smallInt(v: unknown, max = 2 ** 40): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,13}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= max ? n : null;
}
/** ISO-8601 UTC timestamp -> unix seconds; refuses impossible dates and anything before 2015 or more than a day in the future. */
export function timestamp(v: unknown, nowSec: number): number | null {
  if (typeof v !== "string") return null;
  const m = ISO.exec(v); if (!m) return null;
  const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  const d = new Date(ms);
  if (d.getUTCMonth() !== +m[2]! - 1 || d.getUTCDate() !== +m[3]! || +m[4]! > 23 || +m[5]! > 59 || +m[6]! > 59) return null;
  const s = Math.floor(ms / 1000);
  return s >= MIN_TS && s <= nowSec + 86_400 ? s : null;
}

/** Characters that never survive into a displayed name: C0/C1 controls, every format character (bidi overrides and isolates,
 *  zero-width joiners and spaces, the BOM, soft hyphen, ...), line/paragraph separators, variation selectors, private use, tags. */
const STRIP = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{E0000}-\u{E007F}ᅟᅠㅤﾠ⠀]/gu;
/** Untrusted display text: stripped, whitespace collapsed, at most 2 combining marks per letter, capped at `max` code points. */
export function cleanText(v: unknown, max = NAME_MAX): string | null {
  if (typeof v !== "string") return null;
  let s = v.slice(0, max * 8).normalize("NFC").replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, " ").replace(STRIP, "").replace(/(\p{M}{2})\p{M}+/gu, "$1").replace(/\s+/gu, " ").trim();
  const cps = [...s];
  if (cps.length > max) s = cps.slice(0, max - 1).join("") + "…";
  return s ? s : null;
}
/** An NFT image link as untrusted text: https only, a plain hostname, no credentials, capped. Never fetched by this code. */
export function cleanImageUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > URL_MAX || /[\s<>"'`\\]/.test(v)) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" || u.username || u.password || !/^[a-z0-9.-]{1,253}$/i.test(u.hostname) || !u.hostname.includes(".")) return null;
    return u.toString();
  } catch { return null; }
}

// ------------------------------------------------------------------------------------------------ normalised shapes
export type Standard = "ERC-20" | "ERC-721" | "ERC-1155" | "ERC-404";
const STANDARDS = new Set<Standard>(["ERC-20", "ERC-721", "ERC-1155", "ERC-404"]);
export interface Party {
  address: Address;
  /** Blockscout's own reputation flag ("scam"). A hint only. */
  flagged: boolean;
}
export interface TokenInfo {
  address: Address;
  standard: Standard;
  /** null = not given (ERC-721 / ERC-1155) or not a sane value (0-36). */
  decimals: number | null;
  /** Free text from the token contract, sanitised. Anyone can deploy a token called "USDC". */
  untrusted: { name: string | null; symbol: string | null };
  flagged: boolean;
}
/** One movement of value that involves the wallet: a transaction (native ETH, even 0), an internal ETH transfer, or a token transfer. */
export interface ChainMove {
  kind: "native" | "internal" | "token";
  txHash: Hex;
  /** Position inside the transaction (log index for tokens, internal index), for a stable order and id. */
  index: number;
  blockNumber: number | null;
  /** unix seconds; null = pending (not mined yet) */
  ts: number | null;
  status: "ok" | "failed" | "pending";
  from: Party;
  to: Party | null;
  /** base units; for ERC-721 always "1" */
  value: string;
  /** null = ETH */
  token: TokenInfo | null;
  tokenId: string | null;
}
export interface NftHolding {
  collection: TokenInfo;
  tokenId: string;
  /** how many of this id the wallet holds ("1" for ERC-721) */
  amount: string;
  untrusted: { name: string | null; description: string | null; imageUrl: string | null };
}
/** Blockscout's opaque paging position, re-validated key by key (never forwarded as text from a client). */
export type PageParams = Record<string, string | number | boolean | null>;
export interface Page<T> { items: T[]; next: PageParams | null; skipped: number }

const PARAM_KEYS = new Set(["block_number", "index", "items_count", "transaction_index", "include_zero_value", "value", "hash", "inserted_at", "fee",
  "filter", "token_type", "token_contract_address_hash", "token_id", "type", "unique_token", "fiat_value", "holder_count", "is_name_null", "name", "contract_address_hash"]);
const PARAM_STR = /^[0-9A-Za-z_.:+-]{0,100}$/;
/** next_page_params (or a cursor that carries it) -> a clean object, or null when anything is off. */
export function cleanParams(v: unknown): PageParams | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const e = Object.entries(v as Record<string, unknown>);
  if (!e.length || e.length > 10) return null;
  const out: PageParams = {};
  for (const [k, x] of e) {
    if (!PARAM_KEYS.has(k)) return null;
    if (x === null || typeof x === "boolean") out[k] = x;
    else if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0) out[k] = x;
    else if (typeof x === "string" && PARAM_STR.test(x)) out[k] = x;
    else return null;
  }
  return out;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : null);
function party(v: unknown): Party | null {
  const o = obj(v); if (!o) return null;
  const a = addr(o.hash); if (!a) return null;
  return { address: a, flagged: o.is_scam === true || o.reputation === "scam" };
}
function token(v: unknown, fallbackStandard?: unknown): TokenInfo | null {
  const o = obj(v); if (!o) return null;
  const a = addr(o.address_hash ?? o.address); if (!a) return null;
  const std = (typeof o.type === "string" ? o.type : fallbackStandard) as Standard;
  if (!STANDARDS.has(std)) return null;
  const dec = o.decimals == null ? null : smallInt(o.decimals, 36);
  return { address: a, standard: std, decimals: dec, untrusted: { name: cleanText(o.name, NAME_MAX), symbol: cleanText(o.symbol, SYMBOL_MAX) }, flagged: o.reputation === "scam" };
}
function txStatus(o: J): ChainMove["status"] | null {
  if (o.status === "ok") return "ok";
  if (o.status === "error") return "failed";
  if (o.status == null && (o.result === "pending" || o.block_number == null)) return "pending";
  return null;
}
function items(json: unknown): { list: unknown[]; next: PageParams | null } {
  const o = obj(json);
  if (!o || !Array.isArray(o.items)) throw new BlockscoutError("HISTORY_BAD_RESPONSE", "Blockscout answered something that is not a list page");
  if (o.items.length > MAX_ITEMS) throw new BlockscoutError("HISTORY_BAD_RESPONSE", "Blockscout returned more items than a page holds");
  if (o.next_page_params != null && cleanParams(o.next_page_params) === null) throw new BlockscoutError("HISTORY_BAD_RESPONSE", "Blockscout returned a paging position this client does not accept");
  return { list: o.items, next: o.next_page_params == null ? null : cleanParams(o.next_page_params) };
}
function page<T>(json: unknown, one: (x: J) => T | null): Page<T> {
  const { list, next } = items(json);
  const out: T[] = []; let skipped = 0;
  for (const x of list) { const o = obj(x); const r = o ? one(o) : null; if (r) out.push(r); else skipped++; }
  return { items: out, next, skipped };
}

/** GET /addresses/{a}/transactions: every transaction from or to the address, with its native value (often 0). */
export function parseTransactions(json: unknown, nowSec: number): Page<ChainMove> {
  return page(json, (o) => {
    const h = hash(o.hash), from = party(o.from), status = txStatus(o), value = uint(o.value);
    if (!h || !from || !status || value === null) return null;
    const to = o.to == null ? null : party(o.to);
    if (o.to != null && !to) return null;
    const ts = status === "pending" ? null : timestamp(o.timestamp, nowSec);
    if (status !== "pending" && ts === null) return null;
    const bn = o.block_number == null ? null : smallInt(o.block_number);
    if (status !== "pending" && bn === null) return null;
    return { kind: "native", txHash: h, index: 0, blockNumber: bn, ts, status, from, to, value, token: null, tokenId: null };
  });
}
/** GET /addresses/{a}/internal-transactions: ETH moved by contracts (calls inside a transaction). Zero-value calls are dropped. */
export function parseInternal(json: unknown, nowSec: number): Page<ChainMove> {
  return page(json, (o) => {
    const h = hash(o.transaction_hash), from = party(o.from), value = uint(o.value), ts = timestamp(o.timestamp, nowSec), bn = smallInt(o.block_number), idx = smallInt(o.index, 1_000_000);
    if (!h || !from || value === null || ts === null || bn === null || idx === null || typeof o.success !== "boolean") return null;
    const to = o.to == null ? null : party(o.to);
    if (o.to != null && !to) return null;
    if (value === "0") return null;
    return { kind: "internal", txHash: h, index: idx, blockNumber: bn, ts, status: o.success ? "ok" : "failed", from, to, value, token: null, tokenId: null };
  });
}
/** GET /addresses/{a}/token-transfers: ERC-20 / 721 / 1155 transfers in and out. A batch ERC-1155 transfer (total = array) becomes
 *  one move per id. */
export function parseTokenTransfers(json: unknown, nowSec: number): Page<ChainMove> {
  const { list, next } = items(json);
  const out: ChainMove[] = []; let skipped = 0;
  for (const x of list) {
    const o = obj(x);
    const moves = o ? tokenMoves(o, nowSec) : null;
    if (moves && moves.length) out.push(...moves); else skipped++;
  }
  return { items: out, next, skipped };
}
function tokenMoves(o: J, nowSec: number): ChainMove[] | null {
  const h = hash(o.transaction_hash), from = party(o.from), to = party(o.to), tok = token(o.token, o.token_type), ts = timestamp(o.timestamp, nowSec);
  const bn = smallInt(o.block_number), li = smallInt(o.log_index, 1_000_000);
  if (!h || !from || !to || !tok || ts === null || bn === null || li === null) return null;
  if (o.token_type !== undefined && o.token_type !== tok.standard) return null;
  const totals = Array.isArray(o.total) ? o.total : [o.total];
  if (!totals.length || totals.length > 50) return null;
  const out: ChainMove[] = [];
  for (const [i, t0] of totals.entries()) {
    const t = obj(t0); if (!t) return null;
    let value: string | null, id: string | null = null;
    if (tok.standard === "ERC-20") { value = uint(t.value); if (t.token_id != null) return null; }
    else if (tok.standard === "ERC-721") { id = uint(t.token_id); value = "1"; }
    else { id = uint(t.token_id); value = uint(t.value ?? "1"); }
    if (value === null || (tok.standard !== "ERC-20" && tok.standard !== "ERC-404" && id === null)) return null;
    // descending inside a batch: the list is merged newest (highest key) first, and the items one call used must be a prefix of the
    // page in that order, or a batch cut by the page limit is shown twice in part and loses the rest (i < 50 < 64)
    out.push({ kind: "token", txHash: h, index: li * 64 + (63 - i), blockNumber: bn, ts, status: "ok", from, to, value, token: tok, tokenId: id });
  }
  return out;
}
/** GET /addresses/{a}/nft: the NFTs Blockscout says the address holds (ERC-721 / ERC-1155). */
export function parseNfts(json: unknown): Page<NftHolding> {
  return page(json, (o) => {
    const tok = token(o.token, o.token_type), id = uint(o.id);
    if (!tok || id === null || (tok.standard !== "ERC-721" && tok.standard !== "ERC-1155" && tok.standard !== "ERC-404")) return null;
    const amount = o.value == null ? "1" : uint(o.value);
    if (amount === null || amount === "0") return null;
    const md = obj(o.metadata);
    return { collection: tok, tokenId: id, amount, untrusted: {
      name: cleanText(md?.name, NAME_MAX), description: cleanText(md?.description, 200),
      imageUrl: cleanImageUrl(o.image_url) ?? cleanImageUrl(md?.image),
    } };
  });
}

// ------------------------------------------------------------------------------------------------ transport
/** Direct HTTPS GET with fixed headers (nothing about this app or the machine), no redirects, a byte cap and a deadline. */
export const directGet: HttpGet = async (url, o) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", redirect: "error", signal: ctl.signal, headers: { accept: "application/json", "user-agent": "Mozilla/5.0" } });
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > o.maxBytes) { ctl.abort(); throw new Error("response too large"); }
    const reader = res.body?.getReader();
    const parts: Uint8Array[] = []; let n = 0;
    if (reader) for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > o.maxBytes) { ctl.abort(); throw new Error("response too large"); }
      parts.push(value);
    }
    return { status: res.status, body: Buffer.concat(parts).toString("utf8") };
  } finally { clearTimeout(timer); }
};

// ------------------------------------------------------------------------------------------------ client
export type Source = "transactions" | "internal" | "tokens" | "nfts" | "nftTransfersIn";
const PATHS: Record<Source, { path: string; fixed: Record<string, string> }> = {
  transactions: { path: "transactions", fixed: {} },
  internal: { path: "internal-transactions", fixed: {} },
  tokens: { path: "token-transfers", fixed: {} },
  nfts: { path: "nft", fixed: { type: "ERC-721,ERC-1155" } },
  nftTransfersIn: { path: "token-transfers", fixed: { type: "ERC-721,ERC-1155", filter: "to" } },
};

export interface BlockscoutOptions {
  base?: string;
  /** The transport for THIS request (direct or Tor). Throwing refuses the lookup before anything is sent. */
  transport: () => Transport;
  now?: () => number;            // seconds
  maxBytes?: number;
  cacheTtlMs?: number;
  cacheMax?: number;
  /** Pause before the one retry (tests set 0). */
  retryPauseMs?: number;
  /** Called once per request that actually left this machine (not for cache hits). Never gets the URL. */
  onRequest?: (e: { source: Source; via: Via; ok: boolean; ms: number }) => void;
}

export class BlockscoutClient {
  private readonly base: string;
  private cache = new Map<string, { at: number; json: unknown }>();
  private readonly now: () => number;
  constructor(private o: BlockscoutOptions) {
    const base = (o.base ?? BLOCKSCOUT_SEPOLIA).replace(/\/+$/, "");
    const u = new URL(base);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) throw new Error("Blockscout base URL must be plain https");
    this.base = base;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** The exact URL for one page (exported for tests): fixed path per source, fixed filters, validated paging position. */
  url(source: Source, address: Address, params: PageParams | null): string {
    const a = addr(address); if (!a) throw new BlockscoutError("HISTORY_BAD_RESPONSE", "not an address");
    const p = PATHS[source];
    const q = new URLSearchParams(p.fixed);
    if (params) {
      const c = cleanParams(params); if (!c) throw new BlockscoutError("HISTORY_BAD_RESPONSE", "bad paging position");
      for (const [k, v] of Object.entries(c)) if (!(k in p.fixed)) q.set(k, v === null ? "null" : String(v));
    }
    const qs = q.toString();
    return `${this.base}/addresses/${a}/${p.path}${qs ? `?${qs}` : ""}`;
  }

  clear(): void { this.cache.clear(); }

  private async getJson(source: Source, url: string): Promise<unknown> {
    const t = Date.now();
    const hit = this.cache.get(url);
    if (hit && t - hit.at < (this.o.cacheTtlMs ?? CACHE_TTL_MS)) return hit.json;
    let tr: Transport;
    try { tr = this.o.transport(); }
    catch (e) { throw e instanceof BlockscoutError ? e : new BlockscoutError("TOR_UNAVAILABLE", (e as Error).message); }
    let r: HttpGetResult;
    const get = () => tr.get(url, { timeoutMs: tr.timeoutMs ?? DIRECT_TIMEOUT_MS, maxBytes: this.o.maxBytes ?? MAX_RESPONSE_BYTES });
    try {
      // One retry on the SAME transport (Tor stays Tor) for a dropped connection or a 5xx: the first lookup often fails with
      // "fetch failed" and the next one works (PR #23 test report §2.4). A timeout is not retried (it would double the wait), nor a 4xx.
      try { r = await get(); if (r.status >= 500) { await sleep(this.o.retryPauseMs ?? RETRY_PAUSE_MS); r = await get(); } }
      catch (e) { if (isTimeout(e)) throw e; await sleep(this.o.retryPauseMs ?? RETRY_PAUSE_MS); r = await get(); }
    }
    catch (e) {
      this.o.onRequest?.({ source, via: tr.via, ok: false, ms: Date.now() - t });
      // through Tor a failure is never retried directly: the caller sees TOR_UNAVAILABLE
      throw new BlockscoutError(tr.via === "tor" ? "TOR_UNAVAILABLE" : "HISTORY_UNAVAILABLE", `Blockscout lookup failed${tr.via === "tor" ? " through Tor" : ""}: ${(e as Error).message.slice(0, 160)}`);
    }
    this.o.onRequest?.({ source, via: tr.via, ok: r.status === 200, ms: Date.now() - t });
    if (r.status !== 200) throw new BlockscoutError("HISTORY_UNAVAILABLE", `Blockscout answered HTTP ${r.status}`);
    let json: unknown;
    try { json = JSON.parse(r.body); } catch { throw new BlockscoutError("HISTORY_BAD_RESPONSE", "Blockscout answered something that is not JSON"); }
    this.cache.set(url, { at: t, json });
    while (this.cache.size > (this.o.cacheMax ?? CACHE_MAX)) this.cache.delete(this.cache.keys().next().value!);
    return json;
  }

  async moves(source: "transactions" | "internal" | "tokens" | "nftTransfersIn", address: Address, params: PageParams | null = null): Promise<Page<ChainMove>> {
    const json = await this.getJson(source, this.url(source, address, params));
    const now = this.now();
    return source === "transactions" ? parseTransactions(json, now) : source === "internal" ? parseInternal(json, now) : parseTokenTransfers(json, now);
  }
  async nfts(address: Address, params: PageParams | null = null): Promise<Page<NftHolding>> {
    return parseNfts(await this.getJson("nfts", this.url("nfts", address, params)));
  }
}
