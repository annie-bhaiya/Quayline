import { el, clear, uid } from "../../lib/dom.ts";
import { label } from "../../lib/cheque.ts";
import { parseContactLines, type Api, type ContactRow, type Prov } from "../../lib/proto.ts";

const SOURCE: Record<Prov, [Parameters<typeof label>[0], string]> = {
  ADDRESS_BOOK: ["ok", "Saved by you"], ENS_VERIFIED: ["ok", "ENS, checked"], USER_TYPED: ["check", "Typed"], UNTRUSTED: ["stop", "Untrusted"],
};

export async function renderContacts(root: HTMLElement, api: Api): Promise<void> {
  clear(root);
  root.append(el("div", { class: "page-title" }, el("h1", { class: "display" }, "Contacts"),
    el("p", null, "Your address book. A payment to someone here skips the new-payee check, and every new address is compared against it to catch lookalikes.")));

  // add one
  const msg = el("div", { class: "small muted", role: "status" });
  const nameId = uid("name"), addrId = uid("addr");
  const name = el("input", { id: nameId, placeholder: "Alice", autocomplete: "off" }) as HTMLInputElement;
  const addr = el("input", { id: addrId, placeholder: "0x… or name.eth", autocomplete: "off", spellcheck: false, class: "mono" }) as HTMLInputElement;
  const form = el("form", { class: "panel" },
    el("h2", null, "Add a contact"),
    el("div", { class: "form-row" },
      el("label", { class: "field", for: nameId, style: { flex: "1 1 180px" } }, el("span", null, "Name"), name),
      el("label", { class: "field", for: addrId, style: { flex: "3 1 300px" } }, el("span", null, "Address or ENS name"), addr),
      el("button", { type: "submit", class: "sign" }, "Add contact")),
    el("p", { class: "small muted" }, "An ENS name is only accepted when looking it up and looking it back agree. The checked address is what gets saved."),
    msg);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = addr.value.trim();
    const isEns = /\.[a-z]{2,}$/i.test(v) && !v.startsWith("0x");
    try {
      const r = await api.addContact(isEns ? { label: name.value.trim(), ensName: v } : { label: name.value.trim(), address: v });
      if ("ok" in r && !r.ok) { msg.textContent = `Not added: ${r.reason ?? "refused"}`; return; }
      await renderContacts(root, api);
    } catch (err) { msg.textContent = `Not added: ${(err as Error).message}`; }
  });
  root.append(form);

  // import several
  const pasteId = uid("paste");
  const paste = el("textarea", { id: pasteId, rows: 4, spellcheck: false, class: "mono", placeholder: "Alice, 0x1a2B…\nBob, bob.eth" }) as HTMLTextAreaElement;
  const impMsg = el("div", { class: "small muted", role: "status" });
  const imp = el("button", { type: "button" }, "Import contacts");
  imp.addEventListener("click", async () => {
    const p = parseContactLines(paste.value);
    let added = 0;
    const problems = p.errors.map((e) => `line ${e.line}: ${e.reason}`);
    for (const c of p.contacts) {
      try { const r = await api.addContact(c); if ("ok" in r && !r.ok) problems.push(`${c.label}: ${r.reason ?? "refused"}`); else added++; }
      catch (e) { problems.push(`${c.label}: ${(e as Error).message}`); }
    }
    if (added) await renderContacts(root, api);
    (root.querySelector("[data-import-msg]") ?? impMsg).textContent = `${added} added.${problems.length ? ` Not added: ${problems.join("; ")}.` : ""}`;
  });
  impMsg.setAttribute("data-import-msg", "");
  root.append(el("details", { class: "panel" }, el("summary", null, "Import several at once"),
    el("div", { class: "stack", style: { marginTop: "12px" } },
      el("label", { for: pasteId, class: "small muted" }, "One per line: name, then address or ENS name. Copy them from your wallet's contacts (in MetaMask: Settings, Contacts) or a CSV export. Wallets don't let websites read their contacts, so this is the only way across. Each one is checked like a contact added by hand."),
      paste, el("div", null, imp), impMsg)));

  // the list
  let rows: ContactRow[] = [];
  try { rows = await api.contacts(); } catch (e) { root.append(el("div", { class: "note stop" }, (e as Error).message)); return; }
  // V-042: which budgets each contact counts toward (chosen on the Limits page)
  const budgets = await api.policy().then((p) => p.policy.budgets ?? [], () => []);
  const budgetsOf = (id: string) => budgets.filter((b) => (b.contacts ?? (b.contact ? [b.contact] : [])).includes(id)).map((b) => b.label ?? b.category ?? b.id);
  const sec = el("section", { class: "section" }, el("h2", null, rows.length ? `Saved (${rows.length})` : "Saved"));
  root.append(sec);
  if (!rows.length) { sec.append(el("div", { class: "panel muted" }, "No contacts yet. Add the people you pay most.")); return; }
  const contacts = el("ul", { class: "contact-list" });
  for (const c of rows) {
    const rm = el("button", { type: "button", class: "quiet", "aria-label": `Remove ${c.label}` }, "Remove");
    const inB = budgetsOf(c.id);
    rm.addEventListener("click", async () => {
      try { await api.removeContact(c.id); await renderContacts(root, api); }
      catch (e) { rm.replaceWith(el("span", { class: "small t-check", role: "status" }, (e as Error).message)); }
    });
    contacts.append(el("li", null,
      el("div", { class: "contact-identity" }, el("strong", null, c.label),
        el("span", { class: "mono wrap" }, c.address),
        c.ensName ? el("span", { class: "small muted" }, `${c.ensName}, checked`) : null),
      el("div", { class: "contact-status" },
        label(...(SOURCE[c.prov] ?? ["", c.prov])),
        el("span", { class: "small muted" }, c.confirmed ? "Confirmed" : "Not confirmed"),
        inB.length ? el("div", { class: "row" }, el("span", { class: "small muted" }, "Budgets"), ...inB.map(n => label("query", n))) : null),
      rm));
  }
  sec.append(contacts);
}
