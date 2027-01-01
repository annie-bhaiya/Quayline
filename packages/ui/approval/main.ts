import "../common/base.css";
import { ApiError, createApi } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import { addressDiff, confirmMatches, fmtCountdown, secondsLeft } from "../common/format.ts";
import { connectAccount, getEthereum } from "../common/eth.ts";
import { mountWalletPicker } from "../common/walletPicker.ts";
import { onWalletChange, selectedWallet, walletName, whenWalletsReady } from "../common/wallets.ts";
import { notPairedHelp, pairWindow, parseFragment, fragmentWithoutToken } from "../common/pairing.ts";
import { contactText, documentWarnings, sourceText } from "../common/docText.ts";
import type { ApprovalView, DocumentOrigin } from "../common/types.ts";
import { renderCalldata } from "./erc7730.ts";
import { runApproval } from "./flow.ts";
import { grantPermissionTypes, modeBSupport } from "./grant.ts";
import { renderSchedules } from "./schedules.ts";

// The approval-window token (V-014) comes from the launcher's #k=… link (or a paired tab of this origin); every call sends it.
const paired = pairWindow();
const token = paired.token;
const api = createApi(undefined, undefined, () => token.get());
const listEl = document.getElementById("list")!;
const walletEl = document.getElementById("wallet")!;
document.getElementById("origin")!.textContent = location.origin;
let focusId = paired.focus ?? "";
window.addEventListener("hashchange", () => {   // the chat re-targets this pop-up with a new #<approvalId> (or the human pastes a new #k= link)
  const f = parseFragment(location.hash);
  if (f.token) { token.set(f.token); history.replaceState(null, "", location.pathname + location.search + fragmentWithoutToken(f)); }
  if (f.focus) { focusId = f.focus; const el = document.getElementById(`a-${focusId}`); if (el) { el.style.outline = "2px solid var(--acc)"; el.scrollIntoView(); } }
  void refresh();
});

// V-055: other phone wallets over WalletConnect only with a project id (the launcher passes QUAYLINE_WC_PROJECT_ID as VITE_QUAYLINE_WC_PROJECT_ID)
const wcProjectId = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_QUAYLINE_WC_PROJECT_ID ?? "").trim() || undefined;
void mountWalletPicker(walletEl, { mobile: true, ...(wcProjectId ? { walletConnectProjectId: wcProjectId } : {}), expectedAccount: async () => (await api.policy()).owner });   // EIP-6963: every installed wallet announces; the user picks which one signs (or MetaMask Mobile by QR code, V-053)

const cards = new Map<string, { root: HTMLElement; view: ApprovalView; tick: () => void; walletChanged: () => void }>();
onWalletChange(() => cards.forEach((c) => c.walletChanged()));
const busy = new Set<string>();
const done = new Map<string, { ok: boolean; text: string }>();
/** A message that stays on a card whose buttons stay usable: the payment may have been sent, or the orchestrator refused a Reject. */
const notes = new Map<string, string>();

function row(k: string, v: Node | string): HTMLElement[] { return [h("dt", {}, k), h("dd", {}, v)]; }

/** V-018: where a document-origin payment's values came from. Everything here is the user's own data, shown in their approval window. */
function documentBlock(doc: DocumentOrigin): HTMLElement {
  const when = new Date(doc.addedAt);
  const box = h("div", { class: "card", style: { borderLeft: "4px solid var(--acc)" } },
    h("h3", {}, "Where this payment comes from"),
    h("div", { class: "banner" }, `From ${doc.kind === "qr" ? "a QR code" : "an image"} you added at ${Number.isNaN(when.getTime()) ? doc.addedAt : when.toLocaleString()}; file hash ${doc.sha256Prefix}`));
  const dl = h("dl");
  dl.append(...row("Recipient", "from the document"));
  dl.append(...row("Address as printed", h("span", { class: "mono" }, doc.printedTo)));
  dl.append(...row("Contact", contactText(doc.contact, doc.previousPayments)));
  dl.append(...row("Chain", sourceText("chain", doc.sources.chain)));
  dl.append(...row("Amount", sourceText("amount", doc.sources.amount)));
  dl.append(...row("Token", sourceText("token", doc.sources.token)));
  if (doc.payeeName !== null) dl.append(...row("Payee name", h("span", {}, h("q", {}, doc.payeeName), " ", h("span", { class: "muted" }, "(text printed in the document, NOT verified: anyone can print any name)"))));
  if (doc.invoiceNo !== null) dl.append(...row("Invoice number", h("span", {}, doc.invoiceNo, " ", h("span", { class: "muted" }, "(printed, not verified)"))));
  if (doc.ignored.length) dl.append(...row("Ignored QR parameters", `${doc.ignored.join(", ")} (the wallet sets gas itself)`));
  box.append(dl);
  for (const w of documentWarnings(doc.kind, doc.warnings)) box.append(h("div", { class: "banner err" }, w));
  if (doc.duplicate) box.append(h("div", { class: "banner err" }, `Possible duplicate: ${doc.duplicate}`));
  return box;
}

