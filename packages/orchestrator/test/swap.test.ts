// V-047 token swaps through the real Pipeline and the REAL C++ policy kernel (kernel/build/policy-kernel over its socket), with the
// test fakes for the chain, the vault and the planner, and a fake fork (quotes, allowances, simulation) that behaves like the
// Uniswap v3 pool did on the Sepolia fork (eth_simulateV1 logs recorded 2026-11-24). Covers: grounding in the user's words, the
// two-step approve + swap, the daily cap, kernel refusals, the quote as untrusted input, token adding and policy widening.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from "viem";
import type { Address, Intent, Policy, SimDiff, SimOptions, Token, Tx } from "../../shared/src/index.ts";
import { KernelClient, tokenListError } from "../../shared/src/index.ts";
import { wideningReasons as vaultWidening, validatePolicy } from "../../vault/src/policy.ts";
import { KERNEL_BINARY, kernelBinaryExists } from "../../session-daemon/src/kernel.ts";
import { SWAP_ROUTER, WETH, uniswapPool, type SwapQuote, type SwapReaderApi } from "../../simulator/src/swapSim.ts";
import { AuditLogger } from "../src/audit.ts";
import { INTENT_SCHEMA, plannerUserMessage, schemaForTokens, validateIntent } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { wideningReasons as uiWidening } from "../src/policyMsg.ts";
import { groundSwap, swapEvidence } from "../src/swap/grounding.ts";
import { minOutFor, swapRate } from "../src/swap/flow.ts";
import { stepSchema } from "../src/semantic/loop.ts";
import { dollarToken, namedTokens } from "../src/semantic/grounding.ts";
import { ALICE, ETH, ME, USDC, FakeChain, FakeSim, FakeVault, defaultPolicy } from "./fakes.ts";

const ready = kernelBinaryExists();
const home = mkdtempSync(join(tmpdir(), "quayline-swap-"));
let kproc: ChildProcess | undefined;
let kernel: KernelClient;
beforeAll(async () => {
  if (!ready) return;
  const sock = join(home, "run", "kernel.sock");
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  kproc = spawn(KERNEL_BINARY, ["--socket", sock], { env: { ...process.env, QUAYLINE_HOME: home, QUAYLINE_KERNEL_SOCK: sock }, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 100 && !kernel; i++) {
    if (existsSync(sock)) { try { const c = new KernelClient(sock, 5000); await c.ping(); kernel = c; } catch { /* retry */ } }
    if (!kernel) await new Promise((r) => setTimeout(r, 50));
  }
}, 30_000);
afterAll(() => { kernel?.close(); kproc?.kill("SIGTERM"); rmSync(home, { recursive: true, force: true }); });

const TS = 1_795_000_000;
const LINK: Token = { symbol: "LINK", address: "0x779877a7b0d9e8603169ddbd7836e478b4624789" as Address, decimals: 18 };
const ERC20 = parseAbi(["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const ROUTER_ABI = parseAbi([
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[])",
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
  "function unwrapWETH9(uint256 amountMinimum,address recipient) payable",
]);
const SWAP_T = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67" as Hex;
const DEPOSIT_T = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c" as Hex;
const WITHDRAW_T = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65" as Hex;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const lc = (a: string) => a.toLowerCase() as Address;

/** The fake fork: QuoterV2 answers, allowances, and a simulation shaped like the real pool's logs. `actual` < 1 = the pool moved
 *  against the user between the quote and the simulation (a manipulated quote). */
