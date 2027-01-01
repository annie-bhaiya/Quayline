// Limits: what the assistant may prepare at all, in four sections (spending caps, budgets, standing orders, tokens and contracts).
// Every edit goes into one draft; a bar at the bottom says what changed and whether it needs a signature. Lowering applies at once;
// raising or removing a limit is a widening and needs the owner's signature in their wallet (submitPolicy decides from the orchestrator's
// answer, which is the authority; the page only predicts it to label the button). The signature comes from the wallet picked in the
// wallet chooser (saveLimits -> pickedWallet), never from whichever extension owns window.ethereum; the words name that wallet.
// A cap the policy does not list is 0 to the kernel (every payment in that token is refused), so an empty field means 0 here, never
// "no limit".
import { el, clear, uid } from "../../lib/dom.ts";
import { label } from "../../lib/cheque.ts";
import { icon } from "../../lib/icons.ts";
import { addrLine, choice, segTabs, short, toast } from "../../lib/ui.ts";
import { contractName, selectorName } from "../../lib/chainNames.ts";
import {
  APPROVAL_ORIGIN, formatBase, getCapHuman, onWalletChange, parseSelectors, setCapHuman, submitPolicy, walletName,
  type Api, type CapKind, type ContactRow, type PermissionRow, type Policy, type PolicyResponse, type Token,
} from "../../lib/proto.ts";
import { budgetsApi, meter, newCategoryBudget, windowText, type Budget, type BudgetRow } from "../../lib/budgets.ts";
import { tokenAddForm } from "./tokenAdd.ts";   // V-047
import { ensureWallets, pickedWallet, type PickedWallet } from "../../lib/wallet.ts";

type Tab = "caps" | "budgets" | "orders" | "allow";
let lastTab: Tab = "caps";

const CAPS: { kind: CapKind; name: string; hint: (sym: string) => string }[] = [
  { kind: "perTxCap", name: "Per payment", hint: (s) => `The most one payment in ${s} can be.` },
  { kind: "dailyCap", name: "Per day", hint: (s) => `All ${s} payments together in one day.` },
  { kind: "newRecipientCap", name: "To a new payee", hint: (s) => `The most for someone not in your contacts yet.` },
];
const human = (p: Policy, kind: CapKind, t: Token) => getCapHuman(p, kind, t) || "0";
const num = (s: string) => { const n = Number(s); return Number.isFinite(n) ? n : NaN; };
const sameToken = (a: { address: string }, b: { address: string }) => a.address.toLowerCase() === b.address.toLowerCase();
const contractKey = (c: Policy["contracts"][number]) => `${c.address.toLowerCase()}|${[...c.selectors].map((x) => x.toLowerCase()).sort().join(",")}`;

interface Change { text: string; raise: boolean }

/** Save the draft. A widening is signed with the picked wallet (discovery runs first if needed); a narrowing needs no wallet. The text is
 *  for a person and names the wallet. */
export async function saveLimits(api: Parameters<typeof submitPolicy>[0], next: Policy, owner: string): Promise<{ ok: boolean; widened: boolean; text: string }> {
  const w = await pickedWallet();
  try {
    const r = await submitPolicy(api, w.ok ? w.eth : null, next, owner);
    if (r.ok) return { ok: true, widened: r.widened, text: r.widened ? `Saved. You signed the wider limits in ${w.ok ? w.name : "your wallet"}.` : "Saved. Your new limits apply now." };
    return { ok: false, widened: r.widened, text: `Not saved: ${friendly(r.reason ?? "refused", owner, w)}` };
  } catch (e) {
    return { ok: false, widened: true, text: `Not saved: ${(e as { code?: number }).code === 4001 ? `you rejected the signature in ${w.ok ? w.name : "your wallet"}` : friendly((e as Error).message, owner, w)}` };
  }
}

let unlistenWallet: (() => void) | null = null;

