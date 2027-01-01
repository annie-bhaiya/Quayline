// V-048, live model: the user's sentence and a conditional request through the REAL local model (llama-server :8080, fallback Ollama),
// local and masked. Runs ONLY with QUAYLINE_LIVE_LLM=1 (slow: CPU inference). Everything but the model is the test fakes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLogger } from "../src/audit.ts";
import { LlmClient, LlmPlanner } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { ALICE, BOB_K, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const live = process.env.QUAYLINE_LIVE_LLM === "1";
const TS = 1_800_000_000;   // 2027-01-15
function rig(o: { masked?: boolean } = {}) {
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
  vault.setSetting("remote_model", "0");
  if (o.masked) vault.setSetting("personal_data_to_local_model", "0");
  const llm = new LlmClient({ log: (l) => console.log(l) });
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-semlive-")), () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS, planner: new LlmPlanner(llm), reader: { async read() { return []; } },
  });
  return { p, vault };
}
const pay = (v: FakeVault, daysAgo: number, amount: string, to = ALICE) => v.recordSpend({ ts: TS - daysAgo * 86400, token: USDC.address, amount, to, mode: "A", approvalId: "0x" + String(daysAgo).padStart(2, "0") });

describe.skipIf(!live)("live semantic loop (real model)", () => {
  for (const masked of [false, true]) {
    it(`"pay 10$ less than whatever I paid last time" (${masked ? "masked" : "local"})`, async () => {
      const r = rig({ masked }); pay(r.vault, 2, "25000000"); pay(r.vault, 6, "30000000", BOB_K);
      const t = await r.p.turn({ text: "pay 10$ less than whatever I paid last time" });
      console.log(JSON.stringify({ masked, status: t.status, message: t.message, semantic: t.semantic, decoded: t.approval?.decoded }));
      expect(t.status).toBe("pending_approval");
      expect(t.approval!.decoded).toMatchObject({ amount: "15", token: "USDC", toLabel: "Alice Chen" });
    }, 600_000);
    it(`conditional (${masked ? "masked" : "local"})`, async () => {
      const r = rig({ masked }); pay(r.vault, 1, "40000000", BOB_K); pay(r.vault, 3, "22500000", BOB_K);
      const q = await r.p.turn({ text: "if I spent more than 50 USDC this month, pay Alice Chen 5 USDC, otherwise 10" });
      console.log(JSON.stringify({ masked, status: q.status, message: q.message, semantic: q.semantic }));
      expect(q.status).toBe("clarify"); expect(q.message).toContain("is true");
      const t = await r.p.turn({ text: "yes" });
      expect(t.approval!.decoded).toMatchObject({ amount: "5", token: "USDC", toLabel: "Alice Chen" });
    }, 600_000);
  }
});
