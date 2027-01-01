// V-047 token swaps: reads on the LOCAL fork that the swap path needs, and the allowance reads the simulator appends after a
// simulated tx. Everything read here is UNTRUSTED data (pool state can be manipulated, a token contract can return anything):
// the quote only sets minOut, which the kernel bounds by the policy's slippage and the simulation must then meet.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getCreate2Address, keccak256, parseAbi, toHex, type Hex } from "viem";
import type { Address, SimOptions, Token } from "../../shared/src/index.ts";
import { chainConfig } from "./paths.ts";
import { rpcCall } from "./rpc.ts";
import { isLocalUrl } from "./simulator.ts";

interface UniswapConfig { Factory: string; SwapRouter02: string; QuoterV2: string; WETH: string; poolInitCodeHash: string; feeTiers: number[] }
export const UNISWAP = (chainConfig as unknown as { uniswapV3: UniswapConfig }).uniswapV3;
export const SWAP_ROUTER = UNISWAP.SwapRouter02.toLowerCase() as Address;
export const WETH = UNISWAP.WETH.toLowerCase() as Address;
export const FEE_TIERS = UNISWAP.feeTiers;
const ZERO = "0x0000000000000000000000000000000000000000";

/** The Uniswap v3 pool of a pair and fee tier (CREATE2 from the factory; ETH = WETH), lowercase. The kernel derives the same address. */
export function uniswapPool(a: string, b: string, fee: number): Address {
  const x = (a.toLowerCase() === ZERO ? WETH : a.toLowerCase()) as Hex, y = (b.toLowerCase() === ZERO ? WETH : b.toLowerCase()) as Hex;
  const [t0, t1] = x < y ? [x, y] : [y, x];
  return getCreate2Address({ from: UNISWAP.Factory as Hex, salt: keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee])), bytecodeHash: UNISWAP.poolInitCodeHash as Hex }).toLowerCase() as Address;
}

