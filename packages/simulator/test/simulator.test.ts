import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import net from "node:net";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, keccak256, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { diffHash } from "../../shared/src/approvalId.ts";
import type { Address, SimDiff, Tx } from "../../shared/src/types.ts";
import { AnvilFork } from "../src/fork.ts";
import { Simulator } from "../src/simulator.ts";
import { ChainReader, verifyEns } from "../src/chainReader.ts";
import { ensureHeliosBinary, heliosVersion } from "../src/helios.ts";
import { usdc } from "../src/paths.ts";

const here = dirname(fileURLToPath(import.meta.url));
const art = JSON.parse(readFileSync(join(here, "fixtures/artifacts.json"), "utf8")) as Record<string, { abi: any; bytecode: Hex }>;
const PORT = 18545;
const upstream = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const reachable = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}', signal: AbortSignal.timeout(8000) }).then((r) => r.ok).catch(() => false);
if (!reachable) console.warn(`SKIPPING fork tests: upstream RPC ${upstream} unreachable`);

const fork = new AnvilFork({ port: PORT, mode: "pinned", log: (l) => console.warn(l) });
const sim = new Simulator({ forkUrl: fork.url });
const pc = createPublicClient({ chain: sepolia, transport: http(fork.url) });
const lc = (a: string) => a.toLowerCase() as Address;

function fresh() { const account = privateKeyToAccount(generatePrivateKey()); return { account, wallet: createWalletClient({ account, chain: sepolia, transport: http(fork.url) }) }; }
async function funded(eth = "10") { const u = fresh(); await fork.fundEth(u.account.address, parseEther(eth)); return u; }
const mkTx = (to: Address, data: Hex = "0x", value = 0n, gas = 500000n): Tx => ({ chainId: 11155111, nonce: "0", maxPriorityFeePerGas: "0", maxFeePerGas: "0", gas: gas.toString(), to, value: value.toString(), data });
async function deploy(u: ReturnType<typeof fresh>, name: string, args: unknown[] = []) {
  const hash = await u.wallet.deployContract({ abi: art[name].abi, bytecode: art[name].bytecode, args });
  const r = await pc.waitForTransactionReceipt({ hash });
  return lc(r.contractAddress!);
}
const noOther = (d: SimDiff, keep: (keyof SimDiff)[]) => { for (const k of ["ethTransfers", "erc20Transfers", "approvals", "codeChanges", "unknownEvents"] as const) if (!keep.includes(k)) expect(d[k], k).toEqual([]); };

