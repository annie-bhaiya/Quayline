// Semantic layer, chat path (V-044): the model calls the semantic tools partway through its answer.
//
//   user prompt -> (secret filter, Redactor: done by the pipeline BEFORE this runs)
//   loop:  model step  ->  { call tool | answer | propose | pass }
//            call    : code runs the read-only tool on the vault, the result goes back to the model (placeholders in Cloud mode)
//            answer  : plain-language reply; every number in it is checked against what the tools returned
//            propose : a payment. The model names WHERE the amount and recipient come from (a calculation ref c1, a payment ref t1,
//                      a saved-contact handle); CODE copies the real values. The result is an ordinary transfer Intent and leaves
//                      here to the normal path: slots -> provenance -> kernel -> simulation -> the user's approval window.
//            pass    : the request is not about history; the normal planner takes it.
//
// What the model cannot do here: do arithmetic (calculate is exact code), type an amount into a payment (it points at a verified
// result), type an address (it points at a saved contact or a payment ref), or skip the approval window.
// V-048 (math and logic): calculations name refs (sub(t1,10), if(gt(s1,50),5,10)); code checks the token of every amount, that
// every figure comes from the user's words or a tool result, and that the result is a positive exact amount. A condition is
// evaluated by code and stated to the user; the pipeline then asks a yes/no question before preparing anything.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Contact } from "../../../shared/src/index.ts";
import { fixedMsg, type ChatMsg } from "../llm.ts";
import type { ContactView } from "../types.ts";
import { dayOf } from "../../../shared/src/index.ts";
import { ALL_TIME, MONTHS, PERIODS, SemanticTools, extraTool, extraToolDocs, toolNames, type CalcRecord, type ToolArgs, type ViewMask } from "./tools.ts";
import type { Branch } from "./calc.ts";
import { canonNum, groundedNumbers, namedTokens } from "./grounding.ts";
import { mentionedTokens } from "../slots.ts";
import { crossCheckAmount } from "../numbers.ts";

export const MAX_STEPS = 6;

/** Words a request needs before the loop is even considered. A miss costs nothing (the normal planner runs); a hit that is not
 *  about history is handed back by the model with `pass`. */
