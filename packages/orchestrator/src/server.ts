// HTTP API (contracts/http-api.md). node:http, binds 127.0.0.1 only.
// Origin rules: CORS only for :5173/:5174 (127.0.0.1 and localhost); approval mutations (and redeem) accept ONLY :5174;
// Host header must be loopback (DNS-rebinding guard); state-changing requests must be JSON.
// Window secrets (windowAuth.ts, V-014): an Origin header is forgeable by any local process, so every route except GET /api/health
// and /api/agent/* also needs a per-start window token in `x-quayline-token` (approval token for approvals, grant, redeem and the full
// approval view; chat or approval token for everything else). Compared in constant time; never returned, never logged.
// /api/agent/* (MCP adapter, packages/mcp): local non-browser clients only (any Origin -> 403); propose + minimal reads, never approve.
// /api/documents/* (V-018): the document intake page only: intake Origin (:5176) AND the intake-window token; one file per slot,
// raw bytes (application/octet-stream, at most 3 MB) or a pasted payment-request string ({ text }). Rejected before the body is read
// when the Origin, the token, the content type or the declared length is wrong.
import type { CloudInfo } from "./cloud.ts";
import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { KernelApi, SimulatorApi, VaultApi } from "../../shared/src/index.ts";
import type { AuditLogger, VerdictEvent } from "./audit.ts";
import { TOR_SETTING, type ChainReaderX, type Pipeline } from "./pipeline.ts";
import { torConnectMode, type TorEgressApi } from "./torEgress.ts";
import { activityView, agentTurnView, contactHandles, resolveContactName } from "./agent.ts";
import { policyChangeMessage, wideningReasons, type PolicyDoc } from "./policyMsg.ts";
import { contactId, validAddressLiteral, lower, fromBaseUnits, shortAddr, toBaseUnits } from "./util.ts";
import { DOC_MAX_BYTES, DOC_MAX_JSON_BODY, DOC_MAX_TEXT, DOC_RE } from "./documents.ts";
import { TOKEN_HEADER, newWindowTokens, requiredScope, tokenMatcher, type WindowTokens } from "./windowAuth.ts";
import { DOC_HANDLE_SRC } from "../../shared/src/docHandle.ts";
import { budgetMembers } from "../../shared/src/budgets.ts";
import { HISTORY_TOR_SETTING, type HistoryService } from "./history/service.ts";
import { agentHistoryRoute, historyRoute } from "./history/routes.ts";
const AGENT_DOC_PATH = new RegExp(`^/api/agent/documents/(${DOC_HANDLE_SRC})$`);
const CHAT_DOC_PATH = new RegExp(`^/api/chat/documents/(${DOC_HANDLE_SRC})$`);
const DOC_UPLOAD_PATH = new RegExp(`^/api/documents/(${DOC_HANDLE_SRC})/upload$`);
const DOC_PATH = new RegExp(`^/api/documents/(${DOC_HANDLE_SRC})$`);

// Defaults are the contract ports 5173 (chat) / 5174 (approval). QUAYLINE_CHAT_PORT / QUAYLINE_APPROVAL_PORT replace them when those
// ports are taken (dev only); the chat origin can still never approve because the two sets are kept separate.
const port = (v: string | undefined, d: number) => (v && /^[1-9]\d{2,4}$/.test(v) && Number(v) < 65536 ? Number(v) : d);
const CHAT_PORT = port(process.env.QUAYLINE_CHAT_PORT, 5173), APPROVAL_PORT = port(process.env.QUAYLINE_APPROVAL_PORT, 5174), INTAKE_PORT = port(process.env.QUAYLINE_INTAKE_PORT, 5176);
export const CHAT_ORIGINS = [`http://127.0.0.1:${CHAT_PORT}`, `http://localhost:${CHAT_PORT}`];
export const APPROVAL_ORIGINS = [`http://127.0.0.1:${APPROVAL_PORT}`, `http://localhost:${APPROVAL_PORT}`];
/** V-018: the document intake page. Its own origin and token: attacker-chosen pixels never load in a window that can approve or chat. */
export const INTAKE_ORIGINS = [`http://127.0.0.1:${INTAKE_PORT}`, `http://localhost:${INTAKE_PORT}`];
export const ALLOWED_ORIGINS = new Set([...CHAT_ORIGINS, ...APPROVAL_ORIGINS, ...INTAKE_ORIGINS]);
const SETTING_KEYS = ["personal_data_to_local_model", "remote_model", "audit_retention_days", "memo_retention_days", TOR_SETTING, HISTORY_TOR_SETTING];
const DAYS_SETTINGS: Record<string, RegExp> = { audit_retention_days: /^[1-9]\d{0,3}$/, memo_retention_days: /^(0|[1-9]\d{0,3})$/ };
const MAX_BODY = 4_000_000;

export interface ServerDeps {
  pipeline: Pipeline; vault: VaultApi; audit: AuditLogger; chain: ChainReaderX; kernel: KernelApi; simulator: SimulatorApi;
  modelHealthy: () => Promise<boolean>; sessionDaemonHealthy: () => Promise<boolean>;
  /** The optional cloud planner (V-025): what the chat window may show about it (never the key). null/omitted = Local only. */
  cloud?: CloudInfo | null;
  /** The Python privacy layer's state for the chat window (V-026, V-027): fixed words, never user text. */
  privacyFilter?: () => string;
  now?: () => number;
  /** Per-start window secrets (main.ts writes them 0600 to $QUAYLINE_HOME/run). Omitted: fresh random ones nobody else knows, so the
   *  gated routes are never open by accident. */
  windowTokens?: WindowTokens;
  /** Tor egress (V-043), when the stack runs one (scripts/dev-stack.ts). Its state is shown in Settings; never to an agent. */
  tor?: TorEgressApi;
  /** V-045: the two histories and the NFT list (history/routes.ts). Omitted: those routes answer 404. */
  history?: HistoryService;
  /** V-050: set up the cloud model from the chat window (main.ts). Takes precedence over `cloud`, which is fixed for the start. */
  cloudModel?: CloudModelDeps;
  /** V-049: switch the wallet account from the chat window (main.ts wires the vault). Omitted: GET /api/account still answers, switching is 404. */
  account?: AccountDeps;
}

