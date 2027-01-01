import "../styles/base.css";
import { demo, markDemo, pairAppWindow } from "../lib/demo.ts";
import { mountBraid } from "../lib/braid.ts";
import "./approval.css";
import { el } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { ensureWallets, modeBForView, mountWallet, walletDeps } from "../lib/wallet.ts";
import { connection } from "../lib/connection.ts";
import { ApiError, createApi, fragmentWithoutToken, getEthereum, onWalletChange, parseFragment, runApproval, TOKEN_HEADER, walletName, type ApprovalView } from "../lib/proto.ts";
import { buildCard, type Card } from "./card.ts";
import { mountAutopay } from "./autopay.ts";
import { saveCategory } from "../lib/category.ts";   // V-044
import { mountTheme } from "../lib/theme.ts";

// The approval-window token (V-014) comes from the launcher's #k=… link, or from a connected tab of this origin.
const paired = pairAppWindow();
const token = paired.token;
const api = createApi(undefined, undefined, () => token.get());
// The chat opens payments with window.open(…, "quayline-approval"): naming this tab lets the browser reuse it instead of a second window.
window.name = "quayline-approval";

document.getElementById("lock")!.append(icon("lock"));
mountTheme();
markDemo();
const traceReview = mountBraid();
document.getElementById("host")!.textContent = location.host;
const listEl = document.getElementById("list")!;
const autopayEl = document.getElementById("autopay")!;
listEl.addEventListener("click", event => {
  if (event.target instanceof Element && event.target.closest(".ap-head")) traceReview();
});
const updateAutopay = mountAutopay(autopayEl, api);
// Phone wallets by QR code, as in the first UI: MetaMask Mobile (V-053) always; other phone wallets over WalletConnect (V-055) only with a
// project id (the launcher passes QUAYLINE_WC_PROJECT_ID as VITE_QUAYLINE_WC_PROJECT_ID). A phone wallet must connect with the app's own account.
const wcProjectId = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_QUAYLINE_WC_PROJECT_ID ?? "").trim() || undefined;
void mountWallet(document.getElementById("wallet")!, { mobile: true, ...(wcProjectId ? { walletConnectProjectId: wcProjectId } : {}), expectedAccount: async () => (await api.policy()).owner });

const conn = connection("approval", token,
  async (t) => (await fetch(`${api.base}/api/approvals/pending`, { headers: { [TOKEN_HEADER]: t } })).status,
  () => { void refresh(); refreshAutopay(); });

// ---- the queue: what's waiting, newest first; one cheque open at a time unless you opened more
const queueHead = el("div", { class: "queue-head" });
const waitingEl = el("div", { class: "queue" });
const doneEl = el("div", { class: "queue done" });
listEl.append(queueHead, waitingEl, doneEl);

let focusId = paired.focus ?? "";
const cards = new Map<string, Card>();   // keyed by approvalId
onWalletChange(() => cards.forEach((c) => c.walletChanged?.()));   // a standing order is re-checked against the newly chosen wallet

function openOnly(id: string): void {
  for (const [cid, c] of cards) if (cid !== id && c.isOpen() && !c.isDirty() && !c.busy()) c.setOpen(false);
  const c = cards.get(id);
  if (c && !c.isDone()) { c.setOpen(true); c.root.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }); }
}

window.addEventListener("hashchange", () => {   // the chat re-targets this window with #<approvalId>, or the person pastes a new #k= link
  const f = parseFragment(location.hash);
  if (f.token) { if (!demo) token.set(f.token); history.replaceState(null, "", location.pathname + location.search + fragmentWithoutToken(f)); }
  if (f.focus) focusId = f.focus;
  void refresh().then(() => { if (focusId) openOnly(focusId); });
  window.focus();
});

const handlers = {
  async approve(view: ApprovalView, typed: string | undefined, opts: { acceptSchedule?: boolean; typedAmount?: string; category?: string }, progress: (s: string) => void) {
    if (demo) {
      try {
        const res = await fetch(`${api.base}/api/dev/approve`, {
          method: "POST",
          headers: { "content-type": "application/json", [TOKEN_HEADER]: token.get()! },
          body: JSON.stringify({ id: view.approvalId, typed, typedAmount: opts.typedAmount }),
        });
        if (!res.ok) return { ok: false, text: "The demo did not accept this confirmation." };
        setTimeout(() => { settle(view.approvalId); refreshAutopay(); }, 1200);
        return { ok: true, text: "Signed. Simulated in the local demo." };
      } catch { return { ok: false, text: "Could not reach the demo service." }; }
    }
    // V-044: the category the person kept goes first, so it is attached before the payment can be recorded; if it cannot be saved the payment still goes ahead, without one
    const { category, ...flow } = opts;
    if (category !== undefined) await saveCategory(() => token.get(), view.approvalId, category).catch(() => progress("The category could not be saved; the payment goes ahead without one."));
    // walletName words the messages; walletRdns lets the Mode B gate see that the chosen wallet is MetaMask
    await ensureWallets();   // a click during discovery waits for it, so it signs with the picked wallet, not with nothing
    const r = await runApproval(view, typed, { api, eth: getEthereum(), ...walletDeps() }, progress, flow);
    if (r.ok) setTimeout(() => { settle(view.approvalId); refreshAutopay(); }, 1200);
    return r.ok ? { ok: true, text: `Signed. ${r.detail}` } : { ok: false, text: plain(r.reason) };
  },
  /** Standing orders (Mode B) only with MetaMask that confirms ERC-7715 support: asked before the sign button is shown. */
  modeB: (view: ApprovalView) => demo ? Promise.resolve({ ok: true as const }) : modeBForView(view),
  walletName: () => demo ? "Demo wallet" : walletName(),
  async reject(view: ApprovalView) {
    try {
      const r = await api.reject(view.approvalId);
      if (r.ok) setTimeout(() => settle(view.approvalId), 600);
      return r.ok ? { ok: true, text: "Voided. Nothing was signed." } : { ok: false, text: "It can't be voided any more: it was already signed." };
    }
    catch (e) { return { ok: false, text: `Void failed: ${(e as Error).message}` }; }
  },
};

