// MetaMask Mobile by QR code (V-053) with a fake of MetaMask's library: loaded only when used, read-only requests never answered in the
// phone's name, pairing state for the QR code, listeners, disconnect, and its place in the picker (never auto-picked, an extension cannot
// pose as it). The real library and phone are covered by the manual checklist (scripts/wallet-testing/guide.md, section M).
import { afterEach, describe, expect, it } from "vitest";
import { chainProblem } from "../common/eth.ts";
import { createMobileWallet, MM_MOBILE_NAME, NOT_FROM_PHONE, SEPOLIA_HEX, type MobileClient } from "../common/mobileWallet.ts";
import {
  _resetWallets, announcedWallets, initWallets, knownWallets, MM_MOBILE_RDNS, selectWallet, selectedProvider, selectedWallet, setAppWallet,
  walletWarnings, type Wallet,
} from "../common/wallets.ts";
import { sendOutcome, walletHelp } from "../approval/walletErrors.ts";
import { runApproval, type FlowDeps } from "../approval/flow.ts";
import { txToRpc } from "../common/eth.ts";
import type { ApprovalView } from "../common/types.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const goodTx = { chainId: 11155111, nonce: "3", maxPriorityFeePerGas: "1", maxFeePerGas: "2", gas: "60000", to: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as `0x${string}`, value: "0", data: "0x" as const };
const URI = "metamask://connect/mwp?p=test";

/** A fake of the library's client. `paired`: a session with the phone already exists (restored on load). */
/** `phone`: the accounts the phone connects with (default: OWNER). */
function fakeClient(opts: { paired?: boolean; connectError?: Error; phone?: string[] } = {}) {
  const calls: { method: string; params?: unknown }[] = [];
  const ls = new Map<string, Set<(...a: unknown[]) => void>>();
  let status = opts.paired ? "connected" : "disconnected";
  const phone = opts.phone ?? [OWNER];
  let accounts: string[] = opts.paired ? [...phone] : [];
  let onUri: (u: string) => void = () => {};
  const provider = {
    async request(a: { method: string; params?: unknown }) {
      calls.push(a);
      switch (a.method) {
        case "eth_accounts": return accounts;
        case "eth_chainId": return SEPOLIA_HEX;
        case "eth_sendTransaction": return "0x" + "22".repeat(32);
        case "personal_sign": return "0xsig";
        default: return null;
      }
    },
    on(ev: string, f: (...a: unknown[]) => void) { ls.set(ev, (ls.get(ev) ?? new Set()).add(f)); },
    removeListener(ev: string, f: (...a: unknown[]) => void) { ls.get(ev)?.delete(f); },
  };
  const connects: { chainIds: string[] }[] = [];
  let disconnects = 0;
  const client: MobileClient = {
    async connect(o) {
      connects.push(o);
      onUri(URI);   // the library hands over the pairing link while it waits for the phone
      if (opts.connectError) throw opts.connectError;
      status = "connected"; accounts = [...phone];
      return { accounts, chainId: SEPOLIA_HEX };
    },
    async disconnect() { disconnects++; status = "disconnected"; accounts = []; for (const f of ls.get("disconnect") ?? []) f(); },
    getProvider: () => provider,
    get accounts() { return accounts; },
    get status() { return status; },
  };
  let loads = 0;
  const load = async (u: (uri: string) => void) => { loads++; onUri = u; return client; };
  const emit = (ev: string, v: unknown) => { for (const f of ls.get(ev) ?? []) f(v); };
  const listenerCount = (ev: string) => ls.get(ev)?.size ?? 0;
  return { load, calls, connects, emit, listenerCount, get loads() { return loads; }, get disconnects() { return disconnects; } };
}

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
const ext = (name: string, rdns: string): Wallet => ({ info: { uuid: `${rdns}#${name}`, name, rdns }, provider: { request: async () => null } });
const init = (ws: Wallet[]) => initWallets(fakeWindow(ws) as never, 1);
function withStorage(saved: Record<string, string>) {
  const m = new Map(Object.entries(saved));
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
  return m;
}

afterEach(() => { _resetWallets(); delete (globalThis as { localStorage?: unknown }).localStorage; });