/** V-050 the cloud model, changeable while the app runs. `set` validates (and with `test`, makes one tiny request) before saving. */
export interface CloudModelDeps {
  info(): CloudInfo | null;
  source(): "env" | "ui" | null;
  set(setup: unknown, test: boolean): Promise<{ ok: boolean; reason?: string }>;
  clear(): { ok: boolean; reason?: string };
  /** delete-all: remove a UI-set model and its key (an env one stays: it was not stored). */
  forget(): void;
}

/** V-049 account switch. The messages are the vault's; the vault checks both signatures. `fund` exists only on the local fork. */
export interface AccountDeps {
  live: boolean;
  ownerGenerated(): boolean;
  claimMessage(address: string): string;
  ownerChangeMessage(address: string): string;
  switchAccount(address: string, claimSignature: string, ownerSignature?: string): { ok: boolean; reason?: string };
  fund?(address: string): Promise<{ eth: string; tokens: string[] }>;
  /** The local fork's RPC, for the "add this network to MetaMask" instructions. Omitted in live mode. */
  forkRpc?: string;
}

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export function createApiServer(d: ServerDeps): Server {
  const now = () => (d.now ? d.now() : Math.floor(Date.now() / 1000));
  const tokens = d.windowTokens ?? newWindowTokens();
  /** What the chat window may know about the cloud model: provider, model, host, and the privacy filter's state (never the key). */
  const privacyState = () => d.privacyFilter?.() ?? "off";
  /** Settings view of Tor for payments (V-043): on/off (effective), whether this start can use it, and the egress state. */
  const torView = async () => {
    const status = d.tor ? await d.tor.status().catch(() => null) : null;
    return { on: d.pipeline.torForPayments(), available: !!d.tor, connect: torConnectMode(), status };
  };
  const cloudInfo = () => (d.cloudModel ? d.cloudModel.info() : d.cloud ?? null);
  const cloudView = () => { const c = cloudInfo(); return c ? { provider: c.provider, model: c.model, host: c.host, privacyFilter: privacyState(), source: d.cloudModel?.source() ?? "env" } : null; };
  const isApprovalToken = tokenMatcher(tokens.approval), isChatToken = tokenMatcher(tokens.chat), isIntakeToken = tokenMatcher(tokens.intake);
  const sse = new Set<ServerResponse>();
  const onVerdict = (e: VerdictEvent) => { for (const r of sse) r.write(`event: verdict\ndata: ${JSON.stringify(e)}\n\n`); };
  d.audit.on("verdict", onVerdict);
  const onStep = (e: unknown) => { for (const r of sse) r.write(`event: step\ndata: ${JSON.stringify(e)}\n\n`); };
  d.audit.on("step", onStep);

  const server = httpServer(async (req, res) => {
    try { await route(req, res); }
    catch (e) {
      if (res.headersSent) { res.end(); return; }
      const status = e instanceof HttpError ? e.status : 500;
      send(res, req, status, { ok: false, error: status === 500 ? "internal error" : (e as Error).message });
    }
  });
  server.on("close", () => { d.audit.off("verdict", onVerdict); d.audit.off("step", onStep); for (const r of sse) r.end(); });

  function corsHeaders(req: IncomingMessage): Record<string, string> {
    const o = req.headers.origin;
    return o && ALLOWED_ORIGINS.has(o)
      ? { "access-control-allow-origin": o, vary: "Origin", "access-control-allow-methods": "GET,POST,DELETE,OPTIONS", "access-control-allow-headers": `content-type, ${TOKEN_HEADER}`, "access-control-max-age": "600" }
      : { vary: "Origin" };
  }
  function send(res: ServerResponse, req: IncomingMessage, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...corsHeaders(req) });
    res.end(JSON.stringify(body));
  }
  async function readJson(req: IncomingMessage): Promise<any> {
    const ct = String(req.headers["content-type"] ?? "");
    const declared = Number(req.headers["content-length"]);
    if (declared > MAX_BODY) throw new HttpError(413, "body too large");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of req) {
      n += chunk.length;
      if (n > MAX_BODY) throw new HttpError(413, "body too large");
      chunks.push(chunk);
    }
    if (!n) return {};
    if (!/^application\/json\s*(;|$)/i.test(ct)) throw new HttpError(415, "content-type must be application/json");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw new HttpError(400, "invalid JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "expected a JSON object");
    return body;
  }

  /** Upload body for one document (V-018): raw image bytes (application/octet-stream, <= 3 MB) or { text } (application/json, a
   *  pasted payment-request string). Wrong type -> 415 and an over-long declared length -> 413 BEFORE anything is read. */
  async function readUpload(req: IncomingMessage, res: ServerResponse): Promise<{ bytes: Uint8Array } | { text: string }> {
    const ct = String(req.headers["content-type"] ?? "").toLowerCase();
    const bin = /^application\/octet-stream\s*(;|$)/.test(ct), json = /^application\/json\s*(;|$)/.test(ct);
    if (!bin && !json) throw new HttpError(415, "content-type must be application/octet-stream (an image) or application/json ({ text })");
    const cap = bin ? DOC_MAX_BYTES : DOC_MAX_JSON_BODY;
    const declared = req.headers["content-length"] !== undefined ? Number(req.headers["content-length"]) : NaN;
    const tooBig = () => { res.setHeader("connection", "close"); return new HttpError(413, bin ? "file too large (at most 3 MB)" : "body too large"); };
    if (Number.isFinite(declared) && declared > cap) throw tooBig();
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > cap) throw tooBig(); chunks.push(c as Buffer); }
    if (!n) throw new HttpError(400, "empty upload");
    const buf = Buffer.concat(chunks);
    for (const c of chunks) c.fill(0);
    if (bin) return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
    let b: unknown;
    try { b = JSON.parse(buf.toString("utf8")); } catch { throw new HttpError(400, "invalid JSON"); } finally { buf.fill(0); }
    if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => k !== "text")) throw new HttpError(400, "body must be { text }");
    const text = (b as { text?: unknown }).text;
    if (typeof text !== "string" || !text.trim() || text.length > DOC_MAX_TEXT) throw new HttpError(400, `text must be 1-${DOC_MAX_TEXT} characters`);
    return { text: text.trim() };
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const host = String(req.headers.host ?? "");
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(403, "bad host");
    const origin = req.headers.origin;
    if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) throw new HttpError(403, "origin not allowed");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let rawPath = url.pathname; try { rawPath = decodeURIComponent(rawPath); } catch { throw new HttpError(400, "bad path"); }
    const path = rawPath.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    if (method === "OPTIONS") { res.writeHead(204, corsHeaders(req)); res.end(); return; }

    // Approval-window-only mutations: the chat origin (and a missing Origin) can never approve, grant or redeem. This stops other
    // BROWSER pages; a local process can forge the header, which is what the window token below is for.
    const approvalMutation = method === "POST" && (/^\/api\/approvals\/[^/]+\/(approve|reject|signed|nonce-refused)$/.test(path) || path === "/api/permissions/grant"
      || /^\/api\/permissions\/[^/]+\/redeem$/.test(path) || path === "/api/schedules" || /^\/api\/schedules\/[^/]+\/delete$/.test(path));
    if (approvalMutation && !(origin && APPROVAL_ORIGINS.includes(origin))) throw new HttpError(403, "approvals are accepted only from the approval window origin");

    const J = (status: number, body: unknown) => send(res, req, status, body);
    let m: RegExpMatchArray | null;

    // ---- agent endpoints (packages/mcp). Local non-browser clients only: a browser always sends Origin on these requests,
    // so any Origin (chat and approval windows included) is refused. They propose (same pipeline, agent provenance) and read
    // minimal views. Nothing here approves, rejects or marks signed: those need the approval-window Origin (check above) AND the
    // approval-window token (below). No window token is needed here and no response here contains one.
    if (path === "/api/agent" || path.startsWith("/api/agent/")) {
      if (origin !== undefined) throw new HttpError(403, "agent endpoints accept only local non-browser clients");
      // ---- document intake, agent side (V-018). The agent opens a slot, reads KINDS only, and proposes with the handle; the image goes
      // through the intake page (below), never through here.
      if (method === "POST" && path === "/api/agent/documents") {
        const b = await readJson(req);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length) throw new HttpError(400, "body must be {}");
        return J(200, d.pipeline.docCreate());
      }
      if (method === "POST" && path === "/api/agent/documents/propose") {
        const b = await readJson(req);
        if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "body must be { document, amount?, token?, memo? }");
        const extra = Object.keys(b).filter((k) => !["document", "amount", "token", "memo"].includes(k));
        if (extra.length) throw new HttpError(400, "only document, amount, token and memo are accepted: the recipient comes from the document");
        if (typeof b.document !== "string" || !DOC_RE.test(b.document)) throw new HttpError(400, "document must be a doc:… handle");
        return J(200, agentTurnView(await d.pipeline.documentIntent({ document: b.document, amount: b.amount, token: b.token, memo: b.memo })));
      }
      if ((m = path.match(AGENT_DOC_PATH)) && method === "GET") {
        const v = d.pipeline.docStatus(m[1]!); if (!v) throw new HttpError(404, "not found"); return J(200, v);
      }
      if (method === "POST" && path === "/api/agent/intent") {
        const b = await readJson(req);
        if (!b || typeof b !== "object" || Array.isArray(b) || b.intent === undefined) throw new HttpError(400, "intent required");
        return J(200, agentTurnView(await d.pipeline.agentIntent({ intent: b.intent, claimedName: b.claimedName, skill: b.skill, percentOfBalance: b.percentOfBalance, schedule: b.schedule })));
      }
      // ---- semantic layer: read-only expense lookup and the exact calculation checker. Neither can create a payment.
      if (path.startsWith("/api/agent/semantic/")) return J(200, agentSemantic(d, method, path, method === "POST" ? await readJson(req) : {}));
      if (method === "GET" && path === "/api/agent/status") {
        const t = async (f: () => Promise<unknown>) => { try { await f(); return true; } catch { return false; } };
        const { account, chainId } = d.pipeline.agentInfo();
        return J(200, { account: shortAddr(account), chainId, kernel: await t(() => d.kernel.ping()), simulator: await t(() => d.simulator.headBlock()) });
      }
      if (method === "GET" && path === "/api/agent/balances") {
        const { account } = d.pipeline.agentInfo();
        const balances: { token: string; amount: string | null }[] = [];
        for (const t of d.vault.policy().tokens) {
          try { balances.push({ token: t.symbol, amount: fromBaseUnits(await d.chain.getBalance(account, t), t.decimals) }); }
          catch { balances.push({ token: t.symbol, amount: null }); }
        }
        return J(200, { balances });
      }
      if (method === "GET" && path === "/api/agent/limits") return J(200, d.pipeline.agentLimits());
      if (method === "GET" && path === "/api/agent/budgets") return J(200, { budgets: d.pipeline.agentBudgets() });
      if (method === "GET" && path === "/api/agent/contacts") return J(200, { contacts: contactHandles(d.vault.contacts()) });
      if (method === "POST" && path === "/api/agent/contacts/resolve") {
        const b = await readJson(req);
        if (typeof b?.name !== "string" || !b.name.trim() || b.name.length > 40) throw new HttpError(400, "name required (max 40 chars)");
        return J(200, resolveContactName(b.name, d.vault.contacts()));
      }
      if ((m = path.match(/^\/api\/agent\/approvals\/(0x[0-9a-fA-F]{64})$/)) && method === "GET") {
        const s = d.pipeline.approvalStatus(m[1]!); if (!s) throw new HttpError(404, "not found"); return J(200, s);
      }
      if (method === "GET" && path === "/api/agent/activity") {
        const lim = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 10) || 10));
        return J(200, { entries: activityView(d.audit.read(lim)) });
      }
      // ---- ongoing permissions (V-015). List only: agent-channel permissions, no addresses, with their schedule's status. V-033: there is
      // no agent spend route any more (POST /api/agent/permissions/:id/spend is a 404): payments come from schedules the user approved.
      if (method === "GET" && path === "/api/agent/permissions") return J(200, { permissions: d.pipeline.agentPermissions() });
      { const r = await agentHistoryRoute(d.history, method, path, url); if (r) return J(r.status, r.body); }   // V-045
      throw new HttpError(404, "not found");
    }

    // ---- document intake page only (V-018): the intake Origin, then (below) the intake token. Checked before any body is read.
    const docRoute = path === "/api/documents" || path.startsWith("/api/documents/");
    if (docRoute && !(origin && INTAKE_ORIGINS.includes(origin))) throw new HttpError(403, "documents are accepted only from the intake page origin");

    // ---- window secrets (V-014). Everything below needs one, except GET /api/health. A forged Origin is not enough.
    const scope = requiredScope(method, path);
    if (scope !== "none") {
      const presented = req.headers[TOKEN_HEADER];
      const ok = scope === "approval" ? isApprovalToken(presented) : scope === "intake" ? isIntakeToken(presented) : isApprovalToken(presented) || isChatToken(presented);
      if (!ok) throw new HttpError(401, scope === "approval" ? "approval-window token required" : scope === "intake" ? "intake-window token required" : "window token required");
    }

    if ((m = path.match(DOC_UPLOAD_PATH)) && method === "POST") {
      const input = await readUpload(req, res);
      const r = await d.pipeline.docUpload(m[1]!, input);
      if (r.http !== 200) throw new HttpError(r.http, r.error);
      return J(200, r.body);
    }
    if ((m = path.match(DOC_PATH)) && method === "GET") {
      const v = d.pipeline.docIntakeView(m[1]!); if (!v) throw new HttpError(404, "unknown document"); return J(200, v);
    }

    if (method === "GET" && path === "/api/health") {
      const t = async (f: () => Promise<unknown>) => { try { await f(); return true; } catch { return false; } };
      return J(200, {
        kernel: await t(() => d.kernel.ping()), simulator: await t(() => d.simulator.headBlock()),
        model: await d.modelHealthy().catch(() => false), vault: await t(async () => d.vault.policy()),
        sessionDaemon: await d.sessionDaemonHealthy().catch(() => false),
        cloud: cloudView(),
      });
    }
    if (method === "GET" && path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", ...corsHeaders(req) });
      res.write(": connected\n\n");
      sse.add(res);
      const hb = setInterval(() => res.write(": hb\n\n"), 15000);
      req.on("close", () => { clearInterval(hb); sse.delete(res); });
      return;
    }
    if (method === "POST" && path === "/api/chat") {
      const b = await readJson(req);
      if (typeof b.text !== "string" || b.text.length > 20000) throw new HttpError(400, "text required");
      if (b.attachments !== undefined && (!Array.isArray(b.attachments) || b.attachments.some((a: any) => !["pdf", "web", "text"].includes(a?.kind) || typeof a?.name !== "string" || typeof a?.content !== "string")))
        throw new HttpError(400, "bad attachments");
      return J(200, await d.pipeline.turn({ text: b.text, attachments: b.attachments, origin: typeof b.origin === "string" ? b.origin : undefined }));
    }
    // ---- photo / QR invoices from the chat window itself (V-025; was only via an agent, V-018). The image still goes ONLY to the
    // intake page (its own origin and token): the chat window opens a slot, sends the user there, reads KINDS only, then proposes.
    if (method === "POST" && path === "/api/chat/documents") {
      const b = await readJson(req);
      if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length) throw new HttpError(400, "body must be {}");
      const c = d.pipeline.docCreate("chat");
      return J(200, c.status === "waiting" ? { ...c, intakeUrl: `http://127.0.0.1:${INTAKE_PORT}/?doc=${c.document}` } : c);
    }
    if ((m = path.match(CHAT_DOC_PATH)) && method === "GET") {
      const v = d.pipeline.docStatus(m[1]!); if (!v) throw new HttpError(404, "not found"); return J(200, v);
    }
    if (method === "POST" && path === "/api/chat/documents/propose") {
      const b = await readJson(req);
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "body must be { document, amount?, token?, memo? }");
      const extra = Object.keys(b).filter((k) => !["document", "amount", "token", "memo"].includes(k));
      if (extra.length) throw new HttpError(400, "only document, amount, token and memo are accepted: the recipient comes from the document");
      if (typeof b.document !== "string" || !DOC_RE.test(b.document)) throw new HttpError(400, "document must be a doc:… handle");
      return J(200, await d.pipeline.documentIntent({ document: b.document, amount: b.amount, token: b.token, memo: b.memo }, "chat"));
    }
    // V-046: the chat window's "add an NFT to MetaMask" form. Chat-window token (default scope). Checks ownership on chain; signs nothing.
    if (method === "POST" && path === "/api/nft/import-check") {
      const b = await readJson(req);
      if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => k !== "collection" && k !== "tokenId")) throw new HttpError(400, "body must be { collection, tokenId }");
      if (typeof b.collection !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(b.collection)) throw new HttpError(400, "collection must be a 0x address");
      if (typeof b.tokenId !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(b.tokenId)) throw new HttpError(400, "tokenId must be a whole number without leading zeros");
      const intent = { action: "nft_import" as const, to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, collection: b.collection, token_id: b.tokenId };
      return J(200, await d.pipeline.nftImport("nft-form", intent));
    }
    if (method === "GET" && path === "/api/approvals/pending") return J(200, d.pipeline.pendingApprovals());
    if ((m = path.match(/^\/api\/approvals\/(0x[0-9a-fA-F]{64})$/)) && method === "GET") {
      const v = d.pipeline.getApproval(m[1]!); if (!v) throw new HttpError(404, "not found"); return J(200, v);
    }
    // V-044: the category the user keeps for a chat payment (approval-window token, like every /api/approvals route: an agent cannot reach it)
    if ((m = path.match(/^\/api\/approvals\/(0x[0-9a-fA-F]{64})\/category$/)) && method === "POST") {
      const b = await readJson(req);
      if (b.category !== null && b.category !== undefined && (typeof b.category !== "string" || b.category.length > 80)) throw new HttpError(400, "category must be a string");
      const r = d.pipeline.setCategory(m[1]!, b.category);
      return J(r.ok ? 200 : 400, r);
    }
    if ((m = path.match(/^\/api\/approvals\/(0x[0-9a-fA-F]{64})\/(approve|reject|signed|nonce-refused)$/)) && method === "POST") {
      const b = await readJson(req);
      if (m[2] === "nonce-refused") {
        // V-054: the wallet said the network refused this payment's nonce; the chain decides whether it is released (pipeline.nonceRefused)
        if (typeof b.error !== "string" || !b.error || b.error.length > 1000) throw new HttpError(400, "error must be the wallet's message (a string of at most 1000 characters)");
        return J(200, await d.pipeline.nonceRefused(m[1]!, b.error));
      }
      if (m[2] === "approve") {
        // V-033: acceptSchedule = the user's "pay automatically" tick for schedule terms bound into a grant (required when there are some).
        // agentSpend (V-015) is gone: an agent can no longer be allowed to spend.
        if (b.agentSpend !== undefined) throw new HttpError(400, "agentSpend is no longer supported: agents cannot spend; approve the proposed schedule instead");
        if (b.acceptSchedule !== undefined && typeof b.acceptSchedule !== "boolean") throw new HttpError(400, "acceptSchedule must be a boolean");
        // V-018: typedAmount = the amount typed for an "amount+last4" / "amount+segment" confirmation
        if (b.typedAmount !== undefined && (typeof b.typedAmount !== "string" || b.typedAmount.length > 80)) throw new HttpError(400, "typedAmount must be a string");
        return J(200, await d.pipeline.approve(m[1]!, typeof b.typed === "string" ? b.typed : undefined, {
          ...(b.acceptSchedule !== undefined ? { acceptSchedule: b.acceptSchedule } : {}), ...(b.typedAmount !== undefined ? { typedAmount: b.typedAmount } : {}) }));
      }
      if (m[2] === "reject") {
        if (b.notSent !== undefined && typeof b.notSent !== "boolean") throw new HttpError(400, "notSent must be a boolean");
        if (b.checked !== undefined && typeof b.checked !== "boolean") throw new HttpError(400, "checked must be a boolean");
        return J(200, d.pipeline.reject(m[1]!, { notSent: b.notSent === true, checked: b.checked === true }));
      }
      return J(200, await d.pipeline.signed(m[1]!, { txHash: b.txHash, signature: b.signature }));
    }
    if (method === "POST" && path === "/api/siwe/request") {
      const b = await readJson(req);
      const r = await d.pipeline.siwe({ message: b.message, origin: b.origin });
      return J(200, { status: r.status, message: r.message, ...(r.approval ? { approval: r.approval } : {}), ...(r.verdict ? { verdict: r.verdict } : {}) });
    }

    // ---- V-045: payment history (this app), wallet history and NFTs (Blockscout); window token checked above
    { const r = await historyRoute(d.history, method, path, url); if (r) return J(r.status, r.body); }
    // ---- policy & settings
    if (method === "GET" && path === "/api/tor") return J(200, await torView());
    if (method === "GET" && path === "/api/policy") {
      const contacts = d.vault.contacts();
      const policy = { ...d.vault.policy(), book: contacts.filter((c) => c.confirmed && c.prov !== "UNTRUSTED").map((c) => ({ address: lower(c.address), label: c.label, prov: c.prov })) };
      const settings: Record<string, string | undefined> = {};
      for (const k of SETTING_KEYS) settings[k] = d.vault.setting(k);
      const owner = (d.vault as any).owner?.() ?? null;
      return J(200, { policy, owner, settings, cloud: cloudView(), privacyFilter: privacyState(), tor: await torView() });
    }
    if (method === "POST" && path === "/api/policy/message") {
      const b = await readJson(req);
      const next = stripBook(b.policy);
      const widening = wideningReasons(d.vault.policy() as PolicyDoc, next).length > 0;
      return J(200, { message: policyChangeMessage(next), widening });
    }
    // V-047: read a token contract for the "add a token" form (decimals, cleaned symbol, name conflicts). Read-only.
    if (method === "POST" && path === "/api/tokens/inspect") {
      const b = await readJson(req);
      if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some((k) => k !== "address")) throw new HttpError(400, "body must be { address }");
      const r = await d.pipeline.inspectToken(b.address);
      if (!r.ok) throw new HttpError(400, r.reason);
      return J(200, r.token);
    }
    if (method === "POST" && path === "/api/policy") {
      const b = await readJson(req);
      const next = stripBook(b.policy);
      const tokErr = await d.pipeline.checkAddedTokens(next ?? {});   // V-047: an added token's decimals are read on the fork again
      if (tokErr) return J(200, { ok: false, reason: tokErr });
      const r = d.vault.setPolicy(next, b.ownerSignature);
      if (r.ok) d.audit.emitVerdict({ rule: "POLICY_CHANGED", kind: "ALLOW", reason: "policy updated" });
      return J(200, r);
    }
    if (method === "POST" && path === "/api/settings") {
      const b = await readJson(req);
      if (!SETTING_KEYS.includes(b.k)) throw new HttpError(400, "unknown setting");
      const v = String(b.v);
      if (!(DAYS_SETTINGS[b.k] ?? /^[01]$/).test(v)) throw new HttpError(400, "bad value");
      if (b.k === "remote_model" && v === "1" && !cloudInfo()) throw new HttpError(400, "no cloud model is set up: set one up in Privacy and data first");
      // V-043: Tor on needs the stack's Tor egress and a Tor binary (installed now if missing: pinned, checksummed). Not connected yet.
      if (b.k === TOR_SETTING && v === "1") {
        if (!d.tor) throw new HttpError(400, "Tor is not available in this start: start the stack with scripts/dev-stack.ts");
        try { await d.tor.prepare(); } catch (e) { throw new HttpError(400, `Tor could not be installed: ${(e as Error).message.slice(0, 200)}`); }
      }
      // V-045: history lookups through Tor need the egress too; with Tor chosen and missing, lookups are refused (never sent direct)
      if (b.k === HISTORY_TOR_SETTING && v === "1") {
        if (!d.tor?.fetch) throw new HttpError(400, "Tor is not available in this start: start the stack with scripts/dev-stack.ts");
        try { await d.tor.prepare(); } catch (e) { throw new HttpError(400, `Tor could not be installed: ${(e as Error).message.slice(0, 200)}`); }
      }
      d.vault.setSetting(b.k, v);
      // V-043: with QUAYLINE_TOR_CONNECT=app (default) the switch also connects / disconnects Tor (in the background)
      if (b.k === TOR_SETTING && d.tor && torConnectMode() === "app") await d.tor.keep(v === "1").catch(() => {});
      if (DAYS_SETTINGS[b.k]) { d.vault.applyRetention(); if (b.k === "audit_retention_days") d.audit.prune(Number(v)); }
      return J(200, { ok: true });
    }

    // ---- V-049 the wallet account (chat-window token). Switching needs the new account's signature (it is held) and, unless the
    // current owner is the launcher's generated demo key, the current owner's too. Waiting approvals were built for the old account.
    if (method === "GET" && path === "/api/account") {
      const { account, chainId } = d.pipeline.agentInfo();
      const balances: { token: string; amount: string | null }[] = [];
      for (const t of d.vault.policy().tokens) {
        try { balances.push({ token: t.symbol, amount: fromBaseUnits(await d.chain.getBalance(account, t), t.decimals) }); }
        catch { balances.push({ token: t.symbol, amount: null }); }
      }
      const owner = ((d.vault as any).owner?.() ?? null) as string | null;
      const active = d.vault.permissions().filter((p) => !p.revoked && p.expiryTs > now()).length;
      return J(200, {
        account, owner, chainId, balances, network: d.account?.live ? "sepolia" : "fork", ownerGenerated: d.account?.ownerGenerated() ?? false,
        canSwitch: !!d.account, canFund: !!d.account?.fund, forkRpc: d.account?.forkRpc ?? null, pendingApprovals: d.pipeline.pendingApprovals().length, activeStandingOrders: active,
      });
    }
    if (method === "POST" && path === "/api/account/message") {
      if (!d.account) throw new HttpError(404, "switching accounts is not available in this start");
      const b = await readJson(req);
      if (typeof b?.address !== "string" || !validAddressLiteral(b.address)) throw new HttpError(400, "address must be 0x and 40 hex digits");
      const next = lower(b.address);
      const owner = ((d.vault as any).owner?.() ?? null) as string | null;
      const needsOwner = !!owner && owner !== next && !d.account.ownerGenerated();
      return J(200, { claim: d.account.claimMessage(next), ownerChange: needsOwner ? d.account.ownerChangeMessage(next) : null, owner });
    }
    if (method === "POST" && path === "/api/account") {
      if (!d.account) throw new HttpError(404, "switching accounts is not available in this start");
      const b = await readJson(req);
      if (typeof b?.address !== "string" || !validAddressLiteral(b.address)) throw new HttpError(400, "address must be 0x and 40 hex digits");
      if (typeof b.claimSignature !== "string" || (b.ownerSignature !== undefined && typeof b.ownerSignature !== "string")) throw new HttpError(400, "signatures must be hex strings");
      const waiting = d.pipeline.pendingApprovals().length;
      if (waiting) return J(200, { ok: false, reason: `${waiting} cheque${waiting > 1 ? "s are" : " is"} waiting in the approval window for the current account. Sign or void ${waiting > 1 ? "them" : "it"} first.` });
      const r = d.account.switchAccount(b.address, b.claimSignature, b.ownerSignature);
      if (r.ok) d.audit.emitVerdict({ rule: "ACCOUNT_CHANGED", kind: "ALLOW", reason: `account switched to ${shortAddr(lower(b.address))}` });
      return J(200, r);
    }
    if (method === "POST" && path === "/api/account/fund") {
      if (!d.account?.fund) throw new HttpError(400, "test funds exist only on the local fork");
      const { account } = d.pipeline.agentInfo();
      return J(200, { ok: true, ...(await d.account.fund(account)) });
    }

    // ---- V-050 the cloud model (chat-window token). The key goes in, never out: the view has provider, model and host only.
    if (method === "GET" && path === "/api/cloud") return J(200, { cloud: cloudView(), canSetUp: !!d.cloudModel && d.cloudModel.source() !== "env" });
    if (method === "POST" && path === "/api/cloud") {
      if (!d.cloudModel) throw new HttpError(404, "setting up a cloud model is not available in this start");
      const b = await readJson(req);
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "body must be { setup, test }");
      const r = await d.cloudModel.set(b.setup, b.test !== false);
      if (r.ok) d.audit.emitVerdict({ rule: "CLOUD_MODEL_SET", kind: "ALLOW", reason: `cloud model set up: ${cloudInfo()?.provider} ${cloudInfo()?.model}` });
      return J(200, { ...r, cloud: cloudView() });
    }
    if (method === "DELETE" && path === "/api/cloud") {
      if (!d.cloudModel) throw new HttpError(404, "setting up a cloud model is not available in this start");
      const r = d.cloudModel.clear();
      if (r.ok) d.audit.emitVerdict({ rule: "CLOUD_MODEL_REMOVED", kind: "ALLOW", reason: "cloud model removed; model set back to Local" });
      return J(200, r);
    }

    // ---- V-042 budgets with their current usage (user channel; the agent has its own handle-only view at /api/agent/budgets)
    if (method === "GET" && path === "/api/budgets") return J(200, { budgets: d.pipeline.agentBudgets() });
    // ---- semantic layer, USER channel (window token): expense records. An agent can never reach these.
    if (method === "POST" && path === "/api/expenses") {
      const b = await readJson(req);
      const tok = d.vault.policy().tokens.find((t) => t.symbol === b.token);
      if (!tok) throw new HttpError(400, "token must be on the allowlist");
      if (typeof b.amount !== "string" || !/^[0-9]{1,12}(\.[0-9]{1,18})?$/.test(b.amount) || !/[1-9]/.test(b.amount) || (b.amount.split(".")[1]?.length ?? 0) > tok.decimals) throw new HttpError(400, "amount must be a positive decimal within the token's precision");
      if (typeof b.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.day) || Number.isNaN(Date.parse(b.day))) throw new HttpError(400, "day must be YYYY-MM-DD");
      const cat = b.category == null ? null : typeof b.category === "string" && /^[a-z0-9 _-]{1,30}$/i.test(b.category) ? b.category : undefined;
      if (cat === undefined) throw new HttpError(400, "category: 1-30 letters, digits, space, - or _");
      if (b.contact != null && !(typeof b.contact === "string" && d.vault.contacts().some((c) => c.id === b.contact))) throw new HttpError(400, "unknown contact");
      const note = b.note == null ? null : typeof b.note === "string" && b.note.length <= 140 && !/[\u0000-\u001f\u007f]/.test(b.note) ? b.note : undefined;
      if (note === undefined) throw new HttpError(400, "note: at most 140 characters, no control characters");
      return J(200, { id: d.vault.addExpense({ day: b.day, token: tok.address, amount: toBaseUnits(b.amount, tok.decimals), category: cat, contactId: b.contact ?? null, note }) });
    }
    // ---- memos (local only; never sent anywhere except the local planner as context)
    if (method === "GET" && path === "/api/memos") return J(200, d.vault.memos(200));
    if (method === "DELETE" && path === "/api/memos") return J(200, { ok: true, deleted: d.vault.deleteMemos() });
    if ((m = path.match(/^\/api\/memos\/([1-9]\d{0,15})$/)) && method === "DELETE") return J(200, { ok: true, deleted: d.vault.deleteMemos(Number(m[1])) });

    // ---- contacts
    if (method === "GET" && path === "/api/contacts") return J(200, d.vault.contacts());
    if (method === "POST" && path === "/api/contacts") {
      const b = await readJson(req);
      const label = typeof b.label === "string" ? b.label.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
      if (!label || label.length > 40) throw new HttpError(400, "label required (max 40 chars)");
      if ((b.address == null) === (b.ensName == null)) throw new HttpError(400, "exactly one of address / ensName");
      let address: string; let ensName: string | undefined;
      if (b.address != null) {
        if (typeof b.address !== "string" || !validAddressLiteral(b.address)) throw new HttpError(400, "invalid address (or bad EIP-55 checksum)");
        address = lower(b.address);
      } else {
        if (typeof b.ensName !== "string" || !/^([a-z0-9-]+\.)+eth$/i.test(b.ensName)) throw new HttpError(400, "invalid ENS name");
        const a = await d.chain.resolveEnsVerified(b.ensName.toLowerCase());
        if (!a) throw new HttpError(400, "ENS name did not verify (forward and reverse must match)");
        address = lower(a); ensName = b.ensName.toLowerCase();
      }
      const existing = new Set(d.vault.contacts().map((c) => c.id));
      let id = contactId(label); while (existing.has(id)) id = contactId(label, randomBytes(2).toString("hex"));
      const c = d.vault.addContact({ id, label, address: address as any, prov: "ADDRESS_BOOK", ...(ensName ? { ensName } : {}), confirmed: true });
      return J(200, c);
    }
    if ((m = path.match(/^\/api\/contacts\/(contact:[a-z0-9_-]{1,32})$/)) && method === "DELETE") {
      // V-042: removing a budget member would loosen the budget without the owner's signature; take it out of the budget first.
      const inBudget = (d.vault.policy().budgets ?? []).find((b) => budgetMembers(b).includes(m![1]!));
      if (inBudget) return J(409, { ok: false, reason: `this contact counts toward the budget "${inBudget.label ?? inBudget.id}"; remove it from that budget first (Limits)` });
      d.vault.removeContact(m[1]!); return J(200, { ok: true });
    }

    // ---- permissions
    if (method === "GET" && path === "/api/permissions") {
      const t = now();
      return J(200, d.vault.permissions().map((p) => {
        const k = p.periodSeconds > 0 && t >= p.startTs ? Math.floor((t - p.startTs) / p.periodSeconds) : 0;
        const periodStart = p.startTs + k * p.periodSeconds;
        return { ...p, spentThisPeriod: d.vault.spentSince(p.token, periodStart, p.payee).toString() };
      }));
    }
    if (method === "POST" && path === "/api/permissions/grant") {
      const b = await readJson(req);
      return J(200, await d.pipeline.grantConfirmed({ approvalId: b.approvalId, permissionsContext: b.permissionsContext, delegationManager: b.delegationManager, grants: b.grants }));
    }
    // ---- scheduled payments (V-031). The USER creates / deletes them in the approval window (approval token + Origin, like redeem); the
    // chat window may only list them. There is no /api/agent route for schedules: an agent cannot create, change or trigger one.
    if (method === "GET" && path === "/api/schedules") return J(200, d.pipeline.schedules());
    if (method === "POST" && path === "/api/schedules") {
      const b = await readJson(req);
      const every = b.intervalSeconds !== undefined ? b.intervalSeconds : typeof b.everyDays === "number" ? b.everyDays * 86400 : undefined;
      const r = d.pipeline.createSchedule({ permission: b.permission, amount: b.amount, intervalSeconds: every, startsAt: b.startsAt });
      if (!r.ok) throw new HttpError(400, r.reason);
      return J(200, { ok: true, id: r.schedule.id });
    }
    if ((m = path.match(/^\/api\/schedules\/(sched:[a-z0-9_-]{1,40})\/delete$/)) && method === "POST") {
      if (!d.pipeline.deleteSchedule(m[1]!)) throw new HttpError(404, "no such schedule");
      return J(200, { ok: true });
    }
    if ((m = path.match(/^\/api\/permissions\/([a-z0-9:_-]{1,60})\/redeem$/)) && method === "POST") {
      const b = await readJson(req);
      if (typeof b.amount !== "string" || !/^[0-9]{1,12}(\.[0-9]{1,18})?$/.test(b.amount)) throw new HttpError(400, "amount required (decimal string)");
      return J(200, await d.pipeline.redeemPermission(decodeURIComponent(m[1]!), b.amount));
    }
    if ((m = path.match(/^\/api\/permissions\/([a-z0-9:_-]{1,60})\/revoke$/)) && method === "POST") {
      const r = await d.pipeline.revokePermission(decodeURIComponent(m[1]!));
      return J(200, r.ok ? { ok: true, tx: r.tx, approval: r.approval } : { ok: false, reason: r.reason });
    }
    if (method === "GET" && path === "/api/audit") {
      const lim = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
      return J(200, d.audit.read(lim));
    }
    if (method === "POST" && path === "/api/delete-all") {
      const b = await readJson(req);
      if (b.confirm !== "DELETE") throw new HttpError(400, 'confirm must be "DELETE"');
      d.vault.deleteAll(); d.audit.deleteAll(); d.pipeline.clearAll(); d.history?.clear(); d.cloudModel?.forget();
      return J(200, { ok: true });
    }
    throw new HttpError(404, "not found");
  }
  return server;
}

