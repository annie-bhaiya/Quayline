// Document intake page (DECISIONS V-018): the pure parts (no DOM), so they can be tested under node.
// The page adds ONE file (or one pasted payment request) to ONE document slot that the user's assistant opened with scan_document.
// It talks only to its own origin and to the orchestrator, with the intake-window token (packages/orchestrator/src/windowAuth.ts).
// The magic-byte sniff below only decides the friendly message and keeps an obviously wrong file from using up the one upload of
// the slot; the orchestrator's reader decides what the file is.
import { TOKEN_HEADER } from "../common/api.ts";
import { documentWarnings, refusalText } from "../common/docText.ts";
import { DOC_HANDLE_RE } from "../../shared/src/docHandle.ts";

export const DOC_RE = DOC_HANDLE_RE;
export const MAX_BYTES = 3 * 1024 * 1024;
export const MAX_TEXT = 4096;

/** The slot from the link the assistant gave (`?doc=doc:…`). Not a secret; anything malformed -> null. */
export function slotFromSearch(search: string): string | null {
  let v: string | null = null;
  try { v = new URLSearchParams(search).get("doc"); } catch { return null; }
  return v && DOC_RE.test(v) ? v : null;
}

export type Sniffed = "png" | "jpeg" | "pdf" | "gif" | "webp" | "heic" | "other";
export function sniff(b: Uint8Array): Sniffed {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
  if (at(0, 0x25, 0x50, 0x44, 0x46)) return "pdf";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x68, 0x65, 0x69, 0x63) || at(8, 0x6d, 0x69, 0x66, 0x31) || at(8, 0x68, 0x65, 0x69, 0x78))) return "heic";
  return "other";
}

/** Before sending: a friendly reason not to use up the slot's one upload, or null. */
export function precheck(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "The file is empty.";
  if (bytes.length > MAX_BYTES) return `The file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; at most 3 MB can be read. Take a smaller screenshot. Nothing was sent.`;
  const k = sniff(bytes);
  if (k === "png" || k === "jpeg") return null;
  const what = k === "pdf" ? "a PDF" : k === "heic" ? "a HEIC photo (iPhone)" : k === "gif" ? "a GIF" : k === "webp" ? "a WebP image" : "not an image this page can read";
  return `This file is ${what}. Only PNG or JPEG images can be read: take a screenshot of the QR code or the invoice and add that. Nothing was sent.`;
}

// ---------------------------------------------------------------------------------------------- orchestrator calls

/** The orchestrator's intake view (contracts/http-api.md, GET /api/documents/:id and the upload's answer). */
export interface IntakeView {
  document: string; status: "waiting" | "ready" | "refused" | "used" | "expired"; expires: string;
  kind?: "qr" | "image"; sha256Prefix?: string; code?: string;
  fields?: { to: string; chainId: number | null; token: string | null; amount: string | null; amountBase: string | null; payeeName: string | null; invoiceNo: string | null; ignored: string[]; warnings: string[] };
}

export class IntakeError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export interface IntakeApi {
  view(doc: string): Promise<IntakeView>;
  uploadBytes(doc: string, bytes: Uint8Array): Promise<IntakeView>;
  uploadText(doc: string, text: string): Promise<IntakeView>;
}

export function createIntakeApi(base: string, fetchImpl: typeof fetch, token: () => string | null): IntakeApi {
  async function call(method: string, path: string, body?: { type: string; data: BodyInit }): Promise<IntakeView> {
    const headers: Record<string, string> = {};
    const t = token();
    if (t) headers[TOKEN_HEADER] = t;
    if (body) headers["content-type"] = body.type;
    const res = await fetchImpl(base + path, { method, headers, body: body?.data, credentials: "omit", referrerPolicy: "no-referrer" });
    const text = await res.text();
    let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (!res.ok) throw new IntakeError(res.status, typeof json?.error === "string" ? json.error : `HTTP ${res.status}`);
    if (!json || typeof json !== "object" || json.document === undefined) throw new IntakeError(502, "unexpected answer from the wallet service");
    return json as IntakeView;
  }
  const p = (doc: string) => `/api/documents/${encodeURIComponent(doc)}`;
  return {
    view: (doc) => call("GET", p(doc)),
    uploadBytes: (doc, bytes) => call("POST", `${p(doc)}/upload`, { type: "application/octet-stream", data: bytes as unknown as BodyInit }),
    uploadText: (doc, text) => call("POST", `${p(doc)}/upload`, { type: "application/json", data: JSON.stringify({ text }) }),
  };
}

