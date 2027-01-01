// The skill contract. A skill is one folder under packages/mcp/skills/<name>/:
//   skill.json  manifest: tool name, model-facing description, static "what becomes public" note, JSON Schema of the arguments
//   index.ts    script: two PURE functions. plan(args) -> ONE orchestrator call from the closed set below (or a denial);
//               present(response) -> the minimal tool result. Scripts never do I/O themselves: the server performs the call
//               through a client that only knows the /api/agent/* read and propose endpoints.
//   *.test.ts   tests (vitest)
// A skill is an organisation/helper layer only. The kernel still checks everything, and every failure inside a skill
// (throw, malformed plan, output with a raw address) becomes a denial: fail closed.
import { CONTACT_HANDLE_RE, PERMISSION_HANDLE_RE, UNSAFE_CHARS as SHARED_UNSAFE_CHARS, isAddressLiteral, type Intent } from "../../shared/src/index.ts";
import { KNOWN_CODES, denial } from "./denials.ts";
import { DOC_HANDLE_RE } from "../../shared/src/docHandle.ts";

export const SKILL_NAME_RE = /^[a-z][a-z0-9_]{2,47}$/;

export interface SkillManifest {
  /** MCP tool name; must equal the folder name. */
  name: string;
  /** Manifest format version. */
  version: 1;
  /** read = no side effects. propose = may create a pending approval that the USER approves (or not) in the approval window.
   *  intake = may open a document slot (V-018): a handle the USER fills on the local intake page; it proposes and spends nothing.
   *  V-033: there is no "spend" kind any more: no skill can make a payment. Recurring payments are schedules the agent PROPOSES with a
   *  grant (propose_permission `schedule`); the user approves them and the orchestrator's scheduler pays. */
  kind: "read" | "propose" | "intake";
  /** Model-facing description. */
  description: string;
  /** Static note on what becomes public if the user approves (appended to the description). */
  publicNote: string;
  /** JSON Schema of the arguments: type "object", additionalProperties false, no top-level combinators. */
  inputSchema: Record<string, unknown>;
}

/** The ONLY things a skill can ask for. Each maps to one fixed /api/agent/* endpoint (orchestrator.ts). There is no operation
 *  that approves, rejects, marks signed, grants, broadcasts a raw transaction, spends from a permission, or changes policy/contacts.
 *  `submitIntent.schedule` (V-033) only rides along a grant proposal: the user approves it with the grant, or not at all. */
export type OrchestratorCall =
  | { op: "status" }
  | { op: "balances" }
  | { op: "limits" }
  | { op: "budgets" }
  | { op: "contacts" }
  | { op: "resolveContact"; name: string }
  | { op: "approvalStatus"; approvalId: string }
  | { op: "activity"; limit: number }
  | { op: "permissions" }
  // semantic layer: read-only expense lookup and the exact calculation checker (amounts are visible to the agent, not secret)
  | { op: "semanticQuery"; from: string; to: string; token: "ETH" | "USDC"; category?: string; contact?: string }
  | { op: "semanticVerify"; expr: string; token?: "ETH" | "USDC"; claimed?: string }
  // V-045 history: payments made through this app, the wallet's on-chain activity (Blockscout), NFTs held. Read-only, minimal views.
  | { op: "ledgerHistory"; limit: number }
  | { op: "walletHistory"; limit: number; from?: string; to?: string }
  | { op: "nfts" }
  | { op: "submitIntent"; intent: Intent; claimedName?: string; skill: string; schedule?: { amount: string; every_days: number; starts_in_hours?: number } }
  // V-018 document intake: open a slot (the image goes to the user's intake page, never through here), read its KINDS, propose from it.
  // submitDocument names the handle + optional amount / token / memo ONLY: the recipient is fixed by the document.
  | { op: "createDocument" }
  | { op: "documentStatus"; document: string }
  | { op: "submitDocument"; document: string; amount?: string; token?: "ETH" | "USDC"; memo?: string };
export type OpName = OrchestratorCall["op"];
export const READ_OPS: ReadonlySet<OpName> = new Set(["status", "balances", "limits", "budgets", "contacts", "resolveContact", "approvalStatus", "activity", "permissions", "semanticQuery", "semanticVerify", "documentStatus",
  "ledgerHistory", "walletHistory", "nfts"]);
export const PROPOSE_OPS: ReadonlySet<OpName> = new Set(["submitIntent", "submitDocument"]);
export const INTAKE_OPS: ReadonlySet<OpName> = new Set(["createDocument"]);
/** Operations each skill kind may use. A read skill can never propose; an intake skill can only open a document slot (and read).
 *  No kind can spend: there is no spend operation. */
export const KIND_OPS: Readonly<Record<SkillManifest["kind"], ReadonlySet<OpName>>> = Object.freeze({
  read: READ_OPS,
  propose: new Set<OpName>([...READ_OPS, ...PROPOSE_OPS]),
  intake: new Set<OpName>([...READ_OPS, ...INTAKE_OPS]),
});

/** Structured refusal: a stable code (kernel rule names where they exist) and a short fixed hint. `details` only ever holds
 *  schema-derived messages (field path + constraint), never the submitted values. */
export interface Denial { code: string; hint: string; details?: string[] }

