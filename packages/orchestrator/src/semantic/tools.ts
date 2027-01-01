// Semantic layer, chat path (V-044): the READ-ONLY tools the chat model may call partway through its answer.
//   time_range          -> exact dates for "this month", "last week", ... (code does the calendar, never the model)
//   spend_total         -> what the user spent in a date range: wallet payments (ledger) + recorded expenses, exact totals (ref s1..)
//   recent_transactions -> the last N wallet payments, optionally to one payee, each with a ref (t1 = newest) the model can point at
//   last_payment        -> V-048: the newest payment, to one payee or (no payee) to anyone; says so when none is on record
//   calculate           -> exact arithmetic and logic (calc.ts) over decimals and the refs above; the model never does arithmetic itself
// Tools only READ the vault. Nothing here can create a payment: a proposal leaves the loop as a typed Intent and goes through the
// normal slots / provenance / kernel / simulation / approval path (loop.ts, pipeline.ts).
// Other features add read-only tools with `registerSemanticTool` (one definition: run, what the model may see, a line for the skill).
import { budgetCategory, budgetMembers, categoryKey, dayOf, type Address, type Contact, type VaultApi } from "../../../shared/src/index.ts";
import { fromBaseUnits, lower, shortAddr } from "../util.ts";
import { findSavedContact } from "../agent.ts";
import { CalcError, evaluateFull, parseDecimal, ratToDecimal, type Branch, type Rat, type RefValue } from "./calc.ts";

export const PERIODS = ["today", "yesterday", "this_week", "last_week", "this_month", "last_month", "last_7_days", "last_30_days", "this_year"] as const;
export type Period = (typeof PERIODS)[number];
/** "no time named" ("how much did I spend on groceries"): everything the wallet has on record, at most MAX_SPAN_DAYS back. */
export const ALL_TIME = "all_time";
export const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"] as const;
export const MAX_TX = 15;
export const TOOL_NAMES = ["time_range", "spend_total", "recent_transactions", "last_payment", "calculate"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** What the model may pass. Every field is optional and checked per tool; unknown values are refused, never guessed. */
export interface ToolArgs {
  period?: string | null; month?: string | null; from?: string | null; to?: string | null; token?: string | null; limit?: number | null;
  expression?: string | null; claimed?: string | null;
  /** V-048: who a payment went to: a contact id (placeholders already restored by the loop) or a full address */
  payee?: string | null;
  /** a kind of spending the user named ("groceries"): spend_total counts expenses noted under it and payments to its budget's payees */
  category?: string | null;
}
export type ToolErr = { ok: false; code: string; reason: string };
export type ToolResult<T> = ({ ok: true } & T) | ToolErr;
const err = (code: string, reason: string): ToolErr => ({ ok: false, code, reason });

/** One wallet payment as the model sees it. `ref` is what a proposal points at; the address never goes to the model, only a label. */
export interface TxView {
  ref: string; day: string; token: string; amount: string; mode: "A" | "B";
  payee: string;                       // saved contact label, or a short address
}
/** Server-side record behind a TxView: what a `to_from` reference resolves to. Never sent to a model. `anyPayee`: it was returned
 *  as "the newest payment to anyone" (no payee named), which the approval says. */
export interface TxRecord { ref: string; address: Address; token: string; amountBase: string; amount: string; day: string; payee: string; contact: Contact | undefined; anyPayee?: boolean }
/** A spend_total result a calculation can name (s1..). */
export interface SpendRecord { ref: string; token: string; total: string; from: string; to: string; note?: string }
/** A calculation of this turn (c1..). `value` is "true"/"false" for a comparison. */
export interface CalcRecord {
  ref: string; expression: string; value: string; token: string | null; exact: boolean;
  /** V-048 */
  boolean: boolean; rat: Rat | null; shown: string; branches: Branch[]; refs: string[]; literals: string[]; amountRefs: string[]; amountLiterals: string[]; tokenLiterals: string[];
}

export interface ToolDeps {
  vault: Pick<VaultApi, "expenses" | "policy" | "ledger" | "contacts">;
  now: () => number;                    // seconds
}
type Tok = { symbol: string; address: Address; decimals: number };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
function dayMs(s: string): number | null {
  const m = DAY.exec(s); if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!), d = new Date(t);
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]! ? t : null;
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const MAX_SPAN_DAYS = 366;