function buildCard(view: ApprovalView): { root: HTMLElement; tick: () => void; walletChanged: () => void } {
  const d = view.decoded;
  const root = h("div", { class: "card", id: `a-${view.approvalId}` });
  root.append(h("div", {},
    h("span", { class: `badge ${view.verdict.kind}` }, view.verdict.kind), " ",
    h("strong", {}, d.action), " ",
    h("span", { class: "muted" }, `kind=${view.kind} mode=${view.mode} rule=${view.verdict.rule}`)));
  const cd = h("div", { class: "muted" });
  root.append(cd);
  root.append(h("div", { class: "muted mono" }, `approvalId ${view.approvalId}`));

  for (const w of view.warnings) root.append(h("div", { class: "banner" }, w));
  if (view.document) root.append(documentBlock(view.document));
  if (d.toProv === "UNTRUSTED" || d.toProv === "USER_TYPED") {
    root.append(h("div", { class: "banner err" }, d.toProv === "UNTRUSTED"
      ? "This address came from untrusted content (document/web/model). Verify it character by character."
      : "This address is not in your address book (typed by you). Verify it before approving."));
  }

  if (d.toChecksum) {
    root.append(h("h3", {}, "Recipient"),
      h("div", { class: "addr mono" }, d.toChecksum),
      h("div", {}, d.toLabel ? h("strong", {}, d.toLabel + " ") : "", d.toProv ? h("span", { class: `badge ${d.toProv}` }, d.toProv) : ""));
  }
  if (d.similarTo && d.toChecksum) {
    // LOOKALIKE / HOMOGLYPH: both addresses side by side, the differing digits highlighted
    const df = addressDiff(d.toChecksum, d.similarTo.address);
    if (df) {
      const render = (parts: { text: string; diff: boolean }[]) => h("div", { class: "addr mono" }, "0x", parts.map((p) => (p.diff ? h("mark", {}, p.text) : p.text)));
      root.append(h("div", { class: "banner err" }, `Compare carefully: this recipient is NOT your saved contact "${d.similarTo.label}", but its address looks almost the same. ${df.differing} of 40 hex digits differ (positions ${df.first + 1} to ${df.last + 1}).`),
        h("div", { class: "cols" },
          h("div", {}, h("h3", {}, "Recipient in this request (NOT your contact)"), render(df.a)),
          h("div", {}, h("h3", {}, `Your saved contact "${d.similarTo.label}"`), render(df.b))));
    }
  }
  const dl = h("dl");
  const add = (k: string, v?: string) => { if (v !== undefined && v !== "") dl.append(...row(k, v)); };
  if (d.amount) add("Amount", `${d.amount} ${d.token ?? ""}`.trim());
  add("Token contract", d.tokenAddress);
  add("Fee cap (max)", d.feeMaxEth ? `${d.feeMaxEth} ETH` : undefined);
  add("Chain", `${d.chainId}${d.chainId === 11155111 ? " (Sepolia)" : ""}`);
  add("Nonce", d.nonce);
  add("Value (wei)", d.value);
  if (d.grant) {
    add("Allowance", `${d.grant.periodAmount} per ${d.grant.periodDays} day(s)`);
    add("Payee", d.grant.payee);
    add("Expires", d.grant.expiryIso);
    if (d.grant.durationDays !== undefined) add("Duration", `${d.grant.durationDays} day(s) = ${d.grant.periods ?? "?"} period(s)`);
    add("Worst case (total)", d.grant.worstCaseTotal ? `${d.grant.worstCaseTotal} if every period is used in full` : undefined);
  }
  if (d.siweDomain) add("SIWE domain", d.siweDomain);
  root.append(dl);
  if (d.siweMessage) root.append(h("h3", {}, "Message to sign (exact)"), h("pre", {}, d.siweMessage));

  // ERC-7730 clear-signing view, derived from calldata only.
  const contract = d.contract ?? view.tx?.to;
  const data = d.data ?? view.tx?.data;
  if (contract && data) {
    const r = renderCalldata(d.chainId, contract, data);
    if (r) {
      root.append(h("h3", {}, "Clear signing (ERC-7730)"), h("div", { class: "banner ok" }, r.summary));
      const f = h("dl");
      for (const x of r.fields) f.append(...row(x.label, h("span", { class: "mono" }, x.value)));
      root.append(f);
      if (r.recipient && d.toChecksum && r.recipient.toLowerCase() !== d.toChecksum.toLowerCase()) {
        root.append(h("div", { class: "banner err" }, `MISMATCH: calldata pays ${r.recipient} but the summary shows ${d.toChecksum}. Do not approve.`));
      }
    } else {
      root.append(h("div", { class: "muted" }, "No ERC-7730 descriptor matched this calldata; showing raw data only."));
    }
    if (d.descriptor) root.append(h("div", { class: "muted" }, `Descriptor intent: ${d.descriptor}`));
    root.append(h("details", {}, h("summary", {}, "Contract & raw calldata"),
      h("div", { class: "mono" }, `to: ${contract}`), h("pre", {}, data)));
  }

  // V-043: how this payment reached the network while it was prepared
  if (view.network?.tor) root.append(h("div", { class: "muted" }, `Prepared through Tor: the Sepolia network provider saw a Tor address${view.network.exitIp ? ` (${view.network.exitIp})` : ""}, not your IP address. Your wallet sends the signed transaction through its own provider.`));
  root.append(h("div", { class: "cols" },
    h("div", {}, h("h3", {}, "What becomes public"), h("ul", {}, view.publicFootprint.map((x) => h("li", {}, x)))),
    h("div", {}, h("h3", {}, view.document ? "Intent built from the document (+ what the assistant added; not trusted)" : "What the model proposed (not trusted)"), h("pre", {}, JSON.stringify(view.modelProposed, null, 2)))));

  // Confirm + actions
  const status = h("div", { class: "muted" });
  const typedIn = h("input", { type: "text", autocomplete: "off", spellcheck: false, placeholder: view.confirm.hint || "type to confirm", size: 24 }) as HTMLInputElement;
  // V-018 "amount+last4" / "amount+segment": a second input for the amount (document-origin payments)
  const combined = view.confirm.type === "amount+last4" || view.confirm.type === "amount+segment";
  const amountIn = h("input", { type: "text", autocomplete: "off", spellcheck: false, inputMode: "decimal", placeholder: "amount", size: 16 }) as HTMLInputElement;
  const addrType = combined ? view.confirm.type.slice("amount+".length) : view.confirm.type;
  const approveBtn = h("button", { class: "primary" }, "Approve") as HTMLButtonElement;
  const rejectBtn = h("button", {}, "Reject") as HTMLButtonElement;
  // V-052: for a payment whose outcome is unknown (the message stays on the card): the user checked and nothing was sent
  const notSentBtn = h("button", {}, "It was not sent") as HTMLButtonElement;
  // V-033: automatic payments proposed with a grant. Their terms are bound into this approval; approving needs the tick (unticked by default).
  const schedBox = view.kind === "grant" && view.schedule
    ? h("input", { type: "checkbox", id: `sched-${view.approvalId}` }) as HTMLInputElement : null;
  const confirmBox = view.confirm.type === "none" ? null
    : h("div", {},
        combined ? h("div", {}, h("label", {}, "Type the amount to confirm: ", amountIn)) : null,
        h("label", {}, addrType === "amount" ? "Type the amount to confirm: "
      : addrType === "segment" ? `Type characters ${(view.confirm.start ?? 0) + 1} to ${(view.confirm.start ?? 0) + (view.confirm.length ?? 0)} of the recipient address (the 40 hex digits after 0x, first digit = 1): `
      : "Type the last 4 characters of the recipient address: ", typedIn),
        h("div", { class: "muted" }, view.confirm.hint));

  // Mode B (a grant) only with MetaMask that confirms ERC-7715 support (grant.ts modeBSupport). Otherwise the Approve button is hidden
  // and the user is told to approve each payment instead. flow.ts checks again on click; the orchestrator's grant-terms check is last.
  let modeB: { state: "n/a" | "checking" | "ok" } | { state: "no"; reason: string; retry: boolean } = { state: view.kind === "grant" ? "checking" : "n/a" };
  const modeBNote = h("div", { class: "banner" });
  const modeBRetry = h("button", {}, "Connect and check again") as HTMLButtonElement;
  const checkModeB = async (connect = false) => {
    if (view.kind !== "grant") return;
    modeB = { state: "checking" }; update();
    await whenWalletsReady();
    const eth = getEthereum();
    if (!eth) { modeB = { state: "no", reason: "Choose your wallet at the top of this window first.", retry: false }; update(); return; }
    if (connect) await connectAccount(eth).catch(() => undefined);
    const r = await modeBSupport(selectedWallet()?.info.rdns, eth, d.chainId, grantPermissionTypes(view.typedData));
    modeB = r.ok ? { state: "ok" } : { state: "no", reason: r.reason, retry: !!r.retry };
    update();
  };
  modeBRetry.addEventListener("click", () => void checkModeB(true));
  const update = () => {
    const left = secondsLeft(view.expiry, Date.now());
    // the expiry only limits APPROVING: a payment already handed to the wallet is followed until the app sees what happened to it
    cd.textContent = left <= 0 && busy.has(view.approvalId) ? "Approval time is over, but this payment is already in your wallet: confirm or reject it there." : `Expires in ${fmtCountdown(left)}`;
    const fin = done.get(view.approvalId);
    const modeBOk = modeB.state === "n/a" || modeB.state === "ok";
    approveBtn.style.display = modeB.state === "no" ? "none" : "";
    modeBNote.style.display = modeBOk ? "none" : "";
    modeBNote.textContent = modeB.state === "no" ? modeB.reason : "Checking whether your wallet supports ongoing permissions…";
    modeBRetry.style.display = modeB.state === "no" && modeB.retry ? "" : "none";
    const ok = modeBOk && left > 0 && !busy.has(view.approvalId) && !fin && confirmMatches(view.confirm, typedIn.value, d, amountIn.value) && (!schedBox || schedBox.checked);
    approveBtn.disabled = !ok;
    rejectBtn.disabled = busy.has(view.approvalId) || !!fin;
    notSentBtn.style.display = view.kind === "tx" && !fin && notes.has(view.approvalId) ? "" : "none";
    notSentBtn.disabled = busy.has(view.approvalId);
    if (left <= 0 && !fin && !busy.has(view.approvalId) && !notes.has(view.approvalId)) status.textContent = "Expired: this approval can no longer be approved.";
    const note = notes.get(view.approvalId);
    if (fin) { status.textContent = fin.text; status.className = fin.ok ? "banner ok" : "banner err"; }
    else if (note && !busy.has(view.approvalId)) { status.textContent = note; status.className = "banner err"; }
  };
  typedIn.addEventListener("input", update);
  amountIn.addEventListener("input", update);
  approveBtn.addEventListener("click", async () => {
    busy.add(view.approvalId); update();
    const res = await runApproval(view, view.confirm.type === "none" ? undefined : typedIn.value,
      { api, eth: getEthereum(), walletName: walletName(), walletRdns: selectedWallet()?.info.rdns ?? null },
      (s) => { status.textContent = s; }, { ...(schedBox ? { acceptSchedule: schedBox.checked } : {}), ...(combined ? { typedAmount: amountIn.value } : {}) });
    busy.delete(view.approvalId);
    done.set(view.approvalId, res.ok ? { ok: true, text: res.detail } : { ok: false, text: res.reason });
    // "maybe" sent: the message stays and the buttons stay usable (the orchestrator refuses what is unsafe); "sent": final, the message stays
    if (!res.ok && res.keep === "maybe") { done.delete(view.approvalId); notes.set(view.approvalId, res.reason); }
    else { notes.delete(view.approvalId); if (!res.ok && !res.keep) setTimeout(() => done.delete(view.approvalId), 15000); }
    update();
  });
  rejectBtn.addEventListener("click", async () => {
    busy.add(view.approvalId); update();
    try {
      const r = await api.reject(view.approvalId);
      if (r.ok) { notes.delete(view.approvalId); done.set(view.approvalId, { ok: false, text: "Rejected" }); }
      else notes.set(view.approvalId, `Not rejected: ${r.reason ?? "it was already signed or sent"}.`);
    }
    catch (e) { status.textContent = `Reject failed: ${(e as Error).message}`; }
    busy.delete(view.approvalId); update();
  });
  notSentBtn.addEventListener("click", async () => {
    const sure = typeof confirm !== "function" || confirm("Press OK only if your wallet's activity list AND your account on a block explorer show no payment for this card. Its amount then stops counting towards your daily cap. If it was sent after all, the app still counts it when it finds it.");
    if (!sure) return;
    busy.add(view.approvalId); update();
    try {
      const r = await api.reject(view.approvalId, false, true);
      if (r.ok) { notes.delete(view.approvalId); done.set(view.approvalId, { ok: false, text: "Cleared: you checked that nothing was sent. Its amount no longer counts towards your daily cap." }); }
      else notes.set(view.approvalId, `Not cleared: ${r.reason ?? "the app cannot free this payment"}.`);
    }
    catch (e) { status.textContent = `Failed: ${(e as Error).message}`; }
    busy.delete(view.approvalId); update();
  });
  if (view.kind === "grant" && view.agentGrant) {
    const g = d.grant;
    root.append(h("h3", {}, view.schedule ? "Ongoing permission with automatic payments (proposed by a connected agent)" : "Ongoing permission (proposed by a connected agent)"),
      h("div", { class: "banner err" }, view.agentGrant.summary),
      h("dl", {}, ...row("Pays only", `${d.toLabel ? d.toLabel + " " : ""}${d.toChecksum ?? "?"}`), ...row("At most", g ? `${g.periodAmount} every ${g.periodDays} day(s)` : "?"),
        ...row("Until", g?.expiryIso ?? "?"), ...row("Worst case", g?.worstCaseTotal ?? "?")));
  }
  if (schedBox && view.schedule) {
    const s = view.schedule;
    root.append(h("h3", {}, "Automatic payments"),
      h("dl", {}, ...row("Each payment", s.amount), ...row("Every", `${s.everyDays} day(s)`), ...row("First payment", `${s.firstAt} (or the next slot, if you grant it later)`),
        ...row("Payments", `at most ${s.payments}`), ...row("Total", `at most ${s.total}`)),
      h("label", {}, schedBox, " Pay automatically: this app pays these amounts on this schedule WITHOUT asking me for each payment (each one is still checked against the permission, budgets, the daily cap and the onchain limits)."),
      h("div", { class: "muted" }, "Approving needs this tick; if you do not want automatic payments, reject. You can delete the schedule or revoke the permission any time."));
    schedBox.addEventListener("change", () => { approveBtn.textContent = schedBox.checked ? "Approve (pays automatically)" : "Approve"; update(); });
  }
  root.append(h("h3", {}, `Confirm (${view.verdict.kind}: ${view.verdict.reason})`));
  if (confirmBox) root.append(confirmBox);
  if (view.kind === "grant") root.append(modeBNote, modeBRetry);
  root.append(h("div", { class: "actions" }, approveBtn, rejectBtn, notSentBtn, status));
  update();
  void checkModeB();
  if (view.approvalId === focusId) root.style.outline = "2px solid var(--acc)";
  return { root, tick: update, walletChanged: () => void checkModeB() };
}