const ERC20 = parseAbi([
  "function allowance(address owner,address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);
const ERC20_BYTES32 = parseAbi(["function symbol() view returns (bytes32)"]);
const QUOTER = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);

/** eth_simulateV1 calls that read each allowance; appended after the simulated tx so they see its effect. */
export function allowanceCalls(from: Address, q: NonNullable<SimOptions["allowances"]>): { from: Address; to: Address; data: Hex }[] {
  return q.map((a) => ({ from, to: a.token, data: encodeFunctionData({ abi: ERC20, functionName: "allowance", args: [a.owner, a.spender] }) }));
}
/** Their results, in the same order. A failed or malformed read throws (the caller fails closed: no simulation, no approval). */
export function decodeAllowances(q: NonNullable<SimOptions["allowances"]>, results: { status: string; returnData: Hex }[]): { token: Address; owner: Address; spender: Address; amount: string }[] {
  if (results.length !== q.length) throw new Error("allowance reads missing from the simulation");
  return q.map((a, i) => {
    const r = results[i]!;
    if (r.status !== "0x1") throw new Error(`allowance read on ${a.token} failed in the simulation`);
    const v = decodeFunctionResult({ abi: ERC20, functionName: "allowance", data: r.returnData }) as bigint;
    return { token: a.token.toLowerCase() as Address, owner: a.owner.toLowerCase() as Address, spender: a.spender.toLowerCase() as Address, amount: v.toString() };
  });
}

export interface SwapQuote { fee: number; amountOut: bigint }
/** What the orchestrator's swap path reads (a fake in tests). */
export interface SwapReaderApi {
  /** QuoterV2.quoteExactInputSingle over the fee tiers; the tiers with a pool and a non-zero output. Empty = no pool for this pair. */
  quote(tokenIn: Token, tokenOut: Token, amountIn: bigint): Promise<SwapQuote[]>;
  allowance(token: Address, owner: Address, spender: Address): Promise<bigint>;
  /** decimals() and symbol() of a token contract, as returned (untrusted, unsanitised but length-capped). null = not an ERC-20. */
  tokenInfo(address: Address): Promise<{ decimals: number; symbol: string; hasCode: boolean } | null>;
}

/** Reads on the local anvil fork (the pair, the amount and the user's address stay on this machine). Live Sepolia (`--live`):
 *  the fork only moves when the simulator resets it, so the reads go to the live read RPC instead (`liveRead`: the same RPC, and the
 *  same Tor egress, that already serves the live balance / nonce reads), else a quote or an allowance could be stale. */
export class SwapReader implements SwapReaderApi {
  constructor(private forkUrl: string, opts: { liveRead?: boolean } = {}) {
    if (!opts.liveRead && !isLocalUrl(forkUrl)) throw new Error(`SwapReader refuses non-local RPC ${forkUrl}: quotes run on the local fork only`);
  }
  private call(to: string, data: Hex, gas?: bigint): Promise<Hex> {
    return rpcCall<Hex>(this.forkUrl, "eth_call", [{ to, data, ...(gas ? { gas: toHex(gas) } : {}) }, "latest"], 20_000);
  }
  async quote(tokenIn: Token, tokenOut: Token, amountIn: bigint): Promise<SwapQuote[]> {
    const tin = (tokenIn.address === ZERO ? WETH : tokenIn.address) as Address, tout = (tokenOut.address === ZERO ? WETH : tokenOut.address) as Address;
    const out: SwapQuote[] = [];
    for (const fee of FEE_TIERS) {
      const data = encodeFunctionData({ abi: QUOTER, functionName: "quoteExactInputSingle", args: [{ tokenIn: tin, tokenOut: tout, amountIn, fee, sqrtPriceLimitX96: 0n }] });
      try {
        const r = await this.call(UNISWAP.QuoterV2, data, 3_000_000n);
        const [amountOut] = decodeFunctionResult({ abi: QUOTER, functionName: "quoteExactInputSingle", data: r }) as readonly [bigint, bigint, number, bigint];
        if (amountOut > 0n) out.push({ fee, amountOut });
      } catch { /* no pool at this tier, or no liquidity: QuoterV2 reverts */ }
    }
    return out;
  }
  async allowance(token: Address, owner: Address, spender: Address): Promise<bigint> {
    const r = await this.call(token, encodeFunctionData({ abi: ERC20, functionName: "allowance", args: [owner, spender] }));
    return decodeFunctionResult({ abi: ERC20, functionName: "allowance", data: r }) as bigint;
  }
  async tokenInfo(address: Address): Promise<{ decimals: number; symbol: string; hasCode: boolean } | null> {
    const code = await rpcCall<Hex>(this.forkUrl, "eth_getCode", [address, "latest"], 20_000);
    if (!code || code === "0x") return { decimals: 0, symbol: "", hasCode: false };
    let decimals: number;
    try { decimals = Number(decodeFunctionResult({ abi: ERC20, functionName: "decimals", data: await this.call(address, encodeFunctionData({ abi: ERC20, functionName: "decimals" }), 200_000n) })); }
    catch { return null; }
    let symbol = "";
    try {
      const raw = await this.call(address, encodeFunctionData({ abi: ERC20, functionName: "symbol" }), 200_000n);
      if (raw.length > 2 + 2 * 32 * 8) symbol = "";   // a symbol longer than a few words is not one we look at
      else {
        try { symbol = decodeFunctionResult({ abi: ERC20, functionName: "symbol", data: raw }) as string; }
        catch {   // old tokens (MKR-style) return bytes32
          const b = decodeFunctionResult({ abi: ERC20_BYTES32, functionName: "symbol", data: raw }) as Hex;
          symbol = Buffer.from(b.slice(2), "hex").toString("utf8").replace(/\u0000+$/, "");
        }
      }
    } catch { symbol = ""; }
    return { decimals, symbol: symbol.slice(0, 256), hasCode: true };
  }
}
