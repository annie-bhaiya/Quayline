// The only way out of the MCP server: a loopback HTTP client with a CLOSED route table onto /api/agent/*.
// - no route approves, rejects, marks signed, grants, redeems, revokes, or edits policy/contacts/settings (a revoke_permission
//   PROPOSAL goes through /api/agent/intent like any proposal; V-033: there is no spend route, schedules ride along a grant proposal);
// - it never sends an Origin header or a window token (the orchestrator refuses /api/agent/* WITH an Origin, and every other
//   route without a window token, which this process never has: DECISIONS V-014), so it cannot approve even by mistake;
// - redirects are refused; the base URL must be http on 127.0.0.1 / localhost.
import type { OpName, OrchestratorCall } from "./skill.ts";
import { DOC_HANDLE_RE } from "../../shared/src/docHandle.ts";

export const DEFAULT_ORCH_URL = "http://127.0.0.1:5170";
const AGENT_PREFIX = "/api/agent/";

export class OrchestratorUnavailable extends Error {}
export interface OrchResponse { status: number; body: unknown }
export interface OrchestratorClient { call(c: OrchestratorCall): Promise<OrchResponse>; readonly base: string }

interface Route { method: "GET" | "POST"; path(c: any): string; body?(c: any): unknown; check(c: any): boolean; timeoutMs: number }
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DAYS = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^[0-9]{1,12}(\.[0-9]{1,18})?$/;
const DOC = DOC_HANDLE_RE;
const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;

export const ROUTES: Readonly<Record<OpName, Route>> = Object.freeze({
  status: { method: "GET", path: () => "/api/agent/status", check: () => true, timeoutMs: 10_000 },
  balances: { method: "GET", path: () => "/api/agent/balances", check: () => true, timeoutMs: 15_000 },
  limits: { method: "GET", path: () => "/api/agent/limits", check: () => true, timeoutMs: 10_000 },
  budgets: { method: "GET", path: () => "/api/agent/budgets", check: () => true, timeoutMs: 10_000 },
  contacts: { method: "GET", path: () => "/api/agent/contacts", check: () => true, timeoutMs: 10_000 },
  resolveContact: { method: "POST", path: () => "/api/agent/contacts/resolve", body: (c) => ({ name: c.name }), check: (c) => str(c.name, 40), timeoutMs: 10_000 },
  approvalStatus: { method: "GET", path: (c) => `/api/agent/approvals/${c.approvalId}`, check: (c) => typeof c.approvalId === "string" && HEX32.test(c.approvalId), timeoutMs: 10_000 },
  activity: { method: "GET", path: (c) => `/api/agent/activity?limit=${c.limit}`, check: (c) => Number.isInteger(c.limit) && c.limit >= 1 && c.limit <= 50, timeoutMs: 10_000 },
  semanticQuery: {
    method: "POST", path: () => "/api/agent/semantic/expenses/query", timeoutMs: 10_000,
    body: (c) => ({ from: c.from, to: c.to, token: c.token, ...(c.category !== undefined ? { category: c.category } : {}), ...(c.contact !== undefined ? { contact: c.contact } : {}) }),
    check: (c) => DAYS.test(c.from) && DAYS.test(c.to) && (c.token === "ETH" || c.token === "USDC") && (c.category === undefined || str(c.category, 30)) && (c.contact === undefined || str(c.contact, 40)),
  },
  semanticVerify: {
    method: "POST", path: () => "/api/agent/semantic/verify", timeoutMs: 10_000,
    body: (c) => ({ expr: c.expr, ...(c.token !== undefined ? { token: c.token } : {}), ...(c.claimed !== undefined ? { claimed: c.claimed } : {}) }),
    check: (c) => str(c.expr, 300) && (c.token === undefined || c.token === "ETH" || c.token === "USDC") && (c.claimed === undefined || (typeof c.claimed === "string" && AMOUNT.test(c.claimed))),
  },
  permissions: { method: "GET", path: () => "/api/agent/permissions", check: () => true, timeoutMs: 10_000 },
  // V-045 history. Wallet history and NFTs ask Blockscout (maybe through Tor, which may have to connect first): long timeouts.
  ledgerHistory: { method: "GET", path: (c) => `/api/agent/history/payments?limit=${c.limit}`, check: (c) => Number.isInteger(c.limit) && c.limit >= 1 && c.limit <= 20, timeoutMs: 10_000 },
  walletHistory: {
    method: "GET", timeoutMs: 240_000,
    path: (c) => `/api/agent/history/wallet?limit=${c.limit}${c.from !== undefined ? `&from=${c.from}` : ""}${c.to !== undefined ? `&to=${c.to}` : ""}`,
    check: (c) => Number.isInteger(c.limit) && c.limit >= 1 && c.limit <= 20 && (c.from === undefined || DAYS.test(c.from)) && (c.to === undefined || DAYS.test(c.to)),
  },
  nfts: { method: "GET", path: () => "/api/agent/nfts", check: () => true, timeoutMs: 240_000 },
  // V-018 document intake. The body of a document proposal is exactly { document, amount?, token?, memo? }: never a recipient.
  createDocument: { method: "POST", path: () => "/api/agent/documents", body: () => ({}), check: () => true, timeoutMs: 10_000 },
  documentStatus: { method: "GET", path: (c) => `/api/agent/documents/${encodeURIComponent(c.document)}`, check: (c) => typeof c.document === "string" && DOC.test(c.document), timeoutMs: 10_000 },
  submitDocument: {
    method: "POST", path: () => "/api/agent/documents/propose", timeoutMs: 60_000,
    body: (c) => ({ document: c.document, ...(c.amount !== undefined ? { amount: c.amount } : {}), ...(c.token !== undefined ? { token: c.token } : {}), ...(c.memo !== undefined ? { memo: c.memo } : {}) }),
    check: (c) => typeof c.document === "string" && DOC.test(c.document) && (c.amount === undefined || (typeof c.amount === "string" && AMOUNT.test(c.amount)))
      && (c.token === undefined || c.token === "ETH" || c.token === "USDC") && (c.memo === undefined || str(c.memo, 140)),
  },
  submitIntent: {
    method: "POST", path: () => "/api/agent/intent", timeoutMs: 60_000,
    body: (c) => ({ intent: c.intent, ...(c.claimedName !== undefined ? { claimedName: c.claimedName } : {}), ...(c.percentOfBalance !== undefined ? { percentOfBalance: c.percentOfBalance } : {}),
      ...(c.schedule !== undefined ? { schedule: { amount: c.schedule.amount, every_days: c.schedule.every_days, ...(c.schedule.starts_in_hours !== undefined ? { starts_in_hours: c.schedule.starts_in_hours } : {}) } } : {}), skill: c.skill }),
    check: (c) => !!c.intent && typeof c.intent === "object" && !Array.isArray(c.intent) && typeof c.skill === "string" && (c.claimedName === undefined || str(c.claimedName, 40))
      && (c.percentOfBalance === undefined || (typeof c.percentOfBalance === "string" && /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,6})?$/.test(c.percentOfBalance)))
      && (c.schedule === undefined || (!!c.schedule && typeof c.schedule === "object" && typeof c.schedule.amount === "string" && AMOUNT.test(c.schedule.amount)
        && Number.isInteger(c.schedule.every_days) && (c.schedule.starts_in_hours === undefined || Number.isInteger(c.schedule.starts_in_hours)))),
  },
});

