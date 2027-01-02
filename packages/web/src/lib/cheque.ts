// The cheque and its parts, shared by the approval window and the chat. Presentation only.
import { el, type Kid } from "./dom.ts";
import { amountInWords, chequeFigures } from "./words.ts";

export type Tone = "ok" | "check" | "stop" | "query";

/**
 * The full 40-digit address as 10 groups of 4 in a 5-column grid.
 * `key`: [start, length] (0-based into the 40 digits after 0x) of the characters the person must type. Groups fully inside are filled in ink;
 * a key that does not align with groups boxes the groups it touches. `diff`: digit positions to mark (lookalike comparison).
 */
export function addressGrid(addr: string, opts: { key?: [number, number]; diff?: (i: number) => boolean; dim?: boolean; label?: string } = {}): HTMLElement {
  const ok = /^0x[0-9a-fA-F]{40}$/.test(addr);
  if (!ok) return el("div", { class: "mono wrap" }, addr);
  const hex = addr.slice(2);
  const grid = el("div", { class: `addr${opts.dim ? " dim" : ""}`, role: "group", "aria-label": opts.label ?? `Address ${addr}` });
  for (let g = 0; g < 10; g++) {
    const s = g * 4, e = s + 4;
    const span = el("span", { class: "g" });
    if (opts.key) {
      const [ks, kl] = opts.key, ke = ks + kl;
      if (s >= ks && e <= ke) span.classList.add(ks % 4 === 0 && kl % 4 === 0 ? "key" : "boxed");
      else if (s < ke && e > ks) span.classList.add("boxed");
    }
    let run = "", runDiff = false, runKey = false;
    const flush = () => { if (!run) return;
      const chunk = runDiff ? el("mark", null, run) : run;
      span.append(runKey ? el("span", { class: "typed-digits" }, chunk) : chunk);
      run = ""; };
    for (let i = s; i < e; i++) {
      const d = !!opts.diff?.(i);
      const selected = !!opts.key && i >= opts.key[0] && i < opts.key[0] + opts.key[1];
      if (d !== runDiff || selected !== runKey) { flush(); runDiff = d; runKey = selected; }
      run += hex[i];
    }
    flush();
    grid.append(span);
  }
  return grid;
}

/** Multiline status label for an approval. */
export function stamp(tone: Tone, ...lines: string[]): HTMLElement {
  const s = el("div", { class: `stamp${tone === "check" ? "" : ` ${tone}`}` });
  lines.forEach((l, i) => { if (i) s.append(el("br")); s.append(l); });
  return s;
}

export function label(tone: Tone | "", text: string): HTMLElement {
  return el("span", { class: `label${tone ? ` ${tone}` : ""}` }, text);
}

export interface ChequeSpec {
  payto?: string;                   // "Pay to" line above the payee
  payee: string;
  who?: { tone: "ok" | "check" | "stop"; text: string };
  stamp?: HTMLElement;
  amount?: string;                  // human decimal, e.g. "5" or "0.01"
  token?: string;
  per?: string;                     // "every 7 days"
  words?: string | null;            // override the words line
  meta?: [Kid, Kid];                // left and right of the line under the amount
  bottom?: Kid[];                   // address block(s)
  tone?: "stop";
  compact?: boolean;
}

/** The cheque: pay to, the amount in words and in figures, the meta line, then the address as the bottom line. */
export function cheque(c: ChequeSpec): HTMLElement {
  const words = c.words !== undefined ? c.words : c.amount && c.token ? amountInWords(c.amount, c.token) : null;
  const longName = c.payee.length > 14;
  const body = el("div", { class: "cheque" },
    el("div", { class: "top" },
      el("div", { style: { minWidth: "0" } },
        el("div", { class: "payto" }, c.payto ?? "Pay to"),
        el("div", { class: `payee display${longName ? " long" : ""}`, style: c.compact ? { fontSize: longName ? "var(--size-page)" : "var(--size-figure)" } : undefined }, c.payee),
        c.who ? el("div", { class: `who ${c.who.tone}` }, c.who.text) : null),
      c.stamp ?? null),
    c.amount ? el("div", { class: "amount-line", style: c.compact ? { marginTop: "10px" } : undefined },
      words ? el("div", { class: "words", style: c.compact ? { fontSize: "16px" } : undefined }, words)
        : el("div", { class: "words warn" }, "Read the figures: this amount is too precise to write in words."),
      el("div", { class: "figures display", style: c.compact ? { fontSize: "var(--size-page)" } : undefined },
        chequeFigures(c.amount), " ", el("span", { class: "unit", style: c.compact ? { fontSize: "16px" } : undefined }, c.token ?? ""),
        c.per ? el("span", { class: "per" }, c.per) : null)) : null,
    c.meta ? el("div", { class: "meta" }, el("span", null, c.meta[0]), el("span", null, c.meta[1])) : null,
    c.bottom?.length ? el("div", { class: "bottom" }, ...c.bottom) : null);
  return el("div", { class: `edge${c.tone === "stop" ? " stop" : ""}` }, body);
}

/** Definition list of facts; rows with an empty value are left out. */
export function facts(rows: [string, Kid][]): HTMLElement {
  const dl = el("dl", { class: "facts" });
  for (const [k, v] of rows) if (v !== undefined && v !== null && v !== "" && v !== false) dl.append(el("dt", null, k), el("dd", null, v));
  return dl;
}

/** A folded approval row's summary: the payee shrinks with an ellipsis, " · amount" always keeps its full width. */
export function sumEl(who: string, amt: string): HTMLElement {
  return el("span", { class: "ap-sum" }, el("span", { class: "ap-who" }, who), amt ? el("span", { class: "ap-amt" }, `\u00a0· ${amt}`) : null);
}
