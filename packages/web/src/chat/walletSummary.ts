import type { AccountView } from "../lib/account.ts";
import { el } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { short } from "../lib/ui.ts";

export function mountWalletSummary(root: HTMLElement, actions: {
  account(): void;
  approvals(): void;
  refresh(): Promise<void>;
}) {
  let account: AccountView | undefined;
  let stale = false;
  const body = el("div");
  const address = el("code", { class: "receive-address mono" });
  const network = el("p", { class: "muted" });
  const feedback = el("p", { class: "small", role: "status" });
  const copy = el("button", { type: "button", class: "sign" }, icon("copy"), "Copy address");
  const refreshAddress = el("button", { type: "button", hidden: true }, "Retry wallet refresh");
  const dialog = el("dialog", { class: "receive-dialog", "aria-labelledby": "receive-title" },
    el("div", { class: "receive-head" },
      el("span", { class: "receive-mark" }, icon("receive")),
      el("button", { type: "button", class: "quiet icon", "aria-label": "Close receive address", onclick: () => dialog.close() }, icon("x"))),
    el("h2", { id: "receive-title" }, "Receive tokens"),
    network, address, copy, refreshAddress, feedback);
  document.body.append(dialog);

  copy.addEventListener("click", async () => {
    if (!account || stale) return;
    try {
      await navigator.clipboard.writeText(account.account);
      feedback.replaceChildren(icon("check"), " Address copied.");
    } catch {
      feedback.textContent = "Couldn’t copy automatically. Select and copy the address above.";
    }
  });

  const manage = el("button", { type: "button", class: "quiet icon", "aria-label": "Manage wallet", title: "Manage wallet", onclick: actions.account }, icon("open"));
  const status = el("span", { role: "status" });
  const retry = el("button", { type: "button" }, "Retry");
  const warning = el("div", { class: "note wallet-refresh-warning", hidden: true }, status, retry);
  root.append(el("div", { class: "rail-heading" },
    el("h2", { id: "wallet-summary-title" }, "Your wallet"),
    manage), warning, body);
  body.replaceChildren(el("p", { class: "wallet-loading muted", role: "status" }, "Loading wallet balances…"));
  let retrying = false;
  async function retryAccount() {
    if (retrying) return;
    retrying = true;
    retry.setAttribute("aria-disabled", "true");
    refreshAddress.setAttribute("aria-disabled", "true");
    try { await actions.refresh(); } finally {
      retrying = false;
      retry.removeAttribute("aria-disabled");
      refreshAddress.removeAttribute("aria-disabled");
    }
  }
  retry.addEventListener("click", () => void retryAccount());
  refreshAddress.addEventListener("click", () => void retryAccount());

  function updateReceive() {
    const ready = !!account && !stale;
    address.textContent = ready ? account!.account : "";
    network.textContent = ready
      ? `Receiving on ${account!.network === "fork" ? "Local fork" : "Sepolia"}. Use the same network when sending to this address.`
      : "Refresh your wallet to confirm the current receiving address.";
    copy.hidden = !ready;
    if (ready && document.activeElement === refreshAddress) { copy.focus(); }
    refreshAddress.hidden = ready;
  }

  function update(view: AccountView) {
    const changed = account?.account !== view.account || account?.network !== view.network;
    const redraw = changed || account?.ownerGenerated !== view.ownerGenerated || account?.pendingApprovals !== view.pendingApprovals
      || JSON.stringify(account?.balances) !== JSON.stringify(view.balances);
    account = view;
    stale = false;
    if (document.activeElement === retry) manage.focus();
    warning.hidden = true;
    status.textContent = "";
    const chain = view.network === "fork" ? "Local fork" : "Sepolia";
    updateReceive();
    if (dialog.open && changed) feedback.textContent = "";
    if (!redraw) return;
    const active = document.activeElement;
    const receive = el("button", { type: "button", class: "wallet-address", onclick: openReceive, "aria-label": "Show receiving address" },
      el("span", { class: "mono" }, short(view.account)), icon("copy"));
    const identity = el("div", { class: "wallet-identity" },
      el("span", { class: "wallet-identicon" }, icon("wallet")),
      el("div", { class: "grow" }, el("strong", null, view.ownerGenerated ? "Demo account" : "Active account"), receive),
      el("span", { class: "network-label" }, el("span", { class: "dot" }), chain));
    const assets = el("ul", { class: "asset-list", "aria-label": "Token balances" });
    for (const { token, amount } of view.balances) {
      const name = token === "ETH" ? "Ethereum" : token === "USDC" ? "USD Coin" : token;
      const assetIcon = token === "ETH" ? icon("eth") : token === "USDC" ? icon("dollar") : icon("gem");
      assets.append(el("li", null,
        el("span", { class: `asset-mark ${token === "ETH" ? "eth" : token === "USDC" ? "usdc" : ""}` }, assetIcon),
        el("span", { class: "asset-name" }, el("strong", null, name), el("span", null, token)),
        el("span", { class: "asset-value num" }, amount ?? "Unavailable")));
    }
    if (!assets.children.length) assets.append(el("li", { class: "small muted" }, "No token balances available."));
    const waiting = view.pendingApprovals;
    const approvals = el("button", { type: "button", class: "review-link", onclick: actions.approvals },
      el("span", { class: "review-link-icon" }, icon("lock")),
      el("span", { class: "grow" }, el("strong", null, "Approvals"), el("span", null, waiting ? `${waiting} awaiting review` : "Nothing awaiting review")),
      icon("arrow"));
    const restoreFocus = active && body.contains(active) && active.matches(".wallet-address, .review-link")
      ? active.matches(".wallet-address") ? receive : approvals
      : null;
    body.replaceChildren(identity, assets, approvals);
    restoreFocus?.focus({ preventScroll: true });
  }

  function openReceive() {
    updateReceive();
    feedback.textContent = "";
    if (!dialog.open) dialog.showModal();
    if (!account || stale) void retryAccount();
  }

  function failed() {
    stale = true;
    if (!account) body.replaceChildren();
    warning.hidden = false;
    status.textContent = account ? "Couldn’t refresh. Balances and approvals may be out of date." : "Wallet balances are unavailable.";
    feedback.textContent = "";
    updateReceive();
  }

  return { update, failed, openReceive };
}
