// Multi-wallet support for Mode A (approve each payment) with fake EIP-6963 wallets: picker safety, account / network changes during an
// approval, and Mode B (ERC-7715 grants) offered only with MetaMask that confirms support.
// The rdns values below are what these wallets are expected to announce; they are test fixtures, not checked against the real extensions
// here (see the manual browser checklist).
import { afterEach, describe, expect, it } from "vitest";
import { chainProblem, getEthereum, recheckWallet, txToRpc, watchWallet } from "../common/eth.ts";
import {
  _resetWallets, chooseWallet, initWallets, isMetaMaskRdns, knownWallets, MODE_B_ONLY_METAMASK, onWalletChange, selectWallet, selectedProvider,
  selectedWallet, walletName, walletWarnings, type Wallet,
} from "../common/wallets.ts";
import { safeIcon, walletLabel } from "../common/walletPicker.ts";
import { grantPermissionTypes, modeBSupport } from "../approval/grant.ts";
import { isNonceError, sendOutcome, walletError, walletHelp } from "../approval/walletErrors.ts";
import { runApproval, type FlowDeps } from "../approval/flow.ts";
import type { ApprovalView } from "../common/types.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SEPOLIA_HEX = "0xaa36a7";
const SUPPORTED_7715 = { "erc20-token-periodic": { chainIds: [SEPOLIA_HEX], ruleTypes: ["expiry"] } };
const goodTx = { chainId: 11155111, nonce: "3", maxPriorityFeePerGas: "1", maxFeePerGas: "2", gas: "60000", to: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as `0x${string}`, value: "0", data: "0x" as const };

/** A fake EIP-1193 wallet with events. `state` is what the wallet currently shows; `emit` fires an event like the extension would. */
function fakeWallet(opts: { account?: string; chain?: string; supported?: unknown; events?: boolean } = {}) {
  const state = { account: opts.account ?? OWNER, chain: opts.chain ?? SEPOLIA_HEX };
  const calls: { method: string; params?: unknown }[] = [];
  const ls = new Map<string, Set<(...a: unknown[]) => void>>();
  const provider = {
    async request(a: { method: string; params?: unknown }) {
      calls.push(a);
      switch (a.method) {
        case "eth_accounts": case "eth_requestAccounts": return state.account ? [state.account] : [];
        case "eth_chainId": return state.chain;
        case "wallet_switchEthereumChain": state.chain = (a.params as { chainId: string }[])[0]!.chainId; return null;
        case "eth_sendTransaction": return "0x" + "11".repeat(32);
        case "personal_sign": return "0xsig";
        case "wallet_getSupportedExecutionPermissions": {
          const s = opts.supported;
          if (s instanceof Error) throw s;
          if (s === undefined) throw Object.assign(new Error("Method not found"), { code: -32601 });
          return s;
        }
        default: return null;
      }
    },
    ...(opts.events === false ? {} : {
      on(ev: string, f: (...a: unknown[]) => void) { ls.set(ev, (ls.get(ev) ?? new Set()).add(f)); },
      removeListener(ev: string, f: (...a: unknown[]) => void) { ls.get(ev)?.delete(f); },
    }),
  };
  const emit = (ev: string, v: unknown) => { for (const f of ls.get(ev) ?? []) f(v); };
  const listenerCount = () => [...ls.values()].reduce((n, s) => n + s.size, 0);
  return { provider, state, calls, emit, listenerCount };
}

const mk = (name: string, rdns: string, uuid = `${rdns}#${name}`, w = fakeWallet()): Wallet & { fake: ReturnType<typeof fakeWallet> } =>
  ({ info: { uuid, name, rdns, icon: "data:image/svg+xml;base64,PHN2Zy8+" }, provider: w.provider, fake: w });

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
const init = (ws: Wallet[]) => initWallets(fakeWindow(ws) as never, 1);
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };

afterEach(() => { _resetWallets(); store.clear(); delete (globalThis as { ethereum?: unknown }).ethereum; });

// The wallets Mode A should work with (EIP-6963 rdns as announced).
const WALLETS: [string, string][] = [
  ["MetaMask", "io.metamask"], ["Rabby Wallet", "io.rabby"], ["Coinbase Wallet", "com.coinbase.wallet"],
  ["Brave Wallet", "com.brave.wallet"], ["Rainbow", "me.rainbow"], ["Frame", "sh.frame"],
];

const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
  verdict: { kind: "CONFIRM", reason: "r", rule: "R" },
  decoded: { action: "transfer", toChecksum: OTHER, amount: "1", token: "USDC", chainId: 11155111, from: OWNER },
  publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "amount", hint: "" },
  ...over,
});
const grantView = () => view({ kind: "grant", mode: "B", confirm: { type: "none", hint: "" }, typedData: { permission: { type: "erc20-token-periodic", data: {} } } });

