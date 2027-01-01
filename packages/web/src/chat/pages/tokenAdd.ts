// V-047: add a token to your list by its contract address. The page sends only the address; the orchestrator reads decimals() and
// symbol() on the local fork. The symbol a contract returns is untrusted (anyone can deploy a "USDC"): it is shown as such, and a name
// another token already uses needs your own label. The token, its limits and its contract entry go into the policy draft; saving it
// is a widening, so MetaMask asks for the owner's signature (submitPolicy).
import { append, el, uid } from "../../lib/dom.ts";
import { parseHuman, type Policy, type TokenInspect } from "../../lib/proto.ts";
import { TOKEN_SYMBOL_RE, symbolTaken } from "../../../../shared/src/tokens.ts";

const TRANSFER = "0xa9059cbb" as const;

/** Pure: the draft with the token, its three limits and its transfer() entry added. Throws with a sentence the page shows. */
export function addTokenToDraft(draft: Policy, t: TokenInspect, labelRaw: string, caps: { perTx: string; daily: string; newRecipient: string }): Policy {
  const symbol = labelRaw.trim();
  if (t.listed || draft.tokens.some((x) => x.address.toLowerCase() === t.address.toLowerCase())) throw new Error("That token is already in your list.");
  if (!TOKEN_SYMBOL_RE.test(symbol)) throw new Error("Give it a name of 1-16 letters, digits, . _ or -.");
  const taken = symbolTaken(symbol, draft.tokens);
  if (taken) throw new Error(`Pick another name: ${taken}.`);
  if (!caps.perTx.trim() || !caps.daily.trim()) throw new Error("Set a limit per payment and per day for it (without them every payment in it is refused).");
  const a = t.address.toLowerCase() as `0x${string}`;
  const base = (h: string) => parseHuman(h, t.decimals).toString();
  return {
    ...draft,
    tokens: [...draft.tokens, { symbol, address: a, decimals: t.decimals }],
    perTxCap: { ...draft.perTxCap, [a]: base(caps.perTx) },
    dailyCap: { ...draft.dailyCap, [a]: base(caps.daily) },
    newRecipientCap: { ...draft.newRecipientCap, [a]: base(caps.newRecipient.trim() || "0") },
    contracts: draft.contracts.some((c) => c.address.toLowerCase() === a) ? draft.contracts : [...draft.contracts, { address: a, selectors: [TRANSFER] }],
  };
}

/** The form. `inspect` = POST /api/tokens/inspect; `onAdd` gets the new draft. */
export function tokenAddForm(getDraft: () => Policy, inspect: (address: string) => Promise<TokenInspect>, onAdd: (next: Policy, symbol: string) => void, say: (s: string) => void): HTMLElement {
  const ids = { a: uid("ta"), l: uid("tl"), p: uid("tp"), d: uid("td"), n: uid("tn") };
  const addr = el("input", { id: ids.a, placeholder: "Token contract 0x…", class: "mono", style: { flex: "1 1 260px" }, autocomplete: "off", spellcheck: false }) as HTMLInputElement;
  const look = el("button", { type: "button" }, "Look up") as HTMLButtonElement;
  const found = el("div", { class: "stack" });
  look.addEventListener("click", async () => {
    found.replaceChildren();
    look.disabled = true;
    try {
      const t = await inspect(addr.value.trim());
      const lbl = el("input", { id: ids.l, value: t.suggested ?? "", maxLength: 16, placeholder: "Your name for it", style: { width: "120px" } }) as HTMLInputElement;
      const cap = (id: string) => el("input", { id, inputMode: "decimal", placeholder: "0.00", style: { width: "100px" } }) as HTMLInputElement;
      const perTx = cap(ids.p), daily = cap(ids.d), fresh = cap(ids.n);
      const add = el("button", { type: "button" }, "Add to my limits") as HTMLButtonElement;
      add.addEventListener("click", () => {
        try {
          const next = addTokenToDraft(getDraft(), t, lbl.value, { perTx: perTx.value, daily: daily.value, newRecipient: fresh.value });
          onAdd(next, lbl.value.trim());
          found.replaceChildren(el("p", { class: "small" }, `Added ${lbl.value.trim()} to the draft. Save limits to apply it: your wallet asks for your signature.`));
          addr.value = "";
        } catch (e) { say((e as Error).message); }
      });
      append(found,
        el("p", { class: "small" }, "Read from the contract (untrusted: anyone can deploy a token with any name): ",
          el("strong", null, t.onchainSymbol ? `symbol "${t.onchainSymbol}"` : "no readable symbol"), `, ${t.decimals} decimals.`),
        t.listed ? el("div", { class: "note check" }, "That token is already in your list.") : null,
        t.conflict ? el("div", { class: "note check" }, `You need your own name for it: ${t.conflict}.`) : null,
        el("div", { class: "form-row" },
          el("label", { class: "field", for: ids.l }, el("span", null, "Name in your list"), lbl),
          el("label", { class: "field", for: ids.p }, el("span", null, "Per payment"), perTx),
          el("label", { class: "field", for: ids.d }, el("span", null, "Per day"), daily),
          el("label", { class: "field", for: ids.n }, el("span", null, "To a new payee"), fresh), add));
    } catch (e) { say(`Can't add it: ${(e as Error).message}`); }
    finally { look.disabled = false; }
  });
  return el("div", { class: "stack" }, el("div", { class: "form-row" }, addr, look), found);
}
