// V-046 on a real anvil Sepolia fork: a minimal ERC-721 (fixtures/testnft.json) is deployed and minted to a funded dev account; then
// the REAL pipeline (real C++ kernel, real Simulator, real ChainReader) checks ownership, builds safeTransferFrom, simulates it (the
// diff must carry the ERC-721 Transfer log and ownerOf after), and the approved tx is signed (a local key standing in for MetaMask),
// mined and confirmed through /signed. Also: the import check, and an ERC-20-style approve of the NFT refused by the kernel's decode.
// Needs: anvil (ANVIL_BIN or ~/.foundry/bin/anvil), kernel/build/policy-kernel, network access to a Sepolia RPC for the fork.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, getAddress, http, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelClient, type Address, type Intent } from "../../shared/src/index.ts";
import { ChainReader } from "../../simulator/src/chainReader.ts";
import { Simulator } from "../../simulator/src/simulator.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline, TOR_SETTING } from "../src/pipeline.ts";
import { FakeVault } from "./fakes.ts";

const BIN = fileURLToPath(new URL("../../../kernel/build/policy-kernel", import.meta.url));
const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), ".foundry/bin/anvil");
const FORK_URL = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const PORT = 18549;
const URL_ = `http://127.0.0.1:${PORT}`;
const art = JSON.parse(readFileSync(new URL("./fixtures/testnft.json", import.meta.url), "utf8")) as { abi: any; bytecode: Hex };
const reachable = existsSync(BIN) && existsSync(ANVIL) && await fetch(FORK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}', signal: AbortSignal.timeout(8000) }).then((r) => r.ok).catch(() => false);
if (!reachable) console.warn("SKIPPING NFT fork test: needs anvil, the kernel binary and a reachable Sepolia RPC");
const I = (p: Partial<Intent>): Intent => ({ action: "nft_transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, collection: null, token_id: null, ...p });
const rpc = async (method: string, params: unknown[]) => (await (await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;

describe.skipIf(!reachable)("NFT send and import on an anvil Sepolia fork (real kernel, simulator, chain reader)", () => {
  let anvil: ChildProcess; let kproc: ChildProcess; let dir = ""; let kernel: KernelClient;
  const user = privateKeyToAccount(generatePrivateKey());
  const ME = user.address.toLowerCase() as Address;
  const BOB = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
  const wallet = createWalletClient({ account: user, chain: sepolia, transport: http(URL_) });
  const pc = createPublicClient({ chain: sepolia, transport: http(URL_) });
  let coll: Address; let p: Pipeline; let vault: FakeVault;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "quayline-nftfork-"));
    // never deploy to someone else's node: the port must be free before our anvil starts
    if (await rpc("eth_blockNumber", []).then(() => true, () => false)) throw new Error(`port ${PORT} is already in use`);
    anvil = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "11155111", "--silent"], { stdio: "ignore" });
    let exited: number | null = null; anvil.on("exit", (c) => { exited = c ?? -1; });
    let up = false;
    for (let i = 0; i < 240 && !up && exited === null; i++) { try { up = !!(await rpc("eth_blockNumber", [])); } catch { /* starting */ } if (!up) await new Promise((r) => setTimeout(r, 250)); }
    if (!up) throw new Error(`anvil did not start (exit code ${exited})`);
    if (exited !== null) throw new Error("our anvil exited; something else answered on the port");
    const sock = join(dir, "k.sock");
    kproc = spawn(BIN, ["--socket", sock], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    kernel = new KernelClient(sock);
    await rpc("anvil_setBalance", [ME, "0x" + parseEther("10").toString(16)]);
    const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [ME, 42n] });
    coll = (await pc.waitForTransactionReceipt({ hash })).contractAddress!.toLowerCase() as Address;
    vault = new FakeVault();
    vault.setSetting(TOR_SETTING, "0");
    vault.addContact({ id: "contact:bob", label: "Bob", address: BOB });
    p = new Pipeline({
      kernel, simulator: new Simulator({ forkUrl: URL_ }), chain: new ChainReader({ rpcUrl: URL_ }), vault,
      audit: new AuditLogger(join(dir, "home")), account: () => ME, chainId: 11155111,
      planner: { async plan() { throw new Error("not used"); } }, reader: { async read() { return []; } },
    });
  }, 180_000);
  afterAll(() => { anvil?.kill("SIGKILL"); kproc?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

  it("import check reads ownership from the chain; the contract's bidi-laden name is cleaned", async () => {
    const r = await p.nftImport("t", I({ action: "nft_import", collection: coll, token_id: "42" }));
    expect(r.status).toBe("explained");
    expect(r.nftImport).toMatchObject({ standard: "ERC721", collection: getAddress(coll), tokenId: "42", owner: getAddress(ME), name: "TestApes", symbol: "TAPE" });
    expect((await p.nftImport("t", I({ action: "nft_import", collection: coll, token_id: "43" }))).verdict?.rule).toBe("NFT_NOT_OWNED");
  }, 60_000);

  it("send to a saved contact: simulated diff = exactly this NFT moving (log + ownerOf after); approve, sign, mine, /signed", async () => {
    const t = await p.agentIntent({ intent: I({ to: "contact:bob", collection: getAddress(coll), token_id: "42" }), skill: "propose_nft_transfer" });
    expect(t.status, t.message).toBe("pending_approval");
    const a = t.approval!;
    expect(a.verdict).toMatchObject({ kind: "CONFIRM", rule: "NFT_TRANSFER_CONFIRM" });
    expect(a.tx).toMatchObject({ to: coll, value: "0" });
    const step = (t.trace ?? []).find((s) => s.step === "simulate" && s.status === "done");
    const diff = step?.detail as any;
    expect(diff.nftTransfers).toEqual([{ token: coll, from: ME, to: BOB, tokenId: "42", ownerAfter: BOB }]);
    expect(diff.approvals).toEqual([{ token: coll, owner: ME, spender: "0x0000000000000000000000000000000000000000", amount: "42", kind: "erc721" }]);
    expect([diff.ethTransfers, diff.erc20Transfers, diff.codeChanges, diff.unknownEvents]).toEqual([[], [], [], []]);
    expect((await p.approve(a.approvalId, "41")).ok).toBe(false);
    const ok = await p.approve(a.approvalId, "42");
    expect(ok.ok, ok.reason).toBe(true);
    const tx = ok.tx!;
    const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: 0n, gas: BigInt(tx.gas), nonce: Number(tx.nonce), maxFeePerGas: BigInt(tx.maxFeePerGas), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas) });
    await pc.waitForTransactionReceipt({ hash });
    expect((await p.signed(a.approvalId, { txHash: hash })).ok).toBe(true);
    const owner = await pc.readContract({ address: coll, abi: art.abi, functionName: "ownerOf", args: [42n] }) as string;
    expect(owner.toLowerCase()).toBe(BOB);
    // now it is Bob's: a second send is refused before anything is built
    const again = await p.agentIntent({ intent: I({ to: "contact:bob", collection: getAddress(coll), token_id: "42" }), skill: "propose_nft_transfer" });
    expect(again.verdict?.rule).toBe("NFT_NOT_OWNED");
  }, 120_000);

  it("the kernel's decode refuses an NFT approve and setApprovalForAll on the collection", async () => {
    const w = (a: string) => a.slice(2).padStart(64, "0");
    const ap = await kernel.decode({ kind: "tx", payload: { to: coll, value: "0", data: "0x095ea7b3" + w(BOB) + (42).toString(16).padStart(64, "0") }, policy: { ...vault.policy(), book: [] } as any });
    expect(ap.blocked).toBe(true);
    const all = await kernel.decode({ kind: "tx", payload: { to: coll, value: "0", data: "0xa22cb465" + w(BOB) + "1".padStart(64, "0") } });
    expect(all).toMatchObject({ blocked: true, rule: "BLOCKED_SIGNATURE_TYPE" });
  }, 30_000);
});
