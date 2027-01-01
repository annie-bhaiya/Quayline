// V-048: what CODE checks about a semantic-layer proposal against the user's own words, before it becomes a payment.
//   semanticAction : does the user ask for a payment ("pay"), a payment under a condition ("conditional"), or neither ("none")?
//                    The V-039 rule (actionEvidence) unchanged, run on the text with its references to the user's history
//                    ("whatever I paid last time", "than last time") replaced by "that amount": they say WHICH amount, not that the
//                    request is about the past. Any condition word makes the request "conditional": it is never a plain "pay".
//   dollarToken    : "$10", "10$", "10 dollars", "10 usd", "10 bucks" name USDC, but only when USDC is the only dollar
//                    stablecoin in the policy token list (no price oracle; Sepolia pool prices are not real). Otherwise: a question.
//   groundedNumbers: the numbers the user's words give (digits, and "double" = 2, "half" = 2, ...). Every figure written in a
//                    calculation must come from these or from a tool result: the model cannot bring its own.
import { actionEvidence, mentionedTokens, mentionsDollar } from "../slots.ts";

const norm = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'");
const PAST = String.raw`(?:paid|sent|gave|transferred|spent|tipped|moved)`;
const WHEN = String.raw`(?:the\s+)?(?:last time|previous time|time before|last week|last month|yesterday|before|previously|earlier|this (?:week|month|year)|today)`;
const REF_SPANS: RegExp[] = [
  // "whatever I paid (Alice) last time", "what I sent Bob yesterday", "how much I spent this month"
  new RegExp(String.raw`\b(?:whatever|what|the amount|how much)\s+(?:i|we)(?:'ve| have)?\s+${PAST}\b(?:\s+[\w']+){0,3}?\s+${WHEN}\b`, "g"),
  // "double what I sent Bob", "the difference between what I paid ..."
  new RegExp(String.raw`\b(?:whatever|what|the amount|how much)\s+(?:i|we)(?:'ve| have)?\s+${PAST}\b`, "g"),
  // "less than last time", "same as before", "as much as last time", "than my last payment"
  /\b(than|as|like)\s+(?:i did\s+)?(?:the\s+)?(?:last time|previous time|time before|before|previously|my (?:last|previous|latest) (?:payment|transfer|transaction|one))\b/g,
];
/** The user's text with its references to their own history replaced by "that amount" (lowercase, NFKC). */
export function neutralizeHistory(text: string): string {
  let t = norm(text);
  for (const re of REF_SPANS) t = t.replace(re, (_m, lead?: string) => (typeof lead === "string" && /^(than|as|like)$/.test(lead) ? `${lead} that amount` : " that amount"));
  return t.replace(/\s+/g, " ").trim();
}

/** A condition on the request. "if possible" is politeness, not a condition. */
const COND_WORD = /\b(?:if|unless|provided|in case|whenever|only when)\b/;
const COND_SPAN = /\b(?:only\s+)?(?:if|unless|provided(?: that)?|in case|whenever|only when)\b(?:(?!\bthen\b)[^,;.!?])*/g;
const PAY_VERB = /\b(?:pay|send|transfer|give|wire|tip)\b/;
export type SemanticAction = "pay" | "conditional" | "none";
export function semanticAction(text: string): SemanticAction {
  const t = neutralizeHistory(text).replace(/\bif possible\b/g, " ");
  if (COND_WORD.test(t)) {
    // the condition is checked by code (if(...) on the user's records) and stated in a yes/no question; here we only ask whether
    // what is left, the consequence, is a payment instruction
    const rest = t.replace(COND_SPAN, " ").replace(/\bthen\b/g, " ");
    if (actionEvidence(rest) === "pay") return "conditional";
    // "if I spent more than 100$ this month pay Alice 1 USDC": with no comma or "then" the span above also swallows the payment.
    // The consequence then starts at the first pay verb after the condition word (PR #23 test report, request 28/30).
    const after = t.slice(t.search(COND_WORD));
    const v = after.search(PAY_VERB);
    return v > 0 && actionEvidence(after.slice(v)) === "pay" ? "conditional" : "none";
  }
  return actionEvidence(t) === "pay" ? "pay" : "none";
}

