import "../styles/base.css";
import { demo, markDemo, pairAppWindow } from "../lib/demo.ts";
import "./chat.css";
import { el, clear, uid } from "../lib/dom.ts";
import { budgetsApi, meter, type ExpenseProposal } from "../lib/budgets.ts";
import { icon } from "../lib/icons.ts";
import { cheque, label } from "../lib/cheque.ts";
import { splitAmount } from "../lib/words.ts";
import { APPROVAL_ORIGIN, ORCH, TOKEN_HEADER, createApi, type ChatAttachment, type ChatResponse, type VerdictKind } from "../lib/proto.ts";
import { connection } from "../lib/connection.ts";
import { trackCheque } from "./tracker.ts";
import { mountLedger, showLimits } from "./ledger.ts";
import { Steps, type TraceStep } from "./steps.ts";
import { modelIO, type ModelCall } from "./modelio.ts";
import { renderContacts } from "./pages/contacts.ts";
import { renderLimits } from "./pages/limits.ts";
import { renderPrivacy } from "./pages/privacy.ts";
import { renderHistory } from "./pages/history.ts";
import { renderAccount } from "./pages/account.ts";
import { accountApi } from "../lib/account.ts";
import { short } from "../lib/ui.ts";
import { nftImportCard, nftImportForm, type NftImportResponse } from "./nft.ts";
import { swapHeadline } from "../approval/swap.ts";
import { historyApi } from "../lib/history.ts";
import { mountDropdown } from "../lib/dropdown.ts";
import { mountTheme } from "../lib/theme.ts";
import { mountWalletSummary } from "./walletSummary.ts";
import { balanceCard, capabilitiesCard, messageCard, questionKind } from "./messageCards.ts";

// The chat-window token (V-014). It is NOT the approval window's: this origin can never sign anything.
const { token } = pairAppWindow();
const noticeEl = document.getElementById("notice")!;
const notice = (text: string | null) => noticeEl.replaceChildren(text ? el("div", { class: "topbar-note" }, icon("alert"), el("span", { class: "grow" }, text),
  el("button", { type: "button", class: "quiet icon sm", "aria-label": "Dismiss", onclick: () => notice(null) }, icon("x"))) : "");

mountTheme();
markDemo();
const conn = connection("chat", token,
  async (t) => (await fetch(`${ORCH}/api/policy`, { headers: { [TOKEN_HEADER]: t } })).status,
  () => { void refreshPolicy(); });
const api = createApi(undefined, async (...a) => {
  let r: Response;
  try { r = await fetch(...a); } catch (e) { conn.fail("offline"); throw e; }
  if (r.status === 401) conn.fail(401);
  return r;
}, () => token.get());
void conn.check();

const budgets = budgetsApi(() => token.get());
const pane = document.getElementById("pane")!;
const ledger = mountLedger(document.getElementById("ledger")!, api.base, () => token.get());
// ---- the account chip: which account pays, on which network; opens the Account page
const accounts = accountApi(() => token.get());
const accChip = document.getElementById("account") as HTMLButtonElement;
const approvalLink = document.getElementById("open-approvals")!;
function showApprovals() {
  if (openApproval()) notice(null);
  else notice("Your browser blocked the approval window. Allow pop-ups for this page, then try again.");
}
approvalLink.append(icon("lock"), el("span", null, "Approval window"), icon("open"));
approvalLink.addEventListener("click", showApprovals);
accChip.append(icon("wallet"), el("span", null, "Account"));
accChip.addEventListener("click", () => show("Account"));
const walletSummary = mountWalletSummary(document.getElementById("wallet-summary")!, {
  account: () => show("Account"), approvals: showApprovals, refresh: () => refreshAccount(),
});
let accountRequest = 0;
const refreshAccount = async () => {
  const request = ++accountRequest;
  try {
    const account = await accounts.get();
    if (request !== accountRequest) return;
    accChip.replaceChildren(el("span", { class: "account-avatar" }, icon("wallet")),
      el("span", { class: "mono" }, short(account.account)), icon("chevron"));
    accChip.title = `${account.ownerGenerated ? "Demo account. " : ""}Pays from ${account.account}`;
    walletSummary.update(account);
  } catch {
    if (request === accountRequest) walletSummary.failed();
  }
};
window.addEventListener("focus", () => void refreshAccount());
const refreshPolicy = () => { void refreshAccount(); return api.policy().then((p) => { showLimits(ledger.limits, p, () => show("Limits")); }).catch(() => {}); };
void refreshPolicy();

