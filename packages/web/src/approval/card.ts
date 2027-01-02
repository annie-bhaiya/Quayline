// One approval, drawn as a cheque. Every value comes from the orchestrator's decoded view, never from model text
// (modelProposed is shown only in a disclosure, labelled as not trusted).
import { el, uid, type Kid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { addressGrid, cheque, facts, stamp, sumEl, type ChequeSpec } from "../lib/cheque.ts";
import { meter, windowText, type BudgetImpact } from "../lib/budgets.ts";
import { amountInWords, splitAmount } from "../lib/words.ts";
import { swapCheque, swapFacts, swapHeadline, swapTitle } from "./swap.ts";   // V-047
import {
  addressDiff, confirmMatches, contactText, documentWarnings, fmtCountdown, renderCalldata, secondsLeft, shortAddr, sourceText,
  type ApprovalView, type DocumentOrigin, type Prov,
} from "../lib/proto.ts";
import { buildNftCard } from "./nftCard.ts";
import { categoryOf } from "../lib/category.ts";   // V-044
import { modeBView, signLabel, type ModeBCheck, type ModeBState } from "../lib/wallet.ts";

export interface CardHandlers {
  approve(view: ApprovalView, typed: string | undefined, opts: { acceptSchedule?: boolean; typedAmount?: string; category?: string }, progress: (s: string) => void): Promise<{ ok: boolean; text: string }>;
  reject(view: ApprovalView): Promise<{ ok: boolean; text: string }>;
  /** Standing orders (Mode B): may the chosen wallet sign this grant? (MetaMask with ERC-7715 support.) Absent: not checked upfront. */
  modeB?(view: ApprovalView): Promise<ModeBCheck>;
  /** The chosen wallet's name, for the sign button and progress words. Absent: "your wallet". */
  walletName?(): string;
}
export interface Card {
  root: HTMLElement; tick(): void; busy(): boolean;
  setOpen(open: boolean): void; isOpen(): boolean;
  /** Signed or voided: kept as a receipt line. */
  isDone(): boolean;
  /** The person has started typing or ticking in it: never fold it under them. */
  isDirty(): boolean;
  /** The person picked another wallet: re-check what depends on it (Mode B). */
  walletChanged?(): void;
}

const sentence = (s: string): string => { const t = s.trim(); return t ? t[0]!.toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? "" : ".") : ""; };
const isSepolia = (id: number) => id === 11155111;

const PROV: Record<Prov, { tone: "ok" | "check" | "stop"; text: string }> = {
  ADDRESS_BOOK: { tone: "ok", text: "Saved in your address book" },
  ENS_VERIFIED: { tone: "ok", text: "ENS name, checked both ways" },
  USER_TYPED: { tone: "check", text: "Typed by you, not in your address book" },
  UNTRUSTED: { tone: "stop", text: "Came from untrusted content, not from you" },
};

function kindTitle(v: ApprovalView): string {
  if (v.swap) return swapTitle(v.swap);
  if (v.kind === "grant") return v.schedule ? "Standing order with automatic payments" : "Standing order";
  if (v.kind === "siwe") return "Sign-in request";
  if (v.decoded.amount) return v.document ? "Payment from a document" : "Payment";
  return v.decoded.action === "revoke" || /revoke|disable/i.test(v.decoded.action) ? "Cancel a standing order" : "Contract call";
}

/** The digits the person types, as [start, length] into the 40 after 0x. */
function confirmKey(v: ApprovalView): [number, number] | undefined {
  const t = v.confirm.type.replace(/^amount\+/, "");
  if (t === "last4") return [36, 4];
  if (t === "segment" && Number.isInteger(v.confirm.start) && Number.isInteger(v.confirm.length)) return [v.confirm.start!, v.confirm.length!];
  return undefined;
}

/** One line under the cheque: where a document payment came from. The full account sits in the details. */
function documentLine(doc: DocumentOrigin): HTMLElement {
  const when = new Date(doc.addedAt);
  const at = Number.isNaN(when.getTime()) ? doc.addedAt : when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return el("p", { class: "ap-origin" },
    el("strong", null, `Read from ${doc.kind === "qr" ? "a QR code" : "an image"} you added at ${at}.`), " ",
    doc.payeeName !== null ? el("span", null, "It names ", el("q", null, doc.payeeName), doc.invoiceNo !== null ? `, invoice ${doc.invoiceNo}` : "", ". Printed, not verified.") : null);
}

