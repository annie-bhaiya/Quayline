// The approval window adds its phone wallets BEFORE browser-wallet discovery (so a remembered phone wallet is chosen again). Discovery must
// still run then: before this was fixed, the phone entry made the wallet list look non-empty, discovery was skipped, and the picker showed
// MetaMask Mobile only, never the installed browser wallets. Own file: phone wallets are registered once per page.
import { expect, it } from "vitest";
import { ensureWallets, pickerModel } from "../src/lib/wallet.ts";
import { addPhoneWallets, phoneLabel } from "../../ui/common/walletPicker.ts";
import { knownWallets, selectedWallet, type Wallet } from "../../ui/common/wallets.ts";

const mk = (name: string, rdns: string): Wallet => ({ info: { uuid: `uuid-${name}`, name, rdns }, provider: { request: async () => null } });

it("phone wallets added first: discovery still runs and lists the browser wallets before the phone", async () => {
  addPhoneWallets({ mobile: true }, () => {});
  const ws = [mk("Frame", "sh.frame"), mk("MetaMask", "io.metamask")];
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { add: g.addEventListener, remove: g.removeEventListener, dispatch: g.dispatchEvent };
  const ls = new Set<(e: { detail?: unknown }) => void>();
  Object.assign(g, {
    addEventListener: (_t: string, f: (e: { detail?: unknown }) => void) => ls.add(f),
    removeEventListener: (_t: string, f: (e: { detail?: unknown }) => void) => ls.delete(f),
    dispatchEvent: () => { for (const w of ws) for (const f of [...ls]) f({ detail: w }); return true; },
  });
  try { await ensureWallets(); }
  finally { Object.assign(g, { addEventListener: saved.add, removeEventListener: saved.remove, dispatchEvent: saved.dispatch }); }
  expect(pickerModel(knownWallets(), selectedWallet(), false, phoneLabel).options.map((o) => o.label))
    .toEqual(["Frame (sh.frame)", "MetaMask (io.metamask)", "MetaMask Mobile (QR code, phone)"]);
});
