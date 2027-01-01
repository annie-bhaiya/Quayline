// Exact arithmetic CHECKER. The agent (an LLM) is not trusted to do arithmetic: when the user gives it a calculation, it writes the
// calculation as an expression here and the wallet evaluates it with exact rational arithmetic (bigint fractions: no floats, no eval)
// and, if the agent or the user claims a result, says whether the claim is right. The agent sees the real numbers (amounts are public
// on chain anyway); what it cannot do is make a wrong number look right.
//   expr := call | DECIMAL | REF
//   call := add(expr,expr,...) | sub(expr,expr) | mul(expr,expr,...) | div(expr,expr) | sum(...) | min(...) | max(...)
//         | abs(expr) | round_down_to(expr,DIGITS)                                   (numbers)
//         | lt gt le ge eq ne (expr,expr)  | and(...) | or(...) | not(expr)        (true / false)          V-048
//         | if(cond,expr,expr)                                                      (only the chosen branch is evaluated)
//   REF  := t1, s1, c1 ... a value the caller resolves (the chat tools: a payment, a spend total, an earlier result). Without a
//           resolver (the MCP checker) a ref is an error: there are no variables.
// A ref may carry a UNIT (its token). Units follow the arithmetic: amounts in different tokens cannot be added, compared or mixed;
// mul by a plain number keeps the unit, div of two amounts in the same token is a plain ratio. There is no price feed.
export class CalcError extends Error { constructor(public code: string, m: string) { super(m); } }
/** An exact fraction, den > 0, in lowest terms. */
export interface Rat { num: bigint; den: bigint }

const MAX_LEN = 300, MAX_DEPTH = 8, MAX_NODES = 60;
type Node = { k: "n"; r: Rat; s: string } | { k: "ref"; name: string } | { k: "c"; fn: string; args: Node[] };

const gcd = (a: bigint, b: bigint): bigint => { a = a < 0n ? -a : a; while (b) [a, b] = [b, a % b]; return a; };
const rat = (num: bigint, den: bigint): Rat => {
  if (den === 0n) throw new CalcError("EXPR_INVALID", "division by zero");
  if (den < 0n) { num = -num; den = -den; }
  const g = gcd(num, den) || 1n;
  return { num: num / g, den: den / g };
};
const add = (a: Rat, b: Rat) => rat(a.num * b.den + b.num * a.den, a.den * b.den);
const sub = (a: Rat, b: Rat) => rat(a.num * b.den - b.num * a.den, a.den * b.den);
const mul = (a: Rat, b: Rat) => rat(a.num * b.num, a.den * b.den);
const div = (a: Rat, b: Rat) => rat(a.num * b.den, a.den * b.num);
const cmp = (a: Rat, b: Rat) => { const d = a.num * b.den - b.num * a.den; return d < 0n ? -1 : d > 0n ? 1 : 0; };
export const ratEq = (a: Rat, b: Rat) => cmp(a, b) === 0;

/** "12.5" -> 25/2. Only plain non-negative decimals (the amount format of contracts/intent.schema.json). */
export function parseDecimal(s: string): Rat | null {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,18}))?$/.exec(s);
  if (!m) return null;
  const f = m[2] ?? "";
  return rat(BigInt(m[1]! + f), 10n ** BigInt(f.length));
}

