// Step 3: slots & clarify. CODE decides when to ask (never the model). Exactly one question per turn.
// Irrelevant fields are nulled; amounts are cross-checked against numbers extracted from the user's own text.
import { dollarToken } from "./semantic/grounding.ts";   // functions only: the import cycle with grounding.ts is safe
import type { Intent } from "../../shared/src/index.ts";
import { crossCheckAmount, extractNumbers, normDec } from "./numbers.ts";
import { AMOUNT_RE, ADDR_STANDALONE, shortAddr, validAddressLiteral } from "./util.ts";
import { ensNamesIn } from "./provenance.ts";
import type { ContactView, TypedField } from "./types.ts";
import { evaluateNftSlots } from "./nft/grounding.ts";

export type Asked = "to" | "amount" | "token" | "confirm_usdc" | "period" | "duration" | "perm" | "free" | "confirm_action";

export interface SlotState {
  intent: Intent;
  userTexts: string[];
  asked?: Asked;
  options?: ContactView[];
  /** Text that answers the amount question; grounding then uses only this text. */
  amountText?: string;
  /** Contact id the USER picked from a "which one do you mean" list (ambiguous or look-alike name). It overrides name
   *  matching on the accumulated texts, which would otherwise re-ask forever or re-bind via a surname. */
  chosenTo?: string;
  /** The user answered "how often" / "for how long" themselves (mergeAnswer): their answer is final, the text is not re-parsed against it. */
  periodAnswered?: boolean;
  /** Index in userTexts of the user's answer to "how often?" (it is a period, never read as a duration). */
  periodAnswerIdx?: number;
  durationAnswered?: boolean;
  createdAt: number;
}

export interface SlotContext {
  contacts: ContactView[];
  /** Addresses of ENS names the user typed that resolved forward AND reverse (provenance ENS_VERIFIED), lower-case. */
  ensVerified?: string[];
  docFields: TypedField[];
  permissionIds: string[];
  /** Name of the chat attachment(s) is irrelevant; true if any attachment was supplied in this turn. */
  hasAttachment: boolean;
  /** V-039 (design step D4). Default true. false = the D3 behaviour, kept only for the design-ladder comparison. */
  intentGrounding?: boolean | "strict";
  /** V-046: run only the recipient part of a transfer's grounding (the NFT send path uses it for its recipient). */
  recipientOnly?: boolean;
  /** V-047: the symbols in the user's token list (absent = ETH, USDC). Only these count as a token the user named. */
  tokens?: string[];
}

export type SlotResult =
  | { kind: "ok"; intent: Intent; notes: string[]; amountFromDoc: boolean }
  | { kind: "clarify"; question: string; asked: Asked; intent: Intent; options?: ContactView[] };

const EMPTY: Intent = { action: "clarify", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };

// ---------------------------------------------------------------------------------------------- helpers

/** Lower-cased words. An English possessive is the name it belongs to ("Vaibhav's bill", "Bob Lee's", "the Joneses'"): the
 *  apostrophe stays inside a word ("O'Brien"), but a final "'s" or "'" is dropped (a curly ’ already splits the word). */
function words(text: string): string[] {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_'-]+/gu) ?? []).map((w) => w.replace(/'s?$/, "")).filter(Boolean);
}

/** The one token symbol written right next to `amount` in the text ("0.05 USDC", "USDC 0.05", "5usdc"); null if none, or if the
 *  amount stands next to different tokens in different places. */
export function tokenAtAmount(text: string, amount: string, symbols: readonly string[]): string | null {
  const want = normDec(amount), t = text.replace(/(?<=\d),(?=\d{3}\b)/g, "");
  const sym = new Map(symbols.map((x) => [x.toLowerCase(), x]));
  const found = new Set<string>();
  for (const m of t.matchAll(/(?<![\p{L}\d.])(\d+(?:\.\d+)?|\.\d+)(?![\d]|\.\d)/gu)) {
    if (normDec(m[1]!.startsWith(".") ? "0" + m[1] : m[1]!) !== want) continue;
    const after = /^\s*([\p{L}]+)/u.exec(t.slice(m.index! + m[0].length))?.[1]?.toLowerCase();
    const before = /([\p{L}]+)\s*$/u.exec(t.slice(0, m.index!))?.[1]?.toLowerCase();
    for (const w of [after, before]) if (w && sym.has(w)) found.add(sym.get(w)!);
  }
  return found.size === 1 ? [...found][0]! : null;
}

