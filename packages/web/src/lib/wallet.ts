// Which wallet signs (EIP-6963). Discovery, the remembered choice, the warnings and the Mode B check live in the protocol layer
// (packages/ui); this decides what the picker shows (pickerModel, pure and tested) and draws it.
// A choice is made by the announcement's uuid, never by rdns: two wallets can announce the same rdns (one of them pretending).
// Pages that sign (Account, Limits, the NFT card) get the picked wallet from pickedWallet(), which runs discovery first if this page has
// not run it yet. Without that, getEthereum() gives nothing until discovery is done, and the page would wrongly say there is no wallet.
import { demo } from "./demo.ts";
import { el, clear, uid } from "./dom.ts";
import { icon } from "./icons.ts";
import {
  addPhoneWallets, announcedWallets, drawPhonePanel, leavePhones, phoneLabel, preparePhone, type PhoneOptions,
  getEthereum, grantPermissionTypes, isPhoneRdns, initWallets, knownWallets, modeBSupport, safeIcon, selectWallet, selectedProvider, selectedWallet,
  utf8Hex, walletLabel, walletName, walletWarnings, whenWalletsReady, type ApprovalView, type Eip1193, type Wallet, type WalletInfo,
} from "./proto.ts";

export const NO_WALLET_TEXT = "Install or enable an Ethereum wallet (for example MetaMask, Rabby, Coinbase Wallet, Brave Wallet, Rainbow or Frame) in this browser profile, then reload. Nothing can be signed without it.";
export const NO_WALLET_SELECTED_TEXT = "No wallet selected. Several wallets are installed: choose the one to sign with under Wallet on the Account page.";

let discovery: Promise<void> | null = null;
/** Run wallet discovery once per page, unless it already ran (or is running). Never re-run after it finished: that would drop a choice the
 *  person made in this page. Before discovery nothing is known and the provider is "choose"; after it, never both. */
export function ensureWallets(): Promise<void> {
  if (demo) return Promise.resolve();
  if (discovery) return discovery;
  // announced wallets only: the approval window's phone wallets are listed before discovery and must not make it look already done
  if (!(selectedProvider() === "choose" && announcedWallets().length === 0)) return Promise.resolve();
  const run: Promise<void> = initWallets().then(() => undefined).finally(() => { if (discovery === run) discovery = null; });
  discovery = run;
  return run;
}

export type PickedWallet = { ok: true; eth: Eip1193; name: string } | { ok: false; reason: string };
/** The wallet picked in the wallet chooser (or the only one), with its name for messages. Runs discovery first if needed. Several wallets
 *  and none picked: a clear "no wallet selected" reason, never some default wallet. */
export async function pickedWallet(): Promise<PickedWallet> {
  await ensureWallets();
  const eth = demo ? null : getEthereum();
  if (eth) return { ok: true, eth, name: walletName() };
  return { ok: false, reason: knownWallets().length ? NO_WALLET_SELECTED_TEXT : `No wallet found. ${NO_WALLET_TEXT}` };
}

const shortA = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** Sign a plain message (personal_sign) as `who` with the picked wallet. The reason names that wallet. */
export async function personalSign(message: string, who: string): Promise<{ ok: true; sig: string } | { ok: false; reason: string; rejected: boolean }> {
  const w = await pickedWallet();
  if (!w.ok) return { ok: false, reason: w.reason, rejected: false };
  try { return { ok: true, sig: (await w.eth.request({ method: "personal_sign", params: [utf8Hex(message), who] })) as string }; }
  catch (e) {
    if ((e as { code?: number }).code === 4001) return { ok: false, reason: `You rejected the signature in ${w.name}.`, rejected: true };
    return { ok: false, reason: `${w.name} didn't sign: ${(e as Error).message}. Make sure ${shortA(who)} is connected to this page in ${w.name}.`, rejected: false };
  }
}

export interface PickerModel {
  /** none: no wallet announced; single: one wallet, chosen, no warning; choose: the person must pick; chosen: picked from several (or after a warning). */
  state: "none" | "single" | "choose" | "chosen";
  /** Duplicate rdns / fake-MetaMask warnings. While there is one, nothing is picked automatically (wallets.ts). */
  warnings: string[];
  /** One option per announcement, keyed by its uuid. */
  options: { value: string; label: string }[];
  /** The uuid of the chosen wallet, or "". */
  value: string;
  chosen: WalletInfo | null;
  /** none + window.ethereum present: an old wallet that does not identify itself. */
  legacy: boolean;
}

/** What the picker shows, from the discovered wallets and the current choice. Pure. `label` names a wallet in the list (a phone
 *  wallet has its own label, see phoneLabel). */
export function pickerModel(wallets: readonly Wallet[], chosen: Wallet | undefined, legacyProvider: boolean,
  label: (w: Wallet) => string | undefined = () => undefined): PickerModel {
  const warnings = walletWarnings(wallets.filter((w) => !isPhoneRdns(w.info.rdns)));   // the page's own phone entries are not announcements
  const options = wallets.map((w) => ({ value: w.info.uuid, label: label(w) ?? walletLabel(w.info) }));
  const info = chosen?.info ?? null;
  const state = !wallets.length ? "none" : wallets.length === 1 && !warnings.length && chosen ? "single" : chosen ? "chosen" : "choose";
  return { state, warnings, options, value: info?.uuid ?? "", chosen: info, legacy: !wallets.length && legacyProvider };
}