describe("MetaMask Mobile provider (fake library)", () => {
  it("loads the library only when a request needs it; read-only requests are refused (4200) and load nothing", async () => {
    const f = fakeClient();
    const m = createMobileWallet(f.load);
    expect(f.loads).toBe(0);
    for (const method of ["eth_blockNumber", "eth_getBalance", "eth_call", "eth_sendRawTransaction", "eth_getTransactionReceipt"]) {
      expect(NOT_FROM_PHONE.has(method)).toBe(true);
      await expect(m.wallet.provider.request({ method })).rejects.toMatchObject({ code: 4200 });
    }
    expect(f.loads).toBe(0);
    // the "can the wallet reach Sepolia" check treats the refusal as "not supported", so it is not answered in the phone's name
    expect(await chainProblem(m.wallet.provider as never, 50)).toBeNull();
    await m.wallet.provider.request({ method: "eth_accounts" });
    expect(f.loads).toBe(1);
  });

  it("a pairing the user ends (picked another wallet) goes back to idle with no error, and Connect pairs again", async () => {
    let fail: (e: Error) => void = () => {};
    let onUri: (u: string) => void = () => {};
    let connects = 0;
    const client: MobileClient = {
      connect: () => { connects++; onUri(URI); return new Promise((_r, rej) => { fail = rej; }); },   // waits for a phone that never scans
      async disconnect() { fail(new Error("Connection closed")); },
      getProvider: () => ({ request: async () => null }),
      get accounts() { return []; },
      get status() { return "disconnected"; },
    };
    const m = createMobileWallet(async (u) => { onUri = u; return client; });
    const first = m.connect().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(m.state()).toMatchObject({ status: "pairing", uri: URI });
    await m.disconnect();
    await first;
    expect(m.state()).toEqual({ status: "idle" });   // no "Not connected: Connection closed"
    void m.connect().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(connects).toBe(2);
    expect(m.state().status).toBe("pairing");
  });

  it("eth_requestAccounts pairs with the phone on Sepolia: QR link while waiting, then connected", async () => {
    const f = fakeClient();
    const m = createMobileWallet(f.load);
    const seen: string[] = [];
    m.onState(() => seen.push(`${m.state().status}${m.state().uri ? "+uri" : ""}`));
    const accts = await m.wallet.provider.request({ method: "eth_requestAccounts" });
    expect(accts).toEqual([OWNER]);
    expect(f.connects).toEqual([{ chainIds: [SEPOLIA_HEX] }]);
    expect(seen).toContain("pairing+uri");
    expect(m.state()).toEqual({ status: "connected", account: OWNER });
  });

  it("a session restored on load is used without a new pairing; prepare() opens nothing", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    await m.prepare();
    expect(m.state()).toEqual({ status: "connected", account: OWNER });
    expect(await m.wallet.provider.request({ method: "eth_requestAccounts" })).toEqual([OWNER]);
    expect(f.connects).toHaveLength(0);
  });

  it("forwards signing requests unchanged to the library", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    const params = [txToRpc(goodTx, OWNER)];
    expect(await m.wallet.provider.request({ method: "eth_sendTransaction", params })).toBe("0x" + "22".repeat(32));
    expect(f.calls.at(-1)).toEqual({ method: "eth_sendTransaction", params });
  });

  it("listeners added before the library loads are attached once it loads, and removed again", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    const got: unknown[] = [];
    const fn = (...a: unknown[]) => got.push(a[0]);
    m.wallet.provider.on!("chainChanged", fn);
    await m.prepare();
    f.emit("chainChanged", "0x1");
    expect(got).toEqual(["0x1"]);
    m.wallet.provider.removeListener!("chainChanged", fn);
    expect(f.listenerCount("chainChanged")).toBe(0);
  });

  it("a failed pairing leaves it idle with the reason; a failed load can be tried again", async () => {
    const f = fakeClient({ connectError: new Error("Request expired") });
    const m = createMobileWallet(f.load);
    await expect(m.connect()).rejects.toThrow("Request expired");
    expect(m.state()).toMatchObject({ status: "idle", error: expect.stringMatching(/Request expired/) });
    let n = 0;
    const flaky = createMobileWallet(async (u) => { if (n++ === 0) throw new Error("chunk failed"); return f.load(u); });
    await flaky.prepare();
    expect(flaky.state().error).toMatch(/could not be loaded: chunk failed/);
    await flaky.prepare();
    expect(flaky.state().error).toBeUndefined();
  });

  it("disconnect ends the session; an account change on the phone updates the state", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    await m.prepare();
    f.emit("accountsChanged", [OTHER]);
    await new Promise((r) => setTimeout(r, 0));   // checked against the app's account first (async)
    expect(m.state()).toEqual({ status: "connected", account: OTHER });
    await m.disconnect();
    expect(f.disconnects).toBe(1);
    expect(m.state().status).toBe("idle");
  });
});