// ---- service health: one line in the header, the per-service list on click
const healthEl = document.getElementById("health")!;
const healthBtn = el("button", { type: "button", "aria-expanded": "false", "aria-controls": "health-pop" });
const healthPop = el("div", { class: "dropdown-panel health-pop", id: "health-pop", role: "group", "aria-label": "Service status", hidden: true });
healthEl.append(healthBtn, healthPop);
mountDropdown(healthBtn, healthPop, "below", "end");
const SERVICE: Record<string, string> = { kernel: "Policy kernel", simulator: "Simulator", model: "Local model", vault: "Encrypted vault", sessionDaemon: "Standing-order signer" };
async function refreshHealth() {
  try {
    const r = await fetch(`${api.base}/api/health`).then((x) => x.json()) as Record<string, unknown>;
    const parts = Object.entries(r).filter(([, v]) => typeof v === "boolean") as [string, boolean][];
    const down = parts.filter(([, ok]) => !ok).length;
    healthBtn.replaceChildren(el("span", { class: `dot${down ? " bad" : ""}` }), el("span", null, down ? `${down} check${down > 1 ? "s" : ""} down` : "Services online"));
    const cloud = r.cloud as { provider: string; model: string } | null | undefined;
    healthPop.replaceChildren(...parts.map(([k, ok]) => el("div", { class: "hrow" }, el("span", { class: `dot${ok ? "" : " bad"}` }), SERVICE[k] ?? k, el("span", { class: "muted" }, ok ? "Running" : "Down"))),
      cloud ? el("div", { class: "hrow" }, el("span", { class: "dot" }), "Cloud model", el("span", { class: "muted" }, cloud.model)) : "");
  } catch {
    healthBtn.replaceChildren(el("span", { class: "dot bad" }), el("span", null, "Wallet service unreachable"));
    healthPop.replaceChildren(el("div", { class: "hrow" }, `Nothing answers at ${api.base}. Start the stack, then reload.`));
  }
}
void refreshHealth(); setInterval(refreshHealth, 10000);

