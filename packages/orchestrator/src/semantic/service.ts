// The semantic layer's quayline half. Amounts are NOT secret from the agent (they end up public on chain anyway), so there are no
// handles: expense queries return the real records and their exact total, and calculations are CHECKED here rather than trusted to
// the model: `verify` evaluates an expression exactly and compares it with the result the agent (or the user) claims.
//   queryExpenses -> the user's own recorded expenses for explicit dates (+ exact total, summed in base units)
//   verify        -> exact arithmetic checker (calc.ts)
// Nothing here can create a payment: a proposal still goes through propose_transfer and the kernel, caps, simulation and approval.
import type { Address, ExpenseRow, VaultApi } from "@quayline/shared";
import { fromBaseUnits } from "../util.ts";
import { CalcError, verify, type Verification } from "./calc.ts";

export interface DateRange { start: string; end: string }
export const MAX_SPAN_DAYS = 366;
/** records returned individually; the total always covers ALL matching records */
export const MAX_RECORDS = 100;
export type SemErr = { ok: false; code: string; reason: string };
export type SemOk<T> = { ok: true } & T;
const err = (code: string, reason: string): SemErr => ({ ok: false, code, reason });

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
function dayMs(s: string): number | null {
  const m = DAY.exec(s); if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  const d = new Date(t);
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]! ? t : null;
}

export interface SemanticDeps {
  vault: Pick<VaultApi, "expenses" | "policy">;
  now: () => number;
}
type Tok = { symbol: string; address: Address; decimals: number };

export interface ExpenseListing {
  token: string; range: DateRange; count: number;
  /** exact sum of ALL matching records, human units */
  total: string;
  /** up to MAX_RECORDS records, oldest first; `truncated` says whether some are missing from the list (never from the total) */
  expenses: { day: string; amount: string; category: string | null }[];
  truncated: boolean;
}

export class SemanticService {
  constructor(private d: SemanticDeps) {}

  private tok(symbol: string): Tok | undefined { return (this.d.vault.policy().tokens as Tok[]).find((t) => t.symbol === symbol); }

  /** Read-only query over the user's expense records for explicit dates. */
  queryExpenses(q: { from: string; to: string; token: string; category?: string; contactId?: string }): SemOk<ExpenseListing> | SemErr {
    const a = dayMs(q.from), b = dayMs(q.to);
    if (a === null || b === null || a > b) return err("DATE_RANGE_INVALID", "from/to must be real YYYY-MM-DD dates with from <= to");
    if ((b - a) / 86_400_000 + 1 > MAX_SPAN_DAYS) return err("DATE_RANGE_INVALID", "range too long");
    const tok = this.tok(q.token); if (!tok) return err("TOKEN_NOT_ALLOWLISTED", "unknown token");
    const range = { start: q.from, end: q.to };
    const rows: ExpenseRow[] = this.d.vault.expenses({ ...range, token: tok.address, ...(q.category ? { category: q.category } : {}), ...(q.contactId ? { contactId: q.contactId } : {}) });
    const total = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
    const h = (u: string) => fromBaseUnits(u, tok.decimals);
    return {
      ok: true, token: tok.symbol, range, count: rows.length, total: h(total.toString()),
      expenses: rows.slice(0, MAX_RECORDS).map((r) => ({ day: r.day, amount: h(r.amount), category: r.category })), truncated: rows.length > MAX_RECORDS,
    };
  }

  /** Check a calculation: the true value of `expr`, and whether `claimed` (if given) is exactly it. `token` only sets the number of
   *  decimals the result is shown with (the token's own); without it 18. */
  verify(expr: string, opts: { token?: string; claimed?: string } = {}):SemOk<Verification & { token?: string }> | SemErr {
    let decimals = 18, symbol: string | undefined;
    if (opts.token !== undefined) {
      const t = this.tok(opts.token); if (!t) return err("TOKEN_NOT_ALLOWLISTED", "unknown token");
      decimals = t.decimals; symbol = t.symbol;
    }
    try { return { ok: true, ...verify(expr, { decimals, ...(opts.claimed !== undefined ? { claimed: opts.claimed } : {}) }), ...(symbol ? { token: symbol } : {}) }; }
    catch (e) { return e instanceof CalcError ? err(e.code, e.message) : err("EXPR_INVALID", "bad expression"); }
  }
}
