// Chain constants (contracts/chain.json) and small shared helpers for the session daemon.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address, type Hex } from "viem";

const chainJsonPath = fileURLToPath(new URL("../../../contracts/chain.json", import.meta.url));
export const chainJson = JSON.parse(readFileSync(chainJsonPath, "utf8")) as {
  chainId: number;
  tokens: { symbol: string; address: Address; decimals: number }[];
  delegation: Record<string, string>;
  selectors: Record<string, Hex>;
};

export const CHAIN_ID = chainJson.chainId;
export const USDC = chainJson.tokens.find((t) => t.symbol === "USDC")!;
export const ETH = chainJson.tokens.find((t) => t.symbol === "ETH")!;
/** The zero address stands for native ETH everywhere (contracts/chain.json tokens, Intent token, StandingPermission.token). */
export const NATIVE: Address = "0x0000000000000000000000000000000000000000";
export const isNative = (token: string): boolean => token.toLowerCase() === NATIVE;
/** Token metadata (symbol, decimals) by address; native ETH for the zero address. */
export function tokenMeta(address: string): { symbol: string; address: Address; decimals: number } {
  const t = chainJson.tokens.find((x) => x.address.toLowerCase() === address.toLowerCase());
  if (!t) throw new Error(`unknown token ${address}`);
  return { symbol: t.symbol, address: t.address.toLowerCase() as Address, decimals: t.decimals };
}
export const DELEGATION_MANAGER = chainJson.delegation.DelegationManager as Address;
export const TRANSFER_SELECTOR = chainJson.selectors.transfer as Hex;

export function alHome(): string { return process.env.QUAYLINE_HOME ?? join(homedir(), ".quayline"); }
export function sessionSockPath(home = alHome()): string { return join(home, "run", "session.sock"); }
export function sessionKernelSockPath(home = alHome()): string { return join(home, "run", "session-kernel.sock"); }
export function permissionsFile(home = alHome()): string { return join(home, "permissions.json"); }

export const lc = (a: string): Address => a.toLowerCase() as Address;
export const cs = (a: string): Address => getAddress(a);
