// What the wallet did with a message, step by step. Open while it runs, folded to one line when it's done.
import { el } from "../lib/dom.ts";

/** Mirror of the orchestrator's TraceStep (TurnResponse.trace and SSE `step` events). */
export interface TraceStep {
  turnId: string; seq: number; step: string;
  status: "start" | "done" | "info" | "warn" | "deny" | "error";
  ts: string; ms?: number; summary?: string; detail?: unknown;
}

const NAME: Record<string, string> = {
  secret_filter: "Checked your message for secrets",
  llm: "Model read your request",
  reader: "Isolated reader read the attachment",
  slots: "Worked out what's still missing",
  provenance: "Checked where each value came from",
  build: "Wrote the transaction",
  simulate: "Tried it on a copy of the chain",
  check: "Checked it against your limits",
  verdict: "Limits decided",
  approval: "Sent it to the approval window",
};
const fmt = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

interface Row { li: HTMLElement; step: string; status: TraceStep["status"]; started: number; ms?: number; n: HTMLElement; ms_: HTMLElement; sum: HTMLElement; data: HTMLElement }

export class Steps {
  readonly root: HTMLDetailsElement;
  turnId: string | null = null;
  private ol = el("ol");
  private label = el("span", null, "Working through the checks");
  private rows: Row[] = [];
  private seen = new Set<number>();
  private timer: number;
  private finished = false;

  constructor() {
    this.root = el("details", { class: "steps", open: true, hidden: true }, el("summary", null, this.label), this.ol) as HTMLDetailsElement;
    this.timer = window.setInterval(() => { for (const r of this.rows) if (r.status === "start") r.ms_.textContent = fmt(Date.now() - r.started); }, 250);
  }

  add(s: TraceStep): void {
    if (this.seen.has(s.seq)) return;
    this.seen.add(s.seq);
    if (s.step === "turn") return;   // the reply itself is the result
    this.root.hidden = false;
    const open = s.status !== "start" ? [...this.rows].reverse().find((r) => r.step === s.step && r.status === "start") : undefined;
    const r = open ?? this.row(s);
    if (s.status !== "start") this.fill(r, s);
    this.summary();
  }

  /** The full trace from the HTTP response (covers dropped live events), then fold. */
  replace(steps: TraceStep[]): void {
    this.rows.forEach((r) => r.li.remove()); this.rows = []; this.seen.clear();
    for (const s of steps) this.add(s);
    this.stop();
  }

  /** What is running now, in words ("Tried it on a copy of the chain"), or null before the first step. */
  current(): string | null {
    const r = [...this.rows].reverse().find((x) => x.status === "start") ?? this.rows.at(-1);
    return r ? `${NAME[r.step] ?? r.step}${r.status === "start" ? "\u2026" : ""}` : null;
  }

  stop(): void {
    window.clearInterval(this.timer);
    for (const r of this.rows) if (r.status === "start") { r.status = "error"; r.li.className = "step error"; r.sum.textContent = "No result"; }
    this.finished = true;
    this.summary();
    this.root.open = false;
    this.root.hidden = this.rows.length === 0;
  }

  private row(s: TraceStep): Row {
    const n = el("span", { class: "n" }, String(this.rows.length + 1).padStart(2, "0"));
    const ms_ = el("span", { class: "ms" });
    const sum = el("span", { class: "sum" }, s.status === "start" ? "Running" : "");
    const data = el("div", { class: "data" });
    const li = el("li", { class: `step ${s.status}` }, n, el("span", null, NAME[s.step] ?? s.step), ms_, sum, data);
    this.ol.append(li);
    const r: Row = { li, step: s.step, status: s.status, started: Date.parse(s.ts) || Date.now(), n, ms_, sum, data };
    this.rows.push(r);
    return r;
  }

  private fill(r: Row, s: TraceStep): void {
    r.status = s.status; r.ms = s.ms;
    r.li.className = `step ${s.status}`;
    r.ms_.textContent = s.ms !== undefined ? fmt(s.ms) : "";
    r.sum.textContent = s.summary ?? "";
    r.data.replaceChildren(s.detail !== undefined ? el("details", null, el("summary", null, "Show data"), el("pre", null, JSON.stringify(s.detail, null, 2))) : "");
  }

  private summary(): void {
    const n = this.rows.length;
    if (!this.finished) { this.label.textContent = n ? `${NAME[this.rows[n - 1]!.step] ?? this.rows[n - 1]!.step}…` : "Working through the checks"; return; }
    const total = this.rows.reduce((a, r) => a + (r.ms ?? 0), 0);
    const stopped = this.rows.find((r) => r.status === "deny" || r.status === "error");
    const flagged = this.rows.filter((r) => r.status === "warn").length;
    const t = total ? ` in ${fmt(total)}` : "";
    this.label.textContent = stopped ? `How it was checked: stopped at \u201c${NAME[stopped.step] ?? stopped.step}\u201d${t}`
      : `How it was checked: ${n} steps${t}${flagged ? `, ${flagged} flagged for your signature` : ", all clear"}`;
  }
}