/** Where every value of a document payment came from. Fields with the same source share one row. */
function documentFacts(doc: DocumentOrigin): HTMLElement {
  const src: [string, string][] = [["Network", sentence(sourceText("chain", doc.sources.chain))], ["Amount", sentence(sourceText("amount", doc.sources.amount))], ["Token", sentence(sourceText("token", doc.sources.token))]];
  const groups = new Map<string, string[]>();
  for (const [k, v] of src) groups.set(v, [...(groups.get(v) ?? []), k]);
  const join = (ks: string[]) => ks.length === 1 ? ks[0]! : `${ks.slice(0, -1).join(", ")} and ${ks.at(-1)!.toLowerCase()}`;
  const when = new Date(doc.addedAt);
  return facts([
    ["Read from", `${doc.kind === "qr" ? "A QR code" : "An image"} you added ${Number.isNaN(when.getTime()) ? doc.addedAt : when.toLocaleString()}`],
    ["File fingerprint", el("span", { class: "mono" }, doc.sha256Prefix)],
    ["Address as printed", el("span", { class: "mono wrap" }, doc.printedTo)],
    ["Contact", sentence(contactText(doc.contact, doc.previousPayments))],
    ...[...groups].map(([v, ks]) => [join(ks.map((k, i) => (i ? k.toLowerCase() : k))), v] as [string, Kid]),
    ["Name on the document", doc.payeeName !== null ? el("span", null, el("q", null, doc.payeeName), el("span", { class: "muted" }, ". Printed, not verified: anyone can print any name.")) : null],
    ["Invoice number", doc.invoiceNo !== null ? `${doc.invoiceNo} (printed, not verified)` : null],
    ["Ignored QR fields", doc.ignored.length ? `${doc.ignored.join(", ")}. The wallet sets gas itself.` : null],
  ]);
}

/** Everything that deserves a look before signing, as one callout instead of a stack of banners. */
function attention(tone: "stop" | "check", title: string, items: Kid[]): HTMLElement | null {
  const list = items.filter((x) => x !== null && x !== undefined && x !== false && x !== "");
  if (!list.length) return null;
  return el("div", { class: `attn ${tone}`, role: "note" },
    el("div", { class: "attn-title" }, icon("alert"), title),
    list.length === 1 ? el("p", null, list[0]) : el("ul", null, ...list.map((x) => el("li", null, x))));
}