/** Calendar for a named period, in UTC days (the same day the expense records and `dayOf` use). Weeks start on Monday. */
export function periodRange(p: Period, nowSec: number): { from: string; to: string } {
  const n = new Date(nowSec * 1000);
  const y = n.getUTCFullYear(), m = n.getUTCMonth(), d = n.getUTCDate();
  const today = Date.UTC(y, m, d), DAYMS = 86_400_000;
  const dow = (n.getUTCDay() + 6) % 7;     // Monday = 0
  switch (p) {
    case "today": return { from: iso(today), to: iso(today) };
    case "yesterday": return { from: iso(today - DAYMS), to: iso(today - DAYMS) };
    case "this_week": return { from: iso(today - dow * DAYMS), to: iso(today) };
    case "last_week": return { from: iso(today - (dow + 7) * DAYMS), to: iso(today - (dow + 1) * DAYMS) };
    case "this_month": return { from: iso(Date.UTC(y, m, 1)), to: iso(today) };
    case "last_month": return { from: iso(Date.UTC(y, m - 1, 1)), to: iso(Date.UTC(y, m, 0)) };
    case "last_7_days": return { from: iso(today - 6 * DAYMS), to: iso(today) };
    case "last_30_days": return { from: iso(today - 29 * DAYMS), to: iso(today) };
    case "this_year": return { from: iso(Date.UTC(y, 0, 1)), to: iso(today) };
  }
}

// ---------------------------------------------------------------------------------------------- extension point
/** Masking the loop applies to what a tool returns (identity locally; Redactor placeholders in masked turns). */
export interface ViewMask { masked: boolean; out(kind: "AMT" | "ADDR" | "CONTACT" | "MEMO", real: string): string }
/** A read-only tool another feature adds to the loop. `view` decides what the model sees: every private field must go through
 *  `m.out` (it is the only thing sent in masked turns, nothing is passed through by default). `doc` is one or two lines appended to
 *  the model's instructions under "## More tools". Only the existing ToolArgs fields can be used as arguments. A refusal's `reason`
 *  reaches the model as it is, also in masked turns: it must not contain private values. */
export interface SemanticToolDef {
  name: string;
  doc: string;
  run(tools: SemanticTools, a: ToolArgs): ToolResult<Record<string, unknown>> | Promise<ToolResult<Record<string, unknown>>>;
  view(r: Record<string, any> & { ok: true }, m: ViewMask): Record<string, unknown>;
  summarize?(r: Record<string, any> & { ok: true }): string;
}
const EXTRA = new Map<string, SemanticToolDef>();
/** Add a read-only tool to the chat loop. Returns a function that removes it again (tests). */
export function registerSemanticTool(d: SemanticToolDef): () => void {
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(d.name) || (TOOL_NAMES as readonly string[]).includes(d.name) || EXTRA.has(d.name)) throw new Error(`semantic tool name ${d.name} is invalid or taken`);
  EXTRA.set(d.name, d);
  return () => { if (EXTRA.get(d.name) === d) EXTRA.delete(d.name); };
}
export function extraTool(name: string): SemanticToolDef | undefined { return EXTRA.get(name); }
export function toolNames(): string[] { return [...TOOL_NAMES, ...EXTRA.keys()]; }
export function extraToolDocs(): string { return [...EXTRA.values()].map((d) => d.doc.trim()).join("\n"); }

const catStem = categoryKey;   // "grocery", "Groceries" and "groceries" are one category word; "coffee" and "coffees" too

export class SemanticTools {
  /** refs handed out in this conversation turn: t1.. (payments; t1 = the newest of the first listing) -> the record behind them.
   *  A payment keeps its ref for the whole turn, so a later listing never silently re-points an earlier ref. */
  readonly txs = new Map<string, TxRecord>();
  private txKey = new Map<string, string>();
  /** spend totals of this turn: s1.. */
  readonly spends = new Map<string, SpendRecord>();
  /** calculations of this turn: c1.. -> exact result a proposal may take its amount from */
  readonly calcs = new Map<string, CalcRecord>();
  constructor(readonly d: ToolDeps) {}

