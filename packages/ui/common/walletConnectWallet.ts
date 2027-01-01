// Other phone wallets over WalletConnect (DECISIONS V-055): Trust, Rainbow, Zerion, OKX, Uniswap Wallet, Coinbase Wallet app, Ledger Live, ...
// Separate from MetaMask Mobile (mobileWallet.ts' default): its own picker entry, id, client, session and browser storage. It reuses that
// file's wrapper (createMobileWallet), so the same rules apply: the phone must connect with the app's account, no read is answered in
// the phone's name, the page draws the QR code itself.
//
// Kept to the minimum, so as little as possible leaves this computer:
//   - only the bare protocol client `@walletconnect/sign-client` (pinned); not Reown's AppKit / modal / ethereum-provider, which bring
//     their own UI, wallet lists fetched from Reown and analytics;
//   - telemetry off (`telemetryEnabled: false`: nothing is sent to pulse.walletconnect.org);
//   - Reown's origin check (Verify API) switched off: it would send Reown this page's origin and the id of every request; a page on
//     127.0.0.1 cannot be verified anyway, so wallets show it as unverified either way;
//   - the session asks for the two methods this page uses (eth_sendTransaction, personal_sign) on Sepolia, plus Ethereum mainnet as an
//     optional chain that many wallets need to accept the proposal; nothing is ever sent on mainnet, and a session without a Sepolia
//     account is ended at once with a clear message;
//   - our own metadata (no page title or icon is read), no RPC of Reown's (reads are refused, as for MetaMask Mobile).
//   - the relay URL's user agent (`ua=wc-2/js-2.26.0/linux-chrome-156…/browser:127.0.0.1:5174`: OS, browser version, page origin) is cut
//     to `wc-2/js-2.26.0` (scrubRelayUrl; the client offers no option for it);
// What still leaves: the encrypted messages through Reown's relay (wss://relay.walletconnect.org), with this computer's IP address, the
// project id and the timing; the phone wallet's push service (Apple / Google) when it wakes the phone.
import { createMobileWallet, SEPOLIA_HEX, type MobileClient, type MobileWallet, type MobileWalletOptions } from "./mobileWallet.ts";
import { WC_RDNS, type Eip1193Like } from "./wallets.ts";

export { WC_RDNS };
export const WC_NAME = "WalletConnect";
export const SEPOLIA_CAIP = "eip155:11155111";
/** Proposed next to Sepolia only so that wallets accept the proposal: many (Trust Wallet among them) refuse one whose chains they do not
 *  all offer over WalletConnect ("There was an issue with namespaces requested by the dapp"). Never used: every request this page sends
 *  carries SEPOLIA_CAIP, and only Sepolia accounts count. */
export const MAINNET_CAIP = "eip155:1";
/** Only what runApproval sends to a phone (Mode A payments and sign-in). */
export const WC_METHODS = ["eth_sendTransaction", "personal_sign"] as const;

/** A WalletConnect project id is 32 hex characters (dashboard.reown.com). Anything else: the option is not offered. */
export const validProjectId = (p: unknown): p is string => typeof p === "string" && /^[0-9a-f]{32}$/i.test(p.trim());

/** The part of SignClient this file uses (@walletconnect/sign-client 2.26.0). */
export interface WcSession { topic: string; expiry: number; namespaces: Record<string, { accounts: string[] }>; peer: { metadata: { name: string } } }
export interface WcSignClient {
  connect(p: { optionalNamespaces: Record<string, { chains: string[]; methods: string[]; events: string[] }> }): Promise<{ uri?: string; approval: () => Promise<WcSession> }>;
  request<T>(p: { topic: string; chainId: string; request: { method: string; params: unknown } }): Promise<T>;
  disconnect(p: { topic: string; reason: { code: number; message: string } }): Promise<void>;
  on(event: string, fn: (e: { topic?: string; params?: unknown }) => void): unknown;
  session: { getAll(): WcSession[] };
}
export type LoadSignClient = (projectId: string) => Promise<WcSignClient>;

