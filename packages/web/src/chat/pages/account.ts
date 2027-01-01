// Account: which Ethereum account this app pays from (it also owns your limits), whether your wallet is on it, and switching to another
// account in your wallet without restarting (V-049). "Your wallet" is the one picked in the wallet chooser on this page (EIP-6963), never
// whichever extension owns window.ethereum; the words name it. Switching needs the new account's signature (so the app never gets an account nobody
// can sign for) and, unless the current one is the launcher's made-up demo account, the current account's too. This window signs only
// those two messages; payments are still signed only in the approval window.
import { append, el, clear } from "../../lib/dom.ts";
import { addressGrid, label } from "../../lib/cheque.ts";
import { icon } from "../../lib/icons.ts";
import { addrLine, short, toast } from "../../lib/ui.ts";
import { mountWallet, personalSign, pickedWallet } from "../../lib/wallet.ts";
import { accountApi, type AccountView } from "../../lib/account.ts";
import { SEPOLIA, onWalletChange, sameAddr, walletName, type Eip1193 } from "../../lib/proto.ts";

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
async function walletAccounts(eth: Eip1193): Promise<string[]> {
  const a = await eth.request({ method: "eth_accounts" }).catch(() => []);
  return Array.isArray(a) ? a.filter(isAddr) : [];
}
const rejected = (e: unknown) => (e as { code?: number }).code === 4001;

let unlisten: (() => void) | null = null;

