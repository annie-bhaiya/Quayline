// MetaMask Mobile by QR code (DECISIONS V-053). The approval page stays on this computer (127.0.0.1 only); MetaMask's own library
// (@metamask/connect-evm, pinned) carries each request over MetaMask's relay to the MetaMask app on the user's phone, end-to-end encrypted.
// The relay sees the two devices' IP addresses and when requests travel, never their content.
//
// The library is loaded only when the user picks MetaMask Mobile, so its code never runs in this window otherwise. It is set up so that:
//   - it never announces itself over EIP-6963 (it would show up as a second "MetaMask" in the picker and trigger its warning);
//   - it pairs with the phone even when the MetaMask extension is installed (preferExtension: false);
//   - it draws no UI of its own (headless): the page draws the QR code itself, so nothing is fetched for MetaMask's pop-up;
//   - its analytics are off (they would report usage to MetaMask);
//   - read-only requests are refused here: the library would answer them from an RPC on this computer, not from the phone, so a check
//     such as "can the wallet reach Sepolia" would be answered in the phone's name by someone else.
// eth_accounts and eth_chainId are answered by the library from its session with the phone (they do not ask the phone each time);
// eth_requestAccounts, wallet_switchEthereumChain, eth_sendTransaction and personal_sign go to the phone.
import { MM_MOBILE_RDNS, type Eip1193Like, type Wallet } from "./wallets.ts";

export { MM_MOBILE_RDNS };
export const MM_MOBILE_NAME = "MetaMask Mobile";
export const SEPOLIA_HEX = "0x" + (11155111).toString(16);
/** Required by the library for its read-only route. Never used by this page: those reads are refused below. */
const READ_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

/** Requests the library answers from READ_RPC instead of the phone (its RPC_HANDLED_METHODS, 2.1.1). Refused with 4200 (unsupported). */
export const NOT_FROM_PHONE: ReadonlySet<string> = new Set([
  "eth_blockNumber", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_blobBaseFee", "eth_feeHistory", "eth_getBalance", "eth_getCode",
  "eth_getStorageAt", "eth_call", "eth_estimateGas", "eth_getLogs", "eth_getProof", "eth_getTransactionCount", "eth_getBlockByNumber",
  "eth_getBlockByHash", "eth_getBlockTransactionCountByNumber", "eth_getBlockTransactionCountByHash", "eth_getUncleCountByBlockNumber",
  "eth_getUncleCountByBlockHash", "eth_getTransactionByHash", "eth_getTransactionByBlockNumberAndIndex", "eth_getTransactionByBlockHashAndIndex",
  "eth_getTransactionReceipt", "eth_getUncleByBlockNumberAndIndex", "eth_getUncleByBlockHashAndIndex", "eth_getFilterChanges", "eth_getFilterLogs",
  "eth_newBlockFilter", "eth_newFilter", "eth_newPendingTransactionFilter", "eth_sendRawTransaction", "eth_syncing", "eth_uninstallFilter",
]);

/** The part of the library's client this page uses (MetamaskConnectEVM, 2.1.1). */
export interface MobileClient {
  connect(o: { chainIds: string[] }): Promise<{ accounts: string[]; chainId: string }>;
  disconnect(): Promise<void>;
  getProvider(): Eip1193Like;
  readonly accounts: readonly string[];
  readonly status: string;
  /** The phone wallet's own name, once paired (WalletConnect: self-reported by the wallet). */
  peerName?(): string | undefined;
}
export type LoadMobileClient = (onUri: (uri: string) => void) => Promise<MobileClient>;

export type MobileStatus = "idle" | "loading" | "pairing" | "connected";
export interface MobileState { status: MobileStatus; uri?: string; account?: string; error?: string }

export interface MobileWallet {
  wallet: Wallet;
  state(): MobileState;
  /** Called on every state change. Returns an unsubscribe function. */
  onState(fn: () => void): () => void;
  /** Load the library (restores an earlier session with the phone, if any). Never opens a prompt. */
  prepare(): Promise<void>;
  /** Pair with the phone now (shows the QR code), instead of at the first approval. */
  connect(): Promise<void>;
  /** End the session with the phone; the next approval shows a new QR code. */
  disconnect(): Promise<void>;
}

const defaultLoad: LoadMobileClient = async (onUri) => {
  const { createEVMClient } = await import("@metamask/connect-evm");
  const client = await createEVMClient({
    dapp: { name: "Quayline approvals", url: globalThis.location?.origin ?? "http://127.0.0.1" },
    api: { supportedNetworks: { [SEPOLIA_HEX as `0x${string}`]: READ_RPC } },
    analytics: { enabled: false },
    ui: { headless: true, preferExtension: false, showInstallModal: false },
    skipAutoAnnounce: true,
    eventHandlers: { displayUri: onUri },
  });
  return client as unknown as MobileClient;
};

const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code });
const errText = (e: unknown): string => (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message : String(e));

/** `expectedAccount`: the account this app pays from (the policy owner the chat shows). The phone must connect with it: a session with
 *  only other accounts is ended at once, so the user is told while pairing, not at the first payment. Unknown (null or an error): not
 *  checked here; the approval still refuses another account. */
export interface MobileWalletOptions {
  expectedAccount?: () => Promise<string | null | undefined>;
  /** Which phone wallet this is (default: MetaMask Mobile). `app`: how messages name the app on the phone. */
  identity?: { uuid: string; name: string; rdns: string; app: string };
}
const MM_IDENTITY = { uuid: "quayline-metamask-mobile", name: MM_MOBILE_NAME, rdns: MM_MOBILE_RDNS, app: "the MetaMask app" };