describe("MetaMask Mobile in the picker", () => {
  it("is listed after the extensions, never picked automatically, and raises no 'calls itself MetaMask' warning", async () => {
    const m = createMobileWallet(fakeClient().load);
    setAppWallet(m.wallet);
    const r = await init([ext("Rabby Wallet", "io.rabby")]);
    expect(r.selected?.info.rdns).toBe("io.rabby");   // the one extension, as before
    expect(knownWallets().map((w) => w.info.rdns)).toEqual(["io.rabby", MM_MOBILE_RDNS]);
    expect(walletWarnings(announcedWallets())).toEqual([]);
    selectWallet(m.wallet.info.uuid);
    expect(selectedProvider()).toBe(m.wallet.provider);
  });

  it("no extension at all: nothing is picked until the user chooses it", async () => {
    const m = createMobileWallet(fakeClient().load);
    setAppWallet(m.wallet);
    await init([]);
    expect(selectedWallet()).toBeUndefined();
    selectWallet(m.wallet.info.uuid);
    expect(selectedWallet()).toBe(m.wallet);
  });

  it("the remembered choice brings it back after a reload", async () => {
    const store = withStorage({});
    const m = createMobileWallet(fakeClient().load);
    setAppWallet(m.wallet);
    await init([ext("MetaMask", "io.metamask")]);
    selectWallet(m.wallet.info.uuid);
    expect(store.get("quayline.wallet.rdns")).toBe(MM_MOBILE_RDNS);
    _resetWallets();
    const m2 = createMobileWallet(fakeClient().load);
    setAppWallet(m2.wallet);
    const r = await init([ext("MetaMask", "io.metamask")]);
    expect(r.selected).toBe(m2.wallet);
  });

  it("an extension that announces MetaMask Mobile's id is ignored", async () => {
    const fake = ext("MetaMask Mobile", MM_MOBILE_RDNS);
    const r = await init([fake, ext("Frame", "sh.frame")]);
    expect(r.wallets.map((w) => w.info.rdns)).toEqual(["sh.frame"]);
  });
});

describe("MetaMask Mobile approvals", () => {
  const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
    approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
    verdict: { kind: "CONFIRM", reason: "r", rule: "R" },
    decoded: { action: "transfer", toChecksum: OTHER, amount: "1", token: "USDC", chainId: 11155111, from: OWNER },
    publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "amount", hint: "" },
    ...over,
  });
  const deps = (m: ReturnType<typeof createMobileWallet>, log: string[]): FlowDeps => ({
    api: {
      approve: async () => { log.push("approve"); return { ok: true, tx: goodTx, approvalId: "0xab" } as never; },
      signed: async () => { log.push("signed"); return { ok: true }; },
      grant: async () => ({ ok: true }),
      policy: async () => ({ owner: OWNER }) as never,
      reject: async () => { log.push("reject"); return { ok: true } as never; },
    },
    eth: m.wallet.provider, walletName: MM_MOBILE_NAME, walletRdns: MM_MOBILE_RDNS,
  });

  it("pairs, skips the network read, sends the exact tx to the phone; messages say 'on your phone'", async () => {
    const f = fakeClient();
    const m = createMobileWallet(f.load);
    const log: string[] = [];
    const progress: string[] = [];
    const r = await runApproval(view(), "1", deps(m, log), (s) => progress.push(s));
    expect(r).toMatchObject({ ok: true });
    expect(log).toEqual(["approve", "signed"]);
    expect(f.connects).toHaveLength(1);
    expect(f.calls.some((c) => c.method === "eth_blockNumber")).toBe(false);
    const sent = f.calls.filter((c) => c.method === "eth_sendTransaction");
    expect((sent[0]!.params as unknown[])[0]).toEqual(txToRpc(goodTx, OWNER));
    expect(progress[0]).toMatch(/scan it with the wallet app on your phone/);
    expect(progress).toContain(`Confirm the transaction in ${MM_MOBILE_NAME} on your phone… It is sent from ${OWNER}, even if the app shows another account at the top: check the "From" line there.`);
    expect(progress.join(" ")).not.toMatch(/can reach Sepolia/);
  });

  it("rejected on the phone (4001): nothing sent, approval cancelled", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    const orig = m.wallet.provider.request;
    m.wallet.provider.request = async (a) => { if (a.method === "eth_sendTransaction") throw Object.assign(new Error("User rejected the request."), { code: 4001 }); return orig(a); };
    const log: string[] = [];
    const r = await runApproval(view(), "1", deps(m, log));
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Rejected in MetaMask Mobile: nothing was sent/) });
    expect(log).toEqual(["approve", "reject"]);
  });

  it("a lost connection or expired request: may have been sent, stays reserved, with phone help", async () => {
    const f = fakeClient({ paired: true });
    const m = createMobileWallet(f.load);
    const orig = m.wallet.provider.request;
    m.wallet.provider.request = async (a) => { if (a.method === "eth_sendTransaction") throw new Error("Request expired"); return orig(a); };
    const log: string[] = [];
    const r = await runApproval(view(), "1", deps(m, log));
    expect(r).toMatchObject({ ok: false, keep: "maybe", reason: expect.stringMatching(/MAY have been sent[\s\S]*Open the MetaMask app on your phone/) });
    expect(log).toEqual(["approve"]);
  });

  it("error mapping: only 4001 frees the reservation", () => {
    expect(sendOutcome({ code: 4001, message: "User rejected" }, MM_MOBILE_RDNS)).toBe("declined");
    expect(sendOutcome({ message: "Request expired" }, MM_MOBILE_RDNS)).toBe("unknown");
    expect(sendOutcome({ code: -32603, message: "Not connected" }, MM_MOBILE_RDNS)).toBe("unknown");
    expect(walletHelp({ code: 4001, message: "User rejected" }, MM_MOBILE_RDNS)).toBe("");
    expect(walletHelp({ message: "x" }, MM_MOBILE_RDNS)).toMatch(/Disconnect at the top of this window/);
  });
});

