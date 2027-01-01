// V-046: the approval card for an NFT transfer. Every value comes from the orchestrator's view (the kernel's decoded template and
// the simulated diff), never from model text. The collection is shown in full; the contract's own name is shown only as untrusted
// ("the contract calls itself …"). The person types the token id, plus address characters for a new / untrusted / look-alike
// recipient. Signing then runs the unchanged Mode A flow (runApproval): eth_sendTransaction to the collection contract.
import { el, uid, type Kid } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { addressGrid, cheque, facts, stamp, sumEl } from "../lib/cheque.ts";
import { fmtCountdown, nftConfirmMatches, secondsLeft, shortAddr, type ApprovalView, type Prov } from "../lib/proto.ts";
import type { Card, CardHandlers } from "./card.ts";

const PROV: Record<Prov, { tone: "ok" | "check" | "stop"; text: string }> = {
  ADDRESS_BOOK: { tone: "ok", text: "Saved in your address book" },
  ENS_VERIFIED: { tone: "ok", text: "ENS name, checked both ways" },
  USER_TYPED: { tone: "check", text: "Typed by you, not in your address book" },
  UNTRUSTED: { tone: "stop", text: "Came from untrusted content, not from you" },
};
const sentence = (s: string): string => { const t = s.trim(); return t ? t[0]!.toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? "" : ".") : ""; };

