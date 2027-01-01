// Which chain the orchestrator reads and where it simulates.
//  fork (default): scripts/dev-stack.ts funds a dev/user account on a local anvil fork of Sepolia and points every read at it
//    (QUAYLINE_FORK_URL = QUAYLINE_RPC_URL = the fork); MetaMask is pointed at the fork too.
//  live (QUAYLINE_LIVE=1, set by `scripts/dev-stack.ts --live`): nothing is funded or faked. Balances, nonce, fees, gas, ENS and the
//    post-signature lookup come from live Sepolia through ChainReader's own selection (QUAYLINE_RPC_URL -> Helios :8547 -> public
//    $SEPOLIA_RPC_URL / chain.json default; never the fork, never an anvil node, chain id checked). Simulation stays on the local
//    fork, which follows the Sepolia head (anvil_reset before each simulation). Mode B (session daemon) is off.
import { ChainReader, Simulator, type ChainReaderOptions, type SimulatorOptions } from "../../simulator/src/index.ts";
import { chainConfig } from "../../simulator/src/paths.ts";

export const SEPOLIA_CHAIN_ID = 11155111;
/** Live reads: 2x base fee headroom (an approval stays open up to its TTL), wait up to 180 s for the tx to be mined after MetaMask returns. */
export const LIVE_READS = { chainId: SEPOLIA_CHAIN_ID, baseFeeMultiplier: 2, txWaitMs: 180_000, pollMs: 3_000 } as const;

type Env = Record<string, string | undefined>;
export const isLive = (env: Env = process.env): boolean => env.QUAYLINE_LIVE === "1";

export function chainOptions(env: Env = process.env): { live: boolean; forkUrl: string; sim: SimulatorOptions; reads: ChainReaderOptions } {
  const forkUrl = env.QUAYLINE_FORK_URL ?? "http://127.0.0.1:8545";
  if (!isLive(env)) return { live: false, forkUrl, sim: { forkUrl }, reads: { forkUrl } };
  const upstreamUrl = env.QUAYLINE_FORK_UPSTREAM ?? env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault;
  // V-043: with the stack's Tor egress (QUAYLINE_EGRESS_URL), live reads go to the public RPC through it, so the reads of a payment
  // (nonce, fees, gas, the wait for the receipt) follow "Use Tor for payments" like the simulation does.
  const reads: ChainReaderOptions = { live: { ...LIVE_READS }, ...(env.QUAYLINE_EGRESS_URL ? { publicUrl: env.QUAYLINE_EGRESS_URL } : {}) };
  return { live: true, forkUrl, sim: { forkUrl, live: { upstreamUrl } }, reads };
}

export function chainDeps(env: Env = process.env) {
  const o = chainOptions(env);
  return { ...o, simulator: new Simulator(o.sim), chain: new ChainReader(o.reads) };
}

/** Live mode, at startup: resolve the read RPC now (chain id + "not an anvil node" checks, retried for a flaky public RPC) and
 *  describe it. Only the host is shown: an RPC URL can carry an API key in its path or query. */
export async function describeLiveReads(chain: ChainReader, attempts = 5, delayMs = 1500): Promise<string> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const { url, source } = await chain.source();
      return `LIVE Sepolia: reads (balances, nonce, fees, gas, ENS, post-signature lookup) via ${source} ${new URL(url).host}; simulation on the local fork, following the Sepolia head; Mode B (session daemon) off`;
    } catch (e) { last = e; if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs)); }
  }
  throw new Error(`live mode: no usable read RPC (${(last as Error)?.message ?? String(last)})`);
}
