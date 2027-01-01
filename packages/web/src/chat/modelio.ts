// What the model was sent and what it answered, for anyone reviewing the privacy claims. Folded by default.
import { el } from "../lib/dom.ts";

export interface ModelCall {
  kind: string; runtime: string; endpoint: string; model: string;
  messages: { role: "system" | "user" | "assistant"; content: string }[];
  schema: Record<string, unknown>;
  raw?: string; parsed?: unknown; ms: number; error?: string;
}

const KIND: Record<string, string> = { intent: "Planner, turns your message into a request", fields: "Isolated reader, reads the attachment only" };
const json = (v: unknown) => { try { return JSON.stringify(v, null, 2); } catch { return String(v); } };
const msg = (m: { role: string; content: string }, open: boolean, note = "") =>
  el("details", { open }, el("summary", null, el("span", { class: "role" }, m.role), note, el("span", { class: "muted" }, `  ${m.content.length} characters`)), el("pre", null, m.content));

export function modelIO(calls: ModelCall[] | undefined): HTMLElement | null {
  if (!calls?.length) return null;
  const box = el("details", { class: "steps modelio" }, el("summary", null, `What the model saw and answered (${calls.length})`));
  calls.forEach((c, i) => {
    const sys = c.messages.filter((m) => m.role === "system");
    const live = c.messages.at(-1);
    const examples = c.messages.slice(sys.length, -1);
    box.append(el("div", { class: `call${c.error ? " failed" : ""}` },
      el("strong", null, `${calls.length > 1 ? `${i + 1}. ` : ""}${KIND[c.kind] ?? c.kind}`),
      el("span", { class: "small muted mono" }, `${c.runtime}, ${c.model}, ${Math.round(c.ms)} ms, POST ${c.endpoint}`),
      ...sys.map((m) => msg(m, false, " fixed instructions")),
      examples.length ? el("details", null, el("summary", null, `${examples.length / 2} fixed examples`), ...examples.map((m) => msg(m, true))) : null,
      live ? msg(live, true, " this message, as the model saw it") : null,
      el("details", null, el("summary", null, "Answer format it was held to"), el("pre", null, json(c.schema))),
      c.error ? el("div", { class: "note stop" }, `${c.raw === undefined ? "No answer" : "Rejected"}: ${c.error}`) : null,
      c.raw !== undefined ? el("details", { open: true }, el("summary", null, "Its exact answer"), el("pre", null, c.raw)) : null));
  });
  return box;
}