// ---- the conversation (kept across tab switches)
const logInner = el("div", { class: "log-inner", role: "log", "aria-live": "polite" });
const log = el("div", { class: "log" }, logInner);
const input = el("textarea", { id: "chat-input", rows: 1, placeholder: "Message your wallet assistant…", autocomplete: "off", spellcheck: true }) as HTMLTextAreaElement;
const grow = () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 180)}px`; };
const draftHelp = el("span", { id: "draft-help", class: "draft-help", hidden: true });
function clearDraftHelp() {
  draftHelp.hidden = true;
  input.removeAttribute("aria-describedby");
}
input.addEventListener("input", () => {
  grow();
  if (!/^(send|swap)\b/i.test(input.value)) clearDraftHelp();
});
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
function fill(text: string, hint?: string) {
  if (input.disabled) return;
  if (input.value.trim() && input.value.trim() !== text.trim() && !window.confirm("Replace your unsent message with this prompt?")) {
    input.focus();
    return;
  }
  clearDraftHelp();
  if (hint) {
    draftHelp.textContent = hint;
    draftHelp.hidden = false;
    input.setAttribute("aria-describedby", draftHelp.id);
  }
  input.value = text;
  grow();
  input.focus();
  input.setSelectionRange(text.length, text.length);
}
const QUICK_ACTIONS: { icon: Parameters<typeof icon>[0]; title: string; detail: string; run: () => void }[] = [
  { icon: "send", title: "Send", detail: "Prepare a payment", run: () => fill("Send ", "Include the amount, token, and recipient.") },
  { icon: "receive", title: "Receive", detail: "Get your address", run: () => void walletSummary.openReceive() },
  { icon: "swap", title: "Swap", detail: "Exchange tokens", run: () => fill("Swap ", "Include the amount and both tokens.") },
  { icon: "scan", title: "Scan", detail: "Read an invoice or QR", run: () => void startPhoto() },
];
const EXAMPLES = [
  ["Check my balance", "What is my balance?"],
  ["Pay a contact", "Send Alice 5 USDC for dinner"],
  ["Set up a standing order", "Pay Alice up to 20 USDC a week for a month"],
  ["Log an expense", "Add 12 USDC to dinners"],
] as const;
const welcome = el("div", { class: "welcome" },
  el("div", { class: "assistant-intro" },
    el("h1", { id: "assistant-title" }, "What would you like to do?"),
    el("p", null, "Start with a task or type a request. Review the recipient and amount in the approval window before signing.")),
  el("section", { class: "quick-section", "aria-labelledby": "quick-title" },
    el("h2", { id: "quick-title", class: "sr-only" }, "Quick actions"),
    el("div", { class: "quick-grid" }, ...QUICK_ACTIONS.map((action) =>
      el("button", { type: "button", class: `quick-action quick-${action.icon}`, onclick: action.run },
        el("span", { class: "quick-icon" }, icon(action.icon)),
        el("strong", null, action.title), el("span", { class: "quick-detail" }, action.detail))))),
  el("section", { class: "suggest-section", "aria-labelledby": "suggest-title" },
    el("h2", { id: "suggest-title" }, "Start with an example"),
    el("div", { class: "suggestions" }, ...EXAMPLES.map(([title, prompt]) =>
      el("button", { type: "button", class: "suggestion", onclick: () => fill(prompt) }, title, icon("arrow"))))));
logInner.append(welcome);
let dayShown = false;

const file = el("input", { type: "file", accept: ".pdf,.html,.htm,.txt,.md,text/*,application/pdf", hidden: true }) as HTMLInputElement;
const fileName = el("span");
const fileChip = el("span", { class: "file-chip", hidden: true }, fileName,
  el("button", { type: "button", "aria-label": "Remove attachment", onclick: () => { file.value = ""; syncFile(); } }, icon("x")));
const syncFile = () => { const f = file.files?.[0]; fileName.textContent = f?.name ?? ""; fileChip.hidden = !f; };
file.addEventListener("change", syncFile);
const sendBtn = el("button", { type: "submit", class: "send", "aria-label": "Send message", title: "Send message (Enter)" }, icon("send")) as HTMLButtonElement;
// the + menu: three things that are not a sentence
const menu = el("div", { id: "assistant-tools", class: "dropdown-panel plus-menu", role: "menu", "aria-label": "Assistant tools", hidden: true });
const plus = el("button", { type: "button", class: "quiet icon plus", "aria-label": "More: attach, scan, NFT", "aria-haspopup": "menu", "aria-controls": menu.id, "aria-expanded": "false" }, icon("plus")) as HTMLButtonElement;
const closeMenu = mountDropdown(plus, menu, "above", "start");
const item = (ic: Parameters<typeof icon>[0], title: string, sub: string, run: () => void) => {
  const b = el("button", { type: "button", role: "menuitem", tabIndex: -1, class: "dropdown-item menu-item" }, el("span", { class: "dropdown-icon" }, icon(ic)), el("span", { class: "ex-text" }, el("strong", null, title), el("span", null, sub)));
  b.addEventListener("click", () => { closeMenu(true); run(); });
  return b;
};
menu.append(
  item("clip", "Attach a document", "PDF, web page or text. Only the isolated reader sees it.", () => file.click()),
  // V-025: pay an invoice photo or QR code. The image never loads here: it goes to the document page (its own origin).
  item("scan", "Pay an invoice photo or QR code", "Read on this computer. No model sees the image.", () => void startPhoto()),
  // V-046: add an NFT you own to your wallet (an ownership check on chain, then a button you press)
  item("gem", "Add an NFT to your wallet", "Checks on chain that you own it first.", () => bot(messageCard("collectible", nftImportForm(api.base, () => token.get(), (r) => bot(...reply(r)))))));
const form = el("form", { class: "composer-wrap" },
  el("div", { class: "composer" },
    el("div", { class: "plus-wrap" }, plus, menu),
    file, el("label", { for: "chat-input", class: "sr-only" }, "Message"),
    el("div", { class: "composer-mid" }, fileChip, input), sendBtn),
  el("div", { class: "composer-note" }, draftHelp, el("span", { class: "composer-keys" }, el("span", { class: "kbd" }, "Enter"), " to send, ", el("span", { class: "kbd" }, "Shift"), " + ", el("span", { class: "kbd" }, "Enter"), " for a new line"),
    el("span", null, icon("lock"), "Only the approval window can sign")));
const chatView = el("div", { class: "chat", "aria-label": "Wallet assistant" }, log, form);

function add(node: HTMLElement): HTMLElement {
  welcome.remove();
  if (!dayShown) { logInner.append(el("div", { class: "day" }, `Today, ${new Date().toLocaleDateString(undefined, { day: "numeric", month: "long" })}`)); dayShown = true; }
  logInner.append(node); log.scrollTop = log.scrollHeight;
  return node;
}
const clock = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const you = (text: string, att?: string) => add(el("div", { class: "msg you-row" },
  el("div", { class: "you" }, text, att ? el("div", { class: "att" }, icon("clip"), att) : null), el("div", { class: "msg-meta" }, clock())));
const bot = (...kids: (Node | null)[]) => {
  const body = el("div", { class: "bot" }, ...kids);
  add(el("div", { class: "msg bot-row" }, el("span", { class: "avatar", "aria-hidden": "true" }, icon("shield")),
    el("div", { class: "bot-col" }, el("div", { class: "msg-meta" }, el("strong", null, "Quayline"), clock()), body)));
  return body;
};

function openApproval(id?: string): boolean {
  return !!window.open(`${APPROVAL_ORIGIN}/${id ? `#${id}` : ""}`, "quayline-approval", "popup,width=660,height=900");
}

const VERDICT: Record<VerdictKind, [Parameters<typeof label>[0], string]> = {
  ALLOW: ["ok", "Within your limits"], CONFIRM: ["check", "Waiting for your signature"], CLARIFY: ["query", "Question"], DENY: ["stop", "Refused by your limits"],
};

/** The reply: a label, the words, and for a payment the cheque it wrote. */
function reply(r: ChatResponse): HTMLElement[] {
  const v = r.verdict;
  const verdictLabel = r.presentation?.kind === "payload"
    ? v?.kind === "DENY" ? label("stop", "Would be blocked") : label("ok", "Read-only explanation")
    : r.status === "explained" && v?.kind === "ALLOW" ? label("", "No signature needed")
    : v ? label(...VERDICT[v.kind]) : null;
  const head = verdictLabel ? el("div", { class: "head", title: v?.rule }, verdictLabel) : null;
  switch (r.status) {
    case "clarify":
      return [messageCard(questionKind(v?.rule), r.message && r.question && r.message !== r.question ? el("p", null, r.message) : null,
        el("p", { class: "text" }, r.question ?? r.message), el("button", { type: "button", onclick: () => input.focus() }, icon("chat"), "Reply"))];
    case "pending_approval": {
      const a = r.approval;
      const d = a?.decoded;
      const nodes: HTMLElement[] = [head ?? el("div"), el("div", { class: "text" }, r.message)];
      if (a && d) {
        void refreshAccount();
        const isGrant = a.kind === "grant" && d.grant;
        const amt = isGrant ? splitAmount(d.grant!.periodAmount, d.token) : a.nft ? { figures: "", unit: "" } : { figures: d.amount ?? "", unit: d.token ?? "" };   // V-046: an NFT has no amount
        const sw = a.swap;
        // V-047: a swap has no payee; its tokens come back to the user's own account (never "Pay to: Unsaved address")
        if (sw) nodes.push(cheque({
          compact: true, payto: sw.step === "approve" ? `Swap, step ${sw.stepNo} of ${sw.steps}. Allow the Uniswap router to take` : "You swap",
          payee: swapHeadline(sw), stamp: label("check", "Awaiting signature"), amount: sw.amountIn, token: sw.tokenIn.symbol,
          bottom: [el("div", { class: "small", style: { color: "var(--ink-2)" } }, sw.step === "approve" ? "No tokens move in this step." : `At least ${sw.minOut} ${sw.tokenOut.symbol} back to your own account (testnet price).`)],
        }));
        else nodes.push(cheque({
          compact: true, payto: isGrant ? "Standing order. Pay to" : a.kind === "siwe" ? "Sign in to" : "Pay to",
          payee: a.kind === "siwe" ? d.siweDomain ?? "a website" : d.toLabel ?? (d.similarTo ? "Unknown address" : "Unsaved address"),
          stamp: label(d.similarTo ? "stop" : "check", d.similarTo ? `Not ${d.similarTo.label}` : "Awaiting signature"),
          amount: amt.figures || undefined, token: amt.unit, per: isGrant ? `every ${d.grant!.periodDays} days` : undefined,
          bottom: d.toChecksum ? [el("div", { class: "mono small", style: { color: "var(--ink-2)" } }, `${d.toChecksum.slice(0, 10)}…${d.toChecksum.slice(-8, -4)}`,
            el("span", { class: "address-tail" }, d.toChecksum.slice(-4)))] : [],
          tone: d.similarTo ? "stop" : undefined,
        }));
        const opened = openApproval(a.approvalId);
        const line = el("span", { class: "note-line" }, opened ? "Opened in the approval window. Signing happens only there." : "");
        if (!opened) notice("Your browser blocked the approval pop-up. Press \u201cOpen approval window\u201d on the cheque, or allow pop-ups for this page.");
        const btn = el("button", { type: "button", class: "sign", onclick: () => { if (openApproval(a.approvalId)) notice(null); } }, icon("open"), "Open approval window");
        const acts = el("div", { class: "acts" }, btn, line);
        nodes.push(acts);
        const card = nodes.find((n) => n.classList.contains("edge"))!;
        const headEl = nodes[0]!;
        trackCheque(api, a.approvalId, a.expiry, (st) => {
          card.dataset.state = st.state;
          const simulated = demo && st.state === "paid";
          const statusText = simulated ? "Simulated" : st.label;
          card.querySelector(".label")?.replaceWith(label(st.tone, statusText));
          if (st.state === "waiting") return;
          void refreshAccount();
          headEl.querySelector(".label")?.replaceWith(label(st.tone, st.state === "paid" && !simulated ? (a.kind === "tx" ? "Paid" : "Done") : statusText));
          btn.remove(); line.textContent = simulated ? "Approval simulated in the local demo." : st.detail; line.classList.add(st.state);
          if (st.state === "paid") notice(null);
        });
      }
      return [messageCard(a?.swap ? "swap" : a?.nft ? "nft" : a?.kind ?? "tx", ...nodes)];
    }
    case "denied":
      return [messageCard("denied", head, el("p", { class: "text" }, r.message),
        el("button", { type: "button", onclick: () => show("Limits") }, icon("sliders"), "Review your limits"))];
    case "secret_blocked":
    case "error":
      return [messageCard(r.status, el("p", { class: "text" }, r.message))];
    default: {
      const exp = (r as ChatResponse & { expense?: ExpenseProposal }).expense;
      const nft = (r as NftImportResponse).nftImport;
      const data = r.presentation;
      if (!data && v?.rule === "READ_ONLY") {
        const legacy = /^You have ([\d.]+) ETH and ([\d.]+) USDC on Sepolia\.$/.exec(r.message);
        if (legacy) return [balanceCard({ kind: "balance", scope: "Sepolia", assets: [
          { symbol: "ETH", amount: legacy[1]! }, { symbol: "USDC", amount: legacy[2]! }], recent: [] }, head)];
      }
      if (data?.kind === "balance") return [balanceCard(data, head)];
      if (data?.kind === "capabilities") return [capabilitiesCard(data.prompt, fill)];
      // Older demo servers return the original help copy and the user's exact prompt.
      const prefix = "I can send ETH or USDC to your contacts, check your balance and set up standing orders. You said: ";
      if (!data && r.message.startsWith(prefix)) return [capabilitiesCard(r.message.slice(prefix.length), fill)];
      return [messageCard(exp ? "expense" : nft ? "collectible" : data?.kind ?? "answer",
        head, el("p", { class: "text" }, r.message), exp ? expenseCard(exp) : null, nft ? nftImportCard(nft) : null)];
    }
  }
}

/** V-042 "add 0.5 ETH to chocolate": you pick the category (the local model's guess is only pre-selected) and save it. Nothing is sent. */
function expenseCard(x: ExpenseProposal): HTMLElement {
  const id = uid("expcat");
  const sel = el("select", { id }, el("option", { value: "" }, "No budget")) as HTMLSelectElement;
  for (const c of x.categories) sel.append(el("option", { value: c, selected: c === x.suggested }, c));
  const effect = el("div", { class: "budget-use" });
  const draw = () => {
    effect.replaceChildren();
    for (const b of x.budgets.filter((b) => b.category === sel.value)) {
      const after = (Number(b.used) + Number(x.amount)).toString();
      effect.append(meter(b.used, after, b.limit, b.hard),
        el("span", { class: "small muted" }, `${b.label ?? b.category}: ${b.used} → ${after} of ${b.limit} ${x.token}${b.active ? "" : " (not running now)"}`));
    }
  };
  sel.addEventListener("change", draw); draw();
  const save = el("button", { type: "button", class: "sign" }, "Save expense") as HTMLButtonElement;
  const line = el("span", { class: "note-line", role: "status" });
  save.addEventListener("click", async () => {
    save.disabled = true; sel.disabled = true;
    try {
      await budgets.saveExpense({ day: x.day, token: x.token, amount: x.amount, category: sel.value || "uncategorised", note: x.note });
      line.textContent = sel.value ? `Saved under ${sel.value}.` : "Saved, not in any budget.";
      save.remove();
    } catch (e) { line.textContent = `Not saved: ${(e as Error).message}`; save.disabled = false; sel.disabled = false; }
  });
  return el("div", { class: "expense panel" },
    el("div", { class: "row", style: { justifyContent: "space-between" } }, el("span", { class: "display" }, `${x.amount} ${x.token}`), el("span", { class: "small muted" }, x.note ?? "Expense")),
    el("label", { class: "field", for: id }, el("span", null, x.suggested ? "Category (suggested, check it)" : "Category"), sel),
    effect,
    el("div", { class: "acts" }, save, line));
}

async function readAttachment(f: File): Promise<ChatAttachment> {
  const lower = f.name.toLowerCase();
  if (lower.endsWith(".pdf") || f.type === "application/pdf") {
    const bytes = new Uint8Array(await f.arrayBuffer());
    let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { kind: "pdf", name: f.name, content: btoa(bin) };
  }
  return { kind: lower.endsWith(".html") || lower.endsWith(".htm") ? "web" : "text", name: f.name, content: await f.text() };
}

// ---- live steps: one message in flight at a time (Send is disabled), so the next `turn start` belongs to it
const views = new Map<string, Steps>();
let waiting: Steps | null = null;
ledger.stream.addEventListener("step", ((m: MessageEvent) => {
  let s: TraceStep; try { s = JSON.parse(String(m.data)); } catch { return; }
  if (!s?.turnId) return;
  if (!views.has(s.turnId) && waiting && !waiting.turnId && s.step === "turn" && s.status === "start") { waiting.turnId = s.turnId; views.set(s.turnId, waiting); }
  views.get(s.turnId)?.add(s);
}) as EventListener);

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  const f = file.files?.[0];
  if (!text && !f) return;
  you(text, f?.name);
  input.value = ""; clearDraftHelp(); grow(); sendBtn.disabled = true; input.disabled = true;
  const steps = new Steps();
  waiting = steps;
  const now = el("span", null, "Reading your message");
  const secs = el("span", { class: "mono" }, "0 s");
  const t0 = Date.now();
  const tick = window.setInterval(() => {
    const elapsed = `${Math.floor((Date.now() - t0) / 1000)} s`;
    const next = steps.current();
    if (secs.textContent !== elapsed) secs.textContent = elapsed;
    if (next && next !== now.textContent) now.textContent = next;
  }, 250);
  const working = el("div", { class: "working" }, el("span", { class: "typing", "aria-hidden": "true" }, el("i"), el("i"), el("i")), now, secs,
    el("span", { class: "hint", style: { flexBasis: "100%" } }, "A local model on a laptop takes up to a minute."));
  const progressCard = messageCard("working", working);
  const b = bot(progressCard, steps.root);
  const result = (render: () => HTMLElement[], complete: () => void) => {
    const following = log.isConnected && log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const cards = render();
    progressCard.replaceWith(...cards);
    complete();
    if (!following) return;
    const first = cards[0];
    const top = first ? first.getBoundingClientRect().top - log.getBoundingClientRect().top + log.scrollTop : log.scrollHeight;
    log.scrollTop = Math.min(log.scrollHeight - log.clientHeight, Math.max(0, top - 12));
  };
  try {
    const atts = f ? [await readAttachment(f)] : undefined;
    file.value = ""; syncFile();
    const r = await api.chat(text, atts) as ChatResponse & { trace?: TraceStep[]; modelCalls?: ModelCall[] };
    result(() => reply(r), () => {
      if (r.trace?.length) steps.replace(r.trace); else steps.stop();
      const io = modelIO(r.modelCalls);
      if (io) b.append(io);
    });
  } catch (e) {
    result(() => [messageCard("error", el("p", { class: "text" }, `Something went wrong: ${(e as Error).message}`))], () => steps.stop());
  }
  window.clearInterval(tick);
  waiting = null;
  sendBtn.disabled = false; input.disabled = false; grow();
  if (document.activeElement === document.body) input.focus({ preventScroll: true });
});

// ---- an invoice photo or QR code (V-025): read on the document page, never in this window
async function startPhoto() {
  const note = el("div", { class: "note-line", role: "status" });
  const extra = el("div", { class: "form-row" });
  const payBtn = el("button", { type: "button", class: "sign" }, "Pay this document") as HTMLButtonElement;
  const b = messageCard("document");
  bot(b);
  let c: Awaited<ReturnType<typeof api.docCreate>>;
  try { c = await api.docCreate(); } catch (e) { b.append(el("div", { class: "note stop" }, `Couldn't start a scan: ${(e as Error).message}`)); return; }
  if (c.status !== "waiting") { b.append(el("div", { class: "note stop" }, c.code === "DOC_READER_UNAVAILABLE" ? "No document reader is running in this stack." : `Couldn't start a scan (${c.code}).`)); return; }
  const doc = c.document, url = c.intakeUrl;
  const open = () => window.open(url, "quayline-intake", "popup,width=660,height=840");
  b.append(el("div", { class: "text" }, "Add the photo or QR code on the document page. It's read on this computer and no model sees it. When the page shows what it read, come back and press Pay this document."),
    extra, el("div", { class: "acts" }, el("button", { type: "button", onclick: open }, icon("open"), "Open document page"), payBtn), note);
  open();
  let amountIn: HTMLInputElement | null = null, tokenSel: HTMLSelectElement | null = null;
  payBtn.addEventListener("click", async () => {
    payBtn.disabled = true; note.textContent = "";
    try {
      const s = await api.docStatus(doc);
      if (s.status === "waiting") { note.textContent = "No file yet. Add it on the document page first."; return; }
      if (s.status !== "ready") { note.textContent = s.status === "refused" ? `The reader refused this file (${s.code ?? "unreadable"}). Press the scan button to try another.` : `This scan is ${s.status}. Press the scan button to start a new one.`; return; }
      // the document lacks an amount or token: you type it here (the orchestrator refuses a different one)
      if (!s.found.amount && !amountIn) { amountIn = el("input", { id: "doc-amt", inputMode: "decimal", placeholder: "0.00", style: { width: "120px" } }) as HTMLInputElement; extra.append(el("label", { class: "field", for: "doc-amt" }, el("span", null, "Amount (the document has none)"), amountIn)); }
      if (!s.found.token && !tokenSel) { tokenSel = el("select", { id: "doc-tok" }, el("option", { value: "" }, "Choose"), el("option", { value: "ETH" }, "ETH"), el("option", { value: "USDC" }, "USDC")) as HTMLSelectElement; extra.append(el("label", { class: "field", for: "doc-tok" }, el("span", null, "Token"), tokenSel)); }
      const amount = amountIn?.value.trim() || undefined, tok = (tokenSel?.value || undefined) as "ETH" | "USDC" | undefined;
      if ((!s.found.amount && !amount) || (!s.found.token && !tok)) { note.textContent = "Fill in what the document doesn't say, then press Pay this document again."; return; }
      const r = await api.docPropose({ document: doc, ...(amount ? { amount } : {}), ...(tok ? { token: tok } : {}) });
      bot(...reply(r));
    } catch (e) { note.textContent = `Error: ${(e as Error).message}`; }
    finally { payBtn.disabled = false; }
  });
}

