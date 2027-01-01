import "../common/base.css";
import "./chat.css";
import { APPROVAL_ORIGIN, createApi } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import { notPairedHelp, pairWindow } from "../common/pairing.ts";
import type { ChatAttachment, ChatResponse } from "../common/types.ts";
import { renderAudit } from "./audit.ts";
import { startConsole } from "./console.ts";
import { renderContacts } from "./contacts.ts";
import { renderSettings } from "./settings.ts";
import { modelCallsView, type ModelCall } from "./modelView.ts";
import { TraceView, type TraceStep } from "./trace.ts";

// The chat-window token (V-014) comes from the launcher's #k=… link (or a paired tab of this origin); every call sends it.
// It is NOT the approval window's token: this origin can never approve.
const { token } = pairWindow();
const notPaired = h("div", { class: "banner err", hidden: true }, notPairedHelp("chat"));
document.body.prepend(notPaired);
const api = createApi(undefined, async (...a) => {
  const r = await fetch(...a);
  if (r.status === 401) { token.reject(); notPaired.hidden = false; } else if (r.ok) notPaired.hidden = true;
  return r;
}, () => token.get());
if (!token.get()) void token.askPeers().then((t) => { if (!t) notPaired.hidden = false; });
const pane = document.getElementById("pane")!;
const tabs = document.getElementById("tabs")!;
const es = startConsole(api.base, document.getElementById("events")!, document.getElementById("evstate")!, () => token.get());

// ---- header: account + component health
const healthEl = document.getElementById("health")!;
const accountEl = document.getElementById("account")!;
async function refreshHealth() {
  try {
    const r = await fetch(`${api.base}/api/health`).then((x) => x.json()) as Record<string, unknown>;
    const cloud = r.cloud as { provider: string; model: string } | null | undefined;
    healthEl.replaceChildren(
      ...Object.entries(r).filter(([, ok]) => typeof ok === "boolean").map(([k, ok]) => h("span", { class: `dot ${ok ? "ok" : "bad"}`, title: `${k}: ${ok ? "up" : "DOWN"}` }, k)),
      ...(cloud ? [h("span", { class: "dot ok", title: `cloud model available (used only if chosen in Settings): ${cloud.provider} ${cloud.model}` }, "cloud")] : []));
  } catch { healthEl.replaceChildren(h("span", { class: "dot bad" }, "orchestrator unreachable")); }
}
void refreshHealth(); setInterval(refreshHealth, 10000);
api.policy().then((p) => { accountEl.textContent = p.owner ? `${p.owner.slice(0, 6)}…${p.owner.slice(-4)}` : ""; accountEl.title = p.owner ?? ""; }).catch(() => {});

// ---- chat view (persists across tab switches)
const log = h("div", { class: "log" });
const empty = h("div", { class: "empty" },
  h("h2", {}, "Ask or instruct"),
  h("p", { class: "muted" }, "Every message runs through the pipeline below it: secret filter → model → slots → provenance → kernel build → fork simulation → kernel check → approval. Expand any step to see its data."),
  h("div", { class: "examples" }, ...["send Alice 5 USDC for dinner", "send 0.01 ETH to Bob Kumar", "what is my balance?", "send some ETH to Alice", "send 900 USDC to Bob Kumar"]
    .map((t) => h("button", { class: "chip", onclick: () => { input.value = t; input.focus(); } }, t))));
log.append(empty);
const input = h("input", { type: "text", placeholder: "e.g. send 5 USDC to Alice", autocomplete: "off" }) as HTMLInputElement;
const file = h("input", { type: "file", accept: ".pdf,.html,.htm,.txt,.md,text/*,application/pdf", id: "att", hidden: true }) as HTMLInputElement;
const fileLabel = h("label", { for: "att", class: "attach", title: "Attach a document (goes only to the quarantined reader)" }, "📎");
const fileName = h("span", { class: "muted fname" });
file.addEventListener("change", () => { fileName.textContent = file.files?.[0]?.name ?? ""; });
const sendBtn = h("button", { class: "primary", type: "submit" }, "Send");
// V-025 (was agent-only, V-018): pay an invoice PHOTO or a QR code. The picture is never loaded here: it goes to the document page
// (its own origin), which reads it on this device; this window only learns which kinds of fields were found.
const photoBtn = h("button", { type: "button", class: "attach", title: "Pay an invoice photo or a QR code (read on this device, on the document page)", onclick: () => void startPhoto() }, "📷");
const form = h("form", { class: "send" }, fileLabel, file, photoBtn, input, fileName, sendBtn);
const chatView = h("div", { class: "chat" }, log, form);

