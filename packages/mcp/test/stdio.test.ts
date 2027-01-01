// The real entry point (src/main.ts) as a child process over stdio, as an MCP client launches it.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeStack, type FakeStack } from "./fakeStack.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
let S: FakeStack; let client: Client; let stderr = "";

beforeAll(async () => {
  S = await startFakeStack();
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", MAIN], cwd: ROOT, stderr: "pipe",
    env: { ...getDefaultEnvironment(), QUAYLINE_ORCH_URL: S.url, QUAYLINE_APPROVAL_PORT: "5184" },
  });
  transport.stderr?.on("data", (d) => { stderr += String(d); });
  client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport);
}, 30_000);
afterAll(async () => { await client?.close(); await S?.stop(); });

describe("stdio entry point", () => {
  it("lists the tools and proposes through the orchestrator; logs only to stderr", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("propose_transfer");
    const r: any = await client.callTool({ name: "propose_transfer", arguments: { amount: "3", token: "USDC", contact: "contact:alice" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "waiting_for_user", verdict: "ALLOW" });
    expect(r.structuredContent.approvalUrl).toBe(`http://127.0.0.1:5184/#${r.structuredContent.approvalId}`);
    expect(stderr).toMatch(/\[mcp\] ready: 22 tools/);   // 12 + the three document tools (main V-028) + get_budgets, query_expenses, verify_calculation - pay_from_permission (V-033) + get_payment_history, get_wallet_history, list_nfts (V-045) + propose_nft_transfer (V-046)
    for (const t of [S.tokens.approval, S.tokens.chat]) { expect(stderr).not.toContain(t); expect(JSON.stringify(r)).not.toContain(t); }
    expect(stderr).toMatch(/\[mcp\] skill propose_transfer \(propose\) sha256:[0-9a-f]{16}/);
  }, 30_000);
});
