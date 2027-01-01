// History (V-045): four views, clearly apart.
//   Paid through this app  : payments made with this app (local records: spend ledger + audit log), for as long as they are kept
//   All wallet activity    : everything the wallet did on chain, also outside this app (Blockscout, asked only when you open it)
//   NFTs                   : what the wallet holds, most recent first (Blockscout); images load only when you press the button
//   Decision log           : the redacted audit lines (what was asked, what your limits decided, what you signed, who was told what)
// Blockscout data is untrusted: names are shown as text with a marker, a counterparty is a saved contact only on an exact address
// match, and look-alike addresses, fake copies of your tokens and zero-value transfers are flagged.
import { el, clear } from "../../lib/dom.ts";
import { label } from "../../lib/cheque.ts";
import { icon } from "../../lib/icons.ts";
import type { Api } from "../../lib/proto.ts";
import {
  FRAMEWORK_STATUS, amountText, assetText, directionText, frameworkWho, imageNotice, nftTitle, short, shortId, sourceText, warnings, when,
  type HistoryApi, type NftView, type WalletEntry,
} from "../../lib/history.ts";

const KIND: Record<string, [Parameters<typeof label>[0], string]> = {
  ALLOW: ["ok", "Cleared"], CONFIRM: ["check", "Needed signature"], CLARIFY: ["query", "Question"], DENY: ["stop", "Refused"],
  SECRET_BLOCKED: ["stop", "Secret stopped"], REFUSED: ["stop", "Refused"],
};

/** What was asked for, in words. The action names are the Intent's closed set (shared/types.ts); anything new is shown as is. */
const ACTION: Record<string, string> = {
  transfer: "Send", grant_allowance: "Standing order", revoke_allowance: "Cancel standing order", siwe: "Sign in",
  explain_balance: "Balance check", explain_tx: "Explain a transaction", explain_signature: "Explain a signature", clarify: "Question",
};
const who = (to: string, names: Map<string, string>) => names.get(to) ?? (/^0x[0-9a-fA-F]{40}$/.test(to) ? `${to.slice(0, 6)}…${to.slice(-4)}` : to.replace(/^contact:/, ""));
function asked(mp: NonNullable<Awaited<ReturnType<Api["audit"]>>[number]["model_proposed"]>, names: Map<string, string>): string {
  const verb = ACTION[mp.action] ?? mp.action.replace(/_/g, " ");
  const amt = mp.amount ? ` ${mp.amount}${mp.token ? ` ${mp.token}` : ""}` : "";
  const to = mp.to ? ` ${mp.action === "transfer" ? "to" : "for"} ${who(mp.to, names)}` : "";
  return `${verb}${amt}${to}`;
}
const outcomeOf = (l: Awaited<ReturnType<Api["audit"]>>[number]) =>
  l.signed ? el("span", { class: "label ok" }, "Signed") : l.verdict?.rule === "USER_REJECTED" ? el("span", { class: "label" }, "Voided")
    : l.user_authorised ? el("span", { class: "label check" }, "Approved") : el("span", { class: "muted" }, "—");

type View = "framework" | "wallet" | "nfts" | "log";
const VIEWS: [View, string][] = [["framework", "Paid through this app"], ["wallet", "All wallet activity"], ["nfts", "NFTs"], ["log", "Decision log"]];
let current: View = "framework";

const table = (head: string[], body: HTMLElement) => el("div", { class: "table" }, el("table", null, el("thead", null, el("tr", null, ...head.map((x) => el("th", null, x)))), body));
const hashCell = (h: string | null) => (h ? el("span", { class: "mono small", title: h }, short(h)) : el("span", { class: "muted" }, "—"));
const untrustedMark = () => el("span", { class: "small muted", title: "Written by whoever made this token or NFT. Not checked." }, " (name set by its creator)");

export async function renderHistory(root: HTMLElement, api: Api, history?: HistoryApi): Promise<void> {
  clear(root);
  const body = el("div", { class: "stack" });
  const tabs = el("div", { class: "row", role: "tablist", "aria-label": "Which history" });
  const draw = () => {
    clear(tabs);
    for (const [v, text] of VIEWS) {
      if (v !== "framework" && v !== "log" && !history) continue;
      const b = el("button", { type: "button", role: "tab", class: v === current ? "" : "quiet", "aria-selected": v === current ? "true" : "false" }, text);
      b.addEventListener("click", () => { current = v; draw(); });
      tabs.append(b);
    }
    void show(body, current, api, history);
  };
  const refresh = el("button", { type: "button" }, icon("refresh"), "Refresh");
  refresh.addEventListener("click", () => draw());
  root.append(el("div", { class: "page-title" }, el("div", { class: "row", style: { justifyContent: "space-between", alignItems: "flex-end" } }, el("h1", { class: "display" }, "History"), refresh),
    el("p", null, "Two separate histories: the payments you made through this app, and everything your wallet did on chain, also outside this app.")),
    tabs, body);
  draw();
}

