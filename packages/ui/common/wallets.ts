// Wallet discovery by EIP-6963 (multi-injected provider discovery), so the user CHOOSES which installed wallet signs, instead of whichever
// extension happened to claim `window.ethereum` (MetaMask, Rabby, Brave, Rainbow, ... all may; the winner is arbitrary). Pure logic, no DOM:
// the event target is injected so it is unit-tested with a fake. `eth.ts` getEthereum() asks `selectedProvider()` first.
//
// Rules:
//   - discovery not finished yet           -> NO provider (never window.ethereum while wallets may still be announcing)
//   - no EIP-6963 wallet announced        -> fall back to window.ethereum (an old wallet; it is shown as "not identified")
//   - exactly one announced, no warning   -> use it
//   - several announced, none chosen yet  -> NO provider: the page shows the picker and nothing can be signed until the user picks
//   - any warning (two wallets announce the same rdns, or a wallet calls itself MetaMask without MetaMask's rdns)
//                                         -> NO provider until the user picks one explicitly in this page; a remembered choice is not used
//   - the user's choice is remembered per window origin by the wallet's rdns (never an address) and re-applied only if exactly one
//     announced wallet has that rdns and there is no warning.
//
// rdns, name and icon are what the extension SAYS about itself; nothing here proves which extension it is. A choice is made by the
// announcement's uuid (unique per page load), so two wallets claiming the same rdns can still be told apart in the picker.
export interface Eip1193Like {
  request(a: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, fn: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, fn: (...args: unknown[]) => void): unknown;
}
export interface WalletInfo { uuid: string; name: string; rdns: string; icon?: string }
export interface Wallet { info: WalletInfo; provider: Eip1193Like }

interface Target {
  addEventListener(type: string, fn: (e: { detail?: unknown }) => void): void;
  removeEventListener(type: string, fn: (e: { detail?: unknown }) => void): void;
  dispatchEvent(e: unknown): boolean;
}

/** The rdns values MetaMask's own builds announce. */
export const METAMASK_RDNS: readonly string[] = ["io.metamask", "io.metamask.flask"];
/** Did the wallet ANNOUNCE MetaMask's rdns? (What it says, not a proof; see approval/grant.ts modeBSupport.) */
export const isMetaMaskRdns = (rdns: string | null | undefined): boolean => !!rdns && METAMASK_RDNS.includes(rdns);
/** The id of MetaMask Mobile by QR code (mobileWallet.ts, V-053). Ours, not an announced one: an extension that announces it is ignored,
 *  so nothing installed in the browser can pose as the phone. */
export const MM_MOBILE_RDNS = "quayline.metamask-mobile";
/** Phone wallets over WalletConnect (walletConnectWallet.ts, V-055). Ours too, for the same reason. */
export const WC_RDNS = "quayline.walletconnect";
/** The ids this page gives its own wallets; an announcement that uses one is ignored. */
const RESERVED_RDNS: ReadonlySet<string> = new Set([MM_MOBILE_RDNS, WC_RDNS]);
/** A wallet the page reaches on the user's phone (MetaMask Mobile, WalletConnect). */
export const isPhoneRdns = (rdns: string | null | undefined): boolean => !!rdns && RESERVED_RDNS.has(rdns);
/** Shown wherever Mode B (ongoing permissions) is hidden. */
export const MODE_B_ONLY_METAMASK = "Ongoing permissions are only available with MetaMask. You can still approve each payment.";

const isProvider = (p: unknown): p is Eip1193Like => !!p && typeof (p as Eip1193Like).request === "function";
const isInfo = (i: unknown): i is WalletInfo => !!i && typeof (i as WalletInfo).uuid === "string" && typeof (i as WalletInfo).name === "string" && typeof (i as WalletInfo).rdns === "string";

/** Ask every wallet to announce itself and collect the answers for `waitMs`. Duplicates (same uuid) are kept once. */
export function discoverWallets(target: Target = globalThis as unknown as Target, waitMs = 300, mkEvent: (t: string) => unknown = (t) => new Event(t)): Promise<Wallet[]> {
  return new Promise((resolve) => {
    const found = new Map<string, Wallet>();
    const on = (e: { detail?: unknown }) => {
      const d = e.detail as { info?: unknown; provider?: unknown } | undefined;
      if (d && isInfo(d.info) && isProvider(d.provider) && !RESERVED_RDNS.has(d.info.rdns) && !found.has(d.info.uuid)) found.set(d.info.uuid, { info: d.info, provider: d.provider });
    };
    target.addEventListener("eip6963:announceProvider", on);
    target.dispatchEvent(mkEvent("eip6963:requestProvider"));
    setTimeout(() => { target.removeEventListener("eip6963:announceProvider", on); resolve([...found.values()]); }, waitMs);
  });
}