function showNotPaired() {
  clear(listEl);
  cards.clear();
  listEl.append(h("div", { class: "banner err", id: "not-paired" }, notPairedHelp("approval")));
}

async function refresh() {
  if (!token.get() && !(await token.askPeers())) { showNotPaired(); return; }
  try {
    const list = await api.pending();
    document.getElementById("not-paired")?.remove();
    const ids = new Set<string>(list.map((v) => v.approvalId));
    for (const [id, c] of cards) if (!ids.has(id) && !busy.has(id) && !done.has(id) && !notes.has(id)) { c.root.remove(); cards.delete(id); }
    for (const v of list) {
      if (!cards.has(v.approvalId)) {
        const c = buildCard(v);
        cards.set(v.approvalId, { ...c, view: v });
        listEl.prepend(c.root);
        if (v.approvalId === focusId) c.root.scrollIntoView();
      }
    }
    const empty = document.getElementById("empty");
    if (!cards.size && !empty) listEl.append(h("p", { id: "empty", class: "muted" }, "No pending approvals."));
    else if (cards.size && empty) empty.remove();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { token.reject(); showNotPaired(); return; }
    clear(listEl);
    cards.clear();
    listEl.append(h("div", { class: "banner err" }, `Cannot reach the orchestrator at ${api.base}: ${(e as Error).message}`));
  }
}
void refresh();
const schedulesEl = document.getElementById("schedules")!;
const refreshSchedules = () => { if (token.get()) void renderSchedules(schedulesEl, api); };
refreshSchedules();
setInterval(refreshSchedules, 15000);
setInterval(refresh, 2000);
setInterval(() => cards.forEach((c) => c.tick()), 1000);
