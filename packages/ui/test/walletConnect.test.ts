// Other phone wallets over WalletConnect (V-055) with a fake SignClient: offered only with a project id, Sepolia only and two methods,
// the relay URL scrubbed, the same account rule as MetaMask Mobile, sessions restored / deleted, and its own picker entry next to
// MetaMask Mobile. The real relay and phone wallets are covered by the manual checklist (scripts/wallet-testing/guide.md, section W).
import { afterEach, describe, expect, it } from "vitest";
import { createMobileWallet, SEPOLIA_HEX } from "../common/mobileWallet.ts";
import {
  createWalletConnectWallet, MAINNET_CAIP, scrubRelayUrl, SEPOLIA_CAIP, signClientAdapter, validProjectId, WC_METHODS, WC_RDNS, type WcSession, type WcSignClient,
} from "../common/walletConnectWallet.ts";
import { _resetWallets, initWallets, isPhoneRdns, knownWallets, MM_MOBILE_RDNS, selectWallet, selectedProvider, setAppWallet, type Wallet } from "../common/wallets.ts";
import { sendOutcome, walletHelp } from "../approval/walletErrors.ts";
import { runApproval } from "../approval/flow.ts";
import { txToRpc } from "../common/eth.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PID = "0123456789abcdef0123456789abcdef";
const goodTx = { chainId: 11155111, nonce: "3", maxPriorityFeePerGas: "1", maxFeePerGas: "2", gas: "60000", to: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as `0x${string}`, value: "0", data: "0x" as const };
const session = (accounts: string[], over: Partial<WcSession> = {}): WcSession => ({
  topic: "t1", expiry: 2_000_000_000, namespaces: { eip155: { accounts: accounts.map((a) => `${SEPOLIA_CAIP}:${a}`) } }, peer: { metadata: { name: "Trust Wallet" } }, ...over,
});

function fakeSignClient(opts: { phone?: string[]; restored?: WcSession[]; reject?: Error; approved?: WcSession } = {}) {
  const ls = new Map<string, ((e: { topic?: string; params?: unknown }) => void)[]>();
  const calls: { kind: string; p: unknown }[] = [];
  const c: WcSignClient = {
    async connect(p) {
      calls.push({ kind: "connect", p });
      return { uri: "wc:abc@2?relay-protocol=irn&symKey=k", approval: async () => { if (opts.reject) throw opts.reject; return opts.approved ?? session(opts.phone ?? [OWNER]); } };
    },
    async request<T>(p: unknown) { calls.push({ kind: "request", p }); return "0x" + "33".repeat(32) as T; },
    async disconnect(p) { calls.push({ kind: "disconnect", p }); },
    on(ev, fn) { ls.set(ev, [...(ls.get(ev) ?? []), fn]); },
    session: { getAll: () => opts.restored ?? [] },
  };
  const emit = (ev: string, e: { topic?: string; params?: unknown }) => { for (const f of ls.get(ev) ?? []) f(e); };
  return { c, calls, emit };
}
const wcWallet = (f: ReturnType<typeof fakeSignClient>, expected: string | null = OWNER) =>
  createWalletConnectWallet(PID, { expectedAccount: async () => expected, loadSignClient: async () => f.c })!;

afterEach(() => { _resetWallets(); });

