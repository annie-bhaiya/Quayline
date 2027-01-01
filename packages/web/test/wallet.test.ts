// The web UI's wallet layer (lib/wallet.ts) on top of packages/ui's wallets.ts / flow.ts / grant.ts, with fake EIP-6963 wallets (no DOM):
// the picker chooses by uuid (also when two wallets announce the same rdns), shows the warnings and never auto-picks under one,
// runApproval gets the chosen wallet's name and rdns (so MetaMask grants pass the Mode B gate and others are refused), the standing-order
// card hides its sign button when Mode B is not allowed, and the words name the chosen wallet.
import { afterEach, describe, expect, it } from "vitest";
import { modeBForView, modeBView, NO_WALLET_TEXT, pickerModel, signLabel, walletDeps } from "../src/lib/wallet.ts";
import { _resetWallets, initWallets, selectWallet, selectedWallet, type Wallet } from "../../ui/common/wallets.ts";
import { getEthereum } from "../../ui/common/eth.ts";
import { runApproval, type FlowDeps } from "../../ui/approval/flow.ts";
import { MODE_B_ONLY_METAMASK } from "../../ui/common/wallets.ts";
import type { ApprovalView } from "../../ui/common/types.ts";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SUPPORTED_7715 = { "erc20-token-periodic": { chainIds: ["0xaa36a7"], ruleTypes: ["expiry"] } };

/** A connected fake wallet on Sepolia; `supported` is its ERC-7715 answer (undefined: method not found). */
function provider(supported?: unknown) {
  return {
    async request(a: { method: string; params?: unknown }) {
      switch (a.method) {
        case "eth_accounts": case "eth_requestAccounts": return [OWNER];
        case "eth_chainId": return "0xaa36a7";
        case "wallet_getSupportedExecutionPermissions":
          if (supported === undefined) throw Object.assign(new Error("Method not found"), { code: -32601 });
          if (supported instanceof Error) throw supported;
          return supported;
        default: return null;
      }
    },
  };
}
// Real announcements carry a random UUIDv4, never the rdns.
let n = 0;
const mk = (name: string, rdns: string, supported?: unknown): Wallet =>
  ({ info: { uuid: `0b8f6c1e-${String(++n).padStart(4, "0")}-4a3b-9f00-00000000${String(n).padStart(4, "0")}`, name, rdns, icon: "data:image/svg+xml;base64,PHN2Zy8+" }, provider: provider(supported) });
function fakeWindow(ws: Wallet[]) {
  const ls: ((e: { detail?: unknown }) => void)[] = [];
  return {
    addEventListener(t: string, f: (e: { detail?: unknown }) => void) { if (t === "eip6963:announceProvider") ls.push(f); },
    removeEventListener() {},
    dispatchEvent(e: unknown) { if ((e as { type: string }).type === "eip6963:requestProvider") for (const w of ws) for (const f of ls) f({ detail: w }); return true; },
  };
}
const init = (ws: Wallet[]) => initWallets(fakeWindow(ws) as never, 1);
afterEach(() => { _resetWallets(); delete (globalThis as { ethereum?: unknown }).ethereum; });

const grantView = (): ApprovalView => ({
  approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "B", kind: "grant",
  verdict: { kind: "CONFIRM", reason: "r", rule: "R" }, decoded: { action: "grant", chainId: 11155111, from: OWNER },
  publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "none", hint: "" },
  typedData: { permission: { type: "erc20-token-periodic", data: {} } },
});
function apiDeps() {
  const log: string[] = [];
  const api: FlowDeps["api"] = {
    approve: async () => { log.push("approve"); return { ok: true, approvalId: "0xab" } as never; },
    signed: async () => ({ ok: true }), grant: async () => { log.push("grant"); return { ok: true }; },
    policy: async () => ({ owner: OWNER }) as never, reject: async () => ({ ok: true }) as never,
  };
  return { api, log, grant: async () => { log.push("wallet-grant"); return { context: "0xctx", raw: [] }; } };
}

