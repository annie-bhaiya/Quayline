// V-047: expected swap calldata, encoded by viem (not by the kernel), for kernel/tests/test_swap.cpp.
// Run: npx tsx kernel/tools/gen_swap_calldata.ts   -> kernel/tests/data/swap_calldata.json
// The pool addresses were read once from Factory.getPool on Sepolia (2026-11-24) and are also recomputed here by CREATE2.
import { writeFileSync } from "node:fs";
import { encodeAbiParameters, encodeFunctionData, getCreate2Address, keccak256, parseAbi, type Hex } from "viem";
import chain from "../../contracts/chain.json" with { type: "json" };

const u = chain.uniswapV3;
const lc = (a: string) => a.toLowerCase() as Hex;
const ROUTER = lc(u.SwapRouter02), WETH = lc(u.WETH), USDC = lc(chain.tokens[1]!.address);
const ME = "0x8ba1f109551bd432803012645ac136ddd64dba72";
const abi = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
  "function multicall(uint256 deadline,bytes[] data) payable returns (bytes[])",
  "function unwrapWETH9(uint256 amountMinimum,address recipient) payable",
  "function approve(address spender,uint256 amount) returns (bool)",
]);
const eis = (tokenIn: Hex, tokenOut: Hex, fee: number, recipient: Hex, amountIn: bigint, minOut: bigint) =>
  encodeFunctionData({ abi, functionName: "exactInputSingle", args: [{ tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }] });
const multicall = (deadline: bigint, data: Hex[]) => encodeFunctionData({ abi, functionName: "multicall", args: [deadline, data] });
const pool = (a: Hex, b: Hex, fee: number) => {
  const [t0, t1] = a < b ? [a, b] : [b, a];
  return lc(getCreate2Address({ from: lc(u.Factory), salt: keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee])), bytecodeHash: u.poolInitCodeHash as Hex }));
};

const DL = 1795000600n;
const cases = [
  { name: "eth_to_usdc", tokenIn: "0x0000000000000000000000000000000000000000", tokenOut: USDC, fee: 500, amountIn: "10000000000000000", minOut: "316000000", deadline: DL.toString(),
    to: ROUTER, value: "10000000000000000", data: multicall(DL, [eis(WETH, USDC, 500, lc(ME), 10n ** 16n, 316000000n)]) },
  { name: "usdc_to_eth", tokenIn: USDC, tokenOut: "0x0000000000000000000000000000000000000000", fee: 3000, amountIn: "100000000", minOut: "3100000000000000", deadline: DL.toString(),
    to: ROUTER, value: "0", data: multicall(DL, [eis(USDC, WETH, 3000, ROUTER, 100000000n, 3100000000000000n), encodeFunctionData({ abi, functionName: "unwrapWETH9", args: [3100000000000000n, lc(ME)] })]) },
  { name: "usdc_to_weth_erc20", tokenIn: USDC, tokenOut: WETH, fee: 10000, amountIn: "5000000", minOut: "150000000000000", deadline: DL.toString(),
    to: ROUTER, value: "0", data: multicall(DL, [eis(USDC, WETH, 10000, lc(ME), 5000000n, 150000000000000n)]) },
  { name: "approve_usdc", tokenIn: USDC, step: "approve", amountIn: "100000000", to: USDC, value: "0", data: encodeFunctionData({ abi, functionName: "approve", args: [ROUTER, 100000000n] }) },
];
const pools = [
  { a: WETH, b: USDC, fee: 500, address: pool(WETH, USDC, 500), getPool: "0x3289680dd4d6c10bb19b899729cda5eef58aeff1" },
  { a: USDC, b: WETH, fee: 3000, address: pool(USDC, WETH, 3000), getPool: "0x6ce0896eae6d4bd668fde41bb784548fb8f59b50" },
];
for (const p of pools) if (p.address !== p.getPool) throw new Error(`CREATE2 ${p.address} != getPool ${p.getPool}`);
writeFileSync(new URL("../tests/data/swap_calldata.json", import.meta.url), JSON.stringify({ me: ME, cases, pools }, null, 2) + "\n");
console.log(`wrote ${cases.length} calldata cases, ${pools.length} pools`);