export function assertLoopback(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error(`orchestrator URL is not a URL: ${url}`); }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(u.hostname) || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash)
    throw new Error("orchestrator URL must be http://127.0.0.1:<port> or http://localhost:<port> (loopback only)");
  return `http://${u.host}`;
}

export function createOrchestratorClient(baseUrl: string = DEFAULT_ORCH_URL, fetchImpl: typeof fetch = (...a) => fetch(...a)): OrchestratorClient {
  const base = assertLoopback(baseUrl);
  return {
    base,
    async call(c: OrchestratorCall): Promise<OrchResponse> {
      const r: Route | undefined = Object.prototype.hasOwnProperty.call(ROUTES, c?.op) ? ROUTES[c.op] : undefined;
      if (!r) throw new Error(`unknown orchestrator operation`);
      if (!r.check(c)) throw new Error(`malformed ${c.op} call`);
      const path = r.path(c);
      if (!path.startsWith(AGENT_PREFIX) || /\/(approve|reject|signed|grant|redeem|revoke)(\/|$|\?)/.test(path)) throw new Error("route outside the agent surface");
      const body = r.body?.(c);
      let res: Response;
      try {
        // Headers are built here and nowhere else: content-type only. Never an Origin.
        res = await fetchImpl(base + path, {
          method: r.method, redirect: "error", signal: AbortSignal.timeout(r.timeoutMs),
          headers: body !== undefined ? { "content-type": "application/json" } : {},
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e) { throw new OrchestratorUnavailable((e as Error).message); }
      const text = await res.text();
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: res.status, body: json };
    },
  };
}