/** Draw the wallet picker in `host`. `phones` (the approval window only): also offer phone wallets by QR code, added before discovery so a
 *  remembered phone wallet is chosen again; the chosen phone's panel (relay notice, QR code, connection) is drawn under the picker. */
export async function mountWallet(host: HTMLElement, phones?: PhoneOptions): Promise<void> {
  if (phones) addPhoneWallets(phones, () => draw(host));
  await ensureWallets();   // not initWallets(): coming back to the page must not run discovery again and drop the choice
  if (phones) preparePhone(selectedWallet());   // restores an earlier session with the phone, opens nothing
  draw(host);
}

const PANEL = { box: "note info", err: "note stop", brief: true };

function walletLine(i: WalletInfo): HTMLElement {
  const src = safeIcon(i.icon);
  return el("span", { class: "wallet-id" },
    src ? el("img", { src, alt: "", width: 16, height: 16, style: { verticalAlign: "middle", marginRight: "6px" } }) : null,
    el("strong", null, i.name), " ", el("span", { class: "muted small mono" }, i.rdns));
}

function draw(host: HTMLElement): void {
  clear(host);
  const m = pickerModel(knownWallets(), selectedWallet(), !!getEthereum() && selectedProvider() === null, phoneLabel);
  if (m.state === "none") {
    host.append(m.legacy
      ? el("div", { class: "wallet" }, "Signing with a browser wallet that does not identify itself. It can sign each payment; standing orders need MetaMask.")
      : el("div", { class: "note stop" }, el("strong", null, "No wallet found. "), NO_WALLET_TEXT));
    return;
  }
  for (const w of m.warnings) host.append(el("div", { class: "note stop" }, el("strong", null, "Warning. "), w));
  if (m.state === "single" && m.chosen) {
    host.append(el("div", { class: "wallet" }, el("span", { class: "ex-icon" }, icon("wallet")), el("span", null, "Signs with ", walletLine(m.chosen))));
    drawPhonePanel(host, PANEL);
    return;
  }
  const id = uid("wallet");
  const select = el("select", { id }) as HTMLSelectElement;
  if (m.state === "choose") select.append(el("option", { value: "" }, "Choose a wallet"));
  for (const o of m.options) select.append(el("option", { value: o.value }, o.label));
  select.value = m.value;
  select.addEventListener("change", () => {
    if (select.value) { const w = selectWallet(select.value); leavePhones(w); preparePhone(w); }
    draw(host);
  });
  const onlyPhones = m.options.length > 0 && knownWallets().every((w) => phoneLabel(w) !== undefined);
  host.append(el("div", { class: m.state === "choose" ? "note" : "wallet" },
    m.state === "choose" ? el("strong", null, m.warnings.length ? "Choose carefully. " : onlyPhones ? "No browser wallet is installed. Choose a phone wallet to approve from your phone. " : "Several wallets are available. ") : null,
    el("label", { for: id }, m.state === "choose" ? "Choose the one that holds your Quayline account (nothing is signed until you do): " : "Signing with "), select));
  if (m.chosen) host.append(el("div", { class: "wallet" }, walletLine(m.chosen)));
  drawPhonePanel(host, PANEL);
}

/** The chosen wallet for runApproval: its name (for messages) and its rdns (Mode B needs MetaMask's). */
export function walletDeps(): { walletName: string; walletRdns: string | null } {
  return { walletName: walletName(), walletRdns: selectedWallet()?.info.rdns ?? null };
}

export type ModeBCheck = { ok: true } | { ok: false; reason: string; retry?: boolean };
/** May this grant (Mode B) be signed with the chosen wallet? MetaMask's rdns AND its own ERC-7715 support answer (grant.ts). Waits for
 *  discovery. The orchestrator's grant-terms check stays the final check. */
export async function modeBForView(v: ApprovalView, w: { eth: Parameters<typeof modeBSupport>[1] | null; rdns: string | null } | null = null): Promise<ModeBCheck> {
  if (!w) { await whenWalletsReady(); w = { eth: getEthereum(), rdns: selectedWallet()?.info.rdns ?? null }; }
  if (!w.eth) return { ok: false, reason: "Choose your wallet at the top of this window first." };
  return modeBSupport(w.rdns, w.eth, v.decoded.chainId, grantPermissionTypes(v.typedData));
}

/** The sign button's words, naming the chosen wallet. */
export function signLabel(kind: ApprovalView["kind"], name: string): string {
  return kind === "grant" ? `Sign standing order in ${name}` : kind === "siwe" ? `Sign in with ${name}` : `Sign and send in ${name}`;
}

/** What a standing-order card shows for its Mode B state. Pure (tested). n/a: not a grant (or not checked) -> normal. */
export type ModeBState = { state: "n/a" | "checking" | "ok" } | { state: "no"; reason: string; retry: boolean };
export function modeBView(m: ModeBState): { showSign: boolean; canSign: boolean; note: string | null; tone: "stop" | "info"; retry: boolean } {
  if (m.state === "no") return { showSign: false, canSign: false, note: m.reason, tone: "stop", retry: m.retry };
  if (m.state === "checking") return { showSign: true, canSign: false, note: "Checking whether your wallet can sign standing orders…", tone: "info", retry: false };
  return { showSign: true, canSign: true, note: null, tone: "info", retry: false };
}
