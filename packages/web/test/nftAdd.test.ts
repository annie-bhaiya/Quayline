// The chat window's "Add to wallet" for a verified NFT (chat/nft.ts addNftToWallet), with fake EIP-6963 wallets and no DOM:
// it runs wallet discovery itself (the picker lives on the Account page, which may never have been opened), uses the chosen wallet,
// names it in the messages, and does not re-run discovery (which would drop a choice already made in this page).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addNftToWallet } from "../src/chat/nft.ts";
import { _resetWallets, initWallets, selectWallet, type Wallet } from "../../ui/common/wallets.ts";
import { getEthereum } from "../../ui/common/eth.ts";
import type { NftImport } from "../../ui/common/types.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COLL = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const card: NftImport = { standard: "ERC721", collection: COLL, tokenId: "42", owner: OWNER, chainId: 11155111, name: "x", symbol: null, nameNote: "n" };

/** A connected wallet on Sepolia; `watch` is its answer to wallet_watchAsset (an Error is thrown). */
function fakeWallet(name: string, rdns: string, watch: unknown = true) {
  const calls: { method: string; params?: unknown }[] = [];
  const w: Wallet = {
    info: { uuid: `uuid-${name}-${Math.random().toString(16).slice(2)}`, name, rdns },
    provider: { async request(a) {
      calls.push(a);
      if (a.method === "eth_accounts" || a.method === "eth_requestAccounts") return [OWNER];
      if (a.method === "eth_chainId") return "0xaa36a7";
      if (a.method === "wallet_watchAsset") { if (watch instanceof Error) throw watch; return watch; }
      return null;
    } },
  };
  return { w, calls };
}

// The page's window: wallets answer "eip6963:requestProvider" with "eip6963:announceProvider", as the extensions do.
const g = globalThis as unknown as Record<string, unknown>;
const saved = { add: g.addEventListener, remove: g.removeEventListener, dispatch: g.dispatchEvent };
let announced: Wallet[] = [];
let requests = 0;
beforeEach(() => {
  const ls: ((e: { detail?: unknown }) => void)[] = [];
  g.addEventListener = (t: string, f: (e: { detail?: unknown }) => void) => { if (t === "eip6963:announceProvider") ls.push(f); };
  g.removeEventListener = (t: string, f: (e: { detail?: unknown }) => void) => { const i = ls.indexOf(f); if (i >= 0) ls.splice(i, 1); };
  g.dispatchEvent = (e: { type: string }) => { if (e.type === "eip6963:requestProvider") { requests++; for (const w of announced) for (const f of [...ls]) f({ detail: w }); } return true; };
});
afterEach(() => {
  g.addEventListener = saved.add; g.removeEventListener = saved.remove; g.dispatchEvent = saved.dispatch;
  announced = []; requests = 0; _resetWallets();
});

describe("chat 'Add to wallet' (NFT) without visiting the Account page first", () => {
  it("runs discovery itself, uses the only wallet, and names it", async () => {
    const rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [rb.w];
    expect(getEthereum()).toBeNull();                       // discovery not run yet: the old code passed null here
    const steps: string[] = [];
    const r = await addNftToWallet(card, (s) => steps.push(s));
    expect(requests).toBe(1);
    expect(r).toEqual({ ok: true, added: true, text: expect.stringMatching(/^Added\. Rabby Wallet shows it under NFTs/) });
    expect(steps).toEqual(["Confirm in Rabby Wallet…"]);
    expect(rb.calls.find((c) => c.method === "wallet_watchAsset")!.params).toEqual({ type: "ERC721", options: { address: COLL, tokenId: "42" } });
  });
  it("a declined request and 'not added' name the chosen wallet too", async () => {
    const fr = fakeWallet("Frame", "sh.frame", Object.assign(new Error("nope"), { code: 4001 }));
    announced = [fr.w];
    expect(await addNftToWallet(card)).toEqual({ ok: false, added: false, text: "You declined it in Frame. Nothing was changed." });
    _resetWallets();
    const bw = fakeWallet("Brave Wallet", "com.brave.wallet", false);
    announced = [bw.w];
    expect(await addNftToWallet(card)).toEqual({ ok: true, added: false, text: "Brave Wallet did not add it." });
  });
  it("discovery already ran in this page (Account page picker) and a wallet was chosen: not re-run, that wallet is used", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [mm.w, rb.w];
    await initWallets();                                    // what the Account page's picker does
    selectWallet(rb.w.info.uuid);
    const r = await addNftToWallet(card);
    expect(requests).toBe(1);                               // no second discovery that could drop the choice
    expect(r.text).toMatch(/^Added\. Rabby Wallet/);
    expect(rb.calls.some((c) => c.method === "wallet_watchAsset")).toBe(true);
    expect(mm.calls.some((c) => c.method === "wallet_watchAsset")).toBe(false);
  });
  it("several wallets and none chosen: nothing is called, and the person is told no wallet is selected", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [mm.w, rb.w];
    expect(await addNftToWallet(card)).toEqual({ ok: false, added: false, text: "No wallet selected or detected" });
    expect([...mm.calls, ...rb.calls]).toEqual([]);
  });
});