/** Warnings about the announced wallets. Any warning means no wallet is picked automatically. */
export function walletWarnings(wallets: readonly Wallet[]): string[] {
  const out: string[] = [];
  const byRdns = new Map<string, Wallet[]>();
  for (const w of wallets) byRdns.set(w.info.rdns, [...(byRdns.get(w.info.rdns) ?? []), w]);
  for (const [rdns, ws] of byRdns) {
    if (ws.length < 2) continue;
    out.push(METAMASK_RDNS.includes(rdns)
      ? `${ws.length} wallets claim to be MetaMask (${rdns}): ${ws.map((w) => `"${w.info.name}"`).join(", ")}. At most one of them is the real MetaMask; another extension may be pretending. Choose carefully, or disable the extensions you do not use.`
      : `${ws.length} wallets announce the same id ${rdns}: ${ws.map((w) => `"${w.info.name}"`).join(", ")}. One of them may be pretending to be the other. Choose carefully, or disable the extensions you do not use.`);
  }
  for (const w of wallets) {
    if (/meta\s*mask/i.test(w.info.name) && !METAMASK_RDNS.includes(w.info.rdns)) out.push(`"${w.info.name}" calls itself MetaMask, but its id is ${w.info.rdns}, not MetaMask's. It is probably not MetaMask.`);
  }
  return out;
}

/** Which wallet to use without asking: the remembered one if exactly one wallet still has that rdns, the only one if there is one,
 *  else undefined (the user must choose). Never anything while there is a warning. */
export function chooseWallet(wallets: readonly Wallet[], savedRdns?: string | null): Wallet | undefined {
  if (walletWarnings(wallets).length) return undefined;
  if (savedRdns) {
    const hits = wallets.filter((w) => w.info.rdns === savedRdns);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined;
  }
  return wallets.length === 1 ? wallets[0] : undefined;
}

let known: readonly Wallet[] = [];
/** Wallets the page itself provides (MetaMask Mobile, WalletConnect; by QR code), listed after the announced ones. Never picked
 *  automatically, only by the user or as the remembered choice. */
let appWallets: Wallet[] = [];
let selected: Wallet | undefined;
let ready = false;
let readyResolve: () => void = () => {};
let readyPromise = new Promise<void>((r) => { readyResolve = r; });
const listeners = new Set<() => void>();
const SAVE_KEY = "quayline.wallet.rdns";
const read = (): string | null => { try { return globalThis.localStorage?.getItem(SAVE_KEY) ?? null; } catch { return null; } };
const write = (v: string): void => { try { globalThis.localStorage?.setItem(SAVE_KEY, v); } catch { /* private window: choice lasts until reload */ } };
const changed = (): void => { for (const f of listeners) { try { f(); } catch { /* a listener's error is its own */ } } };

/** Run discovery and apply the remembered / only wallet. Returns the wallets found (empty: fall back to window.ethereum). */
export async function initWallets(target?: Target, waitMs?: number): Promise<{ wallets: readonly Wallet[]; selected: Wallet | undefined; warnings: string[] }> {
  known = await discoverWallets(target, waitMs);
  const saved = read();
  // V-051: while there is a warning nothing is picked automatically, not even a remembered phone wallet (V-053, V-055)
  selected = walletWarnings(known).length ? undefined : (appWallets.find((w) => saved === w.info.rdns) ?? chooseWallet(known, saved));
  ready = true;
  readyResolve();
  changed();
  return { wallets: known, selected, warnings: walletWarnings(known) };
}
/** Resolves once the first discovery has finished. */
export const whenWalletsReady = (): Promise<void> => readyPromise;
/** The user picked a wallet in the picker (by the announcement's uuid, unique per page load). */
export function selectWallet(uuid: string): Wallet | undefined {
  const w = knownWallets().find((x) => x.info.uuid === uuid);
  if (w) { selected = w; write(w.info.rdns); changed(); }
  return w;
}
/** Called whenever the chosen wallet may have changed (discovery finished, the user picked). Returns an unsubscribe function. */
export function onWalletChange(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
/** Every wallet the picker lists: the announced ones, then the page's own (if any). */
export const knownWallets = (): readonly Wallet[] => [...known, ...appWallets];
/** Only the wallets that announced themselves (warnings are about these; the page's own wallet is not an extension). */
export const announcedWallets = (): readonly Wallet[] => known;
/** Add one of the page's own wallets (call before initWallets); undefined removes them all. */
export function setAppWallet(w: Wallet | undefined): void { appWallets = w ? [...appWallets.filter((x) => x.info.rdns !== w.info.rdns), w] : []; }
export const selectedWallet = (): Wallet | undefined => selected;
/** The provider the page must use, `"choose"` when the user must pick first (several wallets, or a warning), or null when none is announced
 *  (the caller may then use window.ethereum). Before discovery has finished: `"choose"`, so nothing signs with a wallet nobody picked. */
export function selectedProvider(): Eip1193Like | "choose" | null {
  if (!ready) return "choose";
  if (selected) return selected.provider;
  return known.length > 0 ? "choose" : null;
}
/** The chosen wallet's name for messages ("Rabby Wallet"), or a neutral phrase. */
export function walletName(): string {
  if (selected) return selected.info.name;
  return ready && known.length === 0 ? "your browser wallet" : "your wallet";
}
/** Test hook. */
export function _resetWallets(): void {
  known = []; appWallets = []; selected = undefined; ready = false; listeners.clear();
  readyPromise = new Promise<void>((r) => { readyResolve = r; });
}
