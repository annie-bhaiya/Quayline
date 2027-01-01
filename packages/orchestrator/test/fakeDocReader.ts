// TEST FAKE of packages/doc-reader (the real one is written separately). It implements just enough of the reader's contract to drive
// the orchestrator's document-intake paths: a small EIP-681 subset for pasted payment-request strings, and two fake "image" encodings:
//   bytes "FAKEQR:<payment request>"   -> the QR path (kind "qr")
//   bytes "FAKEIMG:<json DocFields>"   -> the OCR path (kind "image"); the JSON gives the fields directly (payeeName, invoiceNo, ...)
//   anything else                       -> DOC_UNSUPPORTED_TYPE
// Payment requests: ethereum:<0x addr>[@<chain>][?value=<wei>&gas=..]  (native ETH)
//                   ethereum:<token addr>[@<chain>]/transfer?address=<0x payee>&uint256=<base units>   (ERC-20 on the allowlist)
//                   ethereum:<token>/approve?...       -> QR_UNSUPPORTED_CALL     upi://... -> QR_FIAT_PAYMENT     http(s)://... -> QR_IS_A_LINK
//                   bitcoin:... -> QR_OTHER_NETWORK    a seed phrase / private key -> DOC_SECRET (the orchestrator's own filter)
// Knobs for tests: `mode` = "throw" | "hang" | "garbage" | "badChain" | null.
import { createHash } from "node:crypto";
import type { DocFields, ReadResult, ReaderConfig } from "../../doc-reader/src/types.ts";
import type { DocReaderApi } from "../src/documents.ts";
import { scanSecret } from "../src/secretFilter.ts";

const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const GAS = new Set(["gas", "gasLimit", "gasPrice"]);

export class FakeDocReader implements DocReaderApi {
  calls = 0;
  mode: "throw" | "hang" | "garbage" | "badChain" | null = null;
  /** Each image read takes this long; inFlight / maxInFlight count overlapping reads (the orchestrator must run them one at a time). */
  delayMs = 0; inFlight = 0; maxInFlight = 0;

