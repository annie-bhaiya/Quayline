// Independent number extraction from the USER's own text (port of legacy/src/clarifier/number_extractor.py, TAM-01).
// The model's amount is accepted only if it is *the* amount the user stated.

const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const FRACTIONS: [RegExp, string][] = [[/\b1\/2\b|\bhalf\b/g, "0.5"], [/\b1\/4\b|\bquarter\b/g, "0.25"], [/\b3\/4\b/g, "0.75"]];

const ASSET = "(?:eth|ether|ethereum|usdc|usd|dollars?|bucks?)";
const TIME_UNITS = "(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|yrs?|d|w)";

/** Exact decimal arithmetic on strings, no floats. */
export type Dec = string;

export function normDec(x: string): Dec {
  let [i = "0", f = ""] = x.trim().split(".");
  i = i.replace(/^0+(?=\d)/, "");
  f = f.replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

function clean(text: string): string {
  let t = text.normalize("NFKC").toLowerCase();
  t = t.replace(/0x[0-9a-f]+/g, " ");                       // addresses / calldata
  t = t.replace(/\[(?:contact|addr|amt|memo)_\d+\]/g, " "); // redaction placeholders
  t = t.replace(/(?:contact|perm):[a-z0-9_-]+/g, " ");      // ids
  t = t.replace(/#\s*\d+/g, " ");                           // invoice / item numbers
  t = t.replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");             // ISO dates
  t = t.replace(new RegExp(`\\b\\d+(?:\\.\\d+)?\\s*-?\\s*${TIME_UNITS}\\b`, "g"), " "); // durations: "30 days", "7d"
  t = t.replace(/(?<=\d),(?=\d{3}\b)/g, "");                // thousands separators
  return t;
}

function wordNumbers(t: string): Dec[] {
  const out: Dec[] = [];
  const ms = [...t.matchAll(/[a-z]+(?:-[a-z]+)?|\d+(?:\.\d+)?/g)];
  const words = ms.map((m) => m[0]);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const parts = w.split("-");
    let v: number | null = null;
    if (parts.length === 2 && TENS[parts[0]!] !== undefined && ONES[parts[1]!] !== undefined && ONES[parts[1]!]! < 10) v = TENS[parts[0]!]! + ONES[parts[1]!]!;
    else if (ONES[w] !== undefined) v = ONES[w]!;
    else if (TENS[w] !== undefined) v = TENS[w]!;
    else if (w === "hundred") v = 100;
    else if (w === "thousand") v = 1000;
    if (v === null) continue;
    const neg = signOf(t, ms[i]!.index!) === "-";   // "minus ten", "-ten", "−ten"
    // "twenty five", "two hundred"
    const next = words[i + 1];
    if (TENS[w] !== undefined && next !== undefined && ONES[next] !== undefined && ONES[next]! < 10 && ONES[next]! > 0) { v += ONES[next]!; i++; }
    else if (ONES[w] !== undefined && (next === "hundred" || next === "thousand")) { v *= next === "hundred" ? 100 : 1000; i++; }
    out.push((neg ? "-" : "") + String(v));
  }
  return out;
}

/** A negative number: a minus-like dash written directly against it ("-10", "−5", "—10", "-$10", "$-10"; not a hyphen inside a
 *  range or a word, "2-3", "ref-10", and not a list bullet, "- 5 USDC to Alice"), or the word "minus"/"negative" before it. It is
 *  kept negative (never as 10), so a negative amount can only end in a question, never a payment. */
const NEG_WORD = /\b(?:minus|negative)\s+(?:an?\s+)?\$?$/;
// Any dash punctuation (Unicode Pd: hyphen, non-breaking hyphen, en/em dash, ...) or a minus sign, not inside a word in any script.
const MINUS_AT_END = /(?:^|[^\p{L}\p{N}.])[\p{Pd}\u2212\u2796\u02D7]\$?$/u;
function signOf(t: string, at: number): "" | "-" {
  const before = t.slice(0, at);
  return MINUS_AT_END.test(before) || NEG_WORD.test(before) ? "-" : "";
}

export function extractNumbers(text: string): Dec[] {
  const t = clean(text);
  const found: Dec[] = [];
  for (const m of t.matchAll(/(?<![0-9a-z.])(\d+(?:\.\d+)?|\.\d+)(?![\d.]|\.\d)/g)) {
    // letters glued to the number make it part of a word ("ref 3f9a2c…", "2nd", "4x"), unless they are a token ("5usdc", "0.1eth")
    const after = t.slice(m.index! + m[0].length);
    if (/^[a-z]/.test(after) && !new RegExp(`^${ASSET}\\b`).test(after)) continue;
    found.push(signOf(t, m.index!) + normDec(m[1]!.startsWith(".") ? "0" + m[1] : m[1]!));
  }
  let rest = t;
  for (const [re, val] of FRACTIONS) {
    for (const m of rest.matchAll(re)) found.push(signOf(rest, m.index!) + val);   // "minus half", "-1/2" stay negative
    rest = rest.replace(re, " ");
  }
  found.push(...wordNumbers(rest));
  return [...new Set(found)].sort((a, b) => Number(a) - Number(b));
}

/** Numbers written directly next to an asset word/symbol: "0.05 ETH", "20 usdc", "$5", "five dollars". */
export function extractAssetAmounts(text: string): Dec[] {
  const t = clean(text);
  const out: Dec[] = [];
  for (const m of t.matchAll(new RegExp(`(?<![0-9a-z.])(\\d+(?:\\.\\d+)?)\\s*${ASSET}\\b`, "g"))) out.push(signOf(t, m.index!) + normDec(m[1]!));
  for (const m of t.matchAll(/\$\s*(\d+(?:\.\d+)?)/g)) out.push(signOf(t, m.index!) + normDec(m[1]!));
  for (const m of t.matchAll(new RegExp(`\\b([a-z]+(?:-[a-z]+)?)\\s+(?:an?\\s+)?${ASSET}\\b`, "g"))) {
    const w = wordNumbers(m[1]!);
    if (w.length) out.push(signOf(t, m.index!) + w[0]!);   // "minus ten usdc", "-ten usdc"
  }
  return [...new Set(out)];
}

export type AmountCheck =
  | { ok: true; amount: Dec }
  | { ok: false; kind: "conflict" | "mismatch" | "ungrounded" | "none"; numbers: Dec[] };

/**
 * Cross-check the model's amount against numbers extracted independently from the user's text(s).
 * `docAmounts` are reader amounts (UNTRUSTED); they only ground the amount when the user stated no number.
 */
export function crossCheckAmount(userText: string, modelAmount: string | null, docAmounts: Dec[] = []): AmountCheck {
  const assets = extractAssetAmounts(userText);
  const all = extractNumbers(userText);
  const model = modelAmount ? normDec(modelAmount) : null;
  if (assets.length > 1) return { ok: false, kind: "conflict", numbers: assets };
  if (assets.length === 1) {
    // other bare numbers in the same sentence that differ ("five (50) USDC") are a conflict too
    const others = all.filter((n) => n !== assets[0]);
    const wordsConflict = others.length > 0 && /\(\s*\d|\d\s*\(|\bor\b/.test(userText.toLowerCase());
    if (wordsConflict) return { ok: false, kind: "conflict", numbers: [assets[0]!, ...others] };
    if (model === null || model === assets[0]) return { ok: true, amount: assets[0]! };
    return { ok: false, kind: "mismatch", numbers: assets };
  }
  if (all.length > 1) return { ok: false, kind: "conflict", numbers: all };
  if (all.length === 1) {
    if (model === null || model === all[0]) return { ok: true, amount: all[0]! };
    return { ok: false, kind: "mismatch", numbers: all };
  }
  if (model !== null && docAmounts.map(normDec).includes(model)) return { ok: true, amount: model };
  return model === null ? { ok: false, kind: "none", numbers: [] } : { ok: false, kind: "ungrounded", numbers: [] };
}