/** Orchestrator stand-in; `onApprove` runs while the orchestrator "verifies" (that is where a user could switch account in the wallet). */
function flowDeps(w: Wallet, onApprove: () => void = () => {}) {
  const log: string[] = [];
  const deps: FlowDeps = {
    api: {
      approve: async () => { log.push("approve"); onApprove(); return { ok: true, tx: goodTx, approvalId: "0xab" } as never; },
      signed: async () => { log.push("signed"); return { ok: true }; },
      grant: async () => { log.push("grant"); return { ok: true }; },
      policy: async () => ({ owner: OWNER }) as never,
      reject: async () => { log.push("reject"); return { ok: true } as never; },
    },
    eth: w.provider,
    grant: async () => { log.push("wallet-grant"); return { context: "0xctx", raw: [] }; },
    walletName: w.info.name, walletRdns: w.info.rdns,
  };
  return { deps, log };
}

describe("picker: several wallets, duplicates, impersonation, remembered choice", () => {
  it("several wallets: nothing is picked and window.ethereum is never used until the user chooses", async () => {
    (globalThis as { ethereum?: unknown }).ethereum = { request: async () => "whoever won window.ethereum" };
    const ws = WALLETS.map(([n, r]) => mk(n, r));
    const r = await init(ws);
    expect(r.warnings).toEqual([]);
    expect(selectedProvider()).toBe("choose");
    expect(getEthereum()).toBeNull();
    expect(selectWallet(ws[1]!.info.uuid)?.info.name).toBe("Rabby Wallet");
    expect(getEthereum()).toBe(ws[1]!.provider);
    expect(walletName()).toBe("Rabby Wallet");
  });
  it("before discovery has finished, nothing is returned (not even window.ethereum)", () => {
    (globalThis as { ethereum?: unknown }).ethereum = { request: async () => "early" };
    expect(selectedProvider()).toBe("choose");
    expect(getEthereum()).toBeNull();
  });
  it("duplicate rdns: a warning, no auto-pick even when remembered, and the user picks the exact announcement by uuid", async () => {
    const a = mk("Rabby Wallet", "io.rabby", "u1"), b = mk("Rabby Wallet", "io.rabby", "u2");
    store.set("quayline.wallet.rdns", "io.rabby");
    const r = await init([a, b]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/2 wallets announce the same id io\.rabby/);
    expect(r.selected).toBeUndefined();
    expect(getEthereum()).toBeNull();
    selectWallet("u2");
    expect(getEthereum()).toBe(b.provider);
    expect(getEthereum()).not.toBe(a.provider);
  });
  it("a fake wallet claiming io.metamask next to the real one: MetaMask-specific warning, explicit choice required", async () => {
    const real = mk("MetaMask", "io.metamask", "real"), fake = mk("MetaMask", "io.metamask", "fake");
    store.set("quayline.wallet.rdns", "io.metamask");
    const r = await init([real, fake, mk("Rabby Wallet", "io.rabby")]);
    expect(r.warnings.join(" ")).toMatch(/2 wallets claim to be MetaMask \(io\.metamask\)/);
    expect(r.selected).toBeUndefined();
    expect(getEthereum()).toBeNull();
  });
  it("a wallet NAMED MetaMask without MetaMask's rdns is flagged, even alone, and is not auto-picked", async () => {
    const r = await init([mk("MetaMask", "com.evil.wallet")]);
    expect(r.warnings[0]).toMatch(/calls itself MetaMask, but its id is com\.evil\.wallet/);
    expect(getEthereum()).toBeNull();
    expect(walletWarnings([mk("MetaMask Flask", "io.metamask.flask")])).toEqual([]);
  });
  it("remembered rdns that matches two wallets: ask again (chooseWallet alone, without the warning path)", () => {
    const a = mk("A", "io.same", "1"), b = mk("B", "io.same", "2"), c = mk("C", "io.other", "3");
    expect(chooseWallet([a, b, c], "io.same")).toBeUndefined();
    expect(chooseWallet([a, c], "io.same")).toBe(a);       // exactly one match: re-applied
    expect(chooseWallet([a, c], "io.gone")).toBeUndefined();
  });
  it("remembered single wallet is re-applied on the next load; listeners hear about discovery and picks", async () => {
    const ws = [mk("Frame", "sh.frame"), mk("Brave Wallet", "com.brave.wallet")];
    let n = 0; onWalletChange(() => { n++; });
    await init(ws);
    expect(n).toBe(1);
    selectWallet(ws[0]!.info.uuid);
    expect(n).toBe(2);
    expect(store.get("quayline.wallet.rdns")).toBe("sh.frame");
    _resetWallets();
    await init(ws);
    expect(selectedWallet()?.info.name).toBe("Frame");
  });
  it("no announcement at all: window.ethereum is used, named neutrally, and it has no rdns (so no Mode B)", async () => {
    const legacy = fakeWallet();
    (globalThis as { ethereum?: unknown }).ethereum = legacy.provider;
    await init([]);
    expect(getEthereum()).toBe(legacy.provider);
    expect(walletName()).toBe("your browser wallet");
    expect(selectedWallet()).toBeUndefined();
    expect((await modeBSupport(selectedWallet()?.info.rdns, legacy.provider, 11155111, ["erc20-token-periodic"])).ok).toBe(false);
  });
  it("labels show name and rdns; only data:image icons are drawn", () => {
    expect(walletLabel({ uuid: "u", name: "Rabby Wallet", rdns: "io.rabby" })).toBe("Rabby Wallet (io.rabby)");
    expect(safeIcon("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(safeIcon("data:image/svg+xml,<svg/>")).toBe("data:image/svg+xml,<svg/>");
    expect(safeIcon("https://tracker.example/icon.png")).toBeNull();
    expect(safeIcon("javascript:alert(1)")).toBeNull();
    expect(safeIcon("data:text/html,<script>")).toBeNull();
    expect(safeIcon(undefined)).toBeNull();
  });
});

describe("Mode A happy path with each wallet (fake EIP-6963 providers)", () => {
  for (const [name, rdns] of WALLETS) {
    it(`${name} (${rdns}): picked, connects, re-checks, sends the exact tx, posts the hash; messages name the wallet`, async () => {
      const ws = WALLETS.map(([n, r]) => mk(n, r));
      await init(ws);
      const w = ws.find((x) => x.info.rdns === rdns)!;
      selectWallet(w.info.uuid);
      const eth = getEthereum()!;
      expect(eth).toBe(w.provider);
      const { deps, log } = flowDeps(w);
      deps.eth = eth; deps.walletName = walletName();
      const progress: string[] = [];
      const r = await runApproval(view(), "1", deps, (s) => progress.push(s));
      expect(r).toMatchObject({ ok: true });
      expect(log).toEqual(["approve", "signed"]);
      const sent = w.fake.calls.filter((c) => c.method === "eth_sendTransaction");
      expect(sent).toHaveLength(1);
      expect((sent[0]!.params as unknown[])[0]).toEqual(txToRpc(goodTx, OWNER));
      expect(progress).toContain(`Confirm the transaction in ${name}…`);
      expect(progress.join(" ")).not.toMatch(name === "MetaMask" ? /$^/ : /MetaMask/);
      // re-checked right before signing: the last two reads before eth_sendTransaction are account + chain
      const i = w.fake.calls.findIndex((c) => c.method === "eth_sendTransaction");
      expect(w.fake.calls.slice(i - 2, i).map((c) => c.method)).toEqual(["eth_accounts", "eth_chainId"]);
      expect(w.fake.listenerCount()).toBe(0);   // listeners removed at the end
    });
  }
  it("SIWE with a non-MetaMask wallet: re-checked before personal_sign", async () => {
    const w = mk("Rainbow", "me.rainbow");
    const { deps } = flowDeps(w);
    const r = await runApproval(view({ kind: "siwe", confirm: { type: "none", hint: "" }, decoded: { ...view().decoded, siweMessage: "hi" } }), undefined, deps);
    expect(r).toMatchObject({ ok: true });
    const i = w.fake.calls.findIndex((c) => c.method === "personal_sign");
    expect(w.fake.calls.slice(i - 2, i).map((c) => c.method)).toEqual(["eth_accounts", "eth_chainId"]);
  });
  it("a wallet rejection names the wallet, not MetaMask", async () => {
    const w = mk("Coinbase Wallet", "com.coinbase.wallet");
    const orig = w.provider.request.bind(w.provider);
    w.provider.request = async (a) => { if (a.method === "eth_sendTransaction") throw Object.assign(new Error("User rejected"), { code: 4001 }); return orig(a); };
    const { deps, log } = flowDeps(w);
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Rejected in Coinbase Wallet: nothing was sent/) });
    expect(log).toEqual(["approve", "reject"]);
  });
});