export async function renderAccount(root: HTMLElement, token: () => string | null, onChanged: () => void): Promise<void> {
  unlisten?.(); unlisten = null;
  clear(root);
  const api = accountApi(token);
  let v: AccountView;
  try { v = await api.get(); } catch (e) { root.append(el("div", { class: "note stop" }, `Can't load the account: ${(e as Error).message}`)); return; }
  const reload = () => renderAccount(root, token, onChanged);
  const fork = v.network === "fork";

  // ---------- the account card
  const fund = v.canFund ? el("button", { type: "button", class: "sm" }, icon("plus"), "Add test funds") as HTMLButtonElement : null;
  fund?.addEventListener("click", async () => {
    fund.disabled = true;
    try { const r = await api.fund(); toast(`Added ${[`${r.eth} ETH`, ...r.tokens].join(" and ")} on the local fork`, "ok"); onChanged(); await reload(); }
    catch (e) { toast(`No funds added: ${(e as Error).message}`, "stop"); fund.disabled = false; }
  });
  const card = el("div", { class: "edge" }, el("div", { class: "cheque" },
    el("div", { class: "top" },
      el("div", null, el("div", { class: "payto" }, "Pays from, and owns your limits"),
        el("div", { class: "payee display", style: { fontSize: "40px" } }, v.ownerGenerated ? "Demo account" : "Your account"),
        el("div", { class: `who ${v.ownerGenerated ? "check" : "ok"}` }, v.ownerGenerated ? "Made up when the app started. Nobody holds it in a wallet." : "Held in your wallet")),
      label(fork ? "" : "stop", fork ? "Local Sepolia fork" : "Live Sepolia")),
    el("div", { class: "bottom" }, el("div", { class: "bottom-label" }, "Address"), addressGrid(v.account), el("div", { style: { marginTop: "8px" } }, addrLine(v.account, 10, 8))),
    el("div", { class: "bottom", style: { display: "flex", gap: "28px", alignItems: "flex-end", flexWrap: "wrap" } },
      ...v.balances.map((b) => el("div", null, el("div", { class: "bottom-label" }, b.token),
        el("div", { class: "display", style: { fontSize: "var(--size-figure)" } }, b.amount ?? "?"))),
      el("span", { class: "grow" }), fund,
      el("p", { class: "hint", style: { flexBasis: "100%" } }, fork ? "Balances on the local fork: test money, reset at every start." : "Real Sepolia testnet balances."))));

  // ---------- your wallet in this browser: does it hold this account, and is it on the right network
  const walletBox = el("div");
  void mountWallet(walletBox);
  const mmState = el("div", { class: "stack", style: { gap: "10px" } });
  let watched: Eip1193 | null = null;
  const onEthChange = () => { void drawWalletState(); };
  const watch = (eth: Eip1193 | null) => {   // follow account / network changes of the picked wallet only, and of a newly picked one
    if (eth === watched) return;
    watched?.removeListener?.("accountsChanged", onEthChange); watched?.removeListener?.("chainChanged", onEthChange);
    watched = eth;
    eth?.on?.("accountsChanged", onEthChange); eth?.on?.("chainChanged", onEthChange);
  };
  let drawSeq = 0;
  const drawWalletState = async () => {
    const seq = ++drawSeq;
    const w = await pickedWallet();   // runs discovery first if this page has not yet
    if (seq !== drawSeq) return;
    watch(w.ok ? w.eth : null);
    if (!w.ok) { mmState.replaceChildren(el("p", { class: "hint" }, w.reason)); return; }
    const { eth, name } = w;
    const accts = await walletAccounts(eth);
    const chain = await eth.request({ method: "eth_chainId" }).then((c) => Number(BigInt(c as string))).catch(() => null);
    if (seq !== drawSeq) return;
    clear(mmState);
    const on = accts[0];
    if (!on) {
      const connect = el("button", { type: "button", class: "sm" }, `Connect ${name}`);
      connect.addEventListener("click", async () => { try { await eth.request({ method: "eth_requestAccounts" }); } catch (e) { if (!rejected(e)) toast((e as Error).message, "stop"); } void drawWalletState(); });
      mmState.append(el("div", { class: "row" }, el("span", { class: "hint grow" }, `This page isn't connected to ${name} yet. Connecting only shares your address with this page.`), connect));
    } else if (sameAddr(on, v.account)) {
      mmState.append(el("div", { class: "note ok" }, el("strong", null, `${name} is on this account. `), "Payments and limit changes will sign with it."));
    } else {
      const use = el("button", { type: "button", class: "sm" }, `Use ${short(on)} here instead`);
      use.addEventListener("click", () => { picked = on; drawSwitch(); switchCard.scrollIntoView({ behavior: "smooth", block: "start" }); });
      mmState.append(el("div", { class: "note" }, el("strong", null, `${name} is on ${short(on)}, not on this account. `),
        `Signing would fail. In ${name}, select ${short(v.account)}, or switch this app to ${short(on)}.`, el("div", { style: { marginTop: "10px" } }, use)));
    }
    if (chain !== null && chain !== SEPOLIA) mmState.append(el("div", { class: "note" }, el("strong", null, `${name} is on chain ${chain}. `), fork ? "Switch it to your “Sepolia fork (local)” network." : "Switch it to Sepolia."));
  };
  void drawWalletState();
  // the person picked another wallet (or discovery finished): redraw the state, the names on the buttons, and listen to the new wallet
  const offWallet = onWalletChange(() => { if (!root.isConnected) return; void drawWalletState(); drawSwitch(); });
  unlisten = () => { offWallet(); watch(null); };

  const netRow = (k: string, val: string) => {
    const b = el("button", { type: "button", class: "quiet icon sm", "aria-label": `Copy ${k}`, title: "Copy" }, icon("copy"));
    b.addEventListener("click", () => { void navigator.clipboard.writeText(val).then(() => toast(`${k} copied`, "ok", 1600)); });
    return [el("dt", null, k), el("dd", null, el("span", { class: "row", style: { gap: "4px" } }, el("span", { class: "mono" }, val), b))];
  };
  const network = fork && v.forkRpc ? el("details", { class: "card-foot", style: { display: "block" } },
    el("summary", { class: "small" }, "Set up the local fork network in your wallet"),
    el("p", { class: "hint", style: { margin: "10px 0" } }, "Add it as a new custom network, not as an extra RPC on the built-in Sepolia (the wallet would look payments up on real Sepolia and stay on “Sending”). After each restart, clear the wallet's activity for this network (in MetaMask: Settings → Advanced → Clear activity tab data)."),
    el("dl", { class: "facts" }, ...netRow("Network name", "Sepolia fork (local)"), ...netRow("RPC URL", v.forkRpc), ...netRow("Chain ID", String(SEPOLIA)), ...netRow("Currency", "ETH"))) : null;

  // ---------- switching
  let picked: string | null = null;
  let claimSig: string | null = null, ownerSig: string | null = null;
  let msgs: { claim: string; ownerChange: string | null } | null = null;
  const switchBody = el("div", { class: "card-body" });
  const step = (n: number, title: string, state: "todo" | "now" | "done", ...kids: (Node | null)[]) =>
    el("li", { class: `sstep ${state}` }, el("span", { class: "sn" }, state === "done" ? icon("check") : String(n)), el("div", { class: "grow stack", style: { gap: "6px" } }, el("strong", null, title), ...kids));
  const sign = async (msg: string, who: string): Promise<string | null> => {
    const r = await personalSign(msg, who);   // the picked wallet, never window.ethereum's default
    if (r.ok) return r.sig;
    toast(r.reason, "stop", r.rejected ? 4000 : 7000);
    return null;
  };
  function drawSwitch() {
    clear(switchBody);
    if (!v.canSwitch) { switchBody.append(el("p", { class: "hint" }, "This start of the wallet service can't switch accounts. Restart it with QUAYLINE_USER_ADDRESS set to your account.")); return; }
    if (v.pendingApprovals) {
      switchBody.append(el("div", { class: "note" }, el("strong", null, `${v.pendingApprovals} cheque${v.pendingApprovals > 1 ? "s are" : " is"} waiting in the approval window. `),
        "They were written for the current account. Sign or void them first, then come back."));
      return;
    }
    const needOwner = !!msgs?.ownerChange;
    const steps = el("ol", { class: "ssteps" });
    const name = walletName();
    const choose = el("button", { type: "button", class: picked ? "sm" : "sign sm" }, icon("wallet"), picked ? "Choose another" : `Choose in ${name}`);
    choose.addEventListener("click", async () => {
      const w = await pickedWallet();
      if (!w.ok) { toast(w.reason, "stop", 7000); return; }
      const e = w.eth;
      try {
        // lets you tick accounts (both, when the current one has to agree) and returns the one you selected first
        await e.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch(async (err) => { if (rejected(err)) throw err; await e.request({ method: "eth_requestAccounts" }); });
        const a = (await walletAccounts(e))[0];
        if (!a) { toast(`${w.name} returned no account`, "stop"); return; }
        if (sameAddr(a, v.account)) { toast(`That's the account the app already uses. Select another one in ${w.name} first.`, "", 5000); return; }
        picked = a; claimSig = ownerSig = null; msgs = null;
        msgs = await api.messages(a);
        drawSwitch();
      } catch (err) { if (!rejected(err)) toast((err as Error).message, "stop"); }
    });
    steps.append(step(1, "Choose the account", picked ? "done" : "now",
      picked ? el("div", null, addrLine(picked, 10, 8)) : el("p", { class: "hint" }, needOwner ? `In ${name}, select the account you want, and also tick your current one: it has to agree.` : `In ${name}, select the account you want this app to use.`),
      el("div", null, choose)));
    const b2 = el("button", { type: "button", class: "sign sm", disabled: !picked || !!claimSig }, `Sign with ${picked ? short(picked) : "it"}`) as HTMLButtonElement;
    b2.addEventListener("click", async () => { if (!picked || !msgs) return; const s = await sign(msgs.claim, picked); if (s) { claimSig = s; drawSwitch(); } });
    steps.append(step(2, "Prove it's yours", claimSig ? "done" : picked ? "now" : "todo",
      el("p", { class: "hint" }, "A free signature, no transaction. It shows the app that you hold this account, so it never ends up with one nobody can sign for."), picked && !claimSig ? el("div", null, b2) : null));
    let n = 3;
    if (picked && msgs) {
      if (needOwner) {
        const b3 = el("button", { type: "button", class: "sign sm", disabled: !claimSig || !!ownerSig }, `Sign with ${short(v.account)}`) as HTMLButtonElement;
        b3.addEventListener("click", async () => { if (!msgs?.ownerChange) return; const s = await sign(msgs.ownerChange, v.account); if (s) { ownerSig = s; drawSwitch(); } });
        steps.append(step(n++, "Your current account agrees", ownerSig ? "done" : claimSig ? "now" : "todo",
          el("p", { class: "hint" }, `${short(v.account)} owns your limits today, so handing them over needs its signature too.`), claimSig && !ownerSig ? el("div", null, b3) : null));
      } else steps.append(step(n++, "No signature from the current account", "done", el("p", { class: "hint" }, "It's the demo account, which nobody can sign with, so only yours is needed.")));
    }
    const ready = !!picked && !!claimSig && (!needOwner || !!ownerSig);
    const go = el("button", { type: "button", class: "sign", disabled: !ready }, icon("swap"), `Switch to ${picked ? short(picked) : "it"}`) as HTMLButtonElement;
    go.addEventListener("click", async () => {
      if (!picked || !claimSig) return;
      go.disabled = true;
      try {
        const r = await api.switchTo(picked, claimSig, ownerSig ?? undefined);
        if (!r.ok) { toast(`Not switched: ${r.reason ?? "refused"}`, "stop", 7000); go.disabled = false; return; }
        toast(`Switched. This app now pays from ${short(picked)}.`, "ok");
        onChanged(); await reload();
      } catch (e) { toast(`Not switched: ${(e as Error).message}`, "stop", 7000); go.disabled = false; }
    });
    steps.append(step(n, "Switch", ready ? "now" : "todo",
      el("p", { class: "hint" }, "Payments, balances and history follow the new account at once. Your contacts, limits and budgets stay as they are."),
      v.activeStandingOrders ? el("div", { class: "note", style: { marginTop: "4px" } }, `${v.activeStandingOrders} standing order${v.activeStandingOrders > 1 ? "s were" : " was"} signed by the current account and keep${v.activeStandingOrders > 1 ? "" : "s"} paying from it. Cancel ${v.activeStandingOrders > 1 ? "them" : "it"} under Limits if you don't want that.`) : null,
      el("div", null, go)));
    switchBody.append(steps);
  }
  drawSwitch();
  const switchCard = el("section", { class: "card", "aria-label": "Switch account" },
    el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Use another account from your wallet"),
      el("p", { class: "hint" }, "No restart needed. Two free signatures at most, no transaction."))), switchBody);

  append(root,
    el("div", { class: "page-title" }, el("h1", { class: "display" }, "Account"),
      el("p", null, "The Ethereum account this app pays from. It also owns your limits: raising one needs its signature.")),
    v.ownerGenerated ? el("div", { class: "note" }, el("strong", null, "You're on a demo account. "),
      "The app made it up at start and funded it on the local fork, but it isn't in your wallet, so you can't sign a payment or a wider limit with it. Switch to your own wallet account below: the fork can fund it too.") : null,
    card,
    el("section", { class: "card", "aria-label": "Your wallet" },
      el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Your wallet in this browser"), el("p", { class: "hint" }, "Signs in the approval window, and here when you raise a limit."))),
      el("div", { class: "card-body" }, walletBox, mmState), network),
    switchCard);
}
