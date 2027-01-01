// AnvilFork: spawn/stop a local anvil fork of Sepolia (PDF "When and where simulation runs").
import { spawn, type ChildProcess } from "node:child_process";
import { encodeAbiParameters, keccak256, pad, toHex, type Address, type Hex } from "viem";
import { anvilBin, chainConfig, usdc } from "./paths.ts";
import { rpcCall, sleep } from "./rpc.ts";

export type ForkMode = "pinned" | "latest" | number;

export interface AnvilForkOptions {
  port: number;
  /** Upstream RPC. Default: $SEPOLIA_RPC_URL, else contracts/chain.json forkUrlDefault. */
  forkUrl?: string;
  /** Point the fork's upstream at a Helios endpoint (default http://127.0.0.1:8547), overriding forkUrl. */
  upstreamHelios?: boolean | string;
  /** "pinned" = chain.json pinnedForkBlock (test mode); "latest" = live mode; or an explicit block number. */
  mode?: ForkMode;
    chainId?: number;
  readyTimeoutMs?: number;
  log?: (line: string) => void;
}

export class AnvilFork {
  readonly port: number;
  readonly url: string;
  /** Block the fork was actually pinned to (undefined in latest mode until started). */
  forkBlock?: number;
  /** True if "pinned" mode had to fall back to a recent block because upstream pruned the pinned state. */
  usedPinnedFallback = false;
  upstream: string;
  private proc?: ChildProcess;
  private outBuf = "";

  constructor(private opts: AnvilForkOptions) {
    this.port = opts.port;
    this.url = `http://127.0.0.1:${opts.port}`;
    this.upstream = opts.upstreamHelios
      ? typeof opts.upstreamHelios === "string" ? opts.upstreamHelios : "http://127.0.0.1:8547"
      : opts.forkUrl ?? process.env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault;
  }

  async start(): Promise<void> {
    const mode = this.opts.mode ?? "latest";
    if (mode === "latest") return this.spawnAt(undefined);
    if (typeof mode === "number") return this.spawnAt(mode);
    // pinned (test mode): the public RPC is not archive, so the pinned block is only usable with an archive
    // upstream ($SEPOLIA_ARCHIVE_RPC_URL). Without one we fork the head (documented, reproducible per-run only).
    const archive = process.env.SEPOLIA_ARCHIVE_RPC_URL;
    if (archive) { this.upstream = archive; return this.spawnAt(chainConfig.pinnedForkBlock); }
    this.usedPinnedFallback = true;
    this.opts.log?.("no SEPOLIA_ARCHIVE_RPC_URL: pinned block unavailable on non-archive RPC; forking head");
    return this.spawnAt(undefined);
  }

  private async spawnAt(block: number | undefined): Promise<void> {
    await this.stop();
    this.outBuf = "";
    const args = ["--fork-url", this.upstream, "--chain-id", String(this.opts.chainId ?? chainConfig.chainId), "--port", String(this.port), "--host", "127.0.0.1"];
    if (block !== undefined) args.push("--fork-block-number", String(block));
    const p = spawn(anvilBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = p;
    let exited: number | null | undefined;
    const onData = (d: Buffer) => { this.outBuf = (this.outBuf + d.toString()).slice(-8000); };
    p.stdout!.on("data", onData); p.stderr!.on("data", onData);
    p.on("exit", (c) => { exited = c ?? -1; });
    const deadline = Date.now() + (this.opts.readyTimeoutMs ?? 60_000);
    while (Date.now() < deadline) {
      if (exited !== undefined) { this.proc = undefined; throw new Error(`anvil exited (${exited}): ${this.outBuf.slice(-600)}`); }
      try {
        const n = await rpcCall<string>(this.url, "eth_blockNumber", [], 2000);
        this.forkBlock = block ?? Number(BigInt(n));
        return;
      } catch { await sleep(250); }
    }
    await this.stop();
    throw new Error(`anvil not ready within timeout: ${this.outBuf.slice(-600)}`);
  }

  async stop(): Promise<void> {
    const p = this.proc;
    if (!p) return;
    this.proc = undefined;
    if (p.exitCode !== null) return;
    await new Promise<void>((res) => {
      const t = setTimeout(() => { p.kill("SIGKILL"); }, 3000);
      p.once("exit", () => { clearTimeout(t); res(); });
      p.kill("SIGTERM");
    });
  }

  get running(): boolean { return !!this.proc && this.proc.exitCode === null; }

  rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> { return rpcCall<T>(this.url, method, params); }

  // ---------------- test helpers ----------------
  async fundEth(addr: Address, wei: bigint): Promise<void> { await this.rpc("anvil_setBalance", [addr, toHex(wei)]); }

  async erc20Balance(token: Address, owner: Address): Promise<bigint> {
    const data = ("0x70a08231" + pad(owner, { size: 32 }).slice(2)) as Hex;
    return BigInt(await this.rpc<string>("eth_call", [{ to: token, data }, "latest"]));
  }

  /**
   * Give `addr` exactly `amount` USDC (base units). Method 1: anvil_dealERC20 (works on anvil 1.9).
   * Method 2 (fallback): brute-force the balances mapping slot (keccak(addr . slot)) with anvil_setStorageAt,
   * verified by balanceOf. Returns the method used.
   */
  async fundUsdc(addr: Address, amount: bigint, token: Address = usdc.address): Promise<"anvil_dealERC20" | `storage-slot-${number}`> {
    try {
      await this.rpc("anvil_dealERC20", [addr, token, toHex(amount)]);
      if ((await this.erc20Balance(token, addr)) === amount) return "anvil_dealERC20";
    } catch { /* fall through */ }
    for (const slot of [9, ...Array.from({ length: 30 }, (_, i) => i).filter((i) => i !== 9)]) {
      const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [addr, BigInt(slot)]));
      const prev = await this.rpc<Hex>("eth_getStorageAt", [token, key, "latest"]);
      await this.rpc("anvil_setStorageAt", [token, key, pad(toHex(amount), { size: 32 })]);
      if ((await this.erc20Balance(token, addr)) === amount) return `storage-slot-${slot}`;
      await this.rpc("anvil_setStorageAt", [token, key, pad(prev, { size: 32 })]);
    }
    throw new Error("could not fund USDC: no working method");
  }

  async mine(n = 1): Promise<void> { await this.rpc("anvil_mine", [toHex(n)]); }
  async snapshot(): Promise<Hex> { return this.rpc<Hex>("evm_snapshot"); }
  async revert(id: Hex): Promise<boolean> { return this.rpc<boolean>("evm_revert", [id]); }
}