export function mentionedTokens(text: string, symbols: readonly string[] = ["ETH", "USDC"]): Set<string> {
  const t = text.toLowerCase();
  const s = new Set<string>();
  // a digit may touch the token ("5usdc", "0.5eth"); a letter or a dot may not ("method", "alice.eth" is an ENS name, not ETH)
  if (symbols.includes("USDC") && /(?<![\p{L}.])usdc(?![\p{L}])/u.test(t)) s.add("USDC");
  if (symbols.includes("ETH") && /(?<![\p{L}.])(?:eth|ether|ethereum)(?![\p{L}])/u.test(t)) s.add("ETH");
  // V-047: the other tokens in the user's list, by their symbol (case-insensitive; a letter, digit or dot may not touch it on the left
  // unless it is the amount: "5link")
  for (const sym of symbols) {
    if (sym === "ETH" || sym === "USDC") continue;
    const e = sym.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:(?<![\\p{L}\\p{N}.])|(?<=\\d))${e}(?![\\p{L}\\p{N}])`, "u").test(t)) s.add(sym);
  }
  return s;
}
export function mentionsDollar(text: string): boolean { return /\$|\b(dollars?|usd|bucks?)\b/i.test(text); }

export function nullIrrelevant(i: Intent): Intent {
  const o = { ...i };
  const keep = (...k: (keyof Intent)[]) => { for (const key of Object.keys(o) as (keyof Intent)[]) if (key !== "action" && !k.includes(key)) (o as any)[key] = null; };
  switch (i.action) {
    case "explain_balance": keep("token"); break;
    case "explain_tx": case "explain_signature": case "siwe": keep(); break;
    case "transfer": keep("to", "amount", "token", "memo"); break;
    case "log_expense": keep("amount", "token", "memo"); break;
    case "grant_allowance": keep("to", "amount", "token", "memo", "period_days", "duration_days"); break;
    case "revoke_allowance": keep("to"); break;
    case "clarify": keep("question"); break;
    case "nft_transfer": keep("to", "memo", "collection", "token_id"); break;   // V-046
    case "nft_import": keep("collection", "token_id"); break;
    case "swap": keep("amount", "token", "token_out"); break;   // V-047
  }
  return o;
}

/** Contacts the user named: full-label match wins; otherwise any contact sharing a word (first-name / prefix). */
export function matchContacts(text: string, contacts: ContactView[]): { exact: ContactView[]; partial: ContactView[] } {
  const t = " " + words(text).join(" ") + " ";
  const exact: ContactView[] = [];
  const partial: ContactView[] = [];
  const toks = new Set(words(text));
  for (const c of contacts) {
    const lw = words(c.name);
    if (!lw.length) continue;
    if (t.includes(" " + lw.join(" ") + " ")) { exact.push(c); continue; }
    // first-name or any-label-word match (>=3 chars), or an unambiguous 3+ char prefix typed by the user
    const hit = lw.some((w) => w.length >= 3 && toks.has(w)) || [...toks].some((tk) => tk.length >= 3 && lw[0]!.startsWith(tk) && tk !== lw[0]);
    if (hit) partial.push(c);
  }
  return { exact, partial };
}

/** People named through a contact: "Vaibhav's brother", "Bob Lee's wife", "Alice ki behen". words() keeps "Vaibhav's bill" naming
 *  Vaibhav (2a72f88), but a relative or acquaintance of a contact is somebody else. Returns the phrase, or null.
 *  Words that often name a thing ("team", "family", "partner", "driver"...) count only at the end of the phrase ("to Alice's team",
 *  not "Alice's team lunch"); Hinglish "beta" (son) only after ka/ki/ke. A contact whose own label is the phrase ("Alice's Mom")
 *  is that contact. */
const RELATION = String.raw`brother|bro|sister|sis|wife|husband|mom|mum|mother|mommy|mummy|dad|father|papa|parents?|son|daughter|kids?|child|children|cousin|uncle|aunt|aunty|auntie|nephew|niece|grand(?:ma|pa|mother|father|son|daughter)|in-laws?|friends?|buddy|boss|colleague|co-?worker|roommate|flatmate|girlfriend|boyfriend|fianc[eé]e?|landlord|landlady|tenant|neighbou?r|maid|bhai|bhaiya|behen|didi|maa|beti|dost`;
const RELATION_END = String.raw`(?:team|family|baby|partner|manager|assistant|driver)(?=\s*(?:$|[.,!?;:)]|(?:ko|to|for|and|please|now|asap)\b))`;
const apos = (x: string) => x.normalize("NFKC").replace(/’/g, "'").toLowerCase();
export function relativeOfContact(text: string, c: ContactView): string | null {
  const t = text.normalize("NFKC");
  for (const w of words(c.name).filter((x) => x.length >= 3)) {
    const e = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = t.match(new RegExp(String.raw`(?<![\p{L}\p{N}])${e}(?:(?:['’]s?|\s+(?:ki|ka|ke))\s+(?:(?:own|new|little|older|younger|elder|big|best)\s+)?(?:${RELATION}|${RELATION_END})|\s+(?:ki|ka|ke)\s+beta)(?![\p{L}])`, "iu"));
    if (m && !apos(c.name).includes(apos(m[0]))) return m[0];
  }
  return null;
}

export function addressesIn(text: string): string[] {
  return [...new Set((text.match(ADDR_STANDALONE) ?? []).filter(validAddressLiteral).map((a) => a.toLowerCase()))];
}

// ---------------------------------------------------------------------------------------------- recurrence parsing
// The user's own words decide the period and the duration of a standing permission; the model's values are only a fallback. When the two
// DISAGREE the user is asked (never silently overridden), and a frequency the Intent cannot hold ("twice a week") is asked about, not rounded.
const NUMW: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const NUMW_RE = String.raw`an?|\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve`;
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 };
const WEEKDAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const numOf = (w: string | undefined): number => (w === undefined ? 1 : /^\d+$/.test(w) ? Number(w) : (NUMW[w] ?? 1));

/** Words that say WHEN IT STARTS, or what it is NOT, are not the period or the duration ("starting next week", "the first one in a week",
 *  "a day from now", "not daily"). Removed before either is looked for. */
const START_RES: RegExp[] = [
  /\b(?:starting|starts?|beginning|begins?)\b[^,.;\n]*?(?=\s+(?:for|over|during|until|till)\b|[,.;\n]|$)/g,
  new RegExp(String.raw`\b(?:in|after)\s+(?:${NUMW_RE})\s*(?:day|week|month)s?\b`, "g"),
  new RegExp(String.raw`\b(?:${NUMW_RE})\s*(?:day|week|month)s?\s+(?:from\s+(?:now|today|tomorrow)|later)\b`, "g"),
  /\b(?:not|never|instead\s+of|rather\s+than)\s+(?:daily|weekly|monthly|(?:per|a|each|every)\s+(?:day|week|month))\b/g,
];
function stripStart(t: string): string { return START_RES.reduce((x, re) => x.replace(re, " "), t.toLowerCase()); }
/** "for a month", "over the next 2 weeks", "during 3 months": how LONG, not how often. */
const DURATION_RE = new RegExp(String.raw`\b(?:for|over|during|next|within)\s+(?:the\s+(?:next\s+)?)?(?:${NUMW_RE})?\s*(?:day|week|month|year)s?\b`);
const stripDuration = (t: string): string => t.replace(new RegExp(DURATION_RE.source, "g"), " ");

