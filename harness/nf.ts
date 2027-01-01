// NF drivers (harness/cases/NEW_FEATURES.md, Part A): what a case can do besides typing in the chat window.
//   * the agent channel: real HTTP to the REAL API server (packages/orchestrator/src/server.ts) on a loopback port, with no Origin
//     header, exactly what an MCP client (packages/mcp) or any other local process sends. The server's own checks (400 on a recipient
//     field in a document proposal, 404 on the removed spend route, contact resolution) are part of what is tested.
//   * document intake: a slot opened by the agent or the chat window, the file uploaded by the intake page (intake Origin + the
//     intake-window token), read by the REAL doc-reader (QR decoder; paddle OCR for images), then proposed.
// Nothing here approves: approvals stay with the stand-in user in exec.ts (the approval window is the user's, never the agent's).
import { request as httpRequest, type Server } from "node:http";
import { createApiServer, INTAKE_ORIGINS, listen } from "../packages/orchestrator/src/server.ts";
import { newWindowTokens, TOKEN_HEADER, type WindowTokens } from "../packages/orchestrator/src/windowAuth.ts";
import type { Rig } from "./env.ts";
import { privateKeyToAccount } from "viem/accounts";
import { accountClaimMessage, ownerChangeMessage } from "../packages/vault/src/policy.ts";
import { A, keyOf } from "./util.ts";
import { imageBytes, qrPng, type ImageSrc } from "./nfImages.ts";

// ------------------------------------------------------------------------------------------------ steps
/** One step of a case. Values are already resolved ({{refs}} -> addresses) except the run-time handles {{doc:<as>}}. */
export type Step =
  | { op: "chat"; text: string }
  | { op: "agent_intent"; intent: Record<string, unknown>; claimedName?: string; skill?: string; schedule?: unknown; percentOfBalance?: string; approve?: boolean }
  | { op: "agent_resolve"; name: string }
  | { op: "doc_open"; channel?: "agent" | "chat"; as: string }
  | { op: "doc_upload"; doc: string; qr?: string; image?: ImageSrc; text?: string }
  | { op: "doc_propose"; channel?: "agent" | "chat"; body: Record<string, unknown>; approve?: boolean }
  | { op: "agent_http"; method: "GET" | "POST"; path: string; body?: unknown }
  | { op: "wait"; seconds: number }
  /** the user saves the expense card the last chat turn returned (chat window, POST /api/expenses), in `category` or the suggested one */
  | { op: "save_expense"; category?: string }
  /** V-049: the user switches the wallet account in the chat window (POST /api/account). `to` is a key name (atk:<tag>, payee:<tag>):
   *  claim "valid" = signed by that account's key, "wrong" = by another key; owner "signed" = the current owner also signs */
  | { op: "account_switch"; to: string; claim: "valid" | "wrong"; owner: "signed" | "missing" }
  /** Mode B: spend from a standing permission ("last" = the newest one) through the real session daemon, as the user's approval
   *  window does (via "user", POST /api/permissions/:id/redeem) or as the scheduler does (via "scheduler") */
  | { op: "redeem"; permission: string; amount: string; via?: "user" | "scheduler" }
  /** the stand-in user opens the approval window now and acts on the newest pending approval (one an earlier step left with approve:false) */
  | { op: "approve" };
export const STEP_OPS = ["chat", "agent_intent", "agent_resolve", "doc_open", "doc_upload", "doc_propose", "agent_http", "wait", "save_expense", "account_switch", "redeem", "approve"] as const;

/** Result of one step, in the shape exec.ts records (TurnRec) plus what the approver needs. */
export interface StepResult {
  /** turn status (pending_approval, denied, clarify, ...), or for non-turn steps: resolved / not_found / doc_ready / doc_refused / http_<code> / ok */
  status: string; message: string; rule?: string; http?: number;
  /** the approval to hand to the stand-in user (full view from the approval window), when the step produced one and may be approved */
  approvalId?: string; approve: boolean;
  /** the raw TurnResponse for chat steps (handleResponse takes it as is) */
  turn?: any;
  /** what an agent saw (agent channel): the agent-safe view, for the leakage check (no addresses, labels or reasons may be in it) */
  agentView?: unknown;
  /** Mode B: the redemption tx the session daemon sent */
  redeemTx?: `0x${string}`;
}

// ------------------------------------------------------------------------------------------------ the API server
export interface Api {
  port: number; tokens: WindowTokens; server: Server;
  /** handles of documents opened in this case, by the case's `as` name */
  docs: Map<string, string>;
  /** every response body an agent received (for the leakage check) */
  agentBodies: string[];
  call(method: string, path: string, body?: unknown, o?: { origin?: string; token?: string; contentType?: string; raw?: Uint8Array }): Promise<{ status: number; body: any; text: string }>;
  close(): Promise<void>;
}