export type Plan = { call: OrchestratorCall } | { deny: Denial };
export type ToolOutcome = { ok: true; result: Record<string, unknown> } | { ok: false; denial: Denial };

export interface SkillContext {
  /** Approval-window URL for an approval id (http://127.0.0.1:5174/#<id>). */
  approvalUrl(approvalId: string): string;
  /** Intake-page URL for a document handle (http://127.0.0.1:5176/?doc=<handle>): no secret in it (V-018). The server always sets it. */
  intakeUrl?(document: string): string;
  /** Unix seconds. */
  now(): number;
}

export interface SkillScript<A = Record<string, unknown>> {
  /** Pure: schema-validated args -> one orchestrator call, or a denial. No I/O, no randomness. */
  plan(args: A, ctx: SkillContext): Plan;
  /** Pure: the orchestrator's JSON response -> the minimal tool result (or a denial). */
  present(response: unknown, args: A, ctx: SkillContext): ToolOutcome;
}

export interface LoadedSkill {
  manifest: Readonly<SkillManifest>;
  script: Readonly<SkillScript<any>>;
  /** Compiled argument validator for manifest.inputSchema. */
  validate(args: unknown): { ok: true } | { ok: false; errors: string[] };
  /** sha256 over the skill's files at load time (logged at startup for audit). */
  digest: string;
}

/** Typed helpers for skill scripts. Hints always come from the fixed table in denials.ts. */
export const deny = (code: string): { deny: Denial } => ({ deny: denial(code) });
export const call = (c: OrchestratorCall): { call: OrchestratorCall } => ({ call: c });
export const ok = (result: Record<string, unknown>): ToolOutcome => ({ ok: true, result });
export const refuse = (code: string): ToolOutcome => ({ ok: false, denial: denial(code) });
/** The fixed hint for a code (e.g. a document's refusal code in get_document_status). */
export const hintFor = (code: string): string => denial(code).hint;
export const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** Contact handle as the vault stores it (contracts/http-api.md). */
export const HANDLE_RE = CONTACT_HANDLE_RE;
/** Document handle (V-018): doc: + 26 base32 characters. */
export const DOC_RE = DOC_HANDLE_RE;
/** Standing-permission handle (contracts/intent.schema.json `to` for revoke_allowance). */
export const PERM_RE = PERMISSION_HANDLE_RE;
/** Plain decimal amount string (contracts/intent.schema.json `amount`). */
export const AMOUNT_RE = /^[0-9]{1,12}(\.[0-9]{1,18})?$/;
/** ISO-8601 UTC timestamp as the orchestrator formats it. */
export const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
/** Control, bidi and zero-width characters: never accepted in names, memos or labels. */
export const UNSAFE_CHARS = SHARED_UNSAFE_CHARS;
/** A contact label as returned to the agent (1-40 chars, no unsafe characters), else null. */
export function cleanLabel(v: unknown): string | null {
  return typeof v === "string" && v.length >= 1 && v.length <= 40 && !UNSAFE_CHARS.test(v) ? v : null;
}

/** All-lower, all-upper (after 0x) or a correct EIP-55 mixed-case checksum. */
export function checksumOk(a: string): boolean {
  return isAddressLiteral(a);
}

/** The answer to a proposal (POST /api/agent/intent) as the agent sees it: exactly approvalId, status, approvalUrl, verdict and
 *  expiry, or a structured denial with the kernel / agent-channel rule as its code. */
export function presentProposal(body: unknown, ctx: SkillContext): ToolOutcome {
  if (!isObj(body)) return refuse("ORCHESTRATOR_ERROR");
  if (body.status === "pending_approval") {
    const a = body.approval;
    if (!isObj(a) || typeof a.approvalId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(a.approvalId) || typeof a.expiry !== "string" || !/^\d{1,12}$/.test(a.expiry)
      || (a.verdictKind !== "ALLOW" && a.verdictKind !== "CONFIRM")) return refuse("ORCHESTRATOR_ERROR");
    return ok({
      approvalId: a.approvalId, status: "waiting_for_user", approvalUrl: ctx.approvalUrl(a.approvalId),
      verdict: a.verdictKind, expiry: new Date(Number(a.expiry) * 1000).toISOString(),
    });
  }
  if (body.status === "secret_blocked") return refuse("SECRET_FILTER");
  if ((body.status === "denied" || body.status === "clarify") && isObj(body.verdict) && typeof body.verdict.rule === "string") return refuse(body.verdict.rule);
  return refuse("ORCHESTRATOR_ERROR");
}

/** Semantic-layer answers share one envelope: { status: "ok", ... } or { status: "refused", code }. Only known codes pass. */
export function semanticRefusal(body: Record<string, any>): ToolOutcome | null {
  if (body.status === "ok") return null;
  if (body.status === "refused" && typeof body.code === "string" && KNOWN_CODES.has(body.code)) return refuse(body.code);
  return refuse("ORCHESTRATOR_ERROR");
}
/** The date range echoed back to the agent (validated shape). */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const cleanRange = (r: unknown) => (isObj(r) && typeof r.start === "string" && DAY_RE.test(r.start) && typeof r.end === "string" && DAY_RE.test(r.end) ? { start: r.start, end: r.end } : null);
