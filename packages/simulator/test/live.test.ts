// Live-Sepolia mode of the Simulator (fork follows the upstream head, gas affordability) and the ChainReader (chain-id / not-anvil
// checks, fee headroom, waiting for the mined tx). Fake JSON-RPC servers only, no network.
import { describe, it, expect, afterEach } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Address, Tx } from "../../shared/src/types.ts";
import { Simulator } from "../src/simulator.ts";
import { ChainReader } from "../src/chainReader.ts";

type Handler = (method: string, params: any[]) => unknown;
interface FakeRpc { url: string; calls: { method: string; params: any[] }[]; close(): Promise<void> }
const servers: FakeRpc[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.close())); });

async function fakeRpc(h: Handler, path = ""): Promise<FakeRpc> {
  const calls: FakeRpc["calls"] = [];
  const srv = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const one = async (m: any) => {
      calls.push({ method: m.method, params: m.params ?? [] });
      try { return { jsonrpc: "2.0", id: m.id, result: await h(m.method, m.params ?? []) }; }
      catch (e) { return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: (e as Error).message } }; }
    };
    const msg = JSON.parse(body);
    const out = Array.isArray(msg) ? await Promise.all(msg.map(one)) : await one(msg);
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify(out));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const s: FakeRpc = { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`, calls, close: () => new Promise<void>((r) => srv.close(() => r())) };
  servers.push(s);
  return s;
}
const hex = (n: bigint | number) => "0x" + BigInt(n).toString(16);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FROM = "0x00000000000000000000000000000000000000aa" as Address;
const TO = "0x00000000000000000000000000000000000000bb" as Address;
const ethTx = (value = 1000n, gas = 21000n, maxFee = 100n): Tx => ({ chainId: 11155111, nonce: "0", maxPriorityFeePerGas: "50", maxFeePerGas: maxFee.toString(), gas: gas.toString(), to: TO, value: value.toString(), data: "0x" });
const ETH_LOG = { address: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", "0x" + FROM.slice(2).padStart(64, "0"), "0x" + TO.slice(2).padStart(64, "0")], data: hex(1000n) };

/** An anvil stand-in: head moves only through anvil_reset; eth_simulateV1 is slow so unserialised calls would interleave. */
async function fakeFork(o: { head: bigint; balance: bigint }) {
  const st = { ...o };
  const rpc = await fakeRpc(async (m, p) => {
    if (m === "eth_blockNumber") return hex(st.head);
    if (m === "anvil_reset") { st.head = BigInt(p[0].forking.blockNumber); return null; }
    if (m === "eth_getBalance") return hex(st.balance);
    if (m === "eth_simulateV1") { await sleep(30); return [{ calls: [{ status: "0x1", logs: [ETH_LOG] }] }]; }
    if (m === "debug_traceCall") return { pre: {}, post: {} };
    throw new Error(`unexpected ${m}`);
  });
  return { rpc, st };
}

describe("Simulator live mode (fork follows the Sepolia head)", () => {
  it("re-forks at the upstream head before simulating, and only when the upstream moved", async () => {
    const up = { head: 105n };
    const upstream = await fakeRpc((m) => { if (m === "eth_blockNumber") return hex(up.head); throw new Error(m); });
    const { rpc: fork } = await fakeFork({ head: 100n, balance: 10n ** 18n });
    const sim = new Simulator({ forkUrl: fork.url, live: { upstreamUrl: upstream.url } });
    const d = await sim.simulate(ethTx(), FROM);
    expect(d.blockNumber).toBe("105");
    expect(d.ethTransfers).toEqual([{ from: FROM, to: TO, amount: "1000" }]);
    const resets = fork.calls.filter((c) => c.method === "anvil_reset");
    expect(resets).toEqual([{ method: "anvil_reset", params: [{ forking: { jsonRpcUrl: upstream.url, blockNumber: 105 } }] }]);
    expect(fork.calls.findIndex((c) => c.method === "anvil_reset")).toBeLessThan(fork.calls.findIndex((c) => c.method === "eth_simulateV1"));
    await sim.simulate(ethTx(), FROM);   // upstream did not move: no second reset
    expect(fork.calls.filter((c) => c.method === "anvil_reset")).toHaveLength(1);
  });

  it("sender cannot afford gas x maxFeePerGas + value at the head -> reverted diff, eth_simulateV1 never runs", async () => {
    const upstream = await fakeRpc(() => hex(100n));
    const { rpc: fork, st } = await fakeFork({ head: 100n, balance: 0n });
    const sim = new Simulator({ forkUrl: fork.url, live: { upstreamUrl: upstream.url } });
    expect(await sim.simulate(ethTx(), FROM)).toEqual({ blockNumber: "100", reverted: true, ethTransfers: [], erc20Transfers: [], approvals: [], unknownEvents: [], codeChanges: [] });
    expect(fork.calls.some((c) => c.method === "eth_simulateV1")).toBe(false);
    st.balance = 21000n * 100n + 1000n - 1n;   // one wei short
    expect((await sim.simulate(ethTx(), FROM)).reverted).toBe(true);
    st.balance += 1n;                          // exactly enough
    expect((await sim.simulate(ethTx(), FROM)).reverted).toBe(false);
  });

  it("upstream unreachable -> throws after its attempts, never simulates on the stale fork", async () => {
    const up = { down: true };
    const upstream = await fakeRpc(() => { if (up.down) throw new Error("upstream down"); return hex(101n); });
    const { rpc: fork } = await fakeFork({ head: 100n, balance: 10n ** 18n });
    const sim = new Simulator({ forkUrl: fork.url, live: { upstreamUrl: upstream.url, attempts: 2, retryDelayMs: 5 } });
    await expect(sim.simulate(ethTx(), FROM)).rejects.toThrow(/refusing to simulate on stale state/);
    expect(upstream.calls).toHaveLength(2);
    expect(fork.calls.some((c) => c.method === "eth_simulateV1" || c.method === "eth_getBalance")).toBe(false);
    up.down = false;   // the queue is not poisoned: the next simulation works once the upstream answers
    expect((await sim.simulate(ethTx(), FROM)).blockNumber).toBe("101");
  });

  it("resimulateIfMoved: same head -> not moved; a new Sepolia block -> re-fork + re-simulate", async () => {
    const up = { head: 100n };
    const upstream = await fakeRpc(() => hex(up.head));
    const { rpc: fork } = await fakeFork({ head: 100n, balance: 10n ** 18n });
    const sim = new Simulator({ forkUrl: fork.url, live: { upstreamUrl: upstream.url } });
    const d = await sim.simulate(ethTx(), FROM);
    expect(await sim.resimulateIfMoved(ethTx(), FROM, d)).toEqual({ moved: false, diff: d });
    up.head = 101n;
    const r = await sim.resimulateIfMoved(ethTx(), FROM, d);
    expect(r.moved).toBe(true);
    expect(r.diff).toEqual({ ...d, blockNumber: "101" });
  });

  it("concurrent simulations are serialised: no reset between a simulation's reads", async () => {
    const up = { head: 100n };
    const upstream = await fakeRpc(() => hex(++up.head));   // every look at the upstream sees a new block
    const { rpc: fork } = await fakeFork({ head: 100n, balance: 10n ** 18n });
    const sim = new Simulator({ forkUrl: fork.url, live: { upstreamUrl: upstream.url } });
    const ds = await Promise.all([sim.simulate(ethTx(), FROM), sim.simulate(ethTx(), FROM), sim.simulate(ethTx(), FROM)]);
    expect(ds.map((d) => d.blockNumber)).toEqual(["101", "102", "103"]);
    const seq = fork.calls.map((c) => c.method).filter((m) => m !== "eth_blockNumber");
    expect(seq).toEqual(Array(3).fill(["anvil_reset", "eth_getBalance", "eth_simulateV1", "debug_traceCall"]).flat());
  });

  it("fork mode (no `live`): unchanged, no upstream, no reset, no funds check", async () => {
    const { rpc: fork } = await fakeFork({ head: 100n, balance: 0n });
    const sim = new Simulator({ forkUrl: fork.url });
    const d = await sim.simulate(ethTx(), FROM);
    expect(d.reverted).toBe(false);
    expect(fork.calls.map((c) => c.method)).toEqual(["eth_blockNumber", "eth_simulateV1", "debug_traceCall"]);
  });
});

// ------------------------------------------------------------------------------------------------ ChainReader
const HASH = ("0x" + "ab".repeat(32)) as `0x${string}`;
const BLOCK = { number: "0x64", hash: "0x" + "11".repeat(32), parentHash: "0x" + "22".repeat(32), timestamp: "0x6553f100", baseFeePerGas: "0x15", gasLimit: "0x1c9c380", gasUsed: "0x0", miner: "0x" + "00".repeat(20), transactions: [], uncles: [], difficulty: "0x0", extraData: "0x", logsBloom: "0x" + "00".repeat(256), nonce: "0x0000000000000000", sha3Uncles: "0x" + "33".repeat(32), size: "0x1", stateRoot: "0x" + "44".repeat(32), receiptsRoot: "0x" + "55".repeat(32), transactionsRoot: "0x" + "66".repeat(32), mixHash: "0x" + "77".repeat(32), totalDifficulty: null };
const txJson = (blockNumber: string | null) => ({ hash: HASH, from: FROM, to: TO, value: "0x3e8", input: "0x", nonce: "0x7", chainId: "0xaa36a7", type: "0x2", gas: "0x5208", maxFeePerGas: "0x5c", maxPriorityFeePerGas: "0x32", blockNumber, blockHash: blockNumber ? "0x" + "88".repeat(32) : null, transactionIndex: blockNumber ? "0x0" : null, v: "0x0", r: "0x1", s: "0x1", yParity: "0x0", accessList: [] });
const RECEIPT = { transactionHash: HASH, blockNumber: "0x65", blockHash: "0x" + "88".repeat(32), status: "0x1", logs: [], gasUsed: "0x5208", cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x47", from: FROM, to: TO, contractAddress: null, logsBloom: "0x" + "00".repeat(256), transactionIndex: "0x0", type: "0x2" };

async function fakeLive(o: { chainId?: string; anvil?: boolean; receiptAfter?: number; minedTx?: boolean } = {}) {
  const st = { chainId: o.chainId ?? "0xaa36a7", receiptPolls: 0, minedTx: o.minedTx ?? true };
  const rpc = await fakeRpc((m) => {
    if (m === "eth_chainId") return st.chainId;
    if (m === "anvil_nodeInfo") { if (o.anvil) return { forkConfig: {} }; throw new Error("the method anvil_nodeInfo does not exist"); }
    if (m === "eth_getTransactionCount") return "0x7";
    if (m === "eth_getBlockByNumber") return BLOCK;
    if (m === "eth_maxPriorityFeePerGas") return "0x32";
    if (m === "eth_getTransactionReceipt") return ++st.receiptPolls > (o.receiptAfter ?? 0) ? RECEIPT : null;
    if (m === "eth_getTransactionByHash") return txJson(st.minedTx ? "0x65" : null);
    throw new Error(`the method ${m} does not exist`);
  }, "/v3/SECRET-KEY");
  return { rpc, st };
}
const LIVE = { chainId: 11155111, pollMs: 5, txWaitMs: 200, lookupAttempts: 2 };

describe("ChainReader live mode", () => {
  it("refuses an RPC that serves another chain; the check is retried on the next read (not cached)", async () => {
    const { rpc, st } = await fakeLive({ chainId: "0x1" });
    const r = new ChainReader({ rpcUrl: rpc.url, live: LIVE });
    await expect(r.getNonce(FROM)).rejects.toThrow(/serves chain 1, not 11155111/);
    st.chainId = "0xaa36a7";
    expect(await r.getNonce(FROM)).toBe(7n);
  });

  it("refuses an anvil node (a local fork is never a live read source)", async () => {
    const { rpc } = await fakeLive({ anvil: true });
    await expect(new ChainReader({ rpcUrl: rpc.url, live: LIVE }).source()).rejects.toThrow(/anvil node/);
  });

  it("fees: maxFeePerGas = 2 x base fee + priority fee", async () => {
    const { rpc } = await fakeLive();
    expect(await new ChainReader({ rpcUrl: rpc.url, live: LIVE }).getFees()).toEqual({ maxFeePerGas: 0x15n * 2n + 0x32n, maxPriorityFeePerGas: 0x32n });
  });

  it("txReceipt waits until the tx is mined; gives up (null) after txWaitMs", async () => {
    const { rpc } = await fakeLive({ receiptAfter: 3 });
    expect(await new ChainReader({ rpcUrl: rpc.url, live: LIVE }).txReceipt(HASH)).toEqual({ status: "success", blockNumber: 0x65n });
    expect(rpc.calls.filter((c) => c.method === "eth_getTransactionReceipt")).toHaveLength(4);
    const { rpc: never } = await fakeLive({ receiptAfter: 1e9 });
    const t0 = Date.now();
    expect(await new ChainReader({ rpcUrl: never.url, live: { ...LIVE, txWaitMs: 60 } }).txReceipt(HASH)).toBeNull();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });

  it("getTransaction returns only a MINED transaction (a pending one never counts as mined)", async () => {
    const { rpc, st } = await fakeLive({ minedTx: false });
    const r = new ChainReader({ rpcUrl: rpc.url, live: LIVE });
    expect(await r.getTransaction(HASH)).toBeNull();
    expect(rpc.calls.filter((c) => c.method === "eth_getTransactionByHash")).toHaveLength(2);
    st.minedTx = true;
    expect(await r.getTransaction(HASH)).toEqual({ from: FROM, to: TO, value: 1000n, input: "0x", nonce: 7, chainId: 11155111 });
  });

  it("fork mode (no `live`): unchanged, a pending tx is returned and txReceipt answers at once", async () => {
    const { rpc } = await fakeLive({ minedTx: false, receiptAfter: 1e9, anvil: true, chainId: "0x1" });
    const r = new ChainReader({ rpcUrl: rpc.url });
    expect(await r.getTransaction(HASH)).toMatchObject({ nonce: 7 });
    expect(await r.txReceipt(HASH)).toBeNull();
    expect(rpc.calls.filter((c) => c.method === "eth_getTransactionReceipt")).toHaveLength(1);
    expect(rpc.calls.some((c) => c.method === "eth_chainId" || c.method === "anvil_nodeInfo")).toBe(false);
  });
});
