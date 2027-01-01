// Phone wallets in the web UI's approval window (V-053 MetaMask Mobile, V-055 WalletConnect), with fake EIP-6963 wallets and no DOM:
//   - without the phone option (the chat window's Account page) only the browser wallets are listed;
//   - with it, "MetaMask Mobile (QR code, phone)" is listed after them, under its own label; WalletConnect only with a valid project id;
//   - a phone wallet is never picked automatically, and picking it makes it the signing wallet.
// One file, in order: the phone wallets are registered once per page (as in the real approval window).
import { describe, expect, it } from "vitest";
import { pickerModel } from "../src/lib/wallet.ts";
import { addPhoneWallets, phoneLabel } from "../../ui/common/walletPicker.ts";
import { _resetWallets, initWallets, knownWallets, selectWallet, selectedWallet, type Wallet } from "../../ui/common/wallets.ts";
import { getEthereum } from "../../ui/common/eth.ts";

const mk = (name: string, rdns: string): Wallet => ({ info: { uuid: `uuid-${name}`, name, rdns }, provider: { request: async () => null } });

/** Discovery that finds exactly `ws` (as the browser's EIP-6963 announcements would). */
function target(ws: Wallet[]) {
  const ls = new Set<(e: { detail?: unknown }) => void>();
  return {
    addEventListener: (_t: string, f: (e: { detail?: unknown }) => void) => ls.add(f),
    removeEventListener: (_t: string, f: (e: { detail?: unknown }) => void) => ls.delete(f),
    dispatchEvent: () => { for (const w of ws) for (const f of ls) f({ detail: w }); return true; },
  };
}
const labels = () => pickerModel(knownWallets(), selectedWallet(), false, phoneLabel).options.map((o) => o.label);

describe("web approval window: phone wallets", () => {
  it("without the phone option (chat window): browser wallets only", async () => {
    _resetWallets();
    await initWallets(target([mk("MetaMask", "io.metamask")]) as never, 1);
    expect(labels()).toEqual(["MetaMask (io.metamask)"]);
  });

  it("with it but no WalletConnect project id: MetaMask Mobile is listed after the browser wallet, not picked automatically", async () => {
    _resetWallets();
    addPhoneWallets({ mobile: true, walletConnectProjectId: "not-a-project-id" }, () => {});
    await initWallets(target([mk("MetaMask", "io.metamask")]) as never, 1);
    expect(labels()).toEqual(["MetaMask (io.metamask)", "MetaMask Mobile (QR code, phone)"]);
    expect(selectedWallet()?.info.rdns).toBe("io.metamask");
    expect(pickerModel(knownWallets(), selectedWallet(), false, phoneLabel).warnings).toEqual([]);   // "MetaMask Mobile" is ours, not a fake MetaMask   // the only browser wallet stays the default; a phone only when picked
    const phone = knownWallets().find((w) => phoneLabel(w))!;
    selectWallet(phone.info.uuid);
    expect(selectedWallet()?.info.rdns).toBe("quayline.metamask-mobile");
    expect(getEthereum()).toBe(phone.provider);   // runApproval signs with the phone
  });

  it("with a valid WalletConnect project id: the WalletConnect entry is listed too", async () => {
    addPhoneWallets({ mobile: true, walletConnectProjectId: "0123456789abcdef0123456789abcdef" }, () => {});
    await initWallets(target([mk("MetaMask", "io.metamask")]) as never, 1);
    expect(labels()).toEqual(["MetaMask (io.metamask)", "MetaMask Mobile (QR code, phone)", "Other phone wallet (WalletConnect QR code)"]);
  });

});
