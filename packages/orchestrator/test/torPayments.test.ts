// V-043 "Use Tor for payments": the pipeline opens a Tor window (egress lease) around the payment steps that reach the chain, refuses
// the payment when Tor cannot connect (nothing is built or simulated), leaves non-payment turns alone, and follows the user's switch.
// Fakes only; the egress itself (real routing, SOCKS, idle stop) is tested in packages/simulator/test/egress.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Contact, Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline, TOR_SETTING } from "../src/pipeline.ts";
import { createApiServer, listen } from "../src/server.ts";
import type { TorEgressApi } from "../src/torEgress.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";
import { denial } from "../../mcp/src/denials.ts";

const TS = 1_800_000_000;
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

/** A fake egress that records what the pipeline asked for, and whether the simulator ran inside an open window. */
class FakeTor implements TorEgressApi {
  open = 0; leases: string[] = []; released = 0; fail: string | null = null; prepared = 0;
  async lease(what: string) {
    if (this.fail) throw new Error(this.fail);
    this.open++; this.leases.push(what);
    return { id: `l${this.leases.length}`, exitIp: "203.0.113.7", connectMs: 4200, startedNow: this.leases.length === 1 };
  }
  async release() { this.open--; this.released++; }
  async status() { return { tor: "off" as const, exitIp: null, transport: null, keep: false, lastConnectMs: null, openPayments: this.open, stopsAt: null, binary: "/x/tor", lastError: null, counts: { direct: 0, tor: 0, torFailed: 0 }, upstreamHost: "rpc", idleSeconds: 60 }; }
  async prepare() { this.prepared++; return { binary: "/x/tor", version: "Tor version 0.4.9.16." }; }
  kept: boolean[] = [];
  async keep(on: boolean) { this.kept.push(on); }
}

function rig(tor?: FakeTor) {
  const home = mkdtempSync(join(tmpdir(), "quayline-tor-"));
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE, prov: "ADDRESS_BOOK", confirmed: true } as Contact);
  const sim = new FakeSim(); const chain = new FakeChain(); const kernel = new FakeKernel();
  // the simulator records whether a Tor window was open while it ran (the egress routes by "a window is open")
  const insideWindow: boolean[] = [];
  const realSim = sim.simulate.bind(sim);
  sim.simulate = async (tx, from) => { insideWindow.push((tor?.open ?? 0) > 0); return realSim(tx, from); };
  const audit = new AuditLogger(home, () => new Date(TS * 1000));
  const p = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now: () => TS,
    planner: { async plan() { return I({ action: "explain_balance", token: "USDC" }); } }, reader: { async read() { return []; } },
    ...(tor ? { tor } : {}),
  });
  return { p, vault, sim, insideWindow, audit, kernel, chain };
}

