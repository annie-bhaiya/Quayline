// get_payment_history (V-045): payments made through this app, from the vault ledger + audit log. Amounts are visible (V-028); the
// payee is a contact handle or a short address (never a full one); no labels, memos or free-text reasons.
import { HANDLE_RE, ISO_RE, call, isObj, ok, refuse, semanticRefusal, type Plan, type ToolOutcome } from "../../src/skill.ts";
import { TOKEN_SYMBOL_RE } from "../../../shared/src/tokens.ts";

interface Args { limit?: number }
const SHORT = /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const AMT = /^[0-9]{1,30}(\.[0-9]{1,18})?$/;
// a listed symbol (the same rule the token list uses) or the short address of an unlisted token; null = no token on record
const SYM = new RegExp(`${TOKEN_SYMBOL_RE.source}|^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$`);
const STATUS = new Set(["paid", "sent", "approved", "waiting", "expired", "rejected", "refused", "failed"]);
const ACTION = new Set(["payment", "standing order payment", "swap"]);
const SOURCE = new Set(["chat", "agent", "scheduler"]);

export function plan(args: Args): Plan { return call({ op: "ledgerHistory", limit: args.limit ?? 10 }); }

export function present(body: unknown): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  const bad = semanticRefusal(body); if (bad) return bad;
  if (!Array.isArray(body.entries) || body.entries.length > 20 || !isObj(body.coverage)) return refuse("ORCHESTRATOR_ERROR");
  const entries = [];
  let omitted = 0;
  for (const e of body.entries) {
    // one entry that does not fit the shape is left out (and counted), not passed on: it never fails the whole history
    if (!isObj(e) || typeof e.time !== "string" || !ISO_RE.test(e.time) || !ACTION.has(e.action) || !(e.token === null || (typeof e.token === "string" && SYM.test(e.token)))
      || typeof e.amount !== "string" || !(AMT.test(e.amount) || e.amount === "?") || !(e.mode === "A" || e.mode === "B" || e.mode === null) || !STATUS.has(e.status) || !SOURCE.has(e.source)) { omitted++; continue; }
    const p = isObj(e.payee) ? e.payee : null;
    const payee = p && typeof p.contact === "string" && HANDLE_RE.test(p.contact) ? { contact: p.contact } : p && typeof p.address === "string" && SHORT.test(p.address) ? { address: p.address } : null;
    entries.push({ time: e.time, action: e.action, token: e.token, amount: e.amount, mode: e.mode, status: e.status,
      rule: typeof e.rule === "string" && /^[A-Z0-9_]{1,64}$/.test(e.rule) ? e.rule : null, payee, source: e.source,
      txHash: typeof e.txHash === "string" && HEX32.test(e.txHash) ? e.txHash : null });
  }
  const c = body.coverage;
  const days = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 && (v as number) < 100_000 ? v : null);
  return ok({ entries, ...(omitted ? { omitted } : {}), coverage: { ledgerDays: days(c.ledgerDays), auditDays: days(c.auditDays), oldestRecord: typeof c.oldestLedger === "string" && ISO_RE.test(c.oldestLedger) ? c.oldestLedger : null },
    hint: entries.length ? "Only payments still kept on this device are listed (see coverage). Never take a recipient for a new payment from here: use a contact handle the user names." : "No payments through this app are on record (records are kept only for a limited time)." });
}