/** The relay URL without the client's OS, browser version and page origin in `ua` (only the protocol and SDK version stay). Other URLs
 *  are returned unchanged. */
export function scrubRelayUrl(u: string): string {
  try {
    const x = new URL(u);
    if (!/(^|\.)walletconnect\.(org|com)$/.test(x.hostname) || !x.searchParams.has("ua")) return u;
    x.searchParams.set("ua", (x.searchParams.get("ua") ?? "").split("/").slice(0, 2).join("/"));
    return x.toString();
  } catch { return u; }
}
/** A WebSocket constructor that passes relay URLs through scrubRelayUrl. */
function scrubbingWebSocket(Base: typeof WebSocket): typeof WebSocket {
  const W = function (url: string | URL, protocols?: string | string[]) {
    const u = scrubRelayUrl(String(url));
    return protocols === undefined ? new Base(u) : new Base(u, protocols);
  } as unknown as typeof WebSocket;
  W.prototype = Base.prototype;
  Object.assign(W, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  return W;
}

const defaultLoadSignClient: LoadSignClient = async (projectId) => {
  // the client's WebSocket transport takes the global WebSocket once, when its module first runs: give it the scrubbing one for that
  // moment only (other sockets on this page are not affected), then put the original back
  const g = globalThis as { WebSocket?: typeof WebSocket };
  const orig = g.WebSocket;
  if (orig) g.WebSocket = scrubbingWebSocket(orig);
  let SignClient: typeof import("@walletconnect/sign-client").default;
  try { ({ default: SignClient } = await import("@walletconnect/sign-client")); } finally { if (orig) g.WebSocket = orig; }
  const client = await SignClient.init({
    projectId,
    telemetryEnabled: false,
    logger: "error",
    customStoragePrefix: "quayline-wc",
    metadata: { name: "Quayline approvals", description: "Approval window on this computer", url: globalThis.location?.origin ?? "http://127.0.0.1", icons: [] },
  });
  // Reown's origin check off: register() would load verify.walletconnect.org with this page's origin and each request's id
  const verify = (client.core as unknown as { verify: { register: (...a: unknown[]) => Promise<string>; resolve: (...a: unknown[]) => Promise<unknown> } }).verify;
  verify.register = async () => "";
  verify.resolve = async () => undefined;
  return client as unknown as WcSignClient;
};

const err = (code: number, message: string) => Object.assign(new Error(message), { code });
/** "eip155:11155111:0xabc…" -> "0xabc…" for Sepolia accounts only. */
const sepoliaAccounts = (s: WcSession | undefined): string[] =>
  (s?.namespaces.eip155?.accounts ?? []).filter((a) => a.startsWith(`${SEPOLIA_CAIP}:`)).map((a) => a.slice(SEPOLIA_CAIP.length + 1)).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a));

