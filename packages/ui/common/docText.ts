// User-facing sentences for document intake (DECISIONS V-018), shared by the intake page and the approval window. The orchestrator
// sends codes only; the words live here. (The model-facing hints for the same codes are in packages/mcp/src/denials.ts.)

/** Why a document was refused. Never repeats anything from the document. */
export const REFUSAL_TEXT: Record<string, string> = {
  DOC_SECRET: "This image contained a wallet secret (a recovery phrase or private key). It was discarded and nothing was stored. Never photograph or share it; if it was exposed, move your funds.",
  DOC_UNSUPPORTED_TYPE: "Only PNG or JPEG images can be read (a screenshot works).",
  DOC_TOO_LARGE: "The image is too large (at most 3 MB). Try a smaller screenshot.",
  DOC_UNREADABLE: "The image could not be read (blurry, cut off, or the reader failed). Try a sharper image.",
  DOC_NO_PAYMENT_DETAILS: "No payment QR code and no recipient address were found.",
  DOC_AMBIGUOUS_RECIPIENT: "The document shows more than one recipient address, so none was picked.",
  DOC_BAD_CHECKSUM: "The address in the document fails its checksum (a misprint or a misread), so it was not used.",
  QR_WRONG_CHAIN: "This payment request is for a different network than this wallet (Sepolia).",
  QR_UNSUPPORTED_CALL: "This QR asks for a contract call such as a token approval, not a payment, so it was refused. Do not sign such requests.",
  QR_UNKNOWN_PARAMETER: "This payment request has a parameter the wallet does not understand, so it was refused rather than guessed.",
  QR_NOT_A_PAYMENT: "This QR code is not a payment request.",
  QR_IS_A_LINK: "This QR code is a web link, not a payment request. It was not opened.",
  QR_OTHER_NETWORK: "This is a payment request for another network (not Ethereum).",
  QR_FIAT_PAYMENT: "This is a UPI or bank payment QR code. This wallet can only pay Ethereum payment requests.",
  QR_ENS_UNSUPPORTED: "The payment request names an ENS name instead of an address; that is not supported here.",
  QR_FORMAT_UNSUPPORTED: "The payment request is in a format this wallet does not support (only ethereum: payment links).",
  QR_TARGET_IS_CONTRACT: "The payment request sends to a contract rather than a person or a supported token.",
  QR_BAD_AMOUNT: "The amount in the document is malformed or out of range.",
  TOKEN_NOT_ALLOWLISTED: "The document asks for a token that is not on your allowlist.",
  DOC_AMOUNT_CONFLICT: "Your assistant proposed a different amount than this document states, so the document was discarded and nothing was proposed. Scan it again if you still want to pay it.",
  DOC_TOKEN_CONFLICT: "Your assistant proposed a different token than this document names, so the document was discarded and nothing was proposed. Scan it again if you still want to pay it.",
};

export function refusalText(code: string | undefined): string {
  return (code && REFUSAL_TEXT[code]) || "The document was refused.";
}

/** Reader warnings, as the user should read them. */
export const WARNING_TEXT: Record<string, string> = {
  NO_CHECKSUM: "The address has no checksum (all lower or upper case), so a typo in it cannot be detected. Compare it with the document.",
  CHAIN_DEFAULTED: "The document does not say which network; Sepolia will be assumed.",
  AMOUNT_AMBIGUOUS: "The document shows more than one possible amount; none was picked. Your assistant must give the amount.",
  FIAT_AMOUNT: "The amount is in a fiat currency; it was not converted. Your assistant must give the amount in ETH or USDC.",
  OCR_LOW_CONFIDENCE: "The text recognition was not confident about this image. Compare every character with the paper.",
};
export const warningText = (w: string): string => WARNING_TEXT[w] ?? w;
/** The reader's warnings for one document, with the stronger sentence when an OCR-read address has no checksum. */
export function documentWarnings(kind: string | undefined, warnings: string[]): string[] {
  const out = warnings.map(warningText);
  if (kind === "image" && warnings.includes("NO_CHECKSUM"))
    out.push("This address was read by text recognition from an image and has no checksum, so a misread character cannot be detected. Compare the full address with the document character by character.");
  return out;
}

/** "where it came from" lines for the approval window's origin block. */
export function sourceText(field: "chain" | "amount" | "token", source: string): string {
  if (field === "chain") return source === "document" ? "from the document" : "not stated in the document: Sepolia assumed";
  if (source === "you") return `typed by you in the chat window (the document has no ${field})`;
  return source === "document" ? "from the document" : `given by the assistant (the document has no ${field})`;
}

export function contactText(contact: { label: string } | null, previousPayments: number): string {
  if (contact) return `your saved contact "${contact.label}"`;
  return previousPayments === 0 ? "not in your contacts: first payment to this address" : `not in your contacts: you paid this address ${previousPayments} time(s) before`;
}