describe("web picker: chooses by uuid", () => {
  it("several wallets: options are the uuids; picking one selects exactly that wallet", async () => {
    const ws = [mk("MetaMask", "io.metamask"), mk("Rabby Wallet", "io.rabby"), mk("Frame", "sh.frame")];
    await init(ws);
    const m = pickerModel(ws, selectedWallet(), false);
    expect(m.state).toBe("choose");
    expect(m.options.map((o) => o.value)).toEqual(ws.map((w) => w.info.uuid));
    expect(m.options.map((o) => o.label)).toEqual(["MetaMask (io.metamask)", "Rabby Wallet (io.rabby)", "Frame (sh.frame)"]);
    expect(getEthereum()).toBeNull();
    selectWallet(m.options[1]!.value);                       // what the select's change handler does
    expect(selectedWallet()?.info.uuid).toBe(ws[1]!.info.uuid);
    expect(getEthereum()).toBe(ws[1]!.provider);
    const after = pickerModel(ws, selectedWallet(), false);
    expect(after.state).toBe("chosen");
    expect(after.value).toBe(ws[1]!.info.uuid);
    expect(after.chosen?.rdns).toBe("io.rabby");
  });
  it("two wallets with the same rdns: a warning, no automatic pick, and the exact one picked is used", async () => {
    const a = mk("Rabby Wallet", "io.rabby"), b = mk("Rabby Wallet", "io.rabby");
    await init([a, b]);
    const m = pickerModel([a, b], selectedWallet(), false);
    expect(m.state).toBe("choose");
    expect(m.warnings.join(" ")).toMatch(/2 wallets announce the same id io\.rabby/);
    expect(new Set(m.options.map((o) => o.value)).size).toBe(2);
    selectWallet(b.info.uuid);
    expect(getEthereum()).toBe(b.provider);
    expect(getEthereum()).not.toBe(a.provider);
  });
  it("a fake wallet claiming io.metamask next to the real one: MetaMask warning, nothing picked", async () => {
    const real = mk("MetaMask", "io.metamask"), fake = mk("MetaMask", "io.metamask");
    await init([real, fake]);
    const m = pickerModel([real, fake], selectedWallet(), false);
    expect(m.warnings.join(" ")).toMatch(/2 wallets claim to be MetaMask/);
    expect(m.state).toBe("choose");
    expect(getEthereum()).toBeNull();
  });
  it("one wallet calling itself MetaMask with another rdns: warned and not picked automatically", async () => {
    const w = mk("MetaMask", "com.evil.wallet");
    await init([w]);
    const m = pickerModel([w], selectedWallet(), false);
    expect(m.warnings[0]).toMatch(/calls itself MetaMask/);
    expect(m.state).toBe("choose");
    expect(getEthereum()).toBeNull();
  });
  it("one ordinary wallet: picked, shown with its name and rdns", async () => {
    const w = mk("Brave Wallet", "com.brave.wallet");
    await init([w]);
    const m = pickerModel([w], selectedWallet(), false);
    expect(m.state).toBe("single");
    expect(m.chosen).toMatchObject({ name: "Brave Wallet", rdns: "com.brave.wallet" });
  });
  it("no wallet: the text names several wallets, not only MetaMask; an old window.ethereum wallet is 'legacy'", async () => {
    await init([]);
    expect(pickerModel([], undefined, false)).toMatchObject({ state: "none", legacy: false });
    expect(pickerModel([], undefined, true)).toMatchObject({ state: "none", legacy: true });
    expect(NO_WALLET_TEXT).toMatch(/Rabby/);
    expect(NO_WALLET_TEXT).toMatch(/Frame/);
  });
});

