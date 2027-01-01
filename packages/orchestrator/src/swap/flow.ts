// V-047: preparing a token swap (Uniswap v3 on Sepolia) as one or two ordinary Mode A approvals.
//
//   ERC-20 in, allowance to SwapRouter02 != amount  ->  approval 1 of 2: approve(router, amountIn) (exact; built by the kernel)
//                                                       -> after it is signed and mined, code prepares approval 2 of 2 itself
//   ETH in, or the exact allowance already in place ->  the swap: router.multicall(deadline, [exactInputSingle ...])
//
// Each approval is one transaction with its own kernel check, simulation, approval id and typed amount, so the approval window,
// MetaMask signing (packages/ui/approval/flow.ts), /signed and the daily-cap reconciler handle it like any payment. The second step
// is built from the grounded terms stored with the first one (no model call): a fresh quote, a fresh simulation and a fresh kernel
// check. The quote is untrusted pool state; it only sets minOut, which the kernel bounds by the policy slippage and the simulation
// must meet. Only the swap step counts against the daily cap (as spending of the token paid in).
import { formatEther } from "viem";
import type { Address, Hex, Intent, KernelApi, Policy, ResolvedIntent, SimDiff, SimOptions, SwapTerms, Token, Tx, Verdict } from "../../../shared/src/index.ts";
import { SWAP_ROUTER, uniswapPool, type SwapReaderApi } from "../../../simulator/src/swapSim.ts";
import type { ApprovalView, SwapView, TurnResponse } from "../types.ts";
import { checksum, fromBaseUnits, lower, toBaseUnits } from "../util.ts";

export const DEFAULT_SLIPPAGE_BPS = 50;
/** The router refuses the swap after this many seconds (the kernel allows at most 1800). */
export const SWAP_DEADLINE_S = 1200;
export const TESTNET_NOTE = "Testnet price — not a real market price.";
const ZERO = "0x0000000000000000000000000000000000000000";
const isEth = (t: Pick<Token, "address">) => t.address.toLowerCase() === ZERO;

/** What a swap approval keeps besides the generic record: the grounded request, so step 2 can be prepared from it. */
export interface SwapRecMeta { tokenIn: Token; tokenOut: Token; amountBase: string; source: "chat" | "agent"; skill?: string; intent: Intent }

/** The pipeline pieces the swap path uses (Pipeline builds this object; tests use the real Pipeline with fakes). */
export interface SwapHost {
  kernel: KernelApi;
  reader?: SwapReaderApi;
  simulate(tx: Tx, from: Address, so?: SimOptions): Promise<SimDiff>;
  fees(): Promise<{ nonce: bigint; maxFee: bigint; tip: bigint }>;
  estimateGas(tx: Tx, from: Address): Promise<bigint>;
  now(): number;
  chainId: number;
  policy(): Policy;
  spentToday(p: Policy): Record<string, string>;
  /** Runs `f` under the spend lock after reconciling (V-028), so the cap check and the reservation are one step. */
  locked<T>(f: () => Promise<T>): Promise<T>;
  check(p: Parameters<KernelApi["check"]>[0]): Promise<Verdict>;
  ensureApprovalId(v: Verdict, p: { intent: ResolvedIntent; tx: Tx; simDiff: SimDiff }): Promise<{ approvalId: Hex; expiry: string }>;
  store(r: { view: ApprovalView; resolved: ResolvedIntent; tx: Tx; simDiff: SimDiff; expiry: string; intent: Intent; token: Token; source: "chat" | "agent"; skill?: string; swap: SwapRecMeta }): void;
  emit(v: Verdict): void;
  audit(line: Record<string, unknown>): void;
  footprint(agent: boolean): string[];
  remote(): boolean;
  stage<T>(name: string, fn: () => Promise<T> | T, describe?: (r: T) => { summary?: string; detail?: unknown; status?: "done" | "deny" | "warn" }): Promise<T>;
}

export type SwapPrepared = { ok: true; view: ApprovalView; verdict: Verdict; message: string } | { ok: false; verdict: Verdict; emitted?: boolean };

const deny = (rule: string, reason: string): SwapPrepared => ({ ok: false, verdict: { kind: "DENY", rule, reason } });
const feePct = (fee: number) => `${(fee / 10000).toString()} %`;

