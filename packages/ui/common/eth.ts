import type { Tx } from "./types.ts";
import { selectedProvider } from "./wallets.ts";

export const SEPOLIA = 11155111;
export interface Eip1193 {
  request(a: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, fn: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, fn: (...args: unknown[]) => void): unknown;
}

/** The wallet to sign with: the EIP-6963 wallet the user chose (wallets.ts); with several installed and none chosen (or discovery still
 *  running), nothing (the picker is shown); with none announced, window.ethereum as before. */
export function getEthereum(): Eip1193 | null {
  const sel = selectedProvider();
  if (sel === "choose") return null;
  if (sel) return sel;
  const e = (globalThis as { ethereum?: Eip1193 }).ethereum;
  return e && typeof e.request === "function" ? e : null;
}

export const hexQ = (v: string | number | bigint): string => "0x" + BigInt(v).toString(16);
export const utf8Hex = (s: string): string =>
  "0x" + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

/** Build the exact eth_sendTransaction params from the orchestrator's Tx. */
export function txToRpc(tx: Tx, from: string): Record<string, string> {
  return {
    from, to: tx.to, value: hexQ(tx.value), data: tx.data,
    gas: hexQ(tx.gas), maxFeePerGas: hexQ(tx.maxFeePerGas), maxPriorityFeePerGas: hexQ(tx.maxPriorityFeePerGas),
    nonce: hexQ(tx.nonce), chainId: hexQ(tx.chainId), type: "0x2",
  };
}

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

export async function connectAccount(eth: Eip1193): Promise<string> {
  // Already connected: reuse it without opening a connect prompt.
  const have = await eth.request({ method: "eth_accounts" }).catch(() => []);
  if (Array.isArray(have) && isAddr(have[0])) return have[0];
  const accts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accts?.[0]) throw new Error("the wallet returned no account; tick your account in the wallet's connect window");
  return accts[0];
}

export async function ensureChain(eth: Eip1193, chainId: number): Promise<void> {
  // A wallet may refuse even eth_chainId while its current network is off (Frame); switching is then exactly what helps, so try it.
  const cur = toChain(await eth.request({ method: "eth_chainId" }).catch(() => null));
  if (cur === chainId) return;
  await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexQ(chainId) }] });
  const after = Number(BigInt((await eth.request({ method: "eth_chainId" })) as string));
  if (after !== chainId) throw new Error(`wallet is on chain ${after}, need ${chainId}`);
}

export const sameAddr = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const toChain = (v: unknown): number | null => { try { return typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? Number(BigInt(v)) : null; } catch { return null; } };

/** Read the wallet's account and network again, right before a signature. Returns why it is not safe to sign, or null when the wallet is
 *  still on `account` and `chainId`. Opens no prompt (eth_accounts and eth_chainId only). */
export async function recheckWallet(eth: Eip1193, account: string, chainId: number): Promise<string | null> {
  const accts = await eth.request({ method: "eth_accounts" }).catch(() => null);
  const now = Array.isArray(accts) ? accts[0] : undefined;
  if (!isAddr(now)) return `the wallet no longer shares an account with this page (was ${account}); unlock it and connect ${account}`;
  if (!sameAddr(now, account)) return `the wallet's account is now ${now}, not ${account}`;
  const c = toChain(await eth.request({ method: "eth_chainId" }).catch(() => null));
  if (c !== chainId) return `the wallet's network is now ${c ?? "unknown"}, not ${chainId}`;
  return null;
}

/** Can the wallet reach the network it is on? Asked (read-only, no prompt) before the orchestrator releases a payment: a wallet whose RPC is
 *  down would only fail at the send, with the amount already reserved. Returns the wallet's error, or null when it answered or when it does
 *  not support the question. */
export async function chainProblem(eth: Eip1193, timeoutMs = 10_000): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      eth.request({ method: "eth_blockNumber" }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error(`the network took longer than ${Math.round(timeoutMs / 1000)} s to answer`)), timeoutMs); }),
    ]);
    return null;
  } catch (e) {
    const { code, message } = (e ?? {}) as { code?: number; message?: string };
    const unsupported = code === 4100 || code === 4200 || (code === -32601 && !/connection/i.test(message ?? ""));
    return unsupported ? null : e ?? new Error("no answer");
  } finally { clearTimeout(timer); }
}

/** Watch the wallet's EIP-1193 `accountsChanged` and `chainChanged` events from now on. An event that only repeats the expected account /
 *  chain (some wallets emit one on connect or after a switch) is not a change. `changed()` says what changed first, or null. Wallets that
 *  do not emit events are still covered by recheckWallet() right before signing. */
export function watchWallet(eth: Eip1193, account: string, chainId: number): { changed(): string | null; stop(): void } {
  let why: string | null = null;
  const onAccounts = (...a: unknown[]) => {
    const list = a[0];
    const now = Array.isArray(list) ? list[0] : undefined;
    if (!why && !(isAddr(now) && sameAddr(now, account))) why = isAddr(now) ? `the wallet's account changed to ${now}` : "the wallet disconnected the account";
  };
  const onChain = (...a: unknown[]) => {
    const c = toChain(a[0]);
    if (!why && c !== chainId) why = `the wallet's network changed to ${c ?? String(a[0])}`;
  };
  const can = typeof eth.on === "function";
  if (can) { eth.on!("accountsChanged", onAccounts); eth.on!("chainChanged", onChain); }
  return {
    changed: () => why,
    stop: () => {
      if (!can || typeof eth.removeListener !== "function") return;
      eth.removeListener("accountsChanged", onAccounts);
      eth.removeListener("chainChanged", onChain);
    },
  };
}
