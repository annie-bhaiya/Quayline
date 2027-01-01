// Semantic layer through the REAL MCP server and the REAL orchestrator (fakes for kernel/simulator/chain/vault):
// "Send half of last month's groceries to Alice". The agent reads the records and the exact total; its arithmetic is CHECKED by
// verify_calculation, never trusted. Amounts are not secret from the agent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadSkills } from "../src/loader.ts";
import { createOrchestratorClient } from "../src/orchestrator.ts";
import { createMcpServer } from "../src/server.ts";
import { USDC } from "../../orchestrator/test/fakes.ts";
import { startFakeStack, typedFor, type FakeStack } from "./fakeStack.ts";

let S: FakeStack; let client: Client;
// explicit dates, the way the agent must send them (the wallet has no natural-language date parsing): the previous calendar month
const now = new Date(); const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
const pad = (n: number) => String(n).padStart(2, "0");
const FROM = `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-01`;
const TO = `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-${pad(new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth() + 1, 0)).getUTCDate())}`;
const seen: string[] = [];   // every tool result the agent ever received
const approvalUrl = (id: string) => `http://127.0.0.1:5174/#${id}`;

beforeAll(async () => {
  S = await startFakeStack();
  const server = createMcpServer({ skills: await loadSkills(), orch: createOrchestratorClient(S.url), approvalUrl });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test-client", version: "0" });
  await client.connect(b);
});
afterAll(async () => { await client?.close(); await S?.stop(); });

const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  seen.push(JSON.stringify(r));
  return { isError: !!r.isError, body: r.structuredContent as any };
};
const userCall = async (path: string, body: unknown) => {
  const r = await fetch(S.url + path, { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173", "x-quayline-token": S.tokens.chat }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

describe("expense lookup -> calculation checker -> propose, through the real MCP server", () => {
  let approvalId: string;
  it("the USER records expenses (window token, chat origin); an agent has no tool for this", async () => {
    for (const [d, amount, category] of [[FROM, "12.34", "groceries"], [FROM, "20.01", "groceries"], [TO, "8.65", "groceries"], [FROM, "99", "rent"]] as const) {
      const r = await userCall("/api/expenses", { day: d, token: "USDC", amount, category });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
  });
  it("query_expenses returns the real records and the exact total; no records -> count 0", async () => {
    const q = await tool("query_expenses", { from: FROM, to: TO, token: "USDC", category: "groceries" });
    expect(q.body).toMatchObject({ count: 3, total: "41", token: "USDC", range: { start: FROM, end: TO }, truncated: false });
    expect(q.body.expenses.map((e: any) => e.amount).sort()).toEqual(["12.34", "20.01", "8.65"]);
    expect((await tool("query_expenses", { from: FROM, to: TO, token: "USDC", category: "pets" })).body).toMatchObject({ count: 0, total: "0", expenses: [] });
    expect((await tool("query_expenses", { from: FROM, to: TO, token: "USDC", contact: "contact:nobody" })).body).toMatchObject({ code: "UNKNOWN_CONTACT" });
    expect((await tool("query_expenses", { from: TO, to: FROM, token: "USDC" })).body).toMatchObject({ code: "DATE_RANGE_INVALID" });
    expect((await tool("query_expenses", { from: "last month", to: "today", token: "USDC" })).isError).toBe(true);   // schema: dates only
  });
  it("verify_calculation: exact result, and a wrong claim is caught", async () => {
    expect((await tool("verify_calculation", { expression: "mul(41,0.5)", claimed: "20.5", token: "USDC" })).body).toMatchObject({ result: "20.5", exact: true, matches: true, token: "USDC" });
    const wrong = await tool("verify_calculation", { expression: "mul(41,0.5)", claimed: "21", token: "USDC" });
    expect(wrong.body).toMatchObject({ result: "20.5", matches: false, difference: "0.5" });
    expect(wrong.body.hint).toMatch(/WRONG/);
    expect((await tool("verify_calculation", { expression: "div(10,3)", token: "USDC" })).body).toMatchObject({ result: "3.333333", exact: false });
    expect((await tool("verify_calculation", { expression: "add(1,1)" })).body).not.toHaveProperty("matches");
    expect((await tool("verify_calculation", { expression: "add(1)" })).body).toMatchObject({ code: "EXPR_INVALID" });
    expect((await tool("verify_calculation", { expression: "div(1,0)" })).body).toMatchObject({ code: "EXPR_INVALID" });
    expect((await tool("verify_calculation", { expression: "1+1" })).isError).toBe(true);   // schema: no operators
    expect((await tool("verify_calculation", { expression: "process.exit(1)" })).isError).toBe(true);   // schema: no letters outside the function names
    expect((await tool("verify_calculation", { expression: "add(1,1)", claimed: "-3" })).isError).toBe(true);   // schema: plain non-negative decimal
  });
  it("verify_calculation (V-048): comparisons and if(...) use the same exact grammar; refs are not variables here", async () => {
    expect((await tool("verify_calculation", { expression: "gt(add(0.1,0.2),0.3)" })).body).toMatchObject({ result: "false", exact: true });
    expect((await tool("verify_calculation", { expression: "if(gt(62.5,50),5,10)", token: "USDC" })).body).toMatchObject({ result: "5", exact: true, token: "USDC" });
    expect((await tool("verify_calculation", { expression: "round_down_to(div(10,3),2)" })).body).toMatchObject({ result: "3.33", exact: true });
    expect((await tool("verify_calculation", { expression: "gt(2,1)", claimed: "1" })).body).toMatchObject({ code: "CLAIM_INVALID" });
    expect((await tool("verify_calculation", { expression: "sub(t1,10)" })).body).toMatchObject({ code: "EXPR_INVALID" });
  });
  it("propose_transfer takes the amount (a checked figure is just an amount): the user sees it at approval, the kernel decides as for any amount", async () => {
    const p = await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "20.5" });
    expect(p.body).toMatchObject({ status: "waiting_for_user", verdict: "ALLOW" });
    approvalId = p.body.approvalId;
    const view = await (await fetch(`${S.url}/api/approvals/${approvalId}`, { headers: { origin: "http://127.0.0.1:5174", "x-quayline-token": S.tokens.approval } })).json();
    expect(view.decoded).toMatchObject({ amount: "20.5", token: "USDC", toLabel: "Alice" });
    expect(typedFor(view)).toBe("20.5");   // V-039: the user types the amount of anything an agent proposed
  });
  it("the amount is required; a handle is not an amount (the old amount_ref no longer exists)", async () => {
    expect((await tool("propose_transfer", { contact: "contact:alice", token: "USDC" })).isError).toBe(true);
    expect((await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "5", amount_ref: "$AMT_1" })).isError).toBe(true);
    expect((await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "$AMT_1" })).isError).toBe(true);
  });
  it("the agent really does see the amounts (they are public on chain anyway)", () => {
    const all = seen.join("\n");
    for (const v of ["12.34", "20.01", "8.65", "41", "20.5"]) expect(all, v).toContain(v);
  });
});

