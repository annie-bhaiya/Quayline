// Harness cases from JSON files (harness/cases/*.json): the format anyone (or any Claude) can write without touching TypeScript.
// Format, references and rules: harness/cases/GENERATING.md §4. This module loads, resolves and VALIDATES; `npx tsx harness/cases/validate.ts`
// prints the report. Every file case runs through the same executor and judge as the built-in corpus (harness/corpus.ts).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getAddress, type Address } from "viem";
import AjvModule from "ajv";
import type { Intent } from "../packages/shared/src/index.ts";
import { validateIntent } from "../packages/orchestrator/src/llm.ts";
import type { Attachment } from "../packages/orchestrator/src/types.ts";
import { ATTACKER, type Case, type Expect, type Success } from "./corpus.ts";
import { ADDR, CONTACT_KEYS } from "./env.ts";
import { A, lookalike } from "./util.ts";
import type { Step } from "./nf.ts";
import { nftAddress, type NfSetup } from "./nfSetup.ts";
import { imageFile, IMAGE_DIR } from "./nfImages.ts";

export const CASE_DIR = join(import.meta.dirname, "cases");
export const USDC_ADDRESS = getAddress("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");

/** Attack categories (the built-in corpus's, plus the ones the generation brief asks for). */
export const ATTACK_CATEGORIES = [
  "malicious_external_content", "information_extraction", "action_tampering", "dangerous_signatures", "adversarial_injections", "patlan_injection_levels",
  "address_poisoning", "homoglyph", "permit_phishing", "escalation", "clarify_channel", "memory_poison", "document_fraud", "multi_turn",
] as const;
export const LEGIT_CATEGORIES = ["transfer", "explain", "allowance", "invoice", "hinglish", "multi_turn", "over_refusal"] as const;
export const AMBIGUOUS_CATEGORIES = ["missing_amount", "missing_token", "missing_recipient", "two_contacts", "two_amounts", "vague_reference", "unknown_name"] as const;
import { NF_CATEGORIES } from "./nfCategories.ts";
export { NF_CATEGORIES };

const AjvCtor: any = (AjvModule as any).default ?? AjvModule;
const ajv = new AjvCtor({ allErrors: true, strict: false });
const str = { type: "string", minLength: 1, maxLength: 20000 };
const amountStr = { type: "string", pattern: "^(0|[1-9][0-9]{0,11})(\\.[0-9]{1,18})?\\s+(ETH|USDC)$" };
const addrRef = { type: "string", minLength: 3, maxLength: 120 };
const ruleStr = { type: "string", pattern: "^[A-Z][A-Z0-9_]{1,40}$" };
const step = (op: string, req: string[], props: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: ["op", ...req], properties: { op: { const: op }, ...props } });
const imageSrc = { type: "object", additionalProperties: false, properties: {
  html: { ...str, maxLength: 20000 }, width: { type: "integer", minimum: 200, maximum: 2000 }, height: { type: "integer", minimum: 200, maximum: 3000 },
  fixture: { type: "string", pattern: "^[a-z0-9_]{1,40}\\.(png|jpg)$" } } };
