import { afterEach, describe, expect, it } from "vitest";
import { getEthereum } from "../common/eth.ts";
import { _resetWallets, chooseWallet, discoverWallets, initWallets, knownWallets, selectWallet, selectedProvider, type Eip1193Like, type Wallet } from "../common/wallets.ts";

// A fake `window`: wallets answer `eip6963:requestProvider` with `eip6963:announceProvider`, like the extensions do.
function fakeWindow(wallets: Wallet[]) {
  const ls = new Map<string, ((e: { detail?: unknown }) => void)[]>();
  return {
    addEventListener(t: string, f: (e: { detail?: unknown }) => void) { ls.set(t, [...(ls.get(t) ?? []), f]); },
    removeEventListener(t: string, f: (e: { detail?: unknown }) => void) { ls.set(t, (ls.get(t) ?? []).filter((x) => x !== f)); },
    dispatchEvent(e: unknown) {
      if ((e as { type: string }).type === "eip6963:requestProvider") for (const w of wallets) for (const f of ls.get("eip6963:announceProvider") ?? []) f({ detail: { info: w.info, provider: w.provider } });
      return true;
    },
  };
}
const mk = (name: string, rdns: string, uuid = rdns): Wallet => ({ info: { uuid, name, rdns }, provider: { request: async () => name } as Eip1193Like });
const ev = (type: string) => ({ type });
const MM = mk("MetaMask", "io.metamask"), FLASK = mk("MetaMask Flask", "io.metamask.flask");

afterEach(() => { _resetWallets(); delete (globalThis as { ethereum?: unknown }).ethereum; });

describe("EIP-6963 wallet discovery", () => {
  it("collects every announced wallet once (same uuid twice counts once); ignores malformed announcements", async () => {
    const w = fakeWindow([MM, FLASK, MM, { info: { uuid: "x" } as never, provider: {} as never }]);
    const found = await discoverWallets(w, 1, ev);
    expect(found.map((x) => x.info.rdns)).toEqual(["io.metamask", "io.metamask.flask"]);
  });
  it("chooseWallet: remembered one if still installed, the only one, else nobody", () => {
    expect(chooseWallet([MM, FLASK], "io.metamask.flask")).toBe(FLASK);
    expect(chooseWallet([MM], null)).toBe(MM);
    expect(chooseWallet([MM, FLASK], null)).toBeUndefined();
    expect(chooseWallet([MM, FLASK], "io.gone")).toBeUndefined();
    expect(chooseWallet([], "io.metamask")).toBeUndefined();
  });
});

describe("getEthereum with discovered wallets", () => {
  it("none announced: falls back to window.ethereum (old wallets), or null without one", async () => {
    await initWallets(fakeWindow([]), 1);
    expect(getEthereum()).toBeNull();
    const legacy = { request: async () => "legacy" };
    (globalThis as { ethereum?: unknown }).ethereum = legacy;
    expect(getEthereum()).toBe(legacy);
  });
  it("one announced: used even when window.ethereum is a different wallet", async () => {
    (globalThis as { ethereum?: unknown }).ethereum = { request: async () => "other" };
    await initWallets(fakeWindow([FLASK]), 1);
    expect(getEthereum()).toBe(FLASK.provider);
  });
  it("several announced: no provider until the user chooses (never window.ethereum), then exactly that one", async () => {
    (globalThis as { ethereum?: unknown }).ethereum = { request: async () => "whoever won window.ethereum" };
    await initWallets(fakeWindow([MM, FLASK]), 1);
    expect(selectedProvider()).toBe("choose");
    expect(getEthereum()).toBeNull();
    expect(selectWallet("io.metamask.flask")?.info.rdns).toBe("io.metamask.flask");
    expect(getEthereum()).toBe(FLASK.provider);
    expect(knownWallets().length).toBe(2);
    expect(selectWallet("io.not.installed")).toBeUndefined();
    expect(getEthereum()).toBe(FLASK.provider);
  });
});
