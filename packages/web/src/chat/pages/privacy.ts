// Privacy and data: which model reads your requests, what it may see, what stays on this device and for how long.
import { el, clear, uid } from "../../lib/dom.ts";
import { icon } from "../../lib/icons.ts";
import type { Api, MemoRow, PolicyResponse } from "../../lib/proto.ts";
import { historyTorSection } from "./historyTor.ts";
import { modelSection } from "./cloudSetup.ts";

type TorView = NonNullable<PolicyResponse["tor"]>;

/** V-043 "Use Tor when making a payment": what the switch does now, in words. */
export function torText(t: TorView): string {
  if (!t.available) return t.on ? "Tor isn't available in this start, so payments are refused while this is on. Start the app with scripts/dev-stack.ts, or turn this off." : "Tor isn't available in this start.";
  if (!t.on) return "Off: payments are prepared without Tor. The network provider sees your IP address with the payment.";
  const st = t.status;
  if (!st) return "On. Tor state unknown.";
  if (st.tor === "starting") return st.keep ? "Connecting to Tor… (it stays connected while the app runs)" : "Connecting to Tor for a payment…";
  if (st.tor === "on") {
    const left = st.stopsAt ? Math.max(0, Math.round((st.stopsAt - Date.now()) / 1000)) : null;
    return `Connected to Tor${st.transport === "snowflake" ? " through the Snowflake bridge (this network slows normal Tor)" : ""} (exit ${st.exitIp ?? "?"})${st.openPayments ? ", a payment is going through it now" : st.keep ? ". Ready: payments go through it, everything else goes direct" : left !== null ? `; disconnects in ${left} s` : ""}.`;
  }
  if (st.tor === "error") return st.keep ? `On, but Tor couldn't connect (${st.lastError ?? "unknown error"}). It tries again every minute; until then payments are refused, nothing is sent without Tor.` : `On. The last attempt to connect failed (${st.lastError ?? "unknown error"}); the payment was refused and nothing was sent. The next payment tries again.`;
  return `On. Not connected now: Tor connects only while a payment is prepared${st.lastConnectMs ? ` (last time it took ${(st.lastConnectMs / 1000).toFixed(1)} s)` : ""}.`;
}

function torSection(pr: PolicyResponse, api: Api, status: HTMLElement): HTMLElement {
  const tv = pr.tor;
  const id = uid("tor");
  const state = el("p", { class: "small muted", "aria-live": "polite" });
  const cb = el("input", { type: "checkbox", id, checked: !!tv?.on, disabled: !tv?.available && !tv?.on }) as HTMLInputElement;
  const draw = (t: TorView | undefined | null) => { if (t) state.textContent = torText(t); };
  draw(tv);
  cb.addEventListener("change", async () => {
    state.textContent = cb.checked ? "Turning Tor on (installing it first if needed), then connecting…" : "Turning Tor off and disconnecting…";
    try { await api.setSetting("tor_payments", cb.checked ? "1" : "0"); draw(await api.tor()); status.textContent = "Saved."; }
    catch (e) { cb.checked = !cb.checked; state.textContent = `Not changed: ${(e as Error).message}`; }
  });
  // keep the state line current while the page is open (connecting / connected / disconnects in N s)
  const timer = setInterval(async () => {
    if (!state.isConnected) { clearInterval(timer); return; }
    try { draw(await api.tor()); } catch { /* keep the last line */ }
  }, 2000);
  return el("section", { class: "section" }, el("h2", null, "Network"),
    el("div", { class: "panel" },
      el("div", { class: "check" }, cb, el("label", { for: id }, el("strong", null, "Use Tor when making a payment"),
        el("span", null, tv?.connect === "payment"
          ? "While a payment is prepared and checked, this app's requests to the Sepolia network go through Tor, so the network provider sees a Tor address instead of your IP address. Tor connects only for the payment and disconnects about a minute after it. If Tor can't connect, the payment is stopped; nothing is sent without Tor."
          : "Tor connects when the app starts and stays connected while it runs, so payments don't wait for it. Only a payment's requests (preparing, checking and confirming it) go through Tor, so the network provider sees a Tor address instead of your IP address; everything else goes direct. It adds about half a second per request. If Tor isn't connected, the payment is stopped; nothing is sent without Tor."))),
      el("p", { class: "small muted" }, "Your wallet sends the final signed transaction through its own network provider, so that last step doesn't use Tor."),
      state));
}