async function show(body: HTMLElement, v: View, api: Api, h?: HistoryApi): Promise<void> {
  // each view draws into its own box: a slow lookup that finishes after the user switched tabs writes into a detached box, not over the new tab
  const box = el("div", { class: "stack" });
  body.replaceChildren(box);
  box.append(el("p", { class: "small muted" }, "Loading…"));
  try {
    if (v === "framework" && h) await framework(box, h);
    else if (v === "wallet" && h) await wallet(box, h);
    else if (v === "nfts" && h) await nfts(box, h);
    else await log(box, api);
  } catch (e) { clear(box); box.append(el("div", { class: "note stop" }, (e as Error).message)); }
}

// ---------------------------------------------------------------------------------------------- paid through this app
async function framework(body: HTMLElement, h: HistoryApi): Promise<void> {
  const v = await h.framework();
  clear(body);
  body.append(el("div", { class: "note info" }, v.coverage.text, v.coverage.oldestLedger ? ` Oldest payment on record: ${when(v.coverage.oldestLedger)}.` : ""));
  if (!v.entries.length) { body.append(el("div", { class: "panel muted" }, "No payments through this app are on record.")); return; }
  const tbody = el("tbody");
  for (const e of v.entries) {
    const st = FRAMEWORK_STATUS[e.status];
    tbody.append(el("tr", null,
      el("td", { class: "small", style: { whiteSpace: "nowrap" } }, when(e.time)),
      el("td", null, e.action === "payment" ? "Payment" : e.action === "swap" ? "Swap" : "Standing order payment", el("div", { class: "small muted" }, sourceText(e.source))),
      el("td", { class: "num", style: { whiteSpace: "nowrap" } }, `${e.amount} ${e.token}`),
      el("td", null, e.counterparty.contact ? el("strong", null, e.counterparty.contact.label) : null,
        e.counterparty.address ? el("div", { class: "mono small", style: { wordBreak: "break-all" } }, e.counterparty.address) : el("span", { class: "muted" }, frameworkWho(e))),
      el("td", null, e.mode === "B" ? "Standing order (B)" : e.mode === "A" ? "Your wallet (A)" : "—"),
      el("td", { title: e.rule ?? "" }, el("span", { class: `label ${st.tone}` }, st.text), e.rule ? el("div", { class: "small muted" }, e.rule) : null),
      el("td", null, hashCell(e.txHash))));
  }
  body.append(table(["When", "What", "Amount", "To", "How", "Status", "Transaction"], tbody));
}

// ---------------------------------------------------------------------------------------------- all wallet activity
async function wallet(body: HTMLElement, h: HistoryApi): Promise<void> {
  const tbody = el("tbody");
  const more = el("button", { type: "button" }, "Show older");
  const head = el("div", { class: "note info" });
  let next: string | null = null;
  const load = async (cursor: string | null) => {
    more.disabled = true;
    const p = await h.wallet(cursor);
    head.textContent = `From Blockscout, the public Sepolia explorer, for ${p.account} (looked up ${p.via === "tor" ? "through Tor" : "directly: Blockscout saw your IP address"}). ` +
      "Anyone can send tokens to your wallet, so names here are whatever their creators chose, and an address that looks like a contact may not be one. Never copy an address from this list." +
      (p.skipped ? ` ${p.skipped} item(s) Blockscout sent could not be read and are left out.` : "");
    for (const e of p.entries) tbody.append(row(e));
    next = p.next; more.disabled = !next; more.hidden = !next;
    if (!tbody.children.length) tbody.append(el("tr", null, el("td", { colSpan: 6, class: "muted" }, "No on-chain activity for this wallet.")));
  };
  more.addEventListener("click", () => { void load(next).catch((e) => { more.disabled = false; head.textContent = (e as Error).message; }); });
  await load(null);
  clear(body);
  body.append(head, table(["When", "", "Asset", "Amount", "Other side", "Transaction"], tbody), el("div", null, more));
}
function row(e: WalletEntry): HTMLElement {
  const w = warnings(e);
  const cp = e.counterparty;
  return el("tr", null,
    el("td", { class: "small", style: { whiteSpace: "nowrap" } }, when(e.time), e.status === "failed" ? el("div", { class: "label stop" }, "Failed") : null),
    el("td", null, el("strong", null, directionText(e)), e.viaApp ? el("div", { class: "label ok", title: "This transaction is one of the payments made through this app" }, "Through this app") : null),
    el("td", null, assetText(e), e.asset.kind === "token" && !e.asset.listed ? untrustedMark() : null,
      e.asset.address ? el("div", { class: "mono small muted", title: e.asset.address }, short(e.asset.address)) : null),
    el("td", { class: "num" }, amountText(e)),
    el("td", null, cp?.contact ? el("strong", null, cp.contact.label) : null,
      cp ? el("div", { class: "mono small", style: { wordBreak: "break-all" } }, cp.address) : el("span", { class: "muted" }, "contract creation"),
      ...w.map((x) => el("div", { class: "note stop small", style: { marginTop: "6px" } }, x))),
    el("td", null, hashCell(e.txHash)));
}

