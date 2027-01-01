// Mode selection for the orchestrator (fork vs live Sepolia, network.ts). No network: fake JSON-RPC servers only.
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ChainReader } from "../../simulator/src/chainReader.ts";
import { chainConfig } from "../../simulator/src/paths.ts";
import { LIVE_READS, chainOptions, describeLiveReads, isLive } from "../src/network.ts";

const open: Server[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))); });
async function rpc(answer: (m: string) => unknown, path = ""): Promise<string> {
  const srv = createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const m = JSON.parse(b);
    let out: unknown;
    try { out = { jsonrpc: "2.0", id: m.id, result: answer(m.method) }; } catch (e) { out = { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: (e as Error).message } }; }
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(out));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  open.push(srv);
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`;
}

describe("orchestrator network mode (network.ts)", () => {
  it("default is fork mode: simulation and every read on the fork, exactly as before", () => {
    expect(isLive({})).toBe(false);
    expect(chainOptions({})).toEqual({ live: false, forkUrl: "http://127.0.0.1:8545", sim: { forkUrl: "http://127.0.0.1:8545" }, reads: { forkUrl: "http://127.0.0.1:8545" } });
    expect(chainOptions({ QUAYLINE_FORK_URL: "http://127.0.0.1:8645" }).reads).toEqual({ forkUrl: "http://127.0.0.1:8645" });
    for (const v of ["0", "true", "yes", "", "live"]) expect(chainOptions({ QUAYLINE_LIVE: v }).live).toBe(false);   // only QUAYLINE_LIVE=1 (set by dev-stack --live)
  });

  it("QUAYLINE_LIVE=1: reads never get the fork URL (so ChainReader cannot pick it); simulation follows the fork's upstream", () => {
    const o = chainOptions({ QUAYLINE_LIVE: "1", QUAYLINE_FORK_URL: "http://127.0.0.1:8645", QUAYLINE_FORK_UPSTREAM: "https://rpc.example/key" });
    expect(o.live).toBe(true);
    expect(o.reads).toEqual({ live: { ...LIVE_READS } });
    expect("forkUrl" in o.reads).toBe(false);
    expect(o.sim).toEqual({ forkUrl: "http://127.0.0.1:8645", live: { upstreamUrl: "https://rpc.example/key" } });
    expect(chainOptions({ QUAYLINE_LIVE: "1", SEPOLIA_RPC_URL: "https://s.example" }).sim.live!.upstreamUrl).toBe("https://s.example");
    expect(chainOptions({ QUAYLINE_LIVE: "1" }).sim.live!.upstreamUrl).toBe(chainConfig.forkUrlDefault);
    expect(LIVE_READS.chainId).toBe(11155111);
  });

  it("describeLiveReads: names the source and host only (no path/query: an RPC URL can carry an API key)", async () => {
    const url = await rpc((m) => { if (m === "eth_chainId") return "0xaa36a7"; throw new Error("no such method"); }, "/v3/SECRET-KEY?x=1");
    const line = await describeLiveReads(new ChainReader({ rpcUrl: url, live: { ...LIVE_READS } }), 1, 1);
    expect(line).toContain(`explicit ${new URL(url).host}`);
    expect(line).not.toContain("SECRET-KEY");
  });

  it("describeLiveReads: refuses (after retries) an anvil fork as the live read RPC", async () => {
    const url = await rpc((m) => (m === "eth_chainId" ? "0xaa36a7" : m === "anvil_nodeInfo" ? {} : null));
    await expect(describeLiveReads(new ChainReader({ rpcUrl: url, live: { ...LIVE_READS } }), 2, 1)).rejects.toThrow(/no usable read RPC.*anvil node/);
  });
});
