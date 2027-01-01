// V-047: the approval window's swap section. Every value comes from the orchestrator's view (built by code from the kernel's
// template and the simulation), never from model text. The price is a Sepolia pool's, which is not a market price; the card says so.
import { el } from "../lib/dom.ts";
import { addressGrid, cheque, facts, label, stamp } from "../lib/cheque.ts";
import type { ApprovalView, SwapView } from "../lib/proto.ts";

const pct = (bps: number) => `${(bps / 100).toString()} %`;
const fee = (f: number) => `${(f / 10000).toString()} %`;

/** Folded header text: "0.01 ETH → USDC". */
export function swapHeadline(s: SwapView): string {
  return s.step === "approve" ? `Allow ${s.amountIn} ${s.tokenIn.symbol} for a swap` : `${s.amountIn} ${s.tokenIn.symbol} → ${s.tokenOut.symbol}`;
}
export function swapTitle(s: SwapView): string {
  return s.step === "approve" ? `Token swap · step ${s.stepNo} of ${s.steps}` : s.steps > 1 ? `Token swap · step ${s.stepNo} of ${s.steps}` : "Token swap";
}

/** The cheque for a swap step: what leaves, what comes back at least, and the testnet warning. */
export function swapCheque(v: ApprovalView & { swap: SwapView }): HTMLElement {
  const s = v.swap;
  const testnet = el("div", { class: "note stop", role: "note" }, el("strong", null, s.testnet), " The quote comes from a Sepolia pool that anyone can move. What protects you is the minimum below, checked again by simulation when you sign.");
  if (s.step === "approve") {
    return el("div", { class: "stack" },
      cheque({
        payto: `Step ${s.stepNo} of ${s.steps}. Allow the Uniswap router to take`, payee: `${s.amountIn} ${s.tokenIn.symbol}`,
        who: { tone: "check", text: "Exactly this amount, only for the swap. No tokens move in this step." },
        stamp: stamp("check", "Allowance", "exact"), meta: ["", "Sepolia"],
        bottom: [el("div", { class: "bottom-label" }, "Spender (Uniswap SwapRouter02, pinned by the policy kernel)"), addressGrid(s.router, { label: `Router ${s.router}` })],
      }),
      el("p", { class: "small" }, `Then step 2 swaps it for at least ${s.minOut} ${s.tokenOut.symbol} (quote now: ${s.quotedOut} ${s.tokenOut.symbol}). Step 2 appears here after this one is confirmed, with a fresh quote.`),
      testnet);
  }
  return el("div", { class: "stack" },
    cheque({
      payto: "You swap", payee: `${s.amountIn} ${s.tokenIn.symbol}`,
      who: { tone: "ok", text: `for at least ${s.minOut} ${s.tokenOut.symbol}, paid to your own account` },
      stamp: stamp("check", "Testnet", "price"), meta: [s.rate, "Sepolia"],
      bottom: [el("div", { class: "bottom-label" }, "Uniswap SwapRouter02 (pinned by the policy kernel)"), addressGrid(s.router, { label: `Router ${s.router}` })],
    }),
    testnet);
}

/** The swap terms, for the details disclosure and the glance list. */
export function swapFacts(s: SwapView): HTMLElement {
  return facts([
    ["You pay", `${s.amountIn} ${s.tokenIn.symbol}`],
    ["You get at least", s.step === "approve" ? `${s.minOut} ${s.tokenOut.symbol} (in step 2, re-quoted then)` : `${s.minOut} ${s.tokenOut.symbol}`],
    ["Quote", el("span", null, `${s.quotedOut} ${s.tokenOut.symbol} `, label("query", "testnet, not a market price"))],
    ["Rate", s.rate],
    ["Pool fee tier", fee(s.fee)],
    ["Most slippage allowed", `${pct(s.slippageBps)} (from your limits)`],
    ["Expires on chain", new Date(s.deadline).toLocaleString()],
    ["Pool", el("span", { class: "mono wrap" }, s.pool)],
    [`${s.tokenIn.symbol} contract`, /^0x0{40}$/i.test(s.tokenIn.address) ? "network coin (ETH)" : el("span", { class: "mono wrap" }, s.tokenIn.address)],
    [`${s.tokenOut.symbol} contract`, /^0x0{40}$/i.test(s.tokenOut.address) ? "network coin (ETH)" : el("span", { class: "mono wrap" }, s.tokenOut.address)],
  ]);
}
