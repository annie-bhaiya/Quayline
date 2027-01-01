// Simulation of the redeemDelegations tx -> SimDiff (contracts/kernel-protocol.md). Uses eth_simulateV1 with
// traceTransfers, plus debug_traceCall(prestateTracer, diffMode) for code changes.
import { keccak256, type Address, type Hex, type PublicClient } from "viem";
import type { SimDiff } from "../../shared/src/index.ts";
import { lc } from "./config.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const APPROVAL_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
// anvil also emits a duplicate synthetic log for each native transfer from this address (the orchestrator's simulator skips it
// too). Without the skip a plain ETH payment showed up as an extra "ERC-20 transfer" and the kernel refused it (SIM_DIFF_MISMATCH).
const ANVIL_DUP_SENTINEL = "0xfffffffffffffffffffffffffffffffffffffffe";

const topicAddr = (t: Hex): Address => lc("0x" + t.slice(26));
const big = (h: Hex) => BigInt(h).toString();

/** `ignoreEventsFrom`: trusted delegation-framework contracts (DelegationManager, enforcers) whose bookkeeping
 *  events are not treated as unknown side effects. */
export async function simulateCall(
  client: PublicClient,
  call: { from: Address; to: Address; data: Hex; gas?: bigint },
  ignoreEventsFrom: Address[] = [],
): Promise<SimDiff> {
  const ignore = new Set(ignoreEventsFrom.map(lc));
  const head = await client.getBlockNumber();
  const res: any = await client.request({
    method: "eth_simulateV1" as any,
    params: [{
      blockStateCalls: [{ calls: [{ from: call.from, to: call.to, data: call.data, ...(call.gas ? { gas: `0x${call.gas.toString(16)}` } : {}) }] }],
      traceTransfers: true, validation: false,
    }, "latest"] as any,
  });
  const r = res[0].calls[0];
  const diff: SimDiff = {
    blockNumber: head.toString(), reverted: r.status !== "0x1",
    ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [],
  };
  for (const log of r.logs ?? []) {
    const addr = lc(log.address); const t: Hex[] = log.topics; const t0 = t[0];
    if (addr === ANVIL_DUP_SENTINEL) continue;
    if (addr === ETH_SENTINEL && t0 === TRANSFER) {
      diff.ethTransfers.push({ from: topicAddr(t[1]), to: topicAddr(t[2]), amount: big(log.data) });
    } else if (t0 === TRANSFER && t.length === 3) {
      diff.erc20Transfers.push({ token: addr, from: topicAddr(t[1]), to: topicAddr(t[2]), amount: big(log.data) });
    } else if (t0 === APPROVAL && t.length === 3) {
      diff.approvals.push({ token: addr, owner: topicAddr(t[1]), spender: topicAddr(t[2]), amount: big(log.data), kind: "erc20" });
    } else if (t0 === APPROVAL_ALL && t.length === 3) {
      diff.approvals.push({ token: addr, owner: topicAddr(t[1]), spender: topicAddr(t[2]), amount: BigInt(log.data) ? "1" : "0", kind: "all" });
    } else if (!ignore.has(addr)) {
      diff.unknownEvents.push({ address: addr, topic0: t0 });
    }
  }
  if (!diff.reverted) {
    try {
      const trace: any = await client.request({
        method: "debug_traceCall" as any,
        params: [{ from: call.from, to: call.to, data: call.data }, "latest",
          { tracer: "prestateTracer", tracerConfig: { diffMode: true } }] as any,
      });
      for (const [a, post] of Object.entries<any>(trace?.post ?? {})) {
        if (post.code !== undefined && post.code !== (trace.pre?.[a]?.code ?? "0x"))
          diff.codeChanges.push({ address: lc(a), codeHash: keccak256(post.code) });
      }
    } catch { /* tracer unavailable: leave codeChanges empty (documented in README) */ }
  }
  return diff;
}
