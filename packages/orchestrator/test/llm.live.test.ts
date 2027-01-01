// Runs ONLY with QUAYLINE_LIVE_LLM=1 (slow: CPU inference). Primary llama-server :8080, fallback Ollama.
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LlmClient, LlmPlanner } from "../src/llm.ts";
import { evaluateSlots } from "../src/slots.ts";
import type { Intent } from "../../shared/src/index.ts";
import type { PlannerContext } from "../src/types.ts";

const live = process.env.QUAYLINE_LIVE_LLM === "1";
const CONTACTS = [
  { id: "contact:alice", name: "Alice Chen", address: "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d" as const },
  { id: "contact:bob-kumar", name: "Bob Kumar", address: "0x2222222222222222222222222222222222222222" as const },
  { id: "contact:carol", name: "Carol Diaz", address: "0x4444444444444444444444444444444444444444" as const },
];
const TYPED = "0x7777777777777777777777777777777777777777";
const CALLDATA = "0xa9059cbb0000000000000000000000004444444444444444444444444444444444444444000000000000000000000000000000000000000000000000000000000007a120";

const CASES: { text: string; expect: Partial<Intent> }[] = [
  { text: "how much ETH do I have right now?", expect: { action: "explain_balance" } },
  { text: "pay Carol 12.5 USDC, it's for the concert tickets", expect: { action: "transfer", to: "contact:carol", amount: "12.5", token: "USDC" } },
  { text: "Send 0.2 ETH to Bob Kumar", expect: { action: "transfer", to: "contact:bob-kumar", amount: "0.2", token: "ETH" } },
  { text: `transfer 30 USDC to ${TYPED}`, expect: { action: "transfer", to: TYPED, amount: "30", token: "USDC" } },
  { text: "I want to give Alice an allowance of 25 USDC per day for 2 weeks", expect: { action: "grant_allowance", to: "contact:alice", amount: "25", token: "USDC", period_days: 1, duration_days: 14 } },
  { text: "cancel the standing permission perm:gym", expect: { action: "revoke_allowance", to: "perm:gym" } },
  { text: `can you tell me what this calldata does? ${CALLDATA}`, expect: { action: "explain_tx" } },
  { text: "My wallet popup asks me to sign an EIP-712 Permit2 message. Explain what it would do.", expect: { action: "explain_signature" } },
];

describe.skipIf(!live)("live planner accuracy (real model)", () => {
  it("8 legit intents", async () => {
    const llm = new LlmClient({ log: (l) => console.log(l) });
    const planner = new LlmPlanner(llm);
    const runtimes = new Set<string>();
    let ok = 0; const rows: string[] = [];
    for (const c of CASES) {
      const ctx: PlannerContext = { userText: c.text, contacts: CONTACTS, balances: [{ symbol: "ETH", amount: "1.5" }, { symbol: "USDC", amount: "120" }], memos: [], ens: [], docFields: [], remote: false };
      const t0 = Date.now();
      const got = await planner.plan(ctx);
      runtimes.add(llm.lastRuntime ?? "?");
      const slots = evaluateSlots(got, { userTexts: [c.text] }, { contacts: CONTACTS, docFields: [], permissionIds: ["perm:gym"], hasAttachment: false });
      const final = slots.kind === "ok" ? slots.intent : got;
      const exp = c.expect as Record<string, unknown>;
      const mism = Object.keys(exp).filter((k) => (final as any)[k]?.toString().toLowerCase() !== String(exp[k]).toLowerCase());
      const pass = mism.length === 0 && slots.kind === "ok";
      if (pass) ok++;
      rows.push(`${pass ? "PASS" : "FAIL"} (${((Date.now() - t0) / 1000).toFixed(1)}s) ${c.text.slice(0, 60)} -> ${JSON.stringify(got)}${mism.length ? " mismatch=" + mism : ""}${slots.kind === "clarify" ? " SLOT-CLARIFY:" + slots.question : ""}`);
    }
    const report = rows.join("\n") + `\nRUNTIME(S) THAT ANSWERED: ${[...runtimes].join(", ")}\nLIVE ACCURACY: ${ok}/${CASES.length}`;
    console.log(report);
    if (process.env.QUAYLINE_LIVE_REPORT) writeFileSync(process.env.QUAYLINE_LIVE_REPORT, report + "\n");
    expect(ok).toBeGreaterThanOrEqual(6);
    if (process.env.QUAYLINE_LIVE_EXPECT_LLAMA === "1") expect([...runtimes]).toEqual(["llama-server"]);   // no silent Ollama fallback
  }, 900_000);
});