function stripBook(p: any): PolicyDoc {
  if (!p || typeof p !== "object") throw new HttpError(400, "policy required");
  const { book: _b, ...rest } = p;
  return rest as PolicyDoc;
}

export function listen(server: Server, port = 5170): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as any).port));
  });
}

/** /api/agent/semantic/*: expense queries (records + exact total) and the exact calculation checker. */
function agentSemantic(d: ServerDeps, method: string, path: string, b: any): unknown {
  const sem = d.pipeline.semantic;
  const bad = (m: string) => { throw new HttpError(400, m); };
  const out = (r: { ok: true } | { ok: false; code: string; reason: string }) => {
    if (r.ok) { const { ok: _ok, ...rest } = r as Record<string, unknown>; return { status: "ok", ...rest }; }
    return { status: "refused", code: r.code };
  };
  const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : bad("string required"));
  if (method !== "POST") throw new HttpError(404, "not found");
  switch (path) {
    case "/api/agent/semantic/expenses/query": {
      const cat = b.category == null ? undefined : (str(b.category, 30) as string);
      const contact = b.contact == null ? undefined : (str(b.contact, 40) as string);
      if (contact !== undefined && !d.vault.contacts().some((c) => c.id === contact)) return { status: "refused", code: "UNKNOWN_CONTACT" };
      return out(sem.queryExpenses({ from: str(b.from, 10) as string, to: str(b.to, 10) as string, token: str(b.token, 10) as string, ...(cat ? { category: cat } : {}), ...(contact ? { contactId: contact } : {}) }));
    }
    case "/api/agent/semantic/verify": {
      const token = b.token == null ? undefined : (str(b.token, 10) as string);
      const claimed = b.claimed == null ? undefined : (str(b.claimed, 40) as string);
      return out(sem.verify(str(b.expr, 300) as string, { ...(token ? { token } : {}), ...(claimed ? { claimed } : {}) }));
    }
    default: throw new HttpError(404, "not found");
  }
}