/** "1 ETH = 31866.2 USDC", by exact bigint arithmetic on base units: 6 significant digits, cut toward zero (never rounded up). */
export function swapRate(amountIn: bigint, tIn: Token, out: bigint, tOut: Token): string {
  if (amountIn === 0n) return "";
  const F = 24;
  const scaled = (out * 10n ** BigInt(tIn.decimals) * 10n ** BigInt(F)) / (amountIn * 10n ** BigInt(tOut.decimals));
  const s = scaled.toString().padStart(F + 1, "0");
  let int = s.slice(0, -F).replace(/^0+(?=\d)/, ""), frac = s.slice(-F);
  if (int !== "0") { const keep = Math.max(0, 6 - int.length); int = int.slice(0, 6) + "0".repeat(Math.max(0, int.length - 6)); frac = frac.slice(0, keep); }
  else { const lead = frac.match(/^0*/)![0].length; frac = frac.slice(0, lead + 6); }
  const v = frac.replace(/0+$/, "") ? `${int}.${frac.replace(/0+$/, "")}` : int;
  return `1 ${tIn.symbol} = ${v} ${tOut.symbol}`;
}
/** minOut = ceil(quote x (10000 - bps) / 10000): the smallest output the kernel's floor accepts (minOut x 10000 >= quote x (10000 - bps)). */
export function minOutFor(quote: bigint, bps: number): bigint {
  const n = quote * BigInt(10000 - bps);
  return (n + 9999n) / 10000n;
}

export class SwapFlow {
  constructor(private h: SwapHost) {}

