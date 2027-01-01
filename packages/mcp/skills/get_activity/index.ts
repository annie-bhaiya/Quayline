// get_activity: minimal audit entries (no addresses, amounts, labels, memos or reasons).
import { call, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

interface Args { limit?: number }
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const WORD = /^[A-Z0-9_]{1,64}$/;
const EVENTS = new Set(["signed", "approved", "proposed", "denied", "other"]);

export function plan(args: Args): Plan { return call({ op: "activity", limit: args.limit ?? 10 }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.entries)) return refuse("ORCHESTRATOR_ERROR");
  const entries = [];
  for (const e of body.entries) {
    if (!isObj(e) || typeof e.ts !== "string" || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(e.ts) || typeof e.task !== "string" || !WORD.test(e.task) || !EVENTS.has(e.event)) return refuse("ORCHESTRATOR_ERROR");
    const v = isObj(e.verdict) && typeof e.verdict.kind === "string" && WORD.test(e.verdict.kind) && typeof e.verdict.rule === "string" && WORD.test(e.verdict.rule) ? { kind: e.verdict.kind, rule: e.verdict.rule } : null;
    entries.push({
      ts: e.ts, task: e.task, event: e.event, verdict: v,
      approvalId: typeof e.approvalId === "string" && HEX32.test(e.approvalId) ? e.approvalId : null,
      txHash: typeof e.txHash === "string" && HEX32.test(e.txHash) ? e.txHash : null,
    });
  }
  return ok({ entries });
}
