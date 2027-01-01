import { h } from "../common/dom.ts";

/** Mirror of orchestrator TraceStep (TurnResponse.trace and SSE `step` events). */
export interface TraceStep {
  turnId: string; seq: number; step: string;
  status: "start" | "done" | "info" | "warn" | "deny" | "error";
  ts: string; ms?: number; summary?: string; detail?: unknown;
}

const LABEL: Record<string, string> = {
  turn: "Result",
  secret_filter: "Secret filter",
  llm: "Model proposes intent",
  reader: "Quarantined reader (attachment only)",
  slots: "Slots (code decides what to ask)",
  provenance: "Provenance (where each value came from)",
  build: "Kernel builds tx from template",
  simulate: "Simulate on Sepolia fork",
  check: "Kernel policy check",
  verdict: "Kernel verdict",
  approval: "Approval id bound",
};
const ICON: Record<TraceStep["status"], string> = { start: "", done: "✓", info: "•", warn: "?", deny: "✕", error: "!" };

function fmtMs(ms: number): string { return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`; }

interface Row { el: HTMLElement; step: string; status: TraceStep["status"]; started: number; timer?: HTMLElement; icon: HTMLElement; sum: HTMLElement; body: HTMLElement }

/** One turn's pipeline timeline. Start events render as a running row with a live timer; the matching done/error fills it in. */
export class TraceView {
  readonly root: HTMLElement;
  turnId: string | null = null;
  private list: HTMLElement;
  private rows: Row[] = [];
  private seen = new Set<number>();
  private tick: number;

  constructor(open = true) {
    this.list = h("ol", { class: "trace" });
    const det = h("details", { class: "trace-box", open }, h("summary", {}, "Pipeline trace"), this.list);
    this.root = det;
    this.tick = window.setInterval(() => this.updateTimers(), 250);
  }

  add(s: TraceStep): void {
    if (this.seen.has(s.seq)) return;
    this.seen.add(s.seq);
    if (s.step === "turn" && s.status === "start") return;   // the bubble itself represents the turn
    if (s.status !== "start") {
      const running = [...this.rows].reverse().find((r) => r.step === s.step && r.status === "start");
      if (running) { this.fill(running, s); return; }
    }
    const r = this.newRow(s);
    if (s.status !== "start") this.fill(r, s);
  }

  /** Authoritative trace from the HTTP response (covers dropped SSE events). */
  replace(steps: TraceStep[]): void {
    this.rows.forEach((r) => r.el.remove()); this.rows = []; this.seen.clear();
    for (const s of steps) this.add(s);
    this.stop();
  }

  stop(): void {
    window.clearInterval(this.tick);
    for (const r of this.rows) if (r.status === "start") { r.status = "error"; r.el.className = "step error"; r.icon.textContent = ICON.error; r.sum.textContent = "no result"; }
  }

  private newRow(s: TraceStep): Row {
    const icon = h("span", { class: "ic" }, ICON[s.status]);
    const timer = h("span", { class: "ms" });
    const sum = h("span", { class: "sum" }, s.status === "start" ? "running…" : "");
    const body = h("div", { class: "detail" });
    const el = h("li", { class: `step ${s.status}` },
      h("div", { class: "line" }, icon, h("span", { class: "name" }, LABEL[s.step] ?? s.step), timer), sum, body);
    this.list.append(el);
    const r: Row = { el, step: s.step, status: s.status, started: Date.parse(s.ts) || Date.now(), timer, icon, sum, body };
    this.rows.push(r);
    return r;
  }

  private fill(r: Row, s: TraceStep): void {
    r.status = s.status;
    r.el.className = `step ${s.status}`;
    r.icon.textContent = ICON[s.status];
    if (r.timer) r.timer.textContent = s.ms !== undefined ? fmtMs(s.ms) : "";
    r.sum.textContent = s.step === "turn" ? `finished: ${s.summary ?? ""}` : (s.summary ?? "");
    r.body.replaceChildren();
    if (s.detail !== undefined) {
      const pre = h("pre", { class: "mono" }, JSON.stringify(s.detail, null, 2));
      r.body.append(h("details", {}, h("summary", {}, "data"), pre));
    }
  }

  private updateTimers(): void {
    for (const r of this.rows) if (r.status === "start" && r.timer) r.timer.textContent = fmtMs(Date.now() - r.started);
  }
}
