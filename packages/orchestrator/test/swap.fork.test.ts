// V-047 against the REAL stack on an anvil Sepolia fork: the real Uniswap v3 pools, QuoterV2 and SwapRouter02, the real simulator
// (eth_simulateV1 + prestate diff + the allowance read), the REAL C++ policy kernel over its socket, and the real Pipeline. Swaps
// 0.01 ETH -> USDC (one approval) and 30 USDC -> ETH (exact approve, then the swap prepared by code), each signed and sent by a
// fresh dev account (the stand-in for MetaMask, as in scripts/e2e.ts) and verified by /signed. Only the planner and the vault are fakes.
// Needs: anvil (ANVIL_BIN or ~/.foundry/bin/anvil), kernel/build/policy-kernel, network access to a Sepolia RPC for the fork.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, createWalletClient, encodeAbiParameters, http, keccak256, pad, parseAbi, toHex, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { KernelClient, type Address, type Intent, type Tx } from "../../shared/src/index.ts";
import { defaultPolicy as vaultDefaultPolicy } from "../../vault/src/vault.ts";
import { KERNEL_BINARY, kernelBinaryExists } from "../../session-daemon/src/kernel.ts";
import { ChainReader, Simulator } from "../../simulator/src/index.ts";
import { SWAP_ROUTER, SwapReader } from "../../simulator/src/swapSim.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { FakeVault } from "./fakes.ts";

const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");
const PORT = 18611;
const URL_ = `http://127.0.0.1:${PORT}`;
const FORK_URL = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238" as Address;
const ready = kernelBinaryExists() && existsSync(ANVIL) && process.env.QUAYLINE_SKIP_FORK !== "1";
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)"]);

const home = mkdtempSync(join(tmpdir(), "quayline-swapfork-"));
let anvil: ChildProcess | undefined, kproc: ChildProcess | undefined, kernel: KernelClient, pub: PublicClient;
const rpc = (m: string, p: unknown[]) => pub.request({ method: m as any, params: p as any });