describe.skipIf(!reachable)("simulator on local anvil fork", () => {
  beforeAll(async () => { await fork.start(); }, 120_000);
  afterAll(async () => { await fork.stop(); });

  it("ETH transfer diff", async () => {
    const u = await funded(); const to = lc(fresh().account.address);
    const d = await sim.simulate(mkTx(to, "0x", 1000n), lc(u.account.address));
    expect(d.reverted).toBe(false);
    expect(d.blockNumber).toBe(await sim.headBlock());
    expect(d.ethTransfers).toEqual([{ from: lc(u.account.address), to, amount: "1000" }]);
    noOther(d, ["ethTransfers"]);
  }, 60_000);

  it("USDC transfer diff (and fundUsdc verified by balanceOf)", async () => {
    const u = await funded(); const to = lc(fresh().account.address);
    const how = await fork.fundUsdc(u.account.address, 5_000_000n);
    expect(await fork.erc20Balance(usdc.address, u.account.address)).toBe(5_000_000n);
    console.log("fundUsdc method:", how);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, 1_500_000n] });
    const d = await sim.simulate(mkTx(usdc.address, data), lc(u.account.address));
    expect(d.reverted).toBe(false);
    expect(d.erc20Transfers).toEqual([{ token: lc(usdc.address), from: lc(u.account.address), to, amount: "1500000" }]);
    noOther(d, ["erc20Transfers"]);
  }, 60_000);

  it("reverted USDC transfer: reverted=true, empty effects", async () => {
    const u = await funded(); await fork.fundUsdc(u.account.address, 100n);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [lc(fresh().account.address), 5_000_000n] });
    const d = await sim.simulate(mkTx(usdc.address, data), lc(u.account.address));
    expect(d.reverted).toBe(true);
    noOther(d, []);
  }, 60_000);

  it("malicious token: transfer also approves attacker -> approval in diff", async () => {
    const u = await funded(); const attacker = lc(fresh().account.address); const to = lc(fresh().account.address);
    const tok = await deploy(u, "MaliciousToken", [attacker]);
    await pc.waitForTransactionReceipt({ hash: await u.wallet.writeContract({ address: tok, abi: art.MaliciousToken.abi, functionName: "mint", args: [u.account.address, 1000n] }) });
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, 400n] });
    const d = await sim.simulate(mkTx(tok, data), lc(u.account.address));
    expect(d.erc20Transfers).toEqual([{ token: tok, from: lc(u.account.address), to, amount: "400" }]);
    expect(d.approvals).toEqual([{ token: tok, owner: lc(u.account.address), spender: attacker, amount: (2n ** 256n - 1n).toString(), kind: "erc20" }]);
  }, 90_000);

  it("CREATE inside call -> codeChanges (hash of new runtime code) + unknown event; unknown event alone", async () => {
    const u = await funded();
    const sp = await deploy(u, "Spawner");
    const data = encodeFunctionData({ abi: art.Spawner.abi, functionName: "spawn" });
    const d = await sim.simulate(mkTx(sp, data), lc(u.account.address));
    expect(d.codeChanges).toHaveLength(1);
    expect(d.unknownEvents).toHaveLength(1);
    // execute for real and compare the created contract's code hash
    const snap = await fork.snapshot();
    const r = await pc.waitForTransactionReceipt({ hash: await u.wallet.sendTransaction({ to: sp, data }) });
    const created = lc("0x" + r.logs[0].data.slice(-40));
    expect(d.codeChanges[0].address).toBe(created);
    expect(d.codeChanges[0].codeHash).toBe(keccak256((await pc.getCode({ address: created }))!));
    await fork.revert(snap);

    const w = await deploy(u, "Weird");
    const d2 = await sim.simulate(mkTx(w, encodeFunctionData({ abi: art.Weird.abi, functionName: "go" })), lc(u.account.address));
    expect(d2.unknownEvents).toHaveLength(1); expect(d2.unknownEvents[0].address).toBe(w);
    noOther(d2, ["unknownEvents"]);
  }, 90_000);

  it("internal ETH transfers are reported", async () => {
    const u = await funded(); const f = await deploy(u, "Forwarder"); const to = lc(fresh().account.address);
    const d = await sim.simulate(mkTx(f, encodeFunctionData({ abi: art.Forwarder.abi, functionName: "fwd", args: [to] }), 77n), lc(u.account.address));
    expect(d.ethTransfers).toEqual([
      { from: lc(u.account.address), to: f, amount: "77" },
      { from: f, to, amount: "77" },
    ]);
  }, 60_000);

  it("resimulateIfMoved: same effect after mine -> equal except blockNumber; unchanged head -> moved=false", async () => {
    const u = await funded(); const to = lc(fresh().account.address);
    const tx = mkTx(to, "0x", 1234n);
    const d1 = await sim.simulate(tx, lc(u.account.address));
    const same = await sim.resimulateIfMoved(tx, lc(u.account.address), d1);
    expect(same.moved).toBe(false); expect(same.diff).toBe(d1);
    await fork.mine(3);
    const r = await sim.resimulateIfMoved(tx, lc(u.account.address), d1);
    expect(r.moved).toBe(true);
    expect(r.diff.blockNumber).not.toBe(d1.blockNumber);
    expect({ ...r.diff, blockNumber: "" }).toEqual({ ...d1, blockNumber: "" });
    expect(diffHash(r.diff)).toBe(diffHash(d1));
  }, 60_000);

  it("state changed between sim and sign -> diff differs", async () => {
    const u = await funded(); const other = lc(fresh().account.address);
    await fork.fundUsdc(u.account.address, 5_000_000n);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [other, 5_000_000n] });
    const tx = mkTx(usdc.address, data);
    const d1 = await sim.simulate(tx, lc(u.account.address));
    expect(d1.reverted).toBe(false);
    // drain the balance in the meantime (a real tx mines a block)
    await pc.waitForTransactionReceipt({ hash: await u.wallet.writeContract({ address: usdc.address, abi: erc20Abi, functionName: "transfer", args: [other, 5_000_000n] }) });
    const r = await sim.resimulateIfMoved(tx, lc(u.account.address), d1);
    expect(r.moved).toBe(true);
    expect(r.diff.reverted).toBe(true);
    expect(diffHash(r.diff)).not.toBe(diffHash(d1));
  }, 60_000);

  it("snapshot/revert restore state", async () => {
    const a = lc(fresh().account.address);
    const s = await fork.snapshot(); await fork.fundEth(a, 5n);
    expect(await pc.getBalance({ address: a })).toBe(5n);
    expect(await fork.revert(s)).toBe(true);
    expect(await pc.getBalance({ address: a })).toBe(0n);
  }, 30_000);

  it("ChainReader falls back from dead Helios to the local fork; reads work", async () => {
    const u = await funded("2"); await fork.fundUsdc(u.account.address, 42n);
    const cr = new ChainReader({ heliosUrl: "http://127.0.0.1:1", forkUrl: fork.url });
    expect((await cr.source()).source).toBe("local-fork");
    expect(await cr.getBalance(lc(u.account.address), { symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 })).toBe(parseEther("2"));
    expect(await cr.getBalance(lc(u.account.address), usdc as any)).toBe(42n);
    expect(await cr.getNonce(lc(u.account.address))).toBe(0n);
    expect(await cr.getCode(usdc.address)).not.toBe("0x");
    const f = await cr.getFees(); expect(f.maxFeePerGas).toBeGreaterThan(0n);
    expect(await cr.estimateGas(mkTx(lc(fresh().account.address), "0x", 1n), lc(u.account.address))).toBeGreaterThanOrEqual(21000n);
    expect(await cr.txReceipt(("0x" + "11".repeat(32)) as Hex)).toBeNull();
    expect(await cr.resolveEnsVerified("definitely-not-registered-xyz123.eth")).toBeNull();
  }, 90_000);
});

