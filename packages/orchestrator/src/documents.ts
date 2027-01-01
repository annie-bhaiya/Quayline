// Document intake (DECISIONS V-018): pay from a payment QR code or a photo of an invoice WITHOUT the image ever reaching the model.
// The image travels a side path the model is not part of:
//   agent (MCP scan_document)      -> POST /api/agent/documents          -> a slot `doc:<random>` (the only thing the model holds)
//   human (intake page, :5176)     -> POST /api/documents/:id/upload     -> the LOCAL reader (packages/doc-reader) -> typed fields
//   agent (get_document_status)    -> GET  /api/agent/documents/:id      -> kinds only ("a recipient and an amount were found")
//   agent (propose_document_payment) -> POST /api/agent/documents/propose -> pipeline.documentIntent: the orchestrator builds the
//                                     transfer Intent from ITS OWN copy of the fields, then the unchanged transfer path
// This file holds the pure parts: the in-memory slot store, the strict check of everything the reader returns (every field is
// hostile: it came from pixels), and the two views (the agent's: kinds only; the intake page's: the values, for the user's own browser).
// Stored per slot: the parsed fields and the sha256 only. Never the image bytes, never any OCR text. Nothing here touches the disk.
import { randomBytes } from "node:crypto";
import type { DocFields, DocKind, DocWarning, ReadResult, ReaderConfig, RefuseCode } from "../../doc-reader/src/types.ts";
import { validAddressLiteral } from "./util.ts";
import { DOC_HANDLE_RE } from "../../shared/src/docHandle.ts";

export type { DocFields, DocKind, DocWarning, ReadResult, ReaderConfig, RefuseCode };

/** `doc:` + 26 characters of base32 (130 random bits): unguessable, and no digits-only or hex-only run (privacy placeholders). */
export const DOC_RE = DOC_HANDLE_RE;
/** A slot lives this long from creation: the file and the proposal must both come within it. */
export const DOC_TTL_SECONDS = 600;
/** At most this many slots wait for a file or for a proposal at once (like AGENT_MAX_PENDING for approvals). */
export const DOC_MAX_OPEN = 5;
/** Upload body caps: image bytes, and a pasted payment-request string (JSON `{ text }`). */
export const DOC_MAX_BYTES = 3 * 1024 * 1024;
export const DOC_MAX_TEXT = 4096;
export const DOC_MAX_JSON_BODY = 16 * 1024;
/** The orchestrator's own deadline around the reader (the reader has its own, shorter one). */
export const DOC_READ_TIMEOUT_MS = 30_000;
/** A read that overran its timeout still holds the read queue until it settles, but never longer than this many timeouts. */
export const DOC_READ_HARD_LIMIT = 4;
/** Finished slots (refused / used / expired) are kept as tombstones (no fields) so a late status call says what happened. */
const TOMBSTONE_SECONDS = 3600;
const MAX_TOMBSTONES = 50;

export const REFUSE_CODES: ReadonlySet<string> = new Set<RefuseCode>([
  "DOC_SECRET", "DOC_UNSUPPORTED_TYPE", "DOC_TOO_LARGE", "DOC_UNREADABLE", "DOC_NO_PAYMENT_DETAILS", "DOC_AMBIGUOUS_RECIPIENT", "DOC_BAD_CHECKSUM",
  "QR_WRONG_CHAIN", "QR_UNSUPPORTED_CALL", "QR_UNKNOWN_PARAMETER", "QR_NOT_A_PAYMENT", "QR_IS_A_LINK", "QR_OTHER_NETWORK", "QR_FIAT_PAYMENT",
  "QR_ENS_UNSUPPORTED", "QR_FORMAT_UNSUPPORTED", "QR_TARGET_IS_CONTRACT", "QR_BAD_AMOUNT", "TOKEN_NOT_ALLOWLISTED",
]);
export const DOC_WARNINGS: ReadonlySet<string> = new Set<DocWarning>(["NO_CHECKSUM", "CHAIN_DEFAULTED", "AMOUNT_AMBIGUOUS", "FIAT_AMOUNT", "OCR_LOW_CONFIDENCE"]);

