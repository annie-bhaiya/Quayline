// Document intake page (DECISIONS V-018), its own origin (http://127.0.0.1:5176) and its own window token. One job: add ONE file (a
// photo or screenshot of a payment QR code or an invoice) or ONE pasted payment request to the document slot `?doc=doc:…` that the
// user's assistant opened with scan_document. The file goes from this browser to the local wallet service only; the assistant never
// sees it. The values read are shown HERE (the user's own browser); the payment itself is approved only in the approval window.
// Pairing: the intake token comes from the launcher's #k=… link (or another paired tab of this origin), never from the link the
// assistant gave (that one carries only the slot handle).
import "../common/base.css";
import { ORCH } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import { pairWindow } from "../common/pairing.ts";
import { IntakeError, MAX_TEXT, createIntakeApi, errorText, outcome, precheck, slotFromSearch, type IntakeView } from "./logic.ts";

const { token } = pairWindow();
const api = createIntakeApi(ORCH, (...a) => fetch(...a), () => token.get());
const slot = slotFromSearch(location.search);
const app = document.getElementById("app")!;
const slotEl = document.getElementById("slot")!;
slotEl.textContent = slot ?? "(none)";

let busy = false;
let thumbUrl: string | null = null;
const dropThumb = () => { if (thumbUrl) { URL.revokeObjectURL(thumbUrl); thumbUrl = null; } };

function banner(tone: "ok" | "err" | "info", text: string): HTMLElement { return h("div", { class: tone === "info" ? "banner" : `banner ${tone}` }, text); }

function showOutcome(v: IntakeView): void {
  dropThumb();
  clear(app);
  const o = outcome(v);
  const card = h("div", { class: "card" }, banner(o.tone, o.headline));
  if (o.rows.length) card.append(h("dl", {}, ...o.rows.flatMap(([k, val]) => [h("dt", {}, k), h("dd", { class: k.startsWith("Recipient") || k === "File hash" ? "mono" : "" }, val)])));
  for (const n of o.notes) card.append(banner("err", n));
  if (o.next) card.append(h("p", {}, h("strong", {}, o.next)));
  app.append(card);
}

function showError(text: string, retry = false): void {
  app.append(h("div", { class: "card" }, banner("err", text), retry ? h("button", { type: "button", onclick: () => location.reload() }, "Reload") : null));
}

async function send(run: () => Promise<IntakeView>): Promise<void> {
  if (busy) return;
  busy = true;
  const status = h("div", { class: "muted" }, "Reading on this device…");
  app.append(status);
  for (const b of app.querySelectorAll("button, input, textarea")) (b as HTMLButtonElement).disabled = true;
  try { showOutcome(await run()); }
  catch (e) {
    status.remove();
    if (e instanceof IntakeError && e.status === 401) token.reject();
    const text = e instanceof IntakeError ? errorText(e.status) : `Could not reach the wallet service at ${ORCH}: ${(e as Error).message}`;
    if (e instanceof IntakeError && e.status === 429) { for (const b of app.querySelectorAll("button, input, textarea")) (b as HTMLButtonElement).disabled = false; app.append(banner("err", text)); }
    else { clear(app); showError(text, true); }
  } finally { busy = false; }
}

function showDropZone(): void {
  clear(app);
  const msg = h("div");
  const preview = h("div");
  const file = h("input", { type: "file", accept: "image/png,image/jpeg", id: "file" }) as HTMLInputElement;
  const zone = h("div", { class: "zone", tabIndex: 0 },
    h("p", {}, h("strong", {}, "Drop the image here"), ", choose a file, or paste it (Ctrl/Cmd+V)."),
    h("p", { class: "muted" }, "A PNG or JPEG screenshot or photo of the payment QR code or the invoice, at most 3 MB. It goes from this browser to the wallet service on this computer only."),
    h("label", { for: "file", class: "pick" }, "Choose a file…"), file);
  const ta = h("textarea", { rows: 3, maxLength: MAX_TEXT, placeholder: "…or paste a payment request here, e.g. ethereum:0x…@11155111?value=…", spellcheck: false }) as HTMLTextAreaElement;
  const sendText = h("button", { type: "button", class: "primary", onclick: () => { const t = ta.value.trim(); if (t) void send(() => api.uploadText(slot!, t)); } }, "Read this payment request") as HTMLButtonElement;

  const pick = async (f: File | Blob | null | undefined) => {
    if (!f || busy) return;
    clear(msg); clear(preview); dropThumb();
    const bytes = new Uint8Array(await f.arrayBuffer());
    const why = precheck(bytes);
    if (why) { msg.append(banner("err", why)); return; }
    thumbUrl = URL.createObjectURL(new Blob([bytes], { type: f.type || "application/octet-stream" }));
    preview.append(h("div", { class: "card" },
      h("img", { src: thumbUrl, alt: "the image you picked (shown only here)", class: "thumb" }),
      h("p", { class: "muted" }, "Is this the right image? It can be read once for this scan."),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "primary", onclick: () => void send(() => api.uploadBytes(slot!, bytes)) }, "Read this image"),
        h("button", { type: "button", onclick: () => { clear(preview); dropThumb(); file.value = ""; } }, "Choose another"))));
  };
  file.addEventListener("change", () => void pick(file.files?.[0]));
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); void pick(e.dataTransfer?.files?.[0]); });
  document.addEventListener("paste", (e) => {
    const f = [...(e.clipboardData?.files ?? [])][0];
    if (f) { e.preventDefault(); void pick(f); return; }
    const t = e.clipboardData?.getData("text") ?? "";
    if (t && document.activeElement !== ta) { e.preventDefault(); ta.value = t.slice(0, MAX_TEXT); }
  });
  app.append(zone, msg, preview, h("div", { class: "card" }, ta, h("div", { class: "actions" }, sendText)));
}

async function start(): Promise<void> {
  if (!slot) {
    app.append(h("div", { class: "card" },
      h("p", {}, h("strong", {}, "No scan selected.")),
      h("p", {}, "Press 📷 in the chat window (or ask your assistant to “scan a document”). That starts a scan and opens this page with the scan in it. Then add the image here."),
      h("p", { class: "muted" }, "Do not attach the image to the chat with your assistant: anything attached there is sent to the model provider.")));
    return;
  }
  if (!token.get() && !(await token.askPeers())) { showError(errorText(401), true); return; }
  try {
    const v = await api.view(slot);
    if (v.status === "waiting") showDropZone(); else showOutcome(v);
  } catch (e) {
    if (e instanceof IntakeError && e.status === 401) token.reject();
    showError(e instanceof IntakeError ? errorText(e.status) : `Could not reach the wallet service at ${ORCH}: ${(e as Error).message}`, true);
  }
}
void start();
