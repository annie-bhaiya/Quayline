// The picked wallet for the chat window's Account and Limits pages (lib/wallet.ts pickedWallet / personalSign / ensureWallets, and
// limits.ts saveLimits), with fake EIP-6963 wallets and no DOM:
//   - several wallets, one picked: that one signs, never another one or window.ethereum's default;
//   - discovery not run yet in this page: it runs first, once (also when asked twice at the same time), and is never re-run;
//   - several wallets, none picked: a clear "no wallet selected" message, and no wallet is called;
//   - the messages name the picked wallet.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureWallets, NO_WALLET_SELECTED_TEXT, personalSign, pickedWallet } from "../src/lib/wallet.ts";
import { friendly, saveLimits } from "../src/chat/pages/limits.ts";
import { _resetWallets, initWallets, selectWallet, type Wallet } from "../../ui/common/wallets.ts";
import type { Policy } from "../../ui/common/types.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** A connected wallet on Sepolia holding `account`. `sign` is its answer to personal_sign (an Error is thrown). */
function fakeWallet(name: string, rdns: string, account = OWNER, sign: unknown = `0xsig-${name}`) {
  const calls: { method: string; params?: unknown }[] = [];
  const w: Wallet = {
    info: { uuid: `uuid-${name}-${Math.random().toString(16).slice(2)}`, name, rdns },
    provider: { async request(a) {
      calls.push(a);
      if (a.method === "eth_accounts" || a.method === "eth_requestAccounts") return [account];
      if (a.method === "eth_chainId") return "0xaa36a7";
      if (a.method === "personal_sign") { if (sign instanceof Error) throw sign; return sign; }
      return null;
    } },
  };
  return { w, calls, signed: () => calls.filter((c) => c.method === "personal_sign") };
}

// The page's window: wallets answer "eip6963:requestProvider" with "eip6963:announceProvider", as the extensions do.
const g = globalThis as unknown as Record<string, unknown>;
const saved = { add: g.addEventListener, remove: g.removeEventListener, dispatch: g.dispatchEvent };
let announced: Wallet[] = [];
let requests = 0;
const clearSaved = () => { try { (globalThis as { localStorage?: Storage }).localStorage?.clear(); } catch { /* no storage here */ } };
beforeEach(() => {
  clearSaved();
  const ls: ((e: { detail?: unknown }) => void)[] = [];
  g.addEventListener = (t: string, f: (e: { detail?: unknown }) => void) => { if (t === "eip6963:announceProvider") ls.push(f); };
  g.removeEventListener = (t: string, f: (e: { detail?: unknown }) => void) => { const i = ls.indexOf(f); if (i >= 0) ls.splice(i, 1); };
  g.dispatchEvent = (e: { type: string }) => { if (e.type === "eip6963:requestProvider") { requests++; for (const w of announced) for (const f of [...ls]) f({ detail: w }); } return true; };
});
afterEach(() => {
  g.addEventListener = saved.add; g.removeEventListener = saved.remove; g.dispatchEvent = saved.dispatch;
  announced = []; requests = 0; _resetWallets(); clearSaved();
  delete (globalThis as { ethereum?: unknown }).ethereum;
});

describe("pickedWallet / personalSign (Account page)", () => {
  it("several wallets with one picked: that one signs, not the other and not window.ethereum", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    const legacy = fakeWallet("Legacy", "x.legacy");
    (globalThis as { ethereum?: unknown }).ethereum = legacy.w.provider;   // the extension that won window.ethereum
    announced = [mm.w, rb.w];
    await initWallets();                                   // what the wallet chooser on the Account page does
    selectWallet(rb.w.info.uuid);
    const w = await pickedWallet();
    expect(w.ok && w.name).toBe("Rabby Wallet");
    expect(w.ok && w.eth).toBe(rb.w.provider);
    expect(await personalSign("hello", OWNER)).toEqual({ ok: true, sig: "0xsig-Rabby Wallet" });
    expect(rb.signed()).toEqual([{ method: "personal_sign", params: ["0x68656c6c6f", OWNER] }]);
    expect([...mm.calls, ...legacy.calls]).toEqual([]);
    expect(requests).toBe(1);                              // no second discovery that would drop the choice
  });

  it("discovery not run yet: it runs first, then the only wallet is used", async () => {
    const fr = fakeWallet("Frame", "sh.frame");
    announced = [fr.w];
    expect(requests).toBe(0);
    const w = await pickedWallet();
    expect(requests).toBe(1);
    expect(w.ok && w.name).toBe("Frame");
    expect((await personalSign("x", OWNER)).ok).toBe(true);
    expect(fr.signed()).toHaveLength(1);
    expect(requests).toBe(1);                              // asked again: not re-run
  });

  it("asked twice at once before discovery: one discovery, both get the same wallet", async () => {
    const fr = fakeWallet("Frame", "sh.frame");
    announced = [fr.w];
    const [a, b] = await Promise.all([pickedWallet(), ensureWallets().then(() => pickedWallet())]);
    expect(requests).toBe(1);
    expect(a.ok && a.eth).toBe(fr.w.provider);
    expect(b.ok && b.eth).toBe(fr.w.provider);
  });

  it("several wallets and none picked: 'no wallet selected', and no wallet is called", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    (globalThis as { ethereum?: unknown }).ethereum = mm.w.provider;      // a default exists, but it must not be used
    announced = [mm.w, rb.w];
    expect(await pickedWallet()).toEqual({ ok: false, reason: NO_WALLET_SELECTED_TEXT });
    expect(NO_WALLET_SELECTED_TEXT).toMatch(/^No wallet selected\./);
    expect(await personalSign("x", OWNER)).toEqual({ ok: false, reason: NO_WALLET_SELECTED_TEXT, rejected: false });
    expect([...mm.calls, ...rb.calls]).toEqual([]);
  });

  it("no wallet at all: 'No wallet found'", async () => {
    const w = await pickedWallet();
    expect(w.ok).toBe(false);
    expect(!w.ok && w.reason).toMatch(/^No wallet found\. Install or enable an Ethereum wallet/);
  });

  it("a rejected or failed signature names the picked wallet", async () => {
    announced = [fakeWallet("Rabby Wallet", "io.rabby", OWNER, Object.assign(new Error("User rejected"), { code: 4001 })).w];
    expect(await personalSign("x", OWNER)).toEqual({ ok: false, reason: "You rejected the signature in Rabby Wallet.", rejected: true });
    _resetWallets();
    announced = [fakeWallet("Frame", "sh.frame", OWNER, new Error("locked")).w];
    const r = await personalSign("x", OWNER);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe("Frame didn't sign: locked. Make sure 0xaaaa…aaaa is connected to this page in Frame.");
  });
});