/** The cheque for this approval. */
function chequeFor(v: ApprovalView, key: [number, number] | undefined): HTMLElement {
  if (v.swap) return swapCheque(v as ApprovalView & { swap: NonNullable<ApprovalView["swap"]> });
  const d = v.decoded;
  const net = isSepolia(d.chainId) ? "Sepolia" : `Chain ${d.chainId}`;
  const memo = (v.modelProposed as { memo?: string | null }).memo;
  const metaLeft: Kid = memo ? `Memo: ${memo} (stays on this device)` : "";

  // sign-in: no money moves
  if (v.kind === "siwe") {
    return cheque({ payto: "Sign in to", payee: d.siweDomain ?? "a website", who: { tone: "check", text: "Signing proves you own this account. No money moves." },
      stamp: stamp("check", "Needs your", "signature"), meta: ["", net] });
  }

  // standing order (grant)
  if (v.kind === "grant" && d.grant) {
    const g = d.grant;
    const { figures, unit } = splitAmount(g.periodAmount, d.token);
    const w = amountInWords(figures, unit);
    const every = g.periodDays === 1 ? "every day" : g.periodDays === 7 ? "every week" : `every ${g.periodDays} days`;
    const words = w ? `Up to ${w.replace(/ exactly$/, "").replace(/^./, (c) => c.toLowerCase())} ${every}` : null;
    const periods = Math.min(g.periods ?? 0, 10);
    const ends = new Date(g.expiryIso);
    const extra: Kid[] = [];
    if (periods) extra.push(el("div", { class: "periods", "aria-hidden": "true" },
      ...Array.from({ length: periods }, (_, i) => el("div", null, `Period ${i + 1}`, el("b", null, `≤${figures}`)))));
    extra.push(el("div", { class: "worst" },
      el("span", { class: "muted" }, `Ends ${Number.isNaN(ends.getTime()) ? g.expiryIso : ends.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`),
      g.worstCaseTotal ? el("span", null, "Worst case ", el("strong", null, g.worstCaseTotal), " in total") : null));
    const spec: ChequeSpec = {
      payto: "Standing order. Pay to", payee: d.toLabel ?? shortAddr(g.payee), who: d.toProv ? PROV[d.toProv] : undefined,
      stamp: v.agentGrant ? stamp("query", "Asked for by", "your agent") : stamp("check", "Needs your", "signature"),
      amount: figures, token: unit, per: `${every}`, words,
      bottom: [...extra, el("div", { style: { marginTop: "14px" } }, addressGrid(d.toChecksum ?? g.payee, { key, label: `Payee address ${d.toChecksum ?? g.payee}` }))],
    };
    return cheque(spec);
  }

  // lookalike: the request against the contact it imitates
  if (d.similarTo && d.toChecksum) {
    const a = d.toChecksum.slice(2).toLowerCase(), b = d.similarTo.address.slice(2).toLowerCase();
    const diff = (i: number) => a[i] !== b[i];
    return cheque({
      payee: "Unknown address", who: { tone: "stop", text: "Different from the saved address" }, tone: "stop",
      stamp: stamp("stop", "Not", d.similarTo.label), amount: d.amount, token: d.token, meta: [metaLeft, net],
      bottom: [
        el("div", { class: "bottom-label stop" }, "This request"),
        el("div", { class: "lookalike-address" }, addressGrid(d.toChecksum, { key, diff, label: `Address in this request ${d.toChecksum}` })),
        el("div", { class: "bottom-label", style: { marginTop: "10px" } }, `${d.similarTo.label} in your address book`),
        addressGrid(d.similarTo.address, { diff, dim: true, label: `${d.similarTo.label}: ${d.similarTo.address}` }),
        el("p", { class: "comparison-legend small muted" }, "Pink marks differences. Underlined characters are the ones to enter."),
      ],
    });
  }

  // payment, or another contract call
  const prov = d.toProv ? PROV[d.toProv] : undefined;
  const payee = d.toLabel ?? (d.toProv === "UNTRUSTED" ? "Untrusted address" : d.toChecksum ? "Unsaved address" : d.action);
  const st = v.verdict.kind === "ALLOW" ? stamp("ok", "Within your", "limits")
    : v.document ? stamp("check", "From a", "document") : stamp("check", "Needs your", "signature");
  return cheque({
    payto: d.amount ? "Pay to" : "Contract call", payee, who: prov, tone: d.toProv === "UNTRUSTED" ? "stop" : undefined, stamp: st,
    amount: d.amount, token: d.token, meta: [metaLeft, net],
    bottom: d.toChecksum ? [addressGrid(d.toChecksum, { key, label: `Recipient address ${d.toChecksum}` })] : [],
  });
}

/** Who and how much, for the folded header. */
/** The folded row's summary as [who, amount]: the payee may be cut short, the amount never is. */
function headlineParts(v: ApprovalView): [string, string] {
  if (v.swap) return [swapHeadline(v.swap), ""];
  const d = v.decoded;
  if (v.kind === "siwe") return [d.siweDomain ?? "a website", ""];
  const who = d.toLabel ?? (d.similarTo ? "Unknown address" : d.toChecksum ? shortAddr(d.toChecksum) : d.action);
  const amt = v.kind === "grant" && d.grant ? d.grant.periodAmount : d.amount ? `${d.amount} ${d.token ?? ""}`.trim() : "";
  return [who, amt];
}
function headline(v: ApprovalView): string {
  const [who, amt] = headlineParts(v);
  return amt ? `${who} · ${amt}` : who;
}

