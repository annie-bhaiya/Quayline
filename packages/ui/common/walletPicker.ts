// Wallet picker widget (DOM). The logic is in wallets.ts (tested); this only draws it. Shown at the top of the approval window and the
// chat window's settings, because both can ask a wallet to sign. The approval window also offers MetaMask Mobile by QR code
// (mobileWallet.ts, V-053); its pairing QR code and connection state are drawn here.
import { clear, h } from "./dom.ts";
import { getEthereum } from "./eth.ts";
import { createMobileWallet, type MobileWallet } from "./mobileWallet.ts";
import { createWalletConnectWallet } from "./walletConnectWallet.ts";
import { announcedWallets, initWallets, knownWallets, selectWallet, selectedWallet, setAppWallet, walletWarnings, type Wallet, type WalletInfo } from "./wallets.ts";

/** An EIP-6963 icon is a data URI. Only a data:image URI is drawn (in an <img>, where an SVG cannot run script); anything else is ignored. */
export function safeIcon(icon: string | undefined): string | null {
  return typeof icon === "string" && /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/i.test(icon) ? icon : null;
}
/** The text that names a wallet in the picker: its name and the id (rdns) it announced. */
export const walletLabel = (i: WalletInfo): string => `${i.name} (${i.rdns})`;

/** The phone wallets this page offers, each with its picker label and the relay its requests go through. */
const phones = new Map<Wallet, { m: MobileWallet; label: string; relay: string }>();

/** Which phone wallets a page offers. `mobile`: MetaMask Mobile by QR code (V-053). `walletConnectProjectId`: also other phone wallets over
 *  WalletConnect (V-055; not offered without a valid project id). `expectedAccount`: the account this app pays from; a phone wallet must
 *  connect with it (mobileWallet.ts). */
export interface PhoneOptions { mobile?: boolean; walletConnectProjectId?: string; expectedAccount?: () => Promise<string | null | undefined> }

/** Add the phone wallets to the wallet list (before discovery, so a remembered phone wallet is chosen again). `redraw` runs when a phone's
 *  connection state changes. Shared by both UIs' approval windows. */
export function addPhoneWallets(opts: PhoneOptions, redraw: () => void): void {
  const acct = opts.expectedAccount ? { expectedAccount: opts.expectedAccount } : {};
  const add = (m: MobileWallet | undefined, label: string, relay: string): void => {
    if (!m || [...phones.values()].some((p) => p.m.wallet.info.rdns === m.wallet.info.rdns)) return;
    phones.set(m.wallet, { m, label, relay });
    setAppWallet(m.wallet);
    m.onState(redraw);
  };
  if (opts.mobile) add(createMobileWallet(undefined, acct), "MetaMask Mobile (QR code, phone)", "MetaMask's relay");
  if (opts.walletConnectProjectId) add(createWalletConnectWallet(opts.walletConnectProjectId, acct), "Other phone wallet (WalletConnect QR code)", "Reown's WalletConnect relay");
}

/** The picker label of a phone wallet, or undefined for a browser wallet. */
export const phoneLabel = (w: Wallet): string | undefined => phones.get(w)?.label;

/** A phone wallet was chosen (or remembered): restore an earlier session with the phone. Opens nothing. No-op for a browser wallet. */
export function preparePhone(w: Wallet | undefined): void {
  const p = w && phones.get(w);
  if (p) void p.m.prepare();
}

/** The user picked another wallet: a phone wallet left half-paired (QR code shown, not scanned) is reset, so coming back to it offers
 *  "Connect phone" again instead of an old QR code. A connected phone stays connected. */
export function leavePhones(chosen: Wallet | undefined): void {
  for (const [w, p] of phones) if (w !== chosen && p.m.state().status === "pairing") void p.m.disconnect();
}

export async function mountWalletPicker(el: HTMLElement, opts: PhoneOptions = {}): Promise<void> {
  addPhoneWallets(opts, () => draw(el));
  await initWallets();
  preparePhone(selectedWallet());
  draw(el);
}

function walletLine(i: WalletInfo): HTMLElement {
  const src = safeIcon(i.icon);
  return h("span", {}, src ? h("img", { src, alt: "", width: 16, height: 16, style: { verticalAlign: "middle", marginRight: "4px" } }) : "",
    h("strong", {}, i.name), " ", h("span", { class: "muted mono" }, i.rdns));
}

