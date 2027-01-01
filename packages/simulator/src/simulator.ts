// Simulator: produces SimDiff exactly as in contracts/kernel-protocol.md. LOCAL fork only.
import { keccak256, toHex, type Hex } from "viem";
import type { Address, SimDiff, SimOptions, SimulatorApi, Tx } from "../../shared/src/index.ts";
import { allowanceCalls, decodeAllowances } from "./swapSim.ts";
import { rpcCall, sleep } from "./rpc.ts";
import { chainConfig } from "./paths.ts";
import { attachOwnersAfter, decodeNftLog } from "./nft.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
// anvil additionally emits a duplicate synthetic log from this address; it is NOT an unknown event.
const ANVIL_DUP_SENTINEL = "0xfffffffffffffffffffffffffffffffffffffffe";
// Framework bookkeeping during redeemDelegations: DelegationManager + caveat enforcers (contracts/chain.json).
const FRAMEWORK_ADDRS = new Set(
  Object.entries(chainConfig.delegation).filter(([k, v]) => k !== "smartAccountsKitVersion" && /^0x[0-9a-fA-F]{40}$/.test(String(v)) && !/Impl$/.test(k)).map(([, v]) => String(v).toLowerCase()),
);
const EMPTY_CODE_HASH = keccak256("0x");

interface RpcLog { address: string; topics: string[]; data: string }

const lc = (s: string) => s.toLowerCase() as Address;
const topicAddr = (t: string) => lc("0x" + t.slice(-40));
const dec = (hex: string) => BigInt(hex === "0x" ? "0x0" : hex).toString();