describe("saveLimits (Limits page)", () => {
  const policy = { tokens: [], contracts: [] } as unknown as Policy;
  function api(widening: boolean) {
    const sent: { sig?: string }[] = [];
    return {
      sent,
      api: {
        policyMessage: async () => ({ message: "widen limits", widening }),
        setPolicy: async (_p: Policy, sig?: string) => { sent.push({ sig }); return { ok: true }; },
      } as never,
    };
  }

  it("a widening is signed with the picked wallet (not the other one), and the message names it", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [mm.w, rb.w];
    await initWallets();
    selectWallet(rb.w.info.uuid);
    const a = api(true);
    expect(await saveLimits(a.api, policy, OWNER)).toEqual({ ok: true, widened: true, text: "Saved. You signed the wider limits in Rabby Wallet." });
    expect(a.sent).toEqual([{ sig: "0xsig-Rabby Wallet" }]);
    expect(rb.signed()).toHaveLength(1);
    expect(mm.calls).toEqual([]);
  });

  it("discovery not run yet: it runs first, then the widening is signed", async () => {
    const fr = fakeWallet("Frame", "sh.frame");
    announced = [fr.w];
    const a = api(true);
    expect((await saveLimits(a.api, policy, OWNER)).ok).toBe(true);
    expect(requests).toBe(1);
    expect(fr.signed()).toHaveLength(1);
  });

  it("a narrowing needs no wallet: saved even with none picked", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [mm.w, rb.w];
    const a = api(false);
    expect(await saveLimits(a.api, policy, OWNER)).toEqual({ ok: true, widened: false, text: "Saved. Your new limits apply now." });
    expect(a.sent).toEqual([{ sig: undefined }]);
    expect([...mm.calls, ...rb.calls]).toEqual([]);
  });

  it("a widening with several wallets and none picked: not saved, 'no wallet selected'", async () => {
    const mm = fakeWallet("MetaMask", "io.metamask"), rb = fakeWallet("Rabby Wallet", "io.rabby");
    announced = [mm.w, rb.w];
    const a = api(true);
    const r = await saveLimits(a.api, policy, OWNER);
    expect(r.ok).toBe(false);
    expect(r.text).toBe(`Not saved: raising a limit needs your signature. ${NO_WALLET_SELECTED_TEXT}`);
    expect(a.sent).toEqual([]);
    expect([...mm.calls, ...rb.calls]).toEqual([]);
  });

  it("the picked wallet is on another account, or the person rejects: the message names the wallet", async () => {
    announced = [fakeWallet("Rabby Wallet", "io.rabby", OTHER).w];
    const r = await saveLimits(api(true).api, policy, OWNER);
    expect(r.text).toBe("Not saved: Rabby Wallet is on 0xbbbb…bbbb, but your limits belong to 0xaaaa…aaaa. Switch accounts in Rabby Wallet, or change the account on the Account page.");
    _resetWallets();
    announced = [fakeWallet("Frame", "sh.frame", OWNER, Object.assign(new Error("User rejected"), { code: 4001 })).w];
    expect((await saveLimits(api(true).api, policy, OWNER)).text).toBe("Not saved: you rejected the signature in Frame");
  });

  it("friendly leaves other reasons as they are", () => {
    expect(friendly("refused", OWNER, { ok: false, reason: "x" })).toBe("refused");
  });
});
