// The side ledger: your limits at a glance and every decision they make, live (GET /api/events, read with a streaming fetch because
// it needs the window token header).
import { el } from "../lib/dom.ts";
import { getCapHuman, openEventStream, parseVerdictEvent, TOKEN_HEADER, type EventStream, type PolicyResponse, type VerdictKind } from "../lib/proto.ts";

const KIND: Record<VerdictKind, { tone: string; text: string }> = {
  ALLOW: { tone: "ok", text: "Cleared" }, CONFIRM: { tone: "check", text: "Waiting for your signature" },
  CLARIFY: { tone: "query", text: "Question" }, DENY: { tone: "stop", text: "Refused" },
};
const sentence = (s: string) => { const t = s.trim(); return t ? t[0]!.toUpperCase() + t.slice(1) : ""; };

export function mountLedger(root: HTMLElement, base: string, token: () => string | null): { stream: EventStream; limits: HTMLElement } {
  const live = el("span", { class: "live" }, "Connecting");
  const limits = el("div");
  const entries = el("div", { class: "entries" });
  const empty = el("p", { class: "small muted" }, "Policy decisions from this session will appear here.");
  entries.append(empty);
  root.append(el("div", { class: "ledger-head" }, el("h2", { id: "ledger-title" }, "Policy activity"), live), limits, entries);

  const es = openEventStream(`${base}/api/events`, (): Record<string, string> => { const t = token(); return t ? { [TOKEN_HEADER]: t } : {}; }, {
    open: () => { live.textContent = "Live"; live.className = "live on"; },
    error: (status) => { live.textContent = status === 401 ? "Not connected" : "Reconnecting"; live.className = "live"; },
  });
  const on = (m: MessageEvent) => {
    const ev = parseVerdictEvent(String(m.data));
    if (!ev) return;
    empty.remove();
    const k = KIND[ev.kind];
    entries.prepend(el("div", { class: "entry", title: ev.rule },
      el("span", { class: `what ${k.tone}` }, k.text), el("span", { class: "when" }, new Date(ev.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
      el("span", { class: "why" }, sentence(ev.reason) || "No reason given")));
    while (entries.children.length > 200) entries.lastElementChild?.remove();
  };
  es.addEventListener("verdict", on as EventListener);
  es.addEventListener("message", on as EventListener);
  return { stream: es, limits };
}

/** The limits box: every allowed token's daily limit, with its per-payment and new-payee limits, from the signed policy. */
export function showLimits(box: HTMLElement, pr: PolicyResponse, onEdit?: () => void): void {
  const toks = pr.policy.tokens;
  if (!toks.length) { box.replaceChildren(); return; }
  const v = (kind: "dailyCap" | "perTxCap" | "newRecipientCap", t: (typeof toks)[number]) => getCapHuman(pr.policy, kind, t) || "0";
  box.replaceChildren(el("section", { class: "limits-box", "aria-label": "Your limits" },
    el("div", { class: "row", style: { justifyContent: "space-between" } }, el("strong", null, "Daily limits"),
      onEdit ? el("button", { type: "button", class: "link small", onclick: onEdit }, "Manage") : null),
    ...toks.map((t) => el("div", { class: "lim" },
      el("div", { class: "display" }, v("dailyCap", t), " ", el("span", { class: "unit", style: { fontSize: "16px" } }, t.symbol),
        el("span", { style: { font: "500 13px var(--font)", color: "var(--ink-3)", marginLeft: "6px" } }, "a day")),
      el("div", { class: "small muted" }, `${v("perTxCap", t)} per payment \u00b7 ${v("newRecipientCap", t)} to a new payee`)))));
}