describe("web approval: the chosen wallet reaches runApproval", () => {
  it("walletDeps names the chosen wallet and gives its rdns", async () => {
    const ws = [mk("MetaMask", "io.metamask"), mk("Rabby Wallet", "io.rabby")];
    await init(ws);
    expect(walletDeps()).toEqual({ walletName: "your wallet", walletRdns: null });
    selectWallet(ws[1]!.info.uuid);
    expect(walletDeps()).toEqual({ walletName: "Rabby Wallet", walletRdns: "io.rabby" });
  });
  it("MetaMask with ERC-7715 support: the grant goes ahead (called the way approval/main.ts calls it)", async () => {
    const mm = mk("MetaMask", "io.metamask", SUPPORTED_7715);
    await init([mm]);
    const { api, log, grant } = apiDeps();
    const r = await runApproval(grantView(), undefined, { api, eth: getEthereum(), grant, ...walletDeps() });
    expect(r).toMatchObject({ ok: true });
    expect(log).toEqual(["approve", "wallet-grant", "grant"]);
  });
  it("without walletDeps (the old web call) even MetaMask was refused: the regression this fixes", async () => {
    const mm = mk("MetaMask", "io.metamask", SUPPORTED_7715);
    await init([mm]);
    const { api, grant } = apiDeps();
    expect(await runApproval(grantView(), undefined, { api, eth: getEthereum(), grant })).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
  });
  it("a non-MetaMask wallet: refused with the 'only available with MetaMask' message, nothing released or granted", async () => {
    const rb = mk("Rabby Wallet", "io.rabby", SUPPORTED_7715);
    await init([rb]);
    const { api, log, grant } = apiDeps();
    expect(await runApproval(grantView(), undefined, { api, eth: getEthereum(), grant, ...walletDeps() })).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
    expect(log).toEqual([]);
  });
});

describe("web standing-order card: Mode B decided before the sign button is shown", () => {
  it("modeBForView: MetaMask with support ok; other wallets and MetaMask without support refused; no wallet -> choose first", async () => {
    expect(await modeBForView(grantView(), { eth: provider(SUPPORTED_7715), rdns: "io.metamask" })).toEqual({ ok: true });
    expect(await modeBForView(grantView(), { eth: provider(SUPPORTED_7715), rdns: "io.rabby" })).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
    expect(await modeBForView(grantView(), { eth: provider(undefined), rdns: "io.metamask" })).toMatchObject({ ok: false, reason: expect.stringMatching(/^Ongoing permissions are only available with MetaMask/) });
    expect(await modeBForView(grantView(), { eth: provider(Object.assign(new Error("x"), { code: 4100 })), rdns: "io.metamask" }))
      .toMatchObject({ ok: false, retry: true });
    expect(await modeBForView(grantView(), { eth: null, rdns: null })).toMatchObject({ ok: false, reason: expect.stringMatching(/Choose your wallet/) });
  });
  it("modeBForView with no argument uses the chosen wallet after discovery", async () => {
    const rb = mk("Rabby Wallet", "io.rabby", SUPPORTED_7715), mm = mk("MetaMask", "io.metamask", SUPPORTED_7715);
    await init([rb, mm]);
    selectWallet(mm.info.uuid);
    expect(await modeBForView(grantView())).toEqual({ ok: true });
    selectWallet(rb.info.uuid);
    expect(await modeBForView(grantView())).toEqual({ ok: false, reason: MODE_B_ONLY_METAMASK });
  });
  it("modeBView: refused -> no sign button and no signature fields, the reason shown; checking -> not signable yet; ok/n.a. -> normal", () => {
    expect(modeBView({ state: "no", reason: MODE_B_ONLY_METAMASK, retry: false })).toEqual({ showSign: false, canSign: false, note: MODE_B_ONLY_METAMASK, tone: "stop", retry: false });
    expect(modeBView({ state: "no", reason: "x", retry: true }).retry).toBe(true);
    expect(modeBView({ state: "checking" })).toMatchObject({ showSign: true, canSign: false });
    expect(modeBView({ state: "ok" })).toEqual({ showSign: true, canSign: true, note: null, tone: "info", retry: false });
    expect(modeBView({ state: "n/a" })).toMatchObject({ showSign: true, canSign: true, note: null });
  });
  it("sign button words name the chosen wallet", () => {
    expect(signLabel("tx", "Rabby Wallet")).toBe("Sign and send in Rabby Wallet");
    expect(signLabel("siwe", "Frame")).toBe("Sign in with Frame");
    expect(signLabel("grant", "MetaMask")).toBe("Sign standing order in MetaMask");
    expect(signLabel("tx", "your wallet")).not.toMatch(/MetaMask/);
  });
});