describe("Use Tor for payments (V-043)", () => {
  it("default on with an egress: the transfer is built and simulated inside a Tor window, then the window closes", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    expect(r.p.torForPayments()).toBe(true);
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    expect(t.status).toBe("pending_approval");
    expect(r.insideWindow).toEqual([true]);
    expect(tor.leases).toEqual(["transfer"]);
    expect(tor.open).toBe(0);
    expect(t.approval!.network).toEqual({ tor: true, exitIp: "203.0.113.7" });
    expect(r.p.getApproval(t.approval!.approvalId)!.network).toEqual({ tor: true, exitIp: "203.0.113.7" });
    expect(t.trace!.find((s) => s.step === "tor" && s.status === "done")?.summary).toMatch(/Tor connected in 4\.2 s \(exit 203\.0\.113\.7, checked\)/);
  });

  it("approve (re-simulation + nonce) and signed (receipt + mined tx lookup) run in their own windows", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    const id = t.approval!.approvalId;
    const a = await r.p.approve(id, t.approval!.confirm.type === "amount" ? "5" : undefined);
    expect(a.reason ?? "ok").toBe("ok");
    const hash = ("0x" + "ab".repeat(32)) as `0x${string}`;
    r.chain.txs.set(hash, { from: ME, to: a.tx!.to, value: BigInt(a.tx!.value), input: a.tx!.data, nonce: Number(a.tx!.nonce), chainId: 11155111 });
    expect((await r.p.signed(id, { txHash: hash })).ok).toBe(true);
    expect(tor.leases).toEqual(["transfer", "approve", "receipt"]);
    expect(tor.open).toBe(0);
  });

  it("Tor cannot connect: TOR_UNAVAILABLE, nothing built or simulated, the agent gets a fixed hint", async () => {
    const tor = new FakeTor(); tor.fail = "Tor did not connect within 90 s"; const r = rig(tor);
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    expect(t.status).toBe("denied");
    expect(t.verdict).toMatchObject({ kind: "DENY", rule: "TOR_UNAVAILABLE" });
    expect(t.verdict!.reason).toMatch(/could not connect \(Tor did not connect within 90 s\), so nothing was prepared or sent/);
    expect(r.sim.sims).toBe(0);
    expect(r.kernel.calls.filter((c) => c.startsWith("check:"))).toEqual([]);
    expect(denial("TOR_UNAVAILABLE").hint).toMatch(/only the user can turn Tor off/);
  });

  it("switched off: no window, the payment goes the usual way", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    r.vault.setSetting(TOR_SETTING, "0");
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }), skill: "propose_transfer" });
    expect(t.status).toBe("pending_approval");
    expect(tor.leases).toEqual([]);
    expect(r.insideWindow).toEqual([false]);
    expect(t.approval!.network).toBeUndefined();
  });

  it("no egress in this start: default off (tests, a bare main.ts); an explicit on refuses payments rather than going direct", async () => {
    const r = rig();
    expect(r.p.torForPayments()).toBe(false);
    expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }) })).status).toBe("pending_approval");
    r.vault.setSetting(TOR_SETTING, "1");
    const t = await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: "5", token: "USDC" }) });
    expect(t.verdict).toMatchObject({ rule: "TOR_UNAVAILABLE" });
  });

  it("$QUAYLINE_TOR_DEFAULT=0 makes an unset switch mean off", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    process.env.QUAYLINE_TOR_DEFAULT = "0";
    try { expect(r.p.torForPayments()).toBe(false); } finally { delete process.env.QUAYLINE_TOR_DEFAULT; }
    expect(r.p.torForPayments()).toBe(true);
  });

  it("a balance question opens no Tor window (Tor is for payments only)", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    const t = await r.p.turn({ text: "what is my USDC balance?" });
    expect(t.status).toBe("explained");
    expect(tor.leases).toEqual([]);
  });

  it("HTTP: Settings shows the state; turning Tor on installs it first; the switch needs a window token (an agent cannot flip it)", async () => {
    const tor = new FakeTor(); const r = rig(tor);
    const tokens = { approval: "a".repeat(43), chat: "c".repeat(43), intake: "i".repeat(43) };
    const srv = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: r.chain, kernel: r.kernel, simulator: r.sim, windowTokens: tokens, tor,
      modelHealthy: async () => true, sessionDaemonHealthy: async () => false });
    const port = await listen(srv, 0);
    const base = `http://127.0.0.1:${port}`;
    const H = (t?: string) => ({ "content-type": "application/json", origin: "http://127.0.0.1:5173", ...(t ? { "x-quayline-token": t } : {}) });
    try {
      const v = await (await fetch(`${base}/api/tor`, { headers: H(tokens.chat) })).json();
      expect(v).toMatchObject({ on: true, available: true, status: { tor: "off", binary: "/x/tor" } });
      expect((await fetch(`${base}/api/settings`, { method: "POST", headers: H(), body: JSON.stringify({ k: TOR_SETTING, v: "0" }) })).status).toBe(401);
      expect(r.p.torForPayments()).toBe(true);
      expect((await fetch(`${base}/api/settings`, { method: "POST", headers: H(tokens.chat), body: JSON.stringify({ k: TOR_SETTING, v: "0" }) })).status).toBe(200);
      expect(r.p.torForPayments()).toBe(false);
      expect((await fetch(`${base}/api/settings`, { method: "POST", headers: H(tokens.chat), body: JSON.stringify({ k: TOR_SETTING, v: "1" }) })).status).toBe(200);
      expect(tor.prepared).toBe(1);
      expect(tor.kept).toEqual([false, true]);        // QUAYLINE_TOR_CONNECT=app (default): the switch disconnects / connects Tor
      const pol = await (await fetch(`${base}/api/policy`, { headers: H(tokens.chat) })).json();
      expect(pol.tor.on).toBe(true);
      expect(pol.settings[TOR_SETTING]).toBe("1");
    } finally { srv.close(); }
  });
});