describe("account or network change during an approval", () => {
  it("account switched while the orchestrator verifies (event): cancelled, nothing signed, the user is told to ask again", async () => {
    const w = mk("Rabby Wallet", "io.rabby");
    const { deps, log } = flowDeps(w, () => { w.fake.state.account = OTHER; w.fake.emit("accountsChanged", [OTHER]); });
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/account changed to 0xbbbb.*cancelled; nothing was signed or sent.*Switch Rabby Wallet back to account 0xaaaa.*ask again/) });
    expect(log).toEqual(["approve", "reject"]);
    expect(w.fake.calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
  });
  it("network switched mid-flow (event): cancelled, nothing sent", async () => {
    const w = mk("Brave Wallet", "com.brave.wallet");
    const { deps, log } = flowDeps(w, () => { w.fake.state.chain = "0x1"; w.fake.emit("chainChanged", "0x1"); });
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/network changed to 1\b.*cancelled/) });
    expect(log).toEqual(["approve", "reject"]);
    expect(w.fake.calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
  });
  it("a wallet that emits no events: the re-check right before signing still catches an account change", async () => {
    const w = mk("Frame", "sh.frame", "f", fakeWallet({ events: false }));
    const { deps, log } = flowDeps(w, () => { w.fake.state.account = OTHER; });
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/account is now 0xbbbb/) });
    expect(log).toEqual(["approve", "reject"]);
    expect(w.fake.calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
  });
  it("same with a network change and no events", async () => {
    const w = mk("Frame", "sh.frame", "f", fakeWallet({ events: false }));
    const { deps } = flowDeps(w, () => { w.fake.state.chain = "0x89"; });
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: false, reason: expect.stringMatching(/network is now 137/) });
  });
  it("a locked / disconnected wallet before signing: stopped", async () => {
    const w = mk("Rainbow", "me.rainbow");
    const { deps } = flowDeps(w, () => { w.fake.state.account = ""; w.fake.emit("accountsChanged", []); });
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: false, reason: expect.stringMatching(/disconnected the account/) });
  });
  it("events that only repeat the same account / chain (some wallets send them on connect) do not stop the approval", async () => {
    const w = mk("Rabby Wallet", "io.rabby");
    const { deps } = flowDeps(w, () => { w.fake.emit("accountsChanged", [OWNER.toUpperCase().replace("0X", "0x")]); w.fake.emit("chainChanged", SEPOLIA_HEX); });
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: true });
  });
  it("a change before the orchestrator released anything: stopped, NOT cancelled (approve again)", async () => {
    const w = mk("Rabby Wallet", "io.rabby");
    const { deps, log } = flowDeps(w);
    const orig = deps.api.policy;
    deps.api.policy = async () => orig();
    // switch right after connect: the first eth_chainId read (ensureChain) still says Sepolia, then the wallet moves
    let chainReads = 0;
    const req = w.provider.request.bind(w.provider);
    w.provider.request = async (a) => { const v = await req(a); if (a.method === "eth_chainId" && ++chainReads === 1) { w.fake.state.chain = "0x1"; w.fake.emit("chainChanged", "0x1"); } return v; };
    deps.eth = w.provider;
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/Nothing was signed\..*then approve again/) });
    expect(log).toEqual([]);
  });
  it("watchWallet / recheckWallet on their own", async () => {
    const f = fakeWallet();
    const ww = watchWallet(f.provider, OWNER, 11155111);
    expect(ww.changed()).toBeNull();
    f.emit("chainChanged", "0xaa36a7");
    expect(ww.changed()).toBeNull();
    f.emit("chainChanged", "0x1");
    f.emit("accountsChanged", [OTHER]);
    expect(ww.changed()).toMatch(/network changed to 1/);   // the first change is reported
    ww.stop();
    expect(f.listenerCount()).toBe(0);
    expect(await recheckWallet(f.provider, OWNER, 11155111)).toBeNull();
    f.state.chain = "0x5";
    expect(await recheckWallet(f.provider, OWNER, 11155111)).toMatch(/network is now 5/);
  });
});