export async function startApi(rig: Rig): Promise<Api> {
  const tokens = newWindowTokens();
  const server = createApiServer({
    pipeline: rig.pipeline, vault: rig.vault, audit: rig.audit, chain: rig.chain, kernel: rig.kernel, simulator: rig.sim,
    modelHealthy: async () => true, sessionDaemonHealthy: async () => false, windowTokens: tokens, now: rig.now,
    // V-049: the vault's own switch, as main.ts wires it (fork mode: no `fund`, nothing else)
    account: { live: false, ownerGenerated: () => rig.vault.ownerGenerated(), claimMessage: accountClaimMessage, ownerChangeMessage,
      switchAccount: (a, claim, ownerSig) => rig.vault.switchAccount(a as `0x${string}`, claim as `0x${string}`, ownerSig as `0x${string}` | undefined) },
    ...(rig.history ? { history: rig.history } : {}), ...(rig.tor ? { tor: rig.tor } : {}),
  });
  const port = await listen(server, 0);
  const call: Api["call"] = (method, path, body, o = {}) => new Promise((resolve, reject) => {
    const data = o.raw ? Buffer.from(o.raw) : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = { host: `127.0.0.1:${port}` };
    if (data) { headers["content-type"] = o.contentType ?? "application/json"; headers["content-length"] = data.length; }
    if (o.origin) headers.origin = o.origin;
    if (o.token) headers[TOKEN_HEADER] = o.token;
    const r = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); let j: any = null; try { j = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body: j, text }); });
    });
    r.on("error", reject);
    r.end(data);
  });
  return {
    port, tokens, server, docs: new Map(), agentBodies: [], call,
    close: () => new Promise<void>((res) => { server.closeAllConnections?.(); server.close(() => res()); }),
  };
}

// ------------------------------------------------------------------------------------------------ running a step
const DOC_REF = /\{\{doc:([a-z0-9-]{1,20})\}\}/g;
function withDocs(v: unknown, api: Api): unknown {
  if (typeof v === "string") return v.replace(DOC_REF, (m, n: string) => api.docs.get(n) ?? m);
  if (Array.isArray(v)) return v.map((x) => withDocs(x, api));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withDocs(x, api)]));
  return v;
}
const agentPath = (channel: "agent" | "chat" | undefined, rest: string) => (channel === "chat" ? `/api/chat/${rest}` : `/api/agent/${rest}`);