  private tok(symbol: string | null | undefined): Tok | undefined {
    return (this.d.vault.policy().tokens as Tok[]).find((t) => t.symbol.toUpperCase() === (symbol ?? "").toUpperCase());   // V-047: any listed symbol, case-insensitive
  }
  private tokByAddr(a: string): Tok | undefined { return (this.d.vault.policy().tokens as Tok[]).find((t) => lower(t.address) === lower(a)); }
  private tokenNames(): string { return (this.d.vault.policy().tokens as Tok[]).map((t) => t.symbol).join(" or "); }
  /** the symbols in the policy token list (for "$" = USDC: see grounding.ts) */
  tokenSymbols(): string[] { return (this.d.vault.policy().tokens as Tok[]).map((t) => t.symbol); }

  run(name: string, a: ToolArgs): ToolResult<Record<string, unknown>> | Promise<ToolResult<Record<string, unknown>>> {
    switch (name) {
      case "time_range": return this.timeRange(a);
      case "spend_total": return this.spendTotal(a);
      case "recent_transactions": return this.recent(a);
      case "last_payment": return this.lastPayment(a);
      case "calculate": return this.calculate(a);
      default: { const x = EXTRA.get(name); return x ? x.run(this, a) : err("UNKNOWN_TOOL", "no such tool"); }
    }
  }

  timeRange(a: ToolArgs): ToolResult<{ period: string; from: string; to: string }> {
    if (a.month) {
      // a month NAME: the most recent such month that has started (this year's if it has begun, else last year's); the current month ends today
      const mi = (MONTHS as readonly string[]).indexOf(a.month.toLowerCase());
      if (mi < 0) return err("MONTH_UNKNOWN", "month must be a month name, january to december");
      const n = new Date(this.d.now() * 1000), y = n.getUTCFullYear() - (mi > n.getUTCMonth() ? 1 : 0);
      const last = Date.UTC(y, mi + 1, 0), today = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
      return { ok: true, period: `${MONTHS[mi]} ${y}`, from: iso(Date.UTC(y, mi, 1)), to: iso(Math.min(last, today)) };
    }
    if (a.period === ALL_TIME) return { ok: true, period: ALL_TIME, ...this.allTimeRange() };
    if (!(PERIODS as readonly string[]).includes(a.period ?? "")) return err("PERIOD_UNKNOWN", `period must be one of: ${PERIODS.join(", ")}, ${ALL_TIME}`);
    return { ok: true, period: a.period!, ...periodRange(a.period as Period, this.d.now()) };
  }