export function createMobileWallet(load: LoadMobileClient = defaultLoad, opts: MobileWalletOptions = {}): MobileWallet {
  const id = opts.identity ?? MM_IDENTITY;
  const info = { uuid: id.uuid, name: id.name, rdns: id.rdns };
  /** A paired wallet's self-reported name, shown as "Trust Wallet (WalletConnect)". Text only (drawn with text nodes), at most 40 characters. */
  const named = (c: MobileClient): void => {
    const p = c.peerName?.()?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40);
    info.name = p ? `${p} (${id.name})` : id.name;
  };
  let st: MobileState = { status: "idle" };
  const subs = new Set<() => void>();
  const set = (s: MobileState): void => { st = s; for (const f of subs) { try { f(); } catch { /* a listener's error is its own */ } } };
  // listeners the page adds (watchWallet) before or after the library has loaded
  const listeners: { event: string; fn: (...a: unknown[]) => void }[] = [];
  let client: MobileClient | undefined;
  let loading: Promise<MobileClient> | undefined;

  let want: string | undefined;   // the app's account, read again at each check: the chat window can switch accounts (V-049)
  const expected = async (): Promise<string | undefined> => {
    try { const a = await opts.expectedAccount?.(); if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) want = a.toLowerCase(); } catch { /* keep the last known */ }
    return want;
  };
  /** The session's accounts with the app's own first. Only other accounts: the session is ended and the error says which account to use. */
  const settle = async (c: MobileClient, accounts: readonly string[]): Promise<string[]> => {
    if (!accounts.length) { set({ status: "idle" }); return []; }
    const w = await expected();
    if (!w) { named(c); set({ status: "connected", account: accounts[0] }); return [...accounts]; }
    const hit = accounts.find((a) => a.toLowerCase() === w);
    if (hit) { named(c); set({ status: "connected", account: hit }); return [hit, ...accounts.filter((a) => a !== hit)]; }
    const msg = `Your phone connected ${accounts.join(", ")}, but this app pays from ${w}. The connection was ended. In ${id.app} switch to ${w}, then press Connect phone and scan the new QR code.`;
    await c.disconnect().catch(() => undefined);
    info.name = id.name;
    set({ status: "idle", error: msg });
    throw rpcError(4100, msg);
  };
  const get = (): Promise<MobileClient> => {
    if (client) return Promise.resolve(client);
    loading ??= (async () => {
      set({ ...st, status: "loading", error: undefined });
      try {
        const c = await load((uri) => set({ ...st, status: "pairing", uri }));
        client = c;
        const p = c.getProvider();
        for (const l of listeners) p.on?.(l.event, l.fn);
        p.on?.("accountsChanged", (...a: unknown[]) => {
          const list = Array.isArray(a[0]) ? (a[0] as unknown[]).filter((x): x is string => typeof x === "string") : [];
          void settle(c, list).catch(() => undefined);
        });
        // keeps the reason when the session was ended by settle() (the library may report the disconnect after it)
        p.on?.("disconnect", () => set({ status: "idle", ...(st.error ? { error: st.error } : {}) }));
        if (c.status === "connected") await settle(c, c.accounts).catch(() => undefined);   // a restored session with another account is ended too
        else set({ status: "idle" });
        return c;
      } catch (e) {
        loading = undefined;
        set({ status: "idle", error: `${id.name} could not be loaded: ${errText(e)}` });
        throw e;
      }
    })();
    return loading;
  };

  let ended = 0;   // counts disconnect() calls: a pairing the user ended on purpose is not reported as an error
  const pair = async (c: MobileClient): Promise<string[]> => {
    if (c.status === "connected" && c.accounts.length) return settle(c, c.accounts);
    set({ status: "pairing" });
    const gen = ended;
    let r: { accounts: string[] };
    try { r = await c.connect({ chainIds: [SEPOLIA_HEX] }); }
    catch (e) {
      set(gen === ended ? { status: "idle", error: `Not connected: ${errText(e)}` } : { status: "idle" });
      throw e;
    }
    return settle(c, r.accounts);
  };

  const provider: Eip1193Like = {
    async request({ method, params }) {
      if (NOT_FROM_PHONE.has(method)) throw rpcError(4200, `${id.name}: ${method} is not sent (it would be answered by an RPC on this computer, not by the phone)`);
      const c = await get();
      if (method === "eth_requestAccounts") return pair(c);
      // the session's accounts, checked like a pairing (another account only: the session is ended), the app's own first
      if (method === "eth_accounts") return c.status === "connected" && c.accounts.length ? settle(c, c.accounts) : [];
      return c.getProvider().request(params === undefined ? { method } : { method, params });
    },
    on(event, fn) { listeners.push({ event, fn }); client?.getProvider().on?.(event, fn); },
    removeListener(event, fn) {
      const i = listeners.findIndex((l) => l.event === event && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
      client?.getProvider().removeListener?.(event, fn);
    },
  };

  return {
    // uuid: fixed, the page makes at most one of each; rdns: ours (wallets.ts drops any extension that announces it)
    wallet: { info, provider },
    state: () => st,
    onState(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
    async prepare() { await get().catch(() => undefined); },
    async connect() { await pair(await get()); },
    async disconnect() {
      ended++;
      const c = client;
      if (c) await c.disconnect().catch(() => undefined);
      info.name = id.name;
      set({ status: "idle" });
    },
  };
}