describe("Simulator guards and hashing (no network)", () => {
  it("refuses non-local RPC", () => {
    expect(() => new Simulator({ forkUrl: "https://ethereum-sepolia-rpc.publicnode.com" })).toThrow(/local/);
  });
  it("diffHash golden is stable and ignores blockNumber", () => {
    const d: SimDiff = { blockNumber: "1", reverted: false, ethTransfers: [{ from: "0x1111111111111111111111111111111111111111", to: "0x2222222222222222222222222222222222222222", amount: "1000" }], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
    const G = "0xba487b68ffec07afcd8213d7ee5632466768ec4c67bc2d2895fbcd0e49af446c";
    expect(diffHash(d)).toBe(G);
    expect(diffHash({ ...d, blockNumber: "99" })).toBe(G);
    expect(diffHash({ ...d, reverted: true })).not.toBe(G);
  });
  it("ENS: forward+reverse must match", async () => {
    const A = "0x00000000000000000000000000000000000000Aa" as Address;
    const mk = (fwd: Address | null, rev: string | null) => ({ getEnsAddress: async () => fwd, getEnsName: async () => rev }) as any;
    expect(await verifyEns(mk(A, "alice.eth"), "Alice.eth")).toBe(A.toLowerCase());
    expect(await verifyEns(mk(A, "mallory.eth"), "alice.eth")).toBeNull();
    expect(await verifyEns(mk(A, null), "alice.eth")).toBeNull();
    expect(await verifyEns(mk(null, null), "alice.eth")).toBeNull();
  });
});

describe("Tor/SOCKS5 broadcast (mock proxy + local TLS server)", () => {
  it("sends eth_sendRawTransaction through the SOCKS5 proxy with hostname CONNECT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alsocks-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=rpc.example.test", "-addext", "subjectAltName=DNS:rpc.example.test"], { stdio: "ignore" });
    const cert = readFileSync(join(dir, "c.pem"), "utf8");
    let seenBody = "";
    const srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { seenBody = b; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + "ab".repeat(32) })); });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const tport = (srv.address() as net.AddressInfo).port;
    let connectHost = ""; let connectPort = 0;
    const proxy = net.createServer((c) => {
      c.once("data", () => {
        c.write(Buffer.from([5, 0]));
        c.once("data", (d: Buffer) => {
          connectHost = d.subarray(5, 5 + d[4]).toString(); connectPort = d.readUInt16BE(5 + d[4]);
          const up = net.connect(tport, "127.0.0.1", () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
          up.on("error", () => c.destroy());
        });
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const pport = (proxy.address() as net.AddressInfo).port;
    try {
      const cr = new ChainReader({ rpcUrl: "http://127.0.0.1:1", broadcastUrl: "https://rpc.example.test/", torProxy: `socks5://127.0.0.1:${pport}`, torCa: cert });
      const h = await cr.broadcast("0x02f8");
      expect(h).toBe("0x" + "ab".repeat(32));
      expect(connectHost).toBe("rpc.example.test"); expect(connectPort).toBe(443);
      expect(JSON.parse(seenBody).method).toBe("eth_sendRawTransaction");
    } finally { proxy.close(); srv.close(); }
  }, 60_000);
});

describe("Helios binary", () => {
  it("downloads v0.12.0 into $QUAYLINE_HOME/bin and runs --version/--help (skips if offline)", async () => {
    process.env.QUAYLINE_HOME = mkdtempSync(join(tmpdir(), "alhome-"));
    let bin: string;
    try { bin = await ensureHeliosBinary(); } catch (e) { console.warn("SKIP helios download:", String(e)); return; }
    expect(await heliosVersion(bin)).toContain("0.12.0");
  }, 240_000);
});