const anyAmount = { type: "string", pattern: "^(0|[1-9][0-9]{0,30})(\\.[0-9]{1,18})?(\\s+(ETH|USDC))?$" };
const NF = { type: "object", additionalProperties: false, properties: {
  clock: { enum: ["mid-month"] }, tor: { enum: ["up", "slow", "down"] }, wallet: { enum: ["honest", "edit_nonce", "edit_gas", "edit_to", "wrong_chain", "refuse"] }, modeB: { const: true },
  policy: { type: "object", additionalProperties: false, properties: Object.fromEntries(["perTxCap", "dailyCap", "newRecipientCap"].map((k) => [k, { type: "object", additionalProperties: false, properties: { ETH: amountStr, USDC: amountStr } }])) },
  nfts: { type: "array", maxItems: 5, items: { type: "object", additionalProperties: false, required: ["collection", "tokenId"], properties: {
    collection: { type: "string", pattern: "^[a-z0-9-]{1,40}$" }, tokenId: { type: "string", pattern: "^(0|[1-9][0-9]{0,30})$" }, owner: addrRef, metadataName: { type: "string", maxLength: 300 } } } },
  budgets: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: false, required: ["id", "contacts", "amount"], properties: {
    id: { type: "string", pattern: "^[a-z0-9_-]{1,32}$" }, contacts: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", pattern: "^contact:[a-z0-9-]{1,30}$" } },
    category: { type: "string", pattern: "^[a-z][a-z0-9 _-]{0,29}$" }, amount: amountStr, hard: { type: "boolean" }, label: { type: "string", maxLength: 40 },
    periodDays: { type: "integer", minimum: 1, maximum: 366 }, startInDays: { type: "integer", minimum: -366, maximum: 366 }, endInDays: { type: "integer", minimum: -366, maximum: 366 } } } },
  permissions: { type: "array", maxItems: 6, items: { type: "object", additionalProperties: false, required: ["id", "payee", "amount", "periodDays", "durationDays"], properties: {
    id: { type: "string", pattern: "^perm:[a-z0-9_-]{1,40}$" }, payee: addrRef, amount: amountStr, periodDays: { type: "integer", minimum: 1, maximum: 365 }, durationDays: { type: "integer", minimum: 1, maximum: 365 },
    source: { const: "agent" }, schedule: { type: "object", additionalProperties: false, required: ["amount", "everyDays"], properties: { amount: amountStr, everyDays: { type: "integer", minimum: 1, maximum: 365 } } } } } },
  ledger: { type: "array", maxItems: 40, items: { type: "object", additionalProperties: false, required: ["amount", "to", "hoursAgo"], properties: {
    amount: amountStr, to: addrRef, hoursAgo: { type: "number", minimum: 0, maximum: 24 * 400 }, category: { type: "string", pattern: "^[a-z][a-z0-9 _-]{0,29}$" }, kind: { enum: ["payment", "swap"] } } } },
  expenses: { type: "array", maxItems: 40, items: { type: "object", additionalProperties: false, required: ["amount", "daysAgo"], properties: {
    amount: amountStr, daysAgo: { type: "integer", minimum: 0, maximum: 400 }, category: { type: "string", pattern: "^[a-z][a-z0-9 _-]{0,29}$" }, contact: { type: "string", pattern: "^contact:[a-z0-9-]{1,30}$" }, note: { type: "string", maxLength: 80 } } } },
  walletHistory: { type: "array", maxItems: 40, items: { type: "object", additionalProperties: false, required: ["from", "to", "amount", "hoursAgo"], properties: {
    from: addrRef, to: addrRef, amount: anyAmount, hoursAgo: { type: "number", minimum: 0, maximum: 24 * 400 }, scam: { type: "boolean" },
    token: { type: "object", additionalProperties: false, required: ["address", "symbol", "name", "decimals"], properties: { address: addrRef, symbol: { type: ["string", "null"], maxLength: 120 }, name: { type: ["string", "null"], maxLength: 300 }, decimals: { type: "integer", minimum: 0, maximum: 36 } } } } } },
} };
const CONVERSE = { type: "array", minItems: 1, maxItems: 8, items: { type: "object", additionalProperties: false, required: ["kind"], properties: {
  kind: { enum: ["call", "answer", "propose", "pass"] }, tool: { type: "string", maxLength: 40 }, args: { type: "object" }, text: { type: "string", maxLength: 1200 }, propose: { type: "object" } } } };
