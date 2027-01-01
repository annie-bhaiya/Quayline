// Planner prompt budget for llama-server -c 4096, and runtime logging of the LLM client.
import { describe, expect, it } from "vitest";
import { LlmClient, plannerMessages } from "../src/llm.ts";
import type { PlannerContext, TypedField } from "../src/types.ts";

const addr = (n: number) => ("0x" + (n % 15 + 1).toString(16).repeat(40)) as `0x${string}`;
const names = ["Alice Chen", "Bob Kumar", "Bob Lee", "Cafe", "Test DEX", "Vaibhav"];
const worst = (): PlannerContext => ({
  userText: "Send 0.05 ETH to Bob Lee for the lunch we had last friday",
  contacts: names.map((n, i) => ({ id: "contact:" + n.toLowerCase().replace(/\W+/g, "-"), name: n, address: addr(i + 1) })),
  balances: [{ symbol: "ETH", amount: "1.5" }, { symbol: "USDC", amount: "120" }],
  memos: Array.from({ length: 5 }, () => "dinner with the whole team on friday evening at the usual place"),
  ens: [{ name: "alice.eth", address: addr(9) }],
  docFields: Array.from({ length: 40 }, (_, i): TypedField => ({ kind: "address", value: addr(i + 3), prov: "UNTRUSTED", source: "x" })),
  remote: false,
});
const chars = (m: { content: string }[]) => m.reduce((a, x) => a + x.content.length, 0);

describe("planner prompt size (llama-server -c 4096)", () => {
  it("worst-case context stays far below the window even at a pessimistic 2.2 chars/token (plus 400 output tokens)", () => {
    const c = chars(plannerMessages(worst()));
    expect(c / 2.2 + 400).toBeLessThan(4096 - 500);
    const typical = chars(plannerMessages({ ...worst(), contacts: worst().contacts.slice(0, 3), memos: [], docFields: [] }));
    expect(typical).toBeLessThan(5600);   // was ~8.6 KB with 10 few-shots that each repeated the contact block
  });
  it("document fields and memos are capped, request text is capped", () => {
    const t = plannerMessages({ ...worst(), userText: "x".repeat(10_000) }).at(-1)!.content;
    expect(t.length).toBeLessThan(5000);
    expect((t.match(/^- address:/gm) ?? []).length).toBe(16);
  });
  it("measured in tokens with llama-server /tokenize (when it is reachable)", async () => {
    let ok = false;
    try { ok = (await fetch("http://127.0.0.1:8080/health", { signal: AbortSignal.timeout(1000) })).ok; } catch { /* not running */ }
    if (!ok) return;
    const tok = async (ms: { role: string; content: string }[]) => {
      const t: any = await (await fetch("http://127.0.0.1:8080/apply-template", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: ms }) })).json();
      const k: any = await (await fetch("http://127.0.0.1:8080/tokenize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: t.prompt }) })).json();
      return k.tokens.length as number;
    };
    const typical = await tok(plannerMessages({ ...worst(), contacts: worst().contacts.slice(0, 3), memos: [], docFields: [] }));
    const w = await tok(plannerMessages(worst()));
    console.log(`planner prompt tokens: typical ${typical}, worst-case ${w}`);
    expect(typical).toBeLessThan(2000);
    expect(w + 400).toBeLessThan(3600);   // room for the 400 output tokens and a margin inside 4096
  });
});

describe("LlmClient logs which runtime answered (never the prompt or response)", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  it("llama-server answers", async () => {
    const lines: string[] = [];
    const c = new LlmClient({ log: (l) => lines.push(l), fetchImpl: (async () => ok({ choices: [{ message: { content: "{\"a\":1}" } }] })) as never });
    await c.chatJson([{ role: "user", content: "SECRET-LOOKING TEXT 5 ETH to Alice" }], { type: "object" }, "intent");
    expect(c.lastRuntime).toBe("llama-server");
    expect(lines).toHaveLength(1); expect(lines[0]).toMatch(/intent answered by llama-server .* in \d+\.\ds$/);
    expect(lines.join("\n")).not.toContain("Alice");
  });
  it("llama-server fails (HTTP 500) -> Ollama answers, logged as a FALLBACK", async () => {
    const lines: string[] = [];
    const f = async (u: string) => (String(u).includes(":8080") ? new Response("{\"error\":{\"message\":\"Context size has been exceeded\"}}", { status: 500 }) : ok({ message: { content: "{\"a\":1}" } }));
    const c = new LlmClient({ log: (l) => lines.push(l), fetchImpl: f as never });
    await c.chatJson([{ role: "user", content: "hi" }], { type: "object" }, "intent");
    expect(c.lastRuntime).toBe("ollama");
    expect(lines[0]).toMatch(/llama-server failed \(HTTP 500\)/);
    expect(lines[1]).toMatch(/answered by ollama .*FALLBACK/);
  });
});