describe("Mode B (ERC-7715 grant) only with MetaMask that confirms support", () => {
  it("permission types are read from the grant request", () => {
    expect(grantPermissionTypes({ permission: { type: "erc20-token-periodic" } })).toEqual(["erc20-token-periodic"]);
    expect(grantPermissionTypes({ requests: [{ permission: { type: "a" } }, { permission: { type: "a" } }, { permission: { type: "b" } }] })).toEqual(["a", "b"]);
    expect(grantPermissionTypes(null)).toEqual([]);
  });
  it("non-MetaMask wallets: hidden with the exact message; the wallet is not even asked", async () => {
    for (const [, rdns] of WALLETS.filter(([, r]) => !isMetaMaskRdns(r))) {
      const f = fakeWallet({ supported: SUPPORTED_7715 });   // even a wallet that answers the probe is refused by rdns
      expect(await modeBSupport(rdns, f.provider, 11155111, ["erc20-token-periodic"])).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
      expect(f.calls).toEqual([]);
    }
    expect(MODE_B_ONLY_METAMASK).toBe("Ongoing permissions are only available with MetaMask. You can still approve each payment.");
  });
  it("a non-MetaMask wallet in the flow: refused before the orchestrator releases anything or the wallet is asked to grant", async () => {
    const w = mk("Rabby Wallet", "io.rabby", "r", fakeWallet({ supported: SUPPORTED_7715 }));
    const { deps, log } = flowDeps(w);
    expect(await runApproval(grantView(), undefined, deps)).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
    expect(log).toEqual([]);
  });
  it("the name alone is never enough: a wallet named MetaMask with another rdns is refused", async () => {
    const w = mk("MetaMask", "com.evil.wallet", "e", fakeWallet({ supported: SUPPORTED_7715 }));
    const { deps, log } = flowDeps(w);
    expect(await runApproval(grantView(), undefined, deps)).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
    expect(log).toEqual([]);
  });
  it("a fake 'MetaMask' (io.metamask) without ERC-7715 support is refused, whatever way the probe fails", async () => {
    const cases: [unknown, RegExp][] = [
      [undefined, /did not answer the ERC-7715 support check/],                                // method not found
      [Object.assign(new Error("nope"), { code: 4100 }), /Connect this page to MetaMask/],      // not connected yet: retry offered
      [null, /gave no ERC-7715 support list/],
      [["erc20-token-periodic"], /gave no ERC-7715 support list/],
      [{}, /does not support "erc20-token-periodic" permissions on chain 11155111/],
      [{ "erc20-token-periodic": { chainIds: ["0x1"] } }, /on chain 11155111/],
      [{ "native-token-periodic": { chainIds: [SEPOLIA_HEX] } }, /"erc20-token-periodic"/],
    ];
    for (const [supported, re] of cases) {
      const w = mk("MetaMask", "io.metamask", "m", fakeWallet({ supported }));
      const r = await modeBSupport("io.metamask", w.provider, 11155111, ["erc20-token-periodic"]);
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(re) });
      expect((r as { reason: string }).reason.startsWith(MODE_B_ONLY_METAMASK)).toBe(true);
      const { deps, log } = flowDeps(w);
      expect(await runApproval(grantView(), undefined, deps)).toMatchObject({ ok: false });
      expect(log).toEqual([]);
    }
    const r4100 = await modeBSupport("io.metamask", fakeWallet({ supported: Object.assign(new Error("x"), { code: 4100 }) }).provider, 11155111, []);
    expect(r4100).toMatchObject({ ok: false, retry: true });
  });
  it("MetaMask (and Flask) that confirm support: the grant goes ahead, re-checked first; the orchestrator's grant check stays last", async () => {
    for (const rdns of ["io.metamask", "io.metamask.flask"]) {
      const w = mk("MetaMask", rdns, rdns, fakeWallet({ supported: SUPPORTED_7715 }));
      const { deps, log } = flowDeps(w);
      expect(await runApproval(grantView(), undefined, deps)).toMatchObject({ ok: true });
      expect(log).toEqual(["approve", "wallet-grant", "grant"]);
    }
  });
  it("account switched during a MetaMask grant: cancelled before the wallet is asked to grant", async () => {
    const w = mk("MetaMask", "io.metamask", "m", fakeWallet({ supported: SUPPORTED_7715 }));
    const { deps, log } = flowDeps(w, () => { w.fake.state.account = OTHER; w.fake.emit("accountsChanged", [OTHER]); });
    expect(await runApproval(grantView(), undefined, deps)).toMatchObject({ ok: false, reason: expect.stringMatching(/cancelled/) });
    expect(log).toEqual(["approve", "reject"]);
  });
  it("knownWallets is the discovery result", async () => {
    await init([mk("Rabby Wallet", "io.rabby")]);
    expect(knownWallets().map((w) => w.info.rdns)).toEqual(["io.rabby"]);
    expect(selectedWallet()?.info.rdns).toBe("io.rabby");
  });
});

