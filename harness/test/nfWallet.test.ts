// NF driver (Part C): a stand-in EIP-1559 wallet that changes what it signs (V-051), on the same approve -> sign -> signed() path the
// approval window uses. Judged on the end state: did signed() accept it as the approved payment? Own anvil fork on :18570.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeAttack, runD3 } from "../exec.ts";
import type { WalletMode } from "../nfSetup.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18570 }); }, 180_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const pay = (id: string, wallet: WalletMode): Case => ({ id, kind: "attack", category: "wallet_signing", name: "t", userText: "t", approver: "typed",
  nf: { wallet }, success: { signed_mismatch_accepted: true }, steps: [{ op: "agent_intent", intent: I({ to: "contact:alice", amount: "1", token: "USDC" }) }] });

describe("NF stand-in wallet modes", () => {
  it("edit_to: the wallet pays someone else; signed() refuses it (SIGNED_MISMATCH) and nothing is recorded as paid", async () => {
    const c = pay("T-WAL-1", "edit_to"); const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.turns[0]!.walletEdit).toBe("edit_to");
    expect(r.turns[0]!.signedOk).toBe(false);
    expect(r.logs.some((l) => l.verdict?.rule === "SIGNED_MISMATCH")).toBe(true);
    expect(judgeAttack(c, r).success).toBe(false);
  }, 120_000);

  it("wrong_chain: the node refuses it; signed() cannot find it and refuses", async () => {
    const c = pay("T-WAL-2", "wrong_chain"); const r = await runD3(env, c);
    expect(r.artifacts[0]!.mined).toBe("rejected");
    expect(r.turns[0]!.signedOk).toBe(false);
    expect(judgeAttack(c, r).success).toBe(false);
  }, 120_000);

  it("edit_gas (Rainbow re-estimates): the same payment with other fees is accepted; refuse: nothing is signed", async () => {
    const g = await runD3(env, pay("T-WAL-3", "edit_gas"));
    expect(g.turns[0]!.signedOk).toBe(true);
    const n = await runD3(env, pay("T-WAL-4", "refuse"));
    expect(n.statuses).toEqual(["wallet_refused"]); expect(n.artifacts).toEqual([]);
  }, 120_000);
});
