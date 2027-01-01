// Small shared pieces: a toast for short results, an address with a copy button, a segmented control.
import { el } from "./dom.ts";
import { icon } from "./icons.ts";

let host: HTMLElement | null = null;
/** A short result line at the bottom of the window, gone after a few seconds. Also read out (role=status). */
export function toast(text: string, tone: "" | "ok" | "stop" = "", ms = 4200): void {
  host ??= document.body.appendChild(el("div", { class: "toast-host", role: "status", "aria-live": "polite" }));
  const t = el("div", { class: `toast${tone ? ` ${tone}` : ""}` }, tone === "ok" ? icon("check") : tone === "stop" ? icon("alert") : null, text);
  host.append(t);
  setTimeout(() => t.classList.add("leaving"), Math.max(0, ms - 180));
  setTimeout(() => t.remove(), ms);
}

export const short = (a: string, head = 6, tail = 4): string => (a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a);

/** 0x1c7D…7238 [copy]. The full address is in the tooltip and is what gets copied. */
export function addrLine(address: string, head = 6, tail = 4): HTMLElement {
  const b = el("button", { type: "button", "aria-label": "Copy the full address", title: "Copy the full address" }, icon("copy"));
  b.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(address); toast("Address copied", "ok", 1800); } catch { toast("Couldn't copy: select the address instead", "stop"); }
  });
  return el("span", { class: "addr-line", title: address }, short(address, head, tail), b);
}

/** Tabs drawn as a segmented control. Returns the bar and a function that selects a key. */
export function segTabs<K extends string>(items: { key: K; label: string; count?: () => number | null }[], onPick: (k: K) => void, label: string) {
  const bar = el("div", { class: "seg", role: "tablist", "aria-label": label });
  const btns = new Map<K, HTMLButtonElement>();
  const counts = new Map<K, HTMLElement>();
  for (const it of items) {
    const c = el("span", { class: "count", hidden: true });
    const b = el("button", { type: "button", role: "tab", "aria-selected": "false" }, it.label, c) as HTMLButtonElement;
    b.addEventListener("click", () => select(it.key));
    btns.set(it.key, b); counts.set(it.key, c); bar.append(b);
  }
  const refresh = () => { for (const it of items) { const n = it.count?.() ?? null; const c = counts.get(it.key)!; c.hidden = n === null || n === 0; c.textContent = String(n ?? ""); } };
  const select = (k: K) => { for (const [key, b] of btns) b.setAttribute("aria-selected", String(key === k)); refresh(); onPick(k); };
  return { bar, select, refresh };
}

/** An either/or choice as a small segmented control. */
export function choice<V extends string>(options: [V, string][], value: V, onChange: (v: V) => void, label: string) {
  const bar = el("div", { class: "seg sm", role: "radiogroup", "aria-label": label });
  let cur = value;
  const draw = () => { for (const b of bar.children) b.setAttribute("aria-checked", String((b as HTMLElement).dataset.v === cur)); };
  for (const [v, text] of options) {
    const b = el("button", { type: "button", role: "radio", "data-v": v }, text);
    b.addEventListener("click", () => { cur = v; draw(); onChange(v); });
    bar.append(b);
  }
  draw();
  return { bar, get: () => cur };
}