// ---- sections
const tabsEl = document.getElementById("tabs")!;
const sectionTitle = document.getElementById("section-title")!;
const page = async (fn: (root: HTMLElement) => Promise<void>) => {
  clear(pane);
  const inner = el("div", { class: "page-inner" });
  pane.append(el("div", { class: "page" }, inner));
  await fn(inner);
};
const TABS: Record<string, () => void | Promise<void>> = {
  Chat: () => { clear(pane); pane.append(chatView); },
  Contacts: () => page((r) => renderContacts(r, api)),
  Limits: () => page((r) => renderLimits(r, api, () => void refreshPolicy(), () => token.get())),
  History: () => page((r) => renderHistory(r, api, historyApi(() => token.get()))),
  "Privacy and data": () => page((r) => renderPrivacy(r, api, () => token.get())),
  Account: () => page((r) => renderAccount(r, () => token.get(), () => { void refreshPolicy(); })),
};
const IN_NAV = [
  ["Chat", "Assistant", "chat"],
  ["Account", "Wallet", "wallet"],
  ["History", "Activity", "clock"],
  ["Contacts", "Contacts", "people"],
  ["Limits", "Limits", "sliders"],
  ["Privacy and data", "Privacy", "shield"],
] as const;
function show(name: string) {
  for (const b of tabsEl.querySelectorAll("button")) {
    if (b.dataset.page === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  const label = IN_NAV.find(([page]) => page === name)?.[1] ?? name;
  sectionTitle.textContent = label;
  document.title = name === "Chat" ? "Quayline" : `${label} · Quayline`;
  if (name === "Account") accChip.setAttribute("aria-current", "page"); else accChip.removeAttribute("aria-current");
  void TABS[name]!();
}
for (const [name, label, symbol] of IN_NAV) {
  tabsEl.append(el("button", { type: "button", "data-page": name, onclick: () => show(name) }, icon(symbol), el("span", null, label)));
}
show("Chat");