function draw(el: HTMLElement): void {
  clear(el);
  const wallets = knownWallets();
  const announced = announcedWallets();
  if (wallets.length === 0) {
    el.append(getEthereum()
      ? h("div", { class: "muted" }, "Wallet: a browser wallet that does not identify itself (no EIP-6963 announcement). It can approve each payment; ongoing permissions need MetaMask.")
      : h("div", { class: "banner err" }, "No wallet detected. Install or enable an Ethereum wallet (for example MetaMask, Rabby, Coinbase Wallet, Brave Wallet, Rainbow or Frame) in this browser profile, then reload. Nothing can be signed without it."));
    return;
  }
  const warnings = walletWarnings(announced);
  for (const w of warnings) el.append(h("div", { class: "banner err" }, `Warning: ${w}`));
  const sel = selectedWallet();
  if (wallets.length === 1 && !warnings.length && sel) {
    el.append(h("div", { class: "muted" }, "Wallet: ", walletLine(sel.info)));
    drawPhonePanel(el);
    return;
  }
  const select = h("select", { "aria-label": "Wallet" }) as HTMLSelectElement;
  if (!sel) select.append(h("option", { value: "" }, "Choose a wallet…"));
  for (const w of wallets) select.append(h("option", { value: w.info.uuid }, phones.get(w)?.label ?? walletLabel(w.info)));
  if (sel) select.value = sel.info.uuid;
  select.addEventListener("change", () => {
    if (select.value) { const w = selectWallet(select.value); leavePhones(w); preparePhone(w); }
    draw(el);
  });
  el.append(h("div", { class: sel ? "muted" : "banner err" },
    sel ? "Signing with: " : warnings.length
      ? "Choose the wallet that holds your Quayline account; nothing is signed until you do. "
      : announced.length === 0
        ? "No browser wallet is installed. Choose a phone wallet to approve from your phone; nothing is signed until you do. "
        : "Several wallets are available. Choose the one that holds your Quayline account; nothing is signed until you do. ",
    select));
  if (sel) el.append(h("div", { class: "muted" }, walletLine(sel.info)));
  if (!sel && announced.length === 0 && getEthereum()) {
    el.append(h("div", { class: "muted" }, "A browser wallet that does not identify itself is also present; it signs unless you choose a phone wallet."));
  }
  drawPhonePanel(el);
}

/** Class names for the phone panel, so each UI draws it in its own style. `brief`: only the connection state and its button (no relay
 *  notice, no help lines); the web UI uses it. */
export interface PhonePanelClasses { box: string; err: string; brief?: boolean }
const CLASSIC: PhonePanelClasses = { box: "muted", err: "banner err" };

/** The chosen phone wallet's panel (relay notice, pairing QR code, connection state). Draws nothing for a browser wallet. */
export function drawPhonePanel(el: HTMLElement, cls: PhonePanelClasses = CLASSIC): void {
  const sel = selectedWallet();
  const p = sel && phones.get(sel);
  if (!p) return;
  const m = p.m;
  const s = m.state();
  const box = h("div", { class: cls.box, style: { border: "1px solid var(--line)", borderRadius: "6px", padding: "8px", margin: "6px 0" } });
  const brief = cls.brief === true;
  if (!brief) box.append(h("div", {}, `Before you connect: requests go to the wallet app on your phone through ${p.relay}. The relay sees your IP address and your session (that this computer and your phone are talking, and when), but not what is signed. `,
    h("strong", {}, "Live mode only:"), " in fork mode your phone pays on real Sepolia and this app cannot see the payment. Ongoing permissions are not available here."));
  if (s.error) box.append(h("div", { class: cls.err }, s.error));
  if (s.status === "loading") box.append(h("div", {}, brief ? "Loading…" : `Loading ${m.wallet.info.name}…`));
  else if (brief && s.status === "connected") {
    box.append(h("div", {}, "Connected. ", h("button", { onclick: () => void m.disconnect() }, "Disconnect")));
  } else if (brief && s.status === "pairing") {
    const qr = h("div", { style: { margin: "6px 0" } }, s.uri ? "Drawing the QR code…" : `Waiting for ${m.wallet.info.name}…`);
    if (s.uri) box.append(h("div", {}, "Scan with the wallet app on your phone."));
    box.append(qr);
    if (s.uri) void drawQr(qr, s.uri, cls, m.wallet.info.name);
  } else if (brief) {
    box.append(h("div", {}, "Not connected. ", h("button", { onclick: () => void m.connect().catch(() => undefined) }, "Connect phone")));
  } else if (s.status === "connected") {
    box.append(h("div", {}, "Connected to your phone: ", h("span", { class: "mono" }, s.account ?? "?"), " ",
      h("button", { onclick: () => void m.disconnect() }, "Disconnect")),
      h("div", {}, "Payments are sent from this account, even when the wallet app shows another account at the top. To use another account, press Disconnect and connect again with that account."));
  } else if (s.status === "pairing") {
    if (s.uri) {
      const qr = h("div", { style: { margin: "6px 0" } }, "Drawing the QR code…");
      box.append(h("div", {}, m.wallet.info.rdns === "quayline.metamask-mobile"
        ? "Open the MetaMask app on your phone, tap the scan icon, and scan this code. Only scan it with your own phone."
        : "Open your wallet app on your phone, tap its scan or WalletConnect icon, and scan this code. Only scan it with your own phone."), qr);
      void drawQr(qr, s.uri, cls, m.wallet.info.name);
    } else box.append(h("div", {}, `Waiting for ${m.wallet.info.name}…`));
  } else {
    box.append(h("div", {}, "Not connected to your phone yet. ", h("button", { onclick: () => void m.connect().catch(() => undefined) }, "Connect phone"),
      " (or approve a card: the QR code appears here)."));
  }
  el.append(box);
}

async function drawQr(box: HTMLElement, uri: string, cls: PhonePanelClasses, walletName: string): Promise<void> {
  try {
    const { default: encodeQR } = await import("qr");
    const svg = encodeQR(uri, "svg");
    // an <img> never runs script from an SVG; the SVG is generated here from the pairing link, never from a page or a wallet
    clear(box);
    box.append(h("img", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, alt: `QR code to pair ${walletName}`, width: 240, height: 240, style: { background: "#fff", padding: "8px" } }));
  } catch (e) {
    clear(box);
    box.append(h("div", { class: cls.err }, `The QR code could not be drawn: ${e instanceof Error ? e.message : String(e)}`));
  }
}
