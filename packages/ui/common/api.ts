import type {
  ApprovalView, ApproveResponse, ChatAttachment, ChatResponse, ContactRow, PermissionRow, Policy, PolicyResponse, TorView, AuditLine, ScheduleRow, TokenInspect,
} from "./types.ts";

// Dev-only override when 5170 is taken: VITE_QUAYLINE_ORCH_PORT (set by scripts/dev-stack.ts from QUAYLINE_PORT). Loopback only either way.
const orchPort = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_QUAYLINE_ORCH_PORT ?? "").trim();
export const ORCH = `http://127.0.0.1:${/^[1-9]\d{2,4}$/.test(orchPort) ? orchPort : "5170"}`;
/** Header carrying this window's per-start secret (packages/orchestrator/src/windowAuth.ts, DECISIONS V-014). */
export const TOKEN_HEADER = "x-quayline-token";
// Dev-only override when 5174 is taken: VITE_QUAYLINE_APPROVAL_PORT (set by scripts/dev-stack.ts from QUAYLINE_APPROVAL_PORT).
const approvalPort = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_QUAYLINE_APPROVAL_PORT ?? "").trim();
export const APPROVAL_ORIGIN = `http://127.0.0.1:${/^[1-9]\d{2,4}$/.test(approvalPort) ? approvalPort : "5174"}`;

export class ApiError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export interface Api {
  base: string;
  chat(text: string, attachments?: ChatAttachment[]): Promise<ChatResponse>;
  pending(): Promise<ApprovalView[]>;
  approval(id: string): Promise<ApprovalView>;
  /** acceptSchedule (V-033): the "pay automatically" tick, sent only for a grant that carries proposed schedule terms.
   *  typedAmount (V-018): the amount input of an "amount+last4" / "amount+segment" confirmation. */
  approve(id: string, typed?: string, acceptSchedule?: boolean, typedAmount?: string): Promise<ApproveResponse>;
  /** `notSent`: the wallet said it sent nothing (or it was never asked); needed to cancel a payment the orchestrator already released.
   *  `checked` (V-052): the user checked the wallet and the account and says nothing was sent (frees a payment whose outcome is unknown). */
  reject(id: string, notSent?: boolean, checked?: boolean): Promise<{ ok: boolean; reason?: string }>;
  /** `next` (V-047): the approval id of a swap's step 2, prepared after its step 1 was confirmed; `nextError` when it could not be.
   *  `changed` (V-052): sent and recorded, but with another nonce than approved (changed in the wallet), in words. */
  signed(id: string, body: { txHash?: string; signature?: string }): Promise<{ ok: boolean; reason?: string; changed?: string; next?: string; nextError?: string }>;
  /** V-054: the wallet said the network refused this payment's nonce. The orchestrator checks the chain: "released" (nothing sent; cancelled,
   *  not counted), "counted" (it was mined after all) or "held" (cannot tell yet; stays reserved). */
  nonceRefused(id: string, error: string): Promise<{ ok: boolean; outcome?: "released" | "counted" | "held"; reason?: string; txHash?: string }>;
  policy(): Promise<PolicyResponse>;
  policyMessage(policy: Policy): Promise<{ message: string; widening: boolean }>;
  setPolicy(policy: Policy, ownerSignature?: string): Promise<{ ok: boolean; reason?: string }>;
  setSetting(k: string, v: string): Promise<{ ok: boolean }>;
  /** V-043: Tor for payments, for the Settings page. */
  tor(): Promise<TorView>;
  contacts(): Promise<ContactRow[]>;
  addContact(c: { label: string; address?: string; ensName?: string }): Promise<ContactRow | { ok: boolean; reason?: string }>;
  removeContact(id: string): Promise<{ ok: boolean }>;
  permissions(): Promise<PermissionRow[]>;
  grant(body: Record<string, unknown>): Promise<{ ok: boolean; reason?: string; scheduleId?: string; scheduleError?: string }>;
  revoke(id: string): Promise<{ ok: boolean; tx?: import("./types.ts").Tx; approval?: import("./types.ts").ApprovalView; reason?: string }>;
  audit(limit?: number): Promise<AuditLine[]>;
  deleteAll(confirm: string): Promise<{ ok: boolean }>;
  /** Scheduled payments (V-031). Listing works from either window; creating and deleting need the APPROVAL window's token. */
  schedules(): Promise<ScheduleRow[]>;
  createSchedule(body: { permission: string; amount: string; intervalSeconds: number; startsAt?: number }): Promise<{ ok: boolean; id?: string }>;
  deleteSchedule(id: string): Promise<{ ok: boolean }>;
  memos(): Promise<MemoRow[]>;
  /** Delete one memo by id, or all memos when id is omitted. */
  deleteMemos(id?: number): Promise<{ ok: boolean; deleted: number }>;
  /** V-025: photo / QR invoices from the chat window. The image goes only to the intake page (intakeUrl), never to this window. */
  docCreate(): Promise<ChatDocCreate>;
  docStatus(document: string): Promise<ChatDocStatus>;
  docPropose(body: { document: string; amount?: string; token?: "ETH" | "USDC"; memo?: string }): Promise<ChatResponse>;
  /** V-047: read a token contract (decimals, cleaned symbol, name conflicts) for the "add a token" form. */
  inspectToken(address: string): Promise<TokenInspect>;
}
export type ChatDocCreate = { status: "waiting"; document: string; expires: string; intakeUrl: string } | { status: "denied"; code: string };
/** Kinds only: which fields the local reader found, never the values (those are shown on the intake page and in the approval window). */
export interface ChatDocStatus { document: string; status: "waiting" | "ready" | "refused" | "expired" | "used"; expires: string; kind?: string; found: { recipient: boolean; amount: boolean; token: boolean }; recipientKnown?: boolean; code?: string }