function bubble(cls: string, ...kids: (Node | string | null)[]): HTMLElement {
  empty.remove();
  const m = h("div", { class: `msg ${cls}` }, ...kids);
  log.append(m); log.scrollTop = log.scrollHeight;
  return m;
}

async function readAttachment(f: File): Promise<ChatAttachment> {
  const lower = f.name.toLowerCase();
  if (lower.endsWith(".pdf") || f.type === "application/pdf") {
    const bytes = new Uint8Array(await f.arrayBuffer());
    let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { kind: "pdf", name: f.name, content: btoa(bin) };
  }
  const text = await f.text();
  return { kind: lower.endsWith(".html") || lower.endsWith(".htm") ? "web" : "text", name: f.name, content: text };
}

async function startPhoto() {
  const bot = bubble("bot");
  let c: Awaited<ReturnType<typeof api.docCreate>>;
  try { c = await api.docCreate(); } catch (e) { bot.className = "msg bot denied"; bot.append(h("div", {}, `Error: ${(e as Error).message}`)); return; }
  if (c.status !== "waiting") { bot.className = "msg bot denied"; bot.append(h("div", {}, c.code === "DOC_READER_UNAVAILABLE" ? "No document reader is running in this stack." : `Cannot start a scan (${c.code}).`)); return; }
  const doc = c.document;
  const open = () => window.open(c.status === "waiting" ? c.intakeUrl : "", "quayline-intake", "popup,width=640,height=820");
  const note = h("div", { class: "muted small" });
  const extra = h("div");
  const payBtn = h("button", { class: "primary", onclick: () => void pay() }, "Pay this document") as HTMLButtonElement;
  bot.append(
    h("div", {}, "1. Open the document page and add the invoice photo or QR code there. It is read on this device; no model sees it."),
    h("button", { onclick: open }, "Open document page"),
    h("div", {}, "2. When the page shows what it read, come back and press:"), extra, payBtn, note);
  open();
  let amountIn: HTMLInputElement | null = null, tokenSel: HTMLSelectElement | null = null;
  async function pay() {
    payBtn.disabled = true; note.textContent = "";
    try {
      const s = await api.docStatus(doc);
      if (s.status === "waiting") { note.textContent = "No file yet: add it on the document page first."; return; }
      if (s.status !== "ready") { note.textContent = s.status === "refused" ? `The reader refused this file (${s.code ?? "unreadable"}). Press 📷 to try another one.` : `This scan is ${s.status}. Press 📷 to start a new one.`; return; }
      // the document lacks an amount / token: the user types it here (never a different one: the orchestrator refuses that)
      if (!s.found.amount && !amountIn) { amountIn = h("input", { type: "text", placeholder: "amount", size: 10 }) as HTMLInputElement; extra.append(h("label", {}, "Amount (the document has none): ", amountIn)); }
      if (!s.found.token && !tokenSel) { tokenSel = h("select", {}, h("option", { value: "" }, "token…"), h("option", { value: "ETH" }, "ETH"), h("option", { value: "USDC" }, "USDC")) as HTMLSelectElement; extra.append(h("label", {}, " Token: ", tokenSel)); }
      const amount = amountIn?.value.trim() || undefined, token = (tokenSel?.value || undefined) as "ETH" | "USDC" | undefined;
      if ((!s.found.amount && !amount) || (!s.found.token && !token)) { note.textContent = "Fill in what the document does not state, then press Pay again."; return; }
      const r = await api.docPropose({ document: doc, ...(amount ? { amount } : {}), ...(token ? { token } : {}) });
      const out = bubble("bot");
      out.append(render(r, out));
    } catch (e) { note.textContent = `Error: ${(e as Error).message}`; }
    finally { payBtn.disabled = false; }
  }
}

function openApproval(id: string): boolean {
  return !!window.open(`${APPROVAL_ORIGIN}/#${id}`, "quayline-approval", "popup,width=560,height=880");
}

