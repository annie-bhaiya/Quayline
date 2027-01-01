// Document intake (DECISIONS V-018): its own origin and window token. One job: add ONE image (a payment QR code or an invoice) or one
// pasted payment request to the slot `?doc=doc:…` the assistant opened. The file goes from this browser to the local wallet service
// only. What was read is shown here; the payment itself is signed only in the approval window.
import "../styles/base.css";
import { markDemo, pairAppWindow } from "../lib/demo.ts";
import { mountBraid } from "../lib/braid.ts";
import "./intake.css";
import { el, clear } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { connection } from "../lib/connection.ts";
import { mountTheme } from "../lib/theme.ts";
import { ORCH, createIntakeApi, errorText, IntakeError, MAX_TEXT, outcome, precheck, slotFromSearch, type IntakeView } from "../lib/proto.ts";

const { token } = pairAppWindow();
window.name = "quayline-intake";   // the chat opens scans with window.open(…, "quayline-intake"): reuse this tab when the browser can
const api = createIntakeApi(ORCH, (...a) => fetch(...a), () => token.get());
const slot = slotFromSearch(location.search);
// a scan link opens this page without its key; it connects through the document page the launcher opened (same origin)
const conn = connection("document", token, async () => {
  try { await api.view(slot!); return 200; }
  catch (e) { if (e instanceof IntakeError) return e.status; throw e; }
}, () => void start());
const app = document.getElementById("app")!;
document.getElementById("scan-mark")!.append(icon("scan"));
mountTheme();
markDemo();
const traceScan = mountBraid();

let busy = false;
let thumb: string | null = null;
const dropThumb = () => { if (thumb) { URL.revokeObjectURL(thumb); thumb = null; } };
const TONE = { ok: "ok", err: "stop", info: "" } as const;
const note = (tone: "ok" | "err" | "info", text: string) => el("div", { class: `note${TONE[tone] ? ` ${TONE[tone]}` : ""}` }, text);

function showOutcome(v: IntakeView): void {
  traceScan();
  dropThumb();
  clear(app);
  const o = outcome(v);
  const card = el("section", { class: "panel" }, note(o.tone, o.headline));
  if (o.rows.length) {
    const dl = el("dl", { class: "facts" });
    for (const [k, val] of o.rows) dl.append(el("dt", null, k), el("dd", { class: k.startsWith("Recipient") || k === "File hash" ? "mono wrap" : "" }, val));
    card.append(dl);
  }
  for (const n of o.notes) card.append(note("err", n));
  if (o.next) card.append(el("p", null, el("strong", null, o.next)));
  app.append(card);
}

function showError(text: string, retry = false): void {
  app.append(el("section", { class: "panel" }, note("err", text), retry ? el("div", null, el("button", { type: "button", onclick: () => location.reload() }, "Reload")) : null));
}

async function send(run: () => Promise<IntakeView>): Promise<void> {
  if (busy) return;
  busy = true;
  const reading = el("div", { class: "row muted" }, el("span", { class: "spin" }), "Reading on this computer");
  app.append(reading);
  for (const b of app.querySelectorAll("button, input, textarea")) (b as HTMLButtonElement).disabled = true;
  try { showOutcome(await run()); }
  catch (e) {
    reading.remove();
    if (e instanceof IntakeError && e.status === 401) { conn.fail(401); return; }
    const text = e instanceof IntakeError ? errorText(e.status) : `Can't reach the wallet service at ${ORCH}: ${(e as Error).message}`;
    if (e instanceof IntakeError && e.status === 429) { for (const b of app.querySelectorAll("button, input, textarea")) (b as HTMLButtonElement).disabled = false; app.append(note("err", text)); }
    else { clear(app); showError(text, true); }
  } finally { busy = false; }
}

function showDrop(): void {
  clear(app);
  const msg = el("div");
  const preview = el("div");
  const file = el("input", { type: "file", accept: "image/png,image/jpeg", id: "file" }) as HTMLInputElement;
  const zone = el("section", { class: "zone", "aria-labelledby": "upload-title" },
    el("span", { class: "idle-mark" }, icon("scan")), el("h2", { id: "upload-title" }, "Upload an image"),
    el("p", null, "Drop or paste a PNG or JPEG of an invoice or QR code, up to 3 MB."),
    el("button", { type: "button", class: "sign", onclick: () => file.click() }, "Choose file"), file);
  const ta = el("textarea", { id: "paste", rows: 3, maxLength: MAX_TEXT, spellcheck: false, class: "mono", placeholder: "ethereum:0x…@11155111?value=…" }) as HTMLTextAreaElement;
  const readText = el("button", { type: "button" }, "Read payment request");
  readText.addEventListener("click", () => { const t = ta.value.trim(); if (t) void send(() => api.uploadText(slot!, t)); });

  const pick = async (f: File | Blob | null | undefined) => {
    if (!f || busy) return;
    clear(msg); clear(preview); dropThumb();
    const bytes = new Uint8Array(await f.arrayBuffer());
    const why = precheck(bytes);
    if (why) { msg.append(note("err", why)); return; }
    thumb = URL.createObjectURL(new Blob([bytes], { type: f.type || "application/octet-stream" }));
    preview.append(el("section", { class: "panel" },
      el("img", { src: thumb, alt: "The image you picked, shown only here", class: "thumb" }),
      el("p", { class: "muted", style: { textAlign: "center" } }, "Is this the right image? It can be read once for this scan."),
      el("div", { class: "row", style: { justifyContent: "center" } },
        el("button", { type: "button", onclick: () => { clear(preview); dropThumb(); file.value = ""; } }, "Choose another"),
        el("button", { type: "button", class: "sign", onclick: () => void send(() => api.uploadBytes(slot!, bytes)) }, "Read this image"))));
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
  app.append(zone, msg, preview,
    el("section", { class: "panel paste-panel" }, el("label", { for: "paste" }, "Or paste a payment request"), ta, el("div", null, readText)));
}

async function start(): Promise<void> {
  clear(app);
  if (!slot) {
    app.append(el("section", { class: "panel idle" },
      el("div", { class: "idle-mark" }, icon("scan")),
      el("h2", null, "Ready for a document"),
      el("p", null, "Select Scan in the wallet assistant to open an upload here. Keep this window open while you prepare the payment.")));
    return;
  }
  if (!token.get() && !(await conn.check())) return;
  try {
    const v = await api.view(slot);
    if (v.status === "waiting") showDrop(); else showOutcome(v);
  } catch (e) {
    if (e instanceof IntakeError && e.status === 401) { conn.fail(401); return; }
    if (!(e instanceof IntakeError)) { conn.fail("offline"); return; }
    clear(app); showError(errorText(e.status), true);
  }
}
void start();