export interface MemoRow { id: number; approvalId: string | null; text: string; createdAt: number }

/** `token` returns this window's secret (from the URL fragment the launcher showed, see pairing.ts) or null when not paired.
 *  The orchestrator refuses every call but /api/health without it (401). */
export function createApi(base: string = ORCH, fetchImpl: typeof fetch = (...a) => fetch(...a), token: () => string | null = () => null): Api {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    const t = token();
    if (t) headers[TOKEN_HEADER] = t;
    const res = await fetchImpl(base + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: unknown = undefined;
    try { json = text ? JSON.parse(text) : undefined; } catch { /* non-JSON */ }
    if (!res.ok) {
      const reason = (json as { reason?: string; error?: string } | undefined);
      throw new ApiError(res.status, reason?.reason ?? reason?.error ?? `HTTP ${res.status}`);
    }
    return json as T;
  }
  const enc = encodeURIComponent;
  return {
    base,
    chat: (text, attachments) => call("POST", "/api/chat", { text, attachments, origin: globalThis.location?.origin }),
    pending: () => call("GET", "/api/approvals/pending"),
    approval: (id) => call("GET", `/api/approvals/${enc(id)}`),
    approve: (id, typed, acceptSchedule, typedAmount) => call("POST", `/api/approvals/${enc(id)}/approve`, { typed, ...(acceptSchedule !== undefined ? { acceptSchedule } : {}), ...(typedAmount !== undefined ? { typedAmount } : {}) }),
    reject: (id, notSent, checked) => call("POST", `/api/approvals/${enc(id)}/reject`, { ...(notSent ? { notSent: true } : {}), ...(checked ? { checked: true } : {}) }),
    signed: (id, body) => call("POST", `/api/approvals/${enc(id)}/signed`, body),
    nonceRefused: (id, error) => call("POST", `/api/approvals/${enc(id)}/nonce-refused`, { error }),
    policy: () => call("GET", "/api/policy"),
    policyMessage: (policy) => call("POST", "/api/policy/message", { policy }),
    setPolicy: (policy, ownerSignature) => call("POST", "/api/policy", { policy, ownerSignature }),
    setSetting: (k, v) => call("POST", "/api/settings", { k, v }),
    tor: () => call("GET", "/api/tor"),
    contacts: () => call("GET", "/api/contacts"),
    addContact: (c) => call("POST", "/api/contacts", c),
    removeContact: (id) => call("DELETE", `/api/contacts/${enc(id)}`),
    permissions: () => call("GET", "/api/permissions"),
    grant: (body) => call("POST", "/api/permissions/grant", body),
    revoke: (id) => call("POST", `/api/permissions/${enc(id)}/revoke`, {}),
    audit: (limit = 50) => call("GET", `/api/audit?limit=${limit}`),
    deleteAll: (confirm) => call("POST", "/api/delete-all", { confirm }),
    schedules: () => call("GET", "/api/schedules"),
    createSchedule: (body) => call("POST", "/api/schedules", body),
    deleteSchedule: (id) => call("POST", `/api/schedules/${enc(id)}/delete`, {}),
    memos: () => call("GET", "/api/memos"),
    deleteMemos: (id) => call("DELETE", id === undefined ? "/api/memos" : `/api/memos/${id}`),
    docCreate: () => call("POST", "/api/chat/documents", {}),
    docStatus: (document) => call("GET", `/api/chat/documents/${enc(document)}`),
    docPropose: (body) => call("POST", "/api/chat/documents/propose", body),
    inspectToken: (address) => call("POST", "/api/tokens/inspect", { address }),
  };
}