  async readDocument(bytes: Uint8Array, cfg: ReaderConfig): Promise<ReadResult> {
    this.inFlight++; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      return await this.readImage(bytes, cfg);
    } finally { this.inFlight--; }
  }

  private async readImage(bytes: Uint8Array, cfg: ReaderConfig): Promise<ReadResult> {
    this.calls++;
    if (this.mode === "throw") throw new Error("decoder crashed");
    if (this.mode === "hang") return new Promise(() => {});
    if (this.mode === "garbage") return { ok: true, sha256: sha(bytes), fields: { kind: "qr", to: "not an address" } } as unknown as ReadResult;
    const text = Buffer.from(bytes).toString("utf8");
    const h = sha(bytes);
    if (text.startsWith("FAKEQR:")) { const r = this.parse(text.slice(7), cfg); return r.ok ? { ...r, sha256: h } : { ...r, sha256: h }; }
    if (text.startsWith("FAKEIMG:")) {
      if (scanSecret(text).blocked) return { ok: false, sha256: h, code: "DOC_SECRET" };
      const f = JSON.parse(text.slice(8)) as Partial<DocFields>;
      return { ok: true, sha256: h, fields: { kind: "image", to: "", chainId: null, token: null, amountBase: null, payeeName: null, invoiceNo: null, ignored: [], warnings: ["CHAIN_DEFAULTED"], ...f } as DocFields };
    }
    return { ok: false, sha256: h, code: "DOC_UNSUPPORTED_TYPE" };
  }

  readPaymentRequest(text: string, cfg: ReaderConfig): ReadResult {
    this.calls++;
    if (this.mode === "throw") throw new Error("parser crashed");
    return { ...this.parse(text, cfg), sha256: sha(text) } as ReadResult;
  }

  private parse(text: string, cfg: ReaderConfig): ReadResult {
    const no = (code: Extract<ReadResult, { ok: false }>["code"]): ReadResult => ({ ok: false, sha256: null, code });
    const t = text.trim();
    if (scanSecret(t).blocked) return no("DOC_SECRET");
    if (/^upi:/i.test(t)) return no("QR_FIAT_PAYMENT");
    if (/^https?:/i.test(t)) return no("QR_IS_A_LINK");
    if (/^(bitcoin|litecoin|solana):/i.test(t)) return no("QR_OTHER_NETWORK");
    const m = t.match(/^ethereum:(?:pay-)?(0x[0-9a-fA-F]{40})(?:@(\d+))?(?:\/([A-Za-z]+))?(?:\?(.*))?$/);
    if (!m) return no("QR_FORMAT_UNSUPPORTED");
    const chainId = m[2] ? Number(m[2]) : null;
    if (chainId !== null && chainId !== cfg.chainId && this.mode !== "badChain") return no("QR_WRONG_CHAIN");
    if (m[3] !== undefined && m[3] !== "transfer") return no("QR_UNSUPPORTED_CALL");   // approve, setApprovalForAll, ...
    const params = new URLSearchParams(m[4] ?? "");
    const ignored: string[] = [];
    for (const k of params.keys()) if (GAS.has(k)) ignored.push(k);
    const known = m[3] === "transfer" ? new Set(["address", "uint256", ...GAS]) : new Set(["value", ...GAS]);
    for (const k of params.keys()) if (!known.has(k)) return no("QR_UNKNOWN_PARAMETER");
    const warnings: DocFields["warnings"] = [];
    if (chainId === null) warnings.push("CHAIN_DEFAULTED");
    const noSum = (a: string) => a.slice(2) === a.slice(2).toLowerCase() || a.slice(2) === a.slice(2).toUpperCase();
    let to: string, token: string | null = null, amountBase: string | null = null;
    if (m[3] === undefined) {
      to = m[1]!;
      const v = params.get("value");
      if (v !== null) { if (!/^\d+$/.test(v)) return no("QR_BAD_AMOUNT"); token = "ETH"; amountBase = v; }
    } else if (m[3] === "transfer") {
      const tok = cfg.tokens.find((x) => x.address.toLowerCase() === m[1]!.toLowerCase());
      if (!tok) return no("TOKEN_NOT_ALLOWLISTED");
      const a = params.get("address"), u = params.get("uint256");
      if (!a || !/^0x[0-9a-fA-F]{40}$/.test(a)) return no("QR_NOT_A_PAYMENT");
      if (u !== null && !/^\d+$/.test(u)) return no("QR_BAD_AMOUNT");
      to = a; token = tok.symbol; amountBase = u;
    } else return no("QR_UNSUPPORTED_CALL");
    if (noSum(to)) warnings.push("NO_CHECKSUM");
    return { ok: true, sha256: "", fields: { kind: "qr", to, chainId: this.mode === "badChain" ? 1 : chainId, token, amountBase, payeeName: null, invoiceNo: null, ignored, warnings } };
  }
}

/** Test helpers: payment-request strings and fake image bytes. */
export const payEth = (to: string, wei?: string, chain: number | null = 11155111, extra = "") => `ethereum:${to}${chain !== null ? `@${chain}` : ""}${wei !== undefined || extra ? `?${[wei !== undefined ? `value=${wei}` : "", extra].filter(Boolean).join("&")}` : ""}`;
export const payUsdc = (usdc: string, to: string, base?: string, chain = 11155111) => `ethereum:${usdc}@${chain}/transfer?address=${to}${base !== undefined ? `&uint256=${base}` : ""}`;
export const fakeQr = (req: string) => new Uint8Array(Buffer.from(`FAKEQR:${req}`, "utf8"));
export const fakeImage = (f: Partial<DocFields>) => new Uint8Array(Buffer.from(`FAKEIMG:${JSON.stringify(f)}`, "utf8"));