/** Symbols treated as US-dollar stablecoins. Anything else with "USD" in its symbol counts too (fail closed: more questions). */
export const USD_STABLES = new Set(["USDC", "USDT", "DAI", "USDS", "USDE", "PYUSD", "FRAX", "TUSD", "USDP", "GUSD", "LUSD", "BUSD", "FDUSD", "CRVUSD", "GHO", "RLUSD", "USD0", "USDB", "SUSD"]);
export const isDollarStable = (s: string) => USD_STABLES.has(s.toUpperCase()) || /usd/i.test(s);
export type DollarToken = { kind: "none" } | { kind: "token"; symbol: "USDC" } | { kind: "ask"; question: string };
/** Does the text name a dollar amount, and which token is that? */
export function dollarToken(text: string, policySymbols: string[]): DollarToken {
  if (!mentionsDollar(text)) return { kind: "none" };
  const stables = [...new Set(policySymbols.filter(isDollarStable).map((s) => s.toUpperCase()))];
  if (stables.length === 1 && stables[0] === "USDC") return { kind: "token", symbol: "USDC" };
  if (!stables.length) return { kind: "ask", question: "You wrote a dollar amount, but none of your tokens is a dollar token. Which token do you mean?" };
  return { kind: "ask", question: `You wrote a dollar amount, and more than one of your tokens is a dollar token (${stables.join(", ")}). Which one do you mean?` };
}
/** Tokens the user's words name: ETH / USDC / any other policy symbol written out, and USDC for "$" when that is unambiguous. */
export function namedTokens(text: string, policySymbols: string[]): { tokens: Set<string>; dollar: DollarToken } {
  // V-047: every symbol in the user's token list, as listed (a user-added token may be mixed case: "cbBTC")
  const tokens = new Set<string>(mentionedTokens(norm(text), policySymbols.length ? policySymbols : ["ETH", "USDC"]));
  const dollar = dollarToken(text, policySymbols);
  if (dollar.kind === "token") tokens.add(dollar.symbol);
  return { tokens, dollar };
}

const WORD_NUM: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
  twenty: "20", fifty: "50", hundred: "100", once: "1", twice: "2", double: "2", doubled: "2", half: "2", halve: "2", halved: "2", triple: "3", thrice: "3",
  tripled: "3", third: "3", thirds: "3", quarter: "4", quarters: "4", fourth: "4", percent: "100", "%": "100",
};
// a letter may follow ("10x", "1.5x", "5usdc", "10$"); a digit or a dot may not
const NUM = /(?<![\w.])\d+(?:\.\d+)?(?![\d.])/g;
export const canonNum = (n: string) => (n.includes(".") ? n.replace(/0+$/, "").replace(/\.$/, "") : n);
/** Numbers the user's words give. 0 and 1 always count (sub(1,..), gt(x,0)) unless `free` is false: an AMOUNT the model adds to a
 *  token amount ("a bit more" -> add(t1, 1)) must really be in the user's words. Dates are not figures. */
export function groundedNumbers(text: string, free = true): Set<string> {
  const t = norm(text).replace(/\d{4}-\d{2}-\d{2}/g, " ");
  const out = new Set<string>(free ? ["0", "1"] : []);
  for (const m of t.match(NUM) ?? []) out.add(canonNum(m));
  for (const w of t.match(/[a-z]+|%/g) ?? []) if (WORD_NUM[w]) out.add(WORD_NUM[w]!);
  return out;
}

const YES = /^\s*(y|yes|yep|yeah|yes please|ok|okay|sure|confirm|go ahead|do it)\s*[.!]?\s*$/i;
const NO = /^\s*(n|no|nope|nah|no thanks|cancel|stop|don't|do not)\s*[.!]?\s*$/i;
/** The answer to the yes/no question for a conditional payment: the same plain yes the V-039 question takes (slots.mergeAnswer). */
export function plainAnswer(text: string): "yes" | "no" | null { return YES.test(text) ? "yes" : NO.test(text) ? "no" : null; }