describe("WalletConnect: only with a project id, minimal session", () => {
  it("is not offered without a valid project id", () => {
    expect(validProjectId(PID)).toBe(true);
    for (const p of [undefined, "", "abc", "0123456789abcdef0123456789abcdeZ", PID + "0"]) expect(createWalletConnectWallet(p as string | undefined)).toBeUndefined();
  });

  it("asks for the two methods on Sepolia (mainnet only as an optional chain wallets need), shows the pairing link, then connects", async () => {
    const f = fakeSignClient();
    const m = wcWallet(f);
    const seen: string[] = [];
    m.onState(() => seen.push(`${m.state().status}${m.state().uri ? "+uri" : ""}`));
    expect(await m.wallet.provider.request({ method: "eth_requestAccounts" })).toEqual([OWNER]);
    expect(f.calls[0]).toEqual({ kind: "connect", p: { optionalNamespaces: { eip155: { chains: [SEPOLIA_CAIP, MAINNET_CAIP], methods: [...WC_METHODS], events: ["accountsChanged", "chainChanged"] } } } });
    expect(WC_METHODS).toEqual(["eth_sendTransaction", "personal_sign"]);
    expect(seen).toContain("pairing+uri");
    expect(m.state()).toEqual({ status: "connected", account: OWNER });
    expect(m.wallet.info.name).toBe("Trust Wallet (WalletConnect)");   // the phone wallet's own name, for messages
  });

  it("sends payments to the phone on Sepolia; never a read, another method or another chain", async () => {
    const f = fakeSignClient();
    const m = wcWallet(f);
    await m.connect();
    const params = [txToRpc(goodTx, OWNER)];
    expect(await m.wallet.provider.request({ method: "eth_sendTransaction", params })).toBe("0x" + "33".repeat(32));
    expect(f.calls.at(-1)).toEqual({ kind: "request", p: { topic: "t1", chainId: SEPOLIA_CAIP, request: { method: "eth_sendTransaction", params } } });
    expect(await m.wallet.provider.request({ method: "eth_chainId" })).toBe(SEPOLIA_HEX);
    expect(await m.wallet.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] })).toBeNull();
    await expect(m.wallet.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1" }] })).rejects.toMatchObject({ code: 4902 });
    await expect(m.wallet.provider.request({ method: "eth_blockNumber" })).rejects.toMatchObject({ code: 4200 });
    await expect(m.wallet.provider.request({ method: "eth_signTypedData_v4", params: [] })).rejects.toMatchObject({ code: 4200 });
    expect(f.calls.filter((x) => x.kind === "request")).toHaveLength(1);
  });

  it("a wallet that approves without Sepolia (mainnet only): the session is ended and the message says so", async () => {
    const f = fakeSignClient({ approved: { ...session([]), namespaces: { eip155: { accounts: [`${MAINNET_CAIP}:${OWNER}`] } } } });
    const m = wcWallet(f);
    await expect(m.connect()).rejects.toMatchObject({ code: 4901 });
    expect(f.calls.some((x) => x.kind === "disconnect")).toBe(true);
    expect(m.state()).toMatchObject({ status: "idle", error: expect.stringMatching(/Trust Wallet connected, but not for Sepolia[\s\S]*Turn on test networks/) });
    // nothing can be sent on mainnet: there is no session
    await expect(m.wallet.provider.request({ method: "eth_sendTransaction", params: [] })).rejects.toBeTruthy();
    expect(f.calls.filter((x) => x.kind === "request")).toHaveLength(0);
  });

  it("another account on the phone: the session is ended, the message says which account to use", async () => {
    const f = fakeSignClient({ phone: [OTHER] });
    const m = wcWallet(f);
    await expect(m.connect()).rejects.toMatchObject({ code: 4100 });
    expect(f.calls.some((x) => x.kind === "disconnect")).toBe(true);
    expect(m.state().error).toMatch(new RegExp(`this app pays from ${OWNER}[\\s\\S]*In the wallet app on your phone switch to`));
    expect(m.wallet.info.name).toBe("WalletConnect");
  });

  it("restores a live session after a reload (only one with Sepolia accounts that has not expired)", async () => {
    const f = fakeSignClient({ restored: [session([OWNER], { topic: "old", expiry: 10 }), session([OWNER], { topic: "live" }), { ...session([]), topic: "mainnet-only", namespaces: { eip155: { accounts: [`eip155:1:${OWNER}`] } } }] });
    const a = signClientAdapter(f.c, () => {}, () => 1_800_000_000);
    expect(a.status).toBe("connected");
    await a.getProvider().request({ method: "personal_sign", params: ["0x00", OWNER] });
    expect((f.calls.at(-1)!.p as { topic: string }).topic).toBe("live");
  });

  it("a session deleted on the phone disconnects; events for other topics are ignored", async () => {
    const f = fakeSignClient();
    const m = wcWallet(f);
    await m.connect();
    f.emit("session_delete", { topic: "someone-else" });
    expect(m.state().status).toBe("connected");
    f.emit("session_delete", { topic: "t1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(m.state().status).toBe("idle");
    await expect(m.wallet.provider.request({ method: "eth_sendTransaction", params: [] })).rejects.toBeTruthy();
  });
});