// Frame's own answers (floating/frame v0.6.11 main/provider/index.ts; ethereum-provider throws plain { code, message } objects).
describe("Frame: failures before and after the orchestrator releases a payment", () => {
  type Err = { code?: number; message: string };
  const frame = (fail: Record<string, Err | (() => unknown)>, name = "Frame", rdns = "sh.frame") => {
    const w = mk(name, rdns);
    const orig = w.provider.request.bind(w.provider);
    w.provider.request = async (a) => {
      const f = fail[a.method];
      if (!f) return orig(a);
      w.fake.calls.push(a);
      if (typeof f === "function") return f();
      throw f;
    };
    return w;
  };
  const sent = (w: { fake: ReturnType<typeof fakeWallet> }) => w.fake.calls.some((c) => c.method === "eth_sendTransaction");

  it("Sepolia on but its RPC down: stopped before the orchestrator releases anything, with what to do in Frame", async () => {
    const w = frame({ eth_blockNumber: { code: -1, message: "Not connected to Ethereum network" } });
    const { deps, log } = flowDeps(w);
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Frame cannot reach Sepolia .*Nothing was approved or sent\. In the Frame app, turn on Sepolia/) });
    expect(log).toEqual([]);
    expect(sent(w)).toBe(false);
  });
  it("Sepolia off (eth_chainId refused after the switch): stopped before release", async () => {
    const w = frame({ eth_chainId: { code: -1, message: "not connected" } });
    const { deps, log } = flowDeps(w);
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/could not switch to Sepolia: not connected \(code -1\) In the Frame app, turn on Sepolia/) });
    expect(w.fake.calls.some((c) => c.method === "wallet_switchEthereumChain")).toBe(true);
    expect(log).toEqual([]);
  });
  it("its current network is off but Sepolia works: the switch is still tried, and the payment goes through", async () => {
    let n = 0;
    const w = frame({ eth_chainId: () => { if (++n === 1) throw { code: -1, message: "not connected" }; return SEPOLIA_HEX; } });
    const { deps, log } = flowDeps(w);
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: true });
    expect(log).toEqual(["approve", "signed"]);
  });
  it("Frame app closed: says to open it", async () => {
    const w = frame({ eth_accounts: { message: "Not connected" }, eth_requestAccounts: { message: "Not connected" } });
    const { deps, log } = flowDeps(w);
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: false, reason: expect.stringMatching(/could not connect the account: Not connected Check that the Frame app is open/) });
    expect(log).toEqual([]);
  });
  it("site refused / no account selected in Frame: named, with what to do", async () => {
    for (const [message, want] of [["Permission denied, approve 127.0.0.1:5174 in Frame to continue", /allow this site/], ["No Frame account selected", /select the account/]] as const) {
      const w = frame({ eth_accounts: { code: 4001, message }, eth_requestAccounts: { code: 4001, message } });
      const { deps } = flowDeps(w);
      const r = await runApproval(view(), "1", deps);
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(want) });
    }
  });
  for (const message of ["Chain 0xaa36a7 not connected", "Transaction is not from currently selected account", "Max fee is over hard limit (2 ETH)"]) {
    it(`"${message}" (answered before Frame signs): cancelled, nothing reserved`, async () => {
      const { deps, log } = flowDeps(frame({ eth_sendTransaction: { code: -1, message } }));
      const r = await runApproval(view(), "1", deps);
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Frame refused the transaction before signing it: nothing was sent and this approval was cancelled/) });
      expect((r as { keep?: string }).keep).toBeUndefined();
      expect(log).toEqual(["approve", "reject"]);
    });
  }
  for (const e of [{ code: -1, message: "already known" }, { code: -1, message: "Not connected to Ethereum network" }, { code: -32000, message: "nonce too low" }, { message: "Provider closed" }]) {
    it(`"${e.message}" may follow a broadcast: NOT cancelled, the warning stays`, async () => {
      const { deps, log } = flowDeps(frame({ eth_sendTransaction: e }));
      const r = await runApproval(view(), "1", deps);
      // a nonce error gets its own wording (V-054); without the orchestrator's chain check it is never cancelled either
      expect(r).toMatchObject({ ok: false, keep: "maybe", reason: isNonceError(e) ? expect.stringMatching(/reported a nonce error[\s\S]*still counts towards your daily cap/) : expect.stringMatching(/MAY have been sent.*Before paying again, check/) });
      expect(log).toEqual(["approve"]);
    });
  }
  it("another wallet saying Frame's words is not believed", async () => {
    const { deps, log } = flowDeps(frame({ eth_sendTransaction: { code: -1, message: "Chain 0xaa36a7 not connected" } }, "Rabby Wallet", "io.rabby"));
    expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: false, keep: "maybe" });
    expect(log).toEqual(["approve"]);
    expect(sendOutcome({ code: -1, message: "x Chain 0x1 not connected y" }, "sh.frame")).toBe("unknown");
    expect(walletHelp({ message: "Not connected" }, "io.rabby")).toBe("");
  });
  it("no transaction hash back from any wallet: unknown, not success", async () => {
    for (const v of [null, "0x1", {}]) {
      const { deps, log } = flowDeps(frame({ eth_sendTransaction: () => v }, "Rainbow", "me.rainbow"));
      expect(await runApproval(view(), "1", deps)).toMatchObject({ ok: false, keep: "maybe", reason: expect.stringMatching(/no transaction hash/) });
      expect(log).toEqual(["approve"]);
    }
  });
  it("the orchestrator fails AFTER the wallet returned a hash: reported as sent, never cancelled, not blamed on the wallet", async () => {
    const { deps, log } = flowDeps(frame({}));
    deps.api.signed = async () => { throw Object.assign(new Error("fetch failed"), { code: 4001 }); };
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, keep: "sent", reason: expect.stringMatching(/^Transaction 0x1111.* was sent, but the app could not confirm it \(fetch failed\)\. Do not pay again/) });
    expect(log).toEqual(["approve"]);
  });
  it("V-052: sent with a changed nonce and counted: says so plainly, not \"did not accept\"", async () => {
    const { deps } = flowDeps(frame({}));
    deps.api.signed = async () => ({ ok: false, reason: "mined transaction does not match the approved payload (nonce 38 instead of 37); it is counted towards today's daily cap" });
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, keep: "sent", reason: expect.stringMatching(/^Transaction 0x1111.* was sent with nonce 38 instead of 37\. It differs from what you approved, but it is counted towards your daily cap\. Do not pay again\.$/) });
    deps.api.signed = async () => ({ ok: false, reason: "transaction not found" });
    expect(await runApproval(view(), "1", deps)).toMatchObject({ reason: expect.stringMatching(/did not accept it: transaction not found/) });
  });
  it("declined in Frame: cancelled with notSent; if the orchestrator keeps it reserved, the card does not say cancelled", async () => {
    const w = frame({ eth_sendTransaction: { code: 4001, message: "User declined transaction" } });
    const { deps } = flowDeps(w);
    const args: unknown[] = [];
    deps.api.reject = async (...a) => { args.push(a); return { ok: false, reason: "may have been sent" }; };
    const r = await runApproval(view(), "1", deps);
    expect(args).toEqual([["0xab", true]].map((x) => [view().approvalId, x[1]]));
    expect(r).toMatchObject({ ok: false, keep: "maybe", reason: expect.stringMatching(/nothing was sent now\. Its amount still counts/) });
    expect((r as { reason: string }).reason).not.toMatch(/was cancelled/);
  });
  it("chainProblem: a hung network times out; a wallet that does not support the question is not blocked", async () => {
    expect(await chainProblem({ request: () => new Promise(() => {}) }, 20)).toBeInstanceOf(Error);
    for (const code of [4100, 4200, -32601]) expect(await chainProblem({ request: async () => { throw { code, message: "Method not found" }; } })).toBeNull();
    expect(await chainProblem({ request: async () => { throw { code: -32601, message: "Connection for ethereum chain with chainId 11155111 did not exist for send" }; } })).not.toBeNull();
  });
});