beforeAll(async () => {
  if (!ready) return;
  anvil = spawn(ANVIL, ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "11155111", "--silent"], { stdio: "ignore" });
  pub = createPublicClient({ chain: sepolia, transport: http(URL_) }) as PublicClient;
  let up = false;
  for (let i = 0; i < 240 && !up; i++) { try { await pub.getBlockNumber(); up = true; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  if (!up) throw new Error("anvil did not start");
  const sock = join(home, "run", "kernel.sock");
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  kproc = spawn(KERNEL_BINARY, ["--socket", sock], { env: { ...process.env, QUAYLINE_HOME: home, QUAYLINE_KERNEL_SOCK: sock }, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100 && !kernel; i++) {
    if (existsSync(sock)) { try { const c = new KernelClient(sock, 5000); await c.ping(); kernel = c; } catch { /* retry */ } }
    if (!kernel) await new Promise((r) => setTimeout(r, 50));
  }
}, 180_000);
afterAll(() => { kernel?.close(); kproc?.kill("SIGTERM"); anvil?.kill("SIGTERM"); rmSync(home, { recursive: true, force: true }); });

describe.skipIf(!ready)("swap on the anvil Sepolia fork through the real kernel and simulator (V-047)", () => {
  it("ETH -> USDC, then USDC -> ETH (approve + swap), signed by the dev account and verified", async () => {
    const key = generatePrivateKey();
    const me = privateKeyToAccount(key);
    const ME = me.address.toLowerCase() as Address;
    await rpc("anvil_setBalance", [ME, toHex(10n ** 18n)]);
    // Sepolia USDC (FiatToken v2.2) keeps balances at mapping slot 9 (contracts/chain.json notes)
    await rpc("anvil_setStorageAt", [USDC, keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [ME, 9n])), pad(toHex(100_000_000n), { size: 32 })]);
    const wallet = createWalletClient({ account: me, chain: sepolia, transport: http(URL_) });
    const vault = new FakeVault();
    vault.pol = vaultDefaultPolicy() as any;
    const clock = { now: Number((await pub.getBlock()).timestamp) };
    let next: Intent = { action: "clarify", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
    const p = new Pipeline({
      kernel, simulator: new Simulator({ forkUrl: URL_ }), chain: new ChainReader({ rpcUrl: URL_ }), vault, swap: new SwapReader(URL_),
      audit: new AuditLogger(mkdtempSync(join(home, "audit-"))), account: () => ME, chainId: 11155111, now: () => clock.now,
      planner: { async plan() { return next; } }, reader: { async read() { return []; } },
    });
    const say = (text: string, i: Partial<Intent>) => { next = { ...next, action: "swap", ...i }; return p.turn({ text }); };
    /** the approval window + the wallet: approve with the typed amount, send the released tx, /signed */
    const signAndSend = async (id: string, typed: string) => {
      // a new (empty) block before approving, as dev-stack mines every 4 s: approve() re-simulates (with the same allowance reads) and
      // the effect, hence the approval id, must be unchanged
      const before = BigInt(await rpc("eth_blockNumber", []) as string);
      await rpc("evm_mine", []);
      expect(BigInt(await rpc("eth_blockNumber", []) as string)).toBeGreaterThan(before);   // (viem caches getBlockNumber)
      const ap = await p.approve(id, typed);
      expect(ap.ok, ap.reason).toBe(true);
      const t = ap.tx as Tx;
      const hash = await wallet.sendTransaction({ to: t.to, value: BigInt(t.value), data: t.data as Hex, gas: BigInt(t.gas), maxFeePerGas: BigInt(t.maxFeePerGas), maxPriorityFeePerGas: BigInt(t.maxPriorityFeePerGas), nonce: Number(t.nonce) });
      const rc = await pub.waitForTransactionReceipt({ hash });
      expect(rc.status).toBe("success");
      clock.now = Number((await pub.getBlock()).timestamp);
      return p.signed(id, { txHash: hash });
    };
    const usdc = () => pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [ME] }) as Promise<bigint>;

    // ---- 0.01 ETH -> USDC: one approval
    const a = await say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" });
    expect(a.status, a.message).toBe("pending_approval");
    const sa = a.approval!.swap!;
    expect(a.approval!.verdict.rule).toBe("SWAP_OK");
    expect(sa).toMatchObject({ step: "swap", steps: 1, testnet: "Testnet price — not a real market price." });
    console.log(`[swap fork] ETH->USDC quote ${sa.quotedOut} USDC (fee ${sa.fee}), minOut ${sa.minOut}, ${sa.rate}`);
    const u0 = await usdc();
    expect((await signAndSend(a.approval!.approvalId, "0.01")).ok).toBe(true);
    const got = (await usdc()) - u0;
    expect(got >= BigInt(Math.round(Number(sa.minOut) * 1e6))).toBe(true);
    expect(vault.ledgerRows[0]).toMatchObject({ token: "0x0000000000000000000000000000000000000000", amount: "10000000000000000", to: SWAP_ROUTER });

    // ---- 30 USDC -> ETH: step 1 exact approve, step 2 prepared by code after step 1 is mined
    const b = await say("swap 30 USDC for ETH", { amount: "30", token: "USDC", token_out: "ETH" });
    expect(b.status, b.message).toBe("pending_approval");
    expect(b.approval!.swap!.step).toBe("approve");
    expect(b.approval!.verdict.rule).toBe("SWAP_APPROVE_OK");
    const s1 = await signAndSend(b.approval!.approvalId, "30");
    expect(s1.ok, s1.reason).toBe(true);
    expect(s1.next, s1.nextError).toMatch(/^0x[0-9a-f]{64}$/);
    const c = p.getApproval(s1.next!)!;
    expect(c.verdict.rule).toBe("SWAP_OK");
    console.log(`[swap fork] USDC->ETH quote ${c.swap!.quotedOut} ETH (fee ${c.swap!.fee}), minOut ${c.swap!.minOut}, ${c.swap!.rate}`);
    const e0 = await pub.getBalance({ address: ME });
    const u1 = await usdc();
    expect((await signAndSend(c.approvalId, "30")).ok).toBe(true);
    expect(u1 - (await usdc())).toBe(30_000_000n);
    expect(await pub.readContract({ address: USDC, abi: ERC20, functionName: "allowance", args: [ME, SWAP_ROUTER] })).toBe(0n);   // nothing left
    expect((await pub.getBalance({ address: ME })) > e0).toBe(true);   // received ETH (more than the gas spent)
    expect(vault.ledgerRows[0]).toMatchObject({ token: USDC, amount: "30000000", to: SWAP_ROUTER });
  }, 300_000);
});
