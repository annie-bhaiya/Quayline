// The orchestrator client is the MCP server's only way out: loopback only, closed route table, never an Origin header.
import { describe, expect, it } from "vitest";
import { ROUTES, assertLoopback, createOrchestratorClient } from "../src/orchestrator.ts";
import type { OrchestratorCall } from "../src/skill.ts";

const ID = "0x" + "ab".repeat(32);
const INTENT = { action: "transfer", to: "contact:alice", amount: "1", token: "ETH", memo: null, question: null, period_days: null, duration_days: null } as const;
const SAMPLE: OrchestratorCall[] = [
  { op: "status" }, { op: "balances" }, { op: "limits" }, { op: "contacts" }, { op: "resolveContact", name: "Alice" },
  { op: "approvalStatus", approvalId: ID }, { op: "activity", limit: 5 }, { op: "submitIntent", intent: INTENT, skill: "propose_transfer" },
  { op: "permissions" },
  { op: "submitIntent", intent: { ...INTENT, action: "grant_allowance", period_days: 1, duration_days: 30 } as any, skill: "propose_permission", schedule: { amount: "2", every_days: 1 } },
  { op: "budgets" }, { op: "semanticQuery", from: "2026-12-01", to: "2026-12-31", token: "USDC", category: "groceries", contact: "contact:bob" },
  { op: "semanticVerify", expr: "mul(41,0.5)", token: "USDC", claimed: "20.5" },
  { op: "createDocument" }, { op: "documentStatus", document: "doc:" + "a".repeat(26) }, { op: "submitDocument", document: "doc:" + "a".repeat(26), amount: "5", token: "USDC" },
];

function recorder() {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: any, init: any) => { seen.push({ url: String(url), init }); return new Response("{}", { status: 200 }); }) as typeof fetch;
  return { seen, client: createOrchestratorClient("http://127.0.0.1:5170", f) };
}