  /** Quote, pick the step, build, simulate, check; on ALLOW store the approval. `account` = the user (the swap's recipient). */
  async prepare(meta: SwapRecMeta, account: Address): Promise<SwapPrepared> {
    const h = this.h;
    if (!h.reader) return deny("SWAP_UNAVAILABLE", "swaps need a local fork to quote on; this start has none");
    if (h.chainId !== 11155111) return deny("SWAP_UNSUPPORTED_CHAIN", "swaps are only supported on Sepolia");
    const { tokenIn, tokenOut } = meta;
    const amountIn = BigInt(meta.amountBase);
    const policy = h.policy();
    // 1. quote over the fee tiers; a pair with no pool is a refusal, never a guess
    const quotes = await h.stage("quote", () => h.reader!.quote(tokenIn, tokenOut, amountIn), (q) => ({ summary: q.length ? `QuoterV2 on the fork: ${q.map((x) => `${feePct(x.fee)} -> ${fromBaseUnits(x.amountOut, tokenOut.decimals)} ${tokenOut.symbol}`).join(", ")} (untrusted pool state)` : "no pool with liquidity for this pair", status: q.length ? "done" : "deny" }));
    if (!quotes.length) return deny("SWAP_NO_POOL", `there is no Uniswap v3 pool with liquidity for ${tokenIn.symbol}/${tokenOut.symbol} on Sepolia, so nothing was prepared`);
    const best = quotes.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
    const bps = policy.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const minOut = minOutFor(best.amountOut, bps);
    if (minOut === 0n) return deny("SWAP_MIN_OUT", "the amount is too small: the minimum output would be zero");
    // 2. which step: ETH needs no approval; an ERC-20 needs the router's allowance to be exactly the amount
    let step: SwapTerms["step"] = "swap";
    if (!isEth(tokenIn)) {
      const allowance = await h.reader.allowance(lower(tokenIn.address), account, SWAP_ROUTER);
      if (allowance !== amountIn) step = "approve";
    }
    const now = h.now();
    const terms: SwapTerms = { step, tokenOut, fee: best.fee, quotedOut: best.amountOut.toString(), minOut: minOut.toString(), slippageBps: bps, deadline: String(now + SWAP_DEADLINE_S) };
    const resolved: ResolvedIntent = { action: "swap", chainId: h.chainId, from: account, token: tokenIn, amount: meta.amountBase, swap: terms };
    // 3. kernel template, gas estimate, simulation (allowance read after the tx for an ERC-20 in)
    const { nonce, maxFee, tip } = await h.fees();
    const base = { nonce: nonce.toString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString() };
    const fallback = step === "approve" ? 80000n : 350000n;
    const t0 = (await h.kernel.build({ intent: resolved, ...base, gas: fallback.toString() })).tx;
    let gas: bigint;
    try { gas = (await h.estimateGas(t0, account)) * 13n / 10n; } catch { gas = fallback; }
    if (gas > BigInt(policy.maxGas)) gas = BigInt(policy.maxGas);
    const tx = await h.stage("build", async () => (await h.kernel.build({ intent: resolved, ...base, gas: gas.toString() })).tx,
      (t) => ({ summary: `kernel swap template (${step}): to ${t.to.slice(0, 10)}…, value ${t.value}, nonce ${t.nonce}, gas ${t.gas}`, detail: t }));
    const so: SimOptions | undefined = isEth(tokenIn) ? undefined : { allowances: [{ token: lower(tokenIn.address), owner: account, spender: SWAP_ROUTER }] };
    const simDiff = await h.stage("simulate", () => h.simulate(tx, account, so), (d) => ({ status: d.reverted ? "deny" : "done", summary: `fork block ${d.blockNumber}: ${d.reverted ? "REVERTED" : `${d.ethTransfers.length} ETH and ${d.erc20Transfers.length} token movement(s), ${d.unknownEvents.length} pool/WETH event(s)`}`, detail: d }));
    // 4. kernel check + reservation, one step under the spend lock
    return h.locked(async () => {
      const verdict = await h.stage("check", () => h.check({ intent: resolved, policy, spentToday: h.spentToday(policy), tx, simDiff, now: String(h.now()) }),
        (v) => ({ status: v.kind === "DENY" ? "deny" : v.kind === "ALLOW" ? "done" : "warn", summary: `${v.kind} [${v.rule}] ${v.reason}`, detail: v }));
      h.emit(verdict);
      if (verdict.kind !== "ALLOW" && verdict.kind !== "CONFIRM") return { ok: false, verdict, emitted: true };
      const { approvalId, expiry } = await h.ensureApprovalId(verdict, { intent: resolved, tx, simDiff });
      const agent = meta.source === "agent";
      const steps = step === "approve" ? 2 : isEth(tokenIn) ? 1 : 2;
      const stepNo = step === "approve" ? 1 : steps;
      const human = fromBaseUnits(amountIn, tokenIn.decimals);
      const sv: SwapView = {
        step, stepNo, steps, tokenIn: { symbol: tokenIn.symbol, address: tokenIn.address }, tokenOut: { symbol: tokenOut.symbol, address: tokenOut.address },
        amountIn: human, quotedOut: fromBaseUnits(best.amountOut, tokenOut.decimals), minOut: fromBaseUnits(minOut, tokenOut.decimals),
        fee: best.fee, slippageBps: bps, rate: swapRate(amountIn, tokenIn, best.amountOut, tokenOut),
        deadline: new Date((now + SWAP_DEADLINE_S) * 1000).toISOString(), router: checksum(SWAP_ROUTER), pool: checksum(uniswapPool(tokenIn.address, tokenOut.address, best.fee)), testnet: TESTNET_NOTE,
      };
      const warnings = [
        TESTNET_NOTE + ` The quote comes from a Sepolia pool anyone can move; what protects you is the minimum output (${sv.minOut} ${tokenOut.symbol}), checked again by simulation when you sign.`,
        ...(step === "approve" ? [`Step 1 of 2: this only allows the Uniswap router to take exactly ${human} ${tokenIn.symbol} from your account. After it is confirmed, the swap itself (step 2) appears here with a fresh quote. If you stop after step 1, that allowance stays until the next swap uses it.`] : []),
        ...(agent ? [`Proposed by a connected agent (MCP tool ${meta.skill ?? "agent"}), not typed by you in this app. Check the amount and both tokens.`] : []),
      ];
      const view: ApprovalView = {
        approvalId, expiry, mode: "A", kind: "tx", verdict: { ...verdict, approvalId, expiry },
        decoded: {
          action: step === "approve" ? "swap_approve" : "swap", from: account, amount: human, token: tokenIn.symbol, tokenAddress: tokenIn.address,
          feeMaxEth: formatEther(BigInt(tx.gas) * BigInt(tx.maxFeePerGas)), chainId: tx.chainId, nonce: tx.nonce, contract: tx.to, data: tx.data, value: tx.value,
          descriptor: step === "approve" ? `approve(${checksum(SWAP_ROUTER)}, ${meta.amountBase}) on ${tokenIn.symbol}` : `Uniswap v3 swap ${human} ${tokenIn.symbol} -> at least ${sv.minOut} ${tokenOut.symbol} (fee ${feePct(best.fee)}), to your account`,
        },
        publicFootprint: ["Public chain (forever): your account, both tokens, the amounts, the pool and the time.", ...h.footprint(agent).slice(1)],
        modelProposed: meta.intent, warnings,
        // the amount is always typed (a swap has no saved payee to vouch for it)
        confirm: { type: "amount", hint: `Type the amount you swap (${human} ${tokenIn.symbol}) to confirm.` },
        tx, swap: sv,
      };
      h.store({ view, resolved, tx, simDiff, expiry, intent: meta.intent, token: tokenIn, source: meta.source, ...(meta.skill ? { skill: meta.skill } : {}), swap: meta });
      h.audit({ task: "T2", approval_id: approvalId, model_proposed: meta.intent, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason },
        disclosed: { public_chain: [], rpc: ["balance/nonce/fee reads", "quote and simulation on the local fork"], model: [agent ? "agent (MCP): approval id, verdict kind, expiry" : h.remote() ? "placeholders only" : "local only"], logs: ["hashes, verdict"] },
        ...(agent ? { source: "agent", skill: meta.skill ?? "agent" } : {}) });
      const message = step === "approve"
        ? `Ready for your approval, step 1 of 2: allow the Uniswap router to take exactly ${human} ${tokenIn.symbol}. Then the swap for at least ${sv.minOut} ${tokenOut.symbol} follows (quote ${sv.quotedOut}, ${sv.rate}; testnet price). Open the approval window to review.`
        : `Ready for your approval: swap ${human} ${tokenIn.symbol} for at least ${sv.minOut} ${tokenOut.symbol} (quote ${sv.quotedOut}, ${sv.rate}, pool fee ${feePct(best.fee)}; testnet price, not a market price). Open the approval window to review.`;
      return { ok: true, view, verdict: view.verdict, message };
    });
  }

  /** After step 1 (the approval) was signed and its tx verified: wait until the allowance is on chain, then prepare step 2. */
  async continueAfterApprove(meta: SwapRecMeta, account: Address, waitMs = 30_000, pollMs = 1000): Promise<SwapPrepared> {
    const r = this.h.reader;
    if (!r) return deny("SWAP_UNAVAILABLE", "swaps need a local fork to quote on");
    const want = BigInt(meta.amountBase);
    for (let waited = 0; ; waited += pollMs) {
      const a = await r.allowance(lower(meta.tokenIn.address), account, SWAP_ROUTER).catch(() => -1n);
      if (a === want) break;
      if (waited >= waitMs) return deny("SWAP_APPROVAL_NOT_SEEN", "the approval from step 1 is not visible on chain yet; ask for the swap again in a moment (it will skip step 1)");
      await new Promise((res) => setTimeout(res, pollMs));
    }
    return this.prepare(meta, account);
  }

  /** The turn's reply for a prepared (or refused) swap. */
  static reply(turnId: string, p: SwapPrepared): TurnResponse {
    if (p.ok) return { turnId, status: "pending_approval", message: p.message, approval: p.view, verdict: p.verdict };
    return { turnId, status: "denied", message: `Blocked by the policy kernel (${p.verdict.rule}): ${p.verdict.reason}.`, verdict: p.verdict };
  }
}

/** The swap step that spends (counts against the daily cap and goes in the ledger); the approve step moves nothing. */
export function isSwapSpend(r: Pick<ResolvedIntent, "action" | "swap">): boolean { return r.action === "swap" && r.swap?.step === "swap"; }

/** Human amount -> base units for a swap, or a reason. */
export function swapAmountBase(amount: string, t: Token): string | null {
  if (!/^\d{1,30}(\.\d{1,36})?$/.test(amount)) return null;
  if ((amount.split(".")[1]?.length ?? 0) > t.decimals) return null;
  const v = BigInt(toBaseUnits(amount, t.decimals));
  return v > 0n && v < 2n ** 255n ? v.toString() : null;
}