class FakeFork extends FakeSim implements SwapReaderApi {
  quotes = new Map<string, SwapQuote[]>();   // "in>out" -> tiers
  allowances = new Map<string, bigint>();    // token -> allowance(ME, router)
  actual = 1;
  extraEvent: { address: Address; topic0: Hex } | null = null;
  info = new Map<string, { decimals: number; symbol: string; hasCode: boolean } | null>();
  async quote(tin: Token, tout: Token, amountIn: bigint) {
    const q = this.quotes.get(`${tin.symbol}>${tout.symbol}`) ?? [];
    return q.map((x) => ({ fee: x.fee, amountOut: (x.amountOut * amountIn) / 10n ** 16n }));   // rates are given per 1e16 base units in
  }
  async allowance(token: Address) { return this.allowances.get(lc(token)) ?? 0n; }
  async tokenInfo(a: Address) { return this.info.has(lc(a)) ? this.info.get(lc(a))! : { decimals: 18, symbol: "TKN", hasCode: true }; }
  override async simulate(tx: Tx, from: Address, so?: SimOptions): Promise<SimDiff> {
    this.sims++;
    const base: SimDiff = { blockNumber: String(this.head), reverted: false, ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
    const after = (left: (t: Address) => bigint) => so?.allowances ? { allowancesAfter: so.allowances.map((a) => ({ ...a, amount: left(a.token).toString() })) } : {};
    if (tx.data.startsWith("0x095ea7b3")) {
      const d = decodeFunctionData({ abi: ERC20, data: tx.data });
      return { ...base, approvals: [{ token: lc(tx.to), owner: from, spender: lc(d.args[0] as string), amount: (d.args[1] as bigint).toString(), kind: "erc20" }], ...after(() => d.args[1] as bigint) };
    }
    if (tx.data.startsWith("0xa9059cbb")) {   // a transfer() on any token
      const d = decodeFunctionData({ abi: ERC20, data: tx.data });
      return { ...base, erc20Transfers: [{ token: lc(tx.to), from, to: lc(d.args[0] as string), amount: (d.args[1] as bigint).toString() }] };
    }
    if (lc(tx.to) !== SWAP_ROUTER) return super.simulate(tx, from);
    const mc = decodeFunctionData({ abi: ROUTER_ABI, data: tx.data });
    const calls = mc.args[1] as Hex[];
    const eis = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0]! }).args[0] as { tokenIn: Address; tokenOut: Address; fee: number; recipient: Address; amountIn: bigint; amountOutMinimum: bigint };
    const tin = lc(eis.tokenIn), tout = lc(eis.tokenOut);
    const pool = uniswapPool(tin, tout, eis.fee);
    const held = this.allowances.get(tin) ?? 0n;
    const ethIn = BigInt(tx.value) > 0n, ethOut = calls.length === 2;
    if (!ethIn && held < eis.amountIn) return { ...base, reverted: true };
    const out = BigInt(Math.floor(Number(eis.amountOutMinimum) * this.actual)) + (this.actual >= 1 ? 1000n : 0n);
    const d: SimDiff = { ...base };
    if (ethIn) {
      d.ethTransfers.push({ from, to: SWAP_ROUTER, amount: tx.value }, { from: SWAP_ROUTER, to: WETH, amount: tx.value });
      d.erc20Transfers.push({ token: tout, from: pool, to: from, amount: out.toString() }, { token: WETH, from: SWAP_ROUTER, to: pool, amount: tx.value });
      d.unknownEvents.push({ address: WETH, topic0: DEPOSIT_T }, { address: pool, topic0: SWAP_T });
    } else {
      d.erc20Transfers.push({ token: tout, from: pool, to: ethOut ? SWAP_ROUTER : from, amount: out.toString() }, { token: tin, from, to: pool, amount: eis.amountIn.toString() });
      d.unknownEvents.push({ address: pool, topic0: SWAP_T });
      if (ethOut) {
        d.ethTransfers.push({ from: WETH, to: SWAP_ROUTER, amount: out.toString() }, { from: SWAP_ROUTER, to: from, amount: out.toString() });
        d.unknownEvents.push({ address: WETH, topic0: WITHDRAW_T });
      }
    }
    if (this.extraEvent) d.unknownEvents.push(this.extraEvent);
    return { ...d, ...after((t) => (t === tin ? held - eis.amountIn : 0n)) };
  }
}

