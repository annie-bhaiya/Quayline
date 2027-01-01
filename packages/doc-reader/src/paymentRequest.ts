// Strict payment-request parser (decoded QR text or a pasted string) and its writer.
// Hand-written on purpose: no eth-url-parser, no qs, no percent-decoding, BigInt only, refuse by code.
// Accepted: 0x<40 hex> | sep:0x<40 hex> (ERC-3770) | EIP-681 native | EIP-681 ERC-20 transfer of an allow-listed token.
import type { DocFields, DocWarning, ReaderConfig, ReaderToken, RefuseCode } from "./types.ts";
import { ADDRESS_RE, ZERO_ADDRESS, checkAddress, looksLikeName, sameAddress } from "./address.ts";
import { MAX_SCAN_CHARS, containsSecret } from "./secrets.ts";

export const MAX_REQUEST_CHARS = 512;
export const MAX_UINT256 = (1n << 256n) - 1n;
const SHORT_NAMES: Readonly<Record<string, number>> = { sep: 11155111 }; // ERC-3770; anything else is another chain
const IGNORED_KEYS = new Set(["gas", "gasLimit", "gasPrice"]);
const LINK_SCHEMES = new Set(["http", "https", "metamask", "dapp"]);
const OTHER_NETWORKS = new Set([
  "bitcoin", "bitcoincash", "litecoin", "dogecoin", "dash", "zcash", "monero", "lightning", "lnurl",
  "solana", "tron", "ripple", "xrpl", "stellar", "web+stellar", "cosmos", "cardano", "tezos", "algorand",
  "polkadot", "near", "ton", "aptos", "sui", "bnb", "binance", "avalanche", "hedera", "starknet", "zil",
]);
const WARNING_ORDER: DocWarning[] = ["NO_CHECKSUM", "CHAIN_DEFAULTED", "AMOUNT_AMBIGUOUS", "FIAT_AMOUNT", "OCR_LOW_CONFIDENCE"];

export type ParseOutcome = { ok: true; fields: DocFields } | { ok: false; code: RefuseCode };
const fail = (code: RefuseCode): ParseOutcome => ({ ok: false, code });

export function sortWarnings(w: Iterable<DocWarning>): DocWarning[] {
  const set = new Set(w);
  return WARNING_ORDER.filter((x) => set.has(x));
}

/** EIP-681 <number>, stricter: digits[.digits][e|E digits], no sign, must be an integer, 0 < n < 2^256. */
export function parseAmount(s: string): bigint | null {
  if (s.length > 100) return null;
  const m = /^([0-9]+)(?:\.([0-9]+))?(?:[eE]([0-9]{1,3}))?$/.exec(s);
  if (!m) return null;
  const frac = m[2] ?? "";
  const exp = m[3] === undefined ? 0 : Number(m[3]);
  if (frac.length > exp) return null;            // fraction longer than exponent: not an integer
  if (exp - frac.length > 80) return null;       // >= 10^80 > 2^256 for any non-zero mantissa
  const n = BigInt(m[1]! + frac) * 10n ** BigInt(exp - frac.length);
  return n > 0n && n <= MAX_UINT256 ? n : null;
}

type AddrOk = { ok: true; addr: string; noChecksum: boolean };
function validateTarget(s: string): AddrOk | { ok: false; code: RefuseCode } {
  if (ADDRESS_RE.test(s)) {
    const c = checkAddress(s);
    return c === "bad-checksum" ? { ok: false, code: "DOC_BAD_CHECKSUM" } : { ok: true, addr: s, noChecksum: c === "no-checksum" };
  }
  return { ok: false, code: looksLikeName(s) ? "QR_ENS_UNSUPPORTED" : "QR_FORMAT_UNSUPPORTED" };
}

function result(a: AddrOk, chainId: number | null, token: string | null, amount: bigint | null, ignored: string[]): ParseOutcome {
  const w: DocWarning[] = [];
  if (a.noChecksum) w.push("NO_CHECKSUM");
  if (chainId === null) w.push("CHAIN_DEFAULTED");
  return {
    ok: true,
    fields: {
      kind: "qr", to: a.addr, chainId, token, amountBase: amount === null ? null : amount.toString(),
      payeeName: null, invoiceNo: null, ignored, warnings: sortWarnings(w),
    },
  };
}

