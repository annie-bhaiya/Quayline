// ChainReader: verified-where-possible reads, ENS forward+reverse verification, broadcast (optional Tor).
//
// Provider selection (first that works): explicit rpcUrl / $QUAYLINE_RPC_URL  ->  Helios (127.0.0.1:8547)
//   ->  local anvil fork  ->  PUBLIC RPC (documented leak: that provider sees every address we read).
import { createPublicClient, http, erc20Abi, type PublicClient, type Hex } from "viem";
import { sepolia } from "viem/chains";
import type { Address, ChainReaderApi, SentTx, Token, Tx } from "../../shared/src/index.ts";
import { chainConfig } from "./paths.ts";
import { DEFAULT_HELIOS_PORT, heliosHealthy } from "./helios.ts";
import { rpcCall, sleep } from "./rpc.ts";
import { isLocalUrl } from "./simulator.ts";
import { parseProxy, postJsonViaSocks } from "./socks.ts";

export type ReadSource = "explicit" | "helios" | "local-fork" | "public-rpc-LEAK";

export interface ChainReaderOptions {
  /** Force a specific read RPC (also $QUAYLINE_RPC_URL). */
  rpcUrl?: string;
  heliosUrl?: string;     // default http://127.0.0.1:8547
  forkUrl?: string;       // local anvil fork URL, if one is running
  publicUrl?: string;     // last resort, default $SEPOLIA_RPC_URL or chain.json default
  /** Where broadcast goes. Default: $QUAYLINE_BROADCAST_RPC, else the public RPC for real chains / the read RPC if local. */
  broadcastUrl?: string;
  /** socks5://127.0.0.1:9050; default $QUAYLINE_TOR_PROXY. */
  torProxy?: string;
  /** PEM CA for the proxied TLS connection (tests only). */
  torCa?: string;
  /** Live Sepolia (scripts/dev-stack.ts --live): reads are the real chain's. Pass no `forkUrl` with it, so the selection above is
   *  explicit / $QUAYLINE_RPC_URL -> Helios -> public ($SEPOLIA_RPC_URL or chain.json default). Adds: the selected RPC must serve `chainId`
   *  and must not be an anvil node (checked once; a failed check is not cached, the next read retries); fees get EIP-1559
   *  headroom for the time an approval is open; the post-signature lookup (`txReceipt`, `getTransaction`) waits for the
   *  transaction to be MINED instead of answering at once. */
  live?: LiveReadOptions;
}
export interface LiveReadOptions {
  chainId: number;
  /** maxFeePerGas = baseFee x this + priority fee (viem's default is 1.2). Default 2. */
  baseFeeMultiplier?: number;
  /** How long `txReceipt` waits for the receipt (default 180 s) and the poll interval (default 3 s). */
  txWaitMs?: number;
  pollMs?: number;
  /** `getTransaction` attempts for a hash whose receipt exists but whose tx a load-balanced RPC does not show mined yet (default 5). */
  lookupAttempts?: number;
}

export class ChainReader implements ChainReaderApi {
  private resolved?: Promise<{ url: string; source: ReadSource; client: PublicClient }>;
  constructor(private opts: ChainReaderOptions = {}) {}

  /** Which backend serves reads (and therefore what leaks). */
  async source(): Promise<{ url: string; source: ReadSource }> {
    const { url, source } = await this.provider();
    return { url, source };
  }

  private provider() {
    if (this.resolved) return this.resolved;
    const p = (async () => {
      const explicit = this.opts.rpcUrl ?? process.env.QUAYLINE_RPC_URL;
      const helios = this.opts.heliosUrl ?? `http://127.0.0.1:${DEFAULT_HELIOS_PORT}`;
      let url: string, source: ReadSource;
      if (explicit) { url = explicit; source = "explicit"; }
      else if (await heliosHealthy(helios)) { url = helios; source = "helios"; }
      else if (this.opts.forkUrl && (await heliosHealthy(this.opts.forkUrl))) { url = this.opts.forkUrl; source = "local-fork"; }
      else { url = this.opts.publicUrl ?? process.env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault; source = "public-rpc-LEAK"; }
      const live = this.opts.live;
      if (!live) return { url, source, client: createPublicClient({ chain: sepolia, transport: http(url) }) as PublicClient };
      const client = createPublicClient({ chain: { ...sepolia, fees: { baseFeeMultiplier: live.baseFeeMultiplier ?? 2 } }, transport: http(url) }) as PublicClient;
      const id = Number(BigInt(await rpcCall<string>(url, "eth_chainId", [], 10_000)));
      if (id !== live.chainId) throw new Error(`live reads: the ${source} RPC serves chain ${id}, not ${live.chainId}; refusing to read from it`);
      if (await isAnvil(url)) throw new Error(`live reads: the ${source} RPC is an anvil node (a local fork), not the live chain; refusing to read from it`);
      return { url, source, client };
    })();
    this.resolved = p;
    p.catch(() => { if (this.resolved === p) this.resolved = undefined; });   // a failed live check is not cached
    return p;
  }
  private async client() { return (await this.provider()).client; }