export function buildNftCard(v: ApprovalView, h: CardHandlers): Card {
  const d = v.decoded, nft = v.nft!;
  const combined = v.confirm.type === "token_id+last4" || v.confirm.type === "token_id+segment";
  const key: [number, number] | undefined = v.confirm.type === "token_id+last4" ? [36, 4]
    : v.confirm.type === "token_id+segment" && Number.isInteger(v.confirm.start) && Number.isInteger(v.confirm.length) ? [v.confirm.start!, v.confirm.length!] : undefined;
  const lookalike = !!(d.similarTo && d.toChecksum);
  const to = d.toChecksum ?? "";
  let busy = false, open = false;
  let done: { ok: boolean; text: string } | null = null;

  const who = d.toLabel ?? (lookalike ? "Unknown address" : d.toProv === "UNTRUSTED" ? "Untrusted address" : shortAddr(to));
  const title = "NFT transfer";
  const tokenTag = `NFT #${nft.tokenId.length > 12 ? nft.tokenId.slice(0, 10) + "…" : nft.tokenId}`;
  const head = `${who} · ${tokenTag}`;
  const timer = el("span", { class: "ap-timer" });
  const headBtn = el("button", { type: "button", class: "ap-head", "aria-expanded": "false" },
    el("span", { class: "ap-kind" }, title), sumEl(who, tokenTag), timer, el("span", { class: "ap-chev" }, icon("chevron")));
  const root = el("article", { class: "ap", id: `a-${v.approvalId}`, "aria-label": `${title}: ${head}` }, headBtn);
  const body = el("div", { class: "ap-body" }), foot = el("div", { class: "ap-foot" });
  const receipt = el("div", { class: "ap-receipt", role: "status", hidden: true });
  root.append(body, foot, receipt);

  // ---- what deserves a look
  const untrusted = d.toProv === "UNTRUSTED";
  const items: Kid[] = [
    lookalike ? el("span", null, el("strong", null, `This is not ${d.similarTo!.label}. `), `The start and end match ${d.similarTo!.label}'s address, the middle doesn't. If you meant ${d.similarTo!.label}, void this and ask again using the name.`) : null,
    untrusted ? "The recipient address did not come from your address book. Check every character against the source." : null,
    ...v.warnings.map(sentence),
  ];
  const list = items.filter(Boolean);
  if (list.length) body.append(el("div", { class: `attn ${lookalike || untrusted ? "stop" : "check"}`, role: "note" },
    el("div", { class: "attn-title" }, icon("alert"), "Check before you sign"), el("ul", null, ...list.map((x) => el("li", null, x)))));
  if (lookalike || untrusted) { root.classList.add("risk"); headBtn.querySelector(".ap-kind")!.append(el("span", { class: "ap-flag" }, lookalike ? "Lookalike" : "Check address")); }

  // ---- the cheque: who gets which NFT
  const diff = lookalike ? (i: number) => to.slice(2).toLowerCase()[i] !== d.similarTo!.address.slice(2).toLowerCase()[i] : undefined;
  body.append(cheque({
    payto: "Send this NFT to", payee: who, who: d.toProv ? PROV[d.toProv] : undefined, tone: lookalike || untrusted ? "stop" : undefined,
    stamp: stamp(lookalike ? "stop" : "check", "Needs your", "token id"),
    meta: [`NFT #${nft.tokenId}`, d.chainId === 11155111 ? "Sepolia" : `Chain ${d.chainId}`],
    bottom: [
      el("div", { class: "bottom-label" }, "Recipient"),
      addressGrid(to, { key, diff, label: `Recipient address ${to}` }),
      lookalike ? el("div", { class: "bottom-label", style: { marginTop: "10px" } }, `${d.similarTo!.label} in your address book`) : null,
      lookalike ? addressGrid(d.similarTo!.address, { diff, dim: true, label: `${d.similarTo!.label}: ${d.similarTo!.address}` }) : null,
    ],
  }));

  // ---- the NFT itself: the collection in full; the name only as the contract's own claim
  body.append(el("section", { class: "ap-sub" }, el("h3", null, "The NFT that moves"), facts([
    ["Collection contract", el("span", { class: "mono wrap" }, nft.collection)],
    ["Token id", el("span", { class: "mono wrap" }, `#${nft.tokenId}`)],
    ["Standard", "ERC-721"],
    ["Name the contract gives itself", nft.name !== null ? el("span", null, el("q", null, nft.name), nft.symbol ? ` (${nft.symbol})` : "", el("span", { class: "muted" }, ". Not verified.")) : "None"],
    ["About the name", el("span", { class: "muted small" }, nft.nameNote)],
    ["Checked", el("span", { class: "small" }, nft.checked)],
  ])));

  body.append(el("dl", { class: "ap-glance" },
    d.feeMaxEth ? el("div", null, el("dt", null, "Network fee"), el("dd", { class: "mono" }, `≤ ${d.feeMaxEth} ETH`)) : null,
    v.network?.tor ? el("div", null, el("dt", null, "Prepared through Tor"), el("dd", null, `The Sepolia network provider saw a Tor address${v.network.exitIp ? ` (${v.network.exitIp})` : ""}, not your IP address. Your wallet sends the signed transaction through its own provider.`)) : null,
    v.publicFootprint.length ? el("div", null, el("dt", null, "Made public"), el("dd", null, v.publicFootprint.join(". ") + ".")) : null));
  body.append(el("details", { class: "ap-more" }, el("summary", null, "All details"), el("div", { class: "ap-more-body" },
    el("section", { class: "ap-sub" }, el("h4", null, "What the assistant asked for (not trusted)"), el("pre", null, JSON.stringify(v.modelProposed, null, 2))),
    el("section", { class: "ap-sub" }, el("h4", null, "Technical"), facts([["Rule", el("span", { class: "mono" }, v.verdict.rule)], ["Approval id", el("span", { class: "mono wrap" }, v.approvalId)],
      ["Contract called", el("span", { class: "mono wrap" }, d.contract ?? v.tx?.to ?? "")], ["Function", "safeTransferFrom(from, to, tokenId), no ETH value"], ["Nonce", d.nonce], ["Descriptor", d.descriptor]]),
      d.data ? el("pre", { style: { marginTop: "10px" } }, d.data) : null))));

  // ---- signature: token id (1), then address characters (2) when needed
  const idIn = el("input", { type: "text", id: uid("nftid"), autocomplete: "off", spellcheck: false, inputMode: "numeric", placeholder: "#" }) as HTMLInputElement;
  const addrIn = el("input", { type: "text", id: uid("nftaddr"), autocomplete: "off", spellcheck: false, autocapitalize: "off" }) as HTMLInputElement;
  if (key) { addrIn.maxLength = key[1]; addrIn.placeholder = "·".repeat(key[1]); }
  const hint = el("span", { class: "hint", "aria-live": "polite" });
  foot.append(el("label", { class: "sig-label", for: idIn.id }, combined ? el("span", { class: "sig-n" }, "1") : null, "Type the token id of the NFT you are sending"),
    el("div", { class: "sigline" }, el("div", { class: "line" }, el("span", { class: "x" }, "×"), idIn), combined ? null : hint));
  if (combined) foot.append(el("label", { class: "sig-label", for: addrIn.id }, el("span", { class: "sig-n" }, "2"),
    key && key[0] === 36 && key[1] === 4 ? "Type the last 4 characters of the address (filled in above)" : `Type characters ${key![0] + 1} to ${key![0] + key![1]} of the address (boxed above)`),
    el("div", { class: "sigline" }, el("div", { class: "line" }, el("span", { class: "x" }, "×"), addrIn), hint));
  const name = () => h.walletName?.() ?? "your wallet";
  const signBtn = el("button", { class: "sign lg", type: "button" }, `Sign and send in ${name()}`) as HTMLButtonElement;
  const voidBtn = el("button", { class: lookalike ? "void-solid lg" : "void lg", type: "button" }, lookalike ? "Void this transfer" : "Void") as HTMLButtonElement;
  const status = el("div", { class: "ap-status", role: "status" });
  foot.append(el("div", { class: "ap-actions" }, voidBtn, signBtn), status);

  const say = (tone: "stop" | null, text: string, spin = false) =>
    status.replaceChildren(text ? el("div", { class: tone ? `note ${tone}` : "ap-progress" }, spin ? el("span", { class: "spin" }) : null, text) : "");
  const setOpen = (o: boolean) => {
    open = o && !(done?.ok);
    root.classList.toggle("open", open); headBtn.setAttribute("aria-expanded", String(open));
    body.hidden = !open; foot.hidden = !open;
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
    root.classList.toggle("expired", left <= 0);
    const matches = combined ? nftConfirmMatches(v.confirm, addrIn.value, idIn.value, to, nft.tokenId) : nftConfirmMatches(v.confirm, idIn.value, "", to, nft.tokenId);
    const full = idIn.value.trim().length > 0 && (!combined || addrIn.value.trim().length >= (key?.[1] ?? 1));
    hint.className = `hint${matches ? " ok" : full ? " bad" : ""}`;
    hint.textContent = matches ? "✓ Matches" : full ? "Doesn't match" : "";
    signBtn.disabled = left <= 0 || busy || !!done || !matches;
    voidBtn.disabled = busy || !!done;
    if (left <= 0 && !done && !busy) say("stop", "Expired. This can't be signed any more. Ask again to make a new one.");
    if (done && !done.ok) say("stop", done.text);
  };
  for (const i of [idIn, addrIn]) { i.addEventListener("input", tick); i.addEventListener("keydown", (e) => { if (e.key === "Enter" && !signBtn.disabled) signBtn.click(); }); }
  signBtn.addEventListener("click", async () => {
    busy = true; tick(); say(null, `Opening ${name()}…`, true);
    const r = combined ? await h.approve(v, addrIn.value, { typedAmount: idIn.value }, (s) => say(null, s, true)) : await h.approve(v, idIn.value, {}, (s) => say(null, s, true));
    busy = false;
    if (r.ok) { say(null, ""); finish(r, true); } else { done = r; setTimeout(() => { done = null; say(null, ""); tick(); }, 15000); }
    tick();
  });
  voidBtn.addEventListener("click", async () => {
    busy = true; tick();
    const r = await h.reject(v);
    busy = false;
    if (r.ok) finish(r, false); else say("stop", r.text);
    tick();
  });
  setOpen(false); tick();
  return { root, tick, busy: () => busy || !!done, setOpen, isOpen: () => open, isDone: () => !!done?.ok, isDirty: () => !!(idIn.value || addrIn.value) };
}