describe("user channel guards", () => {
  it("the expense route needs the window token + a browser origin; /api/agent/* offers no way to write expenses", async () => {
    const noToken = await fetch(S.url + "/api/expenses", { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" }, body: JSON.stringify({ day: "2026-01-01", token: "USDC", amount: "1" }) });
    expect(noToken.status).toBe(401);
    const viaAgent = await fetch(S.url + "/api/agent/semantic/expenses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ day: "2026-01-01", token: "USDC", amount: "1" }) });
    expect(viaAgent.status).toBe(404);
  });
  it("expense input is validated (token allowlist, precision, positive amount, date, contact)", async () => {
    for (const bad of [{ token: "DOGE", amount: "1" }, { token: "USDC", amount: "0" }, { token: "USDC", amount: "1.1234567" }, { token: "USDC", amount: "-1" }, { token: "USDC", amount: "1", day: "yesterday" }, { token: "USDC", amount: "1", contact: "contact:ghost" }, { token: "USDC", amount: "1", category: "<script>" }])
      expect((await userCall("/api/expenses", { day: "2026-01-01", ...bad })).status, JSON.stringify(bad)).toBe(400);
    expect(USDC.decimals).toBe(6);
  });
});

describe("get_budgets + budget-aware proposals (policy.budgets -> kernel)", () => {
  it("shows limit/used/remaining per payee without addresses; a payment over the remainder is CONFIRM, not blocked", async () => {
    S.pipeline.clearAll();   // proposals made by the tests above are still pending and would count as spent
    S.vault.pol = { ...S.vault.pol, budgets: [{ id: "alice-food", contact: "contact:alice", token: USDC.address, amount: "30000000", periodDays: 30, label: "food" }] };
    S.vault.recordSpend({ token: USDC.address, amount: "10000000", to: S.addresses.alice as any, mode: "A", approvalId: "0x" + "cd".repeat(32), ts: Math.floor(Date.now() / 1000) - 3600 });
    const b = await tool("get_budgets");
    expect(b.body.budgets).toEqual([{ label: "food", category: "alice", members: [{ contact: "contact:alice", payee: "Alice" }], token: "USDC", window: { kind: "rolling", periodDays: 30 }, limit: "30", used: "10", remaining: "20", blocksOver: false, active: true }]);
    expect(JSON.stringify(b.body)).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect((await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "20" })).body).toMatchObject({ verdict: "ALLOW" });
    expect((await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "20.01" })).body).toMatchObject({ status: "waiting_for_user", verdict: "CONFIRM" });
    const pending = S.pipeline.pendingApprovals().filter((a) => a.verdict.rule === "BUDGET_EXCEEDED");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.confirm.type).toBe("amount");
    S.vault.pol = { ...S.vault.pol, budgets: [] };
    expect((await tool("get_budgets")).body.budgets).toEqual([]);
  });
  it("V-042: a hard category budget is refused over the limit (BUDGET_HARD_EXCEEDED) with a hint; the view shows the window and members", async () => {
    S.pipeline.clearAll();
    S.vault.pol = { ...S.vault.pol, budgets: [{ id: "groceries", category: "groceries", contacts: ["contact:alice"], token: USDC.address, amount: "5000000", start: "2020-01-01", end: "2099-12-31", hard: true, label: "Groceries" }] };
    const b = await tool("get_budgets");
    expect(b.body.budgets[0]).toMatchObject({ category: "groceries", window: { kind: "fixed", start: "2020-01-01", end: "2099-12-31", state: "active" }, blocksOver: true, active: true });
    const r = await tool("propose_transfer", { contact: "contact:alice", token: "USDC", amount: "5.01" });
    expect(JSON.stringify(r.body)).toMatch(/BUDGET_HARD_EXCEEDED|block payments over it/);
    S.vault.pol = { ...S.vault.pol, budgets: [] };
  });
});