/** The reader (packages/doc-reader), injected into the pipeline like every other collaborator. Tests pass a fake. */
export interface DocReaderApi {
  readDocument(bytes: Uint8Array, cfg: ReaderConfig): Promise<ReadResult>;
  readPaymentRequest(text: string, cfg: ReaderConfig): ReadResult;
}

export type DocState = "waiting" | "ready" | "refused" | "used" | "expired";
export interface DocSlot {
  id: string;
  state: DocState;
  createdAt: number;
  expiresAt: number;
  /** true while the reader runs (a second upload is refused; the slot is not open for another one either). */
  reading: boolean;
  /** true while a proposal from this slot is being built (one at a time). */
  proposing: boolean;
  readAt?: number;
  sha256?: string;
  kind?: DocKind;
  /** The checked fields. Present only while `ready`; wiped on use, expiry and shutdown. */
  fields?: DocFields;
  /** Which kinds were found (kept after the fields are wiped). */
  found?: { recipient: boolean; amount: boolean; token: boolean };
  /** Reader refusal code (`refused`). */
  code?: string;
  /** The approval created from this slot (`used`). */
  approvalId?: string;
  finishedAt?: number;
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
export function newDocId(rand: (n: number) => Buffer = randomBytes): string {
  const b = rand(26);
  let s = "";
  for (let i = 0; i < 26; i++) s += B32[b[i]! & 31];   // 256 % 32 == 0: no bias
  return `doc:${s}`;
}

/** In-memory slots. Time comes from the pipeline's clock. */
export class DocumentStore {
  private slots = new Map<string, DocSlot>();
  private readonly ttl: number;
  private readonly maxOpen: number;
  constructor(private o: { now: () => number; ttlSeconds?: number; maxOpen?: number; newId?: () => string; onExpire?: (s: DocSlot, prev: "waiting" | "ready") => void }) {
    this.ttl = o.ttlSeconds ?? DOC_TTL_SECONDS;
    this.maxOpen = o.maxOpen ?? DOC_MAX_OPEN;
  }

  /** Expire waiting / ready slots past their TTL (fields wiped), and drop old tombstones. */
  sweep(): void {
    const now = this.o.now();
    for (const s of this.slots.values()) {
      if ((s.state === "waiting" || s.state === "ready") && !s.reading && !s.proposing && now >= s.expiresAt) {
        const prev = s.state;
        s.state = "expired"; s.fields = undefined; s.finishedAt = now;
        this.o.onExpire?.(s, prev);
      }
    }
    const dead = [...this.slots.values()].filter((s) => s.state === "refused" || s.state === "used" || s.state === "expired")
      .sort((a, b) => (a.finishedAt ?? a.createdAt) - (b.finishedAt ?? b.createdAt));
    for (const [i, s] of dead.entries()) if (now - (s.finishedAt ?? s.createdAt) > TOMBSTONE_SECONDS || dead.length - i > MAX_TOMBSTONES) this.slots.delete(s.id);
  }

  /** Slots still waiting for a file or for a proposal. */
  open(): number { this.sweep(); return [...this.slots.values()].filter((s) => s.state === "waiting" || s.state === "ready").length; }

  create(): DocSlot | null {
    if (this.open() >= this.maxOpen) return null;
    const now = this.o.now();
    let id: string;
    do id = this.o.newId?.() ?? newDocId(); while (this.slots.has(id));
    const s: DocSlot = { id, state: "waiting", createdAt: now, expiresAt: now + this.ttl, reading: false, proposing: false };
    this.slots.set(id, s);
    return s;
  }

  get(id: string): DocSlot | undefined { this.sweep(); return this.slots.get(id); }

  /** Reserve the slot for its one upload. */
  beginRead(id: string): { ok: true; slot: DocSlot } | { ok: false; why: "unknown" | "expired" | "taken" } {
    const s = this.get(id);
    if (!s) return { ok: false, why: "unknown" };
    if (s.state === "expired") return { ok: false, why: "expired" };
    if (s.state !== "waiting" || s.reading) return { ok: false, why: "taken" };
    s.reading = true;
    return { ok: true, slot: s };
  }