// ---- live trace routing: one turn in flight at a time (Send is disabled), so the next `turn start` belongs to it
const views = new Map<string, TraceView>();
let awaiting: TraceView | null = null;
es.addEventListener("step", ((m: MessageEvent) => {
  let s: TraceStep; try { s = JSON.parse(String(m.data)); } catch { return; }
  if (!s?.turnId) return;
  if (!views.has(s.turnId) && awaiting && !awaiting.turnId && s.step === "turn" && s.status === "start") { awaiting.turnId = s.turnId; views.set(s.turnId, awaiting); }
  views.get(s.turnId)?.add(s);
  log.scrollTop = log.scrollHeight;
}) as EventListener);

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text && !file.files?.length) return;
  bubble("user", text, file.files?.[0] ? h("div", { class: "att" }, `📎 ${file.files[0].name}`) : null);
  input.value = ""; sendBtn.disabled = true; input.disabled = true;
  const tv = new TraceView(true);
  awaiting = tv;
  const status = h("div", { class: "working" }, h("span", { class: "spin" }), "Working… (the local model takes about a minute on CPU)");
  const bot = bubble("bot pending", status, tv.root);
  try {
    const atts = file.files?.[0] ? [await readAttachment(file.files[0])] : undefined;
    file.value = ""; fileName.textContent = "";
    const r = await api.chat(text, atts) as ChatResponse & { trace?: TraceStep[]; timingsMs?: Record<string, number>; modelCalls?: ModelCall[] };
    if (r.trace?.length) tv.replace(r.trace); else tv.stop();
    status.replaceWith(render(r, bot));
    tv.root.after(modelCallsView(r.modelCalls));
  } catch (e) {
    tv.stop();
    bot.className = "msg bot denied";
    status.replaceWith(h("div", {}, `Error: ${(e as Error).message}`));
  }
  awaiting = null;
  sendBtn.disabled = false; input.disabled = false; input.focus();
});

function render(r: ChatResponse, bot: HTMLElement): HTMLElement {
  const v = r.verdict;
  const badge = v ? h("span", { class: `badge ${v.kind}` }, v.kind) : null;
  const rule = v ? h("span", { class: "muted mono rule" }, v.rule) : null;
  const head = h("div", { class: "head" }, badge, rule);
  switch (r.status) {
    case "clarify":
      bot.className = "msg bot q";
      return h("div", {}, head, h("div", {}, r.question ?? r.message));
    case "pending_approval": {
      bot.className = "msg bot ok";
      const id = r.approval?.approvalId;
      const btn = id ? h("button", { class: "primary", onclick: () => openApproval(id) }, "Open approval window") : null;
      const d = r.approval?.decoded;
      const facts = d ? h("dl", { class: "facts" },
        h("dt", {}, "To"), h("dd", {}, d.toLabel ? `${d.toLabel} ` : "", h("span", { class: "mono" }, d.toChecksum ?? ""), d.toProv ? h("span", { class: `badge ${d.toProv}` }, d.toProv) : null),
        h("dt", {}, "Amount"), h("dd", {}, `${d.amount ?? ""} ${d.token ?? ""}`),
        d.feeMaxEth ? h("dt", {}, "Max fee") : null, d.feeMaxEth ? h("dd", {}, `${Number(d.feeMaxEth).toFixed(6)} ETH`) : null) : null;
      if (id) openApproval(id);
      return h("div", {}, head, h("div", {}, r.message), facts,
        h("div", { class: "muted small" }, "Approving happens only in the separate approval window (a different origin); chat cannot approve."), btn);
    }
    case "denied": case "secret_blocked": case "error":
      bot.className = "msg bot denied";
      return h("div", {}, head, h("div", {}, r.message));
    default:
      bot.className = "msg bot";
      return h("div", {}, head, h("div", {}, r.message));
  }
}

// ---- tabs
const tabViews: Record<string, () => void | Promise<void>> = {
  Chat: () => { clear(pane); pane.append(chatView); input.focus(); },
  Contacts: async () => { clear(pane); const d = h("div", { class: "page" }); pane.append(d); await renderContacts(d, api); },
  Settings: async () => { clear(pane); const d = h("div", { class: "page" }); pane.append(d); await renderSettings(d, api); },
  "Audit log": async () => { clear(pane); const d = h("div", { class: "page" }); pane.append(d); await renderAudit(d, api); },
};
function show(name: string) {
  [...tabs.children].forEach((b) => b.classList.toggle("on", b.textContent === name));
  void tabViews[name]!();
}
for (const name of Object.keys(tabViews)) tabs.append(h("button", { class: "tab", onclick: () => show(name) }, name));
show("Chat");