/** The protocol layer's reasons are written for developers; say the two common ones for a person, naming the chosen wallet. */
function plain(reason: string, name: string = walletName()): string {
  const short = (a: string) => `${a.slice(0, 6)}\u2026${a.slice(-4)}`;
  const m = reason.match(/connected account (0x[0-9a-fA-F]{40}) differs from the intent's account (0x[0-9a-fA-F]{40})/);
  if (m) return `${name} is on ${short(m[1]!)}, but this cheque pays from ${short(m[2]!)}. Select ${short(m[2]!)} in ${name} and sign again, or change the app's account on the chat window's Account page.`;
  const c = reason.match(/wallet is on chain (\d+), need (\d+)/);
  if (c) return `${name} is on another network (chain ${c[1]}). Switch it to Sepolia${c[2] === "11155111" ? " (your local fork network in a demo)" : ""} and sign again.`;
  return reason;
}

/** A cheque was signed or voided: file it under "done" and open the next one. */
function settle(id: string): void {
  const c = cards.get(id);
  if (c?.isDone()) doneEl.prepend(c.root);
  openNext();
}

/** After one is signed or voided, open the next one waiting (if none is open already). */
function openNext(): void {
  const live = inOrder().filter((c) => !c.isDone());
  if (!live.some((c) => c.isOpen())) live[0]?.setOpen(true);
  drawHead();
}
/** The waiting cards in the order they are shown (newest first). */
const inOrder = (): Card[] => [...waitingEl.children].map((n) => cards.get(n.id.slice(2))).filter((c): c is Card => !!c);

function drawHead(): void {
  const waiting = [...cards.values()].filter((c) => !c.isDone()).length;
  const done = cards.size - waiting;
  if (!waiting) {
    queueHead.replaceChildren(el("div", { class: "empty" },
      el("div", { class: "empty-mark" }, icon("check")),
      el("h1", { class: "display" }, "You’re all caught up"),
      el("p", null, "Requests you prepare in the assistant will appear here when they’re ready to review.")));
  } else {
    queueHead.replaceChildren(el("div", { class: "queue-title" },
      el("h1", { class: "display" }, "Review requests"),
      el("p", { class: "muted" }, `${waiting} awaiting review. Check each request before you sign or void it.`)));
  }
  doneEl.hidden = done === 0;
  doneEl.setAttribute("data-label", "Done in this session");
  document.title = waiting ? `(${waiting}) Approval window · Quayline` : "Approval window · Quayline";
}

let inflight: Promise<void> | null = null;
function refresh(): Promise<void> {
  inflight ??= load().finally(() => { inflight = null; });
  return inflight;
}
async function load(): Promise<void> {
  if (!token.get() && !(await conn.check())) return;
  let list: ApprovalView[];
  try { list = await api.pending(); }
  catch (e) {
    conn.fail(e instanceof ApiError && e.status === 401 ? 401 : "offline");
    return;
  }
  conn.gate.hide();
  const ids = new Set<string>(list.map((v) => v.approvalId));
  for (const [id, c] of cards) {
    if (ids.has(id)) continue;
    if (c.isDone()) { if (c.root.parentElement !== doneEl) doneEl.prepend(c.root); continue; }
    if (!c.busy()) { c.root.remove(); cards.delete(id); }   // expired, or handled elsewhere
  }
  for (const v of list) {
    if (cards.has(v.approvalId)) continue;
    const c = buildCard(v, handlers);
    cards.set(v.approvalId, c);
    waitingEl.prepend(c.root);
    if (v.approvalId === focusId) openOnly(v.approvalId);
  }
  // nothing open yet: open the newest (top) one
  if (![...cards.values()].some((x) => x.isOpen())) {
    inOrder().find((c) => !c.isDone())?.setOpen(true);
  }
  for (const c of cards.values()) if (c.isDone() && c.root.parentElement !== doneEl) doneEl.prepend(c.root);
  drawHead();
}

drawHead();
void conn.check();
setInterval(() => { if (conn.gate.state === null) void refresh(); }, 2000);
setInterval(() => cards.forEach((c) => c.tick()), 1000);
function refreshAutopay() { if (token.get() && conn.gate.state === null) void updateAutopay(); }
setInterval(refreshAutopay, 15000);
