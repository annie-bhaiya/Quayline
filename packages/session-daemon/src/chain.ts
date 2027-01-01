// viem clients + SAK environment for the target chain (Sepolia or the local anvil fork of it).
import { createPublicClient, defineChain, http, type PublicClient } from "viem";
import { getSmartAccountsEnvironment, type SmartAccountsEnvironment } from "@metamask/smart-accounts-kit";
import { CHAIN_ID } from "./config.ts";

export function rpcUrl(): string { return process.env.QUAYLINE_RPC_URL ?? "http://127.0.0.1:8545"; }

export const chain = defineChain({
  id: CHAIN_ID, name: "Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl()] } },
});

export function makeClients(url = rpcUrl()) {
  const c = defineChain({ ...chain, rpcUrls: { default: { http: [url] } } });
  const publicClient = createPublicClient({ chain: c, transport: http(url) }) as PublicClient;
  return { chain: c, publicClient };
}

export function environment(): SmartAccountsEnvironment { return getSmartAccountsEnvironment(CHAIN_ID); }