  async getBalance(address: Address, token: Token): Promise<bigint> {
    const c = await this.client();
    if (BigInt(token.address) === 0n) return c.getBalance({ address });
    return c.readContract({ address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  }
  async getNonce(address: Address): Promise<bigint> { return BigInt(await (await this.client()).getTransactionCount({ address, blockTag: "pending" })); }
  async getMinedNonce(address: Address): Promise<bigint> { return BigInt(await (await this.client()).getTransactionCount({ address, blockTag: "latest" })); }
  async blockNumber(): Promise<bigint> { return (await this.client()).getBlockNumber(); }
  /** V-052: mined txs from `from` in [fromBlock, toBlock], read block by block (10 at a time). */
  async sentTxs(from: Address, fromBlock: bigint, toBlock: bigint): Promise<SentTx[]> {
    const c = await this.client(), who = from.toLowerCase(), out: SentTx[] = [];
    for (let b = fromBlock; b <= toBlock; b += 10n) {
      const nums: bigint[] = []; for (let i = b; i <= toBlock && i < b + 10n; i++) nums.push(i);
      const blocks = await Promise.all(nums.map((n) => c.getBlock({ blockNumber: n, includeTransactions: true })));
      for (const blk of blocks) for (const t of blk.transactions) {
        if (typeof t === "string" || t.from.toLowerCase() !== who) continue;
        out.push({ hash: t.hash, from: who as Address, to: (t.to?.toLowerCase() as Address | undefined) ?? null, value: t.value, input: t.input as Hex, nonce: t.nonce, ...(t.chainId !== undefined ? { chainId: t.chainId } : {}), blockNumber: blk.number! });
      }
    }
    return out;
  }
  async getFees() {
    const f = await (await this.client()).estimateFeesPerGas();
    return { maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas! };
  }
  async estimateGas(tx: Tx, from: Address): Promise<bigint> {
    return (await this.client()).estimateGas({ account: from, to: tx.to, value: BigInt(tx.value), data: tx.data });
  }
  async getCode(address: Address): Promise<Hex> { return ((await (await this.client()).getCode({ address })) ?? "0x") as Hex; }
  /** V-046: plain eth_call at the latest block (NFT ownership checks). Reverts throw. */
  async call(to: Address, data: Hex): Promise<Hex> { return ((await (await this.client()).call({ to, data, blockTag: "latest" })).data ?? "0x") as Hex; }

  /** Forward resolve AND reverse resolve must agree (case-insensitive name compare); else null. */
  async resolveEnsVerified(name: string): Promise<Address | null> {
    return verifyEns(await this.client(), name);
  }

  async broadcast(signedTx: Hex): Promise<Hex> {
    const { url: readUrl } = await this.provider();
    const url = this.opts.broadcastUrl ?? process.env.QUAYLINE_BROADCAST_RPC ?? readUrl;
    const proxy = this.opts.torProxy ?? process.env.QUAYLINE_TOR_PROXY;
    if (proxy && !isLocalUrl(url)) {
      const j = (await postJsonViaSocks(parseProxy(proxy), url, { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [signedTx] }, { ca: this.opts.torCa })) as { result?: Hex; error?: { message: string } };
      if (j.error) throw new Error(`eth_sendRawTransaction: ${j.error.message}`);
      return j.result!;
    }
    return rpcCall<Hex>(url, "eth_sendRawTransaction", [signedTx]);
  }

  /** Live mode: only a MINED transaction is returned (a pending one is not, so it can never be reported as mined), with a few
   *  retries for a load-balanced RPC whose nodes disagree for a moment. */
  async getTransaction(hash: Hex) {
    const live = this.opts.live;
    const attempts = live ? Math.max(1, live.lookupAttempts ?? 5) : 1;
    for (let i = 0; i < attempts; i++) {
      try {
        const t = await (await this.client()).getTransaction({ hash });
        if (!live || t.blockNumber != null) return { from: t.from.toLowerCase() as Address, to: (t.to?.toLowerCase() as Address | undefined) ?? null, value: t.value, input: t.input as Hex, nonce: t.nonce, chainId: t.chainId };
      } catch { if (!live) return null; }
      if (i + 1 < attempts) await sleep(live!.pollMs ?? 3000);
    }
    return null;
  }

  /** Live mode: waits (polling) until the transaction is mined, up to `txWaitMs`; null if it is not mined by then. */
  async txReceipt(hash: Hex) {
    const live = this.opts.live;
    const end = Date.now() + (live?.txWaitMs ?? 180_000);
    for (;;) {
      try {
        const r = await (await this.client()).getTransactionReceipt({ hash });
        return { status: r.status, blockNumber: r.blockNumber };
      } catch { if (!live) return null; }
      if (Date.now() >= end) return null;
      await sleep(Math.min(live.pollMs ?? 3000, Math.max(0, end - Date.now())));
    }
  }
}

/** True if `url` answers anvil's own anvil_nodeInfo (i.e. it is a local fork, not the chain itself). */
async function isAnvil(url: string): Promise<boolean> {
  try { await rpcCall(url, "anvil_nodeInfo", [], 5_000); return true; } catch { return false; }
}

/** Forward + reverse ENS check against any viem-like client. Null unless the reverse record names `name`. */
export async function verifyEns(c: Pick<PublicClient, "getEnsAddress" | "getEnsName">, name: string): Promise<Address | null> {
  try {
    const addr = await c.getEnsAddress({ name });
    if (!addr || BigInt(addr) === 0n) return null;
    const rev = await c.getEnsName({ address: addr });
    if (!rev || rev.toLowerCase() !== name.toLowerCase()) return null;
    return addr.toLowerCase() as Address;
  } catch { return null; }
}