describe("MetaMask Mobile must connect with the app's account", () => {
  const app = { expectedAccount: async () => OWNER };

  it("pairing with another account is refused at once: the session is ended and the message names both accounts", async () => {
    const f = fakeClient({ phone: [OTHER] });
    const m = createMobileWallet(f.load, app);
    await expect(m.connect()).rejects.toMatchObject({ code: 4100, message: expect.stringContaining(`this app pays from ${OWNER}`) });
    expect(f.disconnects).toBe(1);
    expect(m.state()).toMatchObject({ status: "idle", error: expect.stringMatching(new RegExp(`Your phone connected ${OTHER}[\\s\\S]*switch to ${OWNER}`)) });
  });

  it("a session with several accounts: the app's own is used, first", async () => {
    const f = fakeClient({ phone: [OTHER, OWNER] });
    const m = createMobileWallet(f.load, app);
    expect(await m.wallet.provider.request({ method: "eth_requestAccounts" })).toEqual([OWNER, OTHER]);
    expect(await m.wallet.provider.request({ method: "eth_accounts" })).toEqual([OWNER, OTHER]);
    expect(m.state()).toEqual({ status: "connected", account: OWNER });
    expect(f.disconnects).toBe(0);
  });

  it("a restored session with another account is ended when the library loads", async () => {
    const f = fakeClient({ paired: true, phone: [OTHER] });
    const m = createMobileWallet(f.load, app);
    await m.prepare();
    expect(f.disconnects).toBe(1);
    expect(m.state()).toMatchObject({ status: "idle", error: expect.stringContaining(OWNER) });
  });

  it("the app's account unknown (no window link yet): not checked here, the approval still checks it", async () => {
    const f = fakeClient({ phone: [OTHER] });
    const m = createMobileWallet(f.load, { expectedAccount: async () => { throw new Error("401"); } });
    await m.connect();
    expect(m.state()).toEqual({ status: "connected", account: OTHER });
  });

  it("an approval with the phone on another account stops before anything is approved", async () => {
    const f = fakeClient({ phone: [OTHER] });
    const m = createMobileWallet(f.load, app);
    const log: string[] = [];
    const r = await runApproval({
      approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
      verdict: { kind: "CONFIRM", reason: "r", rule: "R" },
      decoded: { action: "transfer", toChecksum: OTHER, amount: "1", token: "USDC", chainId: 11155111, from: OWNER },
      publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "amount", hint: "" },
    }, "1", {
      api: { approve: async () => { log.push("approve"); return { ok: true, tx: goodTx } as never; }, signed: async () => ({ ok: true }), grant: async () => ({ ok: true }), policy: async () => ({ owner: OWNER }) as never },
      eth: m.wallet.provider, walletName: MM_MOBILE_NAME, walletRdns: MM_MOBILE_RDNS,
    });
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining(`this app pays from ${OWNER}`) });
    expect(log).toEqual([]);
    expect(f.calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
  });
});
