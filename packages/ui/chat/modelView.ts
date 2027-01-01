import { h } from "../common/dom.ts";

/** Mirror of orchestrator ModelCall (TurnResponse.modelCalls): one model call exactly as sent and as answered. */
export interface ModelCall {
  kind: string; runtime: string; endpoint: string; model: string;
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  schema: Record<string, unknown>;
  raw?: string; parsed?: unknown; ms: number; error?: string;
}

const KIND: Record<string, string> = { intent: "Planner (turns your message into an intent)", fields: "Quarantined reader (reads the attachment only)" };
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const pre = (text: string) => h("pre", { class: "mono" }, text);
const pretty = (v: unknown) => { try { return JSON.stringify(v, null, 2); } catch { return String(v); } };

function msgBlock(m: { role: string; content: string }, open: boolean, title?: string): HTMLElement {
  return h("details", { class: `mio-msg ${m.role}`, open },
    h("summary", {}, h("span", { class: `role ${m.role}` }, m.role), title ? ` ${title}` : "", h("span", { class: "muted" }, ` · ${m.content.length} chars`)),
    pre(m.content));
}

function callView(c: ModelCall, i: number, n: number): HTMLElement {
  const sys = c.messages.filter((m) => m.role === "system");
  const live = c.messages.at(-1);
  const examples = c.messages.slice(sys.length, -1);
  const sent = h("div", { class: "mio-sent" },
    ...sys.map((m) => msgBlock(m, false, "(fixed instructions)")),
    examples.length ? h("details", { class: "mio-msg" },
      h("summary", {}, `Examples shown to the model (${examples.length / 2} fixed question → answer pairs, same every time)`),
      ...examples.map((m) => msgBlock(m, true))) : null,
    live ? msgBlock(live, true, "(THIS turn: what the model saw of your request)") : null,
    h("details", { class: "mio-msg" }, h("summary", {}, "Answer format the runtime forces (JSON schema)"), pre(pretty(c.schema))));
  const reply = c.error && c.raw === undefined
    ? h("div", { class: "mio-err" }, `No answer: ${c.error}`)
    : h("div", {},
      c.error ? h("div", { class: "mio-err" }, `Rejected: ${c.error}`) : null,
      h("div", { class: "mio-label" }, "Raw reply (exact text the model returned)"), pre(c.raw ?? ""),
      c.parsed !== undefined ? h("details", {}, h("summary", {}, "Parsed JSON"), pre(pretty(c.parsed))) : null);
  return h("div", { class: `mio-call${c.error ? " failed" : ""}` },
    h("div", { class: "mio-head" },
      h("b", {}, n > 1 ? `Call ${i + 1}: ` : "", KIND[c.kind] ?? c.kind),
      h("span", { class: "muted" }, ` → ${c.runtime} · ${c.model} · ${fmtMs(c.ms)}`)),
    h("div", { class: "muted small mono" }, `POST ${c.endpoint}`),
    h("div", { class: "mio-label" }, `Sent to the model (${c.messages.length} messages)`), sent,
    h("div", { class: "mio-label" }, "What the model returned"), reply);
}

/** "What the model saw and said": every model call of one chat turn. */
export function modelCallsView(calls: ModelCall[] | undefined): HTMLElement {
  const box = h("details", { class: "trace-box mio" },
    h("summary", {}, calls?.length ? `Model input / output (${calls.length} call${calls.length > 1 ? "s" : ""})` : "Model input / output"));
  if (!calls?.length) box.append(h("div", { class: "muted small" }, "No model was called for this message (it was answered by code, or blocked before the model)."));
  else calls.forEach((c, i) => box.append(callView(c, i, calls.length)));
  return box;
}