export async function renderLimits(root: HTMLElement, api: Api, onSaved: () => void, token: () => string | null = () => null): Promise<void> {
  unlistenWallet?.(); unlistenWallet = null;
  clear(root);
  void ensureWallets();   // so the words below can name the picked wallet, and saving does not wait for discovery
  let pr: PolicyResponse;
  try { pr = await api.policy(); } catch (e) { root.append(el("div", { class: "note stop" }, `Can't load your limits: ${(e as Error).message}`)); return; }
  const saved: Policy = pr.policy;
  const draft: Policy = structuredClone(saved);
  const reload = () => renderLimits(root, api, onSaved, token);
  let contacts: ContactRow[] = [];
  let usage: BudgetRow[] = [];
  let orders: PermissionRow[] | null = null;

  // ---------- spending caps: one card per token, three fields each
  const capFields: { kind: CapKind; token: Token; input: HTMLInputElement; box: HTMLElement; delta: HTMLElement }[] = [];
  const capsPane = el("div", { class: "stack", style: { gap: "16px" } });
  const drawCaps = () => {
    clear(capsPane);
    const keep = new Map(capFields.map((f) => [`${f.kind}|${f.token.address.toLowerCase()}`, f.input.value]));
    capFields.length = 0;
    for (const t of draft.tokens) {
      const fresh = !saved.tokens.some((x) => sameToken(x, t));
      const caps = el("div", { class: "caps" });
      for (const c of CAPS) {
        const id = uid("cap");
        const input = el("input", { id, inputMode: "decimal", autocomplete: "off", value: keep.get(`${c.kind}|${t.address.toLowerCase()}`) ?? human(draft, c.kind, t), placeholder: "0" }) as HTMLInputElement;
        const box = el("div", { class: "affix" }, input, el("span", { class: "unit-tag" }, t.symbol));
        const delta = el("div", { class: "delta", "aria-live": "polite" });
        input.addEventListener("input", update);
        capFields.push({ kind: c.kind, token: t, input, box, delta });
        caps.append(el("div", { class: "cap" },
          el("label", { class: "cap-name", for: id }, c.name), el("p", { class: "hint" }, c.hint(t.symbol)), box, delta));
      }
      const name = contractName(t.address);
      capsPane.append(el("section", { class: "card", "aria-label": `${t.symbol} limits` },
        el("div", { class: "card-head" }, el("span", { class: "tok" }, t.symbol.slice(0, 4)),
          el("div", { class: "grow" }, el("div", { class: "display", style: { fontSize: "var(--size-page)" } }, t.symbol),
            el("div", { class: "row", style: { gap: "10px" } }, /^0x0{40}$/i.test(t.address) ? el("span", { class: "hint" }, "Native ether") : addrLine(t.address),
              name && !/^0x0{40}$/i.test(t.address) ? el("span", { class: "hint" }, name) : null)),
          fresh ? label("check", "New: saved when you sign") : null),
        caps));
    }
    if (!draft.tokens.length) capsPane.append(el("div", { class: "card empty" }, el("div", { class: "display" }, "No tokens allowed"), "Add one under Tokens and contracts."));
  };

  // ---------- budgets
  const budgetsPane = el("div", { class: "stack", style: { gap: "16px" } });
  const budgetList = el("div", { class: "card" });
  let formOpen = false;
  const formHost = el("div");
  const newBtn = el("button", { type: "button", class: "sign" }, icon("plus"), "New budget") as HTMLButtonElement;
  newBtn.addEventListener("click", () => { formOpen = true; drawBudgetForm(); });
  const tokenOf = (addr: string) => draft.tokens.find((x) => x.address.toLowerCase() === addr.toLowerCase()) ?? saved.tokens.find((x) => x.address.toLowerCase() === addr.toLowerCase());
  const payeesOf = (b: Budget) => (b.contacts ?? (b.contact ? [b.contact] : [])).map((id) => contacts.find((c) => c.id === id)?.label ?? id.replace(/^contact:/, ""));
  const drawBudgets = () => {
    clear(budgetList);
    const now = draft.budgets ?? [];
    const gone = (saved.budgets ?? []).filter((b) => !now.some((x) => x.id === b.id));
    if (!now.length && !gone.length) {
      budgetList.append(el("div", { class: "empty" }, el("div", { class: "display" }, "No budgets yet"),
        el("p", { style: { maxWidth: "46ch" } }, "A budget is one limit shared by payees you pick, like “Dinners: 60 USDC a month for Alice and Bob”. Payments to them count against it, from the chat, an agent or a standing order.")));
    }
    for (const b of [...now, ...gone]) {
      const removed = gone.includes(b);
      const added = !removed && !(saved.budgets ?? []).some((x) => x.id === b.id);
      const t = tokenOf(b.token);
      const amt = t ? formatBase(b.amount, t.decimals) : b.amount;
      const u = usage.find((x) => x.id === b.id);
      const state = u?.window.kind === "fixed" && u.window.state !== "active" ? (u.window.state === "ended" ? "Ended" : "Not started") : null;
      const when = b.start && b.end ? windowText({ kind: "fixed", start: b.start, end: b.end }) : windowText({ kind: "rolling", periodDays: b.periodDays });
      const act = removed
        ? el("button", { type: "button", class: "sm", onclick: () => { draft.budgets = [...(draft.budgets ?? []), b]; drawBudgets(); update(); } }, icon("undo"), "Undo")
        : el("button", { type: "button", class: "quiet icon sm", "aria-label": `Remove budget ${b.label ?? b.category}`, title: "Remove",
          onclick: () => { draft.budgets = (draft.budgets ?? []).filter((x) => x.id !== b.id); drawBudgets(); update(); } }, icon("trash"));
      budgetList.append(el("div", { class: `budget${removed ? " removed" : ""}` },
        el("div", { class: "budget-top" },
          el("div", { class: "grow" },
            el("div", { class: "row", style: { gap: "10px" } }, el("span", { class: "display budget-name" }, b.label ?? b.category ?? "Budget"),
              added ? label("check", "New") : null, removed ? label("check", "Removed when you sign") : null, state ? label("query", state) : null),
            el("div", { class: "payee-picks", style: { marginTop: "8px", gap: "6px" } }, ...payeesOf(b).map((p) => el("span", { class: "chip" }, p)))),
          el("div", { class: "budget-amt" }, el("div", { class: "display" }, amt, " ", el("span", { class: "unit", style: { fontSize: "15px" } }, t?.symbol ?? "")),
            el("div", { class: "hint" }, when)),
          act),
        u && !removed ? meter(u.used, u.used, u.limit, u.hard) : null,
        el("div", { class: "budget-foot" },
          u && !removed ? el("span", null, el("strong", { style: { color: "var(--ink)" } }, `${u.used} ${u.token}`), ` used, ${u.remaining} left`) : null,
          el("span", null, b.hard ? "Over it: the payment is refused" : "Over it: you confirm by typing the amount"))));
    }
  };
  const drawBudgetForm = () => {
    clear(formHost);
    newBtn.hidden = formOpen;
    if (!formOpen) return;
    const ids = { n: uid("bn"), a: uid("ba"), d: uid("bd"), s: uid("bs"), e: uid("be") };
    const name = el("input", { id: ids.n, placeholder: "Groceries", maxLength: 40, autocomplete: "off" }) as HTMLInputElement;
    const amount = el("input", { id: ids.a, inputMode: "decimal", placeholder: "0.00", autocomplete: "off" }) as HTMLInputElement;
    const tok = el("select", { "aria-label": "Token" }) as HTMLSelectElement;
    for (const t of draft.tokens) tok.append(el("option", { value: t.address.toLowerCase() }, t.symbol));
    const picked = new Set<string>();
    const picks = el("div", { class: "payee-picks" });
    for (const c of contacts) {
      const b = el("button", { type: "button", class: "pick", "aria-pressed": "false" }, c.label);
      b.addEventListener("click", () => { if (picked.has(c.id)) picked.delete(c.id); else picked.add(c.id); b.setAttribute("aria-pressed", String(picked.has(c.id))); });
      picks.append(b);
    }
    if (!contacts.length) picks.append(el("p", { class: "hint" }, "Save a contact first (Contacts tab): a budget counts payments to people you saved."));
    const days = el("input", { id: ids.d, value: "30", inputMode: "numeric" }) as HTMLInputElement;
    const start = el("input", { id: ids.s, type: "date" }) as HTMLInputElement;
    const end = el("input", { id: ids.e, type: "date" }) as HTMLInputElement;
    const rolling = el("div", { class: "inline" }, el("label", { for: ids.d }, "Any"), days, el("span", null, "days in a row"));
    const fixed = el("div", { class: "inline", hidden: true }, el("label", { for: ids.s }, "From"), start, el("label", { for: ids.e }, "to"), end,
      // budget days run 00:00 to 24:00 UTC (shared/src/budgets.ts): in India a budget "for today" starts at 5:30 am (Budget test report)
      el("span", { class: "muted" }, "(UTC)"));
    const win = choice<"rolling" | "fixed">([["rolling", "Rolling window"], ["fixed", "Between two dates"]], "rolling", (v) => { rolling.hidden = v !== "rolling"; fixed.hidden = v !== "fixed"; }, "Budget period");
    const over = choice<"ask" | "block">([["ask", "Ask me to confirm"], ["block", "Refuse the payment"]], "ask", () => {}, "When a payment goes over");
    const err = el("p", { class: "err", role: "alert" });
    const add = el("button", { type: "button", class: "sign" }, "Add budget") as HTMLButtonElement;
    const cancel = el("button", { type: "button", class: "quiet" }, "Cancel");
    cancel.addEventListener("click", () => { formOpen = false; drawBudgetForm(); });
    add.addEventListener("click", () => {
      try {
        const b = newCategoryBudget(draft, {
          label: name.value, members: [...picked], token: draft.tokens.find((t) => t.address.toLowerCase() === tok.value), amountHuman: amount.value,
          window: win.get() === "rolling" ? { kind: "rolling", days: days.value } : { kind: "fixed", start: start.value, end: end.value }, hard: over.get() === "block",
        });
        draft.budgets = [...(draft.budgets ?? []), b];
        formOpen = false; drawBudgetForm(); drawBudgets(); update();
      } catch (e) { err.textContent = (e as Error).message; }
    });
    formHost.append(el("section", { class: "card", "aria-label": "New budget" },
      el("div", { class: "card-head" }, el("h3", null, "New budget"), el("span", { class: "hint" }, "Adding one only makes you stricter, so it applies at once when you save.")),
      el("div", { class: "card-body" },
        el("div", { class: "form-grid" },
          el("label", { class: "field", for: ids.n }, el("span", { class: "label-text" }, "Name"), name),
          el("div", { class: "field" }, el("label", { class: "label-text", for: ids.a }, "Amount"), el("div", { class: "affix" }, amount, tok)),
          el("div", { class: "field full" }, el("span", { class: "label-text" }, "Payees it covers"), picks),
          el("div", { class: "field" }, el("span", { class: "label-text" }, "Period"), win.bar, rolling, fixed),
          el("div", { class: "field" }, el("span", { class: "label-text" }, "When a payment would go over"), over.bar)),
        err),
      el("div", { class: "card-foot" }, el("span", { class: "grow" }), cancel, add)));
    name.focus();
  };
  budgetsPane.append(el("div", { class: "row", style: { justifyContent: "space-between" } },
    el("p", { class: "hint", style: { maxWidth: "60ch" } }, "Expenses you note in the chat (“add 12 USDC to groceries”) count too. The assistant never sorts payments into budgets: you pick the payees."), newBtn),
    formHost, budgetList);

  // ---------- standing orders (not part of the draft: cancelling one is a transaction, signed in the approval window)
  const ordersPane = el("div", { class: "card" });
  const drawOrders = () => {
    clear(ordersPane);
    if (orders === null) { ordersPane.append(el("div", { class: "empty" }, el("span", { class: "spin" }), "Loading")); return; }
    const live = orders.filter((p) => !p.revoked);
    if (!orders.length) {
      ordersPane.append(el("div", { class: "empty" }, el("div", { class: "display" }, "No standing orders"),
        el("p", { style: { maxWidth: "48ch" } }, "A standing order lets a payee be paid up to an amount every period, without asking each time. Ask in the chat (“pay Alice up to 20 USDC a week for a month”) and sign it in the approval window.")));
      return;
    }
    for (const p of [...live, ...orders.filter((x) => x.revoked)]) {
      const t = tokenOf(p.token);
      const amt = t ? formatBase(p.periodAmount, t.decimals) : p.periodAmount;
      const spent = t && p.spentThisPeriod !== undefined && /^\d+$/.test(p.spentThisPeriod) ? formatBase(p.spentThisPeriod, t.decimals) : null;
      const who = contacts.find((c) => c.address.toLowerCase() === p.payee.toLowerCase())?.label;
      const days = Math.round(p.periodSeconds / 86400);
      const nowS = Date.now() / 1000;
      const k = p.periodSeconds > 0 && nowS >= p.startTs ? Math.floor((nowS - p.startTs) / p.periodSeconds) : 0;
      const resets = new Date((p.startTs + (k + 1) * p.periodSeconds) * 1000);
      const ended = p.expiryTs <= nowS;
      const cancel = el("button", { type: "button", class: "void sm" }, "Cancel order") as HTMLButtonElement;
      cancel.addEventListener("click", async () => {
        cancel.disabled = true;
        try {
          const r = await api.revoke(p.id);
          const id = r.ok ? r.approval?.approvalId : undefined;
          if (!id) { toast(`Not cancelled: ${r.reason ?? "the wallet service returned nothing to sign"}`, "stop"); return; }
          const w = window.open(`${APPROVAL_ORIGIN}/#${id}`, "quayline-approval", "popup,width=600,height=900");
          toast(w ? "Sign the cancellation in the approval window" : `Pop-up blocked. Open ${APPROVAL_ORIGIN} to sign the cancellation.`);
        } catch (e) { toast(`Not cancelled: ${(e as Error).message}`, "stop"); }
        finally { cancel.disabled = false; }
      });
      ordersPane.append(el("div", { class: "order-card", style: p.revoked || ended ? { opacity: ".6" } : undefined },
        el("div", { class: "stack", style: { gap: "4px" } },
          el("div", { class: "eyebrow" }, "Pay ", who ?? "an unsaved address"),
          el("div", { class: "display" }, `${amt} `, el("span", { class: "unit", style: { fontSize: "16px" } }, t?.symbol ?? ""), el("span", { style: { font: "500 15px var(--font)", color: "var(--ink-3)" } }, days === 1 ? "  every day" : `  every ${days} days`)),
          addrLine(p.payee, 8, 6)),
        el("div", { class: "row", style: { justifyContent: "flex-end" } }, p.revoked ? label("stop", "Cancelled") : ended ? label("", "Ended") : label("ok", "Active"), p.revoked || ended ? null : cancel),
        !p.revoked && !ended && spent !== null ? el("div", { class: "full stack", style: { gap: "4px" } }, meter(spent, spent, amt, true),
          el("div", { class: "budget-foot" }, el("span", null, el("strong", { style: { color: "var(--ink)" } }, `${spent} of ${amt} ${t?.symbol ?? ""}`), " used this period"),
            el("span", null, `Resets ${resets.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`), el("span", null, `Ends ${new Date(p.expiryTs * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`))) : null,
        p.source === "agent" ? el("p", { class: "full hint" }, "Asked for by a connected agent. The agent can't pay from it; automatic payments are listed in the approval window.") : null,
        el("details", { class: "full" }, el("summary", { class: "small" }, "Technical details"), el("pre", { style: { marginTop: "8px" } }, JSON.stringify({ ...p, delegationJson: safeJson(p.delegationJson) }, null, 2)))));
    }
  };

  // ---------- tokens and contracts you allow, and swap slippage
  const tokensList = el("div", { class: "items" });
  const drawTokens = () => {
    clear(tokensList);
    const gone = saved.tokens.filter((t) => !draft.tokens.some((x) => sameToken(x, t)));
    for (const t of [...draft.tokens, ...gone]) {
      const removed = gone.includes(t), added = !removed && !saved.tokens.some((x) => sameToken(x, t));
      const native = /^0x0{40}$/i.test(t.address);
      const act = removed
        ? el("button", { type: "button", class: "sm", onclick: () => { draft.tokens.push(t); drawTokens(); drawCaps(); update(); } }, icon("undo"), "Undo")
        : el("button", { type: "button", class: "quiet icon sm", "aria-label": `Stop allowing ${t.symbol}`, title: "Stop allowing",
          onclick: () => { draft.tokens = draft.tokens.filter((x) => !sameToken(x, t)); drawTokens(); drawCaps(); update(); } }, icon("trash"));
      tokensList.append(el("div", { class: `item${removed ? " removed" : ""}${added ? " added" : ""}` }, el("span", { class: "tok sm" }, t.symbol.slice(0, 4)),
        el("div", { class: "grow" }, el("span", { class: "item-title" }, t.symbol),
          el("div", { class: "row", style: { gap: "10px" } }, native ? el("span", { class: "hint" }, "Native ether") : addrLine(t.address), el("span", { class: "hint" }, `${t.decimals} decimals`))),
        removed ? label("", "Removed when you save") : added ? label("check", "New") : null, act));
    }
  };
  const tokenForm = tokenAddForm(() => draft, (address) => api.inspectToken(address),
    (next) => { Object.assign(draft, next); drawTokens(); drawContracts(); drawCaps(); update(); toast(`Added to your draft. Set its limits under Spending caps.`, "ok"); },
    (s) => toast(s, "stop"));

  const contractsList = el("div", { class: "items" });
  const drawContracts = () => {
    clear(contractsList);
    const nowKeys = new Set(draft.contracts.map(contractKey));
    const gone = saved.contracts.filter((c) => !nowKeys.has(contractKey(c)));
    for (const c of [...draft.contracts, ...gone]) {
      const removed = gone.includes(c), added = !removed && !saved.contracts.some((x) => contractKey(x) === contractKey(c));
      const name = contractName(c.address, draft.tokens);
      const act = removed
        ? el("button", { type: "button", class: "sm", onclick: () => { draft.contracts.push(c); drawContracts(); update(); } }, icon("undo"), "Undo")
        : el("button", { type: "button", class: "quiet icon sm", "aria-label": "Stop allowing this contract", title: "Stop allowing",
          onclick: () => { draft.contracts = draft.contracts.filter((x) => contractKey(x) !== contractKey(c)); drawContracts(); update(); } }, icon("trash"));
      contractsList.append(el("div", { class: `item${removed ? " removed" : ""}${added ? " added" : ""}` },
        el("div", { class: "grow" }, el("span", { class: "item-title" }, name ?? "Unnamed contract"), addrLine(c.address, 10, 8),
          el("div", { class: "row", style: { gap: "6px", marginTop: "4px" } }, ...(c.selectors.length ? c.selectors.map((s) => el("span", { class: "chip mono", title: s }, selectorName(s) ?? s)) : [el("span", { class: "hint" }, "No functions")]))),
        removed ? label("", "Removed when you save") : added ? label("check", "New") : null, act));
    }
    if (!draft.contracts.length && !gone.length) contractsList.append(el("div", { class: "empty" }, "No contracts allowed: no token payment or swap can be sent."));
  };
  const cAddr = el("input", { placeholder: "0x… contract address", class: "mono", style: { flex: "1 1 280px" }, "aria-label": "Contract address", autocomplete: "off", spellcheck: false }) as HTMLInputElement;
  const cSel = el("input", { placeholder: "Functions: 0xa9059cbb, …", class: "mono", style: { flex: "1 1 200px" }, "aria-label": "Function selectors", autocomplete: "off", spellcheck: false }) as HTMLInputElement;
  const cAdd = el("button", { type: "button" }, "Add contract");
  cAdd.addEventListener("click", () => {
    try {
      if (!/^0x[0-9a-fA-F]{40}$/.test(cAddr.value.trim())) throw new Error("That contract address isn't valid: 0x and 40 hex digits.");
      const sels = parseSelectors(cSel.value);
      if (!sels.length) throw new Error("Name at least one function selector, for example 0xa9059cbb (transfer).");
      draft.contracts.push({ address: cAddr.value.trim() as `0x${string}`, selectors: sels });
      cAddr.value = ""; cSel.value = ""; drawContracts(); update();
    } catch (e) { toast((e as Error).message, "stop"); }
  });
  const slipId = uid("slip");
  const slippage = el("input", { id: slipId, value: ((saved.maxSlippageBps ?? 50) / 100).toString(), inputMode: "decimal", autocomplete: "off" }) as HTMLInputElement;
  const slipBox = el("div", { class: "affix", style: { width: "160px" } }, slippage, el("span", { class: "unit-tag" }, "%"));
  const slipDelta = el("div", { class: "delta" });
  slippage.addEventListener("input", update);

  const allowPane = el("div", { class: "stack", style: { gap: "16px" } },
    el("section", { class: "card", "aria-label": "Tokens you allow" },
      el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Tokens you allow"), el("p", { class: "hint" }, "Payments and swaps in any other token are refused."))),
      tokensList,
      el("div", { class: "card-foot", style: { display: "block" } }, el("div", { class: "label-text small", style: { fontWeight: "700", marginBottom: "8px", color: "var(--ink-2)" } }, "Add a token by its contract address. Its decimals and symbol are read from the contract."), tokenForm)),
    el("section", { class: "card", "aria-label": "Swaps" },
      el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Swaps"), el("p", { class: "hint" }, "Uniswap on Sepolia, only between tokens in your list. Testnet prices are not market prices."))),
      el("div", { class: "card-body" }, el("label", { class: "field", for: slipId }, el("span", { class: "label-text" }, "Most price slippage a swap may accept"), slipBox, slipDelta))),
    el("section", { class: "card", "aria-label": "Contracts you allow" },
      el("div", { class: "card-head" }, el("div", { class: "grow" }, el("h3", null, "Contracts you allow"), el("p", { class: "hint" }, "Contract calls go only to these addresses, and only to the functions listed."))),
      contractsList,
      el("details", { class: "card-foot", style: { display: "block" } }, el("summary", { class: "small" }, "Add a contract (advanced)"),
        el("div", { class: "form-row", style: { marginTop: "10px" } }, cAddr, cSel, cAdd))));

  // ---------- the draft, what changed, and saving
  let fieldErrors = 0;
  /** The draft with the cap fields and slippage applied. Bad fields are marked and left at their saved value. */
  const next = (): Policy => {
    let p: Policy = structuredClone(draft);
    fieldErrors = 0;
    for (const f of capFields) {
      const v = f.input.value.trim();
      const was = saved.tokens.some((x) => sameToken(x, f.token)) ? human(saved, f.kind, f.token) : null;
      let ok = true;
      try { p = setCapHuman(p, f.kind, f.token, v === "" ? "0" : v); } catch { ok = false; fieldErrors++; }
      const now = v === "" ? "0" : v;
      f.box.classList.toggle("bad", !ok);
      const changed = ok && was !== null && num(now) !== num(was);
      const raise = changed && num(now) > num(was!);
      f.box.classList.toggle("raise", raise); f.box.classList.toggle("changed", changed && !raise);
      f.delta.className = `delta${!ok ? " bad" : raise ? " raise" : changed ? " lower" : ""}`;
      f.delta.replaceChildren(!ok ? "Not a number this token can hold" : changed ? el("span", null, el("s", null, was), ` → ${now}  ·  ${raise ? "needs your signature" : "applies at once"}`)
        : num(now) === 0 ? `0 refuses every ${f.token.symbol} payment${f.kind === "newRecipientCap" ? " to a new payee" : ""}` : "");
    }
    const sv = slippage.value.trim();
    const pct = Number(sv);
    const slipOk = /^\d{1,2}(\.\d{1,2})?$/.test(sv) && pct <= 10;
    if (slipOk) p.maxSlippageBps = Math.round(pct * 100); else fieldErrors++;
    const was = (saved.maxSlippageBps ?? 50) / 100;
    slipBox.classList.toggle("bad", !slipOk); slipBox.classList.toggle("raise", slipOk && pct > was); slipBox.classList.toggle("changed", slipOk && pct < was);
    slipDelta.className = `delta${!slipOk ? " bad" : pct > was ? " raise" : pct < was ? " lower" : ""}`;
    slipDelta.textContent = !slipOk ? "Between 0 and 10, at most 2 decimals" : pct !== was ? `${was} % → ${pct} %  ·  ${pct > was ? "needs your signature" : "applies at once"}` : "";
    return p;
  };
  const changes = (p: Policy): Change[] => {
    const out: Change[] = [];
    for (const t of p.tokens) {
      if (!saved.tokens.some((x) => sameToken(x, t))) { out.push({ text: `Allow ${t.symbol}`, raise: true }); continue; }
      for (const c of CAPS) {
        const a = human(saved, c.kind, t), b = human(p, c.kind, t);
        if (num(a) !== num(b)) out.push({ text: `${t.symbol} ${c.name.toLowerCase()}: ${a} → ${b}`, raise: num(b) > num(a) });
      }
    }
    for (const t of saved.tokens) if (!p.tokens.some((x) => sameToken(x, t))) out.push({ text: `Stop allowing ${t.symbol}`, raise: false });
    for (const b of p.budgets ?? []) if (!(saved.budgets ?? []).some((x) => x.id === b.id)) out.push({ text: `New budget: ${b.label ?? b.category}`, raise: false });
    for (const b of saved.budgets ?? []) if (!(p.budgets ?? []).some((x) => x.id === b.id)) out.push({ text: `Remove budget: ${b.label ?? b.category}`, raise: true });
    const pk = new Set(p.contracts.map(contractKey)), sk = new Set(saved.contracts.map(contractKey));
    for (const c of p.contracts) if (!sk.has(contractKey(c))) out.push({ text: `Allow contract ${contractName(c.address, p.tokens) ?? short(c.address)}`, raise: true });
    for (const c of saved.contracts) if (!pk.has(contractKey(c))) out.push({ text: `Stop allowing contract ${contractName(c.address, p.tokens) ?? short(c.address)}`, raise: false });
    const a = saved.maxSlippageBps ?? 50, b = p.maxSlippageBps ?? 50;
    if (a !== b) out.push({ text: `Swap slippage: ${a / 100} % → ${b / 100} %`, raise: b > a });
    return out;
  };

  const barWhat = el("strong");
  const barWhy = el("span");
  const barList = el("ul");
  const discard = el("button", { type: "button" }, "Discard") as HTMLButtonElement;
  const save = el("button", { type: "button", class: "primary" }, "Save") as HTMLButtonElement;
  const bar = el("div", { class: "changebar", hidden: true, role: "region", "aria-label": "Unsaved changes" },
    el("div", { class: "what" }, barWhat, barWhy), discard, save, el("details", null, el("summary", null, "See every change"), barList));
  let serverWidening: boolean | null = null;
  let checkSeq = 0;
  let shownRaise = false;
  /** The bar's words and the save button, naming the picked wallet when the change needs its signature. */
  function signWords(raise: boolean) {
    shownRaise = raise;
    const name = walletName();
    barWhy.className = raise ? "raise" : "";
    barWhy.textContent = fieldErrors ? "A field holds something that isn't an amount." : raise ? `This widens what the assistant may do, so ${name} asks you to sign it.` : "These only make you stricter. They apply at once.";
    save.textContent = raise ? `Sign in ${name} and save` : "Save";
    save.classList.toggle("raise", raise);
  }
  function update() {
    const p = next();
    const cs = changes(p);
    bar.hidden = cs.length === 0 && fieldErrors === 0;
    const raise = serverWidening ?? cs.some((c) => c.raise);
    barWhat.textContent = fieldErrors ? "Fix the marked field first" : `${cs.length} unsaved change${cs.length === 1 ? "" : "s"}`;
    signWords(raise);
    barList.replaceChildren(...cs.map((c) => el("li", { class: c.raise ? "raise" : "" }, el("i"), c.text)));
    save.disabled = fieldErrors > 0;
    tabs.refresh();
    // ask the orchestrator (the authority) whether this draft widens, so the button says the truth
    const seq = ++checkSeq;
    serverWidening = null;
    if (cs.length && !fieldErrors) void api.policyMessage(p).then((m) => { if (seq !== checkSeq) return; serverWidening = m.widening; signWords(m.widening); }).catch(() => {});
  }
  discard.addEventListener("click", () => { void reload(); });
  save.addEventListener("click", async () => {
    save.disabled = true; discard.disabled = true;
    const p = next();
    const r = await saveLimits(api, p, pr.owner);
    if (r.ok) { toast(r.text, "ok"); onSaved(); await reload(); return; }
    toast(r.text, "stop", 7000);
    save.disabled = fieldErrors > 0; discard.disabled = false;
  });

  // ---------- page
  const raiseRule = el("span", null, el("i", { class: "raise" }));
  const raiseRuleText = () => raiseRule.replaceChildren(el("i", { class: "raise" }), `Raising needs your signature in ${walletName()}`);
  raiseRuleText();
  const panes: Record<Tab, HTMLElement> = { caps: capsPane, budgets: budgetsPane, orders: ordersPane, allow: allowPane };
  const host = el("div", { class: "stack", style: { gap: "16px" } });
  const tabs = segTabs<Tab>([
    { key: "caps", label: "Spending caps" },
    { key: "budgets", label: "Budgets", count: () => (draft.budgets ?? []).length },
    { key: "orders", label: "Standing orders", count: () => orders?.filter((p) => !p.revoked && p.expiryTs > Date.now() / 1000).length ?? null },
    { key: "allow", label: "Tokens and contracts" },
  ], (k) => { lastTab = k; host.replaceChildren(panes[k]); }, "Limits sections");

  root.append(
    el("div", { class: "page-title" }, el("h1", { class: "display" }, "Limits"),
      el("p", null, "What the assistant may prepare at all. Anything outside these is refused before it ever reaches you.")),
    el("div", { class: "row", style: { justifyContent: "space-between", gap: "12px 20px" } }, tabs.bar,
      el("div", { class: "rules" }, el("span", null, el("i", { class: "lower" }), "Lowering applies at once"), raiseRule)),
    host, bar);
  // the person picked another wallet (or discovery finished): the words name the new one
  unlistenWallet = onWalletChange(() => { if (root.isConnected) { signWords(shownRaise); raiseRuleText(); } });

  drawCaps(); drawBudgets(); drawOrders(); drawTokens(); drawContracts();
  tabs.select(lastTab);
  update();
  void api.contacts().then((cs) => { contacts = cs; drawBudgets(); drawOrders(); if (formOpen) drawBudgetForm(); }).catch(() => {});
  void budgetsApi(token).list().then((rows) => { usage = rows; drawBudgets(); }).catch(() => {});
  void api.permissions().then((ps) => { orders = ps; drawOrders(); tabs.refresh(); }).catch((e) => { orders = []; ordersPane.replaceChildren(el("div", { class: "note stop" }, (e as Error).message)); });
}

/** The protocol layer's English is for developers; say it for a person, naming the picked wallet. */
export function friendly(reason: string, owner: string, w: PickedWallet): string {
  const name = w.ok ? w.name : "your wallet";
  const m = reason.match(/connected account (0x[0-9a-fA-F]{40}) is not the owner/);
  if (m) return `${name} is on ${short(m[1]!)}, but your limits belong to ${short(owner)}. Switch accounts in ${name}, or change the account on the Account page.`;
  if (/no wallet is selected or detected/.test(reason)) return `raising a limit needs your signature. ${w.ok ? "Your wallet did not answer." : w.reason}`;
  return reason;
}

function safeJson(s: string): unknown { try { return JSON.parse(s); } catch { return s; } }