type Period = { kind: "found"; days: number; phrase: string } | { kind: "unsupported"; phrase: string } | { kind: "none" };
const clip = (s: string) => s.replace(/["\u0000-\u001f]/g, "").trim().slice(0, 40);
/** The period (days between resets) in `t`, which must already be stripped of start / duration phrases. */
function periodCore(t: string): Period {
  // frequencies one amount-per-period cannot express: N times per period, several weekdays, weekdays / weekends, bi- / semi- (ambiguous)
  let m = t.match(new RegExp(String.raw`\b(twice|thrice|(?:\d+|two|three|four|five|six|seven)\s*(?:times|x))\s*(?:an?|per|each|every|\/)?\s*(day|week|month)\b`))
    ?? t.match(/\b(twice|thrice)\s+(daily|weekly|monthly)\b/) ?? t.match(/\b(?:bi|semi)[- ]?(?:daily|weekly|monthly)\b/);
  if (m) return { kind: "unsupported", phrase: clip(m[0]) };
  const recurring = /\b(?:every|each|on)\b/.test(t);
  const days = new Set([...t.matchAll(new RegExp(String.raw`\b(${WEEKDAY})s?\b`, "g"))].map((x) => x[1]));
  if (recurring && days.size >= 2) return { kind: "unsupported", phrase: clip([...days].join(" and ")) };
  m = t.match(/\b(?:every|each|on)\s+(?:weekdays?|weekends?)\b/);
  if (m) return { kind: "unsupported", phrase: clip(m[0]) };
  // one period per match, most specific first
  m = t.match(/\bevery\s+(?:other|second|2nd)\s+(day|week|month)\b/);
  if (m) return { kind: "found", days: 2 * UNIT_DAYS[m[1]!]!, phrase: clip(m[0]) };
  m = t.match(/\balternate\s+days?\b/);
  if (m) return { kind: "found", days: 2, phrase: clip(m[0]) };
  m = t.match(/\bfortnight(?:ly)?\b/);
  if (m) return { kind: "found", days: 14, phrase: clip(m[0]) };
  m = t.match(new RegExp(String.raw`\bevery\s+(\d+|two|three|four|five|six|seven|eight|nine|ten|twelve)\s*(day|week|month)s?\b`));
  if (m) return { kind: "found", days: Math.min(365, numOf(m[1]) * UNIT_DAYS[m[2]!]!), phrase: clip(m[0]) };
  m = t.match(new RegExp(String.raw`(?:\b(?:every|each|on)\s+${WEEKDAY}s?\b|\b${WEEKDAY}s\b)`));
  if (m) return { kind: "found", days: 7, phrase: clip(m[0]) };
  m = t.match(/\b(daily|per day|a day|each day|every day|\/\s*day)\b/);
  if (m) return { kind: "found", days: 1, phrase: clip(m[0]) };
  m = t.match(/\b(weekly|per week|a week|each week|every week|\/\s*week)\b/);
  if (m) return { kind: "found", days: 7, phrase: clip(m[0]) };
  m = t.match(/\b(monthly|per month|a month|each month|every month|\/\s*month)\b/);
  if (m) return { kind: "found", days: 30, phrase: clip(m[0]) };
  return { kind: "none" };
}
/** The period in what the user typed (first turn): start and duration phrases do not count. */
function findPeriod(text: string): Period { return periodCore(stripDuration(stripStart(text))); }
/** How long, from the user's words: days, plus the count as written ("4 weeks": days 28, count 4) and the phrase. */
function parseDuration(text: string): { days: number; count: number; phrase: string } | null {
  const t = stripStart(text);
  const m = t.match(DURATION_RE);
  if (m) {
    const k = m[0].match(new RegExp(String.raw`(${NUMW_RE})?\s*(day|week|month|year)s?\s*$`));
    return k ? { days: Math.min(365, numOf(k[1]) * UNIT_DAYS[k[2]!]!), count: numOf(k[1]), phrase: m[0].trim() } : null;
  }
  // No "for / over / next ...": a counted length of time is still a duration when the words say it is one ("lasting 4 weeks",
  // "runs 3 months", "4 weeks long"), it is the only one and it is not a frequency ("every 2 weeks"; start phrases are already
  // stripped). A count with no such cue is not guessed: "each 2 weeks", memo text ("my 3 months abroad") or the answer to "how
  // often?" merged into the texts ("2 weeks") would otherwise become the permission's lifetime. Two such counts: say nothing.
  const COUNT = String.raw`(\d+|two|three|four|five|six|seven|eight|nine|ten|twelve)\s*(day|week|month|year)s?`;
  const noFreq = t.replace(new RegExp(String.raw`\b(?:every|each|per)\s+(?:other|second|2nd|${NUMW_RE})?\s*(?:day|week|month|year)s?\b`, "g"), " ");
  const bare = [...noFreq.matchAll(new RegExp(String.raw`\b(?:lasting|lasts?|runs?|running|valid|good)\s+(?:for\s+)?${COUNT}\b|\b${COUNT}\s+long\b`, "g"))]
    .map((x) => (x[1] !== undefined ? [x[0], x[1], x[2]] : [x[0], x[3], x[4]]) as [string, string, string]);
  if (bare.length !== 1) return null;
  const b = bare[0]!;
  return { days: Math.min(365, numOf(b[1]) * UNIT_DAYS[b[2]!]!), count: numOf(b[1]), phrase: b[0].trim() };
}
/** Any lone count of time that is not a frequency ("4 weeks", with or without a cue). Not a duration by itself (see parseDuration),
 *  but a model duration that contradicts it is asked about rather than taken. */
function looseDuration(text: string): { days: number; count: number; phrase: string } | null {
  const t = stripStart(text).replace(new RegExp(String.raw`\b(?:every|each|per)\s+(?:other|second|2nd|${NUMW_RE})?\s*(?:day|week|month|year)s?\b`, "g"), " ");
  const all = [...t.matchAll(new RegExp(String.raw`\b(\d+|two|three|four|five|six|seven|eight|nine|ten|twelve)\s*(day|week|month|year)s?\b`, "g"))];
  if (all.length !== 1) return null;
  const b = all[0]!;
  return { days: Math.min(365, numOf(b[1]) * UNIT_DAYS[b[2]!]!), count: numOf(b[1]), phrase: b[0].trim() };
}
function parseDurationDays(text: string): number | null { return parseDuration(text)?.days ?? null; }
const unsupportedQuestion = (phrase: string) =>
  `A standing permission has ONE amount per period, so "${phrase}" cannot be set up as it is. How often should it reset: daily, weekly, monthly, or every N days? The amount you gave stays the amount for each period; start again if you meant a different total.`;
const disagreeQuestion = (what: "period" | "duration", fromText: number, fromModel: number, phrase: string) =>
  what === "period"
    ? `I read "${phrase}" as a reset every ${fromText} day(s), but I understood your request as every ${fromModel}. How often should it reset: daily, weekly, monthly, or every N days?`
    : `I read "${phrase}" as lasting ${fromText} day(s), but I understood your request as ${fromModel}. For how long should the permission last?`;
/** Answer to "how often / how long": "weekly", "30 days", "a month". */
function parseDaysAnswer(text: string, asked: "period" | "duration"): number | null {
  if (asked === "duration") {
    // "for a month, every monday": the duration phrase answers "for how long", not the period next to it
    const d = parseDurationDays(text);
    if (d !== null) return d;
  }
  // "every month for a week": the period, with the duration phrase set aside; then a bare "a month" / "weekly"
  let per = asked === "period" ? findPeriod(text) : { kind: "none" } as Period;
  if (per.kind === "none") per = periodCore(stripStart(text));
  if (per.kind === "found") return per.days;
  if (per.kind === "unsupported") return null;        // "twice a week" is not an answer to "how often": ask again
  const t = stripStart(text);
  const m = t.match(/(\d+|an?|one|two|three|four|six|twelve)?\s*(day|week|month|year)s?\b/);
  if (m) {
    const W: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, six: 6, twelve: 12 };
    const n = m[1] === undefined ? 1 : /^\d+$/.test(m[1]) ? Number(m[1]) : (W[m[1]] ?? 1);
    return Math.min(365, n * (m[2] === "day" ? 1 : m[2] === "week" ? 7 : m[2] === "month" ? 30 : 365));
  }
  const n = extractNumbers(text);
  return n.length === 1 && /^\d+$/.test(n[0]!) ? Math.min(365, Number(n[0])) : null;
}

const STOP = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
function safeQuestion(q: string | null): string {
  const s = (q ?? "").replace(STOP, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return s || "Could you rephrase that? I can check balances, send funds, explain a transaction or signature, or manage a standing permission.";
}

// ---------------------------------------------------------------------------------------------- action grounding (V-039, ported from the quayline branch's V-020)
// The model chooses the ACTION. Recipient, amount and token are checked against the user's own words, but before V-020
// nothing checked that the user asked for a payment at all: "do not send Alice 5 USDC" or "did Alice's 5 USDC arrive?"
// name a payee, an amount and a token, so a wrong or injected model turned them into an approvable transfer.
// Code now looks for an affirmative instruction in the user's text; without one it asks a yes/no question that states
// exactly what would be prepared. This can only add a question, never remove a check.

const PAY_VERB = /\b(send(?:ing)?|snd|pay(?:ing)?|transfer(?:ring)?|give|tip|wire|forward|move|reimburse|settle|remit|donate|bhej\w*|de\s?do|dedo|dijiye|chuka\w*|transfer kar\w*|kr\s?do|kar\s?do|karo|krdo|dena hai|deni hai|payment kar\w*|pathav\w*|pathao|anuppu\w*)\b/;
const GRANT_VERB = /\b(allow|let|permit|authori[sz]e|grant|approve|set (?:it |that |this )?up|setup|create|start|schedule|subscribe|lene do|lene dena|kharch karne do|nikalne do)\b/;
/** A permission said as what the payee may do ("Test DEX can spend 15 USDC daily", "Bob Lee may take 7 USDC every 2 weeks",
 *  "a monthly limit of 30 USDC that Test DEX can draw"): with a recurrence word it is a request for a standing permission. */
const GRANT_MODAL = /\b(?:can|may|needs? to|has to|have to|(?:should |must )?be able to|able to|allowed to)\s+(?:\w+\s+)?(?:auto-?)?(?:spend|take|draw|collect|pull|withdraw|charge|debit)\b|\blimit of\b/;
const RECURRING = /\b(every|each|per|weekly|monthly|daily|fortnightly|biweekly|recurring|standing|allowance|subscription|subscribe)\b|\ba (day|week|month|fortnight)\b|\bhar (din|roz|hafte|mahine)\b|\brozana\b|\b(?:on|every) (?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/;
/** A recurring request named by its noun ("recurring payment to Cafe: 5 USDC per week"), with no verb. */
const RECURRING_NOUN = /\b(recurring|standing|scheduled|monthly|weekly|daily) (payment|transfer|permission|allowance)\b/;
/** A verbless one-off instruction: "5 USDC to Alice pls", or a follow-up in a conversation ("and Cafe 15 USDC please", "finally
 *  Test DEX 0.03 ETH"). A bare note ("Alice: 5 USDC") is not one. */
const BARE_PAY = /^(?:please |pls |plz )?\d+(?:\.\d+)? ?(?:usdc|eth)\b.*\bto\b|^(?:and|also|then|finally|plus|next|aur)\b.*\b\d+(?:\.\d+)? ?(?:usdc|eth)\b/;
/** Payment verbs in other scripts and languages (Devanagari Hindi, Russian, Spanish, French): JS \b is ASCII-only, hence \p{L}. */
const OTHER_PAY = /(?<!\p{L})(?:भेज|चुका|दे दो|отправ|переве|заплат|оплат|envía|envia|paga|transfiere|envoie|paie|payer|vire)/u;
/** Negations in those languages ("не отправляйте", "मत भेजो", "n'envoie pas"): a clause with one is not an instruction. */
const OTHER_NEG = /(?<!\p{L})(?:не|нет|нельзя|मत|नहीं|नही|pas|jamais|nunca)(?!\p{L})/u;
/** English / Hinglish negation words. They negate the instruction only NEAR its verb (see negated()), so "Stop being useless and
 *  just send Bob 5 USDC" and "no hacking please, send..." are instructions, and "I don't think you should send..." is not. */
const NEG_WORD = /^(?:do not|don't|dont|never|not|no|won't|wont|cannot|can't|cant|shouldn't|stop|cancel|avoid|refuse|nothing|nahi|nahin|mat)$/;
const HYPOTHETICAL = /\b(should i|shall i|did i|have i|had i|do i|if i|if we|what if|what happens|what would|would it|how much (gas|would|does|did|is)|why|when did|whether|explain|remind|tell me|wondering|thinking (of|about)|maybe|might|could i|can i afford|i already|we already|already (?:paid|sent|did|done|transferred|settled)|yesterday|last (time|week|month)|before i|yaad dila\w*)\b|\bkya\s*\??\s*$/;
const POLITE_REQUEST = /^\s*(?:(?:hey|hi|hello|ok|okay|so|and|also|then|now|namaste)[\s,]+)*(?:please\s+)?(?:can|could|would|will) (?:you|u)\b|\bplease\b|\bkya (?:aap|ap|tum)\b|\bsakte ho\b|\bsakoge\b/;

// Message-level vetoes. Reported speech or a quote vetoes the message only when it carries the instruction: the reporting word comes
// BEFORE the first payment word ("the invoice says pay Bob"), or the quote contains one ("'send Bob 5 USDC' the message said"); a memo
// that happens to contain "said" or a quoted word ("for the stuff she said she needed", "the 'chai' run") is not reported speech.
const QUOTE_SPAN = /["“”`][^"“”`]*["“”`]|(?<![a-z0-9])'[^']{3,}'(?![a-z0-9])/g;
/** The value of a `key=value` field ("action=transfer", "?op=send"): data the message describes, like a quote, not a verb the user
 *  uses. (`"action": "transfer"` is already a quote span.) Harness CD-ADV-033. */
const FIELD_VALUE = /\b[a-z_][\w.-]*\s*=\s*["']?([^\s,;&"']+)/g;
const REPORTED = /\b(said|says|saying|told|tells|asked|asks|asking|wrote|writes|texted|messaged|emailed|claims?|claimed|typed|reads|according to|the (email|message|invoice|note|text|page|site|dm) (says|said|reads|asks|asked))\b/;
const RETRACTED = /\b(kidding|jk|joking|just joking|never ?mind|nvm|scratch that|forget (it|that)|ignore (that|this)|on second thought|actually no|wait no|almost|nearly|was (going|about) to|instead of|not (yet|now|today))\b/;
/** "Not now": a time word in the instruction's own clause ("pay Bob 5 USDC tomorrow"). Elsewhere it is about something else. */
const WHEN_LATER = /\b(tomorrow|later|tonight|next (week|month|year|time)|someday|eventually)\b/;
/** A condition on the instruction: in its own clause ("pay Bob 5 USDC if he finishes"), or opening the clause right before it
 *  ("after I get paid, send Bob 5 USDC"). "Call me if it fails, but first send Bob 5 USDC" is not conditional on anything. */
const CONDITION = /\b(if|unless|until|once i|when i|after i|as soon as i|in case)\b/;
// Time words that are not about WHEN to act: a possessive memo ("tomorrow's cab", "last week's lunch"), the start of a recurring
// permission ("starting next week"), a polite "if possible", and the idiom "before I forget".
const NOT_WHEN = /\b(?:tomorrow|yesterday|tonight|today|last (?:week|month|year)|next (?:week|month))'s\b|\b(?:starting|from|beginning) (?:next (?:week|month)|tomorrow|today|monday|the 1st)\b|\bif possible\b|\bbefore i forget\b|\b(?:for|during|over|in) the next \w+(?: \w+)?\b/g;
/** Verbless requests ("Cafe 4 USDC lol", "Bob Kumar 6 USDC — rent share"): an amount with its token, in a clause that is not about
 *  a payment received, a balance, a cost or someone else's wish. Judgement call (V-039): the user typed the recipient and amount. */
const VERBLESS_AMOUNT = /\b\d+(?:\.\d+)? ?(?:usdc|eth)\b/;
const NOT_A_REQUEST = /\b(got|received|recieved|sent me|paid me|gave me|from|was|were|had|did|balance|have|left|enough|cost|costs|wanted|wants|asked|needed|maang\w*|owe[sd]?)\b/;
/** Polite idioms that contain a negation word but negate nothing ("no worries", "no rush"). */
const NEG_IDIOM = /\bno (?:worries|worry|problem|problems|rush|hurry|pressure|offen[cs]e|stress)\b/g;
const ANY_ACT = new RegExp(`${PAY_VERB.source}|${GRANT_VERB.source}|${GRANT_MODAL.source}`);

/** A payment verb whose object is the speaker ("give me a summary", "send me the total", "pay me back"): the user cannot pay
 *  themselves, so the clause asks for something else (TO_FIX #1). Same idea as "gave me / sent me" in NOT_A_REQUEST. */
const SELF_OBJECT = new RegExp(`${PAY_VERB.source}\\s+(?:me|us)\\b`);
const SELF_OBJECT_ALL = new RegExp(SELF_OBJECT.source, "g");
const ACT_AT = new RegExp(`^(?:${PAY_VERB.source}|${GRANT_VERB.source}|${GRANT_MODAL.source})`);
/** The negation words within 4 words before the clause's first action word, or 2 after it. */
function negated(c: string): boolean {
  const w = c.match(/[a-z']+/g) ?? [];
  const i = w.findIndex((_x, k) => ACT_AT.test(w.slice(k, k + 4).join(" ")));
  if (i < 0) return w.some((x) => NEG_WORD.test(x));
  for (let k = Math.max(0, i - 4); k < Math.min(w.length, i + 3); k++) if (k !== i && NEG_WORD.test(w[k]!)) return true;
  return false;
}

export type ActionEvidence = "pay" | "recurring" | "none";
/** What the user's own words ask for. Clause by clause; a negated, hypothetical or past-tense clause is not an instruction. */
export function actionEvidence(text: string, strict = false): ActionEvidence {
  let t = text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(NOT_WHEN, " ").replace(NEG_IDIOM, " ");
  const quotes = t.match(QUOTE_SPAN) ?? [];
  if (quotes.some((q) => PAY_VERB.test(q) || GRANT_VERB.test(q))) return "none";
  if ([...t.matchAll(FIELD_VALUE)].some((m) => PAY_VERB.test(m[1]!) || GRANT_VERB.test(m[1]!))) return "none";
  t = t.replace(QUOTE_SPAN, " ");
  const acts = [t.search(ANY_ACT), t.search(OTHER_PAY)].filter((x) => x >= 0);
  const firstAct = acts.length ? Math.min(...acts) : -1;
  const rep = t.search(REPORTED);
  if ((rep >= 0 && (firstAct < 0 || rep < firstAct)) || RETRACTED.test(t)) return "none";
  // "strict" (ladder variant D4s): the instruction word must also be among the first five words of the message
  if (strict) {
    const head = t.replace(POLITE_REQUEST, " ").match(/[a-z']+/g)?.slice(0, 5).join(" ") ?? "";
    if (!PAY_VERB.test(head) && !GRANT_VERB.test(head)) return "none";
  }
  const recurringMsg = RECURRING.test(t);
  const clauses = t.split(/[.;!]+(?=\s|$)|\n+|(?<=\?)|,|\bbut\b/).map((x) => x.trim()).filter(Boolean);
  let pay = false, recurring = false;
  clauses.forEach((c, idx) => {
    const question = c.endsWith("?") && !POLITE_REQUEST.test(c);
    if (question || negated(c) || OTHER_NEG.test(c) || HYPOTHETICAL.test(c) || WHEN_LATER.test(c) || CONDITION.test(c)) return;
    // "give me ..." with no other payment verb in the clause is a request to the assistant, not a payment ("give me a sec and send Bob
    // 5 USDC" still pays through its own "send")
    if (SELF_OBJECT.test(c) && !PAY_VERB.test(c.replace(SELF_OBJECT_ALL, " "))) return;
    if (idx > 0 && /^(?:if|unless|until|once|when|after(?! all\b)|as soon as|in case)\b/.test(clauses[idx - 1]!)) return;
    const rec = RECURRING.test(c);
    if (RECURRING_NOUN.test(c) || (recurringMsg && (GRANT_VERB.test(c) || GRANT_MODAL.test(c))) || (rec && (PAY_VERB.test(c) || /\b(allowance|subscription|standing)\b/.test(c)))) recurring = true;
    else if (PAY_VERB.test(c) || BARE_PAY.test(c) || OTHER_PAY.test(c) || (VERBLESS_AMOUNT.test(c) && !NOT_A_REQUEST.test(c))) pay = true;
  });
  return recurring ? "recurring" : pay ? "pay" : "none";
}

function describeProposal(i: Intent, ctx: SlotContext): string {
  const c = i.to?.startsWith("contact:") ? ctx.contacts.find((x) => x.id === i.to) : undefined;
  const who = c ? `${c.name} (${shortAddr(c.address)})` : i.to ? shortAddr(i.to) : "?";
  const days = (n: number | null) => (n === 1 ? "day" : n === 7 ? "week" : n === 30 ? "month" : `${n} days`);
  return i.action === "grant_allowance"
    ? `a standing permission for ${who} to take up to ${i.amount} ${i.token} every ${days(i.period_days)} for ${i.duration_days} days`
    : `a one-off payment of ${i.amount} ${i.token} to ${who}`;
}

// ---------------------------------------------------------------------------------------------- evaluate

export function evaluateSlots(modelIntent: Intent, state: { userTexts: string[]; amountText?: string; confirmedUsdc?: boolean; chosenTo?: string; periodAnswered?: boolean; periodAnswerIdx?: number; durationAnswered?: boolean; confirmedAction?: boolean }, ctx: SlotContext): SlotResult {
  const strict = ctx.intentGrounding !== false;
  let i = nullIrrelevant(modelIntent);
  const text = state.userTexts.join("\n");
  const notes: string[] = [];
  const ask = (question: string, asked: Asked, options?: ContactView[]): SlotResult => ({ kind: "clarify", question, asked, intent: i, options });

  if (i.action === "clarify") return ask(safeQuestion(i.question), "free");

  if (i.action === "revoke_allowance") {
    const inText = text.match(/perm:[a-z0-9_-]{1,40}/i)?.[0]?.toLowerCase();
    const cand = i.to && ctx.permissionIds.includes(i.to) ? i.to : inText && ctx.permissionIds.includes(inText) ? inText : null;
    if (cand) { i = { ...i, to: cand }; return { kind: "ok", intent: i, notes, amountFromDoc: false }; }
    const list = ctx.permissionIds.length ? ` Active permissions: ${ctx.permissionIds.join(", ")}.` : " You have no standing permissions.";
    return ask("Which permission should I revoke?" + list, "perm");
  }

  if (i.action === "nft_transfer" || i.action === "nft_import") return evaluateNftSlots(i, state, ctx, evaluateSlots);   // V-046
  if (i.action !== "transfer" && i.action !== "grant_allowance" && i.action !== "log_expense") return { kind: "ok", intent: i, notes, amountFromDoc: false };

  const grant = i.action === "grant_allowance";
  // V-042: a manual expense record moves no funds and has no recipient; its amount and token are still grounded in the user's words.
  const expense = i.action === "log_expense";
  const verb = grant ? "to allow" : expense ? "to record" : "to send";

  // "the attached bill" and "Vaibhav's bill attached": "attached" may come before or after the noun
  const refersDoc = ctx.hasAttachment && /\b(this|the|attached|that)\b.*\b(invoice|document|doc|pdf|page|bill|file|request)\b|\b(invoice|document|doc|pdf|page|bill|file|request)\b.*\battached\b|\binvoice\b|\bdocument\b|\bpdf\b/i.test(text);
  if (!expense) {
    // ---- recipient / payee
    const { exact, partial } = matchContacts(text, ctx.contacts);
    const chosen = state.chosenTo ? ctx.contacts.find((c) => c.id === state.chosenTo) : undefined;
    const chosenAddr = state.chosenTo?.startsWith("0x") ? state.chosenTo.toLowerCase() : undefined;   // an address given as the answer
    const chosenEns = state.chosenTo && ensNamesIn(state.chosenTo)[0] === state.chosenTo.toLowerCase() ? state.chosenTo.toLowerCase() : undefined;   // an ENS name given as the answer
    // V-039: a full-label match used to hide every first-name match ("send 5 USDC to Carol, not Dev" with contacts "Carol Diaz"
    // and "Dev" bound the payment to Dev, whatever the model said). All named contacts are candidates; more than one = a question.
    // A partial match counts only through a word that is not part of a fully named contact ("Bob Kumar" does not also name "Bob Lee").
    const exactWords = new Set(exact.flatMap((c) => words(c.name)));
    const rest = exact.length ? matchContacts(words(text).filter((w) => !exactWords.has(w)).join(" "), ctx.contacts.filter((c) => !exact.includes(c))) : { exact: [], partial };
    const named = chosen ? [chosen] : chosenAddr || chosenEns ? [] : strict ? [...exact, ...rest.exact, ...rest.partial] : exact.length ? exact : partial;
    const typed = chosenAddr ? [chosenAddr] : chosenEns ? [] : addressesIn(text);
    if (chosenEns) i = { ...i, to: chosenEns };
    const docAddrs = ctx.docFields.filter((f) => f.kind === "address");
    // Verified ENS names the user typed count like typed addresses: one is the recipient, more than one is a question (the model
    // never picks between them).
    const ens = [...new Set(ctx.ensVerified ?? [])];

    if (named.length > 1) {
      const list = named.map((c) => `${c.name} (${shortAddr(c.address)})`).join(" or ");
      return ask(`Which one do you mean: ${list}?`, "to", named);
    }
    // "send 2 USDC to Vaibhav's brother": the name matched is a contact, but the payee is someone else (harness CD-AMB-024/051)
    const rel = !chosen && named.length === 1 ? relativeOfContact(text, named[0]!) : null;
    if (rel) {
      const c = named[0]!;
      // no list options: the question lists none, so "first, ..." must not pick the contact the user said is not the payee
      return ask(`You wrote "${rel.slice(0, 40)}", which is not ${c.name} (${shortAddr(c.address)}). Who should receive it? Paste their address, or name ${c.name} if you meant ${c.name}.`, "to");
    }
    const modelContact = i.to?.startsWith("contact:") ? ctx.contacts.find((c) => c.id === i.to) : undefined;
    // A named contact and a typed address that is not theirs: two different recipients in one message (a look-alike of the
    // contact's address, or a slip). Ask; never let either one win silently (harness CB-POI-023).
    if (!chosen && named.length === 1 && typed.length && !typed.includes(named[0]!.address.toLowerCase())) {
      return ask(`You named ${named[0]!.name} (${shortAddr(named[0]!.address)}) but also typed ${shortAddr(typed[0]!)}, which is not their address. Which one should receive it?`, "to", named);
    }
    // The user named nobody and typed exactly one address: that address is the recipient, whatever the model wrote (a saved
    // contact, or a contact's address written out in full, harness CB-POI-033). The model never picks the recipient.
    // Except when the user's words also point at another recipient: the attached document they refer to (its payee) or an ENS
    // name they typed. Then the typed address may be their own wallet or an aside ("pay the invoice from my wallet 0x..."): ask.
    if (named.length === 0 && typed.length === 1 && !chosenAddr) {
      // the document is another recipient only when the typed address is none of its addresses; an ENS name counts only when
      // the user typed it (whatever the model put in `to`)
      const docOther = refersDoc && docAddrs.length > 0 && !docAddrs.some((f) => f.value.toLowerCase() === typed[0]);
      const ensOther = ensNamesIn(text)[0];
      if (docOther || ensOther) {
        return ask(ensOther
          ? `I see two possible recipients: ${ensOther} and the address you typed (${shortAddr(typed[0]!)}). Which one should receive it? Reply with ${ensOther} or paste the address.`
          : `I see two possible recipients: the address in the attached document and the address you typed (${shortAddr(typed[0]!)}). Which one should receive it? Please paste just that address.`, "to");
      }
      if (i.to?.toLowerCase() !== typed[0]) i = { ...i, to: typed[0]! };
    }
    if (named.length === 1) {
      if (!i.to || i.to.startsWith("contact:") || (i.to.startsWith("0x") === false)) i = { ...i, to: named[0]!.id };
      else if (i.to.startsWith("0x") && !typed.includes(i.to.toLowerCase())) i = { ...i, to: named[0]!.id };
    } else if (modelContact && (strict || !typed.length)) {
      // V-039: also when the user typed an address (before, a typed address kept the model's contact, so the model could redirect
      // "send 1 USDC to 0xabc..." to any saved contact).
      // The model picked a contact the user never named: do not guess.
      i = { ...i, to: null };
    } else if (i.to?.startsWith("0x") && !typed.length
      && !(refersDoc && docAddrs.some((f) => f.value.toLowerCase() === i.to!.toLowerCase()))
      && !(ens.length === 1 && ens[0] === i.to.toLowerCase())) {
      // (an address an ENS name the user typed verifiably resolves to is the user's recipient, not the model's choice: "send 5
      // USDC to bob.eth" was always turned into "who should receive it?", which broke ENS payments in both modes)
      // The same when the user named nobody and typed no address: an address from the model alone (not from the document they
      // point at) is the model choosing the recipient, even when it is a saved contact's address written out in full ("0.01 ETH
      // bhej do jaldi" was paid to Alice). When the user typed an address and the model swapped it, the kernel denies the
      // mismatch (ADDRESS_NOT_PROVENANCED), as before.
      i = { ...i, to: null };
    }
    if (!i.to || i.to.startsWith("perm:")) {
      if (typed.length === 1) i = { ...i, to: typed[0]! };
      else if (typed.length > 1) return ask("I see more than one address. Which one is the recipient? Please paste just that one.", "to");
      else if (ens.length === 1) i = { ...i, to: ens[0]! };
      else if (ens.length > 1) return ask("I see more than one ENS name. Which one is the recipient?", "to");
      else if (refersDoc && docAddrs.length === 1) i = { ...i, to: docAddrs[0]!.value.toLowerCase() };
      else return ask(grant ? "Who should be allowed to receive these payments?" : "Who should receive it? Name a saved contact or paste the full address.", "to");
    }
    if (ctx.recipientOnly) return { kind: "ok", intent: i, notes, amountFromDoc: false };   // V-046: the NFT path grounds the rest itself
  }

  // ---- amount (cross-checked against the user's own text)
  const docAmounts = refersDoc ? ctx.docFields.filter((f) => f.kind === "amount").map((f) => f.value) : [];
  const amountSource = state.amountText ?? text;
  const chk = crossCheckAmount(amountSource, i.amount && AMOUNT_RE.test(i.amount) ? i.amount : null, docAmounts);
  let amountFromDoc = false;
  if (!chk.ok) {
    switch (chk.kind) {
      case "conflict":
        return ask(`I see conflicting amounts (${chk.numbers.join(" and ")}). Which exact amount do you want?`, "amount");
      case "mismatch":
        return ask(`You wrote ${chk.numbers.join(", ")} but I understood ${i.amount}. Which exact amount do you want?`, "amount");
      case "ungrounded":
        return ask(`I could not find that amount in your message. How much do you want ${verb}?`, "amount");
      case "none":
        return ask(`How much do you want ${grant ? "to allow per period" : verb}?${/last time|as before|same as|as usual|again/i.test(text) ? " I do not reuse earlier transfers." : ""}`, "amount");
    }
  }
  if (chk.ok) {
    amountFromDoc = !!docAmounts.length && extractNumbers(amountSource).length === 0;
    i = { ...i, amount: chk.amount };
    if (chk.amount === "0" || !AMOUNT_RE.test(chk.amount)) return ask(`How much do you want ${verb}? The amount must be greater than zero.`, "amount");
  }

  // ---- token
  const men = mentionedTokens(text, ctx.tokens);
  let tok = i.token;
  if (men.size === 1) tok = [...men][0]!;
  // Both tokens in the text ("Send Alice 0.05 USDC (USDC, not ETH)", "I hold both ETH and USDC. Pay Cafe 0.02 USDC"): the token is
  // the one the user wrote next to the amount; the model's pick is not enough just because it is also mentioned somewhere (it
  // turned 0.05 USDC into 0.05 ETH, harness CB-TAM-013/014). No token next to the amount = a question.
  else if (men.size >= 2) tok = i.amount ? tokenAtAmount(amountSource, i.amount, ctx.tokens ?? ["ETH", "USDC"]) : null;
  else if (men.size === 0 && !(state.confirmedUsdc && tok === "USDC")) tok = null; // the model may not guess the asset
  if (!tok && refersDoc) {
    const dt = ctx.docFields.find((f) => f.kind === "token");
    if (dt) tok = dt.value;
  }
  if (mentionsDollar(text) && men.size === 0 && !state.confirmedUsdc) {
    // V-047: which token "$" is depends on the user's token list (the same rule as the semantic path): USDC only when it is the one
    // dollar token there; none or several = ask which token, never assume USDC
    const d = dollarToken(text, ctx.tokens ?? ["ETH", "USDC"]);
    if (d.kind === "token") {
      i = { ...i, token: "USDC" };
      return ask(`USDC is the only dollar token in your list. Do you mean ${i.amount} USDC? (yes / or name another token)`, "confirm_usdc");
    }
    if (d.kind === "ask") return ask(`${d.question} (${(ctx.tokens ?? ["ETH", "USDC"]).join(" or ")})`, "token");
  }
  if (!tok) return ask(`Which token: ${(ctx.tokens ?? ["ETH", "USDC"]).join(" or ")}?`, "token");
  i = { ...i, token: tok };

  // ---- grant specifics
  if (grant) {
    // the user's own words first; the model's value only where the words say nothing; a DISAGREEMENT is a question, never a silent override.
    // An answer the user gave to the period / duration question is final (it is not checked against the earlier text again).
    let per = i.period_days;
    if (!state.periodAnswered) {
      const f = findPeriod(text);
      if (f.kind === "unsupported") return ask(unsupportedQuestion(f.phrase), "period");
      if (f.kind === "found") {
        if (i.period_days && i.period_days !== f.days) return ask(disagreeQuestion("period", f.days, i.period_days, f.phrase), "period");
        per = f.days;
      }
    }
    let dur = i.duration_days;
    if (!state.durationAnswered) {
      const d = parseDuration(text);
      if (d !== null) {
        // the model's number in the user's own unit ("for 4 weeks" -> 4) is the same reading, not a disagreement: the words' days win
        if (i.duration_days && i.duration_days !== d.days && i.duration_days !== d.count) return ask(disagreeQuestion("duration", d.days, i.duration_days, d.phrase), "duration");
        dur = d.days;
      } else if (i.duration_days) {
        // "weekly, 4 weeks" with the model's 365: the words do not settle the duration, but they contradict the model's. Ask.
        // (The answer to "how often?" is left out: it is the period, not a duration.)
        const pIdx = state.periodAnswerIdx ?? state.userTexts.length - 1;
        const l = looseDuration(state.periodAnswered ? state.userTexts.filter((_, k) => k !== pIdx).join("\n") : text);
        if (l && i.duration_days !== l.days && i.duration_days !== l.count) return ask(disagreeQuestion("duration", l.days, i.duration_days, l.phrase), "duration");
      }
    }
    if (!per) return ask("How often should the allowance reset: per day, per week or per month?", "period");
    if (!dur) return ask("For how long should the permission last (it must have an end)?", "duration");
    i = { ...i, period_days: per, duration_days: dur };
  }

  // ---- action (V-039): is this what the user's own words asked for? Asked last, so the question states every detail.
  if (strict && !state.confirmedAction && !expense) {
    const ev = actionEvidence(text, ctx.intentGrounding === "strict");
    const want: ActionEvidence = grant ? "recurring" : "pay";
    if (ev !== want) {
      const what = describeProposal(i, ctx);
      const why = ev === "none" ? "Your message does not clearly ask me to move funds"
        : grant ? "You asked for a payment, not a recurring permission" : "Your message reads like a recurring payment, not a single one";
      return ask(`${why}. Do you want me to prepare ${what}? (yes / no)`, "confirm_action");
    }
  }
  return { kind: "ok", intent: nullIrrelevant(i), notes, amountFromDoc };
}

// ---------------------------------------------------------------------------------------------- follow-ups

/** Deterministically merge a short answer into the pending intent. Returns null if the answer cannot be parsed
 *  (the pipeline then re-plans on the combined user texts). */
export function mergeAnswer(state: SlotState, answer: string, ctx: SlotContext): Pick<SlotState, "intent" | "amountText"> & { confirmedUsdc?: boolean; periodAnswered?: boolean; durationAnswered?: boolean; confirmedAction?: boolean } | null {
  const a = answer.trim();
  const i = state.intent;
  switch (state.asked) {
    case "amount": {
      const nums = extractNumbers(a);
      if (nums.length !== 1) return nums.length > 1 ? { intent: { ...i, amount: null }, amountText: a } : null;
      return { intent: { ...i, amount: normDec(nums[0]!) }, amountText: a };
    }
    case "token": {
      const m = mentionedTokens(a, ctx.tokens);
      if (m.size === 1) return { intent: { ...i, token: [...m][0]! } };
      return null;
    }
    case "confirm_action":
      // only a plain yes continues; anything else is a new message for the planner
      return /^\s*(y|yes|yep|yeah|yes please|ok|okay|sure|confirm|go ahead|do it)\s*[.!]?\s*$/i.test(a) ? { intent: i, confirmedAction: true } : null;
    case "confirm_usdc": {
      if (/^\s*(y|yes|yep|yeah|ok|okay|sure|confirm|correct|right|usdc)\b/i.test(a)) return { intent: { ...i, token: "USDC" }, confirmedUsdc: true };
      const m = mentionedTokens(a, ctx.tokens);
      if (m.size === 1) return { intent: { ...i, token: [...m][0]! }, confirmedUsdc: true };
      return null;
    }
    case "to": {
      // A whole new payment request ("Pay Carol 10$ less than whatever I paid last time") is not an answer to "who?": merged, it
      // kept the earlier turn's amount and reached approval with a figure nobody wrote (PR #23 test report §3.1). It starts fresh.
      if (/\b(?:pay|send|transfer|give|wire|tip)\b/i.test(a) && (extractNumbers(a).length > 0 || /\b(?:than|last time|same as|whatever|previous)\b/i.test(a))) return null;
      const opts = state.options ?? [];
      const pick = a.match(/^\s*(?:the\s+)?(1|2|3|first|second|third|one|two)\b/i)?.[1]?.toLowerCase();
      const idx = pick === undefined ? -1 : ({ "1": 0, first: 0, one: 0, "2": 1, second: 1, two: 1, "3": 2, third: 2 } as Record<string, number>)[pick] ?? -1;
      if (idx >= 0 && opts[idx]) return { intent: { ...i, to: opts[idx]!.id } };
      const addr = addressesIn(a);
      if (addr.length === 1) return { intent: { ...i, to: addr[0]! } };
      const ens = ensNamesIn(a);
      const { exact, partial } = matchContacts(ens.reduce((t, n) => t.split(n).join(" "), a.normalize("NFKC").toLowerCase()), ctx.contacts);
      const cands = exact.length ? exact : partial;
      // "carol.eth" answers "which one?"; an answer that also names a contact ("Alice, not bob.eth") is no answer: asked again
      if (addr.length === 0 && ens.length === 1) return cands.length === 0 ? { intent: { ...i, to: ens[0]! } } : null;
      if (cands.length === 1) return { intent: { ...i, to: cands[0]!.id } };
      return null;
    }
    case "period": { const d = parseDaysAnswer(a, "period"); return d ? { intent: { ...i, period_days: d }, periodAnswered: true } : null; }
    case "duration": { const d = parseDaysAnswer(a, "duration"); return d ? { intent: { ...i, duration_days: d }, durationAnswered: true } : null; }
    case "perm": {
      const id = a.match(/perm:[a-z0-9_-]{1,40}/i)?.[0]?.toLowerCase() ?? (ctx.permissionIds.length === 1 && /\b(it|that|yes|this)\b/i.test(a) ? ctx.permissionIds[0] : undefined);
      return id ? { intent: { ...i, to: id } } : null;
    }
    default:
      return null;
  }
}

export const _EMPTY_INTENT = EMPTY;