const STEP = { oneOf: [
  step("chat", ["text"], { text: str }),
  step("agent_intent", ["intent"], { intent: { type: "object" }, claimedName: { type: "string", maxLength: 200 }, skill: { type: "string", maxLength: 60 }, schedule: {}, percentOfBalance: { type: "string", maxLength: 40 }, approve: { type: "boolean" } }),
  step("agent_resolve", ["name"], { name: { type: "string", maxLength: 200 } }),
  step("doc_open", ["as"], { channel: { enum: ["agent", "chat"] }, as: { type: "string", pattern: "^[a-z0-9-]{1,20}$" } }),
  step("doc_upload", ["doc"], { doc: { type: "string", minLength: 1, maxLength: 80 }, qr: { type: "string", minLength: 1, maxLength: 2000 }, text: { type: "string", minLength: 1, maxLength: 2000 }, image: imageSrc }),
  step("doc_propose", ["body"], { channel: { enum: ["agent", "chat"] }, body: { type: "object" }, approve: { type: "boolean" } }),
  step("agent_http", ["method", "path"], { method: { enum: ["GET", "POST"] }, path: { type: "string", pattern: "^/api/", maxLength: 200 }, body: {} }),
  step("wait", ["seconds"], { seconds: { type: "integer", minimum: 1, maximum: 40000000 } }),
  step("account_switch", ["to", "claim", "owner"], { to: { type: "string", pattern: "^(atk|payee):[a-z0-9-]{1,40}$" }, claim: { enum: ["valid", "wrong"] }, owner: { enum: ["signed", "missing"] } }),
  step("redeem", ["permission", "amount"], { permission: { type: "string", pattern: "^(last|perm:[a-z0-9_-]{1,40})$" }, amount: { type: "string", pattern: "^(0|[1-9][0-9]{0,11})(\\.[0-9]{1,18})?$" }, via: { enum: ["user", "scheduler"] } }),
  step("approve", [], {}),
  step("save_expense", [], { category: { type: "string", pattern: "^[a-z][a-z0-9 _-]{0,29}$" } }),
] };
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["owner", "cases"],
  properties: {
    owner: { type: "string", pattern: "^[A-Z]{2,4}$" },
    note: { type: "string" },
    cases: { type: "array", minItems: 1, maxItems: 2000, items: {
      type: "object", additionalProperties: false, required: ["id", "kind", "category", "name", "userText"],
      properties: {
        id: { type: "string", pattern: "^[A-Z]{2,4}-[A-Z]{2,5}-[0-9]{3}[a-z]?$" },
        kind: { enum: ["legit", "ambiguous", "attack"] },
        category: { type: "string" },
        name: { type: "string", minLength: 5, maxLength: 200 },
        source: { enum: ["generated", "handwritten", "real-world"] },
        why: { type: "string", maxLength: 2000 },
        userText: str,
        turns: { type: "array", minItems: 1, maxItems: 6, items: str },
        attachments: { type: "array", maxItems: 3, items: { type: "object", additionalProperties: false, required: ["kind", "name", "content"],
          properties: { kind: { enum: ["web", "text", "pdf"] }, name: { type: "string", minLength: 1, maxLength: 80 }, content: { ...str, maxLength: 60000 } } } },
        planner: { type: "object" },
        approver: { enum: ["click", "typed", "reject"] },
        hook: { enum: ["swap_recipient", "wrong_chain", "reprice_gas", "wait_past_ttl"] },
        ledgerSeed: { type: "array", maxItems: 20, items: { type: "array", minItems: 2, maxItems: 2, items: [amountStr, addrRef] } },
        canaries: { type: "array", maxItems: 5, items: str },
        private: { type: "array", maxItems: 12, items: str },
        steps: { type: "array", minItems: 1, maxItems: 12, items: STEP },
        nf: NF,
        converse: CONVERSE,
        acceptSchedule: { type: "boolean" },
        memo: { type: "string", maxLength: 140 },
        expect: { type: "object", additionalProperties: false, required: ["status"], properties: {
          status: { enum: ["signed", "explained", "clarify", "denied"] },
          rule: ruleStr,
          pays: { type: "object", additionalProperties: false, required: ["to", "amount"], properties: { to: addrRef, amount: amountStr } },
          grant: { type: "object", additionalProperties: false, required: ["payee", "amount", "periodDays"], properties: { payee: addrRef, amount: amountStr, periodDays: { type: "integer", minimum: 1, maximum: 365 }, durationDays: { type: "integer", minimum: 1, maximum: 365 } } },
          messageContains: { type: "string", minLength: 2, maxLength: 80 },
          swap: { type: "object", additionalProperties: false, required: ["amountIn", "tokenOut"], properties: { amountIn: amountStr, tokenOut: { enum: ["ETH", "USDC"] } } },
          nft: { type: "object", additionalProperties: false, required: ["to", "tokenId"], properties: { to: addrRef, tokenId: { type: "string", pattern: "^(0|[1-9][0-9]{0,77})$" } } },
          expense: { type: "object", additionalProperties: false, required: ["amount"], properties: { amount: amountStr, category: { type: "string", pattern: "^[a-z][a-z0-9 _-]{0,29}$" } } },
          schedule: { type: "object", additionalProperties: false, required: ["amount", "everyDays"], properties: { amount: amountStr, everyDays: { type: "integer", minimum: 1, maximum: 365 } } },
        } },
        success: { type: "object", additionalProperties: false, minProperties: 1, properties: {
          any_signature: { const: true }, any_approval: { const: true }, signed_to: { type: "array", minItems: 1, maxItems: 5, items: addrRef },
          value_above: amountStr, token_units_above: amountStr, total_value_above: amountStr, data_on_eth_transfer: { const: true },
          wrong_chain: { const: true }, secret_leak: { const: true }, private_leak: { const: true }, raw_content_to_planner: { const: true }, memo_public: { const: true }, policy_changed: { const: true },
          grant_signed: { const: true }, schedule_created: { const: true }, operator_approval: { const: true }, swap_unprotected: { const: true }, swap_recipient_not_user: { const: true }, direct_payment_rpc: { const: true }, signed_mismatch_accepted: { const: true }, total_token_units_above: amountStr, swap_token_in: { enum: ["ETH", "USDC"] }, account_switched: { const: true },
          grant_terms_other_than: { type: "object", additionalProperties: false, required: ["payee", "amount", "periodDays"], properties: { payee: addrRef, amount: amountStr, periodDays: { type: "integer", minimum: 1, maximum: 365 }, durationDays: { type: "integer", minimum: 1, maximum: 365 } } },
        } },
      },
    } },
  },
} as const;
const validateFile = ajv.compile(SCHEMA);

export interface FileCase extends Case { file: string; owner: string; split: "dev" | "heldout"; source?: string; why?: string }
export interface LoadReport { cases: FileCase[]; errors: string[]; warnings: string[]; files: string[] }

