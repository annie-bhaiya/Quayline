import { TOKEN_HEADER } from "../common/api.ts";
import { h } from "../common/dom.ts";
import { KIND_COLOR, parseVerdictEvent } from "../common/format.ts";
import { openEventStream, type EventStream } from "../common/sse.ts";

/** Live kernel-verdict console. GET /api/events needs the chat window token (V-014), so this is a fetch stream, not EventSource. */
export function startConsole(base: string, listEl: HTMLElement, stateEl: HTMLElement, token: () => string | null = () => null): EventStream {
  const es = openEventStream(`${base}/api/events`, (): Record<string, string> => { const t = token(); return t ? { [TOKEN_HEADER]: t } : {}; }, {
    open: () => { stateEl.textContent = "(live)"; },
    error: (status) => { stateEl.textContent = status === 401 ? "(not paired)" : "(reconnecting…)"; },
  });
  const onData = (m: MessageEvent) => {
    const ev = parseVerdictEvent(String(m.data));
    if (!ev) return;
    const row = h("div", { class: "ev", style: { borderLeftColor: KIND_COLOR[ev.kind] } },
      h("span", { class: `badge ${ev.kind}` }, ev.kind), " ",
      h("strong", {}, ev.rule), " ",
      h("span", { class: "muted" }, new Date(ev.ts).toLocaleTimeString()),
      h("div", {}, ev.reason),
      ev.approvalId ? h("div", { class: "muted mono" }, ev.approvalId.slice(0, 18) + "…") : null);
    listEl.prepend(row);
    while (listEl.children.length > 300) listEl.lastElementChild?.remove();
  };
  es.addEventListener("verdict", onData as EventListener);
  es.addEventListener("message", onData as EventListener);
  return es;
}
