// The chat window's "Model input / output" box: every model call of a turn is recorded exactly as sent and as answered.
import { describe, expect, it } from "vitest";
import { LlmClient, LlmPlanner, modelCallStore, type ModelCall } from "../src/llm.ts";

const intent = { action: "transfer", to: "contact:alice", amount: "5", token: "USDC", memo: null, question: null, period_days: null, duration_days: null };
const ctx = { userText: "send Alice 5 USDC", contacts: [{ id: "contact:alice", name: "Alice", address: "0x1111111111111111111111111111111111111111" }], balances: [], memos: [], ens: [], docFields: [], remote: false } as any;

function fakeFetch(reply: (url: string) => Response | Error): typeof fetch {
  return (async (u: any) => { const r = reply(String(u)); if (r instanceof Error) throw r; return r; }) as typeof fetch;
}

describe("model call record", () => {
  it("records the exact messages, the raw reply and the parsed JSON", async () => {
    const raw = JSON.stringify(intent);
    const llm = new LlmClient({ log: () => {}, fetchImpl: fakeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: raw } }] }))) });
    const calls: ModelCall[] = [];
    const out = await modelCallStore.run(calls, () => new LlmPlanner(llm).plan(ctx));
    expect(out).toEqual(intent);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.kind).toBe("intent");
    expect(c.runtime).toBe("llama-server");
    expect(c.endpoint).toMatch(/\/v1\/chat\/completions$/);
    expect(c.raw).toBe(raw);
    expect(c.parsed).toEqual(intent);
    expect(c.messages[0]!.role).toBe("system");
    expect(c.messages.at(-1)!.content).toContain("REQUEST: send Alice 5 USDC");
    expect(c.messages.at(-1)!.content).toContain("address=0x1111111111111111111111111111111111111111");
  });

  it("records a failed runtime and the fallback that answered", async () => {
    const llm = new LlmClient({ log: () => {}, fetchImpl: fakeFetch((u) => u.includes("11434")
      ? new Response(JSON.stringify({ message: { content: JSON.stringify(intent) } }))
      : new TypeError("fetch failed")) });
    const calls: ModelCall[] = [];
    await modelCallStore.run(calls, () => new LlmPlanner(llm).plan(ctx));
    expect(calls.map((c) => [c.runtime, !!c.error])).toEqual([["llama-server", true], ["ollama", false]]);
  });

  it("keeps the raw text when the model returns non-JSON", async () => {
    let n = 0;
    const llm = new LlmClient({ log: () => {}, fetchImpl: fakeFetch(() => (n++ === 0
      ? new Response(JSON.stringify({ choices: [{ message: { content: "sure! here you go" } }] }))
      : new TypeError("fetch failed"))) });
    const calls: ModelCall[] = [];
    await expect(modelCallStore.run(calls, () => new LlmPlanner(llm).plan(ctx))).rejects.toThrow();
    expect(calls[0]!.raw).toBe("sure! here you go");
    expect(calls[0]!.error).toMatch(/non-JSON/);
  });

  it("records nothing outside a chat turn", async () => {
    const llm = new LlmClient({ log: () => {}, fetchImpl: fakeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(intent) } }] }))) });
    await expect(new LlmPlanner(llm).plan(ctx)).resolves.toEqual(intent);
  });
});