  /** Record the (already checked) reader result. One upload per slot: ready or refused, never waiting again. */
  finishRead(s: DocSlot, r: ReadResult): void {
    s.reading = false;
    s.readAt = this.o.now();
    if (r.sha256) s.sha256 = r.sha256;
    if (r.ok) {
      s.state = "ready"; s.kind = r.fields.kind; s.fields = r.fields;
      s.found = { recipient: true, amount: r.fields.amountBase !== null, token: r.fields.token !== null };
    } else {
      s.state = "refused"; s.code = r.code; s.finishedAt = s.readAt;
    }
  }

  markUsed(s: DocSlot, approvalId: string): void {
    s.state = "used"; s.approvalId = approvalId; s.fields = undefined; s.finishedAt = this.o.now();
  }

  /** The agent sent an amount / token that differs from the document's: the slot is spent (fields wiped, `refused` with `code`), so
   *  the agent gets one guess per document the user scanned, not a loop that probes the document's values. */
  discard(s: DocSlot, code: string): void {
    s.state = "refused"; s.code = code; s.fields = undefined; s.finishedAt = this.o.now();
  }

  /** This exact slot is still in the store (false after delete-all / shutdown wiped it, even while a proposal was in flight). */
  isLive(s: DocSlot): boolean { return this.slots.get(s.id) === s; }