const NUM_FNS = ["add", "sub", "mul", "div", "sum", "min", "max", "abs", "round_down_to"];
const CMP: Record<string, string> = { lt: "<", gt: ">", le: "<=", ge: ">=", eq: "=", ne: "!=" };
const FN_RE = /^(round_down_to|add|sub|mul|div|sum|min|max|abs|lt|gt|le|ge|eq|ne|and|or|not|if)\(/;

function parse(src: string): Node {
  if (src.length > MAX_LEN) throw new CalcError("EXPR_INVALID", "expression too long");
  let i = 0, nodes = 0;
  const ws = () => { while (src[i] === " ") i++; };
  const expr = (depth: number): Node => {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new CalcError("EXPR_INVALID", "expression too complex");
    ws();
    let m: RegExpMatchArray | null;
    const rest = src.slice(i);
    if ((m = rest.match(/^([0-9]{1,12})(?:\.([0-9]{1,18}))?(?![0-9a-zA-Z_])/))) {
      i += m[0].length;
      return { k: "n", r: parseDecimal(m[0])!, s: m[0] };
    }
    if ((m = rest.match(FN_RE))) {
      i += m[0].length; const args: Node[] = [];
      for (;;) {
        args.push(expr(depth + 1)); ws();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === ")") { i++; break; }
        throw new CalcError("EXPR_INVALID", "expected , or )");
      }
      return { k: "c", fn: m[1]!, args };
    }
    if ((m = rest.match(/^([a-z][0-9]{1,3})(?![0-9a-zA-Z_(])/))) { i += m[0].length; return { k: "ref", name: m[1]! }; }
    throw new CalcError("EXPR_INVALID", "unexpected token");
  };
  const n = expr(0); ws();
  if (i !== src.length) throw new CalcError("EXPR_INVALID", "trailing input");
  return n;
}

/** What a ref stands for. `shown` is how it is written in an explanation (e.g. "62.5 USDC"); default: the value. */
export interface RefValue { value: Rat | boolean; unit?: string | null; shown?: string }
export interface EvalOptions { ref?: (name: string) => RefValue | undefined }
/** One `if` the evaluation went through: the condition as written, the same with every ref replaced by its value, and its value. */
export interface Branch { condition: string; shown: string; value: boolean; took: "then" | "else"; refs: string[] }
export interface Evaluation {
  value: Rat | boolean;
  /** the whole expression with every ref replaced by its value ("62.5 USDC > 50") */
  shown: string;
  /** the token of the result when it comes from a ref (null = a plain number) */
  unit: string | null;
  branches: Branch[];
  /** every ref the expression names */
  refs: string[];
  /** every decimal written in the expression (thresholds included), as written */
  literals: string[];
  /** refs and decimals the RESULT is computed from (not the ones inside a condition) */
  amountRefs: string[]; amountLiterals: string[];
  /** decimals written as a direct term of add / sum / sub / min / max on a token amount ("add(t1, 1)"): each one IS an amount in that
   *  token, so it must come from the user's words or records (a plain factor, "mul(t1, add(1, 0.1))", is not one) */
  tokenLiterals: string[];
}
type V = { t: "num"; r: Rat; u: string | null } | { t: "bool"; b: boolean };

/** Exact value of an expression: a number (may be negative or a non-terminating fraction such as div(10,3)) or true / false. */
export function evaluateFull(src: string, opts: EvalOptions = {}): Evaluation {
  const root = parse(src.trim());
  const branches: Branch[] = [], refs = new Set<string>(), literals: string[] = [], amountRefs = new Set<string>(), amountLiterals: string[] = [], tokenLiterals: string[] = [];
  const refVal = (name: string): RefValue => {
    const v = opts.ref?.(name);
    if (!v) throw new CalcError("EXPR_INVALID", opts.ref ? `unknown ref ${name}` : "unknown name (there are no variables)");
    return v;
  };
  const show = (n: Node): string => {
    if (n.k === "n") return n.s;
    if (n.k === "ref") { const v = refVal(n.name); return v.shown ?? (typeof v.value === "boolean" ? String(v.value) : ratToDecimal(v.value, 18).value + (v.unit ? ` ${v.unit}` : "")); }
    if (CMP[n.fn] && n.args.length === 2) return `${show(n.args[0]!)} ${CMP[n.fn]} ${show(n.args[1]!)}`;
    if ((n.fn === "and" || n.fn === "or") && n.args.length >= 2) return n.args.map((a) => `(${show(a)})`).join(` ${n.fn} `);
    return `${n.fn}(${n.args.map(show).join(",")})`;
  };
  const text = (n: Node): string => (n.k === "n" ? n.s : n.k === "ref" ? n.name : `${n.fn}(${n.args.map(text).join(",")})`);
  const refsIn = (n: Node): string[] => (n.k === "ref" ? [n.name] : n.k === "c" ? [...new Set(n.args.flatMap(refsIn))] : []);
  const num = (v: V, fn: string): { r: Rat; u: string | null } => { if (v.t !== "num") throw new CalcError("EXPR_INVALID", `${fn} needs numbers, not true/false`); return v; };
  const bool = (v: V, fn: string): boolean => { if (v.t !== "bool") throw new CalcError("EXPR_INVALID", `${fn} needs a comparison (true/false), not a number`); return v.b; };
  const same = (us: (string | null)[], why: string): string | null => {
    const set = new Set(us.filter((u): u is string => u !== null));
    if (set.size > 1) throw new CalcError("UNIT_MISMATCH", `${why}: the amounts are in different tokens (${[...set].join(", ")}); there is no price feed to convert between them`);
    return set.size ? [...set][0]! : null;
  };
  const arity = (n: { fn: string; args: Node[] }, min: number, max = min) => {
    if (n.args.length < min || n.args.length > max) throw new CalcError("EXPR_INVALID", min === max ? `${n.fn} takes ${min} argument${min > 1 ? "s" : ""}` : `${n.fn} needs at least ${min} arguments`);
  };

  // `amount`: this node feeds the result (false inside a condition)
  const run = (n: Node, amount: boolean): V => {
    if (n.k === "n") { literals.push(n.s); if (amount) amountLiterals.push(n.s); return { t: "num", r: n.r, u: null }; }
    if (n.k === "ref") {
      refs.add(n.name); if (amount) amountRefs.add(n.name);
      const v = refVal(n.name);
      return typeof v.value === "boolean" ? { t: "bool", b: v.value } : { t: "num", r: v.value, u: v.unit ?? null };
    }
    const fn = n.fn;
    if (fn === "if") {
      arity(n, 3);
      const c = bool(run(n.args[0]!, false), "if");
      const took = c ? "then" : "else";
      branches.push({ condition: text(n.args[0]!), shown: show(n.args[0]!), value: c, took, refs: refsIn(n.args[0]!) });
      return run(n.args[c ? 1 : 2]!, amount);
    }
    if (CMP[fn]) {
      arity(n, 2);
      const [a, b] = n.args.map((x) => num(run(x, false), fn));
      same([a!.u, b!.u], "cannot compare");
      const d = cmp(a!.r, b!.r);
      return { t: "bool", b: fn === "lt" ? d < 0 : fn === "gt" ? d > 0 : fn === "le" ? d <= 0 : fn === "ge" ? d >= 0 : fn === "eq" ? d === 0 : d !== 0 };
    }
    if (fn === "and" || fn === "or") {
      arity(n, 2, 20);
      const vs = n.args.map((x) => bool(run(x, false), fn));
      return { t: "bool", b: fn === "and" ? vs.every(Boolean) : vs.some(Boolean) };
    }
    if (fn === "not") { arity(n, 1); return { t: "bool", b: !bool(run(n.args[0]!, false), fn) }; }
    if (fn === "round_down_to") {
      arity(n, 2);
      const d = n.args[1]!;
      if (d.k !== "n" || !/^(?:[0-9]|1[0-8])$/.test(d.s)) throw new CalcError("EXPR_INVALID", "round_down_to(x, decimals): decimals is a whole number 0-18");
      const x = num(run(n.args[0]!, amount), fn), s = 10n ** BigInt(d.s);
      const q = (x.r.num * s) / x.r.den;    // bigint division truncates toward zero
      return { t: "num", r: rat(q, s), u: x.u };
    }
    if (!NUM_FNS.includes(fn)) throw new CalcError("EXPR_INVALID", "unknown function");
    if (fn === "abs") { arity(n, 1); const x = num(run(n.args[0]!, amount), fn); return { t: "num", r: x.r.num < 0n ? rat(-x.r.num, x.r.den) : x.r, u: x.u }; }
    if (fn === "sub" || fn === "div") arity(n, 2); else arity(n, 2, 50);
    const a = n.args.map((x) => num(run(x, amount), fn));
    if (amount && ["add", "sum", "sub", "min", "max"].includes(fn) && a.some((x) => x.u !== null))
      for (const x of n.args) if (x.k === "n") tokenLiterals.push(x.s);
    switch (fn) {
      case "add": case "sum": return { t: "num", r: a.map((x) => x.r).reduce(add), u: same(a.map((x) => x.u), `cannot ${fn}`) };
      case "min": case "max": {
        const u = same(a.map((x) => x.u), `cannot take the ${fn}`);
        return { t: "num", r: a.map((x) => x.r).reduce((p, c) => ((fn === "min" ? cmp(c, p) < 0 : cmp(c, p) > 0) ? c : p)), u };
      }
      case "sub": return { t: "num", r: sub(a[0]!.r, a[1]!.r), u: same([a[0]!.u, a[1]!.u], "cannot subtract") };
      case "mul": {
        const us = a.map((x) => x.u).filter((u) => u !== null);
        if (us.length > 1) throw new CalcError("UNIT_MISMATCH", "cannot multiply two token amounts; multiply an amount by a plain number");
        return { t: "num", r: a.map((x) => x.r).reduce(mul), u: us[0] ?? null };
      }
      case "div": {
        const [x, y] = a as [{ r: Rat; u: string | null }, { r: Rat; u: string | null }];
        if (y.u !== null && x.u !== y.u) throw new CalcError("UNIT_MISMATCH", "cannot divide by a token amount unless both are in the same token (a ratio)");
        return { t: "num", r: div(x.r, y.r), u: y.u !== null ? null : x.u };
      }
    }
    throw new CalcError("EXPR_INVALID", "unknown function");
  };
  const v = run(root, true);
  return {
    value: v.t === "bool" ? v.b : v.r, shown: show(root), unit: v.t === "num" ? v.u : null, branches, refs: [...refs], literals,
    amountRefs: v.t === "num" ? [...amountRefs] : [], amountLiterals: v.t === "num" ? amountLiterals : [], tokenLiterals: v.t === "num" ? tokenLiterals : [],
  };
}

/** Exact value of a NUMERIC expression (a comparison is an error here). */
export function evaluate(src: string, opts: EvalOptions = {}): Rat {
  const v = evaluateFull(src, opts).value;
  if (typeof v === "boolean") throw new CalcError("EXPR_INVALID", "the expression is a comparison (true/false), not an amount");
  return v;
}

/** Decimal string with at most `decimals` fraction digits, trailing zeros trimmed. `exact` is false when the value needed more digits
 *  than that (it is then cut toward zero, never rounded up: the cut value is NOT the true result). */
export function ratToDecimal(r: Rat, decimals: number): { value: string; exact: boolean } {
  const neg = r.num < 0n, n = neg ? -r.num : r.num;
  const scale = 10n ** BigInt(decimals);
  const q = (n * scale) / r.den;
  const exact = (n * scale) % r.den === 0n;
  const ip = (q / scale).toString();
  const fp = (q % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  const body = fp ? `${ip}.${fp}` : ip;
  return { value: neg && q !== 0n ? `-${body}` : body, exact };
}

export interface Verification {
  /** the true result of the expression, cut to `decimals` places when it has more (see `exact`); "true" / "false" for a comparison */
  result: string;
  exact: boolean;
  /** present only when a claim was given: is the claim EXACTLY the true result? */
  matches?: boolean;
  /** claimed - true result, same format (only when the claim is wrong) */
  difference?: string;
}

/** Evaluate `expr`; if `claimed` is given, compare it with the true result exactly. */
export function verify(expr: string, opts: { decimals: number; claimed?: string } & EvalOptions): Verification {
  const r = evaluateFull(expr, opts).value;
  if (typeof r === "boolean") {
    if (opts.claimed !== undefined) throw new CalcError("CLAIM_INVALID", "the expression is a comparison (true/false); there is no number to check a claim against");
    return { result: String(r), exact: true };
  }
  const { value, exact } = ratToDecimal(r, opts.decimals);
  const out: Verification = { result: value, exact };
  if (opts.claimed !== undefined) {
    const c = parseDecimal(opts.claimed);
    if (!c) throw new CalcError("CLAIM_INVALID", "the claimed result must be a plain decimal like 20.5");
    out.matches = ratEq(c, r);
    if (!out.matches) out.difference = ratToDecimal(sub(c, r), Math.max(opts.decimals, 18)).value;
  }
  return out;
}
