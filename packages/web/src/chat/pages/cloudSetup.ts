// V-050 "Model that reads your request": Local or Cloud, and setting up the cloud model here instead of at start. The form sends the
// key to the wallet service once (it tests it with one tiny request, then keeps it in this computer's keychain); it is never shown
// again. A cloud model set with QUAYLINE_CLOUD_PROVIDER at start is shown but can't be changed here.
import { el, clear, uid } from "../../lib/dom.ts";
import { label } from "../../lib/cheque.ts";
import { icon } from "../../lib/icons.ts";
import { choice, toast } from "../../lib/ui.ts";
import { cloudApi, type CloudView } from "../../lib/cloudModel.ts";
import type { Api } from "../../lib/proto.ts";

const providerName = (c: CloudView) => (c.provider === "claude" ? "Anthropic Claude" : c.host);

export async function modelSection(api: Api, token: () => string | null, remoteOn: boolean, onChanged: () => void): Promise<HTMLElement> {
  const capi = cloudApi(token);
  let cloud: CloudView | null = null, canSetUp = false;
  try { ({ cloud, canSetUp } = await capi.get()); } catch { /* an older service: shown as not set up */ }
  let isCloud = remoteOn && !!cloud;
  const body = el("div", { class: "card-body" });
  let editing = false;

  const tile = (v: "0" | "1", title: string, sub: string, ic: Parameters<typeof icon>[0], disabled: boolean) => {
    const b = el("button", { type: "button", class: "mtile", role: "radio", "aria-checked": String((v === "1") === isCloud), disabled },
      el("span", { class: "ex-icon" }, icon(ic)), el("span", { class: "ex-text" }, el("strong", null, title), el("span", null, sub)));
    b.addEventListener("click", async () => {
      try {
        await api.setSetting("remote_model", v);
        isCloud = v === "1"; draw();
        toast(v === "1" ? "Cloud chosen. Your next message goes to the cloud model, with placeholders only." : "Local chosen. Nothing leaves this computer.", "ok");
      } catch (e) { toast(`Not changed: ${(e as Error).message}`, "stop"); }
    });
    return b;
  };

  const form = (): HTMLElement => {
    const ids = { k: uid("ck"), m: uid("cm"), u: uid("cu") };
    let provider: "claude" | "openai" = cloud?.provider ?? "claude";
    const key = el("input", { id: ids.k, type: "password", autocomplete: "off", spellcheck: false, placeholder: "sk-…", class: "mono" }) as HTMLInputElement;
    const show = el("button", { type: "button", class: "quiet icon sm", "aria-label": "Show the key", title: "Show" }, icon("eye"));
    show.addEventListener("click", () => { key.type = key.type === "password" ? "text" : "password"; });
    const model = el("input", { id: ids.m, autocomplete: "off", spellcheck: false, value: cloud?.model ?? "" }) as HTMLInputElement;
    const base = el("input", { id: ids.u, autocomplete: "off", spellcheck: false, class: "mono", placeholder: "https://api.example.com/v1" }) as HTMLInputElement;
    const baseField = el("label", { class: "field full", for: ids.u }, el("span", { class: "label-text" }, "API address"), base,
      el("span", { class: "hint" }, "Any service that speaks the OpenAI chat completions API. https only (http only on this computer)."));
    const modelHint = el("span", { class: "hint" });
    const sync = () => {
      baseField.hidden = provider !== "openai";
      model.placeholder = provider === "claude" ? "claude-opus-5-5" : "model name";
      modelHint.textContent = provider === "claude" ? "Leave empty for claude-opus-5-5." : "Needed: the model name the service expects.";
    };
    const prov = choice<"claude" | "openai">([["claude", "Anthropic Claude"], ["openai", "OpenAI-compatible"]], provider, (v) => { provider = v; sync(); }, "Provider");
    sync();
    const err = el("p", { class: "err", role: "alert" });
    const save = el("button", { type: "button", class: "sign" }, "Test and save") as HTMLButtonElement;
    const cancel = el("button", { type: "button", class: "quiet" }, "Cancel");
    cancel.addEventListener("click", () => { editing = false; draw(); });
    save.addEventListener("click", async () => {
      err.textContent = "";
      if (!key.value.trim()) { err.textContent = "Paste your API key."; key.focus(); return; }
      save.disabled = true; save.textContent = "Testing…";
      try {
        const r = await capi.save({ provider, apiKey: key.value.trim(), ...(model.value.trim() ? { model: model.value.trim() } : {}), ...(provider === "openai" ? { baseUrl: base.value.trim() } : {}) });
        if (!r.ok) { err.textContent = r.reason ?? "Not saved."; return; }
        key.value = "";
        cloud = r.cloud ?? cloud; editing = false;
        toast("Cloud model set up. Choose Cloud above to use it.", "ok");
        onChanged(); draw();
      } catch (e) { err.textContent = (e as Error).message; }
      finally { save.disabled = false; save.textContent = "Test and save"; }
    });
    return el("div", { class: "cloud-form stack", style: { gap: "14px" } },
      el("div", { class: "field" }, el("span", { class: "label-text" }, "Provider"), prov.bar),
      el("div", { class: "form-grid" },
        el("div", { class: "field" }, el("label", { class: "label-text", for: ids.k }, "API key"), el("div", { class: "affix" }, key, show)),
        el("label", { class: "field", for: ids.m }, el("span", { class: "label-text" }, "Model"), model, modelHint),
        baseField),
      el("div", { class: "note info" }, el("strong", null, "Where the key goes. "),
        "It's sent once to the wallet service on this computer, which tries one tiny request with it and then keeps it in this computer's keychain. It's never shown again, and it goes only to the provider's address. The cloud model still gets placeholders only."),
      err,
      el("div", { class: "row", style: { justifyContent: "flex-end" } }, cloud ? cancel : null, save));
  };

  const cloudBox = el("div", { class: "cloud-box" });
  const drawCloud = () => {
    clear(cloudBox);
    if (cloud && !editing) {
      const change = el("button", { type: "button", class: "sm" }, "Change");
      change.addEventListener("click", () => { editing = true; draw(); });
      const remove = el("button", { type: "button", class: "void sm" }, "Remove") as HTMLButtonElement;
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try { const r = await capi.remove(); if (!r.ok) { toast(`Not removed: ${r.reason ?? "refused"}`, "stop"); remove.disabled = false; return; } cloud = null; isCloud = false; toast("Cloud model removed. You're on Local.", "ok"); onChanged(); draw(); }
        catch (e) { toast(`Not removed: ${(e as Error).message}`, "stop"); remove.disabled = false; }
      });
      cloudBox.append(el("div", { class: "row", style: { gap: "12px" } },
        el("div", { class: "grow stack", style: { gap: "2px" } }, el("strong", null, `${providerName(cloud)} · ${cloud.model}`), el("span", { class: "hint mono" }, cloud.host)),
        cloud.source === "env" ? label("", "Set when the app started") : label("ok", "Set up here"),
        cloud.source === "ui" ? change : null, cloud.source === "ui" ? remove : null));
      const filter = cloud.privacyFilter ?? "off";
      cloudBox.append(el("p", { class: "hint" }, `Privacy filter before anything goes to the cloud: ${filter}. ${/^running/.test(filter) ? "It also masks strangers' names, emails, phone numbers and IDs, and stops a message that holds a secret." : "Without it, a stranger's name, an email or a phone number you type is sent as typed. Saved contacts, addresses, amounts, memos and invoice values are still masked."}`));
      return;
    }
    if (!canSetUp && !cloud) { cloudBox.append(el("p", { class: "hint" }, "This start of the wallet service can't set up a cloud model here. Update it, or start it with QUAYLINE_CLOUD_PROVIDER (see the README).")); return; }
    if (!editing) {
      const start = el("button", { type: "button", class: "sm" }, icon("plus"), "Set up a cloud model");
      start.addEventListener("click", () => { editing = true; draw(); });
      cloudBox.append(el("div", { class: "row" }, el("p", { class: "hint grow" }, "Optional. A cloud model is faster and better at hard requests, and only ever sees placeholders."), start));
      return;
    }
    cloudBox.append(form());
  };

  function draw() {
    clear(body);
    drawCloud();
    body.append(
      el("div", { class: "mtiles", role: "radiogroup", "aria-label": "Model" },
        tile("0", "Local", "Qwen on this computer. Nothing leaves it.", "lock", false),
        tile("1", cloud ? `Cloud · ${cloud.model}` : "Cloud", cloud ? "Placeholders only: no names, addresses, amounts, memos or document values." : "Set one up below first.", "send", !cloud)),
      el("div", { class: "cloud-sub" }, el("div", { class: "eyebrow" }, "Cloud model"), cloudBox));
  }
  draw();
  return el("section", { class: "card", "aria-label": "Model that reads your request" },
    el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Model that reads your request"),
      el("p", { class: "hint" }, "Only the request is read by a model. Your limits, the checks and the signing never depend on it."))), body);
}