describe("relay URL: no OS, browser or page origin", () => {
  it("cuts the user agent to protocol and SDK version", () => {
    const u = "wss://relay.walletconnect.org?auth=x.y.z&projectId=" + PID + "&ua=wc-2%2Fjs-2.26.0%2Flinux-chrome-156.0.8078%2Fbrowser%3A127.0.0.1%3A5174&useOnCloseEvent=true";
    const s = new URL(scrubRelayUrl(u));
    expect(s.searchParams.get("ua")).toBe("wc-2/js-2.26.0");
    expect(s.searchParams.get("projectId")).toBe(PID);
    expect(s.searchParams.get("auth")).toBe("x.y.z");
    expect(scrubRelayUrl(u)).not.toMatch(/linux|chrome|127\.0\.0\.1/);
  });
  it("leaves every other URL alone", () => {
    for (const u of ["wss://mm-sdk-relay.api.cx.metamask.io/connection/websocket", "ws://127.0.0.1:5174/?token=x", "wss://relay.walletconnect.org.evil.example/?ua=a/b/c", "not a url"]) expect(scrubRelayUrl(u)).toBe(u);
  });
});

describe("WalletConnect next to MetaMask Mobile", () => {
  const ext = (name: string, rdns: string): Wallet => ({ info: { uuid: `${rdns}#${name}`, name, rdns }, provider: { request: async () => null } });
  const win = (ws: Wallet[]) => ({
    addEventListener(_t: string, f: (e: { detail?: unknown }) => void) { (this as unknown as { f: typeof f }).f = f; },
    removeEventListener() {},
    dispatchEvent(e: unknown) { if ((e as { type: string }).type === "eip6963:requestProvider") for (const w of ws) (this as unknown as { f: (e: { detail?: unknown }) => void }).f({ detail: { info: w.info, provider: w.provider } }); return true; },
  });

  it("both listed after the extensions, separately; an extension cannot pose as either", async () => {
    const mm = createMobileWallet(async () => { throw new Error("not used"); });
    const wc = wcWallet(fakeSignClient());
    setAppWallet(mm.wallet); setAppWallet(wc.wallet);
    const r = await initWallets(win([ext("Rabby Wallet", "io.rabby"), ext("Fake", WC_RDNS), ext("Fake MM", MM_MOBILE_RDNS)]) as never, 1);
    expect(r.wallets.map((w) => w.info.rdns)).toEqual(["io.rabby"]);
    expect(knownWallets().map((w) => w.info.rdns)).toEqual(["io.rabby", MM_MOBILE_RDNS, WC_RDNS]);
    selectWallet(wc.wallet.info.uuid);
    expect(selectedProvider()).toBe(wc.wallet.provider);
    expect(isPhoneRdns(WC_RDNS) && isPhoneRdns(MM_MOBILE_RDNS) && !isPhoneRdns("io.rabby")).toBe(true);
  });

  it("errors: WalletConnect's 5000 'User rejected' is a decline for it only; phone help names the wallet app", () => {
    expect(sendOutcome({ code: 5000, message: "User rejected." }, WC_RDNS)).toBe("declined");
    expect(sendOutcome({ code: 5000, message: "User rejected." }, MM_MOBILE_RDNS)).toBe("unknown");
    expect(sendOutcome({ code: 5000, message: "x" }, "io.rabby")).toBe("unknown");
    expect(walletHelp({ message: "Request expired" }, WC_RDNS)).toMatch(/Open the wallet app on your phone/);
    expect(walletHelp({ code: 5000, message: "User rejected." }, WC_RDNS)).toBe("");
  });

  it("an approval over WalletConnect: on your phone, rejected there frees the reservation", async () => {
    const f = fakeSignClient();
    f.c.request = async () => { throw Object.assign(new Error("User rejected."), { code: 5000 }); };
    const m = wcWallet(f);
    const log: string[] = [];
    const progress: string[] = [];
    const r = await runApproval({
      approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
      verdict: { kind: "CONFIRM", reason: "r", rule: "R" },
      decoded: { action: "transfer", toChecksum: OTHER, amount: "1", token: "USDC", chainId: 11155111, from: OWNER },
      publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "amount", hint: "" },
    }, "1", {
      api: {
        approve: async () => { log.push("approve"); return { ok: true, tx: goodTx } as never; }, signed: async () => ({ ok: true }), grant: async () => ({ ok: true }),
        policy: async () => ({ owner: OWNER }) as never, reject: async () => { log.push("reject"); return { ok: true }; },
      },
      eth: m.wallet.provider, walletName: "Trust Wallet (WalletConnect)", walletRdns: WC_RDNS,
    }, (s) => progress.push(s));
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Rejected in Trust Wallet \(WalletConnect\): nothing was sent/) });
    expect(log).toEqual(["approve", "reject"]);
    expect(progress.join(" ")).toMatch(/on your phone/);
    expect(progress.join(" ")).not.toMatch(/can reach Sepolia/);
  });
});