describe("orchestrator client", () => {
  it("only loopback http base URLs", () => {
    expect(assertLoopback("http://127.0.0.1:5170")).toBe("http://127.0.0.1:5170");
    expect(assertLoopback("http://localhost:5170/")).toBe("http://localhost:5170");
    for (const u of ["https://127.0.0.1:5170", "http://10.0.0.1:5170", "http://evil.example", "http://127.0.0.1.evil.example:5170", "http://user:pw@127.0.0.1:5170", "http://127.0.0.1:5170/api", "nope"])
      expect(() => assertLoopback(u), u).toThrow();
  });
  it("every route is under /api/agent/ and none approves, rejects, signs, grants, redeems or revokes", () => {
    const { client } = recorder();
    expect(client.base).toBe("http://127.0.0.1:5170");
    for (const c of SAMPLE) {
      const p = ROUTES[c.op].path(c);
      expect(p.startsWith("/api/agent/"), p).toBe(true);
      expect(p).not.toMatch(/approve|reject|signed|grant|redeem|revoke|policy|settings|delete/);
    }
    // semantic layer: the checker takes an expression and an optional claimed result; no route accepts a handle or creates a payment
    expect(ROUTES.semanticVerify.body!({ op: "semanticVerify", expr: "mul(41,0.5)", claimed: "20.5", token: "USDC" })).toEqual({ expr: "mul(41,0.5)", token: "USDC", claimed: "20.5" });
    expect(ROUTES.semanticVerify.body!({ op: "semanticVerify", expr: "add(1,1)" })).toEqual({ expr: "add(1,1)" });
    expect(Object.keys(ROUTES).sort()).toEqual(["activity", "approvalStatus", "balances", "budgets", "contacts", "createDocument", "documentStatus", "ledgerHistory", "limits", "nfts", "permissions", "resolveContact", "semanticQuery", "semanticVerify", "status", "submitDocument", "submitIntent", "walletHistory"]);
    // V-018: a document proposal carries the handle (+ amount / token / memo) ONLY, never a recipient
    const sd = { op: "submitDocument", document: "doc:" + "a".repeat(26), amount: "5", token: "USDC" } as const;
    expect(ROUTES.submitDocument.body!(sd)).toEqual({ document: sd.document, amount: "5", token: "USDC" });
    expect(ROUTES.documentStatus.path({ op: "documentStatus", document: sd.document })).toBe(`/api/agent/documents/doc%3A${"a".repeat(26)}`);
    // V-033: there is no spend route; a schedule rides along a grant proposal, with exactly its three terms (nothing else is forwarded)
    expect(Object.keys(ROUTES).some((k) => /spend|redeem|pay/i.test(k))).toBe(false);
    const si = { op: "submitIntent", intent: INTENT, skill: "propose_permission", schedule: { amount: "2", every_days: 1, starts_in_hours: 0, to: "0x" + "11".repeat(20) } } as any;
    expect(ROUTES.submitIntent.body!(si)).toEqual({ intent: INTENT, skill: "propose_permission", schedule: { amount: "2", every_days: 1, starts_in_hours: 0 } });
    expect(ROUTES.submitIntent.body!({ op: "submitIntent", intent: INTENT, skill: "propose_transfer" })).toEqual({ intent: INTENT, skill: "propose_transfer" });
  });
  it("never sends an Origin header (or any header but content-type) and refuses redirects", async () => {
    const { seen, client } = recorder();
    for (const c of SAMPLE) await client.call(c);
    expect(seen).toHaveLength(SAMPLE.length);
    for (const s of seen) {
      const h = new Headers(s.init.headers);
      expect(h.has("origin")).toBe(false);
      expect([...h.keys()].every((k) => k === "content-type")).toBe(true);
      expect(s.init.redirect).toBe("error");
    }
  });
  it("malformed or unknown operations are refused before any request", async () => {
    const { seen, client } = recorder();
    const bad: any[] = [
      { op: "approve", approvalId: ID }, { op: "approvalStatus", approvalId: `${ID}/approve` }, { op: "approvalStatus", approvalId: "../approvals/x" },
      { op: "activity", limit: 0 }, { op: "activity", limit: "5;" }, { op: "resolveContact", name: "" }, { op: "resolveContact", name: "x".repeat(41) },
      { op: "submitIntent", intent: null, skill: "x" }, 
      { op: "semanticVerify", expr: "" }, { op: "semanticVerify", expr: "add(1,1)", claimed: "-5" }, { op: "semanticVerify", expr: "add(1,1)", token: "DOGE" }, { op: "semanticVerify", expr: "x".repeat(301) },
      { op: "semanticQuery", from: "last month", to: "today", token: "USDC" }, { op: "semanticQuery", from: "2026-12-01", to: "2026-12-31", token: "DOGE" }, 
      { op: "toString" }, { op: "__proto__" }, null,
      { op: "spendPermission", permission: "perm:x", amount: "1" }, { op: "redeem", permission: "perm:x", amount: "1" },
      { op: "submitIntent", intent: INTENT, skill: "propose_permission", schedule: { amount: "1e3", every_days: 1 } },
      { op: "submitIntent", intent: INTENT, skill: "propose_permission", schedule: { amount: "1", every_days: "1" } },
      { op: "submitIntent", intent: INTENT, skill: "propose_permission", schedule: "daily" },
      { op: "documentStatus", document: "doc:../../approvals" }, { op: "documentStatus", document: "doc:" + "A".repeat(26) },
      { op: "submitDocument", document: "doc:x" }, { op: "submitDocument", document: "doc:" + "a".repeat(26), amount: "1e3" }, { op: "submitDocument", document: "doc:" + "a".repeat(26), token: "usdc" },
      { op: "submitDocument", document: "doc:" + "a".repeat(26), memo: "x".repeat(141) },
    ];
    for (const c of bad) await expect(client.call(c), JSON.stringify(c)).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});

describe("the MCP package never touches the window tokens (DECISIONS V-014)", () => {
  it("no source file or skill reads QUAYLINE_HOME, the token files, the token module or the token header", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|json)$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p); } };
    walk(join(root, "src")); walk(join(root, "skills"));
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/QUAYLINE_HOME|alHome|windowAuth|approval\.token|chat\.token|x-quayline-token|readWindowTokens/);
  });
});