interface Rig { p: Pipeline; vault: FakeVault; fork: FakeFork; chain: FakeChain; clock: { t: number }; say(text: string, intent: Partial<Intent>): ReturnType<Pipeline["turn"]> }
function rig(o: { reader?: boolean } = {}): Rig {
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  vault.pol = { ...defaultPolicy(), contracts: [{ address: USDC.address, selectors: ["0xa9059cbb"] }] };
  const fork = new FakeFork();
  // quotes per 1e16 base units paid in, scaled linearly: 0.01 ETH -> 318.6 USDC at 0.05 % (317.8 at 0.3 %); 30 USDC -> 0.000942 ETH at 0.3 %
  fork.quotes.set("ETH>USDC", [{ fee: 500, amountOut: 318_600_000n }, { fee: 3000, amountOut: 317_800_000n }]);
  fork.quotes.set("USDC>ETH", [{ fee: 3000, amountOut: 314_000_000_000_000_000_000_000n }]);
  const chain = new FakeChain();
  const clock = { t: TS };
  let next: Intent = { action: "clarify", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
  const p = new Pipeline({
    kernel, simulator: fork, chain, vault, audit: new AuditLogger(mkdtempSync(join(home, "a-")), () => new Date(clock.t * 1000)), account: () => ME, chainId: 11155111, now: () => clock.t,
    planner: { async plan() { return next; } }, reader: { async read() { return []; } }, ...(o.reader === false ? {} : { swap: fork }),
  });
  return { p, vault, fork, chain, clock, say(text, intent) { next = { action: "swap", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...intent }; clock.t += 1; return p.turn({ text }); } };
}
/** The approval window + MetaMask: approve with the typed amount, the tx is mined, /signed. */
async function sign(r: Rig, id: string, typed: string, n: number) {
  const ap = await r.p.approve(id, typed);
  expect(ap.ok, ap.reason).toBe(true);
  const h = ("0x" + n.toString(16).padStart(64, "0")) as Hex;
  r.chain.txs.set(h, { from: ME, to: ap.tx!.to, value: BigInt(ap.tx!.value), input: ap.tx!.data, nonce: Number(ap.tx!.nonce) });
  if (ap.tx!.data.startsWith("0x095ea7b3")) r.fork.allowances.set(lc(ap.tx!.to), BigInt(decodeFunctionData({ abi: ERC20, data: ap.tx!.data }).args[1] as bigint));
  return r.p.signed(id, { txHash: h });
}

describe.skipIf(!ready)("swap through the pipeline and the real kernel (V-047)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });

  it("ETH -> USDC: one approval, best fee tier, minOut from the policy slippage, counted as ETH spending", async () => {
    const t = await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" });
    expect(t.status, t.message).toBe("pending_approval");
    const v = t.approval!;
    expect(v.verdict.rule).toBe("SWAP_OK");
    expect(v.swap).toMatchObject({ step: "swap", stepNo: 1, steps: 1, fee: 500, amountIn: "0.01", quotedOut: "318.6", slippageBps: 50, testnet: "Testnet price — not a real market price." });
    expect(v.swap!.minOut).toBe("317.007");   // ceil(318.6 x 0.995)
    expect(v.swap!.rate).toBe("1 ETH = 31860 USDC");
    expect(v.swap!.pool.toLowerCase()).toBe("0x3289680dd4d6c10bb19b899729cda5eef58aeff1");   // Factory.getPool(WETH, USDC, 500) on Sepolia
    expect(v.confirm.type).toBe("amount");
    expect(v.tx!.to).toBe(SWAP_ROUTER);
    expect(v.tx!.value).toBe("10000000000000000");
    expect((await r.p.approve(v.approvalId, "0.02")).ok).toBe(false);   // the typed amount must match
    const s = await sign(r, v.approvalId, "0.01", 1);
    expect(s).toMatchObject({ ok: true });
    expect(r.vault.ledgerRows[0]).toMatchObject({ token: ZERO, amount: "10000000000000000", to: SWAP_ROUTER });
  });

  it("USDC -> ETH: step 1 is an exact approve to the router, step 2 is prepared by code after it is mined", async () => {
    const t = await r.say("swap 30 USDC to ETH", { amount: "30", token: "USDC", token_out: "ETH" });
    expect(t.status, t.message).toBe("pending_approval");
    const a = t.approval!;
    expect(a.verdict.rule).toBe("SWAP_APPROVE_OK");
    expect(a.swap).toMatchObject({ step: "approve", stepNo: 1, steps: 2 });
    expect(a.tx!.to).toBe(USDC.address);
    expect(a.tx!.data).toBe(encodeFunctionData({ abi: ERC20, functionName: "approve", args: [SWAP_ROUTER, 30_000_000n] }));   // exact, never unlimited
    expect(r.p.agentLimits().tokens.find((x) => x.symbol === "USDC")).toMatchObject({ reservedToday: "0" });   // the approval spends nothing
    const s1 = await sign(r, a.approvalId, "30", 2);
    expect(s1.ok).toBe(true);
    expect(s1.next).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.vault.ledgerRows).toHaveLength(0);
    const b = r.p.getApproval(s1.next!)!;
    expect(b.verdict.rule).toBe("SWAP_OK");
    expect(b.swap).toMatchObject({ step: "swap", stepNo: 2, steps: 2, fee: 3000 });
    const inner = decodeFunctionData({ abi: ROUTER_ABI, data: decodeFunctionData({ abi: ROUTER_ABI, data: b.tx!.data }).args[1]![1] as Hex });
    expect(inner.functionName).toBe("unwrapWETH9");
    expect(String((inner.args as unknown as unknown[])[1]).toLowerCase()).toBe(ME);   // ETH out goes to the user
    expect(r.p.agentLimits().tokens.find((x) => x.symbol === "USDC")).toMatchObject({ reservedToday: "30" });
    expect((await sign(r, b.approvalId, "30", 3)).ok).toBe(true);
    expect(r.vault.ledgerRows[0]).toMatchObject({ token: USDC.address, amount: "30000000", to: SWAP_ROUTER });
  });

  it("an exact allowance already in place skips step 1; another allowance is replaced by an exact one", async () => {
    r.fork.allowances.set(USDC.address, 30_000_000n);
    expect((await r.say("swap 30 USDC to ETH", { amount: "30", token: "USDC", token_out: "ETH" })).approval!.swap!.step).toBe("swap");
    r.fork.allowances.set(USDC.address, 10n ** 30n);
    expect((await r.say("swap 30 USDC to ETH", { amount: "30", token: "USDC", token_out: "ETH" })).approval!.swap!.step).toBe("approve");
  });

  it("caps of the token paid in apply: per payment and per day, counting open swaps", async () => {
    const big = await r.say("swap 0.2 ETH for USDC", { amount: "0.2", token: "ETH", token_out: "USDC" });
    expect(big.verdict?.rule).toBe("PER_TX_CAP");
    r.vault.pol = { ...r.vault.pol, dailyCap: { ...r.vault.pol.dailyCap, [ETH.address]: "15000000000000000" } };
    expect((await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).status).toBe("pending_approval");
    const second = await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" });
    expect(second.verdict?.rule).toBe("DAILY_CAP");
  });

  it("the quote is untrusted: a pool that pays less than minOut in the simulation is refused, an extra event too", async () => {
    r.fork.actual = 0.9;
    expect((await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SIM_DIFF_MISMATCH");
    r.fork.actual = 1; r.fork.extraEvent = { address: "0x6666666666666666666666666666666666666666", topic0: SWAP_T };
    expect((await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("FORBIDDEN_SIDE_EFFECT");
  });

  it("a pair with no pool is a clear refusal; no fork reader means no swaps", async () => {
    r.vault.pol = { ...r.vault.pol, tokens: [...r.vault.pol.tokens, LINK], perTxCap: { ...r.vault.pol.perTxCap, [LINK.address]: "10" + "0".repeat(18) }, dailyCap: { ...r.vault.pol.dailyCap, [LINK.address]: "10" + "0".repeat(18) } };
    const t = await r.say("swap 0.01 ETH for LINK", { amount: "0.01", token: "ETH", token_out: "LINK" });
    expect(t.status).toBe("denied");
    expect(t.verdict?.rule).toBe("SWAP_NO_POOL");
    const none = rig({ reader: false });
    expect((await none.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SWAP_UNAVAILABLE");
  });

  it("grounding: the user must ask for a swap, the amount sits next to the token paid in, both tokens are in the list", async () => {
    const neg = await r.say("don't swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" });
    expect(neg.status).toBe("clarify");
    expect(neg.verdict?.rule).toBe("SLOT_CONFIRM_ACTION");
    // only a plain yes continues, and then the swap is prepared from the grounded terms
    const yes = await r.p.turn({ text: "yes" });
    expect(yes.status, yes.message).toBe("pending_approval");
    expect(yes.approval!.swap!.amountIn).toBe("0.01");
    // exact output is never flipped into exact input
    expect((await r.say("buy 5 USDC with ETH", { amount: "5", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SWAP_EXACT_INPUT_ONLY");
    expect((await r.say("swap 0.01 ETH for 300 USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SWAP_EXACT_INPUT_ONLY");
    // a token not in the list (the model may name it in Cloud mode, where the schema is relaxed)
    expect((await r.say("swap 0.01 ETH for DAI", { amount: "0.01", token: "ETH", token_out: "DAI" })).verdict?.rule).toBe("SWAP_TOKEN_NOT_LISTED");
    // the model's amount must be the user's
    expect((await r.say("swap 0.01 ETH for USDC", { amount: "0.1", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SLOT_AMOUNT");
    // the model's output token must be one the user named
    expect((await r.say("swap 0.01 ETH", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SLOT_TOKEN");
    // "swap" said as a payment is a question
    expect((await r.say("send 0.01 ETH to Alice and swap the rest to USDC", { amount: "0.01", token: "ETH", token_out: "USDC" })).verdict?.rule).toBe("SLOT_CONFIRM_ACTION");
  });

  it("masked turn (personal data off): the planner sees placeholders, the swap is grounded and prepared on the real values", async () => {
    r.vault.settings.set("personal_data_to_local_model", "0");
    let seen = "";
    (r.p as any).d.planner = { async plan(ctx: any) { seen = ctx.userText; return { action: "swap", to: null, amount: ctx.userText.match(/\[AMT_\d+\]/)?.[0] ?? null, token: "ETH", token_out: "USDC", memo: null, question: null, period_days: null, duration_days: null }; } };
    const t = await r.p.turn({ text: "swap 0.01 ETH for USDC" });
    expect(seen).not.toContain("0.01");
    expect(t.status, t.message).toBe("pending_approval");
    expect(t.approval!.swap!.amountIn).toBe("0.01");
  });

  it("an MCP agent may only propose (propose_swap): both tokens from the list, the user types the amount, proposals are capped", async () => {
    const sw = (p: Partial<Intent>) => r.p.agentIntent({ skill: "propose_swap", intent: { action: "swap", to: null, amount: "0.01", token: "ETH", token_out: "USDC", memo: null, question: null, period_days: null, duration_days: null, ...p } });
    const t = await sw({});
    expect(t.status, t.message).toBe("pending_approval");
    expect(t.approval!.confirm.type).toBe("amount");
    expect(t.approval!.warnings.join(" ")).toContain("connected agent");
    expect(r.p.approvalStatus(t.approval!.approvalId)).toMatchObject({ state: "pending" });   // visible to the agent: it proposed it
    expect((await sw({ token_out: "DAI" })).verdict?.rule).toBe("INTENT_INVALID");   // not in the user's list: not even a valid intent
    expect((await sw({ token_out: "ETH" })).verdict?.rule).toBe("SWAP_SAME_TOKEN");
    expect((await sw({ to: "0x6666666666666666666666666666666666666666" })).status).toBe("pending_approval");   // a "to" is dropped: the output always goes to the user
    expect(lc(r.p.getApproval((await sw({}))!.approval?.approvalId ?? "0x")?.tx?.to ?? SWAP_ROUTER)).toBe(SWAP_ROUTER);
  });

  it("raising the slippage needs the owner signature; the kernel then accepts a lower minimum", async () => {
    const cur = r.vault.pol as Omit<Policy, "book">;
    expect(vaultWidening(cur, { ...cur, maxSlippageBps: 100 } as any)).toContain("maxSlippageBps raised");
    expect(uiWidening(cur, { ...cur, maxSlippageBps: 100 })).toContain("maxSlippageBps raised");
    expect(vaultWidening(cur, { ...cur, maxSlippageBps: 20 } as any)).toEqual([]);
    expect(validatePolicy({ ...cur, maxSlippageBps: 5000 })).toMatch(/maxSlippageBps/);
    r.vault.pol = { ...cur, maxSlippageBps: 100 };
    const t = await r.say("swap 0.01 ETH for USDC", { amount: "0.01", token: "ETH", token_out: "USDC" });
    expect(t.approval!.swap!.minOut).toBe("315.414");
  });
});

describe.skipIf(!ready)("tokens beyond ETH and USDC (V-047)", () => {
  it("adding a token by address: on-chain values are cleaned, a USDC clone needs its own name, decimals are re-read", async () => {
    const r = rig();
    const clone = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7239";
    r.fork.info.set(clone, { decimals: 6, symbol: "USDC", hasCode: true });
    const a = await r.p.inspectToken(clone);
    expect(a).toMatchObject({ ok: true, token: { decimals: 6, onchainSymbol: "USDC", suggested: null } });
    expect((a as any).token.conflict).toMatch(/already in your token list/);
    r.fork.info.set(LINK.address, { decimals: 18, symbol: "LI‮NK\u0000", hasCode: true });
    expect(await r.p.inspectToken(LINK.address)).toMatchObject({ ok: true, token: { onchainSymbol: "LINK", suggested: "LINK", conflict: null } });
    r.fork.info.set("0x" + "7".repeat(40), { decimals: 18, symbol: "X".repeat(300), hasCode: true });
    expect(await r.p.inspectToken("0x" + "7".repeat(40))).toMatchObject({ ok: true, token: { suggested: null } });
    r.fork.info.set("0x" + "8".repeat(40), { decimals: 0, symbol: "", hasCode: false });
    expect(await r.p.inspectToken("0x" + "8".repeat(40))).toMatchObject({ ok: false });
    expect(await r.p.inspectToken("not an address")).toMatchObject({ ok: false });
    // the policy itself refuses two tokens with one name, whatever the page sends
    expect(tokenListError([ETH, USDC, { symbol: "usdc", address: clone as Address, decimals: 6 }])).toMatch(/two tokens/);
    expect(validatePolicy({ ...r.vault.pol, tokens: [ETH, USDC, { symbol: "ETH", address: clone, decimals: 18 }] })).toMatch(/bad tokens/);
    // adding a token and its caps is a widening (a cap that appears is a raise from "refuse everything")
    const next = { ...r.vault.pol, tokens: [...r.vault.pol.tokens, LINK], perTxCap: { ...r.vault.pol.perTxCap, [LINK.address]: "1" } };
    expect(vaultWidening(r.vault.pol, next)).toEqual(expect.arrayContaining(["token LINK added", `perTxCap added for ${LINK.address}`]));
    expect(await r.p.checkAddedTokens(next)).toBeNull();
    expect(await r.p.checkAddedTokens({ ...next, tokens: [...r.vault.pol.tokens, { ...LINK, decimals: 6 }] })).toMatch(/reports 18 decimals/);
  });

  it("a transfer in an added token: the slots know its symbol, the kernel builds and checks it", async () => {
    const r = rig();
    r.vault.pol = { ...r.vault.pol, tokens: [...r.vault.pol.tokens, LINK], perTxCap: { ...r.vault.pol.perTxCap, [LINK.address]: "5" + "0".repeat(18) },
      dailyCap: { ...r.vault.pol.dailyCap, [LINK.address]: "5" + "0".repeat(18) }, newRecipientCap: { ...r.vault.pol.newRecipientCap, [LINK.address]: "0" },
      contracts: [...r.vault.pol.contracts, { address: LINK.address, selectors: ["0xa9059cbb"] }] };
    const send = (text: string, amount: string) => r.say(text, { action: "transfer", to: "contact:alice", amount, token: "LINK" });
    const t = await send("send Alice 2 LINK", "2");
    expect(t.status, t.message).toBe("pending_approval");
    expect(t.approval!.decoded).toMatchObject({ token: "LINK", amount: "2", tokenAddress: LINK.address });
    expect((await send("send Alice 6 LINK", "6")).verdict?.rule).toBe("PER_TX_CAP");
    // the model may not pick the token: the user did not name one
    const q = await send("send Alice 2", "2");
    expect(q.status).toBe("clarify");
    expect(q.question).toContain("LINK");
  });
});

describe("planner vocabulary and grounding helpers (V-047)", () => {
  it("the token fields are the user's own symbols, built per request", () => {
    const s = schemaForTokens(INTENT_SCHEMA, ["ETH", "USDC", "LINK"]);
    expect(s.properties.token.anyOf[0].enum).toEqual(["ETH", "USDC", "LINK"]);
    expect(s.properties.token_out.anyOf[0].enum).toEqual(["ETH", "USDC", "LINK"]);
    expect(INTENT_SCHEMA.properties.action.enum).toContain("swap");
    expect(validateIntent({ action: "swap", to: null, amount: "0.01", token: "ETH", token_out: "USDC", memo: null, question: null, period_days: null, duration_days: null }).ok).toBe(true);
    expect(validateIntent({ action: "transfer", to: null, amount: "1", token: "LINK", memo: null, question: null, period_days: null, duration_days: null }).ok).toBe(true);
    expect(plannerUserMessage({ userText: "x", contacts: [], balances: [], memos: [], ens: [], docFields: [], remote: false, tokens: ["ETH", "USDC", "LINK"] })).toContain("TOKENS: ETH, USDC, LINK");
  });
  it("the semantic layer (V-044/V-048) follows the token list too; \"$\" stays USDC only while USDC is the only dollar token", () => {
    expect(stepSchema(["ETH", "USDC", "cbBTC"]).properties.propose.anyOf[0].properties.token.anyOf[0].enum).toEqual(["ETH", "USDC", "cbBTC"]);
    expect(stepSchema().properties.args.anyOf[0].properties.token.anyOf[0].enum).toEqual(["ETH", "USDC"]);
    expect([...namedTokens("pay Alice 2 cbbtc", ["ETH", "USDC", "cbBTC"]).tokens]).toEqual(["cbBTC"]);
    expect(dollarToken("pay Alice $5", ["ETH", "USDC", "LINK"])).toEqual({ kind: "token", symbol: "USDC" });
    expect(dollarToken("pay Alice $5", ["ETH", "USDC", "USDC2"]).kind).toBe("ask");   // a user-added dollar-like token: a question
  });
  it("swap evidence uses the payment vetoes", () => {
    expect(swapEvidence("swap 0.01 ETH for USDC")).toBe("swap");
    expect(swapEvidence("please convert 5 USDC into ETH")).toBe("swap");
    for (const t of ["should I swap 0.01 ETH for USDC?", "don't swap my ETH", "I swapped 0.01 ETH yesterday", "swap 0.01 ETH for USDC tomorrow", "pay Alice 5 USDC"]) expect(swapEvidence(t), t).toBe("none");
  });
  it("groundSwap never takes the direction from the model", () => {
    const i = (p: Partial<Intent>): Intent => ({ action: "swap", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
    expect(groundSwap(i({ amount: "5", token: "USDC", token_out: "ETH" }), "sell 5 USDC for ETH", [ETH, USDC])).toMatchObject({ kind: "ok", amount: "5" });
    expect(groundSwap(i({ amount: "5", token: "ETH", token_out: "USDC" }), "swap ETH for 5 USDC", [ETH, USDC])).toMatchObject({ kind: "clarify", rule: "SWAP_EXACT_INPUT_ONLY" });
    expect(groundSwap(i({ amount: "0.01", token: "ETH", token_out: "ETH" }), "swap 0.01 ETH for ETH", [ETH, USDC])).toMatchObject({ kind: "clarify" });
  });
  it("minOut and the rate are exact integer arithmetic", () => {
    expect(minOutFor(318_600_000n, 50)).toBe(317_007_000n);
    expect(minOutFor(3n, 50)).toBe(3n);   // ceil keeps the kernel's floor (minOut x 10000 >= quote x 9950)
    expect(minOutFor(1n, 0)).toBe(1n);
    expect(swapRate(10n ** 16n, ETH, 318_600_000n, USDC)).toBe("1 ETH = 31860 USDC");
    expect(swapRate(30_000_000n, USDC, 942_000_000_000_000n, ETH)).toBe("1 USDC = 0.0000314 ETH");
  });
  it("the TS router constant is the chain.json one", () => {
    const c = JSON.parse(readFileSync(new URL("../../../contracts/chain.json", import.meta.url), "utf8")).uniswapV3;
    expect(SWAP_ROUTER).toBe(c.SwapRouter02.toLowerCase());
    expect(WETH).toBe(c.WETH.toLowerCase());
  });
});

// V-052 with swaps: the user changes the nonce in the wallet for each step. Step 1 (the exact token approval) moves no money: it is never
// counted, and step 2 is still prepared. Step 2 is counted once, as a swap (ledger "to" = the router), however it is found.
describe.skipIf(!ready)("nonce changed in the wallet during a swap (V-052)", () => {
  let r: Rig;
  beforeEach(() => { r = rig(); });
  /** Like sign(), but the wallet sends the tx with `nonce + bump`; `report` = false: the window never calls /signed. */
  async function signBumped(id: string, typed: string, n: number, bump: number, report = true) {
    const ap = await r.p.approve(id, typed);
    expect(ap.ok, ap.reason).toBe(true);
    const h = ("0x" + n.toString(16).padStart(64, "0")) as Hex;
    r.chain.txs.set(h, { from: ME, to: ap.tx!.to, value: BigInt(ap.tx!.value), input: ap.tx!.data, nonce: Number(ap.tx!.nonce) + bump, block: 102 });
    r.chain.head = 102n;
    if (ap.tx!.data.startsWith("0x095ea7b3")) r.fork.allowances.set(lc(ap.tx!.to), BigInt(decodeFunctionData({ abi: ERC20, data: ap.tx!.data }).args[1] as bigint));
    return report ? r.p.signed(id, { txHash: h }) : null;
  }
  const usdc = () => r.p.agentLimits().tokens.find((x) => x.symbol === "USDC")!;

  it("both steps sent with a changed nonce: step 1 not counted and step 2 still prepared; step 2 counted once, to the router", async () => {
    const t = await r.say("swap 30 USDC to ETH", { amount: "30", token: "USDC", token_out: "ETH" });
    const a = t.approval!;
    expect(a.swap).toMatchObject({ step: "approve" });
    const s1 = (await signBumped(a.approvalId, "30", 2, 1))!;
    expect(s1).toMatchObject({ ok: true, changed: expect.stringMatching(/^nonce \d+ instead of \d+$/) });
    expect(s1.next).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.vault.ledgerRows).toHaveLength(0);   // the approval moves no money
    const s2 = (await signBumped(s1.next!, "30", 3, 2))!;
    expect(s2).toMatchObject({ ok: true, changed: expect.stringMatching(/^nonce \d+ instead of \d+$/) });
    expect(r.vault.ledgerRows).toHaveLength(1);
    expect(r.vault.ledgerRows[0]).toMatchObject({ token: USDC.address, amount: "30000000", to: SWAP_ROUTER, kind: "swap" });
    expect(usdc()).toMatchObject({ spentToday: "30", reservedToday: "0" });
    // the reconciler later sees the same mined tx: still one row
    r.chain.getMinedNonce = async () => 100n;
    r.clock.t += 11;
    await r.p.reconcileNow();
    expect(r.vault.ledgerRows).toHaveLength(1);
  });

  it("step 2 mined with another nonce but never reported: the reconciler finds it by its contents and counts it once, as a swap", async () => {
    r.fork.allowances.set(USDC.address, 30_000_000n);   // exact allowance already in place: no step 1
    const t = await r.say("swap 30 USDC to ETH", { amount: "30", token: "USDC", token_out: "ETH" });
    expect(t.approval!.swap).toMatchObject({ step: "swap" });
    await signBumped(t.approval!.approvalId, "30", 4, 3, false);
    expect(usdc()).toMatchObject({ spentToday: "0", reservedToday: "30" });
    r.chain.getMinedNonce = async () => 100n;
    r.clock.t += 11;
    await r.p.reconcileNow();
    expect(r.vault.ledgerRows).toHaveLength(1);
    expect(r.vault.ledgerRows[0]).toMatchObject({ token: USDC.address, amount: "30000000", to: SWAP_ROUTER, kind: "swap", txHash: ("0x" + (4).toString(16).padStart(64, "0")) });
    r.clock.t += 11;
    await r.p.reconcileNow();
    expect(r.vault.ledgerRows).toHaveLength(1);
    expect(usdc()).toMatchObject({ spentToday: "30", reservedToday: "0" });
  });
});
