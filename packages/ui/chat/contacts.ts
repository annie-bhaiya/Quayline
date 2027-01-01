import type { Api } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import type { ContactRow } from "../common/types.ts";
import { parseContactLines } from "./contactImport.ts";

export async function renderContacts(root: HTMLElement, api: Api): Promise<void> {
  clear(root);
  const msg = h("div", { class: "muted" });
  const label = h("input", { placeholder: "label (e.g. Alice)" }) as HTMLInputElement;
  const addr = h("input", { placeholder: "0x… address or name.eth", size: 44 }) as HTMLInputElement;
  const add = h("button", { class: "primary" }, "Add contact");
  add.addEventListener("click", async () => {
    const v = addr.value.trim();
    const isEns = /\.[a-z]{2,}$/i.test(v) && !v.startsWith("0x");
    try {
      const r = await api.addContact(isEns ? { label: label.value.trim(), ensName: v } : { label: label.value.trim(), address: v });
      if ("ok" in r && !r.ok) { msg.textContent = `Not added: ${r.reason ?? "refused"}`; return; }
      await renderContacts(root, api);
    } catch (e) { msg.textContent = `Not added: ${(e as Error).message}`; }
  });
  root.append(h("h2", { class: "sec" }, "Contacts (address book)"),
    h("div", { class: "card" }, label, " ", addr, " ", add,
      h("div", { class: "muted" }, "ENS names are only accepted if forward and reverse resolution both agree; the verified address is shown below.")), msg);
  // import several at once: "name, address" per line (e.g. copied from MetaMask's contacts or a CSV); each goes through the same checks
  const paste = h("textarea", { rows: 4, cols: 60, placeholder: "Alice, 0x1a2B…\nBob, bob.eth" }) as HTMLTextAreaElement;
  const imp = h("button", {}, "Import contacts");
  const impMsg = h("div", { class: "muted" });
  imp.addEventListener("click", async () => {
    const p = parseContactLines(paste.value);
    let added = 0;
    const problems = p.errors.map((e) => `line ${e.line}: ${e.reason}`);
    for (const c of p.contacts) {
      try {
        const r = await api.addContact(c);
        if ("ok" in r && !r.ok) problems.push(`${c.label}: ${r.reason ?? "refused"}`); else added++;
      } catch (e) { problems.push(`${c.label}: ${(e as Error).message}`); }
    }
    if (added) await renderContacts(root, api);
    const m = root.querySelector("[data-import-msg]") ?? impMsg;
    m.textContent = `${added} added${problems.length ? `; not added: ${problems.join("; ")}` : ""}.`;
  });
  impMsg.setAttribute("data-import-msg", "");
  root.append(h("details", { class: "card" }, h("summary", {}, "Import several contacts"),
    h("div", { class: "muted" }, "One per line: name, address (or ENS name). Copy them from your wallet's contacts (in MetaMask: Settings -> Contacts) or a CSV export; "
      + "the wallet does not let websites read its contacts, so this is the only way across. Each one is checked like a contact added by hand."),
    paste, h("div", {}, imp), impMsg));
  let rows: ContactRow[] = [];
  try { rows = await api.contacts(); } catch (e) { root.append(h("div", { class: "banner err" }, (e as Error).message)); return; }
  const tbody = h("tbody");
  for (const c of rows) {
    const del = h("button", {}, "Remove");
    del.addEventListener("click", async () => { await api.removeContact(c.id); await renderContacts(root, api); });
    tbody.append(h("tr", {}, h("td", {}, c.label), h("td", { class: "mono" }, c.address, c.ensName ? h("div", { class: "muted" }, `${c.ensName} (verified)`) : null),
      h("td", {}, h("span", { class: `badge ${c.prov}` }, c.prov)), h("td", {}, c.confirmed ? "confirmed" : "unconfirmed"), h("td", {}, del)));
  }
  root.append(h("table", {}, h("thead", {}, h("tr", {}, ...["Label", "Address", "Provenance", "State", ""].map((x) => h("th", {}, x)))), tbody));
  if (!rows.length) root.append(h("p", { class: "muted" }, "No contacts yet."));
}
