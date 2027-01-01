// get_limits: caps and allowed tokens from the vault policy (the kernel's input), human units.
import { call, isObj, ok, refuse, type Plan, type ToolOutcome } from "../../src/skill.ts";

const DEC = /^\d{1,80}(\.\d{1,18})?$/;
const FIELDS = ["perTx", "daily", "newRecipient", "spentToday", "remainingToday"] as const;

export function plan(): Plan { return call({ op: "limits" }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body) || !Array.isArray(body.chainIds) || !body.chainIds.every(Number.isInteger) || !Number.isInteger(body.approvalTtlSeconds) || !Array.isArray(body.tokens))
    return refuse("ORCHESTRATOR_ERROR");
  const tokens = [];
  for (const t of body.tokens) {
    if (!isObj(t) || typeof t.symbol !== "string" || !/^[A-Za-z0-9]{1,11}$/.test(t.symbol) || !FIELDS.every((f) => typeof t[f] === "string" && DEC.test(t[f])))
      return refuse("ORCHESTRATOR_ERROR");
    if (t.reservedToday !== undefined && (typeof t.reservedToday !== "string" || !DEC.test(t.reservedToday))) return refuse("ORCHESTRATOR_ERROR");
    tokens.push({ symbol: t.symbol, perTx: t.perTx, daily: t.daily, newRecipient: t.newRecipient, spentToday: t.spentToday, ...(t.reservedToday !== undefined ? { reservedToday: t.reservedToday } : {}), remainingToday: t.remainingToday });
  }
  return ok({
    chainIds: [...body.chainIds], allowedTokens: tokens.map((t) => t.symbol), tokens, approvalTtlSeconds: body.approvalTtlSeconds,
    note: "newRecipient applies to raw addresses that are not saved contacts. reservedToday: payments waiting for approval or confirmation; they count against the daily cap. Caps change only in the app, by the user.",
  });
}