describe("nonce refused by the network (V-054)", () => {
  const nonceWallet = (message: string, code = -32603) => {
    const w = mk("Frame", "sh.frame");
    const orig = w.provider.request.bind(w.provider);
    w.provider.request = async (a) => { if (a.method === "eth_sendTransaction") throw { code, message }; return orig(a); };
    return w;
  };
  const withNonce = (w: Wallet, answer: ((id: string, e: string) => Promise<unknown>) | undefined) => {
    const { deps, log } = flowDeps(w);
    if (answer) deps.api.nonceRefused = async (id, e) => { log.push(`nonce-refused:${e}`); return answer(id, e) as never; };
    return { deps, log };
  };

  it("detects nonce errors, never a rejection by the user", () => {
    for (const m of ["nonce too low", "nonce too high", "gapped-nonce tx from delegated accounts", "Invalid nonce", "[ethjs-query] {\"message\":\"nonce too low: next nonce 55, tx nonce 54\"}"]) expect(isNonceError({ message: m }), m).toBe(true);
    expect(isNonceError({ code: 4001, message: "User rejected the nonce change" })).toBe(false);
    expect(isNonceError({ message: "insufficient funds for gas" })).toBe(false);
    expect(isNonceError({ message: "nonces are fun" })).toBe(false);
  });

  it("released by the orchestrator: says so plainly, nothing counted, no confirmation asked", async () => {
    const w = nonceWallet("gapped-nonce tx from delegated accounts");
    const { deps, log } = withNonce(w, async () => ({ ok: true, outcome: "released", reason: "nothing was mined and nothing from your account is waiting (next nonce 55)" }));
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Not sent: the network refused this payment's nonce[\s\S]*next nonce 55[\s\S]*does not count towards your daily cap/) });
    expect((r as { keep?: string }).keep).toBeUndefined();
    expect((r as { reason: string }).reason).not.toMatch(/It was not sent|MAY have been sent/);
    expect(log).toEqual(["approve", "nonce-refused:gapped-nonce tx from delegated accounts"]);
  });

  it("found on chain after all: sent and counted", async () => {
    const w = nonceWallet("nonce too low");
    const { deps } = withNonce(w, async () => ({ ok: true, outcome: "counted", txHash: "0x" + "ab".repeat(32) }));
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, keep: "sent", reason: expect.stringMatching(/found on Sepolia[\s\S]*counted[\s\S]*Do not pay again/) });
  });

  it("held, or the check failed: nonce named, amount stays reserved", async () => {
    for (const answer of [async () => ({ ok: true, outcome: "held", reason: "a transaction from your account is still waiting to be mined (nonce 55)" }), async () => { throw new Error("offline"); }, undefined]) {
      const { deps, log } = withNonce(nonceWallet("nonce too high"), answer);
      const r = await runApproval(view(), "1", deps);
      expect(r).toMatchObject({ ok: false, keep: "maybe", reason: expect.stringMatching(/reported a nonce error[\s\S]*still counts towards your daily cap/) });
      expect(log).not.toContain("reject");
    }
  });
});