export function buildCard(v: ApprovalView, h: CardHandlers): Card {
  if (v.nft) return buildNftCard(v, h);   // V-046: NFT transfers have their own card (nftCard.ts)
  const d = v.decoded;
  const key = confirmKey(v);
  const combined = v.confirm.type === "amount+last4" || v.confirm.type === "amount+segment";
  const addrType = v.confirm.type.replace(/^amount\+/, "");
  const lookalike = !!(d.similarTo && d.toChecksum);
  let busy = false;
  let done: { ok: boolean; text: string } | null = null;
  let open = false;

  // ---- header: a button that folds the card; it always says what and how much
  const timer = el("span", { class: "ap-timer" });
  const headBtn = el("button", { type: "button", class: "ap-head", "aria-expanded": "false" },
    el("span", { class: "ap-kind" }, kindTitle(v)), sumEl(...headlineParts(v)), timer, el("span", { class: "ap-chev" }, icon("chevron")));
  const root = el("article", { class: "ap", id: `a-${v.approvalId}`, "aria-label": `${kindTitle(v)}: ${headline(v)}` }, headBtn);
  const body = el("div", { class: "ap-body" });
  const foot = el("div", { class: "ap-foot" });
  const receipt = el("div", { class: "ap-receipt", role: "status", hidden: true });
  root.append(body, foot, receipt);

  // ---- what deserves a look, in one place
  const contract = d.contract ?? v.tx?.to;
  const data = d.data ?? v.tx?.data;
  const cs = contract && data ? renderCalldata(d.chainId, contract, data) : null;
  const mismatch = !!(cs?.recipient && d.toChecksum && cs.recipient.toLowerCase() !== d.toChecksum.toLowerCase());
  if (mismatch && cs) {
    body.append(attention("stop", "Mismatch. Don't sign.", [`The contract call pays ${cs.recipient}, but this cheque shows ${d.toChecksum}.`])!);
  }
  if (lookalike) {
    const df = addressDiff(d.toChecksum!, d.similarTo!.address);
    const name=d.similarTo!.label;
    body.append(attention("stop", "Different address for " + name, [
      df ? df.differing + " of 40 characters differ. The first difference is at position " + (df.first + 1) + " after 0x." : "Check the complete address.",
      "If you meant to pay " + name + ", void this request and select the saved contact.",
    ])!);
  }
  // A document can also be a lookalike or a duplicate. Preserve every warning.
  {
    const untrusted = d.toProv === "UNTRUSTED";
    const items: Kid[] = [
      untrusted ? `The address came from ${v.document ? "a document" : "untrusted content (a document, a web page or the model)"}, not from your address book. Check every character against the source.` : null,
      ...v.warnings.map(sentence),
      ...(v.document ? documentWarnings(v.document.kind, v.document.warnings) : []),
      v.document?.duplicate ? el("span", null, el("strong", null, "Possible duplicate. "), v.document.duplicate) : null,
      contract && data && data !== "0x" && !cs && !v.swap ? "The contract call isn't recognised, so only its raw data can be shown (in the details)." : null,
    ];
    const a = attention(untrusted || v.document?.duplicate ? "stop" : "check", "Check before you sign", items);
    if (a) body.append(a);
  }

  body.append(chequeFor(v, key));
  // a stop-level warning marks the card even while it is folded
  if (body.querySelector(".attn.stop")) { root.classList.add("risk"); headBtn.querySelector(".ap-kind")!.append(el("span", { class: "ap-flag" }, mismatch ? "Recipient mismatch" : lookalike ? "Lookalike" : "Check address")); }
  if (v.document) body.append(documentLine(v.document));
  if (v.kind === "siwe" && d.siweMessage) body.append(el("div", { class: "stack" }, el("h3", null, "The exact message you sign"), el("pre", null, d.siweMessage)));
  if (v.kind === "grant" && v.agentGrant) body.append(el("div", { class: "note info" }, el("strong", null, "Asked for by a connected agent. "), v.agentGrant.summary));

  // the three things worth knowing at a glance
  const explained = !!body.querySelector(".attn");   // the callout already says why: don't say it twice
  body.append(el("dl", { class: "ap-glance" },
    v.verdict.reason && !explained ? el("div", null, el("dt", null, "Why you're asked"), el("dd", null, sentence(v.verdict.reason))) : null,
    budgetFacts(v),
    d.feeMaxEth ? el("div", null, el("dt", null, "Network fee"), el("dd", { class: "mono" }, `≤ ${d.feeMaxEth} ETH`)) : null,
    // V-043: how this payment reached the network while it was prepared
    v.network?.tor ? el("div", null, el("dt", null, "Prepared through Tor"), el("dd", null, `The Sepolia network provider saw a Tor address${v.network.exitIp ? ` (${v.network.exitIp})` : ""}, not your IP address. Your wallet sends the signed transaction through its own provider.`)) : null,
    v.publicFootprint.length ? el("div", null, el("dt", null, "Made public"), el("dd", null, v.publicFootprint.join(". ") + ".")) : null));

  // automatic payments proposed with the grant: an explicit opt-in, unticked
  let schedBox: HTMLInputElement | null = null;
  if (v.kind === "grant" && v.schedule) {
    const s = v.schedule;
    schedBox = el("input", { type: "checkbox", id: uid("autopay") }) as HTMLInputElement;
    body.append(el("section", { class: "optin" },
      el("h3", null, "Automatic payments"),
      el("p", { class: "small" }, `${s.amount} every ${s.everyDays === 1 ? "day" : `${s.everyDays} days`}, at most ${s.payments} payments and ${s.total} in total. First one ${s.firstAt}, or the next slot if you sign later.`),
      el("div", { class: "check" }, schedBox, el("label", { for: schedBox.id },
        el("strong", null, "Pay these automatically, without asking me each time"),
        el("span", null, "Each payment is still checked against this order's limit, your budgets, the daily limit and the on-chain caps. Signing needs this ticked; if you don't want automatic payments, void it.")))));
  }

  // ---- everything else, in one disclosure
  const tech: [string, Kid][] = [["Rule", el("span", { class: "mono" }, v.verdict.rule)], ["Approval id", el("span", { class: "mono wrap" }, v.approvalId)],
    ["Mode", v.mode === "B" ? "B (standing order)" : "A (one payment)"], ["Token contract", d.tokenAddress ? el("span", { class: "mono wrap" }, d.tokenAddress) : null],
    ["Nonce", d.nonce], ["Value (wei)", d.value], ["Contract", contract ? el("span", { class: "mono wrap" }, contract) : null], ["Descriptor", d.descriptor]];
  const sub = (title: string, ...kids: Kid[]) => el("section", { class: "ap-sub" }, el("h4", null, title), ...kids);
  body.append(el("details", { class: "ap-more" }, el("summary", null, "All details"),
    el("div", { class: "ap-more-body" },
      v.document ? sub("Where each value came from", documentFacts(v.document)) : null,
      v.swap ? sub("The swap", swapFacts(v.swap)) : null,
      cs ? sub("Contract call", el("p", { class: "small" }, cs.summary), cs.fields.length ? facts(cs.fields.map((f) => [f.label, el("span", { class: "mono wrap" }, f.value)])) : null) : null,
      sub(v.document ? "What was read, plus what the assistant added (not trusted)" : "What the assistant asked for (not trusted)", el("pre", null, JSON.stringify(v.modelProposed, null, 2))),
      sub("Technical", facts(tech), data ? el("pre", { style: { marginTop: "10px" } }, data) : null))));

  // ---- signature
  const typed = el("input", { type: "text", id: uid("sig"), autocomplete: "off", spellcheck: false, autocapitalize: "off" }) as HTMLInputElement;
  const amountIn = el("input", { type: "text", id: uid("sigamt"), autocomplete: "off", spellcheck: false, inputMode: "decimal", placeholder: "0.00" }) as HTMLInputElement;
  const hint = el("span", { class: "hint", "aria-live": "polite" });
  if (key) { typed.maxLength = key[1]; typed.placeholder = "·".repeat(key[1]); }
  if (addrType === "amount") { typed.inputMode = "decimal"; typed.placeholder = "0.00"; }
  // V-044: the category this payment is saved under (chat payments): pre-filled from the reason, the person may change or clear it
  const catChoice = categoryOf(v);
  const categoryIn = el("input", { type: "text", id: uid("cat"), autocomplete: "off", spellcheck: false, autocapitalize: "off", placeholder: "e.g. groceries" }) as HTMLInputElement;
  if (catChoice) {
    categoryIn.maxLength = 30; categoryIn.value = catChoice.suggested ?? "";
    const list = el("datalist", { id: uid("catlist") }, ...catChoice.known.map((k) => el("option", { value: k })));
    categoryIn.setAttribute("list", list.id);
    foot.append(el("label", { class: "sig-label", for: categoryIn.id }, "Save this payment under a category (optional; clear it to save none)"),
      el("div", { class: "sigline" }, el("div", { class: "line" }, categoryIn, list)));
  }
  const sigEls: HTMLElement[] = [];   // the signature fields: hidden with the sign button when this wallet may not sign it
  if (v.confirm.type !== "none") {
    const what = addrType === "amount" ? `Write the amount${d.token ? ` in ${d.token}` : ""} in figures`
      : addrType === "segment" ? `Type characters ${key![0] + 1} to ${key![0] + key![1]} after 0x (underlined above)`
        : "Type the last 4 characters of the address (filled in above)";
    if (combined) {
      sigEls.push(el("label", { class: "sig-label", for: amountIn.id }, el("span", { class: "sig-n" }, "1"), `Write the amount${d.token ? ` in ${d.token}` : ""} in figures`),
        el("div", { class: "sigline" }, el("div", { class: "line amount" }, el("span", { class: "x" }, "×"), amountIn)));
    }
    sigEls.push(el("label", { class: "sig-label", for: typed.id }, combined ? el("span", { class: "sig-n" }, "2") : null, what),
      el("div", { class: "sigline" }, el("div", { class: `line${addrType === "amount" ? " amount" : ""}` }, el("span", { class: "x" }, "×"), typed), hint));
    foot.append(...sigEls);
  }
  const name = () => h.walletName?.() ?? "your wallet";
  const signBtn = el("button", { class: "sign lg", type: "button" }, signLabel(v.kind, name())) as HTMLButtonElement;
  // Mode B gate (standing orders): asked before the sign button is offered; refused -> no sign button, the reason instead, Void stays
  let modeB: ModeBState = { state: v.kind === "grant" && h.modeB ? "checking" : "n/a" };
  const modeBNote = el("div", { class: "note", role: "status" });
  const modeBRetry = el("button", { class: "quiet", type: "button" }, "Connect and check again") as HTMLButtonElement;
  const voidBtn = el("button", { class: lookalike ? "void-solid lg" : "void lg", type: "button" }, lookalike ? "Void this payment" : "Void") as HTMLButtonElement;
  const status = el("div", { class: "ap-status", role: "status" });
  if (lookalike) {
    // the safe choice is the big one; signing anyway sits behind an explicit disclosure
    const rest = Array.from(foot.children);
    foot.replaceChildren(voidBtn, el("details", { class: "risk-override" }, el("summary", null, "I know this address and still want to pay it"),
      el("div", { class: "stack", style: { marginTop: "12px" } }, ...rest, el("div", { class: "ap-actions" }, signBtn))), status);
  } else {
    foot.append(el("div", { class: "ap-actions" }, voidBtn, signBtn), status);
  }
  if (v.kind === "grant" && h.modeB) foot.insertBefore(el("div", { class: "stack" }, modeBNote, modeBRetry), foot.firstChild);
  const checkModeB = async () => {
    if (!(v.kind === "grant" && h.modeB)) return;
    modeB = { state: "checking" }; tick();
    const r: ModeBCheck = await h.modeB(v).catch((e) => ({ ok: false as const, reason: `The wallet check failed: ${(e as Error).message}` }));
    modeB = r.ok ? { state: "ok" } : { state: "no", reason: r.reason, retry: !!r.retry };
    tick();
  };
  modeBRetry.addEventListener("click", () => void checkModeB());

  const say = (tone: "ok" | "stop" | "info" | null, text: string, spin = false) => {
    status.replaceChildren(text ? el("div", { class: tone ? `note ${tone}` : "ap-progress" }, spin ? el("span", { class: "spin" }) : null, text) : "");
  };
  const setOpen = (o: boolean) => {
    open = o && !(done?.ok);
    root.classList.toggle("open", open);
    headBtn.setAttribute("aria-expanded", String(open));
    body.hidden = !open; foot.hidden = !open;
    if (open) requestAnimationFrame(() => (combined ? amountIn : typed).isConnected && v.confirm.type !== "none" && !lookalike ? (combined ? amountIn : typed).focus({ preventScroll: true }) : undefined);
  };
  headBtn.addEventListener("click", () => setOpen(!open));

  const finish = (r: { ok: boolean; text: string }, signed: boolean) => {
    done = r;
    if (!r.ok) return;
    root.classList.add(signed ? "signed" : "voided");
    receipt.hidden = false;
    receipt.replaceChildren(el("span", { class: "ap-receipt-mark" }, icon(signed ? "check" : "x")), el("div", null, el("strong", null, signed ? "Signed" : "Voided"), el("span", null, r.text.replace(/^(Signed|Voided)\.\s*/, ""))));
    timer.textContent = signed ? "Signed" : "Voided";
    setOpen(false);
  };

  const tick = () => {
    if (done?.ok) return;
    const left = secondsLeft(v.expiry, Date.now());
    timer.replaceChildren(left > 0 ? el("span", null, icon("clock"), fmtCountdown(left)) : "Expired");
    timer.classList.toggle("low", left < 60);
    root.classList.toggle("expired", left <= 0);
    const matches = confirmMatches(v.confirm, typed.value, d, amountIn.value);
    if (v.confirm.type !== "none") {
      const full = (key ? typed.value.trim().length >= key[1] : typed.value.trim().length > 0) && (!combined || amountIn.value.trim().length > 0);
      hint.className = `hint${matches ? " ok" : full ? " bad" : ""}`;
      hint.textContent = matches ? "✓ Matches" : full ? "Doesn't match" : "";
    }
    const gate = modeBView(modeB);
    signBtn.hidden = !gate.showSign;
    for (const e of sigEls) e.hidden = !gate.showSign;
    modeBNote.hidden = gate.note === null; modeBNote.textContent = gate.note ?? "";
    modeBNote.className = gate.tone === "stop" ? "note stop" : "note";
    modeBRetry.hidden = !gate.retry;
    signBtn.textContent = signLabel(v.kind, name());
    signBtn.disabled = mismatch || !gate.canSign || left <= 0 || busy || !!done || !matches || (schedBox !== null && !schedBox.checked);
    voidBtn.disabled = busy || !!done;
    if (left <= 0 && !done && !busy) say("stop", "Expired. This can't be signed any more. Ask again to make a new one.");
    if (done && !done.ok) say("stop", done.text);
  };
  typed.addEventListener("input", tick);
  amountIn.addEventListener("input", tick);
  schedBox?.addEventListener("change", tick);
  // Enter signs when everything matches
  for (const i of [typed, amountIn]) i.addEventListener("keydown", (e) => { if (e.key === "Enter" && !signBtn.disabled) signBtn.click(); });
  signBtn.addEventListener("click", async () => {
    tick();
    if (signBtn.disabled) return;
    busy = true; tick();
    say(null, `Opening ${name()}…`, true);
    const r = await h.approve(v, v.confirm.type === "none" ? undefined : typed.value,
      { ...(schedBox ? { acceptSchedule: schedBox.checked } : {}), ...(combined ? { typedAmount: amountIn.value } : {}), ...(catChoice ? { category: categoryIn.value } : {}) }, (s) => say(null, s, true));
    busy = false;
    if (r.ok) { say(null, ""); finish(r, true); }
    else { done = r; setTimeout(() => { done = null; say(null, ""); tick(); }, 15000); }
    tick();
  });
  voidBtn.addEventListener("click", async () => {
    busy = true; tick();
    const r = await h.reject(v);
    busy = false;
    if (r.ok) finish(r, false); else say("stop", r.text);
    tick();
  });
  setOpen(false);
  tick();
  void checkModeB();
  return { root, tick, busy: () => busy || !!done, setOpen, isOpen: () => open, isDone: () => !!done?.ok, isDirty: () => !!(typed.value || amountIn.value || schedBox?.checked),
    walletChanged: () => { if (!busy && !done) void checkModeB(); else tick(); } };
}

/** V-042: each budget this payment falls under, with the total after it; or that the payee is in none of this token's budgets. */
function budgetFacts(v: ApprovalView): HTMLElement | null {
  const bs = (v as ApprovalView & { budgets?: BudgetImpact[] }).budgets;
  if (!bs) return null;
  // name the token: the payee may well be in a budget in another token (Budget test report: "isn't in any of your budgets" was wrong)
  const tok = v.decoded?.token;
  if (!bs.length) return el("div", null, el("dt", null, "Budget"), el("dd", null, `This payee isn't in any of your ${tok ? `${tok} ` : ""}budgets, so it counts toward none.`));
  return el("div", null, el("dt", null, bs.length > 1 ? "Budgets" : "Budget"), el("dd", null, ...bs.map((b) => el("div", { class: "budget-use" },
    el("span", null, el("strong", null, b.label ?? b.category), ` ${b.used} → ${b.after} of ${b.limit} ${b.token} · ${windowText(b.window)}`,
      b.over ? el("strong", { class: b.hard ? "t-stop" : "t-check" }, b.hard ? " · over a budget that blocks" : " · over budget") : null),
    meter(b.used, b.after, b.limit, b.hard)))));
}