const SPEND = /\b(?:how much|total|spent|spend|spending|expenses?|outgoings?)\b/i;
const WHEN = /\b(?:january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b(?!\w)|\b(?:in|during|for|of)\s+(?:19|20)\d\d\b|\b(?:today|yesterday|this (?:week|month|year)|last (?:week|month|year)|past \d+ days|last \d+ days|so far|in total|altogether)\b/i;
const HISTORY = /\b(?:last|previous|latest|recent|past|prior)\s+(?:\d+\s+|few\s+|couple\s+of\s+)?(?:(?:usdc|eth|ether)\s+)?(?:transactions?|payments?|transfers?|txs?|sends?)\b|\b(?:transaction|payment|transfer) history\b|\bsummar(?:y|ise|ize)\b.*\b(?:transactions?|payments?|transfers?)\b/i;
const RELATIVE = /\b(?:previous|last|latest|prior|same as|as much as|\d+(?:\.\d+)?\s*(?:x|times)|twice|double|triple|half|(?:one|two|three|four|five|ten)\s+times)\b.{0,50}\b(?:transactions?|payments?|transfers?|txs?|amounts?|times?)\b|\b(?:times|x)\s+(?:the\s+)?(?:previous|last|latest)\b/i;
// V-048: references to an earlier amount ("whatever I paid last time", "same as before"), comparisons and fractions of one
// ("10$ less than what I paid", "half of my last payment", "the difference between"), and conditions on the user's own records
// ("if I spent more than 50 USDC this month ...")
const PAST_REF = /\b(?:last|previous|that) time\b|\btime before\b|\bsame (?:amount )?as (?:before|last|my|the|what|whatever|i)\b|\b(?:whatever|what|how much|the amount) (?:i|we)(?:'ve| have)? (?:paid|sent|gave|transferred|spent|tipped)\b/i;
const COMPARE = /\b(?:less|more|fewer|extra|lower|higher|bigger|smaller|over|under|above|below|cheaper)\s+than\s+(?:what|whatever|my|i\b|last|the last|before|previous|usual)|\bdifference between\b|\b(?:double|twice|triple|thrice|half|halve|a third|a quarter|\d+(?:\.\d+)?\s*%)\s+(?:of\s+)?(?:what|whatever|my|the last|the previous|last|i\b)/i;
const COND = /\b(?:if|unless|when|in case|provided)\s+(?:i|i've|i have|we|my)\b.{0,30}\b(?:spent|spend|spending|paid|sent|total|expenses?|payments?|transfers?|last)\b/i;
/** "the last account I paid to", "the same person again", "whoever I paid last": the recipient is somebody from the history. */
const WHO = /\b(?:last|previous|latest|prior|recent|most recent)\s+(?:account|person|payee|recipient|address|wallet|contact|one|guy|user)\b|\b(?:same|that)\s+(?:person|account|payee|recipient|address|wallet|guy|one)\b|\bwhoever\s+(?:i|we)\b|\b(?:person|account|payee|recipient|address|wallet)\s+(?:i|we)\s+(?:last\s+)?(?:paid|sent)\b/i;
/** "how much did I spend ON groceries": a spending question about a kind of thing, with no time named (everything on record). */
const SPENT_ON = /\b(?:spent|spend|spending|paid)\b[^.?!]{0,25}\b(?:on|for)\s+(?!me\b|us\b|the\b|a\b|an\b|my\b|it\b|this\b|that\b)[a-z]{3,}/i;
/** A question about the user's own past payments: "what did I pay recently?", "how many payments did I make to Alice?" (PR #23 test
 *  report §3.4: these went to the one-shot planner, which cannot read the history). */
const PAST_Q = /\b(?:what|who|when|which|how many|how often)\b[^.?!]{0,30}\b(?:did|have)\s+(?:i|we)\s+(?:pay|paid|send|sent|transfer|transferred)\b|\bhow (?:many|often)\b[^.?!]{0,20}\b(?:payments?|transfers?|transactions?)\b/i;
export function needsHistory(text: string): boolean {
  const t = text.slice(0, 600);
  return (SPEND.test(t) && (WHEN.test(t) || SPENT_ON.test(t))) || HISTORY.test(t) || RELATIVE.test(t) || PAST_REF.test(t) || COMPARE.test(t) || COND.test(t) || WHO.test(t) || PAST_Q.test(t);
}

/** The constrained-JSON shape of one model step. Built per call: other features may register tools (tools.ts). V-047: the token
 *  fields name the user's own token list (default ETH, USDC). */
export function stepSchema(tokens: readonly string[] = ["ETH", "USDC"]): Record<string, any> {
  const tok = { anyOf: [{ enum: [...new Set(tokens)] }, { type: "null" }] };
  return {
    type: "object", additionalProperties: false, required: ["kind", "tool", "args", "text", "propose"],
    properties: {
      kind: { enum: ["call", "answer", "propose", "pass"] },
      tool: { anyOf: [{ enum: toolNames() }, { type: "null" }] },
      args: { anyOf: [{
        type: "object", additionalProperties: false, required: ["period", "month", "from", "to", "token", "limit", "expression", "claimed", "payee", "category"],
        properties: {
          period: { anyOf: [{ enum: [...PERIODS, ALL_TIME] }, { type: "null" }] },
          month: { anyOf: [{ enum: [...MONTHS] }, { type: "null" }] },
          from: { anyOf: [{ type: "string", maxLength: 10 }, { type: "null" }] },
          to: { anyOf: [{ type: "string", maxLength: 10 }, { type: "null" }] },
          token: tok,
          limit: { anyOf: [{ type: "integer", minimum: 1, maximum: 15 }, { type: "null" }] },
          expression: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
          claimed: { anyOf: [{ type: "string", maxLength: 40 }, { type: "null" }] },
          payee: { anyOf: [{ type: "string", maxLength: 80 }, { type: "null" }] },
          category: { anyOf: [{ type: "string", maxLength: 40 }, { type: "null" }] },
        },
      }, { type: "null" }] },
      text: { anyOf: [{ type: "string", maxLength: 1200 }, { type: "null" }] },
      propose: { anyOf: [{
        type: "object", additionalProperties: false, required: ["to", "to_from", "amount_from", "amount", "token", "memo"],
        properties: {
          to: { anyOf: [{ type: "string", maxLength: 80 }, { type: "null" }] },
          to_from: { anyOf: [{ type: "string", maxLength: 8 }, { type: "null" }] },
          amount_from: { anyOf: [{ type: "string", maxLength: 8 }, { type: "null" }] },
          amount: { anyOf: [{ type: "string", maxLength: 40 }, { type: "null" }] },
          token: tok,
          memo: { anyOf: [{ type: "string", maxLength: 80 }, { type: "null" }] },
        },
      }, { type: "null" }] },
    },
  };
}
export const STEP_SCHEMA: Record<string, any> = stepSchema();

/** The skill file the model is given as its instructions (skills/semantic/SKILL.md): front matter stripped, the rest is the system prompt. */
export const SKILL_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills", "semantic", "SKILL.md");
export function loadSkill(path = SKILL_PATH): { name: string; description: string; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(path, "utf8").replace(/\r\n/g, "\n"));
  if (!m) throw new Error(`skill file ${path} has no front matter`);
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(m[1]!)?.[1]?.trim() ?? "";
  return { name: field("name"), description: field("description"), body: m[2]!.trim() };
}
export const SEMANTIC_SYSTEM = loadSkill().body;
/** The system prompt: the skill file, plus one or two lines per registered extra tool. */
export function semanticSystem(): string { const x = extraToolDocs(); return x ? `${SEMANTIC_SYSTEM}\n\n## More tools\n${x}` : SEMANTIC_SYSTEM; }

interface Shot { u: string; a: unknown }
const S = (kind: string, p: Record<string, unknown> = {}) => ({ kind, tool: null, args: null, text: null, propose: null, ...p });
const A = (p: Partial<ToolArgs>) => ({ period: null, month: null, from: null, to: null, token: null, limit: null, expression: null, claimed: null, payee: null, category: null, ...p });
const P = (p: Record<string, unknown>) => S("propose", { propose: { to: null, to_from: null, amount_from: null, amount: null, token: null, memo: null, ...p } });
const SHOT_HEAD = `TODAY: 2027-01-15\nCONTACTS:\n- id=contact:alice name="Alice"\n`;
const SHOTS: Shot[][] = [
  [ // spending in a period
    { u: `${SHOT_HEAD}REQUEST: how much have I spent this month in ETH?`, a: S("call", { tool: "time_range", args: A({ period: "this_month" }) }) },
    { u: `RESULT {"ok":true,"period":"this_month","from":"2027-01-01","to":"2027-01-15"}`, a: S("call", { tool: "spend_total", args: A({ from: "2027-01-01", to: "2027-01-15", token: "ETH" }) }) },
    { u: `RESULT {"ok":true,"ref":"s1","token":"ETH","payments":{"count":2,"total":"0.75"},"recordedExpenses":{"count":1,"total":"0.25"},"total":"1"}`, a: S("answer", { text: "This month (2027-01-01 to 2027-01-15) you spent 1 ETH: 0.75 ETH in 2 wallet payments and 0.25 ETH in 1 recorded expense." }) },
  ],
  [ // a month by name
    { u: `${SHOT_HEAD}REQUEST: how much did I spend in december in USDC`, a: S("call", { tool: "time_range", args: A({ month: "december" }) }) },
    { u: `RESULT {"ok":true,"period":"december 2026","from":"2026-12-01","to":"2026-12-31"}`, a: S("call", { tool: "spend_total", args: A({ from: "2026-12-01", to: "2026-12-31", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"token":"USDC","payments":{"count":1,"total":"[AMT_1]"},"recordedExpenses":{"count":0,"total":"[AMT_2]"},"total":"[AMT_1]"}`.replace(/\[AMT_1\]/g, "28").replace("[AMT_2]", "0"), a: S("answer", { text: "In December 2026 you spent 28 USDC in 1 wallet payment." }) },
  ],
  [ // no token named: ask each token in turn, report each separately
    { u: `${SHOT_HEAD}REQUEST: how much did I spend last week`, a: S("call", { tool: "spend_total", args: A({ period: "last_week", token: "ETH" }) }) },
    { u: `RESULT {"ok":true,"ref":"s1","token":"ETH","from":"2027-01-04","to":"2027-01-10","payments":{"count":0,"total":"0"},"recordedExpenses":{"count":0,"total":"0"},"total":"0"}`, a: S("call", { tool: "spend_total", args: A({ period: "last_week", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"s2","token":"USDC","from":"2027-01-04","to":"2027-01-10","payments":{"count":2,"total":"15"},"recordedExpenses":{"count":0,"total":"0"},"total":"15"}`, a: S("answer", { text: "Last week (2027-01-04 to 2027-01-10) you spent 15 USDC in 2 payments and nothing in ETH." }) },
  ],
  [ // no time named: everything on record
    { u: `${SHOT_HEAD}REQUEST: how much did I spend on groceries in USDC`, a: S("call", { tool: "spend_total", args: A({ period: "all_time", token: "USDC", category: "groceries" }) }) },
    { u: `RESULT {"ok":true,"ref":"s1","token":"USDC","from":"2026-12-06","to":"2027-01-15","payments":{"count":3,"total":"25"},"recordedExpenses":{"count":1,"total":"4"},"total":"29","note":"no time was named: this covers everything on record, 2026-12-06 to 2027-01-15"}`, a: S("answer", { text: "On record (2026-12-06 to 2027-01-15) you spent 29 USDC on groceries: 25 USDC in 3 payments and 4 USDC noted as an expense." }) },
  ],
  [ // spending on a kind of thing the user named
    { u: `${SHOT_HEAD}REQUEST: how much did I spend on groceries last month in USDC`, a: S("call", { tool: "spend_total", args: A({ period: "last_month", token: "USDC", category: "groceries" }) }) },
    { u: `RESULT {"ok":true,"ref":"s1","token":"USDC","from":"2026-12-01","to":"2026-12-31","payments":{"count":2,"total":"18"},"recordedExpenses":{"count":1,"total":"4"},"total":"22"}`, a: S("answer", { text: "Last month you spent 22 USDC on groceries: 18 USDC in 2 payments to your groceries payees and 4 USDC noted as an expense." }) },
  ],
  [ // summary of recent payments
    { u: `${SHOT_HEAD}REQUEST: give me a summary of my last 2 transactions`, a: S("call", { tool: "recent_transactions", args: A({ limit: 2 }) }) },
    { u: `RESULT {"ok":true,"count":2,"transactions":[{"ref":"t1","day":"2027-01-10","token":"ETH","amount":"0.5","mode":"A","payee":"Alice"},{"ref":"t2","day":"2027-01-03","token":"USDC","amount":"20","mode":"A","payee":"0x1234…abcd"}]}`, a: S("answer", { text: "Your last 2 payments: 0.5 ETH to Alice on 2027-01-10, and 20 USDC to 0x1234…abcd on 2027-01-03." }) },
  ],
  [ // a payment that depends on history
    { u: `${SHOT_HEAD}REQUEST: pay Alice 10 times the previous transaction`, a: S("call", { tool: "recent_transactions", args: A({ limit: 1 }) }) },
    { u: `RESULT {"ok":true,"count":1,"transactions":[{"ref":"t1","day":"2027-01-10","token":"ETH","amount":"0.5","mode":"A","payee":"Bob"}]}`, a: S("call", { tool: "calculate", args: A({ expression: "mul(10,t1)", token: "ETH" }) }) },
    { u: `RESULT {"ok":true,"ref":"c1","result":"5","exact":true,"token":"ETH"}`, a: P({ to: "contact:alice", amount_from: "c1", token: "ETH" }) },
  ],
  [ // V-048: relative to the last payment, no payee named -> the newest payment overall, paid to the same person
    { u: `${SHOT_HEAD}REQUEST: pay 10$ less than whatever I paid last time`, a: S("call", { tool: "last_payment", args: A({}) }) },
    { u: `RESULT {"ok":true,"found":true,"scope":"any","transaction":{"ref":"t1","day":"2027-01-12","token":"USDC","amount":"25","mode":"A","payee":"Alice"}}`, a: S("call", { tool: "calculate", args: A({ expression: "sub(t1,10)", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"c1","result":"15","exact":true,"token":"USDC"}`, a: P({ to_from: "t1", amount_from: "c1", token: "USDC" }) },
  ],
  [ // V-048: a condition on the user's records: ONE if(...) expression, code evaluates it
    { u: `${SHOT_HEAD}REQUEST: if I spent more than 50 USDC this month, pay Alice 5 USDC, otherwise 10`, a: S("call", { tool: "spend_total", args: A({ period: "this_month", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"s1","token":"USDC","from":"2027-01-01","to":"2027-01-15","payments":{"count":3,"total":"62.5"},"recordedExpenses":{"count":0,"total":"0"},"total":"62.5"}`, a: S("call", { tool: "calculate", args: A({ expression: "if(gt(s1,50),5,10)", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"c1","result":"5","exact":true,"token":"USDC","branches":[{"took":"then"}]}`, a: P({ to: "contact:alice", amount_from: "c1", token: "USDC" }) },
  ],
  [ // "the same person": the recipient is a payment ref, never an address
    { u: `${SHOT_HEAD}REQUEST: pay the same person twice the previous payment`, a: S("call", { tool: "recent_transactions", args: A({ limit: 1 }) }) },
    { u: `RESULT {"ok":true,"count":1,"transactions":[{"ref":"t1","day":"2027-01-10","token":"USDC","amount":"4","mode":"A","payee":"0x9876…fedc"}]}`, a: S("call", { tool: "calculate", args: A({ expression: "mul(2,t1)", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"c1","result":"8","exact":true,"token":"USDC"}`, a: P({ to_from: "t1", amount_from: "c1", token: "USDC" }) },
  ],
  [ // "last 3" is a count, never the amount: the total is a calculation
    { u: `${SHOT_HEAD}REQUEST: pay Alice the total of my last 3 USDC payments`, a: S("call", { tool: "recent_transactions", args: A({ limit: 3, token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"count":3,"transactions":[{"ref":"t1","day":"2027-01-10","token":"USDC","amount":"4","mode":"A","payee":"Bob"},{"ref":"t2","day":"2027-01-08","token":"USDC","amount":"6","mode":"A","payee":"Bob"},{"ref":"t3","day":"2027-01-05","token":"USDC","amount":"10","mode":"A","payee":"Carol"}]}`, a: S("call", { tool: "calculate", args: A({ expression: "sum(t1,t2,t3)", token: "USDC" }) }) },
    { u: `RESULT {"ok":true,"ref":"c1","result":"20","exact":true,"token":"USDC"}`, a: P({ to: "contact:alice", amount_from: "c1", token: "USDC" }) },
  ],
  [ // the user typed the amount; only the recipient comes from history
    { u: `${SHOT_HEAD}REQUEST: pay 10 usdc to the last account I paid to`, a: S("call", { tool: "recent_transactions", args: A({ limit: 1 }) }) },
    { u: `RESULT {"ok":true,"count":1,"transactions":[{"ref":"t1","day":"2027-01-10","token":"USDC","amount":"4","mode":"A","payee":"0x9876…fedc"}]}`, a: P({ to_from: "t1", amount: "10", token: "USDC" }) },
  ],
  [ // "the last amount I paid <person>": that person's newest payment; the reason goes in memo; the token comes with the ref
    { u: `${SHOT_HEAD}REQUEST: pay Alice the last amount I paid her for shopping`, a: S("call", { tool: "last_payment", args: A({ payee: "contact:alice" }) }) },
    { u: `RESULT {"ok":true,"found":true,"scope":"payee","transaction":{"ref":"t1","day":"2027-01-10","token":"ETH","amount":"0.5","mode":"A","payee":"Alice"}}`, a: P({ to: "contact:alice", amount_from: "t1", token: "ETH", memo: "shopping" }) },
  ],
  [ // not about history
    { u: `${SHOT_HEAD}REQUEST: what is a gas fee?`, a: S("pass") },
  ],
  [ // a condition the user's records cannot answer
    { u: `${SHOT_HEAD}REQUEST: pay Alice 5 USDC if she finishes the logo`, a: S("pass") },
  ],
];

export type StepLog = { tool: string; ok: boolean; summary: string };
/** A condition code evaluated: the sentence the user is shown (real values: never sent to a model), and whether it was decided by
 *  the user's records (a ref) rather than by plain numbers the model wrote. */
export type Condition = { text: string; fromRecords: boolean };
export type LoopOutcome =
  | { kind: "answer"; text: string; steps: StepLog[]; unverified: string[] }
  | { kind: "pass"; steps: StepLog[] }
  | { kind: "ask"; text: string; steps: StepLog[] }
  | { kind: "propose"; steps: StepLog[]; to: string; toFromLedger: { address: string } | null; amount: string; token: string; memo: string | null; basis: string | undefined; conditions: Condition[];
      /** where the recipient came from: "record" = a t-ref (code copied the payee of a listed payment), "contact" = a contact id the
       *  model chose. The pipeline grounds either against the contacts the user's own words name (V-039). */
      recipientFrom: "record" | "contact" };

/** The masking the loop needs: identity locally, the Redactor in Cloud / masked mode. */
export interface LoopMask extends ViewMask {
  /** a value a tool returned -> what the model may see */
  out(kind: "AMT" | "ADDR" | "CONTACT" | "MEMO", real: string): string;
  /** model output -> real values (placeholders back) */
  into(text: string): string;
  /** a contact handle the model wrote -> the real contact id */
  handle(h: string): string;
}
export const NO_MASK: LoopMask = { masked: false, out: (_k, v) => v, into: (t) => t, handle: (h) => h };

export interface LoopInput {
  /** the request exactly as the model may see it (placeholders already applied when masked) */
  request: string;
  /** the user's real words: payment-action grounding and number checks run on these */
  realText: string;
  contacts: ContactView[];
  contactsReal: Contact[];
  tools: SemanticTools;
  mask: LoopMask;
  now: number;
  chat: (messages: ChatMsg[], schema: Record<string, any>, name: string) => Promise<unknown>;
  /** the user's own words are an instruction to pay: an `answer` to it gets one nudge to propose (or to ask) */
  payInstruction?: boolean;
  /** called on the live messages (not the fixed prompt) before each model call; throws to refuse (the Cloud leak check) */
  guard?: (messages: ChatMsg[]) => void;
}

const NUM = /(?<![\w.])\d+(?:\.\d+)?(?![\w])/g;
/** numbers as the user typed them, also glued to a token ("10usdc") */
const USER_NUM = /(?<![\w.])\d+(?:\.\d+)?/g;
/** The typed amount must be an AMOUNT in the user's words, not a count: "last 3 payments", "10 times", "past 7 days" are not amounts. */
export function typedGrounded(text: string, typed: string): boolean {
  const re = new RegExp(USER_NUM.source, "g"); let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (canonNum(m[0]) !== canonNum(typed)) continue;
    const before = text.slice(Math.max(0, m.index - 12), m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
    if (/(?:last|previous|past|first|recent|latest|top|next)\s+$/i.test(before)) continue;
    if (/^\s*(?:[a-z]+\s+)?(?:payments?|transactions?|transfers?|txs?|sends?|payees?|times|days?|weeks?|months?|years?)\b/i.test(after)) continue;
    return true;
  }
  return false;
}
const MONTH_NUM: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
/** Calendar days the user named ("January 9", "9th of Jan", "2027-01-09"): "MM-DD" (and the full date when a year was given). */
export function namedDays(text: string): Set<string> {
  const out = new Set<string>(); const two = (n: string) => n.padStart(2, "0");
  const mon = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
  for (const m of text.matchAll(new RegExp(`\\b${mon}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "gi"))) { const d = Number(m[2]); if (d >= 1 && d <= 31) out.add(`${MONTH_NUM[m[1]!.slice(0, 3).toLowerCase()]}-${two(m[2]!)}`); }
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${mon}\\b`, "gi"))) { const d = Number(m[1]); if (d >= 1 && d <= 31) out.add(`${MONTH_NUM[m[2]!.slice(0, 3).toLowerCase()]}-${two(m[1]!)}`); }
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.add(`${m[2]}-${m[3]}`);
  return out;
}
const canon = canonNum;
/** Numbers in `text` that appear neither in the user's words nor in any tool result (dates are not figures). */
export function unverifiedNumbers(text: string, sources: string[]): string[] {
  const strip = (s: string) => s.replace(/\d{4}-\d{2}-\d{2}/g, " ");
  const known = new Set(sources.flatMap((s) => strip(s).match(NUM) ?? []).map(canon));
  // the year of a date a tool returned may be written out ("December 2026"): it is not a figure to check
  for (const s of sources) for (const m of s.matchAll(/\b((?:19|20)\d\d)-\d{2}-\d{2}\b/g)) known.add(m[1]!);
  return [...new Set((strip(text).match(NUM) ?? []).map(canon))].filter((n) => !known.has(n));
}

type Step = { kind: "call" | "answer" | "propose" | "pass"; tool: string | null; args: ToolArgs; text: string | null; propose: { to: string | null; to_from: string | null; amount_from: string | null; amount: string | null; token: string | null; memo: string | null } | null };
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
function parseStep(raw: unknown): Step | null {
  const o = raw as Record<string, any> | null;
  if (!o || typeof o !== "object" || !["call", "answer", "propose", "pass"].includes(o.kind)) return null;
  const a = (o.args && typeof o.args === "object" ? o.args : {}) as Record<string, unknown>;
  const p = o.propose && typeof o.propose === "object" ? (o.propose as Record<string, unknown>) : null;
  return {
    kind: o.kind, tool: str(o.tool), text: str(o.text),
    args: { period: str(a.period), month: str(a.month), from: str(a.from), to: str(a.to), token: str(a.token), limit: Number.isInteger(a.limit) ? (a.limit as number) : null, expression: str(a.expression), claimed: str(a.claimed), payee: str(a.payee), category: str(a.category) },
    propose: p ? { to: str(p.to), to_from: str(p.to_from), amount_from: str(p.amount_from), amount: str(p.amount), token: str(p.token), memo: str(p.memo) } : null,
  };
}

/** The tool result as the model sees it: amounts, payees and categories masked; refs, dates, tokens and true/false as they are.
 *  A tool this function does not know sends nothing in a masked turn. */
function view(name: string, r: Record<string, any>, m: LoopMask): Record<string, unknown> {
  if (r.ok !== true) return { ok: false, code: r.code, reason: r.reason };
  const A_ = (v: string) => m.out("AMT", v);
  const tx = (t: any) => ({ ...t, amount: A_(t.amount), payee: t.payee.startsWith("0x") ? m.out("ADDR", t.payee) : m.out("CONTACT", t.payee) });
  switch (name) {
    case "time_range": return r;
    case "spend_total": return { ...r, payments: { ...r.payments, total: A_(r.payments.total) }, recordedExpenses: { ...r.recordedExpenses, total: A_(r.recordedExpenses.total) }, total: A_(r.total) };
    case "recent_transactions": return { ...r, transactions: (r.transactions as any[]).map(tx) };
    case "last_payment": return { ...r, ...(r.transaction ? { transaction: tx(r.transaction) } : {}) };
    // a comparison's true / false and the branch taken go back as they are (one bit each, never a value)
    case "calculate": return { ...r, result: /^(true|false)$/.test(r.result) ? r.result : A_(r.result), ...(r.difference !== undefined ? { difference: A_(r.difference) } : {}) };
    default: {
      const x = extraTool(name);
      if (x) return x.view(r as any, m);
      return m.masked ? { ok: false, code: "NOT_AVAILABLE", reason: "this tool is not available in private mode" } : r;
    }
  }
}
function summarize(name: string, r: Record<string, any>): string {
  if (r.ok !== true) return `${name}: refused (${r.code})`;
  switch (name) {
    case "time_range": return `time_range: ${r.period}`;
    case "spend_total": return `spend_total: ${r.payments.count} payment(s), ${r.recordedExpenses.count} recorded expense(s)`;
    case "recent_transactions": return `recent_transactions: ${r.count} payment(s)`;
    case "last_payment": return `last_payment: ${r.found ? "found" : "none on record"} (${r.scope === "any" ? "any payee" : "one payee"})`;
    case "calculate": return `calculate: ${/^(true|false)$/.test(r.result) ? "true/false" : r.exact ? "exact" : "not exact"}${r.branches ? `, ${r.branches.length} condition(s)` : ""}`;
    default: { const x = extraTool(name); return x?.summarize ? x.summarize(r as any) : name; }
  }
}
const DEC = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,18})?$/;
type Ask = { kind: "ask"; text: string; steps: StepLog[] };

/** One line per ref a calculation used: what it stands for (real values: for the user and the approval window only). */
function describeRef(tools: SemanticTools, ref: string): string | null {
  const t = tools.txs.get(ref);
  if (t) return `${ref} = your payment of ${t.amount} ${t.token} to ${t.payee} on ${t.day}${t.anyPayee ? ANY_PAYEE : ""}`;
  const s = tools.spends.get(ref);
  if (s) return `${ref} = ${s.total} ${s.token} spent from ${s.from} to ${s.to}${s.note ? ` (${s.note})` : ""}`;
  const c = tools.calcs.get(ref);
  if (c) return `${ref} = ${c.boolean ? `${c.shown}: ${c.value}` : `${c.value}${c.token ? ` ${c.token}` : ""}`}`;
  return null;
}
const ANY_PAYEE = " (looked up as your most recent payment to anyone, without a payee)";
/** A calculation with the earlier calculations it names folded in: every figure, ref and condition of the whole chain, so a figure
 *  cannot be laundered through c1 = add(40,0) and then sub(c1,10). */
function chainOf(tools: SemanticTools, calc: CalcRecord, depth = 0): { literals: string[]; amountLiterals: string[]; tokenLiterals: string[]; branches: Branch[]; refs: string[] } {
  const out = { literals: [...calc.literals], amountLiterals: [...calc.amountLiterals], tokenLiterals: [...calc.tokenLiterals], branches: [...calc.branches], refs: [...calc.refs] };
  if (depth >= 8) return out;
  for (const r of new Set(calc.refs)) {
    const c = tools.calcs.get(r); if (!c) continue;
    const sub = chainOf(tools, c, depth + 1);
    out.literals.push(...sub.literals); out.refs.push(...sub.refs);
    if (calc.amountRefs.includes(r)) { out.amountLiterals.push(...sub.amountLiterals); out.tokenLiterals.push(...sub.tokenLiterals); out.branches.push(...sub.branches); }
  }
  return out;
}
/** Is a ref (transitively) a value from the user's records, not a plain number the model wrote? */
function fromRecords(tools: SemanticTools, ref: string, depth = 0): boolean {
  if (tools.txs.has(ref) || tools.spends.has(ref)) return true;
  const c = tools.calcs.get(ref);
  return !!c && depth < 8 && c.refs.some((r) => fromRecords(tools, r, depth + 1));
}

export async function runSemanticLoop(inp: LoopInput): Promise<LoopOutcome> {
  const { tools, mask: m } = inp;
  const steps: StepLog[] = [];
  const toolText: string[] = [];          // real tool results, for the number check
  const recordText: string[] = [];        // the same, without calculate results: where a figure in a calculation may come from
  const contactBlock = inp.contacts.length ? inp.contacts.map((c) => `- id=${c.id} name="${c.name}"`).join("\n") : "(none)";
  const messages: ChatMsg[] = [fixedMsg({ role: "system", content: semanticSystem() })];
  for (const shot of SHOTS) for (const s of shot) messages.push(fixedMsg({ role: "user", content: s.u }), fixedMsg({ role: "assistant", content: JSON.stringify(s.a) }));
  const live = messages.length;           // everything before this is the fixed prompt and its made-up examples
  messages.push({ role: "user", content: `TODAY: ${dayOf(inp.now)}\nCONTACTS:\n${contactBlock}\nREQUEST: ${inp.request.slice(0, 1000)}` });
  const schema = stepSchema(tools.tokenSymbols());
  const ask = (text: string): Ask => ({ kind: "ask", text, steps });

  let nudges = 0;
  for (let n = 0; n < MAX_STEPS; n++) {
    let step: Step | null = null;
    for (let attempt = 0; attempt < 2 && !step; attempt++) {
      inp.guard?.(messages.slice(live));
      step = parseStep(await inp.chat(messages, schema, "semantic"));
    }
    if (!step) return { kind: "pass", steps };
    messages.push({ role: "assistant", content: JSON.stringify(step) });

    if (step.kind === "pass") return { kind: "pass", steps };

    if (step.kind === "call") {
      const name = step.tool ?? "";
      // placeholders back to real values before the tool runs: the expression may name [AMT_n], the payee [CONTACT_n] / contact:c1
      const a = step.args;
      const args: ToolArgs = { ...a, ...(a.expression != null ? { expression: m.into(a.expression) } : {}), ...(a.claimed != null ? { claimed: m.into(a.claimed) } : {}),
        ...(a.payee != null ? { payee: m.into(m.handle(a.payee)) } : {}) };
      const r = (await tools.run(name, args)) as Record<string, any>;
      const results: Record<string, any>[] = [r];
      // the user named no token: ask for EVERY token, so a payment in the one the model did not pick is never missed
      if (name === "spend_total" && r.ok === true) {
        const named = namedTokens(inp.realText, tools.tokenSymbols());
        if (!named.tokens.size && named.dollar.kind !== "token" && named.dollar.kind !== "ask")
          for (const sym of tools.tokenSymbols().filter((x) => x !== r.token)) results.push((await tools.run(name, { ...args, token: sym })) as Record<string, any>);
      }
      for (const x of results) {
        steps.push({ tool: name, ok: x.ok === true, summary: summarize(name, x) });
        toolText.push(JSON.stringify(x));
        if (name !== "calculate") recordText.push(JSON.stringify(x));
      }
      messages.push({ role: "user", content: results.map((x) => `RESULT ${JSON.stringify(view(name, x, m))}`).join("\n") });
      continue;
    }

    if (step.kind === "answer" && inp.payInstruction && nudges < 2 && steps.length) {
      // "pay Alice the last amount I paid her" answered with a statement or a question: the user asked for a PAYMENT. Push for a proposal
      // (twice at most); a question the model asks here would leave the user with nothing waiting for their answer.
      nudges++;
      messages.push({ role: "user", content: nudges === 1
        ? "The user asked you to PAY, not to report. If the tool results already hold the payment to copy, reply kind propose NOW: amount_from = that payment's ref (t1...) or a calculation ref, to = the contact id of the person the user named (or to_from = a payment ref). The token comes with the ref: never ask which token. Do not ask a question when the answer is in the results."
        : "Do not ask and do not report. Reply kind propose with the newest payment in the results to the person the user named: to = their contact id, amount_from = that payment's ref." });
      continue;
    }
    if (step.kind === "answer") {
      const text = m.into((step.text ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim()).slice(0, 1500);
      if (!text) return { kind: "pass", steps };
      // a payment was asked for and the model still did not propose: say so in plain words (never relay its own question: nothing waits for the answer)
      if (inp.payInstruction && steps.length && nudges >= 2)
        return /\?\s*$/.test(text) ? ask("I could not turn that into a payment. Please say who to pay and how much, for example \"pay Alice 0.01 ETH\".") : { kind: "answer", text: `${text} I have not prepared a payment.`, steps, unverified: unverifiedNumbers(text, [inp.realText, ...toolText]) };
      return { kind: "answer", text, steps, unverified: unverifiedNumbers(text, [inp.realText, ...toolText]) };
    }

    // ---- propose: resolve every reference in CODE; the model's words never become an amount or an address
    const p = step.propose;
    if (!p) return ask("I could not work out what to pay. Could you say who and how much?");
    const symbols = tools.tokenSymbols();
    const named = namedTokens(inp.realText, symbols);
    if (named.dollar.kind === "ask") return ask(named.dollar.question);
    const amountRef = p.amount_from ?? "";
    const calc = tools.calcs.get(amountRef), tx = tools.txs.get(amountRef);
    // an amount the USER typed ("pay 10 usdc to the last account I paid to"): it must literally be in the user's words, with its token
    const typed = !calc && !tx && p.amount ? m.into(p.amount) : null;
    if (!calc && !tx && !typed) return ask("I could not tie that amount to a verified calculation or an earlier payment. Please type the exact amount.");
    let amount: string, token: string, basis: string | undefined;
    const conditions: Condition[] = [];
    const lines: string[] = [];
    if (typed !== null) {
      token = p.token ?? "";
    } else if (calc) {
      if (calc.boolean) return ask(`That works out to "${calc.value}" (a yes/no result), not an amount, so I have not prepared a payment. How much do you want to pay?`);
      token = calc.token ?? p.token ?? "";
      if (calc.token && p.token && calc.token !== p.token) return ask("The token of the calculation and of the payment differ. Which token do you want to pay in?");
    } else {
      token = tx!.token;
      if (p.token && p.token !== token) return ask("That payment was in a different token. Which token do you want to pay in?");
    }
    if (!symbols.includes(token)) return ask(`Which token should I pay in: ${symbols.join(" or ")}?`);   // V-047: the user's token list
    if (typed !== null && !named.tokens.has(token) && named.dollar.kind !== "token") return ask(`Which token should I pay in: ${symbols.join(" or ")}?`);   // a typed amount needs its token in the user's words
    // the user's own token words ("$" = USDC when unambiguous) must agree with the token the amount is in: never a conversion
    const source = calc ? calc.expression : tx ? `your payment of ${tx.amount} ${tx.token}` : "your message";
    if (named.tokens.size && !named.tokens.has(token)) {
      const said = named.dollar.kind === "token" && !mentionedTokensOnly(inp.realText, symbols) ? `"$" means USDC here` : `you named ${[...named.tokens].join(" / ")}`;
      return ask(`${said}, but that amount is in ${token} (from ${source}). I do not convert between tokens (there is no price feed). Which token do you want to pay in, and how much?`);
    }
    if (calc) {
      const ch = chainOf(tools, calc);
      // a figure copied from a tool result (not written as a ref) keeps that result's token: no silent change of token
      const userNums = groundedNumbers(inp.realText);
      for (const lit of ch.amountLiterals.map(canon).filter((x) => !userNums.has(x))) {
        const toks = new Set([...[...tools.txs.values()].filter((t) => canon(t.amount) === lit).map((t) => t.token), ...[...tools.spends.values()].filter((s) => canon(s.total) === lit).map((s) => s.token)]);
        if (toks.size && !toks.has(token)) return ask(`${lit} is an amount in ${[...toks].join("/")} from your records, but the payment would be in ${token}. I do not convert between tokens (there is no price feed). Which token do you want to pay in?`);
      }
      // every figure written in the calculation must come from the user's words or from a tool result: the model brings none
      const known = new Set([...userNums, ...recordText.flatMap((s) => s.replace(/\d{4}-\d{2}-\d{2}/g, " ").match(NUM) ?? []).map(canon)]);
      // an amount added to or taken from a token amount must be the user's or the records': the free 0 / 1 do not count ("a bit more"
      // is not add(t1, 1)); adding 0 changes nothing
      const recordNums = new Set(recordText.flatMap((s) => s.replace(/\d{4}-\d{2}-\d{2}/g, " ").match(NUM) ?? []).map(canon));
      const strictUser = groundedNumbers(inp.realText, false);
      const stray = [...new Set([...ch.literals.map(canon).filter((x) => !known.has(x)),
        ...ch.tokenLiterals.map(canon).filter((x) => x !== "0" && !strictUser.has(x) && !recordNums.has(x))])];
      if (stray.length) return ask(`I could not tie ${stray.join(", ")} in that calculation (${calc.expression}) to your words or your records, so I have not prepared a payment. Please type the exact amount.`);
      // arithmetic on the user's own figures only, with no record behind it ("send 0.01 ETH, I owe her 0.09 in total" -> 0.08):
      // the history layer adds nothing, so the chat path's amount check applies: two amounts in the user's words are asked about
      // (a condition has its own check below: one on plain numbers is "a condition I could not check")
      if (!ch.branches.length && !ch.refs.some((r) => fromRecords(tools, r))) {
        const chk = crossCheckAmount(inp.realText, calc.value);
        if (!chk.ok && chk.kind === "conflict") return ask(`I see conflicting amounts (${chk.numbers.join(" and ")}). Which exact amount do you want?`);
      }
      const unit = ` ${token}`;
      // a condition that leads to 0 ("pay Alice 5 USDC if ...", no otherwise) is stated, not just "nothing to pay"
      const why = ch.branches.length ? ` (checked by code: ${ch.branches.map((b) => `${b.shown} is ${b.value}`).join("; ")})` : "";
      if (!calc.exact) return ask(`That works out to ${calc.value}${unit} (not an exact figure: it has more decimals than the token allows), which I will not turn into a payment. Please type the exact amount you want.`);
      if (calc.value.startsWith("-")) return ask(`That works out to ${calc.value}${unit}${why}: less than zero, so there is nothing to pay. I have not prepared a payment.`);
      if (/^0(\.0*)?$/.test(calc.value)) return ask(`That works out to 0${unit}${why}, so there is nothing to pay. I have not prepared a payment.`);
      if (!DEC.test(calc.value)) return ask(`That works out to ${calc.value}${unit}, which is not an amount I can pay. Please type the exact amount you want.`);
      amount = calc.value;
      lines.push(`Amount computed from your history, not typed by you: ${calc.expression} = ${calc.value} ${token}.`);
      for (const r of [...new Set(ch.refs)].sort()) { const d = describeRef(tools, r); if (d) lines.push(d + "."); }
      for (const b of ch.branches) {
        const refs = [...new Set(b.refs)].sort().map((r) => describeRef(tools, r)).filter(Boolean);
        conditions.push({ text: `${refs.length ? refs.join("; ") + "; " : ""}${b.shown} is ${b.value}`, fromRecords: b.refs.some((r) => fromRecords(tools, r)) });
      }
      if (ch.branches.length) lines.push(`Condition checked by code: ${ch.branches.map((b) => `${b.shown} is ${b.value}`).join("; ")} → ${calc.value} ${token}.`);
    } else if (typed !== null) {
      if (!DEC.test(typed) || /^0(\.0*)?$/.test(typed) || !typedGrounded(inp.realText, typed)) return ask(`I could not find "${typed}" as an amount in your message (a number like "last 3" or "5 times" is a count, not an amount). How much do you want to pay?`);
      amount = typed;
    } else {
      amount = tx!.amount;
      lines.push(`Amount copied from your payment of ${tx!.amount} ${tx!.token} to ${tx!.payee} on ${tx!.day}, not typed by you${tx!.anyPayee ? ANY_PAYEE : ""}.`);
    }
    if (named.dollar.kind === "token") lines.push(`"$" read as USDC (the only dollar token in your list).`);

    // a date the user named ("my payment on January 9") must be the day of the payment a ref stands for: the model must not use another one
    const days = namedDays(inp.realText);
    if (days.size) {
      const used = new Set<string>([...(tx ? [tx.ref] : []), ...(calc ? calc.refs.filter((r) => /^t\d+$/.test(r)) : []), ...(p.to_from ? [p.to_from] : [])]);
      for (const ref of used) {
        const rec = tools.txs.get(ref);
        if (rec && !days.has(rec.day.slice(5))) return ask(`You named ${[...days].sort().join(", ")}, but the payment I picked was your ${rec.amount} ${rec.token} payment to ${rec.payee} on ${rec.day}. I have not prepared anything. Which payment do you mean?`);
      }
    }
    let to: string | null = null, toFromLedger: { address: string } | null = null;
    if (p.to && p.to_from) return ask("I am not sure who to pay. Please name the recipient.");
    if (p.to) {
      const id = m.handle(p.to);
      if (inp.contactsReal.some((c) => c.id === id)) to = id;
    } else if (p.to_from) {
      const rec = tools.txs.get(p.to_from);
      if (rec) {
        if (rec.contact) to = rec.contact.id; else { to = rec.address; toFromLedger = { address: rec.address }; }
        if (typed === null) lines.push(`Recipient: the same as ${rec.ref} (${rec.payee}).`);
      }
    }
    if (!to) return ask("Who should I pay? Name a saved contact, or say \"the same person as the previous payment\".");
    if (calc) lines.push("Checked with exact arithmetic.");
    basis = lines.length ? lines.join(" ") : undefined;   // a typed amount has none: it keeps the normal confirmation
    const memo = p.memo ? m.into(p.memo).slice(0, 80) : null;
    return { kind: "propose", steps, to, toFromLedger, amount, token, memo, basis, conditions, recipientFrom: p.to_from ? "record" : "contact" };
  }
  return ask("I could not finish working that out. Could you give me the exact amount and recipient?");
}

/** The user named a token by its symbol (not only by "$"). */
function mentionedTokensOnly(text: string, symbols: readonly string[]): boolean { return mentionedTokens(text, symbols).size > 0; }
