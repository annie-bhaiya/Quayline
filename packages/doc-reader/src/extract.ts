// Deterministic extraction from OCR text. No model, no auto-correction (no O->0, l->1): a character OCR
// got wrong makes a value fail to match, and the reader refuses instead of guessing.
import type { DocWarning, ReaderConfig, ReaderToken } from "./types.ts";
import { checkAddress, sameAddress } from "./address.ts";
import { containsSecret, MAX_SCAN_CHARS, ocrLongHex, ocrMnemonicLike } from "./secrets.ts";
import { sortWarnings, type ParseOutcome } from "./paymentRequest.ts";
import { INVISIBLE_RE } from "../../orchestrator/src/secretFilter.ts";
import type { OcrOut } from "./ocr.ts";

/**
 * Mean word confidence (0-100) below which OCR_LOW_CONFIDENCE is raised. Measured with the LSTM model after
 * upscaling: clean rendered invoices 92-94, the blurred/rotated/JPEG photo-like fixture 86-89, contrast-damaged
 * variants of it 75-78. Per-word confidence is NOT used: a correctly read 42-char hex address scores only 25-60
 * (it is not a dictionary word), so it carries no signal. The EIP-55 checksum is the real guard on the address.
 */
export const OCR_CONFIDENCE_THRESHOLD = 85;