const isTokenContract = (cfg: ReaderConfig, a: string) => cfg.tokens.some((t) => sameAddress(t.address, a));

export function parsePaymentText(input: string, cfg: ReaderConfig): ParseOutcome {
  // Non-payments recognised by prefix BEFORE the secret scan: a WalletConnect URI carries a 64-hex symKey and a
  // tx link a 64-hex hash, which the scanner cannot tell from a private key. Only a code comes back; nothing is kept.
  const head = input.slice(0, 32).trimStart().toLowerCase();
  if (head.startsWith("wc:") || head.startsWith("ethereum:tx-")) return fail("QR_NOT_A_PAYMENT");
  if (input.length > MAX_SCAN_CHARS) return fail("QR_FORMAT_UNSUPPORTED");
  if (containsSecret(input)) return fail("DOC_SECRET"); // secrets first
  const text = input.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  // Refusals by kind look only at the prefix (a UPI or link payload may legitimately contain % or spaces).
  if (text.startsWith("000201")) return fail("QR_FIAT_PAYMENT"); // EMVCo merchant-presented QR
  const kind = /^([A-Za-z][A-Za-z0-9+.-]{0,31}):/.exec(text)?.[1]?.toLowerCase();
  if (kind && LINK_SCHEMES.has(kind)) return fail("QR_IS_A_LINK"); // never fetched
  if (kind === "upi") return fail("QR_FIAT_PAYMENT");
  if (kind && OTHER_NETWORKS.has(kind)) return fail("QR_OTHER_NETWORK");
  // Everything that could be accepted: <= 512 chars, printable ASCII, no percent-encoding at all.
  if (text.length === 0 || text.length > MAX_REQUEST_CHARS) return fail("QR_FORMAT_UNSUPPORTED");
  if (!/^[\x21-\x7e]+$/.test(text) || text.includes("%")) return fail("QR_FORMAT_UNSUPPORTED");

  if (text.startsWith("0x")) {
    if (!ADDRESS_RE.test(text)) return fail("QR_FORMAT_UNSUPPORTED");
    const a = validateTarget(text);
    return a.ok ? result(a, null, null, null, []) : a;
  }
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(text);
  if (!m) return fail(looksLikeName(text) ? "QR_ENS_UNSUPPORTED" : "QR_FORMAT_UNSUPPORTED");
  const scheme = m[1]!.toLowerCase();
  const rest = m[2]!;
  if (scheme === "ethereum") return parseEip681(rest, cfg);
  if (/^0x[0-9a-fA-F]{40}$/.test(rest)) {                    // ERC-3770 shortName:address
    const chainId = SHORT_NAMES[m[1]!];
    if (chainId === undefined || chainId !== cfg.chainId) return fail("QR_WRONG_CHAIN");
    const a = validateTarget(rest);
    return a.ok ? result(a, chainId, null, null, []) : a;
  }
  return fail("QR_FORMAT_UNSUPPORTED");                      // ERC-7828 / ERC-7930 / CAIP-10 / anything else
}