// ---------------------------------------------------------------------------------------------- NFTs
async function nfts(body: HTMLElement, h: HistoryApi): Promise<void> {
  const v = await h.nfts();
  clear(body);
  body.append(el("div", { class: "note info" }, `From Blockscout (looked up ${v.via === "tor" ? "through Tor" : "directly: Blockscout saw your IP address"}). Ownership is Blockscout's claim; names and pictures are set by whoever made the NFT. Pictures load only when you ask, because the site that hosts one sees who loads it.`,
    v.truncated ? " You hold more NFTs than are shown here." : ""));
  if (v.mostRecent) body.append(el("section", { class: "section" }, el("h2", null, "Most recent"), card(v.mostRecent)));
  else if (v.mostRecentNote) body.append(el("p", { class: "small muted" }, v.mostRecentNote));
  if (!v.holdings.length) return;
  const list = el("div", { class: "stack" });
  // mostRecent and its holdings entry are separate objects after JSON parsing: compare the NFT itself, not the object
  const same = (a: NftView, b: NftView | null | undefined) => !!b && a.collection.address.toLowerCase() === b.collection.address.toLowerCase() && a.tokenId === b.tokenId;
  for (const n of v.holdings) if (!same(n, v.mostRecent)) list.append(card(n));
  body.append(el("section", { class: "section" }, el("h2", null, `All (${v.holdings.length})`), list));
}
function card(n: NftView): HTMLElement {
  const img = el("div");
  const notice = imageNotice(n);
  if (notice && n.untrusted.imageUrl) {
    const b = el("button", { type: "button", class: "quiet small" }, notice);
    b.addEventListener("click", () => {
      // only now, on the user's click: no referrer, no cookies, lazy decode
      img.replaceChildren(el("img", { src: n.untrusted.imageUrl!, alt: "", referrerPolicy: "no-referrer", decoding: "async", style: { maxWidth: "200px", maxHeight: "200px", borderRadius: "8px" } }));
    });
    img.append(b);
  }
  const c = n.collection;
  return el("div", { class: "panel" },
    el("div", { class: "row", style: { justifyContent: "space-between" } }, el("strong", null, nftTitle(n), n.untrusted.name ? untrustedMark() : null), el("span", { class: "label" }, c.standard)),
    el("div", { class: "small" }, "Collection: ", c.untrusted.name ?? c.untrusted.symbol ?? "unnamed", c.untrusted.name || c.untrusted.symbol ? untrustedMark() : null,
      el("div", { class: "mono small muted", style: { wordBreak: "break-all" } }, c.address)),
    el("div", { class: "small" }, `Token id ${shortId(n.tokenId)}`, n.amount !== "1" ? `, ${n.amount} held` : "", n.receivedAt ? `, received ${when(n.receivedAt)}` : ""),
    c.impersonates ? el("div", { class: "note stop small" }, `Claims to be ${c.impersonates}, which is one of your tokens: it is not.`) : null,
    c.flagged ? el("div", { class: "note stop small" }, "Blockscout marks this collection as a likely scam.") : null,
    n.untrusted.description ? el("p", { class: "small muted" }, n.untrusted.description) : null,
    img);
}

// ---------------------------------------------------------------------------------------------- decision log (audit lines)
async function log(body: HTMLElement, api: Api): Promise<void> {
  let lines: Awaited<ReturnType<Api["audit"]>> = [];
  const names = new Map<string, string>();
  const [l, cs] = await Promise.all([api.audit(100), api.contacts().catch(() => [])]);
  lines = l;
  for (const c of cs) { names.set(c.id, c.label); names.set(c.address.toLowerCase(), c.label); }
  clear(body);
  body.append(el("p", { class: "small muted" }, "One line per action, with names and addresses redacted: what was asked, what your limits decided, what you signed, and who was told what."));
  if (!lines.length) { body.append(el("div", { class: "panel muted" }, "Nothing yet. Actions appear here after your first message.")); return; }
  const tbody = el("tbody");
  for (const l of lines) {
    const v = l.verdict;
    const mp = l.model_proposed;
    const k = v ? KIND[v.kind] ?? ["stop", v.kind] : null;
    tbody.append(el("tr", null,
      el("td", { class: "mono small", style: { whiteSpace: "nowrap" } }, new Date(l.ts).toLocaleTimeString()),
      el("td", null, mp ? asked(mp, names) : l.signed ? "Signature recorded" : el("span", { class: "muted" }, "—"),
        (l as { source?: string }).source === "agent" ? el("div", { class: "small muted" }, "via your agent") : (l as { source?: string }).source === "scheduler" ? el("div", { class: "small muted" }, "automatic payment") : null),
      el("td", { title: v?.rule ?? "" }, k ? el("div", { class: "stack", style: { gap: "4px", alignItems: "flex-start" } }, label(...k), el("span", { class: "small muted" }, v!.reason)) : el("span", { class: "muted" }, "—")),
      el("td", { style: { whiteSpace: "nowrap" } }, outcomeOf(l)),
      el("td", null, el("details", null, el("summary", { class: "small" }, "Raw"), el("pre", { style: { marginTop: "8px" } }, JSON.stringify(l, null, 2))))));
  }
  body.append(table(["Time", "What", "Decision", "Outcome", ""], tbody));
}