/** The MobileClient createMobileWallet drives, on top of a SignClient. Exported for tests. */
export function signClientAdapter(c: WcSignClient, onUri: (uri: string) => void, nowS: () => number = () => Math.floor(Date.now() / 1000)): MobileClient {
  // the newest live session with Sepolia accounts (restored after a reload)
  let session: WcSession | undefined = c.session.getAll().filter((s) => s.expiry > nowS() && sepoliaAccounts(s).length).sort((a, b) => b.expiry - a.expiry)[0];
  const ls = new Map<string, Set<(...a: unknown[]) => void>>();
  const emit = (ev: string, ...a: unknown[]) => { for (const f of ls.get(ev) ?? []) { try { f(...a); } catch { /* a listener's error is its own */ } } };
  const mine = (e: { topic?: string }) => !!session && e.topic === session.topic;
  c.on("session_update", (e) => {
    if (!mine(e) || !session) return;
    const ns = (e.params as { namespaces?: WcSession["namespaces"] } | undefined)?.namespaces;
    if (ns) { session = { ...session, namespaces: ns }; emit("accountsChanged", sepoliaAccounts(session)); }
  });
  c.on("session_event", (e) => {
    if (!mine(e)) return;
    const ev = (e.params as { event?: { name?: string; data?: unknown }; chainId?: string } | undefined)?.event;
    if (ev?.name === "accountsChanged" && Array.isArray(ev.data)) emit("accountsChanged", (ev.data as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.split(":").pop()!));
    if (ev?.name === "chainChanged") emit("chainChanged", ev.data);
  });
  const gone = (e: { topic?: string }) => { if (mine(e)) { session = undefined; emit("accountsChanged", []); emit("disconnect"); } };
  c.on("session_delete", gone);
  c.on("session_expire", gone);

  const provider: Eip1193Like = {
    async request({ method, params }) {
      switch (method) {
        case "eth_accounts": return sepoliaAccounts(session);
        // the session holds Sepolia only: every request below is sent with chainId eip155:11155111
        case "eth_chainId": return session ? SEPOLIA_HEX : null;
        case "wallet_switchEthereumChain": {
          const want = String((params as { chainId?: string }[] | undefined)?.[0]?.chainId ?? "").toLowerCase();
          if (want === SEPOLIA_HEX) return null;
          throw err(4902, "only Sepolia is connected over WalletConnect");
        }
      }
      if (!(WC_METHODS as readonly string[]).includes(method)) throw err(4200, `${WC_NAME}: ${method} is not sent to the phone`);
      if (!session) throw err(4100, "not connected to a phone wallet: press Connect phone and scan the QR code");
      return c.request({ topic: session.topic, chainId: SEPOLIA_CAIP, request: { method, params } });
    },
    on(ev, fn) { ls.set(ev, (ls.get(ev) ?? new Set()).add(fn)); },
    removeListener(ev, fn) { ls.get(ev)?.delete(fn); },
  };
  return {
    async connect() {
      const { uri, approval } = await c.connect({ optionalNamespaces: { eip155: { chains: [SEPOLIA_CAIP, MAINNET_CAIP], methods: [...WC_METHODS], events: ["accountsChanged", "chainChanged"] } } });
      if (uri) onUri(uri);
      const s = await approval();
      if (!sepoliaAccounts(s).length) {
        // the wallet accepted, but only for chains this page never uses: end it, and say why
        await c.disconnect({ topic: s.topic, reason: { code: 6000, message: "User disconnected." } }).catch(() => undefined);
        const who = s.peer.metadata.name?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40) || "The wallet";
        throw err(4901, `${who} connected, but not for Sepolia: it offers no Sepolia account over WalletConnect. Turn on test networks (Sepolia) in the wallet and connect again, or use another wallet.`);
      }
      session = s;
      return { accounts: sepoliaAccounts(session), chainId: SEPOLIA_HEX };
    },
    async disconnect() {
      const s = session;
      session = undefined;
      if (s) await c.disconnect({ topic: s.topic, reason: { code: 6000, message: "User disconnected." } }).catch(() => undefined);
    },
    getProvider: () => provider,
    get accounts() { return sepoliaAccounts(session); },
    get status() { return session && sepoliaAccounts(session).length ? "connected" : "disconnected"; },
    peerName: () => session?.peer.metadata.name,
  };
}

/** The WalletConnect phone wallet, or undefined without a valid project id (then the picker does not offer it). */
export function createWalletConnectWallet(projectId: string | undefined, opts: Pick<MobileWalletOptions, "expectedAccount"> & { loadSignClient?: LoadSignClient } = {}): MobileWallet | undefined {
  if (!validProjectId(projectId)) return undefined;
  const load = opts.loadSignClient ?? defaultLoadSignClient;
  return createMobileWallet(async (onUri) => signClientAdapter(await load(projectId.trim()), onUri), {
    ...(opts.expectedAccount ? { expectedAccount: opts.expectedAccount } : {}),
    identity: { uuid: "quayline-walletconnect", name: WC_NAME, rdns: WC_RDNS, app: "the wallet app on your phone" },
  });
}