const ADDR_IN_TEXT = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])/g;
// Something that looks like an address but did not parse as one (OCR garble, grouped digits, missing 0x).
// If one of these sits next to a clean address we cannot know it was not a second recipient.
const ADDRESS_LIKE = [
  /(?<![0-9A-Za-z])[0Oo][xX×](?: ?[0-9A-Fa-fOoIlSZ]){6,}/,
  /[0-9a-fA-F]{30,}/,
];
const TOTAL_LABEL = /\b(?:total|amount\s+due|balance\s+due|pay)\b/i;
const FIAT = /[$€₹£]\s?[0-9]|[0-9]\s?(?:USD|EUR|INR|GBP|Rs\.?)(?![A-Za-z])|(?<![A-Za-z])(?:USD|EUR|INR|GBP|Rs\.?)\s?[0-9]/i;
const PAYEE = /^\s*(?:pay\s*to|payee|bill(?:ed)?\s*from|from)\s*:\s*(.*)$/i;
const INVOICE_NO = /\binvoice\s*(?:no\.?|number|num\.?|#)\s*[:#.]?\s*([A-Za-z0-9/_-]+)/gi;

export interface ImageFields {
  to: string; token: string | null; amountBase: string | null; payeeName: string | null; invoiceNo: string | null;
  warnings: DocWarning[];
}

export function extractFromOcr(o: OcrOut, cfg: ReaderConfig): ParseOutcome {
  const text = o.text;
  if (text.length > MAX_SCAN_CHARS) return { ok: false, code: "DOC_UNREADABLE" };
  // A screenshot of a recovery phrase or key is dropped whole, before anything else is looked at.
  if (containsSecret(text) || ocrMnemonicLike(text) || ocrLongHex(text)) return { ok: false, code: "DOC_SECRET" };

  const found = [...text.matchAll(ADDR_IN_TEXT)].map((m) => m[0]);
  const distinct = new Set(found.map((a) => a.toLowerCase()));
  if (distinct.size === 0) return { ok: false, code: "DOC_NO_PAYMENT_DETAILS" };
  if (distinct.size > 1) return { ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" };
  const rest = text.replace(ADDR_IN_TEXT, " ");
  if (ADDRESS_LIKE.some((re) => re.test(rest))) return { ok: false, code: "DOC_AMBIGUOUS_RECIPIENT" };
  const checks = found.map((a) => ({ a, c: checkAddress(a) }));
  if (checks.some((x) => x.c === "bad-checksum")) return { ok: false, code: "DOC_BAD_CHECKSUM" };
  const best = checks.find((x) => x.c === "checksummed") ?? checks[0]!;
  const to = best.a;
  if (cfg.tokens.some((t) => sameAddress(t.address, to))) return { ok: false, code: "QR_TARGET_IS_CONTRACT" };

  const warnings: DocWarning[] = ["CHAIN_DEFAULTED"];
  if (best.c === "no-checksum") warnings.push("NO_CHECKSUM");
  if (o.confidence < OCR_CONFIDENCE_THRESHOLD) warnings.push("OCR_LOW_CONFIDENCE");

  const lines = text.split(/\r?\n/);
  const amt = extractAmount(lines, cfg.tokens);
  warnings.push(...amt.warnings);
  return {
    ok: true,
    fields: {
      kind: "image", to, chainId: null, token: amt.token, amountBase: amt.amountBase,
      payeeName: extractPayee(lines), invoiceNo: extractInvoiceNo(text), ignored: [], warnings: sortWarnings(warnings),
    },
  };
}

interface Cand { token: string; base: bigint | null; labelled: boolean } // base null = present but not determinable

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** Decimal string (already shape-checked) to base units; null if it has more decimals than the token. */
export function decimalToBase(num: string, decimals: number): bigint | null {
  const [int, frac = ""] = num.replace(/,/g, "").split(".");
  if (frac.length > decimals) return null;
  return BigInt(int! + frac.padEnd(decimals, "0"));
}

/** A figure that means a different number in English ("," thousands, "." decimal) and continental ("." thousands, "," decimal)
 *  notation: one 3-digit group after a single separator and a 1-3 digit, non-zero integer part. "1,500" is 1500 or 1.5;
 *  "1.000" is 1 or 1000. A 1000x error must not be picked silently, so these are not determined (AMOUNT_AMBIGUOUS).
 *  Unambiguous: "0.500" (no grouping starts with 0), "1,500,000" and "1,500.25" (English only), "1234.567", "1.5". */
export function separatorAmbiguous(num: string): boolean {
  return /^[1-9][0-9]{0,2}[.,][0-9]{3}$/.test(num);
}

function candidates(line: string, tokens: ReaderToken[]): Cand[] {
  const syms = tokens.map((t) => escapeRe(t.symbol)).sort((a, b) => b.length - a.length).join("|");
  if (!syms) return [];
  const numFirst = new RegExp(`(?<![0-9A-Za-z.,])([0-9][0-9.,]*)[ \\t]{0,2}(${syms})(?![0-9A-Za-z])`, "gi");
  const symFirst = new RegExp(`(?<![0-9A-Za-z])(${syms})[ \\t]{0,2}:?[ \\t]{0,2}([0-9][0-9.,]*)(?![0-9A-Za-z])`, "gi");
  const labelled = TOTAL_LABEL.test(line);
  const out: Cand[] = [];
  const add = (rawNum: string, sym: string) => {
    const token = tokens.find((t) => t.symbol.toLowerCase() === sym.toLowerCase())!;
    const num = rawNum.replace(/[.,]+$/, "");                     // sentence punctuation
    const ok = (/^[0-9]+(?:\.[0-9]+)?$/.test(num) || /^[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?$/.test(num)) && !separatorAmbiguous(num);
    const base = ok ? decimalToBase(num, token.decimals) : null;  // "1.234,56", "1,500", "1.000" or too many decimals: not determined
    if (base === 0n) return;                                       // "Discount: 0.00 USDC" is never the payment
    out.push({ token: token.symbol, base, labelled });
  };
  for (const m of line.matchAll(numFirst)) add(m[1]!, m[2]!);
  for (const m of line.matchAll(symFirst)) add(m[2]!, m[1]!);
  return out;
}

function single(cs: Cand[]): Cand | null {
  if (cs.length === 0 || cs.some((c) => c.base === null)) return null;
  const keys = new Set(cs.map((c) => `${c.token}:${c.base}`));
  return keys.size === 1 ? cs[0]! : null;
}

function extractAmount(lines: string[], tokens: ReaderToken[]): { token: string | null; amountBase: string | null; warnings: DocWarning[] } {
  const all = lines.flatMap((l) => candidates(l, tokens));
  const labelled = all.filter((c) => c.labelled);
  const fiat = lines.some((l) => FIAT.test(l));
  // With a fiat figure on the page, only a token amount on a labelled total line is trusted
  // (otherwise "Total: $5" plus "Network fee: 0.001 ETH" would yield 0.001 ETH).
  const pick = fiat ? single(labelled) : (single(all) ?? single(labelled));
  if (pick) return { token: pick.token, amountBase: pick.base!.toString(), warnings: [] };
  if (all.length === 0) return { token: null, amountBase: null, warnings: fiat ? ["FIAT_AMOUNT"] : [] };
  const w: DocWarning[] = ["AMOUNT_AMBIGUOUS"];
  if (fiat) w.push("FIAT_AMOUNT");
  // One stated token whose figure cannot be converted (e.g. more decimals than the token has): keep the token.
  const toks = new Set(all.map((c) => c.token));
  return { token: !fiat && toks.size === 1 && all.every((c) => c.base === null) ? all[0]!.token : null, amountBase: null, warnings: w };
}

/** Untrusted display text: printable ASCII only, invisible/control characters removed, <= 60 chars. */
function cleanName(raw: string): string | null {
  const s = raw
    .replace(INVISIBLE_RE, "")
    .replace(/(?<![0-9A-Za-z])0[xX][0-9A-Za-z]*/g, " ")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return /[A-Za-z]/.test(s) ? s : null;
}

function extractPayee(lines: string[]): string | null {
  const names = new Set<string>();
  for (const l of lines) {
    const m = PAYEE.exec(l);
    if (!m) continue;
    const n = cleanName(m[1]!);
    if (n) names.add(n);
  }
  return names.size === 1 ? [...names][0]! : null;
}

function extractInvoiceNo(text: string): string | null {
  const ids = new Set<string>();
  for (const m of text.matchAll(INVOICE_NO)) ids.add(m[1]!);
  if (ids.size !== 1) return null;
  const id = [...ids][0]!;
  return id.length <= 40 && /[0-9A-Za-z]/.test(id) ? id : null;
}