  /** From the oldest record the wallet holds (payment or noted expense) to today; never more than a year back (MAX_SPAN_DAYS). */
  private allTimeRange(): { from: string; to: string } {
    const today = dayOf(this.d.now()), floor = iso(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8)) - (MAX_SPAN_DAYS - 1) * 86_400_000);
    const days = [this.oldestDay(), ...this.d.vault.expenses({ start: "0000-01-01", end: "9999-12-31" }).map((e) => e.day)].filter((x): x is string => !!x).sort();
    return { from: days.length && days[0]! > floor ? days[0]! : days.length ? floor : today, to: today };
  }

  /** The oldest day the ledger still holds, or null when it is empty (it keeps a limited window: vault RETENTION). */
  private oldestDay(): string | null {
    const all = this.d.vault.ledger(100000);
    return all.length ? dayOf(Math.min(...all.map((l) => l.ts))) : null;
  }

  /** A category the user named -> what counts under it. Categories exist only where the user made them: expenses noted under the
   *  name, payments they saved under it in the approval window, and budgets (Limits) that tie saved payees to it. "grocery" and
   *  "Groceries" are the same word. A payment counts when it was saved under the category or its payee is in such a budget. */
  private categoryScope(raw: string, tok: Tok): ToolErr | { members: Set<string>; budgeted: boolean } {
    const want = catStem(raw);
    if (!want || want.length > 40) return err("CATEGORY_UNKNOWN", "no category with that name is recorded");
    const budgets = (this.d.vault.policy().budgets ?? []).filter((b) => catStem(budgetCategory(b)) === want);
    const noted = this.d.vault.expenses({ start: "0000-01-01", end: "9999-12-31" }).some((e) => e.category && catStem(e.category) === want);
    const saved = this.d.vault.ledger(100000).some((l) => l.category && catStem(l.category) === want);   // a payment the user saved under it
    if (!budgets.length && !noted && !saved) return err("CATEGORY_UNKNOWN", "no category with that name is recorded (a category exists when you note an expense under it, save a payment under it, or set a budget for it)");
    const ids = new Set(budgets.filter((b) => lower(b.token) === lower(tok.address)).flatMap((b) => budgetMembers(b)));
    const members = new Set(this.d.vault.contacts().filter((c) => ids.has(c.id)).map((c) => lower(c.address)));
    return { members, budgeted: budgets.length > 0 };
  }

  /** Wallet payments (ledger) + the user's recorded expenses in [from, to], one token, exact totals. */
  spendTotal(a: ToolArgs): ToolResult<{ ref: string; token: string; from: string; to: string; payments: { count: number; total: string }; recordedExpenses: { count: number; total: string }; total: string; note?: string }> {
    // V-048: a named period may be given directly (one step less for the model); the calendar is still code
    const allTime = a.period === ALL_TIME && !a.from && !a.to;
    if (allTime) a = { ...a, ...this.allTimeRange() };
    else if (a.period != null && !a.from && !a.to) {
      if (!(PERIODS as readonly string[]).includes(a.period)) return err("PERIOD_UNKNOWN", `period must be one of: ${PERIODS.join(", ")}, ${ALL_TIME}`);
      a = { ...a, ...periodRange(a.period as Period, this.d.now()) };
    }
    // a month named by the user ("in December") may be given directly too: code picks the year
    if (a.month != null && a.period == null && !a.from && !a.to) { const r = this.timeRange({ month: a.month }); if (!r.ok) return r; a = { ...a, from: r.from, to: r.to }; }
    const f = dayMs(a.from ?? ""), t = dayMs(a.to ?? "");
    if (f === null || t === null || f > t) return err("DATE_RANGE_INVALID", "from/to must be real YYYY-MM-DD dates with from <= to (or give a period)");
    if ((t - f) / 86_400_000 + 1 > MAX_SPAN_DAYS) return err("DATE_RANGE_INVALID", "range too long");
    if (!a.token) return err("TOKEN_REQUIRED", `no token given: call spend_total once for each token (${this.tokenNames()}) and report each separately; never add different tokens together`);
    const tok = this.tok(a.token); if (!tok) return err("TOKEN_NOT_ALLOWLISTED", `token must be ${this.tokenNames()}`);
    // payments only: a swap (kind "swap") converts the user's own tokens, it pays nobody (V-047)
    let scope: { members: Set<string>; budgeted: boolean } | null = null;
    if (a.category) { const c = this.categoryScope(a.category, tok); if ("ok" in c) return c; scope = c; }
    const rows = this.payments(100000).filter((l) => lower(l.token) === lower(tok.address) && dayOf(l.ts) >= a.from! && dayOf(l.ts) <= a.to! && (!scope || scope.members.has(lower(l.to)) || (!!l.category && catStem(l.category) === catStem(a.category!))));
    const pay = rows.reduce((s, r) => s + BigInt(r.amount), 0n);
    // a category counts the expenses noted under it (no payee: an expense tied to a payee is that payee's, as in budgets)
    const exp = this.d.vault.expenses({ start: a.from!, end: a.to!, token: tok.address }).filter((e) => !scope || (e.category !== null && catStem(e.category) === catStem(a.category!) && !e.contactId));
    const rec = exp.reduce((s, r) => s + BigInt(r.amount), 0n);
    const oldest = this.oldestDay();
    const h = (v: bigint) => fromBaseUnits(v.toString(), tok.decimals);
    // the wallet keeps payment records for a limited time: say so instead of presenting a partial sum as complete
    const catNote = scope && !scope.members.size ? "no budget ties any payee to this category in this token, so only expenses you noted under it and payments you saved under it are counted" : undefined;
    const rangeNote = oldest === null || a.from! < oldest ? (oldest === null ? "no wallet payments are on record" : `wallet payments are on record only from ${oldest}`) : undefined;
    const allNote = allTime ? `no time was named: this covers everything on record, ${a.from} to ${a.to} (the wallet keeps payment records for a limited time)` : undefined;
    const note = [catNote, allNote, rangeNote].filter(Boolean).join("; ") || undefined;
    const ref = `s${this.spends.size + 1}`;
    this.spends.set(ref, { ref, token: tok.symbol, total: h(pay + rec), from: a.from!, to: a.to!, ...(note ? { note } : {}) });
    return {
      ok: true, ref, token: tok.symbol, from: a.from!, to: a.to!,
      payments: { count: rows.length, total: h(pay) }, recordedExpenses: { count: exp.length, total: h(rec) }, total: h(pay + rec),
      ...(note ? { note } : {}),
    };
  }

  /** V-048: a payee the model named -> the address its payments went to. A saved contact id, or a full address; nothing else. */
  private payeeAddr(p: string | null | undefined): { address: Address } | null | "bad" {
    if (p == null || p === "") return null;
    const s = p.trim();
    if (/^0x[0-9a-fA-F]{40}$/.test(s)) return { address: lower(s) };
    const c = this.d.vault.contacts().find((x) => x.id === s) ?? this.d.vault.contacts().filter((x) => x.label.toLowerCase() === s.toLowerCase()).at(0);
    return c ? { address: lower(c.address) } : "bad";
  }
  /** Ledger rows that paid a payee. A swap row's `to` is the Uniswap router: read as a payment, "pay 10 less than last time" would
   *  send tokens to the router (anyone can sweep them), so swaps never become a t-ref, a payee or part of a spend total. */
  private payments(limit: number): ReturnType<VaultApi["ledger"]> { return this.d.vault.ledger(limit).filter((l) => (l.kind ?? "payment") === "payment"); }
  /** Ledger rows newest first, filtered by token and payee. */
  private rows(a: ToolArgs, max: number): ToolErr | { rows: ReturnType<VaultApi["ledger"]>; want: Tok | undefined; payee: Address | null } {
    let want: Tok | undefined;
    if (a.token) { want = this.tok(a.token); if (!want) return err("TOKEN_NOT_ALLOWLISTED", `token must be ${this.tokenNames()}`); }
    const p = this.payeeAddr(a.payee);
    if (p === "bad") return err("PAYEE_UNKNOWN", "payee must be a contact id from CONTACTS");
    const rows = this.payments(500).sort((x, y) => y.ts - x.ts)
      .filter((l) => (!want || lower(l.token) === lower(want.address)) && (!p || lower(l.to) === p.address)).slice(0, max);
    return { rows, want, payee: p?.address ?? null };
  }
  /** A ledger row -> its ref (the same row keeps the same ref for the whole turn) and the view the model gets. */
  private remember(l: ReturnType<VaultApi["ledger"]>[number], contacts: Contact[], anyPayee = false): TxView | null {
    const tok = this.tokByAddr(l.token); if (!tok) return null;
    const key = `${l.ts}|${lower(l.to)}|${lower(l.token)}|${l.amount}|${l.approvalId}`;
    let ref = this.txKey.get(key);
    const amount = fromBaseUnits(l.amount, tok.decimals), c = findSavedContact(l.to, contacts);
    const day = dayOf(l.ts), payee = c ? c.label : shortAddr(l.to);
    if (!ref) {
      ref = `t${this.txs.size + 1}`; this.txKey.set(key, ref);
      this.txs.set(ref, { ref, address: lower(l.to) as Address, token: tok.symbol, amountBase: l.amount, amount, day, payee, contact: c, ...(anyPayee ? { anyPayee } : {}) });
    } else if (anyPayee) this.txs.get(ref)!.anyPayee = true;
    return { ref, day, token: tok.symbol, amount, mode: l.mode, payee };
  }

  /** The last N wallet payments, newest first (t1 = the previous transaction), optionally to one payee and in one token. */
  recent(a: ToolArgs): ToolResult<{ transactions: TxView[]; count: number; note?: string }> {
    const limit = a.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TX) return err("LIMIT_INVALID", `limit must be 1-${MAX_TX}`);
    const r = this.rows(a, limit); if ("ok" in r) return r;
    const contacts = this.d.vault.contacts();
    const out = r.rows.flatMap((l) => this.remember(l, contacts) ?? []);
    return { ok: true, transactions: out, count: out.length, ...(out.length < limit ? { note: this.retentionNote() } : {}) };
  }

  /** V-048: the newest payment to `payee` (or, without one, to anyone: "last time" with no name means the newest payment overall).
   *  None found is an answer, with the reason the ledger may not have it. */
  lastPayment(a: ToolArgs): ToolResult<{ found: boolean; scope: "payee" | "any"; transaction?: TxView; note?: string }> {
    const r = this.rows(a, 1); if ("ok" in r) return r;
    const scope = r.payee ? "payee" : "any";
    const tx = r.rows[0] ? this.remember(r.rows[0], this.d.vault.contacts(), scope === "any") : null;
    if (!tx) return { ok: true, found: false, scope, note: `no such payment is on record. ${this.retentionNote()}` };
    return { ok: true, found: true, scope, transaction: tx };
  }
  private retentionNote(): string {
    const o = this.oldestDay();
    return `The wallet keeps payment records for a limited time (normally 30 days); ${o ? `the oldest one on record is from ${o}` : "none are on record"}.`;
  }

  /** A ref in an expression -> its exact value and token. */
  private ref(name: string): RefValue | undefined {
    const t = this.txs.get(name);
    if (t) { const r = parseDecimal(t.amount); return r ? { value: r, unit: t.token, shown: `${t.amount} ${t.token}` } : undefined; }
    const s = this.spends.get(name);
    if (s) { const r = parseDecimal(s.total); return r ? { value: r, unit: s.token, shown: `${s.total} ${s.token}` } : undefined; }
    const c = this.calcs.get(name);
    if (c) return c.boolean ? { value: c.value === "true", shown: `(${c.shown})` } : c.rat ? { value: c.rat, unit: c.token, shown: `${c.value}${c.token ? ` ${c.token}` : ""}` } : undefined;
    return undefined;
  }

  /** Exact arithmetic and logic. A successful result gets a ref (c1..) that a proposal can take its amount from. Refs t1/s1/c1 carry
   *  their token: amounts in different tokens are refused, and `token` must agree with the refs. */
  calculate(a: ToolArgs): ToolResult<{ ref: string; result: string; exact: boolean; token?: string; matches?: boolean; difference?: string; branches?: { took: "then" | "else" }[] }> {
    if (typeof a.expression !== "string" || !a.expression.trim()) return err("EXPR_INVALID", "expression is required");
    let argTok: Tok | undefined;
    if (a.token) { argTok = this.tok(a.token); if (!argTok) return err("TOKEN_NOT_ALLOWLISTED", `token must be ${this.tokenNames()}`); }
    try {
      const e = evaluateFull(a.expression, { ref: (n) => this.ref(n) });
      const ref = `c${this.calcs.size + 1}`;
      const base = { ref, expression: a.expression.trim(), shown: e.shown, branches: e.branches, refs: e.refs, literals: e.literals, amountRefs: e.amountRefs, amountLiterals: e.amountLiterals, tokenLiterals: e.tokenLiterals };
      const br = e.branches.length ? { branches: e.branches.map((b) => ({ took: b.took })) } : {};
      if (typeof e.value === "boolean") {
        if (a.claimed) return err("CLAIM_INVALID", "the expression is a comparison (true/false); there is no number to check a claim against");
        this.calcs.set(ref, { ...base, value: String(e.value), token: null, exact: true, boolean: true, rat: null });
        return { ok: true, ref, result: String(e.value), exact: true, ...br };
      }
      if (argTok && e.unit && e.unit !== argTok.symbol) return err("TOKEN_MISMATCH", `the amounts in this expression are in ${e.unit}, not ${argTok.symbol}; there is no price feed to convert between them`);
      const symbol = e.unit ?? argTok?.symbol ?? null;
      const decimals = symbol ? this.tok(symbol)!.decimals : 18;
      const { value, exact } = ratToDecimal(e.value, decimals);
      let matches: boolean | undefined, difference: string | undefined;
      if (a.claimed) {
        const c = parseDecimal(a.claimed);
        if (!c) return err("CLAIM_INVALID", "the claimed result must be a plain decimal like 20.5");
        matches = c.num * e.value.den === e.value.num * c.den;
        if (!matches) difference = ratToDecimal({ num: c.num * e.value.den - e.value.num * c.den, den: c.den * e.value.den }, Math.max(decimals, 18)).value;
      }
      this.calcs.set(ref, { ...base, value, token: symbol, exact, boolean: false, rat: e.value });
      return { ok: true, ref, result: value, exact, ...(symbol ? { token: symbol } : {}), ...(matches !== undefined ? { matches } : {}), ...(difference !== undefined ? { difference } : {}), ...br };
    } catch (e) { return e instanceof CalcError ? err(e.code, e.message) : err("EXPR_INVALID", "bad expression"); }
  }
}