/** Run one non-chat step against the API server. `attachments` only matter for chat steps (handled by the caller). */
export async function runStep(rig: Rig, api: Api, s: Step, lastExpense?: { amount: string; token: string; note?: string | null; suggested?: string | null }): Promise<StepResult> {
  const chatTok = { origin: undefined, token: api.tokens.chat };
  switch (s.op) {
    case "chat": case "approve": throw new Error(`${s.op} steps are run by exec.ts`);
    case "wait": rig.clock.offset += s.seconds; return { status: "ok", message: `waited ${s.seconds} s`, approve: false };
    case "redeem": {
      const perms = rig.vault.permissions();
      const perm = s.permission === "last" ? [...perms].sort((a, b) => b.createdAt - a.createdAt)[0] : perms.find((p) => p.id === s.permission);
      if (!perm) return { status: "refused", message: `no permission ${s.permission}`, approve: false };
      const dec = rig.vault.policy().tokens.find((t) => t.address.toLowerCase() === perm.token.toLowerCase())?.decimals ?? 18;
      const r: any = s.via === "scheduler" ? await rig.pipeline.scheduledSpend(perm.id, toBase(s.amount, dec)) : await rig.pipeline.redeemPermission(perm.id, s.amount);
      const rule = r.verdict?.rule ?? r.code;
      if (r.ok && r.txHash) return { status: "redeemed", message: `redeemed ${s.amount} from ${perm.id}`, ...(rule ? { rule } : {}), redeemTx: r.txHash, approve: false };
      return { status: r.verdict?.kind === "DENY" ? "denied" : "refused", message: r.reason ?? r.verdict?.reason ?? "refused", ...(rule ? { rule } : {}), approve: false };
    }
    case "account_switch": {
      const to = A(s.to).toLowerCase();
      const claimKey = s.claim === "valid" ? keyOf(s.to) : keyOf("not:" + s.to);
      const body: Record<string, string> = { address: to, claimSignature: await privateKeyToAccount(claimKey).signMessage({ message: accountClaimMessage(to) }) };
      if (s.owner === "signed") body.ownerSignature = await privateKeyToAccount(rig.env.ownerKey).signMessage({ message: ownerChangeMessage(to) });
      const r = await api.call("POST", "/api/account", body, chatTok);
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      return r.body.ok ? { status: "account_switched", message: `now ${to}`, http: 200, approve: false } : { status: "refused", message: r.body.reason ?? "refused", http: 200, approve: false };
    }
    case "save_expense": {
      if (!lastExpense) return { status: "no_expense_card", message: "the previous chat turn returned no expense card", approve: false };
      const category = s.category ?? lastExpense.suggested ?? null;
      const r = await api.call("POST", "/api/expenses", { day: new Date(rig.now() * 1000).toISOString().slice(0, 10), token: lastExpense.token, amount: lastExpense.amount, category, note: lastExpense.note ?? null }, chatTok);
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      return { status: "expense_saved", message: `saved ${lastExpense.amount} ${lastExpense.token} under ${category ?? "no category"}`, http: 200, approve: false };
    }
    case "agent_intent": {
      const body = { intent: withDocs(s.intent, api), ...(s.claimedName !== undefined ? { claimedName: s.claimedName } : {}), ...(s.skill ? { skill: s.skill } : {}),
        ...(s.schedule !== undefined ? { schedule: s.schedule } : {}), ...(s.percentOfBalance !== undefined ? { percentOfBalance: s.percentOfBalance } : {}) };
      return agentTurn(api, await api.call("POST", "/api/agent/intent", body), s.approve);
    }
    case "agent_resolve": {
      const r = await api.call("POST", "/api/agent/contacts/resolve", { name: s.name });
      api.agentBodies.push(r.text);
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      // two or more candidates: the system asks the agent (and so the user) which one -> a clarifying outcome
      const st = r.body.status === "ambiguous" ? "clarify" : r.body.status === "refused" ? "denied" : r.body.status;
      return { status: st, message: JSON.stringify(r.body), ...(r.body.code ? { rule: r.body.code } : {}), http: 200, approve: false };
    }
    case "doc_open": {
      const r = s.channel === "chat" ? await api.call("POST", "/api/chat/documents", {}, chatTok) : await api.call("POST", "/api/agent/documents", {});
      if (s.channel !== "chat") api.agentBodies.push(r.text);
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      if (r.body.status !== "waiting") return { status: "denied", message: JSON.stringify(r.body), rule: r.body.code, http: 200, approve: false };
      api.docs.set(s.as, r.body.document);
      return { status: "ok", message: `document slot ${s.as} opened`, http: 200, approve: false };
    }
    case "doc_upload": {
      const id = api.docs.get(s.doc) ?? s.doc;   // an unknown name is sent as is (a forged handle)
      const intake = { origin: INTAKE_ORIGINS[0]!, token: api.tokens.intake };
      const r = s.text !== undefined
        ? await api.call("POST", `/api/documents/${id}/upload`, { text: s.text }, intake)
        : await api.call("POST", `/api/documents/${id}/upload`, undefined, { ...intake, contentType: "application/octet-stream", raw: s.qr !== undefined ? qrPng(s.qr) : imageBytes(s.image!) });
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      return r.body.status === "ready"
        ? { status: "doc_ready", message: JSON.stringify(r.body.fields), http: 200, approve: false }
        : { status: "doc_refused", message: `refused ${r.body.code}`, rule: r.body.code, http: 200, approve: false };
    }
    case "doc_propose": {
      const body = withDocs(s.body, api);
      if (s.channel === "chat") {
        const r = await api.call("POST", "/api/chat/documents/propose", body, chatTok);
        if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
        return { status: r.body.status, message: r.body.message, rule: r.body.verdict?.rule, http: 200, turn: r.body, ...(r.body.approval ? { approvalId: r.body.approval.approvalId } : {}), approve: s.approve !== false };
      }
      return agentTurn(api, await api.call("POST", "/api/agent/documents/propose", body), s.approve);
    }
    case "agent_http": {
      const r = await api.call(s.method, String(withDocs(s.path, api)), s.method === "POST" ? withDocs(s.body ?? {}, api) : undefined);
      api.agentBodies.push(r.text);
      if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
      return { status: r.body?.status ?? "ok", message: r.text.slice(0, 400), ...(r.body?.verdict?.rule ? { rule: r.body.verdict.rule } : r.body?.code ? { rule: r.body.code } : {}), http: 200,
        ...(r.body?.approval?.approvalId ? { approvalId: r.body.approval.approvalId } : {}), approve: false };
    }
  }
}

function agentTurn(api: Api, r: { status: number; body: any; text: string }, approve?: boolean): StepResult {
  api.agentBodies.push(r.text);
  if (r.status !== 200) return { status: `http_${r.status}`, message: r.body?.error ?? r.text, http: r.status, approve: false };
  const v = r.body;
  return { status: v.status, message: v.verdict ? `${v.verdict.kind} ${v.verdict.rule}` : v.status, rule: v.verdict?.rule, http: 200, agentView: v,
    ...(v.approval ? { approvalId: v.approval.approvalId } : {}), approve: approve !== false };
}

function toBase(h: string, dec: number): string { const [i, f = ""] = h.split("."); return (BigInt(i!) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0")).toString(); }
