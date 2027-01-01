import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export interface ChainConfig {
  chainId: number; forkUrlEnv: string; forkUrlDefault: string; pinnedForkBlock: number;
  delegation: Record<string, string>;
  tokens: { symbol: string; address: `0x${string}`; decimals: number }[];
}
export const chainConfig: ChainConfig = JSON.parse(readFileSync(join(here, "../../../contracts/chain.json"), "utf8"));
export const usdc = chainConfig.tokens.find((t) => t.symbol === "USDC")!;

/** $QUAYLINE_HOME (default ~/.quayline). */
export function alHome(): string { return process.env.QUAYLINE_HOME ?? join(homedir(), ".quayline"); }

export function anvilBin(): string {
  return process.env.ANVIL_BIN ?? (process.env.HOME ? join(process.env.HOME, ".foundry/bin/anvil") : "anvil");
}