function parseEip681(rest: string, cfg: ReaderConfig): ParseOutcome {
  const m = /^(?:pay-)?([^@/?]*)(?:@([^/?]*))?(?:\/([^?]*))?(?:\?(.*))?$/.exec(rest);
  if (!m) return fail("QR_FORMAT_UNSUPPORTED");
  const [, target = "", chain, fn, query] = m;

  const params: Array<[string, string]> = [];
  if (query !== undefined) {
    for (const part of query.split("&")) {
      const kv = /^([A-Za-z][A-Za-z0-9_]*)=([^=]+)$/.exec(part);
      if (!kv) return fail("QR_UNKNOWN_PARAMETER");
      params.push([kv[1]!, kv[2]!]);
    }
  }
  // The dangerous one first: EIP-681 can encode approve(spender, max) or raw calldata.
  if (params.some(([k]) => /^(data|function)$/i.test(k))) return fail("QR_UNSUPPORTED_CALL");
  if (fn !== undefined && fn !== "transfer") return fail(fn === "" ? "QR_FORMAT_UNSUPPORTED" : "QR_UNSUPPORTED_CALL");

  let chainId: number | null = null;
  if (chain !== undefined) {
    if (!/^[1-9][0-9]{0,15}$/.test(chain)) return fail("QR_FORMAT_UNSUPPORTED");
    chainId = Number(chain);
    if (chainId !== cfg.chainId) return fail("QR_WRONG_CHAIN");
  }
  const t = validateTarget(target);
  if (!t.ok) return t;

  const ignored: string[] = [];
  const kv = new Map<string, string>();
  for (const [k, v] of params) {
    if (kv.has(k) || ignored.includes(k)) return fail("QR_UNKNOWN_PARAMETER"); // duplicate key
    if (IGNORED_KEYS.has(k)) ignored.push(k);
    else kv.set(k, v);
  }

  if (fn === undefined) {                                     // native ETH
    for (const k of kv.keys()) if (k !== "value") return fail("QR_UNKNOWN_PARAMETER");
    if (isTokenContract(cfg, t.addr)) return fail("QR_TARGET_IS_CONTRACT");
    const v = kv.get("value");
    if (v === undefined) return result(t, chainId, null, null, ignored); // "here is my address": token not determined
    const amount = parseAmount(v);
    if (amount === null) return fail("QR_BAD_AMOUNT");
    const native = cfg.tokens.find((x) => sameAddress(x.address, ZERO_ADDRESS));
    if (!native) return fail("TOKEN_NOT_ALLOWLISTED");
    return result(t, chainId, native.symbol, amount, ignored);
  }

  // ERC-20 transfer(address, uint256)
  for (const k of kv.keys()) if (k !== "address" && k !== "uint256") return fail("QR_UNKNOWN_PARAMETER"); // incl. value
  const token = cfg.tokens.find((x) => !sameAddress(x.address, ZERO_ADDRESS) && sameAddress(x.address, t.addr));
  if (!token) return fail("TOKEN_NOT_ALLOWLISTED");
  const to = kv.get("address");
  if (to === undefined) return fail("QR_UNKNOWN_PARAMETER");
  const r = validateTarget(to);
  if (!r.ok) return r;
  if (isTokenContract(cfg, r.addr)) return fail("QR_TARGET_IS_CONTRACT");
  const u = kv.get("uint256");
  let amount: bigint | null = null;
  if (u !== undefined) {
    amount = parseAmount(u);
    if (amount === null) return fail("QR_BAD_AMOUNT");
  }
  return result(r, chainId, token.symbol, amount, ignored);
}

/** Always emits the chain id and plain digits. Throws on invalid input (it is a writer, not a reader). */
export function writePaymentRequest(p: { to: string; chainId: number; token?: ReaderToken; amountBase?: string }): string {
  if (!ADDRESS_RE.test(p.to)) throw new Error("writePaymentRequest: invalid address");
  if (!Number.isSafeInteger(p.chainId) || p.chainId <= 0) throw new Error("writePaymentRequest: invalid chainId");
  const amt = p.amountBase;
  if (amt !== undefined && (!/^[1-9][0-9]{0,77}$/.test(amt) || BigInt(amt) > MAX_UINT256)) {
    throw new Error("writePaymentRequest: invalid amountBase");
  }
  if (!p.token || sameAddress(p.token.address, ZERO_ADDRESS)) {
    return `ethereum:${p.to}@${p.chainId}${amt !== undefined ? `?value=${amt}` : ""}`;
  }
  if (!ADDRESS_RE.test(p.token.address)) throw new Error("writePaymentRequest: invalid token address");
  return `ethereum:${p.token.address}@${p.chainId}/transfer?address=${p.to}${amt !== undefined ? `&uint256=${amt}` : ""}`;
}