export async function renderPrivacy(root: HTMLElement, api: Api, token: () => string | null = () => null): Promise<void> {
  clear(root);
  let pr: PolicyResponse;
  try { pr = await api.policy(); } catch (e) { root.append(el("div", { class: "note stop" }, `Can't load settings: ${(e as Error).message}`)); return; }
  const status = el("div", { class: "small muted", role: "status" });

  // which model (V-025), and setting up the cloud one here (V-050)
  const cloud = pr.cloud ?? null;
  const models = await modelSection(api, token, (pr.settings.remote_model ?? "0") === "1", () => void renderPrivacy(root, api, token));
  const filter = cloud?.privacyFilter ?? pr.privacyFilter ?? "off";

  const personalId = uid("personal");
  const personal = el("input", { type: "checkbox", id: personalId, checked: (pr.settings.personal_data_to_local_model ?? "1") === "1" }) as HTMLInputElement;
  personal.addEventListener("change", async () => {
    try { await api.setSetting("personal_data_to_local_model", personal.checked ? "1" : "0"); status.textContent = "Saved."; }
    catch (e) { status.textContent = `Not saved: ${(e as Error).message}`; }
  });

  // how long things are kept
  const days = (k: string, title: string, def: string, min: number, sub: string) => {
    const id = uid("days");
    const input = el("input", { type: "number", id, min: String(min), max: "9999", value: pr.settings[k] ?? def, style: { width: "100px" } }) as HTMLInputElement;
    input.addEventListener("change", async () => {
      const v = String(Math.trunc(Number(input.value)));
      if (!Number.isFinite(Number(v)) || Number(v) < min) { status.textContent = `${title}: at least ${min}.`; return; }
      try { await api.setSetting(k, v); status.textContent = `${title}: ${v === "0" ? "off" : `${v} days`}.`; await drawMemos(); }
      catch (e) { status.textContent = `${title}: ${(e as Error).message}`; }
    });
    return el("div", { class: "list-row" }, el("label", { for: id, class: "grow" }, el("strong", { style: { display: "block" } }, title), el("span", { class: "small muted" }, sub)), input, el("span", { class: "small muted" }, "days"));
  };
  const memos = el("div", { class: "stack" });
  const drawMemos = async () => {
    clear(memos);
    let ms: MemoRow[];
    try { ms = await api.memos(); } catch (e) { memos.append(el("div", { class: "note stop" }, (e as Error).message)); return; }
    if (!ms.length) { memos.append(el("p", { class: "small muted" }, "No memos stored.")); return; }
    const list = el("div");
    for (const m of ms) {
      const rm = el("button", { type: "button", class: "quiet icon", "aria-label": "Delete memo" }, icon("x"));
      rm.addEventListener("click", async () => { await api.deleteMemos(m.id); await drawMemos(); });
      list.append(el("div", { class: "list-row" }, el("span", { class: "mono small muted" }, new Date(m.createdAt * 1000).toISOString().slice(0, 10)), el("span", { class: "grow" }, m.text), rm));
    }
    const all = el("button", { type: "button", class: "void" }, `Delete all ${ms.length} memos`);
    all.addEventListener("click", async () => { await api.deleteMemos(); await drawMemos(); });
    memos.append(el("h3", null, "Stored memos"), list, el("div", null, all));
  };
  void drawMemos();

  const delId = uid("del");
  const delIn = el("input", { id: delId, placeholder: "DELETE", autocomplete: "off", style: { width: "150px" } }) as HTMLInputElement;
  const delBtn = el("button", { type: "button", class: "void-solid", disabled: true }, "Delete all local data") as HTMLButtonElement;
  delIn.addEventListener("input", () => { delBtn.disabled = delIn.value !== "DELETE"; });
  delBtn.addEventListener("click", async () => {
    const r = await api.deleteAll(delIn.value);
    status.textContent = r.ok ? "All local data deleted." : "Delete refused."; delIn.value = ""; delBtn.disabled = true;
  });

  root.append(
    el("div", { class: "page-title" }, el("h1", { class: "display" }, "Privacy and data"),
      el("p", null, "Which model reads your requests, what it may see, and what stays on this computer. Nothing here is ever sent to a team server.")),
    status,
    models,
    torSection(pr, api, status),
    historyTorSection(pr, api, status),
    el("section", { class: "section" }, el("h2", null, "What the local model sees"),
      el("div", { class: "panel" },
        el("div", { class: "check" }, personal, el("label", { for: personalId }, el("strong", null, "Let the local model see personal details"),
          el("span", null, `On: it sees your contacts' names and addresses, amounts and memos. It runs on this computer, so nothing leaves. Off: it gets the same placeholders as the cloud model, after the privacy filter (now ${filter}). Off can make the small local model less accurate.`))),
        el("div", { class: "check" }, el("input", { type: "checkbox", checked: true, disabled: true, "aria-label": "Memos never go into the transaction" }), el("div", null, el("strong", null, "A memo never goes into the transaction"), el("span", null, "Always on."))),
        el("div", { class: "check" }, el("input", { type: "checkbox", checked: true, disabled: true, "aria-label": "Warn before a first payment" }), el("div", null, el("strong", null, "Warn before the first payment to a new address"), el("span", null, "Always on."))))),
    el("section", { class: "section" }, el("h2", null, "Kept on this computer"),
      el("p", { class: "sub" }, "In the encrypted local vault and local logs only."),
      el("div", { class: "panel" },
        days("memo_retention_days", "Keep memos", "30", 0, "0 means memos are never stored, and the local model gets no memo history."),
        days("audit_retention_days", "Keep history", "30", 1, "Cancelled or ended standing orders and old versions of your limits are deleted after this too."),
        memos)),
    el("section", { class: "section" }, el("h2", null, "Delete everything"),
      el("p", { class: "sub" }, "Removes your contacts, memos, standing orders, history and a cloud model you set up here (with its key) from this computer. This can't be undone."),
      el("div", { class: "panel danger" }, el("div", { class: "form-row" }, el("label", { class: "field", for: delId }, el("span", null, "Type DELETE to confirm"), delIn), delBtn))),
  );
}