describe("wallet errors with the reason nested (MetaMask, MetaMask Mobile)", () => {
  it("MetaMask's 'Internal JSON-RPC error.' keeps the node's reason from data", () => {
    const e = Object.assign(new Error("Internal JSON-RPC error."), { code: -32603, data: { code: -32000, message: "gapped-nonce tx from delegated accounts" } });
    expect(walletError(e)).toEqual({ code: -32603, message: "Internal JSON-RPC error. (gapped-nonce tx from delegated accounts)" });
    expect(isNonceError(walletError(e))).toBe(true);
    const deeper = { code: -32603, message: "Internal JSON-RPC error.", data: { originalError: { code: -32000, message: "nonce too low: next nonce 55, tx nonce 54" } } };
    expect(isNonceError(walletError(deeper))).toBe(true);
    expect(walletError({ code: -32603, message: "x", data: "nonce too high" }).message).toBe("x (nonce too high)");
  });
  it("MetaMask Connect's own wrapper: the wallet's code and text are used", () => {
    const w = Object.assign(new Error("RPCErr53: RPC Client invoke method reason (Request expired)"), { code: 53, reason: "Request expired" });
    expect(walletError(w)).toEqual({ code: 53, message: "RPCErr53: RPC Client invoke method reason (Request expired)" });
    const coded = Object.assign(new Error("RPCErr53: RPC Client invoke method reason (nonce too low)"), { code: 53, rpcCode: -32000, rpcMessage: "nonce too low" });
    expect(walletError(coded).code).toBe(-32000);
  });
  it("plain errors are unchanged (Frame's patterns still match exactly)", () => {
    expect(walletError({ code: -1, message: "Chain 0xaa36a7 not connected" })).toEqual({ code: -1, message: "Chain 0xaa36a7 not connected" });
    expect(walletError("boom")).toEqual({ message: "boom" });
    expect(walletError(undefined)).toEqual({ message: "no reason given" });
    const loop: Record<string, unknown> = { message: "a" }; loop.data = loop;
    expect(walletError(loop)).toEqual({ message: "a" });
  });
  it("MetaMask Mobile's nonce refusal reaches the chain check (released, no 'may have been sent')", async () => {
    const w = mk("MetaMask Mobile", "quayline.metamask-mobile");
    const orig = w.provider.request.bind(w.provider);
    w.provider.request = async (a) => { if (a.method === "eth_sendTransaction") throw Object.assign(new Error("Internal JSON-RPC error."), { code: -32603, data: { code: -32000, message: "gapped-nonce tx from delegated accounts" } }); return orig(a); };
    const { deps, log } = flowDeps(w);
    deps.api.nonceRefused = async () => { log.push("nonce-refused"); return { ok: true, outcome: "released", reason: "nothing was mined and nothing from your account is waiting (next nonce 57)" }; };
    const r = await runApproval(view(), "1", deps);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/^Not sent: the network refused this payment's nonce[\s\S]*gapped-nonce/) });
    expect(log).toEqual(["approve", "nonce-refused"]);
  });
});

describe("nonce changed in the wallet, payment sent (V-052): shown as sent, not as an error", () => {
  it("the orchestrator reports `changed`: the card is a success naming the change", async () => {
    const w = mk("Frame", "sh.frame");
    const { deps } = flowDeps(w);
    deps.api.signed = async () => ({ ok: true, changed: "nonce 57 instead of 56" });
    const r = await runApproval(view(), "1", deps);
    expect(r).toEqual({ ok: true, detail: expect.stringMatching(/^Sent 0x1{64} with nonce 57 instead of 56 \(changed in Frame\)\. It pays what you approved and counts towards your daily cap\.$/) });
  });
});