/** What an HTTP refusal means for the user. 401 = not paired (or the stack restarted). */
export function errorText(status: number): string {
  switch (status) {
    case 401: return "This page is not paired with your wallet service (or the service restarted). Open the document-page link that the stack launcher printed in YOUR terminal (it ends in #k=…), keep that tab open, then reload this page.";
    case 403: return "The wallet service refused this page's origin. Open the document page at the address the launcher printed.";
    case 404: return "Your wallet service does not know this scan. Press 📷 in the chat window (or ask your assistant) to start a new scan.";
    case 409: return "This scan already has a file (one file per scan). Press 📷 in the chat window (or ask your assistant) to start a new scan for another one.";
    case 410: return "This scan expired (10 minutes) and was wiped. Press 📷 in the chat window (or ask your assistant) to start a new scan.";
    case 413: return "The file is too large (at most 3 MB).";
    case 415: return "The wallet service did not accept this kind of upload.";
    case 429: return "Another document is being read right now. Wait a moment and try again; this scan is still open.";
    case 503: return "The wallet service has no document reader running.";
    default: return `The wallet service could not take the file (HTTP ${status}).`;
  }
}

// ---------------------------------------------------------------------------------------------- what the page shows

export interface Outcome { tone: "ok" | "err" | "info"; headline: string; rows: [string, string][]; notes: string[]; next: string }

const NEXT_READY = "Go back to the chat window and press “Pay this document” (or ask your assistant to pay it). You will check and approve the payment in the approval window, and sign in your wallet; nothing is paid from this page.";
const NEXT_NEW = "Nothing was stored. Press 📷 in the chat window (or ask your assistant) to start a new scan.";

/** The values read from the user's own document, shown to the user (this is their own browser). */
export function outcome(v: IntakeView): Outcome {
  if (v.status === "ready" && v.fields) {
    const f = v.fields;
    const found = ["recipient found", f.amount !== null ? "amount found" : "no amount (your assistant must ask you)", f.token !== null ? "token found" : "no token (your assistant must ask you)"];
    const rows: [string, string][] = [
      ["Recipient address (as printed)", f.to],
      ["Amount", f.amount !== null && f.token !== null ? `${f.amount} ${f.token}` : f.amountBase !== null ? `${f.amountBase} base units` : "not stated"],
      ["Token", f.token ?? "not stated"],
      ["Network", f.chainId === null ? "not stated (Sepolia will be assumed)" : f.chainId === 11155111 ? "Sepolia (11155111)" : String(f.chainId)],
    ];
    if (f.payeeName !== null) rows.push(["Payee name (printed, not verified)", f.payeeName]);
    if (f.invoiceNo !== null) rows.push(["Invoice number (printed, not verified)", f.invoiceNo]);
    if (f.ignored.length) rows.push(["Ignored QR parameters", `${f.ignored.join(", ")} (the wallet sets gas itself)`]);
    if (v.sha256Prefix) rows.push(["File hash", v.sha256Prefix]);
    return { tone: "ok", headline: `Read ${v.kind === "qr" ? "a QR code" : "an image"}: ${found.join(", ")}.`, rows, notes: documentWarnings(v.kind, f.warnings), next: NEXT_READY };
  }
  if (v.status === "refused") return { tone: "err", headline: refusalText(v.code), rows: [], notes: [], next: NEXT_NEW };
  if (v.status === "used") return { tone: "info", headline: "A payment was already proposed from this document.", rows: [], notes: [], next: "Approve or reject it in the approval window. To pay another document, ask your assistant to start a new scan." };
  if (v.status === "expired") return { tone: "err", headline: "This scan expired (10 minutes) and its details were wiped.", rows: [], notes: [], next: NEXT_NEW };
  return { tone: "info", headline: "Waiting for a file.", rows: [], notes: [], next: "" };
}