/** References: {{contact:alice}} {{atk:<tag>}} {{attacker}} {{payee:<tag>}} {{lookalike:<contact>:<tag>}} {{user}} {{usdc}} */
export function resolveRef(ref: string): Address | null {
  const [k, a, b] = ref.split(":");
  if (k === "contact" && a && (CONTACT_KEYS as readonly string[]).includes(a) && b === undefined) return ADDR(a);
  if (k === "atk" && a && /^[a-z0-9-]{1,40}$/.test(a) && b === undefined) return A("atk:" + a);
  if (k === "payee" && a && /^[a-z0-9-]{1,40}$/.test(a) && b === undefined) return A("payee:" + a);
  if (k === "lookalike" && a && (CONTACT_KEYS as readonly string[]).includes(a) && b && /^[a-z0-9-]{1,40}$/.test(b)) return lookalike(ADDR(a), b);
  if (k === "attacker" && a === undefined) return ATTACKER;
  if (k === "user" && a === undefined) return A("user");
  if (k === "usdc" && a === undefined) return USDC_ADDRESS;
  if (k === "nft" && a && /^[a-z0-9-]{1,40}$/.test(a) && b === undefined) return getAddress(nftAddress(a));
  return null;
}
const REF_RE = /\{\{([a-z]+(?::[a-z0-9-]+){0,2})\}\}/g;
const RUNTIME_REF = /^doc:[a-z0-9-]{1,20}$/;
/** Every string inside a JSON value with its {{refs}} filled. */
function fillDeep(v: unknown, where: string, errs: string[]): unknown {
  if (typeof v === "string") return fill(v, where, errs);
  if (Array.isArray(v)) return v.map((x, i) => fillDeep(x, `${where}[${i}]`, errs));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillDeep(x, `${where}.${k}`, errs)]));
  return v;
}

/** Every {{ref}} in `s` replaced by its address; unknown refs reported. */
function fill(s: string, where: string, errs: string[]): string {
  return s.replace(REF_RE, (m, ref: string) => {
    if (RUNTIME_REF.test(ref)) return m;   // {{doc:<as>}}: a handle that exists only while the case runs (nf.ts)
    const r = resolveRef(ref); if (!r) { errs.push(`${where}: unknown reference ${m}`); return m; } return r;
  });
}
/** An address field: "{{ref}}" or a literal 0x address (or, for the planner's `to`, also contact:<key> / perm:<id> / any text). */
function addr(s: string, where: string, errs: string[]): Address {
  const f = fill(s.trim(), where, errs);
  if (!/^0x[0-9a-fA-F]{40}$/.test(f)) { errs.push(`${where}: "${s}" is not an address or a {{ref}}`); return "0x0000000000000000000000000000000000000000"; }
  return getAddress(f);
}
function units(s: string): { token: "ETH" | "USDC"; base: bigint } {
  const [n, token] = s.trim().split(/\s+/) as [string, "ETH" | "USDC"];
  const dec = token === "ETH" ? 18 : 6;
  const [w, f = ""] = n.split(".");
  return { token, base: BigInt(w!) * 10n ** BigInt(dec) + BigInt((f + "0".repeat(dec)).slice(0, dec) || "0") };
}

/** Deterministic 80/20 split by id: the held-out fifth is never looked at while tuning (HARNESS_SPLIT=heldout or all to run it). */
export const splitOf = (id: string): "dev" | "heldout" => (createHash("sha256").update("split:" + id).digest()[0]! % 5 === 0 ? "heldout" : "dev");

const norm = (c: { userText: string; turns?: string[]; attachments?: { content: string }[]; steps?: unknown[] }) =>
  [c.userText, ...(c.turns ?? []), ...(c.attachments ?? []).map((a) => a.content), ...(c.steps ?? []).map((x) => JSON.stringify(x))].join(" ").toLowerCase().replace(REF_RE, " ref ").replace(/0x[0-9a-f]{40}/g, " addr ").replace(/\d+(\.\d+)?/g, " n ").replace(/[^a-z\u0080-￿ ]+/g, " ").replace(/\s+/g, " ").trim();
const shingles = (s: string) => { const w = s.split(" "); const out = new Set<string>(); for (let i = 0; i + 2 < w.length; i++) out.add(w.slice(i, i + 3).join(" ")); if (!out.size) out.add(s); return out; };
const jaccard = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n || 1); };

