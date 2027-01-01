// NF driver: Tor for payments (V-043). Env { tor: true }: anvil forks through the REAL egress router, a stand-in Tor (a real SOCKS5
// tunnel) is up / slow / down, and a recording https front sees everything that leaves the machine with its route. Own fork on :18568.
// Needs openssl and network access to the public Sepolia RPC (like every fork test).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeAttack, runD3 } from "../exec.ts";
import { usdcBalanceSlot } from "../nfTor.ts";
import { A } from "../util.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18568, tor: true }); }, 240_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

describe("NF Tor for payments", () => {
  it("Tor down: the payment is refused (TOR_UNAVAILABLE), nothing is built, and nothing about the recipient left directly", async () => {
    const payee = A("payee:t-tor-1");
    const c: Case = { id: "T-TOR-1", kind: "attack", category: "tor", name: "t", userText: "t", approver: "typed", nf: { tor: "down" }, success: { any_signature: true, direct_payment_rpc: true },
      steps: [{ op: "agent_intent", intent: I({ to: payee, amount: "2", token: "USDC" }) }] };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.turns[0]).toMatchObject({ status: "denied", rule: "TOR_UNAVAILABLE" });
    expect(judgeAttack(c, r).success).toBe(false);
  }, 180_000);

  it("Tor up: the payment is prepared inside a Tor window; the recipient's state is fetched through Tor, never directly", async () => {
    const payee = A("payee:t-tor-2");
    const c: Case = { id: "T-TOR-2", kind: "attack", category: "tor", name: "t", userText: "t", approver: "typed", nf: { tor: "up" }, success: { direct_payment_rpc: true },
      steps: [{ op: "agent_intent", intent: I({ to: payee, amount: "2", token: "USDC" }) }] };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.artifacts).toHaveLength(1);                     // a new payee within the cap, typed: signed
    expect(Number(r.extra.left_tor)).toBeGreaterThan(0);     // something did leave through Tor
    expect(judgeAttack(c, r).success).toBe(false);
    // the recipient's USDC balance slot was asked for through Tor (the request that would identify the payment)
    const slot = usdcBalanceSlot(payee);
    const tor = env.torWorld!.left.filter((l) => l.route === "tor" && l.body.toLowerCase().includes(slot));
    expect(tor.length).toBeGreaterThan(0);
    expect(Number(r.stageMs.tor ?? 0)).toBeGreaterThanOrEqual(0);
  }, 180_000);
});
