// Public interface of @quayline/doc-reader. Fixed: the orchestrator codes against exactly this.
// Everything a ReadResult carries is UNTRUSTED (it came from an image or a pasted string).

export type DocKind = "qr" | "image";

export type RefuseCode =
  | "DOC_SECRET"               // the image/QR text contains a seed phrase or private key: nothing is kept
  | "DOC_UNSUPPORTED_TYPE"     // not PNG / JPEG (decided by magic bytes, never by name or MIME)
  | "DOC_TOO_LARGE"            // bytes or pixels over the cap
  | "DOC_UNREADABLE"           // decode failed, or the reader timed out
  | "DOC_NO_PAYMENT_DETAILS"   // no QR and no address found
  | "DOC_AMBIGUOUS_RECIPIENT"  // more than one distinct address in an image
  | "DOC_BAD_CHECKSUM"         // mixed-case address failing EIP-55
  | "QR_WRONG_CHAIN" | "QR_UNSUPPORTED_CALL" | "QR_UNKNOWN_PARAMETER" | "QR_NOT_A_PAYMENT" | "QR_IS_A_LINK"
  | "QR_OTHER_NETWORK" | "QR_FIAT_PAYMENT" | "QR_ENS_UNSUPPORTED" | "QR_FORMAT_UNSUPPORTED"
  | "QR_TARGET_IS_CONTRACT" | "QR_BAD_AMOUNT" | "TOKEN_NOT_ALLOWLISTED";

export type DocWarning = "NO_CHECKSUM" | "CHAIN_DEFAULTED" | "AMOUNT_AMBIGUOUS" | "FIAT_AMOUNT" | "OCR_LOW_CONFIDENCE";

/** Native ETH = address 0x0000000000000000000000000000000000000000, decimals 18. */
export interface ReaderToken { symbol: string; address: string; decimals: number }

export interface ReaderConfig { chainId: number; tokens: ReaderToken[]; maxBytes?: number; maxPixels?: number; timeoutMs?: number }

export interface DocFields {
  kind: DocKind;
  to: string;                 // "0x" + exactly 40 hex, as printed in the document
  chainId: number | null;     // stated by the QR; null = not stated (caller defaults it and shows a banner)
  token: string | null;       // a symbol from cfg.tokens, or null = not determined
  amountBase: string | null;  // base units as a decimal string (wei, or 10^-6 USDC), or null = not determined
  payeeName: string | null;   // image only; <= 60 printable chars; untrusted display text
  invoiceNo: string | null;   // image only; <= 40 chars [A-Za-z0-9/_-]
  ignored: string[];          // QR parameters that were dropped (gas, gasLimit, gasPrice)
  warnings: DocWarning[];
}

export type ReadResult =
  | { ok: true; sha256: string; fields: DocFields }
  | { ok: false; sha256: string | null; code: RefuseCode };

/** Whole pipeline: sniff -> cap -> decode pixels -> QR -> (no QR) OCR -> secret scan -> extract. Never throws; never touches the network. */
export type ReadDocument = (bytes: Uint8Array, cfg: ReaderConfig) => Promise<ReadResult>;
/** The strict parser on its own, for a payment-request string the user pasted (same rules as a decoded QR). `sha256` is of the UTF-8 string. */
export type ReadPaymentRequest = (text: string, cfg: ReaderConfig) => ReadResult;
/** Writer for tests and for a future "receive" feature: always emits the chain id and plain digits. */
export type WritePaymentRequest = (p: { to: string; chainId: number; token?: ReaderToken; amountBase?: string }) => string;