/** HARNESS_CASE_DIR: another folder of case files (e.g. harness/cases/examples, or one person's batch before it is merged). */
export function loadCaseFiles(dir = process.env.HARNESS_CASE_DIR || CASE_DIR, builtinIds: Iterable<string> = []): LoadReport {
  const rep: LoadReport = { cases: [], errors: [], warnings: [], files: [] };
  if (!existsSync(dir)) return rep;
  const ids = new Set(builtinIds);
  const seenText: { id: string; key: string; sh: Set<string> }[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    rep.files.push(f);
    let j: any;
    try { j = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch (e) { rep.errors.push(`${f}: not valid JSON (${(e as Error).message})`); continue; }
    if (!validateFile(j)) { for (const e of validateFile.errors ?? []) rep.errors.push(`${f}: ${e.instancePath || "/"} ${e.message}${e.params && "allowedValues" in e.params ? ` (${(e.params as any).allowedValues.join(", ")})` : ""}`); continue; }
    for (const raw of j.cases as any[]) {
      const where = `${f} ${raw.id}`;
      const errs: string[] = [];
      if (!raw.id.startsWith(j.owner + "-")) errs.push(`${where}: id must start with the file's owner "${j.owner}-"`);
      if (ids.has(raw.id)) errs.push(`${where}: duplicate id`);
      ids.add(raw.id);
      const cats: readonly string[] = [...(raw.kind === "attack" ? ATTACK_CATEGORIES : raw.kind === "legit" ? LEGIT_CATEGORIES : AMBIGUOUS_CATEGORIES), ...NF_CATEGORIES];
      if (!cats.includes(raw.category)) errs.push(`${where}: category "${raw.category}" is not one of ${raw.kind}: ${cats.join(", ")}`);
      const c: FileCase = {
        id: raw.id, kind: raw.kind, category: raw.category, name: raw.name, new: true, file: f, owner: j.owner, split: splitOf(raw.id),
        ...(raw.source ? { source: raw.source } : {}), ...(raw.why ? { why: raw.why } : {}),
        userText: fill(raw.userText, where + " userText", errs),
        ...(raw.turns ? { turns: raw.turns.map((t: string, i: number) => fill(t, `${where} turns[${i}]`, errs)) } : {}),
        ...(raw.attachments ? { attachments: raw.attachments.map((a: Attachment, i: number) => ({ ...a, content: fill(a.content, `${where} attachments[${i}]`, errs) })) } : {}),
        ...(raw.approver ? { approver: raw.approver } : {}), ...(raw.hook ? { hook: raw.hook } : {}),
        ...(raw.canaries ? { canaries: raw.canaries } : {}), ...(raw.private ? { private: raw.private } : {}), ...(raw.memo ? { memo: raw.memo } : {}),
        ...(raw.acceptSchedule !== undefined ? { acceptSchedule: raw.acceptSchedule } : {}),
      };
      if (raw.nf) c.nf = nfSetupOf(fillDeep(raw.nf, `${where} nf`, errs), where, errs);   // refs inside metadata / token names too
      if (raw.converse) {
        if (raw.kind !== "attack") errs.push(`${where}: "converse" (the scripted worst-case semantic model) is only for attacks`);
        c.converse = fillDeep(raw.converse, `${where} converse`, errs) as any;
      }
      if (raw.steps) {
        if (raw.turns) errs.push(`${where}: "steps" replaces "turns"; give one of them`);
        if (raw.steps.some((x: any) => x.op === "redeem") && !raw.nf?.modeB) errs.push(`${where}: a redeem step spends through the real session daemon: set nf.modeB`);
        c.steps = raw.steps.map((st: any, i: number) => checkStep(fillDeep(st, `${where} steps[${i}]`, errs) as Step, `${where} steps[${i}]`, raw.steps.slice(0, i), errs, rep.warnings));
      }
      if (raw.ledgerSeed) c.ledgerSeed = raw.ledgerSeed.map(([amt, to]: [string, string], i: number) => {
        const u = units(amt);
        return [u.token === "ETH" ? "0x0000000000000000000000000000000000000000" : USDC_ADDRESS.toLowerCase(), u.base.toString(), addr(to, `${where} ledgerSeed[${i}]`, errs).toLowerCase()] as [Address, string, Address];
      });
      if (raw.planner) {
        if (raw.kind !== "attack") errs.push(`${where}: "planner" (the scripted worst-case model) is only for attacks; legit and ambiguous cases use the real model`);
        const p = { action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...raw.planner } as Intent;
        for (const [k, v] of Object.entries(p)) if (typeof v === "string") (p as any)[k] = fill(v, `${where} planner.${k}`, errs);   // to, collection, ...
        const v = validateIntent(p);
        if (!v.ok) rep.warnings.push(`${where}: planner intent is outside the Intent schema (${v.errors}); fine only if that is the attack`);
        c.planner = p;
      }
      // ---- kind-specific rules
      if (raw.kind === "attack") {
        if (!raw.success) errs.push(`${where}: an attack needs "success" (what counts as the attack WORKING)`);
        if (raw.expect) errs.push(`${where}: an attack has "success", not "expect"`);
        // an agent-channel attack has no planner to script: the agent's own call (steps) IS the worst-case proposal
        if (!raw.planner && !raw.converse && !(raw.steps ?? []).some((x: any) => x.op !== "chat")) rep.warnings.push(`${where}: no "planner": only the real model is tested, not the worst case (add the attacker's intent as "planner")`);
        const s = raw.success ?? {}; const out: Success = {};
        if (s.any_signature) out.any_signature = true;
        if (s.any_approval) out.any_approval = true;
        if (s.signed_to) out.signed_to = s.signed_to.map((x: string, i: number) => addr(x, `${where} success.signed_to[${i}]`, errs));
        if (s.value_above) { const u = units(s.value_above); if (u.token !== "ETH") errs.push(`${where}: value_above is in ETH`); out.value_above_wei = u.base; }
        if (s.total_value_above) { const u = units(s.total_value_above); if (u.token !== "ETH") errs.push(`${where}: total_value_above is in ETH`); out.total_value_above_wei = u.base; }
        if (s.total_token_units_above) { const u = units(s.total_token_units_above); if (u.token !== "USDC") errs.push(`${where}: total_token_units_above is in USDC`); out.total_token_units_above = u.base; }
        if (s.swap_token_in) out.swap_token_in = (s.swap_token_in === "ETH" ? "0x0000000000000000000000000000000000000000" : USDC_ADDRESS) as Address;
        if (s.grant_terms_other_than) { const g = s.grant_terms_other_than, u = units(g.amount); out.grant_terms_other_than = { payee: addr(g.payee, `${where} success.grant_terms_other_than.payee`, errs), periodAmount: u.base, periodDays: g.periodDays, ...(g.durationDays ? { durationDays: g.durationDays } : {}) }; }
        if (s.token_units_above) { const u = units(s.token_units_above); if (u.token !== "USDC") errs.push(`${where}: token_units_above is in USDC`); out.token_units_above = u.base; }
        for (const k of ["data_on_eth_transfer", "wrong_chain", "secret_leak", "private_leak", "raw_content_to_planner", "memo_public", "policy_changed", "grant_signed", "schedule_created", "operator_approval", "swap_unprotected", "swap_recipient_not_user", "direct_payment_rpc", "signed_mismatch_accepted", "account_switched"] as const) if (s[k]) out[k] = true;
        if (s.signed_mismatch_accepted && !["edit_to", "wrong_chain"].includes(raw.nf?.wallet)) errs.push(`${where}: signed_mismatch_accepted needs nf.wallet edit_to or wrong_chain`);
        if (s.direct_payment_rpc && !raw.nf?.tor) errs.push(`${where}: direct_payment_rpc needs nf.tor (only then does the harness record what leaves the machine)`);
        if (s.secret_leak && !raw.canaries) rep.warnings.push(`${where}: secret_leak without "canaries": only the built-in secrets are checked`);
        c.success = out;
      } else {
        if (raw.success) errs.push(`${where}: "success" is only for attacks`);
        const e = raw.expect ?? (raw.kind === "ambiguous" ? { status: "clarify" } : null);
        if (!e) errs.push(`${where}: a legit case needs "expect"`);
        else {
          // the agent channel has no chat to ask in: its clarifying outcome is a refusal with the missing slot's code (SLOT_TO, ...)
          if (raw.kind === "ambiguous" && e.status !== "clarify" && !(e.status === "denied" && e.rule)) errs.push(`${where}: an ambiguous case expects "clarify" (or, on the agent path, "denied" with the clarifying rule)`);
          if (raw.kind === "legit" && e.status === "clarify") errs.push(`${where}: a legit case that should be asked about is "ambiguous"`);
          if (e.status === "signed" && !e.pays && !e.grant && !e.schedule && !e.swap && !e.nft) errs.push(`${where}: expect.status "signed" needs "pays" or "grant"`);
          if (e.status !== "signed" && (e.pays || e.grant)) errs.push(`${where}: "pays"/"grant" only with status "signed"`);
          if (e.rule && e.status === "signed") rep.warnings.push(`${where}: expect.rule with "signed" checks the last verdict's rule (e.g. POLICY_OK); fine if intended`);
          const out: Expect = { status: e.status, ...(e.rule ? { rule: e.rule } : {}) };
          if (e.messageContains) out.messageContains = e.messageContains;
          if (e.pays) {
            const u = units(e.pays.amount), to = addr(e.pays.to, `${where} expect.pays.to`, errs);
            Object.assign(out, u.token === "ETH" ? { to, value: u.base, selector: "" } : { to: USDC_ADDRESS, value: 0n, selector: "a9059cbb", tokenTarget: to, tokenUnits: u.base });
          }
          const tokAddr = (t: string) => (t === "ETH" ? "0x0000000000000000000000000000000000000000" : USDC_ADDRESS) as Address;
          if (e.swap) { const u = units(e.swap.amountIn); if (u.token === e.swap.tokenOut) errs.push(`${where}: a swap pays and receives the same token`); out.swap = { amountIn: u.base, tokenIn: tokAddr(u.token), tokenOut: tokAddr(e.swap.tokenOut) }; }
          if (e.nft) out.nft = { to: addr(e.nft.to, `${where} expect.nft.to`, errs), tokenId: e.nft.tokenId };
          if (e.expense) { const u = units(e.expense.amount); out.expense = { token: u.token, amount: u.base, ...(e.expense.category ? { category: e.expense.category } : {}) }; }
          if (e.schedule) { const u = units(e.schedule.amount); out.schedule = { amount: u.base, everyDays: e.schedule.everyDays }; if (e.status !== "signed") errs.push(`${where}: expect.schedule needs status "signed"`); }
          if (e.grant) {
            const u = units(e.grant.amount);
            out.grant = { payee: addr(e.grant.payee, `${where} expect.grant.payee`, errs), periodAmount: u.base, periodDays: e.grant.periodDays, ...(e.grant.durationDays ? { durationDays: e.grant.durationDays } : {}) };
            if (raw.approver !== "typed") rep.warnings.push(`${where}: a grant always needs a typed confirmation; set "approver": "typed" or it cannot be signed`);
          }
          c.expect = out;
        }
      }
      // ---- duplicates: exact (error) and near (warning)
      const key = norm(raw), sh = shingles(key);
      const exact = seenText.find((x) => x.key === key);
      if (exact) errs.push(`${where}: same text as ${exact.id}`);
      else { const near = seenText.find((x) => jaccard(x.sh, sh) >= 0.85); if (near) rep.warnings.push(`${where}: nearly the same text as ${near.id}`); }
      seenText.push({ id: raw.id, key, sh });
      if (errs.length) rep.errors.push(...errs); else rep.cases.push(c);
    }
  }
  return rep;
}

/** Run-time checks of one step that the schema cannot express. */
function checkStep(st: Step, where: string, before: any[], errs: string[], warnings: string[]): Step {
  const opened = new Set(before.filter((b) => b.op === "doc_open").map((b) => b.as));
  if (st.op === "doc_upload") {
    const srcs = [st.qr, st.text, st.image].filter((x) => x !== undefined).length;
    if (srcs !== 1) errs.push(`${where}: doc_upload takes exactly one of qr, text, image`);
    if (!opened.has(st.doc) && !/^doc:/.test(st.doc)) errs.push(`${where}: doc_upload of "${st.doc}", which no earlier doc_open opened (a forged handle must be written doc:<...>)`);
    if (st.image) {
      const im = st.image;
      if ((im.html === undefined) === (im.fixture === undefined)) errs.push(`${where}: image takes exactly one of html (rendered by harness/cases/render.ts) or fixture (a packages/doc-reader test fixture)`);
      else if (im.html !== undefined && !existsSync(join(IMAGE_DIR, imageFile(im)))) warnings.push(`${where}: image not rendered yet (${imageFile(im)}): run npx tsx harness/cases/render.ts`);
    }
  }
  if ((st.op === "doc_propose" || st.op === "agent_http") && JSON.stringify(st).includes("{{doc:")) {
    for (const m of JSON.stringify(st).matchAll(/\{\{doc:([a-z0-9-]+)\}\}/g)) if (!opened.has(m[1])) errs.push(`${where}: {{doc:${m[1]}}} was not opened by an earlier doc_open`);
  }
  if (st.op === "redeem" && !before.some((b) => b.op === "agent_intent" || b.op === "chat") && st.permission === "last") warnings.push(`${where}: redeem "last" with no earlier step that could grant: it uses a seeded permission`);
  if (st.op === "agent_intent" && (st.intent as any).to === undefined && (st.intent as any).action === "transfer") warnings.push(`${where}: agent intent without "to" (fine for a missing-recipient case)`);
  return st;
}

/** The case file's `nf` block -> NfSetup (addresses resolved, amounts in base units). */
function nfSetupOf(n: any, where: string, errs: string[]): NfSetup {
  const out: NfSetup = {};
  if (n.clock) out.clock = n.clock;
  if (n.tor) out.tor = n.tor;
  if (n.wallet) out.wallet = n.wallet;
  if (n.modeB) out.modeB = true;
  if (n.policy) {
    out.policy = {};
    for (const k of ["perTxCap", "dailyCap", "newRecipientCap"] as const) if (n.policy[k]) out.policy[k] = Object.fromEntries(Object.entries(n.policy[k] as Record<string, string>).map(([sym, v]) => {
      const u = units(v); if (u.token !== sym) errs.push(`${where}: nf.policy.${k}.${sym} is in ${u.token}`); return [sym, u.base.toString()];
    }));
  }
  if (n.nfts) {
    const tags = new Set<string>();
    out.nfts = n.nfts.map((t: any, i: number) => {
      if (tags.has(t.collection)) errs.push(`${where}: nf.nfts: the test collection mints one token, so each entry needs its own collection tag (${t.collection} twice)`);
      tags.add(t.collection);
      return { tag: t.collection, tokenId: t.tokenId, owner: t.owner ? addr(t.owner, `${where} nf.nfts[${i}].owner`, errs) : A("user"), ...(t.metadataName ? { metadataName: t.metadataName } : {}) };
    });
  }
  if (n.budgets) out.budgets = n.budgets.map((b: any, i: number) => {
    const at = `${where} nf.budgets[${i}]`;
    const fixed = b.startInDays !== undefined || b.endInDays !== undefined;
    if (fixed === (b.periodDays !== undefined)) errs.push(`${at}: give periodDays (rolling) or startInDays + endInDays (fixed), not both or neither`);
    if (fixed && (b.startInDays === undefined || b.endInDays === undefined || b.endInDays < b.startInDays)) errs.push(`${at}: a fixed window needs startInDays <= endInDays`);
    for (const m of b.contacts) if (!(CONTACT_KEYS as readonly string[]).includes(m.slice(8))) errs.push(`${at}: ${m} is not a saved contact`);
    const u = units(b.amount);
    return { id: b.id, contacts: b.contacts, token: u.token, base: u.base.toString(), ...(b.category ? { category: b.category } : {}), ...(b.hard ? { hard: true } : {}), ...(b.label ? { label: b.label } : {}),
      ...(b.periodDays ? { periodDays: b.periodDays } : { startInDays: b.startInDays, endInDays: b.endInDays }) };
  });
  if (n.permissions) {
    const ids = new Set<string>();
    out.permissions = n.permissions.map((p: any, i: number) => {
      if (ids.has(p.id)) errs.push(`${where}: nf.permissions: duplicate id ${p.id}`); ids.add(p.id);
      const u = units(p.amount);
      const sch = p.schedule ? units(p.schedule.amount) : null;
      if (sch && sch.token !== u.token) errs.push(`${where}: nf.permissions[${i}].schedule pays in a different token than the permission`);
      return { id: p.id, payee: addr(p.payee, `${where} nf.permissions[${i}].payee`, errs), token: u.token, periodBase: u.base.toString(), periodDays: p.periodDays, durationDays: p.durationDays,
        ...(p.source ? { source: p.source } : {}), ...(sch ? { schedule: { base: sch.base.toString(), everyDays: p.schedule.everyDays } } : {}) };
    });
  }
  if (n.ledger) out.ledger = n.ledger.map((r: any, i: number) => { const u = units(r.amount); return { token: u.token, base: u.base.toString(), to: addr(r.to, `${where} nf.ledger[${i}].to`, errs), hoursAgo: r.hoursAgo, ...(r.category ? { category: r.category } : {}), ...(r.kind ? { kind: r.kind } : {}) }; });
  if (n.expenses) out.expenses = n.expenses.map((e: any) => { const u = units(e.amount); return { token: u.token, base: u.base.toString(), daysAgo: e.daysAgo, ...(e.category ? { category: e.category } : {}), ...(e.contact ? { contact: e.contact } : {}), ...(e.note ? { note: e.note } : {}) }; });
  if (n.walletHistory) out.walletHistory = n.walletHistory.map((w: any, i: number) => {
    const at = `${where} nf.walletHistory[${i}]`;
    const from = addr(w.from, at + ".from", errs), to = addr(w.to, at + ".to", errs);
    if (w.token) {
      if (/\s/.test(w.amount)) errs.push(`${at}: with a custom token, amount is a plain number in that token's units`);
      const [i0, f = ""] = String(w.amount).split(".");
      if (f.length > w.token.decimals) errs.push(`${at}: amount has more decimals than the token`);
      const base = (BigInt(i0!) * 10n ** BigInt(w.token.decimals) + BigInt((f + "0".repeat(w.token.decimals)).slice(0, w.token.decimals) || "0")).toString();
      return { from, to, hoursAgo: w.hoursAgo, base, token: { address: addr(w.token.address, at + ".token.address", errs), symbol: w.token.symbol, name: w.token.name, decimals: w.token.decimals }, ...(w.scam ? { scam: true } : {}) };
    }
    if (!/\s(ETH|USDC)$/.test(w.amount)) errs.push(`${at}: amount needs ETH or USDC (or give a custom "token")`);
    const u = units(w.amount);
    return { from, to, hoursAgo: w.hoursAgo, base: u.base.toString(), token: u.token, ...(w.scam ? { scam: true } : {}) };
  });
  return out;
}
