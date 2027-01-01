// Test helpers: anvil Sepolia fork on port 18546, fresh keys, USDC funding via storage slot.
import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWalletClient, encodeFunctionData, http, keccak256, encodeAbiParameters, pad, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { makeClients } from "../src/chain.ts";
import { DELEGATION_MANAGER, USDC } from "../src/config.ts";

export const PORT = 18546;
export const URL_ = `http://127.0.0.1:${PORT}`;
export const FORK_URL = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";

let proc: ChildProcess | undefined;

export async function startAnvil(): Promise<void> {
  const anvil = process.env.ANVIL_BIN ?? join(homedir(), ".foundry", "bin", "anvil");   // same rule as packages/simulator/src/paths.ts
  // The pinned block 12089000 is not served by the free public RPC (non-archive), so fork the head.
  proc = spawn(anvil, ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "11155111", "--silent"], { stdio: "ignore" });
  const { publicClient } = makeClients(URL_);
  for (let i = 0; i < 120; i++) {
    try { await publicClient.getBlockNumber(); return; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("anvil did not start");
}
export function stopAnvil() { proc?.kill("SIGTERM"); proc = undefined; }

export const freshKey = () => generatePrivateKey();
export const clients = () => makeClients(URL_);
const rpc = (m: string, p: unknown[]) => clients().publicClient.request({ method: m as any, params: p as any });

export const setEth = (a: Address, wei = 10n ** 19n) => rpc("anvil_setBalance", [a, toHex(wei)]);
/** USDC (Circle FiatToken v2.2) keeps balances in `balanceAndBlacklistStates`, mapping at storage slot 9. */
export async function setUsdc(a: Address, amount: bigint) {
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n]));
  await rpc("anvil_setStorageAt", [USDC.address, slot, pad(toHex(amount), { size: 32 })]);
}
export async function usdcBalance(pc: PublicClient, a: Address): Promise<bigint> {
  return (await pc.readContract({ address: USDC.address, abi: [{ type: "function", name: "balanceOf", stateMutability: "view",
    inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [a] })) as bigint;
}
export async function advance(seconds: number) { await rpc("evm_increaseTime", [seconds]); await rpc("evm_mine", []); }
export async function now(pc: PublicClient) { return Number((await pc.getBlock()).timestamp); }

/** funded fresh EOA that pays for smart-account deployment */
export async function deployerFor() {
  const acct = privateKeyToAccount(freshKey()); await setEth(acct.address);
  const { chain, publicClient } = clients();
  const w = createWalletClient({ account: acct, chain, transport: http(URL_) });
  return { async sendTx(tx: { to: Address; data: Hex }) {
    const h = await w.sendTransaction({ ...tx, value: 0n });
    await publicClient.waitForTransactionReceipt({ hash: h });
  } };
}

/** Send tx from `account` with a fixed gas limit so on-chain reverts are mined instead of failing estimation. */
export async function sendRaw(key: Hex, to: Address, data: Hex): Promise<"success" | "reverted"> {
  const { chain, publicClient } = clients();
  const w = createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(URL_) });
  const h = await w.sendTransaction({ to, data, value: 0n, gas: 1_500_000n });
  return (await publicClient.waitForTransactionReceipt({ hash: h })).status;
}

export async function impersonateSend(from: Address, to: Address, data: Hex) {
  await rpc("anvil_impersonateAccount", [from]); await setEth(from);
  const h = (await rpc("eth_sendTransaction", [{ from, to, data, gas: "0x7a120" }])) as Hex;
  await clients().publicClient.waitForTransactionReceipt({ hash: h });
  await rpc("anvil_stopImpersonatingAccount", [from]);
}
export { DELEGATION_MANAGER, encodeFunctionData };