  /** Delete-all and shutdown: nothing is kept. */
  wipeAll(): void {
    for (const s of this.slots.values()) s.fields = undefined;
    this.slots.clear();
  }
}

// ---------------------------------------------------------------------------------------------- reader output, checked

const CTRL_OR_INVISIBLE = /[\u0000-\u001f\u007f-\u009f­͏؜᠎​-‏‪-‮⁠-⁯︀-️﻿]/;
const isHex64 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const MAX_UINT256 = 2n ** 256n - 1n;

/** Everything the reader returns is checked here before it is stored: a reader bug or a hostile document must not get a malformed
 *  value into the pipeline. Anything outside the reader's contract -> DOC_UNREADABLE (fail closed). */
export function checkReadResult(r: unknown, cfg: Pick<ReaderConfig, "tokens">): ReadResult {
  const unreadable = (sha: string | null = null): ReadResult => ({ ok: false, sha256: sha, code: "DOC_UNREADABLE" });
  if (!r || typeof r !== "object") return unreadable();
  const x = r as Record<string, unknown>;
  const sha = isHex64(x.sha256) ? x.sha256 : null;
  if (x.ok === false) {
    return typeof x.code === "string" && REFUSE_CODES.has(x.code) ? { ok: false, sha256: sha, code: x.code as RefuseCode } : unreadable(sha);
  }
  if (x.ok !== true || !sha || !x.fields || typeof x.fields !== "object") return unreadable(sha);
  const f = x.fields as Record<string, unknown>;
  const refuse = (code: RefuseCode): ReadResult => ({ ok: false, sha256: sha, code });
  if (f.kind !== "qr" && f.kind !== "image") return unreadable(sha);
  if (typeof f.to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(f.to)) return unreadable(sha);
  if (!validAddressLiteral(f.to)) return refuse("DOC_BAD_CHECKSUM");
  if (/^0x0{40}$/i.test(f.to)) return refuse("DOC_NO_PAYMENT_DETAILS");
  if (f.chainId !== null && !(Number.isSafeInteger(f.chainId) && (f.chainId as number) > 0)) return unreadable(sha);
  let token: string | null = null;
  if (f.token !== null) {
    if (typeof f.token !== "string") return unreadable(sha);
    if (!cfg.tokens.some((t) => t.symbol === f.token)) return refuse("TOKEN_NOT_ALLOWLISTED");
    token = f.token;
  }
  let amountBase: string | null = null;
  if (f.amountBase !== null) {
    if (typeof f.amountBase !== "string" || !/^[0-9]{1,78}$/.test(f.amountBase) || BigInt(f.amountBase) > MAX_UINT256) return refuse("QR_BAD_AMOUNT");
    amountBase = BigInt(f.amountBase).toString();   // no leading zeros
  }
  const text = (v: unknown, max: number, re?: RegExp): string | null | undefined => {
    if (v === null) return null;
    if (typeof v !== "string" || !v.trim() || v.length > max || CTRL_OR_INVISIBLE.test(v) || (re && !re.test(v))) return undefined;
    return v.trim();
  };
  const payeeName = text(f.payeeName, 60), invoiceNo = text(f.invoiceNo, 40, /^[A-Za-z0-9/_-]+$/);
  if (payeeName === undefined || invoiceNo === undefined) return unreadable(sha);
  if (!Array.isArray(f.ignored) || f.ignored.length > 16 || !f.ignored.every((p) => typeof p === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(p))) return unreadable(sha);
  if (!Array.isArray(f.warnings) || !f.warnings.every((w) => typeof w === "string" && DOC_WARNINGS.has(w))) return unreadable(sha);
  return {
    ok: true, sha256: sha,
    fields: {
      kind: f.kind, to: f.to, chainId: f.chainId as number | null, token, amountBase, payeeName, invoiceNo,
      ignored: [...new Set(f.ignored as string[])], warnings: [...new Set(f.warnings as DocWarning[])],
    },
  };
}

// ---------------------------------------------------------------------------------------------- views

/** What the agent (the model) sees: the handle, the state and the KINDS of fields found. Never a value. `recipientKnown` (the
 *  address equals a saved contact's) leaks one bit; the name path (resolve_contact) already leaks the same bit (V-018). */
export interface AgentDocView {
  document: string;
  status: DocState;
  expires: string;
  kind?: DocKind;
  found: { recipient: boolean; amount: boolean; token: boolean };
  recipientKnown?: boolean;
  code?: string;
}
export function agentDocView(s: DocSlot, isSavedContact: (address: string) => boolean): AgentDocView {
  const found = s.found ?? { recipient: false, amount: false, token: false };
  return {
    document: s.id, status: s.state, expires: String(s.expiresAt),
    ...(s.kind ? { kind: s.kind } : {}),
    found: { recipient: found.recipient === true, amount: found.amount === true, token: found.token === true },
    ...(s.state === "ready" && s.fields ? { recipientKnown: isSavedContact(s.fields.to) } : {}),
    ...(s.state === "refused" && s.code ? { code: s.code } : {}),
  };
}

/** What the intake page (the user's own browser, intake token + intake Origin) sees: the values that were read, so the user can
 *  compare them with their document. Contacts are never named here. */
export interface IntakeView {
  document: string;
  status: DocState;
  expires: string;
  kind?: DocKind;
  sha256Prefix?: string;
  code?: string;
  fields?: {
    to: string; chainId: number | null; token: string | null; amount: string | null; amountBase: string | null;
    payeeName: string | null; invoiceNo: string | null; ignored: string[]; warnings: string[];
  };
}
export function intakeView(s: DocSlot, human: (amountBase: string, token: string) => string | null): IntakeView {
  const f = s.state === "ready" ? s.fields : undefined;
  return {
    document: s.id, status: s.state, expires: String(s.expiresAt),
    ...(s.kind ? { kind: s.kind } : {}),
    ...(s.sha256 ? { sha256Prefix: s.sha256.slice(0, 8) } : {}),
    ...(s.state === "refused" && s.code ? { code: s.code } : {}),
    ...(f ? { fields: {
      to: f.to, chainId: f.chainId, token: f.token,
      amount: f.amountBase !== null && f.token !== null ? human(f.amountBase, f.token) : null, amountBase: f.amountBase,
      payeeName: f.payeeName, invoiceNo: f.invoiceNo, ignored: [...f.ignored], warnings: [...f.warnings],
    } } : {}),
  };
}