export function isLocalUrl(u: string): boolean {
  const h = new URL(u).hostname;
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

export interface SimulatorOptions {
  /** URL of the LOCAL anvil fork. Non-loopback URLs are refused (simulation never leaves the machine). */
  forkUrl: string;
  /** Live Sepolia (scripts/dev-stack.ts --live). Nothing is funded or sent on the fork; it only mirrors the real chain:
   *  before every simulation (and every re-simulation at approve time) the fork is moved to the upstream's current head with
   *  anvil_reset, one simulation at a time, so "new block -> re-simulate" fires on real Sepolia blocks. The sender must also afford
   *  gas x maxFeePerGas + value at that head, as the live network demands before it runs the tx; if not, the diff is `reverted`
   *  (kernel: DENY SIM_REVERTED). If the fork cannot be brought to the head, simulation throws (never runs on stale state). */
  live?: LiveFollowOptions;
}
export interface LiveFollowOptions {
  /** The fork's upstream (the real Sepolia RPC the anvil fork was started from). */
  upstreamUrl: string;
  /** Attempts to read the upstream head and reset the fork (default 3), and the pause between attempts (default 1000 ms). */
  attempts?: number;
  retryDelayMs?: number;
}

export function decodeLogs(logs: RpcLog[]): Pick<SimDiff, "ethTransfers" | "erc20Transfers" | "approvals" | "unknownEvents" | "nftTransfers"> {
  const out = { ethTransfers: [] as SimDiff["ethTransfers"], erc20Transfers: [] as SimDiff["erc20Transfers"], approvals: [] as SimDiff["approvals"], unknownEvents: [] as SimDiff["unknownEvents"] };
  const nft: NonNullable<SimDiff["nftTransfers"]> = [];   // V-046: 4-topic ERC-721 logs (nft.ts); the key is added only when non-empty
  for (const l of logs) {
    const addr = lc(l.address);
    const t0 = l.topics[0]?.toLowerCase();
    if (addr === ANVIL_DUP_SENTINEL) continue;
    const n = addr === ETH_SENTINEL ? null : decodeNftLog(l);
    if (n) { if ("transfer" in n) nft.push(n.transfer); else out.approvals.push(n.approval); continue; }
    if (addr === ETH_SENTINEL && t0 === TRANSFER && l.topics.length === 3) {
      out.ethTransfers.push({ from: topicAddr(l.topics[1]), to: topicAddr(l.topics[2]), amount: dec(l.data) });
    } else if (t0 === TRANSFER && l.topics.length === 3 && l.data.length >= 66) {
      out.erc20Transfers.push({ token: addr, from: topicAddr(l.topics[1]), to: topicAddr(l.topics[2]), amount: dec(l.data.slice(0, 66)) });
    } else if (t0 === APPROVAL && l.topics.length === 3 && l.data.length >= 66) {
      out.approvals.push({ token: addr, owner: topicAddr(l.topics[1]), spender: topicAddr(l.topics[2]), amount: dec(l.data.slice(0, 66)), kind: "erc20" });
    } else if (t0 === APPROVAL_FOR_ALL && l.topics.length === 3 && l.data.length >= 66) {
      out.approvals.push({ token: addr, owner: topicAddr(l.topics[1]), spender: topicAddr(l.topics[2]), amount: BigInt(l.data.slice(0, 66)) === 0n ? "0" : "1", kind: "all" });
    } else if (FRAMEWORK_ADDRS.has(addr)) {
      continue;
    } else {
      out.unknownEvents.push({ address: addr, topic0: (t0 ?? "0x") as Hex });
    }
  }
  return nft.length ? { ...out, nftTransfers: nft } : out;
}

export class Simulator implements SimulatorApi {
  constructor(private opts: SimulatorOptions) {
    if (!isLocalUrl(opts.forkUrl)) throw new Error(`Simulator refuses non-local RPC ${opts.forkUrl}: simulation must run against the local anvil fork only`);
  }

  async headBlock(): Promise<string> {
    return BigInt(await rpcCall<string>(this.opts.forkUrl, "eth_blockNumber")).toString();
  }

  async simulate(tx: Tx, from: Address, so?: SimOptions): Promise<SimDiff> {
    if (this.opts.live) return this.serial(async () => { await this.follow(); return this.simulateLive(tx, from, so); });
    return this.simulateAtHead(tx, from, so);
  }

  private async simulateAtHead(tx: Tx, from: Address, so?: SimOptions): Promise<SimDiff> {
    const url = this.opts.forkUrl;
    const head = await this.headBlock();
    const blockTag = toHex(BigInt(head));
    const call = {
      from: lc(from), to: lc(tx.to), value: toHex(BigInt(tx.value)), data: tx.data,
      ...(BigInt(tx.gas) > 0n ? { gas: toHex(BigInt(tx.gas)) } : {}),
    };

    const sim = await rpcCall<{ calls: { status: string; logs: RpcLog[]; returnData: Hex }[] }[]>(url, "eth_simulateV1", [
      // V-047: allowance reads (swaps) run right after the tx in the same block, so they see its effect
      { blockStateCalls: [{ calls: [call, ...(so?.allowances?.length ? allowanceCalls(lc(from), so.allowances) : [])] }], traceTransfers: true, validation: false },
      blockTag,
    ]);
    const r = sim[0]?.calls?.[0];
    if (!r) throw new Error("eth_simulateV1 returned no call result");
    const reverted = r.status !== "0x1";

    const codeChanges: SimDiff["codeChanges"] = [];
    if (!reverted) {
      const tr = await rpcCall<{ pre: Record<string, { code?: string }>; post: Record<string, { code?: string }> }>(url, "debug_traceCall", [
        call, blockTag, { tracer: "prestateTracer", tracerConfig: { diffMode: true } },
      ]);
      const pre = lowerKeys(tr.pre ?? {}), post = lowerKeys(tr.post ?? {});
      for (const [a, st] of Object.entries(post)) {
        if (st.code !== undefined) codeChanges.push({ address: a as Address, codeHash: keccak256(st.code as Hex) });
      }
      // accounts removed by SELFDESTRUCT: present in pre with code, absent from post
      for (const [a, st] of Object.entries(pre)) {
        if (st.code && st.code !== "0x" && !(a in post)) codeChanges.push({ address: a as Address, codeHash: EMPTY_CODE_HASH });
      }
    }

    codeChanges.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
    const logs = decodeLogs(reverted ? [] : r.logs);
    if (logs.nftTransfers) await attachOwnersAfter(url, call, blockTag as Hex, logs.nftTransfers);   // V-046: ownerOf after the tx
    const allowancesAfter = so?.allowances?.length && !reverted ? { allowancesAfter: decodeAllowances(so.allowances, sim[0]!.calls.slice(1)) } : {};   // V-047
    return { blockNumber: head, reverted, ...logs, codeChanges, ...allowancesAfter };
  }

  async resimulateIfMoved(tx: Tx, from: Address, diff: SimDiff): Promise<{ moved: boolean; diff: SimDiff }> {
    // V-047: a swap's diff carries the allowances read after it; the re-simulation reads the same ones
    const so: SimOptions | undefined = diff.allowancesAfter ? { allowances: diff.allowancesAfter.map(({ token, owner, spender }) => ({ token, owner, spender })) } : undefined;
    if (this.opts.live) {
      return this.serial(async () => {
        await this.follow();
        if ((await this.headBlock()) === diff.blockNumber) return { moved: false, diff };
        return { moved: true, diff: await this.simulateLive(tx, from, so) };
      });
    }
    const head = await this.headBlock();
    if (head === diff.blockNumber) return { moved: false, diff };
    return { moved: true, diff: await this.simulate(tx, from, so) };
  }

  // ---------------- live mode (opts.live) ----------------
  private queue: Promise<unknown> = Promise.resolve();
  /** One live simulation at a time: a reset must never move the fork under a simulation that is still reading it. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f, f);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Move the fork to the upstream head if the upstream is ahead. Throws after `attempts` failures (fail closed: no stale simulation). */
  private async follow(): Promise<void> {
    const { upstreamUrl, attempts = 3, retryDelayMs = 1000 } = this.opts.live!;
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const up = BigInt(await rpcCall<string>(upstreamUrl, "eth_blockNumber", [], 10_000));
        if (BigInt(await this.headBlock()) < up) {
          await rpcCall(this.opts.forkUrl, "anvil_reset", [{ forking: { jsonRpcUrl: upstreamUrl, blockNumber: Number(up) } }], 60_000);
          const now = BigInt(await this.headBlock());
          if (now < up) throw new Error(`fork is at ${now} after a reset to ${up}`);
        }
        return;
      } catch (e) { last = e; if (i + 1 < attempts) await sleep(retryDelayMs); }
    }
    throw new Error(`live simulation: could not bring the local fork to the Sepolia head (${(last as Error)?.message ?? String(last)}); refusing to simulate on stale state`);
  }

  /** At the (just followed) head: the live network refuses a tx whose sender cannot pay gas x maxFeePerGas + value up front. */
  private async simulateLive(tx: Tx, from: Address, so?: SimOptions): Promise<SimDiff> {
    const head = await this.headBlock();
    const need = BigInt(tx.gas) * BigInt(tx.maxFeePerGas) + BigInt(tx.value);
    const balance = BigInt(await rpcCall<string>(this.opts.forkUrl, "eth_getBalance", [lc(from), toHex(BigInt(head))]));
    if (balance < need) return { blockNumber: head, reverted: true, ethTransfers: [], erc20Transfers: [], approvals: [], unknownEvents: [], codeChanges: [] };
    return this.simulateAtHead(tx, from, so);
  }
}

function lowerKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
}
