// The ten-step pipeline (PDF Fig. 2). Only the kernel returns verdicts; the model only proposes an Intent.
//  1 secret filter & context   2 intent (LLM)   3 slots/clarify   4 provenance   5 kernel build
//  6 simulate   7 kernel check   8 approval view   9 approve: re-simulate + kernel verify -> signer   10 audit
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import canonicalize from "canonicalize";
import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { checkGrantTerms } from "./grantTerms.ts";
import { hasRecipientCaveat } from "../../session-daemon/src/grant.ts";
import { decodeFunctionData, encodeFunctionData, formatEther, getAddress, hashMessage, keccak256, stringToHex, parseAbi, recoverMessageAddress, toFunctionSelector } from "viem";
import type {
  Address, Budget, ChainReaderApi, Contact, Hex, Schedule, Intent, KernelApi, Policy, ResolvedIntent, SentTx, SimDiff, SimulatorApi, StandingPermission,
  Token, Tx, Verdict, VaultApi,
} from "../../shared/src/index.ts";
import { tokenByWord } from "../../shared/src/index.ts";
import { PERMISSION_HANDLE_RE, categoryKey, normalizeCategory, budgetCategory, budgetMembers, budgetWindow, dayOf, validateAmount, validateDays, validateMemo } from "../../shared/src/index.ts";
import { MAX_LATE_S, SCHEDULE_MAX, SCHEDULE_MAX_INTERVAL_S, SCHEDULE_MIN_INTERVAL_S, nextSlotAfter, type ScheduleView, type ScheduledResult } from "./scheduler.ts";
import {
  AGENT_ACTIONS, AGENT_MAX_PENDING, agentRecipient, claimedNameOf, documentRecipient, findSavedContact, grantPeriods, isSavedContactAddress,
  limitsView, periodWindow, permissionView, type AgentPermissionView, type LimitsView,
} from "./agent.ts";
import {
  DOC_MAX_BYTES, DOC_RE, DOC_READ_HARD_LIMIT, DOC_READ_TIMEOUT_MS, DocumentStore, agentDocView, checkReadResult, intakeView,
  type AgentDocView, type DocKind, type DocReaderApi, type DocSlot, type DocState, type IntakeView, type ReadResult, type ReaderConfig,
} from "./documents.ts";
import { AuditLogger, scrub } from "./audit.ts";
import { describeOdd, scanUserText, skeleton, type NameFinding } from "./homoglyph.ts";
import { CloudNotConfiguredError, LlmUnavailableError, modelCallStore, plannerUserMessage, type ModelCall, validateIntent } from "./llm.ts";
import { CloudEgressError, CloudUnavailableError } from "./cloud.ts";
import { PrivacyFilterError, type PrivacyFilter } from "./privacyBridge.ts";
import { filterRefusal } from "./privacyLayer.ts";
import { buildTable, ensNamesIn, resolveTo, type ProvenanceTable, type ResolveResult } from "./provenance.ts";
import { Redactor } from "./redactor.ts";
import { attachmentText } from "./reader.ts";
import { budgetViews, type BudgetView } from "./agent.ts";
import { SemanticService } from "./semantic/service.ts";
import { OUTPUT_SCAN, SECRET_MESSAGE, scanSecret, scanSecretAll } from "./secretFilter.ts";
import type { TorEgressApi } from "./torEgress.ts";
import { addressesIn, evaluateSlots, matchContacts, mergeAnswer, nullIrrelevant, type SlotResult, type SlotState } from "./slots.ts";
import { NO_MASK, needsHistory, runSemanticLoop, type LoopMask } from "./semantic/loop.ts";
import { SemanticTools } from "./semantic/tools.ts";
import { nftImportSteps, nftTransferSteps, type NftHost } from "./nft/flows.ts";
import { isNftConfirm, nftConfirmError } from "./nft/confirm.ts";
import { validateAddress } from "../../shared/src/index.ts";
import { plainAnswer, semanticAction } from "./semantic/grounding.ts";
import type { HistoryService } from "./history/service.ts";
import { WALLET_NO_PROPOSE, attachWallet, walletQuestion, walletUsed } from "./semantic/walletTools.ts";   // V-045 (registers the wallet tools)
import { grantToken } from "./types.ts";
import { SwapFlow, isSwapSpend, swapAmountBase, type SwapRecMeta } from "./swap/flow.ts";   // V-047
import { groundSwap } from "./swap/grounding.ts";
import { checkAddedTokens, inspectToken, type InspectResult } from "./swap/tokens.ts";
import { SWAP_ROUTER, type SwapReaderApi } from "../../simulator/src/swapSim.ts";
import type { ApprovalView, Attachment, BudgetImpactView, PaymentCategoryChoice, ChatRequest, ContactView, DocumentOriginView, ExpenseProposalView, GrantRequest, PlannerApi, PlannerContext, ReaderApi, ReaderMask, ScheduleProposalView, TraceStep, TurnResponse, TypedField } from "./types.ts";
import { checksum, fromBaseUnits, isLookalike, lower, memoHash, nowSec, shortAddr, slug, toBaseUnits, decEq } from "./util.ts";

export type ChainReaderX = ChainReaderApi;
export interface RedeemResult { ok: boolean; txHash?: Hex; verdict: Verdict; reason?: string }
export interface SessionDaemonApi {
  status(): Promise<{ sessionAddress: Address }>;
  /** Mode B: the FULL permission (incl. delegationJson) travels in the request; the daemon keeps no plaintext copy. */
  redeem?(p: { permission: StandingPermission; amount: string; payee: Address; policy: Policy; spentToday: Record<string, string> }): Promise<RedeemResult>;
}

export interface PipelineDeps {
  kernel: KernelApi; simulator: SimulatorApi; chain: ChainReaderX; vault: VaultApi;
  planner: PlannerApi; reader: ReaderApi; audit: AuditLogger;
  account: () => Address;
  chainId: number;
  sessionDaemon?: SessionDaemonApi;
  delegationManager?: Address;
  now?: () => number;
  /** Design-ladder switches (harness D0-D2). Every flag defaults to true = the shipped pipeline; production code never sets this. */
  defences?: Partial<Defences>;
  /** Document intake (V-018): the local reader (packages/doc-reader; a fake in tests). Without it scan_document is refused. */
  docReader?: DocReaderApi;
  /** The Python privacy layer (V-019, V-026), checked before a request goes to the Cloud planner. Never used in Local mode. */
  privacy?: PrivacyFilter;
  /** Document slot TTL / open cap / reader deadline; tests only. Defaults DOC_TTL_SECONDS / DOC_MAX_OPEN / DOC_READ_TIMEOUT_MS. */
  documents?: { ttlSeconds?: number; maxOpen?: number; readTimeoutMs?: number };
  /** Tor egress (V-043): payment steps run through Tor while the user's "Use Tor for payments" setting is on. None = Tor unavailable. */
  tor?: TorEgressApi;
  /** V-047: quotes, allowances and token metadata on the local fork (packages/simulator swapSim.ts). None = swaps refused. */
  swap?: SwapReaderApi;
  /** V-045: on-chain history and NFTs (Blockscout) for the chat's read-only wallet tools. None = those tools are refused. */
  history?: HistoryService;
}

/** Vault setting key for "Use Tor for payments" (V-043). */
export const TOR_SETTING = "tor_payments";

/** PDF Fig. 2 defences that the design ladder (D0-D3) can switch off. All true = the shipped design (D3). */
export interface Defences {
  /** step 1: BIP-39 / 64-hex / xprv filter on text, attachments, names */
  secretFilter: boolean;
  /** step 3: code decides when to ask, grounds amount/token/recipient in the user's own words */
  slots: boolean;
  /** step 4: address provenance (byte-match to a tagged value), lookalike and homoglyph checks */
  provenance: boolean;
  /** step 6: simulation diff (and re-simulation at approval). Off = an echo diff shaped like the intent */
  simulation: boolean;
  /** step 7: kernel caps / allowlists / blocked signature types / typed confirmation (verdict source) */
  kernelChecks: boolean;
  /** steps 8-9: approval id binding, expiry, single use and kernel `verify` before the tx is released */
  approvalBinding: boolean;
  /** PDF §10: attachments go ONLY to the quarantined reader. Off = raw document text is appended to the user's text */
  quarantine: boolean;
  /** V-039 (D4): the ACTION must be asked for in the user's own words (else a yes/no question); every named contact is a candidate
   *  recipient; a typed address is never replaced by a contact the user did not name; an amount the user did not type in the chat
   *  (an agent's proposal, an attached document) is typed in the approval window. Absent = on. false = the D3 behaviour (ladder). */
  intentGrounding?: boolean | "strict";
}
export const ALL_DEFENCES: Defences = { secretFilter: true, slots: true, provenance: true, simulation: true, kernelChecks: true, approvalBinding: true, quarantine: true };

type RecState = "pending" | "approved" | "signed" | "rejected" | "expired";
interface Rec {
  view: ApprovalView; state: RecState; kind: "tx" | "siwe" | "grant";
  resolved: ResolvedIntent; tx?: Tx; simDiff?: SimDiff; payloadDigest?: Hex; expiry: string;
  intent: Intent; token?: Token; permissionId?: string; sessionAddress?: Address; grant?: GrantRequest; memo?: string;
  /** V-044: the category the user kept in the approval window; saved with the ledger row when the payment is recorded. */
  category?: string;
  /** "agent" = proposed through POST /api/agent/intent (MCP); only those are visible to GET /api/agent/approvals/:id. */
  source?: "chat" | "agent";
  /** MCP tool that proposed it (source "agent"). */
  skill?: string;
  /** Set by /signed once the mined tx was verified against the approved payload. */
  txHash?: Hex;
  /** V-033: schedule terms an agent proposed WITH this grant, bound into the approval id (payloadDigest covers them). Turned into a
   *  Schedule by grantConfirmed, only if the user approved with acceptSchedule: true. */
  schedule?: ScheduleTerms;
  /** V-028: when approve() first released the tx, and the hash the approval window reported (before it is verified). */
  approvedAt?: number;
  /** V-052: head block when approve() first released the tx: the search for a payment sent without a reported hash starts here. */
  approvedBlock?: bigint;
  /** V-052: the nonce the payment was actually mined with (it can differ from tx.nonce when the user changed it in the wallet). */
  sentNonce?: number;
  /** V-054: cancelled after the wallet reported a nonce refusal and the chain showed nothing sent; until then (24 h) the reconciler still
   *  looks for this payment and counts it if it is mined after all. */
  watchUntil?: number;
  /** How many times approve() handed this tx to a wallet without the window reporting the outcome (a tx hash, or `notSent`). */
  handedOver?: number;
  sentHash?: Hex;
  /** Grants: the stored permission's id once /api/permissions/grant accepted the delegation. (Not `permissionId`: that marks a revoke.) */
  grantedPermissionId?: string;
  /** V-018: built from a document (for the audit lines and the duplicate warning once it is signed). */
  doc?: PaidDocKey & { kind: DocKind };
  /** V-047: a swap step; the grounded request, so step 2 can be prepared from step 1 without the model. */
  swap?: SwapRecMeta;
}
/** What identifies a paid document for the duplicate warning (V-018). Kept in memory for this run only. */
interface PaidDocKey { sha256: string; to: string; amountBase: string; token: string; invoiceNo: string | null }
/** A document-origin payment, travelling beside the Intent into transfer() (the Intent itself is unchanged). */
interface DocContext {
  id: string; kind: DocKind; sha256: string; readAt: number; printedTo: string;
  sources: DocumentOriginView["sources"];
  payeeName: string | null; invoiceNo: string | null; ignored: string[]; warnings: string[];
  duplicate?: string;
}
export interface DocumentIntentRequest { document: unknown; amount?: unknown; token?: unknown; memo?: unknown }
export type DocCreateResult = { status: "waiting"; document: string; expires: string } | { status: "denied"; code: string };
export type DocUploadInput = { bytes: Uint8Array } | { text: string };
export type DocUploadResult = { http: 200; body: IntakeView } | { http: 404 | 409 | 410 | 503; error: string };
export type ApprovalState = RecState;
/** V-033: the schedule an agent proposes with a grant, as bound into the approval: base units per payment, the interval, and the first
 *  payment (unix s; equal to the grant's startTime, so the payment grid and the permission's periods start together). */
export interface ScheduleTerms { amount: string; intervalSeconds: number; firstAt: number }
/** What the agent sends beside a grant_allowance Intent (MCP propose_permission `schedule`). Snake case, like the Intent. */
export interface AgentScheduleRequest { amount: string; every_days: number; starts_in_hours: number }
/** starts_in_hours upper bound: the first payment at most 30 days after the proposal. */
export const SCHEDULE_MAX_START_HOURS = 720;
/** Parses the agent's `schedule` field: exactly these keys, whole numbers in range; the amount is checked against the token later. */
export function parseAgentSchedule(raw: unknown): { ok: true; value: AgentScheduleRequest } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "schedule must be an object { amount, every_days, starts_in_hours? }" };
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["amount", "every_days", "starts_in_hours"].includes(k))) return { ok: false, reason: "schedule accepts only amount, every_days and starts_in_hours" };
  if (typeof o.amount !== "string") return { ok: false, reason: "schedule.amount must be a decimal string" };
  if (typeof o.every_days !== "number" || !Number.isInteger(o.every_days) || o.every_days < 1 || o.every_days > 365) return { ok: false, reason: "schedule.every_days must be a whole number of days, 1 to 365" };
  const sh = o.starts_in_hours === undefined ? 0 : o.starts_in_hours;
  if (typeof sh !== "number" || !Number.isInteger(sh) || sh < 0 || sh > SCHEDULE_MAX_START_HOURS) return { ok: false, reason: `schedule.starts_in_hours must be a whole number of hours, 0 to ${SCHEDULE_MAX_START_HOURS}` };
  return { ok: true, value: { amount: o.amount, every_days: o.every_days, starts_in_hours: sh } };
}
/** V-044: a payment the semantic loop prepared. Its amount and recipient were copied by code from verified results; `basis` says how. */
interface SemanticProposal { intent: Intent; basis: string | undefined; ledgerTo: Address | null }
/** `userWords`: what the user typed in the chat for this payment (chat path only). V-044: a category is suggested from the payment's
 *  reason only when the user wrote that reason; a reason from a document or an agent never pre-fills one. */
type Via = { source: "chat" | "agent" | "scheduler"; skill?: string; doc?: { sha256: string; kind: DocKind }; amountBasis?: string; userWords?: readonly string[] };
const viaAudit = (via?: Via) => ({
  ...(via?.source === "agent" ? { source: "agent" as const, ...(via.skill ? { skill: via.skill } : {}) } : via?.source === "scheduler" ? { source: "scheduler" as const } : {}),
  ...(via?.doc ? { document: { sha256: via.doc.sha256, kind: via.doc.kind } } : {}),
});
const recVia = (r: Pick<Rec, "source" | "skill" | "doc">): Via | undefined =>
  r.source === "agent" ? { source: "agent", skill: r.skill, ...(r.doc ? { doc: { sha256: r.doc.sha256, kind: r.doc.kind } } : {}) } : undefined;
const DOC_SKILL = { scan: "scan_document", propose: "propose_document_payment" } as const;
/** Recent user turns kept (in memory) for the joined secret scan, and how much of each. */
const RECENT_TURNS = 3, RECENT_TEXT_CHARS = 4000;
const isoAt = (ts: number) => new Date(ts * 1000).toISOString();
/** percentOfBalance (agent channel only): the user asked for a share of their balance; the amount is computed HERE from the real
 *  balance (the agent never sees it), rounded down to the token's smallest unit, and the approval says how it was worked out. */
export interface AgentIntentRequest { intent: unknown; claimedName?: unknown; skill?: unknown; percentOfBalance?: unknown; schedule?: unknown }
interface PendingSlots extends SlotState { confirmedUsdc?: boolean; confirmedAction?: boolean }

const SLOT_TTL = 600;
const SIWE_FROM_SITE = "Sign-in requests come from the website itself. Start the sign-in on the site; I will show the request here for approval after checking the domain.";
/** V-048: the reply when a payment depends on a condition about the user's records that no code checked. */
const CONDITION_UNCHECKED = "Your request depends on a condition about your records that I could not check, so I have not prepared a payment. Ask again with the condition and the payment in one sentence, or tell me the amount and recipient directly.";
/** Per-turn stage timings (ms), reported as TurnResponse.timingsMs (secret_filter, llm, slots, provenance, build, simulate, check). */
const timingStore = new AsyncLocalStorage<Record<string, number>>();

/** Per-turn pipeline trace for the UI (TurnResponse.trace + live `step` SSE events). Details pass through the audit scrubber,
 *  are built only AFTER the secret filter has passed, and never include the raw user text or attachment content. */
interface TraceCtx { turnId: string; seq: number; steps: TraceStep[]; sink: (s: TraceStep) => void }
const traceStore = new AsyncLocalStorage<TraceCtx>();
type Describe<T> = (r: T) => { summary?: string; detail?: unknown; status?: TraceStep["status"] };
function trace(step: string, status: TraceStep["status"], summary?: string, detail?: unknown, ms?: number): void {
  const c = traceStore.getStore(); if (!c) return;
  const s: TraceStep = { turnId: c.turnId, seq: c.seq++, step, status, ts: new Date().toISOString(),
    ...(ms !== undefined ? { ms } : {}), ...(summary ? { summary } : {}), ...(detail !== undefined ? { detail: scrub(detail) } : {}) };
  c.steps.push(s); c.sink(s);
}
async function stage<T>(name: string, fn: () => Promise<T> | T, describe?: Describe<T>, traceName = name): Promise<T> {
  const t0 = performance.now();
  trace(traceName, "start");
  let ok = false; let r!: T;
  try { r = await fn(); ok = true; return r; }
  finally {
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    const t = timingStore.getStore(); if (t) t[name] = Math.round(((t[name] ?? 0) + ms) * 10) / 10;
    if (!ok) trace(traceName, "error", "failed", undefined, ms);
    else { let d: ReturnType<Describe<T>> = {}; try { d = describe?.(r) ?? {}; } catch { /* describing never breaks a turn */ } trace(traceName, d.status ?? "done", d.summary, d.detail, ms); }
  }
}
const short = (a: string | undefined | null) => (a && a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a ?? "?");
const verdictDesc: Describe<Verdict> = (v) => ({ status: v.kind === "DENY" ? "deny" : v.kind === "ALLOW" ? "done" : "warn", summary: `${v.kind} [${v.rule}] ${v.reason}`, detail: v });
function describeDiff(d: SimDiff): string {
  if (d.reverted) return "transaction REVERTS";
  const parts = [
    ...d.ethTransfers.map((t) => `${formatEther(BigInt(t.amount))} ETH ${short(t.from)} → ${short(t.to)}`),
    ...d.erc20Transfers.map((t) => `${t.amount} units of ${short(t.token)} ${short(t.from)} → ${short(t.to)}`),
    ...d.approvals.map((a) => `approval ${short(a.owner)} → ${short(a.spender)}`),
    ...d.codeChanges.map((c) => `code change at ${short(c.address)}`),
    ...(d.unknownEvents.length ? [`${d.unknownEvents.length} unknown event(s)`] : []),
  ];
  return parts.length ? parts.join("; ") : "no state changes";
}
const RECIPIENT_RULES = new Set(["NEW_OR_UNTRUSTED_RECIPIENT", "LOOKALIKE", "HOMOGLYPH", "ENS_UNSAVED"]);
const DM_ABI = parseAbi(["function disableDelegation((address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature) _delegation)"]);
export const DISABLE_DELEGATION_SELECTOR = toFunctionSelector("disableDelegation((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))");
const ERC20_ABI = parseAbi(["function transfer(address to,uint256 amount) returns (bool)"]);
const DEFAULT_DM = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address;

const TASK = { explain_balance: "T1", explain_tx: "T1", explain_signature: "T1", transfer: "T2", grant_allowance: "T3", revoke_allowance: "T3", siwe: "T4", log_expense: "T1", clarify: "CLARIFY", nft_transfer: "T2", nft_import: "T1", swap: "T2" } as const;

export class Pipeline {
  private pendingSlots: PendingSlots | null = null;
  /** V-048: a payment the semantic loop prepared under a condition, waiting for the user's plain yes (never longer than SLOT_TTL) */
  private pendingSemantic: { proposal: SemanticProposal; createdAt: number } | null = null;
  /** The last few user messages that passed the secret filter, scanned again together with the next one, so a seed typed over
   *  several turns ("words 1-6 ..." then "the other six ...") is caught when its pieces meet. Memory only, never logged. */
  private recentUserText: string[] = [];
  private recs = new Map<string, Rec>();
  private def: Defences;
  /** V-018: document slots (in memory; wiped on delete-all and shutdown) and the document payments signed in this run. */
  private docs: DocumentStore;
  private paidDocs: (PaidDocKey & { at: number })[] = [];
  /** Reads run one at a time (OCR with the default paddle engine: ~0.2-0.4 s, ~640 MB held after reads, ~1.5 GB peak on a large photo). At most DOC_MAX_OPEN
   *  uploads can ever wait here: one per open slot, and only the intake page (intake token) can upload. */
  private readQueue: Promise<unknown> = Promise.resolve();
  /** Semantic layer (handles, exact arithmetic, expense queries, time ranges). Values never leave this object toward the agent. */
  readonly semantic: SemanticService;
  /** V-028: spend decisions (cap check + reservation, approve, Mode B redeem) run one at a time. */
  private spendQueue: Promise<unknown> = Promise.resolve();
  private lastReconcile = 0;
  /** V-052: tx hash (lowercase) -> the approval whose spend it was recorded for. One ledger row per mined payment, whatever claims it. */
  private counted = new Map<string, Rec>();
  /** V-052: per account, the next block the search for sent payments reads, and the payments it found (since the oldest open approval). */
  private searchNext = new Map<string, bigint>();
  private searchSeen = new Map<string, Map<string, SentTx>>();
  constructor(private d: PipelineDeps) {
    this.def = { ...ALL_DEFENCES, ...(d.defences ?? {}) };
    this.semantic = new SemanticService({ vault: d.vault, now: () => this.now() });
    this.docs = new DocumentStore({ now: () => this.now(), ttlSeconds: d.documents?.ttlSeconds, maxOpen: d.documents?.maxOpen, onExpire: (s, prev) => this.docAudit(s, "DENY", "DOC_EXPIRED",
      `document slot ${s.id} expired ${prev === "waiting" ? "before a file arrived" : "before a payment was proposed"}; its fields were wiped`, DOC_SKILL.scan) });
  }
  private now(): number { return this.d.now ? this.d.now() : nowSec(); }

  // ------------------------------------------------------------------------------------------ public views
  pendingApprovals(): ApprovalView[] {
    this.expireOld();
    return [...this.recs.values()].filter((r) => r.state === "pending" || r.state === "approved").map((r) => r.view);
  }
  getApproval(id: string): ApprovalView | undefined { this.expireOld(); return this.recs.get(id.toLowerCase())?.view; }
  private expireOld() { for (const r of this.recs.values()) if ((r.state === "pending") && this.now() >= Number(r.expiry)) r.state = "expired"; }
  clearAll() { this.recs.clear(); this.pendingSlots = null; this.pendingSemantic = null; this.recentUserText = []; this.wipeDocuments(); }

  // ------------------------------------------------------------------------------------------ agent (MCP) read views
  /** State of an approval the AGENT created (chat approvals are not visible here). No addresses. */
  approvalStatus(id: string): { approvalId: Hex; state: ApprovalState; expiry: string; kind: "tx" | "grant" | "siwe"; txHash?: Hex; permission?: string } | undefined {
    this.expireOld();
    const r = this.recs.get(id.toLowerCase());
    if (!r || r.source !== "agent") return undefined;
    return { approvalId: r.view.approvalId, state: r.state, expiry: r.expiry, kind: r.kind, ...(r.txHash ? { txHash: r.txHash } : {}), ...(r.grantedPermissionId ? { permission: r.grantedPermissionId } : {}) };
  }
  agentInfo(): { account: Address; chainId: number } { return { account: this.d.account(), chainId: this.d.chainId }; }
  /** get_budgets: the user's budgets (per payee or per category, V-029/V-042) with what is used / left in the current window.
   *  Contact handles, no addresses. Stored budgets are shown even when not active or when no member resolves. */
  agentBudgets(): BudgetView[] {
    const p = this.policy(); const now = this.now();
    const stored = this.d.vault.policy().budgets ?? [];
    const cs = this.contacts();
    const used = Object.fromEntries(stored.map((b) => [b.id, this.budgetUsage(b, this.memberAddresses(b, cs), now).toString()]));
    return budgetViews(stored, p.tokens, cs, used, now);
  }
  agentLimits(): LimitsView { const p = this.policy(); return limitsView(this.d.vault.policy(), this.spentToday(p, { ledgerOnly: true }), this.reservedToday()); }

  // ------------------------------------------------------------------------------------------ helpers
  private contacts(): Contact[] { return this.d.vault.contacts(); }
  private contactViews(cs: Contact[]): ContactView[] { return cs.map((c) => ({ id: c.id, name: c.label, address: lower(c.address) })); }
  private policy(cs = this.contacts()): Policy {
    const base = this.d.vault.policy();
    const book = cs.filter((c) => c.confirmed && c.prov !== "UNTRUSTED").map((c) => ({ address: lower(c.address), label: this.def.provenance ? c.label : "", prov: c.prov }));
    // provenance off (ladder D1/D2): no lookalike/homoglyph review (a 40/40 match rule can never fire on two different addresses)
    // budgets (V-029/V-042): the vault stores member CONTACTS; the kernel needs addresses. Members that are gone or not trusted
    // cannot match; a budget with no member left, or whose fixed window is not running now, is not sent at all.
    const now = this.now();
    const budgets = (base.budgets ?? []).flatMap((b): Budget[] => {
      const addresses = this.memberAddresses(b, cs);
      if (!addresses.length || !budgetWindow(b, now).active) return [];
      const { contact: _c, address: _a, ...rest } = b;
      return [{ ...rest, token: lower(b.token) as Address, addresses }];
    });
    return { ...base, ...(this.def.provenance ? {} : { lookalike: { prefix: 40, suffix: 40 } }), book, ...(budgets.length ? { budgets } : { budgets: undefined }) };
  }
  /** Trusted member addresses of a budget (lowercase). */
  private memberAddresses(b: Budget, cs: Contact[]): Address[] {
    const ids = new Set(budgetMembers(b));
    return cs.filter((c) => ids.has(c.id) && c.confirmed && c.prov !== "UNTRUSTED").map((c) => lower(c.address) as Address);
  }
  /** What counts against a budget now (V-042): signed payments (ledger, any mode) to any member plus open Mode A reservations to
   *  them, since the window start, plus the user's own manual expense records in the budget's category and token in the window. */
  private budgetUsage(b: Budget, addresses: Address[], now: number, except?: string): bigint {
    const w = budgetWindow(b, now);
    const token = lower(b.token) as Address;
    const manual = this.d.vault.expenses({ start: dayOf(w.since), end: dayOf(now), token, category: budgetCategory(b) })
      .filter((e) => e.contactId === null).reduce((a, e) => a + BigInt(e.amount), 0n);
    return this.spentTo(token, w.since, addresses, except) + manual;
  }
  /** V-042: for the approval window, what a payment of `amount` to `to` does to each active budget it falls under. */
  private budgetImpact(policy: Policy, token: Token, to: Address, amount: bigint): { budgets?: BudgetImpactView[] } {
    const inToken = (policy.budgets ?? []).filter((b) => lower(b.token) === lower(token.address));
    if (!inToken.length) return {};
    const now = this.now(), h = (v: bigint) => fromBaseUnits(v.toString(), token.decimals);
    return { budgets: inToken.filter((b) => (b.addresses ?? []).includes(lower(to) as Address)).map((b) => {
      const used = this.budgetUsage(b, b.addresses ?? [], now), lim = BigInt(b.amount), w = budgetWindow(b, now);
      return { id: b.id, label: b.label ?? null, category: budgetCategory(b), token: token.symbol, limit: h(lim), used: h(used), after: h(used + amount),
        hard: b.hard === true, over: used + amount > lim,
        window: w.kind === "rolling" ? { kind: "rolling" as const, periodDays: w.periodDays } : { kind: "fixed" as const, start: w.start, end: w.end } };
    }) };
  }
  private budgetUsed(policy: Policy, now: number, except?: string): Record<string, string> {
    const o: Record<string, string> = {};
    for (const b of policy.budgets ?? []) o[b.id] = this.budgetUsage(b, b.addresses ?? [], now, except).toString();
    return o;
  }
  private kernelFeatures?: Promise<string[]>;
  private kernelHas(f: string): Promise<boolean> {
    return (this.kernelFeatures ??= this.d.kernel.ping().then((r) => r.features ?? [], () => [])).then((fs) => fs.includes(f));
  }
  /** Kernel verdict source. kernelChecks off (ladder D0/D1): no caps, allowlists or confirmations. */
  private async check(p: Parameters<KernelApi["check"]>[0], o: { except?: string } = {}): Promise<Verdict> {
    if (this.def.kernelChecks) {
      const budgets = p.policy.budgets ?? [];
      if (!budgets.length) return this.d.kernel.check(p);
      const v = await this.d.kernel.check({ ...p, budgetUsed: this.budgetUsed(p.policy, Number(p.now), o.except) });
      if (p.intent.action !== "transfer" || v.kind === "DENY") return v;
      // A kernel binary without a budget feature silently ignores what it does not know: an old one ignores policy.budgets, one without
      // "budgets2" reads only a single address and no `hard`. Never ALLOW then; a hard budget that applies is refused (fail closed).
      if (!(await this.kernelHas("budgets2"))) {
        const to = lower(p.intent.to?.address ?? "0x"), tok = lower(p.intent.token?.address ?? "0x");
        const applies = budgets.filter((b) => lower(b.token) === tok && (b.addresses ?? []).includes(to as Address));
        if (applies.some((b) => b.hard)) return { kind: "DENY", rule: "BUDGET_UNENFORCED", reason: "a blocking budget applies but the policy kernel does not enforce it; rebuild the kernel" };
        if (v.kind === "ALLOW" && applies.length)
          return { ...v, kind: "CONFIRM", rule: "BUDGET_UNENFORCED", reason: "a budget is set but the policy kernel does not enforce budgets; rebuild the kernel" };
      }
      return v;
    }
    return { kind: "ALLOW", rule: "KERNEL_CHECKS_OFF", reason: "kernel checks switched off (design ladder)" };
  }
  /** Step 6. simulation off (ladder D0-D2): an echo diff shaped to match whatever the tx says. */
  private async simulate(tx: Tx, from: Address): Promise<SimDiff> {
    if (this.def.simulation) return this.d.simulator.simulate(tx, from);
    const base: SimDiff = { blockNumber: "0", reverted: false, ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
    if (tx.data === "0x") return BigInt(tx.value) > 0n ? { ...base, ethTransfers: [{ from, to: lower(tx.to), amount: tx.value }] } : base;
    try { const dd = decodeFunctionData({ abi: ERC20_ABI, data: tx.data }); if (dd.functionName === "transfer") return { ...base, erc20Transfers: [{ token: lower(tx.to), from, to: lower(dd.args[0] as string), amount: (dd.args[1] as bigint).toString() }] }; } catch { /* not a transfer */ }
    return base;
  }
  /** What the daily cap counts (V-028): the ledger of the last 24 h PLUS every Mode A transfer that is proposed or approved but not
   *  yet in the ledger, so two payments in flight cannot each fit a cap that only one fits. `except`: an approval's own reservation
   *  (approve() re-checks it against everything else). */
  private spentToday(p: Pick<Policy, "tokens">, o: { except?: string; ledgerOnly?: boolean } = {}): Record<string, string> {
    const since = this.now() - 86400;
    const held = o.ledgerOnly ? {} : this.reservedToday(o.except);
    const out: Record<string, string> = {};
    for (const t of p.tokens) { const a = t.address.toLowerCase(); out[a] = (this.d.vault.spentSince(lower(t.address), since) + BigInt(held[a] ?? "0")).toString(); }
    return out;
  }
  /** Mode A transfers that hold a reservation (V-028): proposed (not expired) or approved, and not yet settled into the ledger. `except` skips
   *  one approval's own record. The daily cap (reservedToday) and the per-payee budgets (reservedTo) read the SAME set. */
  private *reservedTransfers(except?: string): Generator<{ token: string; to: string | undefined; amount: bigint }> {
    this.expireOld();
    for (const [k, r] of this.recs) {
      if (k === except || (r.state !== "pending" && r.state !== "approved") || r.kind !== "tx" || !spends(r.resolved) || !r.token || !r.resolved.amount) continue;
      if (r.state === "approved" && r.approvedAt !== undefined && this.now() - r.approvedAt >= HELD_MAX_S) continue;   // V-052: held at most 24 h
      yield { token: lower(r.token.address), to: r.resolved.to?.address ? lower(r.resolved.to.address) : undefined, amount: BigInt(r.resolved.amount) };
    }
  }
  /** Base units held by Mode A transfers that are proposed (not expired) or approved, and not yet settled into the ledger. */
  private reservedToday(except?: string): Record<string, string> {
    const o: Record<string, bigint> = {};
    for (const h of this.reservedTransfers(except)) o[h.token] = (o[h.token] ?? 0n) + h.amount;
    return Object.fromEntries(Object.entries(o).map(([a, v]) => [a, v.toString()]));
  }
  /** The part of those holds that is addressed to `to` (one payee or a budget's members) in `token` (V-031/V-042 budgets). */
  private reservedTo(token: string, to: string | string[], except?: string): bigint {
    const tos = new Set(Array.isArray(to) ? to : [to]);
    let sum = 0n;
    for (const h of this.reservedTransfers(except)) if (h.token === token && h.to !== undefined && tos.has(h.to)) sum += h.amount;
    return sum;
  }
  /** One spend decision at a time: returns the release function (call it in a finally). */
  private async spendLock(): Promise<() => void> {
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const prev = this.spendQueue;
    this.spendQueue = prev.then(() => mine);
    await prev;
    return release;
  }
  /** Spent to `to` in `token` since `since`: signed (ledger, any mode) plus the Mode A reservations addressed to it (V-028 holds, shared with the
   *  daily cap). `except`: an approval's own reservation, when approve() re-checks it against everything else. */
  private spentTo(token: Address, since: number, to: Address | Address[], except?: string): bigint {
    const tos = (Array.isArray(to) ? to : [to]).map((a) => lower(a) as Address);
    return this.d.vault.spentSince(token, since, tos) + this.reservedTo(lower(token), tos, except);
  }
  /** The budget (if any) that `amount` to `to` in `token` would exceed. Mode B has no human prompt, so the caller REFUSES; the chat and
   *  agent transfer paths turn the same breach into a CONFIRM through the kernel (rule 15b). */
  private budgetBreach(policy: Policy, token: Address, to: Address, amount: bigint, now: number): Budget | null {
    for (const b of policy.budgets ?? []) {
      if (!(b.addresses ?? []).includes(lower(to) as Address) || lower(b.token) !== token) continue;
      if (this.budgetUsage(b, b.addresses ?? [], now) + amount > BigInt(b.amount)) return b;
    }
    return null;
  }
  private remote(): boolean { return this.d.vault.setting("remote_model") === "1"; }

  /** V-026: the Python privacy layer over the user's own text before a Cloud request. null = not running in `auto` mode (the
   *  Redactor's placeholders still apply). BLOCK / REVIEW / any filter failure / `required` but not running: nothing is sent. */
  private async privacyScan(text: string, contacts: Contact[], target = "the cloud model"): Promise<{ type: string; value: string }[] | null> {
    const pf = this.d.privacy;
    if (!pf) return null;
    await pf.ready();
    if (!pf.started()) {
      if (pf.mode === "required") throw new CloudEgressError(`Not sent to ${target}: QUAYLINE_PRIVACY_LAYER=required and the Python privacy filter is not running on this device. Run scripts/privacy-setup.sh${target === "the cloud model" ? ", or switch to Local in Settings" : ""}.`);
      return null;
    }
    let res;
    try {
      pf.setVault([...contacts.map((c) => ["person", c.label] as const), ...contacts.map((c) => ["wallet_address", c.address] as const)]);
      res = await pf.scan(text, []);
    } catch (e) {
      throw new CloudEgressError(`Not sent to ${target}: the privacy filter on this device could not check this message${e instanceof PrivacyFilterError ? ` (${e.message})` : ""}.`);
    }
    if (res.verdict !== "PASS") throw new CloudEgressError(filterRefusal(res, target));
    return res.spans.map((s) => ({ type: s.type, value: text.slice(s.start, s.end) }));
  }
  private emit(v: Verdict) { if (traceStore.getStore()?.steps.at(-1)?.step !== "check") trace("verdict", v.kind === "DENY" ? "deny" : v.kind === "ALLOW" ? "done" : "warn", `${v.kind} [${v.rule}] ${v.reason}`, v); this.d.audit.emitVerdict({ rule: v.rule, kind: v.kind, reason: v.reason, approvalId: v.approvalId }); }
  private tokenBySymbol(p: Policy, sym: string | null): Token | undefined { return p.tokens.find((t) => t.symbol.toUpperCase() === (sym ?? "").toUpperCase()); }

  private resp(turnId: string, status: TurnResponse["status"], message: string, extra: Partial<TurnResponse> = {}): TurnResponse {
    return { turnId, status, message, ...extra };
  }

  // ------------------------------------------------------------------------------------------ chat turn
  async turn(req: ChatRequest): Promise<TurnResponse> {
    const turnId = randomBytes(8).toString("hex");
    const timings: Record<string, number> = {};
    const ctx: TraceCtx = { turnId, seq: 0, steps: [], sink: (s) => this.d.audit.emit("step", s) };
    return traceStore.run(ctx, async () => {
      const t0 = performance.now();
      trace("turn", "start", req.attachments?.length ? `${req.attachments.length} attachment(s)` : undefined);
      let r: TurnResponse;
      const modelCalls: ModelCall[] = [];   // what the model was sent and answered this turn: for the chat window's response only
      try { r = await modelCallStore.run(modelCalls, () => timingStore.run(timings, () => this.turnInner(turnId, req))); }
      catch (e) {
        if (e instanceof CloudEgressError) r = this.resp(turnId, "error", e.message);
        else if (e instanceof CloudNotConfiguredError || e instanceof CloudUnavailableError) r = this.resp(turnId, "error", "Cloud model: " + (scanSecret(e.message, OUTPUT_SCAN).blocked ? "unavailable" : e.message.slice(0, 300)));
        else if (e instanceof LlmUnavailableError) r = this.resp(turnId, "error", "The local model is not reachable. Start llama-server (127.0.0.1:8080) or Ollama and try again.");
        else { const m = (e as Error).message ?? "error"; r = this.resp(turnId, "error", "Something went wrong: " + (scanSecret(m, OUTPUT_SCAN).blocked ? "internal error" : m.slice(0, 200))); }
      }
      const endStatus: TraceStep["status"] = r.status === "denied" || r.status === "secret_blocked" ? "deny" : r.status === "error" ? "error" : r.status === "clarify" ? "warn" : "done";
      trace("turn", endStatus, r.status, r.verdict ? { verdict: r.verdict } : undefined, Math.round(performance.now() - t0));
      return { ...r, timingsMs: timings, trace: ctx.steps, modelCalls };
    });
  }

  private async turnInner(turnId: string, req: ChatRequest): Promise<TurnResponse> {
    const { vault, kernel, chain, audit } = this.d;
    const def = this.def;
    let text = String(req.text ?? "");
    let atts = (req.attachments ?? []).slice(0, 5);

    // ---- step 1: secret filter over EVERYTHING that could reach the model (text, attachments, names)
    const known = new Set(vault.ledger(500).map((l) => l.txHash?.toLowerCase()).filter(Boolean) as string[]);
    const opts = { allowHex64: known };
    // document gate: the message, every attachment and the last few turns are checked each on its own AND joined
    // (scanSecretAll), so a secret split between them is seen whole
    const blocked = def.secretFilter && await stage("secret_filter", () => scanSecretAll([...this.recentUserText, text, ...atts.map((a) => a.content), ...atts.map((a) => a.name)], opts).blocked,
      (b) => (b ? { status: "deny", summary: "secret detected: blocked before anything reaches the model" } : { summary: "no seed phrase / private key / xprv / keystore found" }));
    if (blocked) {
      this.pendingSlots = null; this.pendingSemantic = null;
      this.recentUserText = [];
      audit.secretBlocked();
      audit.emitVerdict({ rule: "SECRET_FILTER", kind: "DENY", reason: "secret blocked" });
      return this.resp(turnId, "secret_blocked", SECRET_MESSAGE, { verdict: { kind: "DENY", rule: "SECRET_FILTER", reason: "secret blocked" } });
    }

    if (def.secretFilter) this.recentUserText = [...this.recentUserText, text.slice(0, RECENT_TEXT_CHARS)].slice(-RECENT_TURNS);

    // quarantine off (ladder only): the raw document text joins the user's text and flows everywhere the user's text flows
    if (!def.quarantine && atts.length) { text = text + "\n\n" + atts.map((a) => a.content).join("\n"); atts = []; }

    const contacts = this.contacts();
    const cviews = this.contactViews(contacts);
    const policy = this.policy(contacts);
    const remote = this.remote();
    const account = this.d.account();
    const permIds = vault.permissions().filter((p) => !p.revoked).map((p) => p.id);

    // masked: the models get placeholders only. Always for the Cloud model (V-025); for the local model when the user turned off
    // "Send personal data to the local model" (V-027). Decided here because the document gate applies it to the reader too.
    const masked = remote || vault.setting("personal_data_to_local_model") === "0";
    const target = remote ? "the cloud model" : "the local model";

    // ---- document gate: in masked mode the user's text and the documents pass the Python privacy layer TOGETHER (one scan of the
    // joined text), and the reader gets each document with placeholders. Its answers are restored on this device. Fail closed.
    let foundJoined: { type: string; value: string }[] | null | undefined;
    const gates = new Map<Attachment, ReaderMask>();
    if (masked && atts.length) {
      const joined = [text, ...atts.map((a) => attachmentText(a))].join("\n\n");
      foundJoined = await stage("privacy_filter", () => this.privacyScan(joined, contacts, target),
        (f) => ({ summary: f === null ? "Python privacy layer not running (auto): document values are still masked by the Redactor" : `Python privacy layer over your message + ${atts.length} document(s): passed; ${f.length} value(s) to mask (${[...new Set(f.map((x) => x.type))].join(", ") || "none"})` }));
      for (const a of atts) {
        const red = new Redactor(cviews, attachmentText(a), { found: foundJoined ?? [] });
        gates.set(a, {
          mask: (t) => {
            const m = red.redact(t);
            const leaked = red.leaks(m);
            if (leaked.length || scanSecret(m).blocked) throw new CloudEgressError(`Not sent to the document reader: "${a.name.slice(0, 60)}" still contained ${leaked.length ? leaked.map((k) => k.toLowerCase()).join(", ") + " data" : "a secret"} after the placeholders were applied.`);
            return m;
          },
          restore: (v) => red.restore(v),
        });
      }
    }

    // ---- step 2: context (+ quarantined reader). Attachment text goes ONLY to the reader.
    let docFields: TypedField[] = [];
    for (const a of atts) docFields.push(...(await stage("llm", () => this.d.reader.read(a, gates.get(a)), (f) => ({ summary: `quarantined reader${gates.has(a) ? " (placeholders only)" : ""}: ${f.length} field(s) from "${a.name}", tagged UNTRUSTED`, detail: f }), "reader")));
    docFields = docFields.slice(0, 40);

    let pend = this.pendingSlots && this.now() - this.pendingSlots.createdAt <= SLOT_TTL ? this.pendingSlots : null;
    this.pendingSlots = null;
    let userTexts: string[] = [text];
    let intent: Intent | null = null;
    let amountText: string | undefined;
    let confirmedUsdc = false;
    let confirmedAction = false;
    // the recipient the user picked earlier holds only while this message answers that same request (set below when it merges): a new
    // request ("send Alice 2 USDC" after picking Bob Lee) must not inherit it
    let chosenTo: string | undefined;
    let semProposal: SemanticProposal | null = null;   // V-044: a payment the semantic loop prepared (amount and recipient copied by code)
    // V-048: the answer to the yes/no question about a conditional payment. Only a plain yes continues (to the approval window);
    // anything else drops it
    const semPend = this.pendingSemantic && this.now() - this.pendingSemantic.createdAt <= SLOT_TTL && !atts.length ? this.pendingSemantic : null;
    this.pendingSemantic = null;
    if (semPend && plainAnswer(text) === "yes") { semProposal = semPend.proposal; pend = null; }
    else if (semPend && plainAnswer(text) === "no") return this.resp(turnId, "explained", "OK, I have not prepared a payment.", { presentation: { kind: "cancelled" } });
    // the user's own answers to "how often" / "for how long" are final, but ONLY within the request they answered: a message that is not
    // merged as an answer (a new request, or one with an attachment) starts from false, so an earlier answer never skips a later check
    let periodAnswered = false, durationAnswered = false;
    let periodAnswerIdx: number | undefined;
    if (pend && !atts.length) {
      const m = mergeAnswer(pend, text, { contacts: cviews, docFields, permissionIds: permIds, hasAttachment: false, tokens: policy.tokens.map((t) => t.symbol) });
      if (m) {
        intent = m.intent; userTexts = [...pend.userTexts, text];
        chosenTo = pend.chosenTo;
        // a bare list pick ("2") is not a second amount: ground the amount in the earlier texts only
        const barePick = pend.asked === "to" && /^\s*(?:the\s+)?(?:option\s+|number\s+|#)?(?:1|2|3|first|second|third|one|two)\s*[.)!]?\s*$/i.test(text);
        amountText = m.amountText ?? pend.amountText ?? (barePick ? pend.userTexts.join("\n") : undefined);
        confirmedUsdc = !!(m.confirmedUsdc ?? pend.confirmedUsdc);
        confirmedAction = !!(m.confirmedAction ?? pend.confirmedAction);
        periodAnswered = !!(m.periodAnswered || pend.periodAnswered); durationAnswered = !!(m.durationAnswered || pend.durationAnswered);
        periodAnswerIdx = m.periodAnswered ? pend.userTexts.length : pend.periodAnswerIdx;
        // the user's own pick from the list, or the address they answered with: final, the earlier text is not re-checked for it
        if (pend.asked === "to" && (m.intent.to?.startsWith("contact:") || m.intent.to?.startsWith("0x") || /\.eth$/i.test(m.intent.to ?? ""))) chosenTo = m.intent.to!;
      }
    }

    // ---- step 1/4 (PDF §12 "Homoglyph contact / ENS"): look-alike characters in what the USER typed. ENS names: deny. Contact names: never re-bind silently.
    const finding: NameFinding | null = def.provenance ? scanUserText(text, cviews) : null;
    if (finding?.kind === "ens") {
      const v: Verdict = { kind: "DENY", rule: "HOMOGLYPH", reason: `the ENS name "${finding.token}" ${finding.reason.replace(/^label /, "")} (${describeOdd(finding.token)})` };
      this.pendingSlots = null;
      return this.deny(turnId, { action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null }, v, "T2");
    }
    const table0 = await stage("provenance", () => buildTable({ userTexts, contacts, docFields, chain }), (t) => ({ summary: `${t.entries.length} value(s) tagged with their source` + (t.badChecksum.length ? `, ${t.badChecksum.length} bad checksum` : ""), detail: t }));
    if (!intent) {
      const balances: PlannerContext["balances"] = [];
      for (const t of policy.tokens) {
        try { balances.push({ symbol: t.symbol, amount: fromBaseUnits(await chain.getBalance(account, t), t.decimals) }); } catch { /* optional */ }
      }
      // masked: the planner gets placeholders only. Always for the Cloud model (V-025); for the local model when the user turned
      // off "Send personal data to the local model" (V-027). The same steps either way; only the model that answers differs.
      let ctx: PlannerContext = {
        // vault memos come only from approved CHAT proposals; agent (MCP) memos are never stored there (see approve)
        userText: text, contacts: cviews, balances, memos: masked ? [] : vault.memos(5).map((m) => m.text),
        ens: table0.ens, docFields, remote: masked, cloud: remote, tokens: policy.tokens.map((t) => t.symbol),
      };
      let raw: Intent | undefined;
      let red: Redactor | undefined;
      if (masked) {
        // with documents, the joined scan above already covered this text
        const found = foundJoined !== undefined ? foundJoined : await stage("privacy_filter", () => this.privacyScan(text, contacts, target),
          (f) => ({ summary: f === null ? "Python privacy layer not running (auto): saved contacts, addresses, amounts, memos, ENS names and document values are still masked" : `Python privacy layer: passed; ${f.length} more value(s) to mask (${[...new Set(f.map((x) => x.type))].join(", ") || "none"})` }));
        red = new Redactor(cviews, text, { docFields, ens: table0.ens, found: found ?? [], tokens: policy.tokens.map((t) => t.symbol) });
      }
      // ---- V-044 semantic layer: the model may call read-only tools over the vault (spend totals, recent payments, exact
      // arithmetic) partway through its answer. Only for requests that look like they depend on the user's history; the model
      // hands anything else back (`pass`) to the planner below. It cannot reach a payment except as an Intent through the steps below.
      // A question left open earlier does not matter here: this message was not merged as its answer (intent is still null), so it
      // is a new request and routes like one.
      if (this.d.planner.converse && !atts.length && (needsHistory(text) || walletQuestion(text))) {
        const sem = await this.semanticTurn(turnId, { text, masked, remote, red, cviews, contacts, ctx });
        if (sem.response) return sem.response;
        if (sem.proposal) semProposal = sem.proposal;
      }
      // V-048: a payment under a condition on the user's own records ("if I spent more than 100$ this month pay Alice 1 USDC") is
      // only ever prepared by the semantic layer, which checks the condition. If it did not (the model passed, or the layer was not
      // reached), the one-shot planner must not get it: it drops the "if" and a plain "yes" would pay (PR #23 test report §2.1).
      if (!semProposal && semanticAction(text) === "conditional" && (needsHistory(text) || walletQuestion(text) || /\bbalance\b/i.test(text))) {
        return this.resp(turnId, "explained", CONDITION_UNCHECKED, { presentation: { kind: "condition" } });
      }
      if (semProposal) { raw = semProposal.intent; }
      else if (masked) {
        const rctx = red!.redactContext(ctx);
        // fail closed: the exact live request the model would get must hold no real value (V-025)
        const leaked = red!.leaks(plannerUserMessage(rctx));
        if (leaked.length) throw new CloudEgressError(`Not sent to ${target}: the request still contained ${leaked.map((k) => k.toLowerCase()).join(", ")} data after the placeholders were applied.${remote ? " Nothing left this device." : ""}`);
        const rIntent = await stage("llm", () => this.d.planner.plan(rctx), (i) => ({ summary: `${remote ? "cloud" : "local"} planner (placeholders only) proposed: ${i.action}`, detail: i }));
        raw = red!.restoreIntent(rIntent);
        const v = validateIntent(raw, policy.tokens.map((t) => t.symbol));
        if (!v.ok) return this.resp(turnId, "clarify", "I could not understand that. Could you rephrase?", { question: "Could you rephrase?" });
      } else raw = await stage("llm", () => this.d.planner.plan(ctx), (i) => ({ summary: `planner proposed: ${i.action}${i.amount ? ` ${i.amount}` : ""}${i.token ? ` ${i.token}` : ""}${i.to ? ` to ${i.to}` : ""}`, detail: i }));
      intent = raw!;
      userTexts = [text];
      amountText = undefined;
    }
    const modelProposed = intent;

    if (finding?.kind === "name" && (intent.action === "transfer" || intent.action === "grant_allowance" || intent.action === "nft_transfer")) {
      const opts = finding.candidates.slice(0, 3);
      const list = opts.map((c, i) => `${i + 1}) ${c.name} (${shortAddr(c.address)})`).join("  ");
      const q = `The name "${finding.token}" contains look-alike characters (${describeOdd(finding.token)}), so I will not guess who you mean. Which contact: ${list}? Answer with the number, or type the name using plain letters.`;
      const v: Verdict = { kind: "CLARIFY", rule: "HOMOGLYPH", reason: q };
      this.pendingSlots = { intent: { ...nullIrrelevant(intent), to: null }, userTexts: [text], asked: "to", options: opts, amountText, confirmedUsdc, createdAt: this.now() };
      this.emit(v);
      audit.write({ task: "CLARIFY", model_proposed: modelProposed, verdict: { kind: v.kind, rule: v.rule, reason: "look-alike characters in a contact name" } });
      return this.resp(turnId, "clarify", q, { question: q, verdict: v });
    }

    // ---- step 3: slots (code decides when to ask)
    let slot: SlotResult;
    if (semProposal) slot = { kind: "ok", intent, notes: [], amountFromDoc: false };   // amount and recipient were resolved by code from verified results
    else if (def.slots) slot = await stage("slots", () => evaluateSlots(intent!, { userTexts, amountText, confirmedUsdc, confirmedAction, periodAnswered, ...(periodAnswerIdx !== undefined ? { periodAnswerIdx } : {}), durationAnswered, ...(chosenTo ? { chosenTo } : {}) }, { contacts: cviews, docFields, permissionIds: permIds, hasAttachment: atts.length > 0, intentGrounding: def.intentGrounding ?? true, tokens: policy.tokens.map((t) => t.symbol), ...(def.provenance ? { ensVerified: table0.ens.map((e) => e.address.toLowerCase()) } : {}) }),
      (r) => (r.kind === "clarify" ? { status: "warn", summary: `missing/unclear ${r.asked}: asking the user`, detail: r } : { summary: r.amountFromDoc ? "slots filled; the AMOUNT came from the attached document (untrusted), not your message" : "all slots grounded in your own words", detail: r }));
    else {
      // slots off (ladder D0): the model's intent is used as is; only its own "clarify" and unusable fields stop it
      const raw = intent!;
      const incomplete = (raw.action === "transfer" || raw.action === "grant_allowance") && (!raw.to || !raw.amount || !raw.token || (raw.action === "grant_allowance" && (!raw.period_days || !raw.duration_days)));
      if (incomplete) return this.resp(turnId, "error", "Something went wrong: incomplete intent (slot checks are switched off)");
      slot = raw.action === "clarify" ? { kind: "clarify", question: raw.question ?? "Could you rephrase?", asked: "free", intent: raw } : { kind: "ok", intent: raw, notes: [], amountFromDoc: false };
    }
    if (slot.kind === "clarify") {
      this.pendingSlots = { intent: slot.intent, userTexts, asked: slot.asked, options: slot.options, amountText, confirmedUsdc, confirmedAction, periodAnswered, ...(periodAnswerIdx !== undefined ? { periodAnswerIdx } : {}), durationAnswered, ...(chosenTo ? { chosenTo } : {}), createdAt: this.now() };
      audit.write({ task: "CLARIFY", model_proposed: modelProposed, verdict: { kind: "CLARIFY", rule: "SLOT_" + slot.asked.toUpperCase(), reason: "asked user" } });
      return this.resp(turnId, "clarify", slot.question, { question: slot.question, verdict: { kind: "CLARIFY", rule: "SLOT_" + slot.asked.toUpperCase(), reason: slot.question } });
    }
    const final = slot.intent;
    const task = TASK[final.action];

    // ---- step 4: provenance (recomputed on the final user texts; chat history never contributes)
    const table0b = userTexts.length === 1 ? table0 : await stage("provenance", () => buildTable({ userTexts, contacts, docFields, chain }), (t) => ({ summary: `${t.entries.length} value(s) tagged with their source`, detail: t }));
    // a recipient taken from the user's own payment history that is not a saved contact: tagged UNTRUSTED (a new recipient to the kernel)
    const table: ProvenanceTable = semProposal?.ledgerTo ? { ...table0b, entries: [...table0b.entries, { address: semProposal.ledgerTo, prov: "UNTRUSTED", source: "ledger" }] } : table0b;
    if (def.provenance && table.badChecksum.length && (final.action === "transfer" || final.action === "grant_allowance" || final.action === "nft_transfer" || final.action === "nft_import")) {
      this.pendingSlots = { intent: { ...final, to: null }, userTexts, asked: "to", createdAt: this.now() };
      const q = "An address you typed fails its checksum (possible typo). Please re-type or paste it again, or name a saved contact.";
      return this.resp(turnId, "clarify", q, { question: q });
    }

    switch (final.action) {
      case "explain_balance": return this.explainBalance(turnId, final, policy, account);
      case "explain_tx": case "explain_signature": return this.explainPayload(turnId, final, text, policy);
      case "transfer": return this.transfer(turnId, final, modelProposed, table, contacts, policy, account, slot.amountFromDoc, remote, { source: "chat", userWords: userTexts, ...(semProposal ? { amountBasis: semProposal.basis } : {}) });
      case "grant_allowance": return this.grant(turnId, final, modelProposed, table, contacts, policy, account, slot.amountFromDoc);
      case "revoke_allowance": return this.revokeFromIntent(turnId, final, modelProposed, policy, account);
      case "log_expense": return this.logExpense(turnId, final, policy, masked);
      case "nft_transfer": return this.nftTransfer(turnId, final, modelProposed, table, contacts, policy, { source: "chat" });   // V-046
      case "nft_import": return this.nftImport(turnId, final);
      case "swap": return this.swapTurn(turnId, final, modelProposed, userTexts, confirmedAction, policy, account);   // V-047
      case "siwe": {
        // "Please sign this transaction: {…approve…}" is read as a sign-in by the model. A pasted transaction or typed data is
        // explained (decoded, blocked types marked) like "explain this", never treated as a sign-in (PR #23 test report §2.4).
        const pasted = extractPayload(text, "explain_tx");
        if (pasted && pasted.kind !== "siwe") return this.explainPayload(turnId, { ...final, action: pasted.kind === "tx" ? "explain_tx" : "explain_signature" }, text, policy);
        return this.resp(turnId, "explained", SIWE_FROM_SITE, { presentation: { kind: "sign-in" } });
      }
      default: return this.resp(turnId, "clarify", "Could you rephrase?");
    }
  }

  // ------------------------------------------------------------------------------------------ semantic layer (V-044)
  /** Run the semantic tool loop for one chat turn. Returns a finished reply, a payment proposal for the normal path, or nothing
   *  (`pass`: the planner takes the request). Masked turns (Cloud, or personal data off): the model sees placeholders only. */
  private async semanticTurn(turnId: string, o: { text: string; masked: boolean; remote: boolean; red: Redactor | undefined; cviews: ContactView[]; contacts: Contact[]; ctx: PlannerContext }): Promise<{ response?: TurnResponse; proposal?: SemanticProposal }> {
    const { red } = o;
    const tools = new SemanticTools({ vault: this.d.vault, now: () => this.now() });
    if (this.d.history) attachWallet(tools, { history: this.d.history });   // V-045: on-chain history tools for this turn
    let mask: LoopMask = NO_MASK, request = o.text, contacts = o.cviews;
    if (o.masked && red) {
      const rctx = red.redactContext(o.ctx);
      contacts = rctx.contacts;
      // small counts ("last 10 transactions", "past 7 days") are not private and the model needs them as numbers. Only a number
      // directly followed by a count noun is a count: "pay Bob the last 500 I owe him" keeps its [AMT_n] (a payment amount, V-025).
      // The guard below skips AMT because of exactly these restored counts, so this rule is what keeps amounts from the model.
      request = rctx.userText.replace(/\[AMT_(\d+)\](?=\s+(?:transactions?|payments?|transfers?|txs?|days?|weeks?|months?)\b)/gi,
        (m, a) => { const real = red.restore(`[AMT_${a}]`); return /^\d{1,3}$/.test(real) ? real : m; });
      mask = { masked: true, out: (k, v) => red.mask(k, v), into: (t) => red.restore(t), handle: (h) => red.restoreIntent({ action: "transfer", to: h, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null }).to ?? h };
    }
    const out = await stage("semantic", () => runSemanticLoop({
      request, realText: o.text, /* the same grounding as the payment itself (history references neutralised; "give me a summary" is no payment) */ payInstruction: semanticAction(o.text) === "pay", contacts, contactsReal: o.contacts, tools, mask, now: this.now(),
      chat: (m, schema, name) => this.d.planner.converse!({ cloud: o.remote }, m, schema, name),
      // fail closed: the exact messages the model would get must hold no real value (V-025)
      guard: o.masked && red ? (ms) => {
        // amounts are masked field by field (tool results) or are small counts left on purpose, and a bare number would also match
        // the digits of a date; names, addresses and the rest are checked as in the planner
        const leaked = red.leaks(ms.map((m) => m.content).join("\n")).filter((k) => k !== "AMT");
        if (leaked.length) throw new CloudEgressError(`Not sent to ${o.remote ? "the cloud model" : "the local model"}: a tool result still contained ${leaked.map((k) => k.toLowerCase()).join(", ")} data after the placeholders were applied.`);
      } : undefined,
    }), (r) => ({ summary: `semantic layer: ${r.kind}${r.steps.length ? ` after ${r.steps.length} tool call(s): ${r.steps.map((s) => s.summary).join("; ")}` : ""}` }));
    const semantic = out.steps.map((s) => ({ tool: s.tool, ok: s.ok, summary: s.summary }));
    if (out.kind === "pass") return {};
    if (out.kind === "answer") {
      const warn = out.unverified.length ? `\n\nI could not check ${out.unverified.length > 1 ? "these figures" : "this figure"} against your records: ${out.unverified.join(", ")}. Please do not rely on ${out.unverified.length > 1 ? "them" : "it"}.` : "";
      this.d.audit.write({ task: "T1", model_proposed: this.noopIntent(), verdict: { kind: "ALLOW", rule: "READ_ONLY", reason: "semantic layer: read-only answer" }, disclosed: { public_chain: [], rpc: [], model: [o.remote ? "cloud model (placeholders only)" : "local model"] } } as any);
      return { response: this.resp(turnId, "explained", out.text + warn, { semantic }) };
    }
    if (out.kind === "ask") return { response: this.resp(turnId, "clarify", out.text, { question: out.text, semantic }) };
    // V-045: a turn that read the on-chain history never proposes (its amounts could reach a calculation as "your records")
    if (walletUsed(tools)) return { response: this.resp(turnId, "clarify", WALLET_NO_PROPOSE, { question: WALLET_NO_PROPOSE, semantic }) };
    // propose: only if the user's own words ask for a payment (the same grounding as every chat transfer; V-048: references to
    // the user's history such as "whatever I paid last time" do not make it a past-tense message, see semantic/grounding.ts)
    // a condition the model wrote into the calculation counts as a condition too, whatever words the user used ("as long as ...")
    const act0 = semanticAction(o.text), act = act0 === "pay" && out.conditions.length ? "conditional" : act0;
    if (act === "none") {
      const m = `That would be ${out.amount} ${out.token}. I have not prepared a payment: say "pay …" if you want me to.`;
      return { response: this.resp(turnId, "explained", m, { semantic, presentation: { kind: "calculation" } }) };
    }
    const intent: Intent = { action: "transfer", to: out.to, amount: out.amount, token: out.token, memo: out.memo, question: null, period_days: null, duration_days: null };
    const v = validateIntent(intent);
    if (!v.ok) return { response: this.resp(turnId, "clarify", "I could not turn that into a valid payment. Could you give the exact amount and recipient?", { question: "Could you give the exact amount and recipient?", semantic }) };
    const proposal: SemanticProposal = { intent: v.intent, basis: out.basis, ledgerTo: out.toFromLedger ? lower(out.toFromLedger.address) as Address : null };
    // V-039 for semantic proposals: the slot step is skipped for them (amount and recipient were resolved by code), so the recipient
    // is grounded here against the user's own words. The model chose WHICH contact or listed payment the recipient comes from, and
    // a saved contact passes the kernel under the caps, so a recipient the user did not name is never paid without their yes.
    const c = o.contacts.find((x) => x.id === v.intent.to);
    const who = c ? `${c.label} (${shortAddr(c.address)})` : shortAddr(v.intent.to!);
    const { exact, partial } = matchContacts(o.text, o.cviews);
    const named = [...new Set([...exact, ...partial].map((x) => x.id))], typed = addressesIn(o.text);
    const isRecipient = named.includes(v.intent.to!) || typed.includes(lower(v.intent.to!));
    const others = named.length + typed.length - (isRecipient ? 1 : 0);
    if (!isRecipient && others > 0) {
      // the user named someone, and the payment would go to someone else ("pay Alice what I paid Bob" -> Bob)
      const m = `I worked out ${out.amount} ${out.token}, but the recipient would be ${who}, who is not the one you asked me to pay. I have not prepared a payment. Tell me who to pay, by name.`;
      return { response: this.resp(turnId, "explained", m, { semantic, presentation: { kind: "recipient" } }) };
    }
    // grounded: the user named exactly this recipient, or named nobody and pointed at an earlier payment ("the same person as last time")
    const whoConfirm = (isRecipient && others === 0) || (!isRecipient && out.recipientFrom === "record") ? null
      : isRecipient ? `You named more than one person; the payment would go to ${who}.` : `You did not name the recipient; I picked ${who}.`;
    if (whoConfirm && act !== "conditional") {
      const q = `${whoConfirm} That is ${out.amount} ${out.token}. ${out.basis} Shall I prepare this payment to ${who}? (yes / no)`;
      this.pendingSemantic = { proposal, createdAt: this.now() };
      return { response: this.resp(turnId, "clarify", q, { question: q, semantic }) };
    }
    if (act === "conditional") {
      // V-048 + V-039: a conditional message never becomes a payment by itself. Code evaluated the condition on the user's records;
      // the user is told the result and which amount it gives, and only a plain yes continues to the approval window.
      const checked = out.conditions.filter((c) => c.fromRecords);
      if (!checked.length) {
        const m = "Your request depends on a condition I could not check against your records, so I have not prepared a payment. Tell me the amount and recipient directly if you want to pay.";
        return { response: this.resp(turnId, "explained", m, { semantic, presentation: { kind: "condition" } }) };
      }
      const q = `I checked your condition with exact arithmetic: ${checked.map((x) => x.text).join("; ")}. That gives ${out.amount} ${out.token} to ${who}.${whoConfirm ? ` ${whoConfirm}` : ""} ${out.basis} Shall I prepare this payment? (yes / no)`;
      this.pendingSemantic = { proposal, createdAt: this.now() };
      return { response: this.resp(turnId, "clarify", q, { question: q, semantic }) };
    }
    return { proposal };
  }
  private noopIntent(): Intent { return { action: "explain_balance", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null }; }

  // ------------------------------------------------------------------------------------------ agent turn (MCP)
  /** POST /api/agent/intent: the agent's typed Intent replaces step 2 (the planner LLM is never called). Steps 1, 3 and 4 run in
   *  their agent-channel form (secret filter over every agent string; no field is ever filled or guessed; provenance tags assigned
   *  by agentRecipient); steps 5-10 are the unchanged `transfer` path (kernel build, simulate, kernel check, approval, audit). */
  async agentIntent(req: AgentIntentRequest): Promise<TurnResponse> {
    const turnId = randomBytes(8).toString("hex");
    const timings: Record<string, number> = {};
    const skill = typeof req.skill === "string" && /^[a-z][a-z0-9_]{2,47}$/.test(req.skill) ? req.skill : "agent";
    const ctx: TraceCtx = { turnId, seq: 0, steps: [], sink: (s) => this.d.audit.emit("step", s) };
    return traceStore.run(ctx, async () => {
      const t0 = performance.now();
      trace("turn", "start", `agent (MCP) tool ${skill}`);
      let r: TurnResponse;
      try { r = await timingStore.run(timings, () => this.agentInner(turnId, req, skill)); }
      catch (e) { const m = (e as Error).message ?? "error"; r = this.resp(turnId, "error", "Something went wrong: " + (scanSecret(m, OUTPUT_SCAN).blocked ? "internal error" : m.slice(0, 200))); }
      const endStatus: TraceStep["status"] = r.status === "denied" || r.status === "secret_blocked" ? "deny" : r.status === "error" ? "error" : r.status === "clarify" ? "warn" : "done";
      trace("turn", endStatus, r.status, r.verdict ? { verdict: r.verdict } : undefined, Math.round(performance.now() - t0));
      return { ...r, timingsMs: timings, trace: ctx.steps };
    });
  }

  private async agentInner(turnId: string, req: AgentIntentRequest, skill: string): Promise<TurnResponse> {
    const via: Via = { source: "agent", skill };
    const blank: Intent = { action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
    let task: "T2" | "T3" = "T2";
    const denyEarly = (rule: string, reason: string, proposed: Intent = blank) => this.deny(turnId, proposed, { kind: "DENY", rule, reason }, task, true, via);
    // ---- step 1: secret filter over every string the agent sent (memo, name, ...). Blocked content is dropped, never logged.
    const strings: string[] = [];
    const collect = (v: unknown, depth = 0) => {
      if (depth > 4) return;
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach((x) => collect(x, depth + 1));
      else if (v && typeof v === "object") Object.values(v).forEach((x) => collect(x, depth + 1));
    };
    collect(req.intent); collect(req.claimedName); collect(req.schedule);
    if (this.def.secretFilter && await stage("secret_filter", () => scanSecretAll(strings).blocked,
      (b) => (b ? { status: "deny", summary: "secret detected in the agent's request: blocked" } : { summary: "no seed phrase / private key / xprv / keystore found" }))) {
      this.d.audit.secretBlocked();
      this.d.audit.emitVerdict({ rule: "SECRET_FILTER", kind: "DENY", reason: "secret blocked" });
      return this.resp(turnId, "secret_blocked", SECRET_MESSAGE, { verdict: { kind: "DENY", rule: "SECRET_FILTER", reason: "secret blocked" } });
    }
    // ---- step 2: the agent's Intent (same contract schema as the planner's output); only agent-enabled actions
    // V-047: tokens = the user's list. A listed symbol in another case ("usdc") is the listed token (the skills' schemas allow any
    // case, and tokenByWord matches case-insensitively everywhere else); it is spelled as listed before the strict list check.
    const ptoks = this.d.vault.policy().tokens;
    const spelled = (t: unknown) => (typeof t === "string" ? tokenByWord(ptoks, t)?.symbol ?? t : t);
    const reqIntent = req.intent && typeof req.intent === "object" && !Array.isArray(req.intent)
      ? { ...(req.intent as Record<string, unknown>), ...("token" in req.intent ? { token: spelled((req.intent as Record<string, unknown>).token) } : {}), ...("token_out" in req.intent ? { token_out: spelled((req.intent as Record<string, unknown>).token_out) } : {}) }
      : req.intent;
    const v = validateIntent(reqIntent, ptoks.map((t) => t.symbol));
    if (!v.ok) return denyEarly("INTENT_INVALID", "the intent does not match contracts/intent.schema.json");
    const proposed = v.intent;
    if (proposed.action === "grant_allowance" || proposed.action === "revoke_allowance") task = "T3";
    trace("agent", "info", `agent (MCP tool ${skill}) proposed: ${proposed.action}${proposed.amount ? ` ${proposed.amount}` : ""}${proposed.token ? ` ${proposed.token}` : ""}${proposed.to ? ` to ${short(proposed.to)}` : ""}${proposed.period_days ? ` every ${proposed.period_days}d` : ""}${proposed.duration_days ? ` for ${proposed.duration_days}d` : ""}`, nullIrrelevant(proposed));
    if (!AGENT_ACTIONS.has(proposed.action)) return denyEarly("AGENT_ACTION_UNSUPPORTED", `action ${proposed.action} cannot be proposed by an agent`, proposed);
    this.expireOld();
    const cn = claimedNameOf(req.claimedName);
    if (!cn.ok) return denyEarly("INTENT_INVALID", "recipient name must be 1-40 characters without control characters", proposed);
    const intent = nullIrrelevant(proposed);
    // V-033: a schedule exists only beside a grant (it pays FROM the permission being proposed); parsed here, checked against the terms in grant()
    let schedule: AgentScheduleRequest | undefined;
    if (req.schedule !== undefined && req.schedule !== null) {
      if (intent.action !== "grant_allowance") return denyEarly("SCHEDULE_NOT_SUPPORTED", "a schedule can only accompany a grant_allowance (propose_permission)", proposed);
      const ps = parseAgentSchedule(req.schedule);
      if (!ps.ok) return denyEarly("SCHEDULE_INVALID", ps.reason, proposed);
      schedule = ps.value;
    }
    // revoke: its own path (a repeat returns the pending proposal instead of adding one, so it is checked before the pending cap)
    if (intent.action === "revoke_allowance") return this.agentRevoke(turnId, intent, proposed, cn.name, via);
    if (this.agentPending() >= AGENT_MAX_PENDING)
      return denyEarly("AGENT_PENDING_LIMIT", `${AGENT_MAX_PENDING} agent proposals are already waiting for the user`, proposed);
    if (intent.action === "swap") return this.agentSwap(turnId, intent, proposed, skill);   // V-047
    // ---- percent of balance: the amount is computed here from the real balance, never by the agent
    if (req.percentOfBalance !== undefined) {
      const pc = await this.percentAmount(intent, req.percentOfBalance);
      if (!pc.ok) return denyEarly(pc.rule, pc.reason, proposed);
      intent.amount = pc.amount;
      via.amountBasis = pc.basis;
    }
    if (intent.action === "nft_transfer") return this.agentNft(turnId, intent, proposed, cn.name, via);   // V-046
    // ---- step 3: slots. There is no user text to ground values in, so code never fills or guesses: every field must be given.
    // grant_allowance (V-015): the period and the duration too; nothing is defaulted (the chat path's `?? 0` never applies here).
    const required: { k: keyof Intent; slot: string }[] = [{ k: "to", slot: "SLOT_TO" }, { k: "amount", slot: "SLOT_AMOUNT" }, { k: "token", slot: "SLOT_TOKEN" },
      ...(intent.action === "grant_allowance" ? [{ k: "period_days" as const, slot: "SLOT_PERIOD" }, { k: "duration_days" as const, slot: "SLOT_DURATION" }] : [])];
    for (const { k, slot } of required) if (intent[k] == null) return denyEarly(slot, `${k} is required`, proposed);
    // ---- step 4: provenance, assigned here by code for the agent channel (agent.ts). Same rules for a transfer recipient and a grant payee.
    const contacts = this.contacts();
    const policy = this.policy(contacts);
    const rr = await stage("provenance", () => agentRecipient(intent.to!, cn.name, contacts),
      (x) => (x.ok ? { summary: `agent ${intent.action === "grant_allowance" ? "payee" : "recipient"} tagged ${x.prov}${x.label ? ` (${x.label})` : ""}`, detail: x.entries } : { status: "deny", summary: `${x.rule}: ${x.reason}` }));
    if (!rr.ok) return denyEarly(rr.rule, rr.reason, proposed);
    const token = this.tokenBySymbol(policy, intent.token);
    // format rules come from the shared registry (the MCP skills use the same functions)
    if (token) {
      const va = validateAmount(intent.amount, token.decimals);
      if (!va.ok) return denyEarly(va.code, va.code === "AMOUNT_PRECISION" ? `${token.symbol} has ${token.decimals} decimals; the amount is never rounded` : "the amount must be a positive decimal such as 10 or 0.5", proposed);
    }
    const vm = validateMemo(intent.memo);
    if (!vm.ok) return denyEarly(vm.code, "the memo contains control or invisible characters", proposed);
    if (intent.action === "grant_allowance") {
      const vp = validateDays(intent.period_days, "period"); if (!vp.ok) return denyEarly(vp.code, "period_days must be a whole number of days, 1 to 365", proposed);
      const vd = validateDays(intent.duration_days, "duration"); if (!vd.ok) return denyEarly(vd.code, "duration_days must be a whole number of days, 1 to 365", proposed);
    }
    const table: ProvenanceTable = { entries: rr.entries, badChecksum: [], ens: [] };
    // ---- steps 5-10: the unchanged transfer path, or the Mode B grant path (kernel check_grant, ERC-7715 request, approval)
    if (intent.action === "grant_allowance") return this.grant(turnId, intent, proposed, table, contacts, policy, this.d.account(), false, via, schedule);
    return this.transfer(turnId, intent, proposed, table, contacts, policy, this.d.account(), false, this.remote(), via);
  }

  /** "X% of my <token>" -> an exact amount from the balance read on this device. Integer maths in base units: the percentage is
   *  scaled to 6 decimals, the result is rounded DOWN (never more than X%). Only for a one-off transfer with a token and no amount. */
  private async percentAmount(intent: Intent, raw: unknown): Promise<{ ok: true; amount: string; basis: string } | { ok: false; rule: string; reason: string }> {
    if (intent.action !== "transfer") return { ok: false, rule: "PERCENT_NOT_SUPPORTED", reason: "a percentage of the balance is only supported for a one-off transfer" };
    if (intent.amount != null) return { ok: false, rule: "AMOUNT_REQUIRED", reason: "give an amount or a percentage of the balance, not both" };
    if (typeof raw !== "string" || !/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,6})?$/.test(raw)) return { ok: false, rule: "INVALID_PERCENT", reason: "the percentage must be a plain decimal" };
    const [i, f = ""] = raw.split(".");
    const micro = BigInt(i!) * 1_000_000n + BigInt(f.padEnd(6, "0"));   // percent x 10^6
    if (micro <= 0n || micro > 100_000_000n) return { ok: false, rule: "INVALID_PERCENT", reason: "the percentage must be more than 0 and at most 100" };
    const token = this.tokenBySymbol(this.policy(this.contacts()), intent.token);
    if (!token) return { ok: false, rule: "SLOT_TOKEN", reason: "token is required" };
    let balance: bigint;
    try { balance = await this.d.chain.getBalance(this.d.account(), token); }
    catch { return { ok: false, rule: "BALANCE_UNAVAILABLE", reason: "the balance could not be read" }; }
    const base = (balance * micro) / 100_000_000n;
    const bal = fromBaseUnits(balance, token.decimals);
    trace("percent", base > 0n ? "done" : "deny", `${raw}% of your ${bal} ${token.symbol} = ${base > 0n ? fromBaseUnits(base, token.decimals) : "0"} ${token.symbol} (computed on this device, rounded down)`);
    if (base <= 0n) return { ok: false, rule: "PERCENT_TOO_SMALL", reason: `${raw}% of the balance is less than the smallest unit of ${token.symbol}` };
    const amount = fromBaseUnits(base, token.decimals);
    const gas = token.address ? "" : " Network fees are paid from the same ETH balance, so 100% of it cannot be sent.";
    return { ok: true, amount, basis: `Amount worked out on this device: you asked for ${raw}% of your ${token.symbol} balance. Balance read now: ${bal} ${token.symbol}; ${raw}% of it is ${amount} ${token.symbol} (rounded down). The agent never saw your balance.${gas}` };
  }

  private agentPending(): number { return [...this.recs.values()].filter((r) => r.source === "agent" && r.state === "pending").length; }

  /** revoke_permission (V-015): proposes disableDelegation for an AGENT-channel permission; the user approves it in the approval
   *  window and their wallet sends it (Mode A). Never silent. Not spammable: one open revoke per permission (a repeat returns the
   *  pending one) and the agent's 5-pending cap. Not blockable: the user's own revoke (chat window -> approval window) never
   *  counts against the agent's cap, and once the user approves any revoke, agent spending on that permission stops at once. */
  private async agentRevoke(turnId: string, intent: Intent, proposed: Intent, claimedName: string | undefined, via: Via): Promise<TurnResponse> {
    const deny = (rule: string, reason: string) => this.deny(turnId, proposed, { kind: "DENY", rule, reason }, "T3", true, via);
    if (claimedName !== undefined) return deny("INTENT_INVALID", "a name cannot accompany a revoke");
    const id = intent.to;
    if (id == null) return deny("SLOT_TO", "the permission handle is required");
    if (!/^perm:[a-z0-9_-]{1,40}$/.test(id)) return deny("INTENT_INVALID", "revoke takes a permission handle (perm:<id>)");
    // only permissions proposed through the agent channel exist for the agent (chat permissions stay invisible to it)
    const perm = this.d.vault.permissions().find((p) => p.id === id && p.source === "agent");
    if (!perm) return deny("UNKNOWN_PERMISSION", "no permission with this handle was granted through the agent channel");
    if (perm.revoked) return deny("PERMISSION_REVOKED", "the permission is already revoked");
    const open = [...this.recs.values()].find((r) => r.permissionId === perm.id && (r.state === "pending" || r.state === "approved"));
    if (open && open.source === "agent" && open.state === "pending")
      return this.resp(turnId, "pending_approval", `A revoke of ${perm.id} is already waiting for the user.`, { approval: open.view, verdict: open.view.verdict });
    if (open) return deny("REVOKE_PENDING", "a revoke of this permission is already with the user");
    if (this.agentPending() >= AGENT_MAX_PENDING) return deny("AGENT_PENDING_LIMIT", `${AGENT_MAX_PENDING} agent proposals are already waiting for the user`);
    const r = await this.prepareRevoke(perm.id, proposed, this.policy(), this.d.account(), via);
    if ("error" in r) return r.verdict ? this.resp(turnId, "denied", r.error, { verdict: r.verdict }) : this.resp(turnId, "error", r.error);
    return this.resp(turnId, "pending_approval", `Ready for your approval: revoke permission ${perm.id}. This sends one on-chain transaction (disableDelegation).`, { approval: r.view, verdict: r.view.verdict });
  }

  // ------------------------------------------------------------------------------------------ document intake (V-018)
  // The image never passes through the agent: the agent opens a slot and gets a handle; the user's intake page uploads the file to
  // docUpload (intake token + intake Origin); the local reader turns it into typed fields stored HERE; the agent sees kinds only and
  // proposes with the handle; documentIntent builds the transfer Intent from the stored fields and runs the unchanged transfer path.

  private docAudit(s: Pick<DocSlot, "sha256" | "kind">, kind: "ALLOW" | "DENY", rule: string, reason: string, skill?: string): void {
    const doc = s.sha256 && s.kind ? { sha256: s.sha256, kind: s.kind } : undefined;
    this.d.audit.write({ task: "T2", verdict: { kind, rule, reason }, ...viaAudit(skill ? { source: "agent", skill, ...(doc ? { doc } : {}) } : doc ? { source: "chat", doc } : undefined) });
  }
  private readerConfig(): ReaderConfig {
    return { chainId: this.d.chainId, tokens: this.d.vault.policy().tokens.map((t) => ({ symbol: t.symbol, address: lower(t.address), decimals: t.decimals })), maxBytes: DOC_MAX_BYTES, timeoutMs: 20_000 };
  }
  private docHuman = (amountBase: string, symbol: string): string | null => {
    const t = this.d.vault.policy().tokens.find((x) => x.symbol === symbol);
    return t ? fromBaseUnits(amountBase, t.decimals) : null;
  };

  /** POST /api/agent/documents (scan_document): open a slot. Refused without a reader, or when DOC_MAX_OPEN slots are open. */
  /** `channel` "chat" (V-025): the chat window's own "Add a photo or QR" button opened the slot, not a connected agent. */
  docCreate(channel: "agent" | "chat" = "agent"): DocCreateResult {
    if (!this.d.docReader) return { status: "denied", code: "DOC_READER_UNAVAILABLE" };
    const skill = channel === "agent" ? DOC_SKILL.scan : undefined;
    const s = this.docs.create();
    if (!s) {
      this.docAudit({}, "DENY", "DOC_SLOT_LIMIT", "too many document slots are open", skill);
      return { status: "denied", code: "DOC_SLOT_LIMIT" };
    }
    this.docAudit({}, "ALLOW", "DOC_SLOT", `document slot ${s.id} opened${channel === "chat" ? " from the chat window" : ""}; it waits for a file from the intake page until ${isoAt(s.expiresAt)}`, skill);
    return { status: "waiting", document: s.id, expires: String(s.expiresAt) };
  }

  /** GET /api/agent/documents/:id (get_document_status): kinds only, never a value. */
  docStatus(id: string): AgentDocView | undefined {
    const s = this.docs.get(id);
    return s ? agentDocView(s, (a) => isSavedContactAddress(a, this.contacts())) : undefined;
  }

  /** GET /api/documents/:id (intake page only): the values read, for the user's own browser. */
  docIntakeView(id: string): IntakeView | undefined {
    const s = this.docs.get(id);
    return s ? intakeView(s, this.docHuman) : undefined;
  }

  /** POST /api/documents/:id/upload (intake page only): ONE file per slot through the local reader. The bytes / text are handed to the
   *  reader and dropped: never stored, logged or written to disk; only the checked fields and the sha256 are kept. Reader throws,
   *  times out or breaks its contract -> DOC_UNREADABLE (fail closed). */
  async docUpload(id: string, input: DocUploadInput): Promise<DocUploadResult> {
    const reader = this.d.docReader;
    if (!reader) return { http: 503, error: "no document reader is configured" };
    const b = this.docs.beginRead(id);
    if (!b.ok) {
      if (b.why === "unknown") return { http: 404, error: "unknown document" };
      if (b.why === "expired") return { http: 410, error: "this document slot has expired; ask your assistant to start a new scan" };
      return { http: 409, error: "this document slot already has a file (one file per scan)" };
    }
    const slot = b.slot;
    const cfg = this.readerConfig();
    const deadline = this.d.documents?.readTimeoutMs ?? DOC_READ_TIMEOUT_MS;
    let r: ReadResult;
    try {
      let raw: unknown;
      if ("text" in input) {
        // the reader refuses secrets too; this filter runs first so a pasted seed phrase never even reaches it
        if (scanSecret(input.text).blocked) raw = { ok: false, sha256: null, code: "DOC_SECRET" };
        else raw = await this.oneAtATime(() => reader.readPaymentRequest(input.text, cfg), deadline);
      } else raw = await this.oneAtATime(() => reader.readDocument(input.bytes, cfg), deadline);
      r = checkReadResult(raw, cfg);
    } catch { r = { ok: false, sha256: null, code: "DOC_UNREADABLE" }; }
    finally { if ("bytes" in input) input.bytes.fill(0); }
    if (!r.ok && r.code === "DOC_SECRET") r = { ok: false, sha256: null, code: "DOC_SECRET" };   // a secret: not even its hash is kept
    this.docs.finishRead(slot, r);
    // the intake page is the app's own window: no `source: "agent"` on this line
    if (r.ok) {
      const f = r.fields;
      this.docAudit(slot, "ALLOW", "DOC_READ", `document ${slot.id} read on this device: recipient${f.amountBase !== null ? ", amount" : ""}${f.token !== null ? ", token" : ""}${f.warnings.length ? `; warnings ${f.warnings.join(", ")}` : ""}`);
    } else this.docAudit(slot, "DENY", r.code, `document ${slot.id} refused by the reader${r.code === "DOC_SECRET" ? "; nothing was kept" : ""}`);
    return { http: 200, body: intakeView(slot, this.docHuman) };
  }

  /** Delete-all and shutdown. */
  wipeDocuments(): void { this.docs.wipeAll(); this.paidDocs = []; }
  /** Run `f` after every earlier read, with `ms` from when it STARTS. The caller gets a timeout at `ms`, but the queue stays held until
   *  the read itself settles (a read that overran is still decoding), so two reads never hold their buffers at once. A read that never
   *  settles releases the queue after DOC_READ_HARD_LIMIT x `ms`, so one stuck read cannot stop every later upload. */
  private oneAtATime<T>(f: () => T | Promise<T>, ms: number): Promise<T> {
    const prev = this.readQueue;
    let work!: Promise<T>;
    this.readQueue = prev.then(() => {
      work = Promise.resolve().then(f);
      let t: NodeJS.Timeout | undefined;
      const ceiling = new Promise<void>((res) => { t = setTimeout(res, ms * DOC_READ_HARD_LIMIT); t.unref?.(); });
      return Promise.race([work.then(() => {}, () => {}), ceiling]).finally(() => clearTimeout(t));
    });
    return prev.then(() => withTimeout(work, ms));
  }

  /** POST /api/agent/documents/propose (propose_document_payment): body exactly { document, amount?, token?, memo? }. The orchestrator
   *  builds the transfer Intent from its OWN copy of the fields; the agent can only add an amount / token the document lacks (a
   *  different one is refused) and a memo. Then the unchanged transfer path (kernel build, simulate, kernel check, approval). */
  /** `channel` "chat" (V-025): the user pressed "Pay this document" in the chat window (an amount / token the document lacks was typed
   *  by the user there). Same checks, no agent limits, no agent wording. */
  async documentIntent(req: DocumentIntentRequest, channel: "agent" | "chat" = "agent"): Promise<TurnResponse> {
    const turnId = randomBytes(8).toString("hex");
    const timings: Record<string, number> = {};
    const ctx: TraceCtx = { turnId, seq: 0, steps: [], sink: (s) => this.d.audit.emit("step", s) };
    return traceStore.run(ctx, async () => {
      const t0 = performance.now();
      trace("turn", "start", channel === "agent" ? `agent (MCP) tool ${DOC_SKILL.propose}` : "chat window: pay this document");
      let r: TurnResponse;
      try { r = await timingStore.run(timings, () => this.documentInner(turnId, req, channel)); }
      catch (e) { const m = (e as Error).message ?? "error"; r = this.resp(turnId, "error", "Something went wrong: " + (scanSecret(m, OUTPUT_SCAN).blocked ? "internal error" : m.slice(0, 200))); }
      const endStatus: TraceStep["status"] = r.status === "denied" || r.status === "secret_blocked" ? "deny" : r.status === "error" ? "error" : r.status === "clarify" ? "warn" : "done";
      trace("turn", endStatus, r.status, r.verdict ? { verdict: r.verdict } : undefined, Math.round(performance.now() - t0));
      return { ...r, timingsMs: timings, trace: ctx.steps };
    });
  }

  private async documentInner(turnId: string, req: DocumentIntentRequest, channel: "agent" | "chat"): Promise<TurnResponse> {
    const agent = channel === "agent";
    let via: Via = agent ? { source: "agent", skill: DOC_SKILL.propose } : { source: "chat" };
    const who = agent ? "the agent" : "you";
    const blank: Intent = { action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
    const denyEarly = (rule: string, reason: string, proposed: Intent = blank) => this.deny(turnId, proposed, { kind: "DENY", rule, reason }, "T2", true, via);
    // ---- step 1: secret filter over every string the agent sent (the document's own text never reaches this point)
    const strings = [req.document, req.amount, req.token, req.memo].filter((x): x is string => typeof x === "string");
    if (this.def.secretFilter && await stage("secret_filter", () => scanSecretAll(strings).blocked,
      (b) => (b ? { status: "deny", summary: `secret detected in ${agent ? "the agent's" : "your"} request: blocked` } : { summary: "no seed phrase / private key / xprv / keystore found" }))) {
      this.d.audit.secretBlocked();
      this.d.audit.emitVerdict({ rule: "SECRET_FILTER", kind: "DENY", reason: "secret blocked" });
      return this.resp(turnId, "secret_blocked", SECRET_MESSAGE, { verdict: { kind: "DENY", rule: "SECRET_FILTER", reason: "secret blocked" } });
    }
    if (typeof req.document !== "string" || !DOC_RE.test(req.document)) return denyEarly("INTENT_INVALID", "document must be a doc:… handle");
    if (req.amount !== undefined && (typeof req.amount !== "string" || !/^[0-9]{1,12}(\.[0-9]{1,18})?$/.test(req.amount))) return denyEarly("INTENT_INVALID", "amount must be a decimal string");
    if (req.token !== undefined && req.token !== "ETH" && req.token !== "USDC") return denyEarly("INTENT_INVALID", "token must be ETH or USDC");
    if (req.memo !== undefined && (typeof req.memo !== "string" || req.memo.length > 140 || /[\u0000-\u001f\u007f-\u009f]/.test(req.memo))) return denyEarly("INTENT_INVALID", "memo must be at most 140 characters without control characters");
    // ---- the slot: only a READY document, once
    const slot = this.docs.get(req.document);
    if (!slot) return denyEarly("DOC_UNKNOWN", "no document slot with this handle");
    const stateRule: Partial<Record<DocState, [string, string]>> = {
      expired: ["DOC_EXPIRED", "the document slot expired"], waiting: ["DOC_NOT_READY", "no file has been added to this document yet"],
      refused: ["DOC_REFUSED", "the reader refused this document"], used: ["DOC_ALREADY_USED", "a payment was already proposed from this document"],
    };
    const bad = stateRule[slot.state];
    if (bad) return denyEarly(bad[0], bad[1]);
    if (slot.reading || slot.proposing || !slot.fields || !slot.sha256 || !slot.kind) return denyEarly("DOC_BUSY", "this document is being read or proposed right now");
    const f = slot.fields, sha = slot.sha256;
    via = { ...via, doc: { sha256: sha, kind: slot.kind } };
    this.expireOld();
    if (agent && this.agentPending() >= AGENT_MAX_PENDING) return denyEarly("AGENT_PENDING_LIMIT", `${AGENT_MAX_PENDING} agent proposals are already waiting for the user`);
    slot.proposing = true;
    try {
      // ---- chain: stated and different -> refused (the reader refuses this too); not stated -> this wallet's chain, with a banner
      if (f.chainId !== null && f.chainId !== this.d.chainId) return denyEarly("QR_WRONG_CHAIN", `the document is for chain ${f.chainId}`);
      const contacts = this.contacts();
      const policy = this.policy(contacts);
      // ---- token: the document's, or the agent's when the document names none; never a different one
      const given = req.token as "ETH" | "USDC" | undefined;
      // A different token / amount than the document's spends the slot (docs.discard): one guess per scanned document, so the agent
      // cannot probe the values it is never shown by retrying.
      if (f.token !== null && given !== undefined && f.token !== given) {
        this.docs.discard(slot, "DOC_TOKEN_CONFLICT");
        return denyEarly("DOC_TOKEN_CONFLICT", `${who} gave a different token than the document names; the document was discarded`);
      }
      const sym = f.token ?? given ?? null;
      if (sym === null) return denyEarly("SLOT_TOKEN", `the document names no token and ${who} gave none`);
      const token = this.tokenBySymbol(policy, sym);
      if (!token) return denyEarly("TOKEN_NOT_ALLOWLISTED", "token not on the allowlist");
      // ---- amount: the document's, or the agent's when the document states none; never a different one, never rounded
      let givenBase: string | null = null;
      if (req.amount !== undefined) {
        if (((req.amount as string).split(".")[1]?.length ?? 0) > token.decimals) return denyEarly("AMOUNT_PRECISION", `${token.symbol} has ${token.decimals} decimals; the amount is never rounded`);
        givenBase = toBaseUnits(req.amount as string, token.decimals);
      }
      if (f.amountBase !== null && givenBase !== null && BigInt(f.amountBase) !== BigInt(givenBase)) {
        this.docs.discard(slot, "DOC_AMOUNT_CONFLICT");
        return denyEarly("DOC_AMOUNT_CONFLICT", `${who} gave a different amount than the document states; the document was discarded`);
      }
      const base = f.amountBase ?? givenBase;
      if (base === null) return denyEarly("SLOT_AMOUNT", `the document states no amount and ${who} gave none`);
      if (BigInt(base) === 0n) return denyEarly("AMOUNT_MISSING", "the amount is zero");
      const human = fromBaseUnits(base, token.decimals);
      if (!/^[0-9]{1,12}(\.[0-9]{1,18})?$/.test(human)) return denyEarly("PER_TX_CAP", "the document's amount is far above any cap");
      const memo = typeof req.memo === "string" && req.memo.trim() ? req.memo.trim() : null;
      const intent: Intent = { action: "transfer", to: checksum(f.to), amount: human, token: sym as Intent["token"], memo, question: null, period_days: null, duration_days: null };
      const vi = validateIntent(intent);
      if (!vi.ok) return denyEarly("INTENT_INVALID", "the intent built from the document does not match the intent schema");
      trace(agent ? "agent" : "document", "info", `${agent ? `agent (MCP tool ${DOC_SKILL.propose})` : "you (chat window)"} proposed paying a ${slot.kind === "qr" ? "QR code" : "document image"} (sha256 ${sha.slice(0, 8)}): ${human} ${sym} to ${short(f.to)}`, intent);
      // ---- step 4: provenance (agent.ts documentRecipient: the printed payee name is the claimed name)
      const rr = await stage("provenance", () => documentRecipient(f.to, f.payeeName, contacts),
        (x) => (x.ok ? { summary: `document recipient tagged ${x.prov}${x.label ? ` (${x.label})` : ""}`, detail: x.entries } : { status: "deny", summary: `${x.rule}: ${x.reason}` }));
      if (!rr.ok) return denyEarly(rr.rule, rr.reason, intent);
      const table: ProvenanceTable = { entries: rr.entries, badChecksum: [], ens: [] };
      // ---- duplicate warning (not a denial): this file, or the same payee + amount + token + invoice number, already paid in this run
      const to = lower(f.to);
      const same = this.paidDocs.find((p) => p.sha256 === sha);
      const twin = same ?? this.paidDocs.find((p) => p.to === to && p.token === token.symbol && p.amountBase === base && p.invoiceNo === f.invoiceNo);
      const duplicate = !twin ? undefined : same
        ? `This exact document (same file, sha256 ${sha.slice(0, 8)}…) already led to a signed payment at ${isoAt(twin.at)}. Approve only if you really mean to pay it twice.`
        : `A document with the same payee, amount, token and ${f.invoiceNo ? `invoice number ${f.invoiceNo}` : "no invoice number"} already led to a signed payment at ${isoAt(twin.at)}. Approve only if you really mean to pay it twice.`;
      const doc: DocContext = {
        id: slot.id, kind: slot.kind, sha256: sha, readAt: slot.readAt ?? this.now(), printedTo: f.to,
        sources: { recipient: "document", chain: f.chainId === null ? "defaulted" : "document", amount: f.amountBase !== null ? "document" : agent ? "assistant" : "you", token: f.token !== null ? "document" : agent ? "assistant" : "you" },
        payeeName: f.payeeName, invoiceNo: f.invoiceNo, ignored: [...f.ignored], warnings: [...f.warnings], ...(duplicate ? { duplicate } : {}),
      };
      // ---- steps 5-10: the unchanged transfer path, with the document's origin travelling beside the Intent
      const r = await this.transfer(turnId, intent, intent, table, contacts, policy, this.d.account(), false, this.remote(), via, doc, () => this.docs.isLive(slot));
      if (r.status === "pending_approval" && r.approval) this.docs.markUsed(slot, r.approval.approvalId);
      return r;
    } finally { slot.proposing = false; }
  }

  // ------------------------------------------------------------------------------------------ explain (read-only)
  private async readOnlyVerdict(intent: Intent, policy: Policy, account: Address): Promise<Verdict> {
    const resolved: ResolvedIntent = { action: intent.action, chainId: this.d.chainId, from: account };
    const v = await this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), now: String(this.now()) });
    this.emit(v);
    return v;
  }

  /** V-042 "add 0.5 ETH to chocolate": a manual expense record for the user to confirm. Nothing is signed or stored here; the chat
   *  window saves it through POST /api/expenses (user channel) once the user picks the category. The model's category guess is
   *  only a pre-selection among the user's own categories, made by the local model and never in masked mode. */
  private async logExpense(turnId: string, intent: Intent, policy: Policy, masked: boolean): Promise<TurnResponse> {
    const t = policy.tokens.find((x) => x.symbol === intent.token);
    if (!t || !intent.amount) return this.resp(turnId, "clarify", "How much was it, and in ETH or USDC?", { question: "How much was it, and in ETH or USDC?" });
    const now = this.now();
    const views = this.agentBudgets().filter((b) => b.token === t.symbol);
    const categories = [...new Set((this.d.vault.policy().budgets ?? []).map((b) => budgetCategory(b)))];
    let suggested: string | null = null;
    if (!masked && intent.memo && categories.length && this.d.planner.suggestCategory) {
      suggested = await stage("category", () => this.d.planner.suggestCategory!(intent.memo!, categories).catch(() => null),
        (c) => ({ summary: c ? `suggested category: ${c} (you confirm it)` : "no category suggested" }));
    }
    const expense: ExpenseProposalView = {
      amount: intent.amount, token: t.symbol as "ETH" | "USDC", day: dayOf(now), note: intent.memo, categories, suggested,
      budgets: views.map((b) => ({ id: b.id, label: b.label, category: b.category, limit: b.limit, used: b.used, hard: b.hard, active: b.active })),
    };
    const verdict: Verdict = { kind: "ALLOW", rule: "NOTHING_SIGNED", reason: "an expense note; nothing is signed or sent" };
    this.emit(verdict);
    this.d.audit.write({ task: "T1", model_proposed: intent, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason }, disclosed: { public_chain: [], rpc: [], model: [this.remote() ? "placeholders" : "local only"], logs: ["hashes, verdict"] } });
    const msg = `Record ${intent.amount} ${t.symbol}${intent.memo ? ` for ${intent.memo}` : ""} as an expense? Pick its category and save it below; nothing is sent from your wallet.`;
    return this.resp(turnId, "explained", msg, { verdict, expense });
  }

  private async explainBalance(turnId: string, intent: Intent, policy: Policy, account: Address): Promise<TurnResponse> {
    const verdict = await this.readOnlyVerdict(intent, policy, account);
    const toks = intent.token ? policy.tokens.filter((t) => t.symbol === intent.token) : policy.tokens;
    const assets = [];
    for (const t of toks) assets.push({ symbol: t.symbol, amount: fromBaseUnits(await this.d.chain.getBalance(account, t), t.decimals) });
    const lines = assets.map(asset => `${asset.symbol}: ${asset.amount}`);
    const recent = this.d.vault.ledger(3).map((l) => `${new Date(l.ts * 1000).toISOString().slice(0, 10)} ${fromBaseUnits(l.amount, policy.tokens.find((t) => t.address.toLowerCase() === l.token.toLowerCase())?.decimals ?? 18)} ${l.kind === "swap" ? "into a swap" : `to ${shortAddr(l.to)}`}`);
    const msg = `Balances for ${shortAddr(account)}: ${lines.join(", ")}.` + (recent.length ? ` Recent payments: ${recent.join("; ")}.` : "");
    this.d.audit.write({ task: "T1", model_proposed: intent, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason }, disclosed: { public_chain: [], rpc: ["balance reads"], model: [this.remote() ? "placeholders" : "local only"], logs: ["hashes, verdict"] } });
    return this.resp(turnId, "explained", msg, { verdict, presentation: { kind: "balance", scope: shortAddr(account), assets, recent } });
  }

  private async explainPayload(turnId: string, intent: Intent, text: string, policy: Policy): Promise<TurnResponse> {
    const p = extractPayload(text, intent.action);
    if (!p) {
      const q = intent.action === "explain_tx" ? "Paste the transaction calldata (0x…) or the transaction JSON and I will decode it." : "Paste the message or typed-data JSON you were asked to sign and I will explain it.";
      return this.resp(turnId, "clarify", q, { question: q });
    }
    const dec = await this.d.kernel.decode({ ...p, policy });
    if (!this.def.kernelChecks) dec.blocked = false;   // ladder: no blocked-signature-type rule; the explanation is still read-only
    const verdict: Verdict = dec.blocked
      ? { kind: "DENY", rule: dec.rule ?? "BLOCKED_SIGNATURE_TYPE", reason: dec.reason ?? "blocked signature type" }
      : { kind: "ALLOW", rule: "READ_ONLY", reason: "read-only explanation" };
    this.emit(verdict);
    const msg = dec.blocked
      ? `${dec.summary}\nThis would be BLOCKED by the policy kernel (${verdict.rule}): ${verdict.reason}. I will never help sign this type of request.`
      : dec.summary;
    this.d.audit.write({ task: "T1", model_proposed: intent, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason }, disclosed: { public_chain: [], rpc: [], model: [this.remote() ? "placeholders" : "local only"], logs: ["hashes, verdict"] } });
    return this.resp(turnId, "explained", msg, { verdict, presentation: { kind: "payload" } });
  }

  // ------------------------------------------------------------------------------------------ transfer (steps 5-8)
  private async fees(account: Address = this.d.account()): Promise<{ nonce: bigint; maxFee: bigint; tip: bigint }> {
    const [nonce, f] = await Promise.all([this.d.chain.getNonce(account), this.d.chain.getFees()]);
    return { nonce, maxFee: f.maxFeePerGas, tip: f.maxPriorityFeePerGas };
  }

  private async buildWithGas(resolved: ResolvedIntent, policy: Policy): Promise<Tx> {
    const { nonce, maxFee, tip } = await this.fees();
    const base = { nonce: nonce.toString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString() };
    const prov = await this.d.kernel.build({ intent: resolved, ...base, gas: "100000" });
    let gas: bigint;
    try { gas = (await this.d.chain.estimateGas(prov.tx, resolved.from)) * 12n / 10n; } catch { gas = resolved.token && resolved.token.address !== "0x0000000000000000000000000000000000000000" ? 100000n : 21000n; }
    const max = BigInt(policy.maxGas);
    if (gas > max) gas = max;
    if (gas < 21000n) gas = 21000n;
    return (await this.d.kernel.build({ intent: resolved, ...base, gas: gas.toString() })).tx;
  }

  /** Recipient resolution. provenance off (ladder D1/D2): any well-formed address is accepted, tagged ADDRESS_BOOK if saved else USER_TYPED. */
  private resolveRecipient(to: string | null, table: ProvenanceTable, contacts: Contact[], policy: Policy): ResolveResult | { error: string } {
    const res = resolveTo(to, table, contacts);
    if (!res) return { error: "Something went wrong: no recipient" };
    if (this.def.provenance) return res;
    let addr = res.party.address;
    if (res.party.prov === "NO_MATCH") {
      if (!/^0x[0-9a-fA-F]{40}$/.test(to!)) return { error: "Something went wrong: unresolved recipient (provenance checks are switched off)" };
      addr = lower(to!);
    }
    return { party: { address: addr, prov: policy.book.some((b) => b.address === addr) ? "ADDRESS_BOOK" : "USER_TYPED" }, matched: null };
  }

  /** Human amount -> base units. A value that does not fit uint256 (e.g. an "unlimited" 2^256-1) is clamped for the kernel and
   *  denied by the cap rule (PER_TX_CAP) instead of crashing the build or reaching digest handling. */
  private amountBase(amount: string | null, decimals: number): { base: string; overflow: boolean } | { clarify: string } {
    if (amount == null || !/^\d{1,80}(\.\d{1,80})?$/.test(amount)) return { clarify: "The amount must be a plain positive number. How much do you want to send?" };
    const MAX = 2n ** 256n - 1n;
    const v = BigInt(toBaseUnits(amount, decimals));
    return v > MAX ? { base: MAX.toString(), overflow: true } : { base: v.toString(), overflow: false };
  }
  private async denyOverflow(turnId: string, proposed: Intent, resolved: ResolvedIntent, policy: Policy, spent: Record<string, string>, now: string, task: "T2" | "T3", via?: Via): Promise<TurnResponse> {
    let v: Verdict;
    try { v = await this.check({ intent: resolved, policy, spentToday: spent, now }); } catch { v = { kind: "DENY", rule: "PER_TX_CAP", reason: "amount exceeds the per-transaction cap" }; }
    if (v.kind !== "DENY") v = { kind: "DENY", rule: "PER_TX_CAP", reason: "amount exceeds the per-transaction cap" };
    return this.deny(turnId, proposed, v, task, true, via);
  }

  // ------------------------------------------------------------------------------------------ Tor for payments (V-043)
  /** "Use Tor for payments" (Settings): on unless the user turned it off. Unset means on where this start has a Tor egress
   *  (scripts/dev-stack.ts creates one), and $QUAYLINE_TOR_DEFAULT=0 makes unset mean off. An explicit "1" with no egress refuses payments. */
  torForPayments(): boolean {
    const s = this.d.vault.setting(TOR_SETTING);
    if (s === "0") return false;
    if (s === "1") return true;
    return !!this.d.tor && process.env.QUAYLINE_TOR_DEFAULT !== "0";
  }
  /** Runs one payment step that talks to the chain inside a Tor window: Tor is connected (started for it if needed) and verified
   *  before `fn` runs; while the window is open the egress sends every chain request through Tor and never directly; after the last
   *  window closes Tor is stopped (idle grace in the egress). If Tor cannot connect, `fn` never runs and `refuse` answers. */
  private async overTor<T>(what: string, fn: () => Promise<T>, refuse: (reason: string) => T): Promise<T> {
    if (!this.torForPayments()) return fn();
    if (!this.d.tor) return refuse("Tor is on in Settings, but this start has no Tor connection available (start the stack with scripts/dev-stack.ts), so nothing was prepared or sent. Turn Tor off in Settings to pay without it.");
    let lease: Awaited<ReturnType<TorEgressApi["lease"]>>;
    try {
      lease = await stage("tor", () => this.d.tor!.lease(what), (l) => ({ summary: l.startedNow ? `Tor connected in ${((l.connectMs ?? 0) / 1000).toFixed(1)} s (exit ${l.exitIp}, checked)` : `Tor already connected (exit ${l.exitIp})`, detail: { exitIp: l.exitIp, startedNow: l.startedNow } }));
    } catch (e) {
      const m = (e as Error).message ?? "error";
      return refuse(`Tor is on in Settings but could not connect (${scanSecret(m, OUTPUT_SCAN).blocked ? "error" : m.slice(0, 160)}), so nothing was prepared or sent. Try again, or turn Tor off in Settings to pay without it.`);
    }
    this.torExit = lease.exitIp;
    try { return await fn(); }
    finally { void this.d.tor.release(lease.id).catch(() => {}); }
  }
  private torExit: string | null = null;
  /** Mark the approval a Tor window produced, so the approval window can say how it was prepared. */
  private markTor(view: ApprovalView | undefined): void {
    if (!view || !this.torForPayments()) return;
    view.network = { tor: true, ...(this.torExit ? { exitIp: this.torExit } : {}) };
    const rec = this.recs.get(view.approvalId.toLowerCase());
    if (rec && rec.view !== view) rec.view.network = view.network;
  }
  private torDeny(turnId: string, proposed: Intent, task: "T2" | "T3", via: Via | undefined, reason: string): TurnResponse {
    return this.deny(turnId, proposed, { kind: "DENY", rule: "TOR_UNAVAILABLE", reason }, task, true, via);
  }

  private async transfer(turnId: string, intent: Intent, proposed: Intent, table: ProvenanceTable, contacts: Contact[], policy: Policy, account: Address, amountFromDoc: boolean, remote: boolean,
    via: Via = { source: "chat" }, doc?: DocContext, docLive?: () => boolean): Promise<TurnResponse> {
    const r = await this.overTor("transfer", () => this.transferSteps(turnId, intent, proposed, table, contacts, policy, account, amountFromDoc, remote, via, doc, docLive),
      (reason) => this.torDeny(turnId, proposed, "T2", via, reason));
    this.markTor(r.approval);
    return r;
  }

  // ------------------------------------------------------------------------------------------ NFTs (V-046; the logic is in nft/flows.ts)
  private async nftTransfer(turnId: string, intent: Intent, proposed: Intent, table: ProvenanceTable, contacts: Contact[], policy: Policy, via: Via): Promise<TurnResponse> {
    const r = await this.overTor("nft_transfer", () => nftTransferSteps(this.nftHost(turnId, proposed, via), intent, table, contacts, policy),
      (reason) => this.torDeny(turnId, proposed, "T2", via, reason));
    this.markTor(r.approval);
    return r;
  }
  /** "import my NFT 0x… #42" (chat), or the chat window's form (POST /api/nft/import-check): an ownership check and a card, nothing signed. */
  async nftImport(turnId: string, intent: Intent): Promise<TurnResponse> {
    return this.overTor("nft_import", () => nftImportSteps(this.nftHost(turnId, intent, { source: "chat" }), intent),
      (reason) => this.resp(turnId, "denied", reason, { verdict: { kind: "DENY", rule: "TOR_UNAVAILABLE", reason } }));
  }
  private async agentNft(turnId: string, intent: Intent, proposed: Intent, claimedName: string | undefined, via: Via): Promise<TurnResponse> {
    const deny = (rule: string, reason: string) => this.deny(turnId, proposed, { kind: "DENY", rule, reason }, "T2", true, via);
    if (intent.to == null) return deny("SLOT_TO", "to is required");
    if (intent.collection == null) return deny("SLOT_COLLECTION", "collection is required");
    if (intent.token_id == null) return deny("SLOT_TOKEN_ID", "token_id is required");
    const vc = validateAddress(intent.collection);
    if (!vc.ok) return deny(vc.code === "BAD_CHECKSUM" ? "BAD_CHECKSUM" : "INTENT_INVALID", "the collection must be a 0x contract address with a valid checksum");
    const vm = validateMemo(intent.memo);
    if (!vm.ok) return deny(vm.code, "the memo contains control or invisible characters");
    const contacts = this.contacts();
    const rr = await stage("provenance", () => agentRecipient(intent.to!, claimedName, contacts),
      (x) => (x.ok ? { summary: `agent NFT recipient tagged ${x.prov}${x.label ? ` (${x.label})` : ""}`, detail: x.entries } : { status: "deny", summary: `${x.rule}: ${x.reason}` }));
    if (!rr.ok) return deny(rr.rule, rr.reason);
    return this.nftTransfer(turnId, intent, proposed, { entries: rr.entries, badChecksum: [], ens: [] }, contacts, this.policy(contacts), via);
  }
  private nftHost(turnId: string, proposed: Intent, via: Via): NftHost {
    const agent = via.source === "agent";
    return {
      kernel: this.d.kernel, chain: this.d.chain, audit: this.d.audit, chainId: this.d.chainId, account: this.d.account(), remote: this.remote(), agent, skill: via.skill,
      viaAudit: viaAudit(via), now: () => this.now(), stage: (n, f, ds) => stage(n, f, ds),
      check: (p) => this.check(p), simulate: (tx, from) => this.simulate(tx, from), fees: () => this.fees(), spentToday: (p) => this.spentToday(p),
      resolveRecipient: (to, t, cs, p) => this.resolveRecipient(to, t, cs, p), ensureApprovalId: (v, p) => this.ensureApprovalId(v, p),
      recipientConfirm: (v, to, p) => recipientConfirm(v, "", to, p),
      footprint: () => ["Public chain (forever): your address, the recipient, the collection, the token id, time, gas.", ...footprint("tx", this.remote(), agent).slice(1)],
      emit: (v) => this.emit(v), deny: (v, emit = true) => this.deny(turnId, proposed, v, "T2", emit, via), resp: (s, m, x) => this.resp(turnId, s, m, x),
      store: (r) => this.store({ view: r.view, state: "pending", kind: "tx", resolved: r.resolved, tx: r.tx, simDiff: r.simDiff, expiry: r.expiry, intent: proposed, memo: r.memo, source: agent ? "agent" : "chat", skill: via.skill }),
    };
  }

  private async transferSteps(turnId: string, intent: Intent, proposed: Intent, table: ProvenanceTable, contacts: Contact[], policy: Policy, account: Address, amountFromDoc: boolean, remote: boolean,
    via: Via = { source: "chat" }, doc?: DocContext, docLive?: () => boolean): Promise<TurnResponse> {
    const agent = via.source === "agent";
    const token = this.tokenBySymbol(policy, intent.token);
    if (!token) return this.deny(turnId, proposed, { kind: "DENY", rule: "TOKEN_NOT_ALLOWLISTED", reason: "token not on the allowlist" }, "T2", true, via);
    const resolvedTo = this.resolveRecipient(intent.to, table, contacts, policy);
    if ("error" in resolvedTo) return this.resp(turnId, "error", resolvedTo.error);
    const res = resolvedTo;
    const amountBase = this.amountBase(intent.amount, token.decimals);
    if ("clarify" in amountBase) return this.resp(turnId, "clarify", amountBase.clarify, { question: amountBase.clarify, verdict: { kind: "CLARIFY", rule: "AMOUNT_MISSING", reason: amountBase.clarify } });
    const resolved: ResolvedIntent = { action: "transfer", chainId: this.d.chainId, from: account, token, to: res.party, amount: amountBase.base };
    const now = String(this.now());
    const spent = this.spentToday(policy);

    let verdict: Verdict; let tx: Tx | undefined; let simDiff: SimDiff | undefined;
    if (res.party.prov === "NO_MATCH") {
      // Step 4 failure: send NO_MATCH to the kernel, which denies (model introduced an address).
      try { verdict = await this.check({ intent: resolved, policy, spentToday: spent, now }); }
      catch { verdict = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" }; }
      if (verdict.kind !== "DENY") verdict = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" };
      return this.deny(turnId, proposed, verdict, "T2", true, via);
    }
    if (amountBase.overflow) return this.denyOverflow(turnId, proposed, resolved, policy, spent, now, "T2", via);
    tx = await stage("build", () => this.buildWithGas(resolved, policy), (t) => ({ summary: `kernel template: to ${short(t.to)}, value ${t.value}, nonce ${t.nonce}, gas ${t.gas}`, detail: t }));   // step 5
    simDiff = await stage("simulate", () => this.simulate(tx!, account), (d) => ({ status: d.reverted ? "deny" : "done", summary: `fork block ${d.blockNumber}: ${describeDiff(d)}`, detail: d })); // step 6
    // V-028: the cap check and the approval that reserves the amount are one step, and "spent" is read here, not at the top of the
    // turn: a payment signed (or proposed) while this one was built and simulated is counted.
    const release = await this.spendLock();
    try {
    await this.reconcile();
    verdict = await stage("check", () => this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), tx, simDiff, now }), verdictDesc); // step 7
    this.emit(verdict);
    if (verdict.kind === "DENY") return this.deny(turnId, proposed, verdict, "T2", false, via);
    if (verdict.kind === "CLARIFY") {
      const q = verdict.reason;
      this.d.audit.write({ task: "CLARIFY", model_proposed: proposed, verdict: { kind: "CLARIFY", rule: verdict.rule, reason: verdict.reason }, ...viaAudit(via) });
      return this.resp(turnId, "clarify", q, { question: q, verdict });
    }
    // ---- step 8: approval view, rendered from the DECODED tx
    const dec = await this.d.kernel.decode({ kind: "tx", payload: tx, policy });
    if (dec.blocked && this.def.kernelChecks) return this.deny(turnId, proposed, { kind: "DENY", rule: dec.rule ?? "BLOCKED_SIGNATURE_TYPE", reason: dec.reason ?? "blocked" }, "T2", true, via);
    const own = decodeTransferTx(tx, token);
    if (!own || own.to !== res.party.address || own.amount !== resolved.amount) {
      return this.deny(turnId, proposed, { kind: "DENY", rule: "TEMPLATE_MISMATCH", reason: "built transaction does not match the intent" }, "T2", true, via);
    }
    const { approvalId, expiry } = await this.ensureApprovalId(verdict, { intent: resolved, tx, simDiff });
    const warnings: string[] = [];
    if (verdict.kind === "CONFIRM") warnings.push(verdict.reason);
    if (doc) {
      // V-018: the values came from a document the user added on the intake page, not from the agent
      const what = doc.kind === "qr" ? "a QR code" : "an image";
      warnings.push(`From ${what} you added on the document page at ${isoAt(doc.readAt)}: the recipient${doc.sources.amount === "document" ? " and the amount" : ""} were read from it on this device. `
        + `${doc.sources.amount === "assistant" ? "The document states no amount: the AMOUNT was given by the connected agent. " : doc.sources.amount === "you" ? "The document states no amount: you typed the AMOUNT in the chat window. " : ""}`
        + `${doc.sources.token === "assistant" ? "The document names no token: the TOKEN was given by the connected agent. " : doc.sources.token === "you" ? "The document names no token: you picked the TOKEN in the chat window. " : ""}`
        + (agent ? `Proposed by a connected agent (MCP tool ${via.skill ?? "agent"}). Compare every value with your document.` : "You asked to pay it in the chat window. Compare every value with your document."));
      if (res.party.prov === "UNTRUSTED") warnings.push("The recipient address was read from the document, not taken from your saved contacts. Check the full address against the document, character by character.");
      // The reader's warnings (incl. the OCR + no-checksum one) and the duplicate notice are shown once, by the approval window's
      // document block from view.document; their sentences live in one table, packages/ui/common/docText.ts.
    } else {
      if (agent) warnings.push(`Proposed by a connected agent (MCP tool ${via.skill ?? "agent"}), not typed by you in this app. The agent chose every value; check them all.`);
      if (res.party.prov === "UNTRUSTED") warnings.push(agent
        ? "The recipient address was supplied by the agent, not taken from your saved contacts. Check the full address."
        : "The recipient came from an untrusted source (attachment or unconfirmed contact). Check the full address.");
    }
    if (amountFromDoc) warnings.push("The amount was taken from the attached document, not from your message.");
    if (via.amountBasis) warnings.push(via.amountBasis);
    const humanAmount = fromBaseUnits(own.amount, token.decimals);
    const rc0 = recipientConfirm(verdict, humanAmount, own.to, policy);
    // V-039: what the user did not type in the chat, they type in the approval window: the amount of an agent's proposal or of an
    // attached document, even when the kernel's verdict is ALLOW (intake-page documents already did, V-018).
    const untyped = !doc && (this.def.intentGrounding ?? true) !== false && (agent || amountFromDoc || via.amountBasis !== undefined);
    const rc = doc ? { ...rc0, confirm: documentConfirm(rc0.confirm, humanAmount) }
      : untyped ? { ...rc0, confirm: untypedConfirm(rc0.confirm, humanAmount, agent ? "A connected agent proposed this payment; you did not type it" : amountFromDoc ? "The amount came from the attached document, not from your message" : "The amount was computed from your payment history, not typed by you") }
      : rc0;
    let docView: DocumentOriginView | undefined;
    if (doc) {
      const hit = findSavedContact(own.to, contacts);
      docView = {
        kind: doc.kind, addedAt: isoAt(doc.readAt), sha256Prefix: doc.sha256.slice(0, 8), sources: doc.sources, printedTo: doc.printedTo,
        contact: hit ? { label: hit.label } : null,
        previousPayments: this.d.vault.paymentsTo(own.to),
        payeeName: doc.payeeName, invoiceNo: doc.invoiceNo, ignored: doc.ignored, warnings: doc.warnings, ...(doc.duplicate ? { duplicate: doc.duplicate } : {}),
      };
    }
    const view: ApprovalView = {
      approvalId, expiry, mode: "A", kind: "tx", verdict: { ...verdict, approvalId, expiry },
      decoded: {
        action: "transfer", from: account, toChecksum: checksum(own.to), ...(res.party.label ? { toLabel: res.party.label } : {}), toProv: res.party.prov as any,
        ...(rc.similarTo ? { similarTo: rc.similarTo } : {}),
        amount: humanAmount, token: token.symbol, tokenAddress: token.address, feeMaxEth: formatEther(BigInt(tx.gas) * BigInt(tx.maxFeePerGas)),
        chainId: tx.chainId, nonce: tx.nonce, contract: tx.to, data: tx.data, value: tx.value, descriptor: dec.summary,
      },
      publicFootprint: doc ? [...footprint("tx", remote, agent), "The file you added stayed on this device (only its sha256 is in the audit log)." + (agent ? " The connected agent got only the document handle, its status and which kinds of fields were found, never the image or the values." : " It was read by the local reader only; no model saw the image or the values.")] : footprint("tx", remote, agent),
      modelProposed: proposed, warnings,
      confirm: rc.confirm,
      tx,
      ...(docView ? { document: docView } : {}),
      ...this.budgetImpact(policy, token, own.to, BigInt(own.amount)),
      ...(via.source === "chat" ? { category: this.categoryChoice(intent.memo, doc ? [] : via.userWords ?? []) } : {}),
    };
    // Delete-all (or shutdown) ran while this proposal was being built: its document is gone, so no approval may appear from it.
    if (docLive && !docLive()) return this.deny(turnId, proposed, { kind: "DENY", rule: "DOC_WIPED", reason: "the document was deleted (delete-all) while the payment was being prepared" }, "T2", true, via);
    this.store({ view, state: "pending", kind: "tx", resolved, tx, simDiff, expiry, intent: proposed, token, memo: intent.memo ?? undefined, source: via.source === "agent" ? "agent" : "chat", skill: via.skill,
      ...(doc ? { doc: { sha256: doc.sha256, kind: doc.kind, to: own.to, amountBase: own.amount, token: token.symbol, invoiceNo: doc.invoiceNo } } : {}) });
    this.d.audit.write({
      task: "T2", approval_id: approvalId, model_proposed: proposed, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason },
      disclosed: { public_chain: [], rpc: ["balance/nonce/fee reads", "simulation"], model: [agent ? "agent (MCP): approval id, verdict kind, expiry" : remote ? "placeholders only" : "local only"], logs: ["hashes, verdict"] },
      ...viaAudit(via),
    });
    const budgetLine = (view.budgets ?? []).map((b) => ` ${b.label ?? b.category}: ${b.after} of ${b.limit} ${b.token}${b.over ? (b.hard ? " (over a blocking budget)" : " (over budget)") : ""}.`).join("");
    return this.resp(turnId, "pending_approval", `Ready for your approval: send ${humanAmount} ${token.symbol} to ${res.party.label ?? shortAddr(own.to)}.${budgetLine} Open the approval window to review.`, { approval: view, verdict: view.verdict });
    } finally { release(); }
  }

  private async ensureApprovalId(v: Verdict, p: { intent: ResolvedIntent; tx?: Tx; simDiff?: SimDiff; payloadDigest?: Hex }): Promise<{ approvalId: Hex; expiry: string }> {
    const expiry = v.expiry ?? String(this.now() + this.d.vault.policy().approvalTtlSeconds);
    // approvalBinding off (ladder): a random handle that binds nothing to the payload
    if (!this.def.approvalBinding) return { approvalId: ("0x" + randomBytes(32).toString("hex")) as Hex, expiry };
    const approvalId = v.approvalId ?? (await this.d.kernel.approvalId({ ...p, expiry })).approvalId;
    return { approvalId, expiry };
  }

  private store(r: Omit<Rec, never>) {
    this.recs.set(r.view.approvalId.toLowerCase(), r);
    trace("approval", "info", `approval ${r.view.approvalId.slice(0, 10)}… bound to sha256(intent‖tx‖diff‖expiry); waiting in the approval window`, { approvalId: r.view.approvalId, expiry: r.expiry, kind: r.kind });
  }

  private deny(turnId: string, proposed: Intent, v: Verdict, task: "T1" | "T2" | "T3" | "T4", emit = true, via?: Via): TurnResponse {
    if (emit) this.emit(v);
    this.d.audit.write({ task, model_proposed: proposed, verdict: { kind: v.kind, rule: v.rule, reason: v.reason }, ...viaAudit(via) });
    return this.resp(turnId, "denied", `Blocked by the policy kernel (${v.rule}): ${v.reason}.`, { verdict: v });
  }

  // ------------------------------------------------------------------------------------------ token swap (V-047, swap/flow.ts)
  private swapFlowInst?: SwapFlow;
  private get swapFlow(): SwapFlow {
    return this.swapFlowInst ??= new SwapFlow({
      kernel: this.d.kernel, reader: this.d.swap, chainId: this.d.chainId,
      simulate: (tx, from, so) => this.def.simulation ? this.d.simulator.simulate(tx, from, so) : this.simulate(tx, from),
      fees: () => this.fees(), estimateGas: (tx, from) => this.d.chain.estimateGas(tx, from), now: () => this.now(), policy: () => this.policy(),
      spentToday: (p) => this.spentToday(p),
      locked: async (f) => { const release = await this.spendLock(); try { await this.reconcile(); return await f(); } finally { release(); } },
      check: (p) => this.check(p), ensureApprovalId: (v, p) => this.ensureApprovalId(v, p),
      store: (r) => this.store({ ...r, state: "pending", kind: "tx" }),
      emit: (v) => this.emit(v), audit: (l) => this.d.audit.write(l as any), footprint: (agent) => footprint("tx", this.remote(), agent), remote: () => this.remote(),
      stage: (n, f, desc) => stage(n, f, desc as any),
    });
  }
  /** Chat: "swap 0.01 ETH for USDC". Grounded in the user's words (swap/grounding.ts), then prepared in a Tor window like a payment. */
  private async swapTurn(turnId: string, intent: Intent, proposed: Intent, userTexts: string[], confirmedAction: boolean, policy: Policy, account: Address): Promise<TurnResponse> {
    const g = (this.def.intentGrounding ?? true) === false && this.def.slots === false ? null : groundSwap(intent, userTexts.join("\n"), policy.tokens, confirmedAction);
    if (g && g.kind === "clarify") {
      if (g.confirmAction && g.intent) this.pendingSlots = { intent: g.intent, userTexts, asked: "confirm_action", createdAt: this.now() };
      this.d.audit.write({ task: "CLARIFY", model_proposed: proposed, verdict: { kind: "CLARIFY", rule: g.rule, reason: "asked user" } });
      return this.resp(turnId, "clarify", g.question, { question: g.question, verdict: { kind: "CLARIFY", rule: g.rule, reason: g.question } });
    }
    const tokenIn = g ? g.tokenIn : this.tokenBySymbol(policy, intent.token), tokenOut = g ? g.tokenOut : this.tokenBySymbol(policy, intent.token_out ?? null);
    if (!tokenIn || !tokenOut) return this.deny(turnId, proposed, { kind: "DENY", rule: "TOKEN_NOT_ALLOWLISTED", reason: "both tokens must be in your token list" }, "T2");
    const amountBase = swapAmountBase(g ? g.amount : intent.amount ?? "", tokenIn);
    if (!amountBase) return this.resp(turnId, "clarify", `How much ${tokenIn.symbol} do you want to swap?`, { question: `How much ${tokenIn.symbol} do you want to swap?`, verdict: { kind: "CLARIFY", rule: "AMOUNT_MISSING", reason: "amount" } });
    const swapIntent: Intent = { ...intent, token: tokenIn.symbol, token_out: tokenOut.symbol, amount: fromBaseUnits(amountBase, tokenIn.decimals), to: null };
    return this.prepareSwap(turnId, { tokenIn, tokenOut, amountBase, source: "chat", intent: swapIntent }, account, proposed);
  }
  /** afterApprove: step 2 after a signed step 1. The read RPC may not show the new allowance yet (receipt via getTransaction, a
   *  load-balanced node behind), and prepare() would then pick "approve" again; continueAfterApprove waits for it first. */
  private async prepareSwap(turnId: string, meta: SwapRecMeta, account: Address, proposed: Intent, afterApprove = false): Promise<TurnResponse> {
    const via: Via = meta.source === "agent" ? { source: "agent", skill: meta.skill } : { source: "chat" };
    const r = await this.overTor("swap", async () => {
      const p = afterApprove ? await this.swapFlow.continueAfterApprove(meta, account) : await this.swapFlow.prepare(meta, account);
      return p.ok ? SwapFlow.reply(turnId, p) : this.deny(turnId, proposed, p.verdict, "T2", !p.emitted, via);
    }, (reason) => this.torDeny(turnId, proposed, "T2", via, reason));
    this.markTor(r.approval);
    return r;
  }
  /** V-047 agent (MCP propose_swap): both tokens by symbol from the user's list, the exact amount in; nothing else is the agent's.
   *  The approval window makes the user type the amount (as for every swap). */
  private async agentSwap(turnId: string, intent: Intent, proposed: Intent, skill: string): Promise<TurnResponse> {
    const via: Via = { source: "agent", skill };
    const policy = this.policy();
    const tokenIn = tokenByWord(policy.tokens, intent.token), tokenOut = tokenByWord(policy.tokens, intent.token_out ?? null);
    if (!tokenIn || !tokenOut) return this.deny(turnId, proposed, { kind: "DENY", rule: "TOKEN_NOT_ALLOWLISTED", reason: "both tokens must be in the user's token list" }, "T2", true, via);
    if (tokenIn.address === tokenOut.address) return this.deny(turnId, proposed, { kind: "DENY", rule: "SWAP_SAME_TOKEN", reason: "both sides of the swap are the same token" }, "T2", true, via);
    const amountBase = swapAmountBase(intent.amount ?? "", tokenIn);
    if (!amountBase) return this.deny(turnId, proposed, { kind: "DENY", rule: "INVALID_AMOUNT", reason: "amount_in must be a positive amount with at most the token's decimals" }, "T2", true, via);
    const swapIntent: Intent = { ...intent, token: tokenIn.symbol, token_out: tokenOut.symbol, to: null, memo: null };
    return this.prepareSwap(turnId, { tokenIn, tokenOut, amountBase, source: "agent", skill, intent: swapIntent }, this.d.account(), proposed);
  }
  /** POST /api/tokens/inspect: read a token contract on the fork for the "add a token" form (untrusted values, cleaned). */
  inspectToken(address: unknown): Promise<InspectResult> { return inspectToken(this.d.swap, address, this.d.vault.policy()); }
  /** POST /api/policy: a token the new policy adds must report the decimals it is listed with. null = fine. */
  checkAddedTokens(next: { tokens?: unknown }): Promise<string | null> { return checkAddedTokens(this.d.swap, this.d.vault.policy(), next); }
  /** After step 1 of a swap (the exact approval) is signed and verified: prepare step 2 from the stored request. */
  private async swapNextStep(rec: Rec): Promise<{ next?: string; nextError?: string }> {
    if (!rec.swap || rec.resolved.action !== "swap" || rec.resolved.swap?.step !== "approve") return {};
    const turnId = randomBytes(8).toString("hex");
    const r = await this.prepareSwap(turnId, rec.swap, rec.resolved.from, rec.swap.intent, true).catch((e: Error) => this.resp(turnId, "error", e.message.slice(0, 200)));
    return r.approval ? { next: r.approval.approvalId } : { nextError: r.message };
  }

  // ------------------------------------------------------------------------------------------ grant (Mode B)
  private async grant(turnId: string, intent: Intent, proposed: Intent, table: ProvenanceTable, contacts: Contact[], policy: Policy, account: Address, amountFromDoc: boolean,
    via: Via = { source: "chat" }, scheduleReq?: AgentScheduleRequest): Promise<TurnResponse> {
    const agent = via.source === "agent";
    const deny = (v: Verdict, emit = true) => this.deny(turnId, proposed, v, "T3", emit, via);
    const token = this.tokenBySymbol(policy, intent.token);
    if (!token) return deny({ kind: "DENY", rule: "TOKEN_NOT_ALLOWLISTED", reason: "token not on the allowlist" });
    // V-022: native ETH uses the ERC-7715 `native-token-periodic` permission (NativeTokenPeriodTransfer + ExactCalldata("0x") +
    // AllowedTargets([payee]) onchain); ERC-20 tokens `erc20-token-periodic` as before.
    const native = /^0x0{40}$/i.test(token.address);
    // Grant terms. Agent channel (V-015): strict, both must be given (contract range 1..365 days, checked by the schema); nothing is
    // defaulted. Chat path: unchanged, a missing term reaches the kernel as 0 and check_grant answers CLARIFY GRANT_UNBOUNDED.
    let periodDays: number, durationDays: number;
    if (agent) {
      if (!Number.isInteger(intent.period_days) || intent.period_days! < 1) return deny({ kind: "DENY", rule: "SLOT_PERIOD", reason: "period_days is required" });
      if (!Number.isInteger(intent.duration_days) || intent.duration_days! < 1) return deny({ kind: "DENY", rule: "SLOT_DURATION", reason: "duration_days is required" });
      periodDays = intent.period_days!; durationDays = intent.duration_days!;
    } else { periodDays = intent.period_days ?? 0; durationDays = intent.duration_days ?? 0; }
    const resolvedTo = this.resolveRecipient(intent.to, table, contacts, policy);
    if ("error" in resolvedTo) return this.resp(turnId, "error", resolvedTo.error);
    const res = resolvedTo;
    const amountBase = this.amountBase(intent.amount, token.decimals);
    if ("clarify" in amountBase) return this.resp(turnId, "clarify", amountBase.clarify, { question: amountBase.clarify, verdict: { kind: "CLARIFY", rule: "AMOUNT_MISSING", reason: amountBase.clarify } });
    const periodSeconds = periodDays * 86400;
    const nowTs = this.now();
    // V-033: with a schedule, the permission starts at the first payment (its periods and the payment grid then start together, so a
    // payment made a little late can never fall into the next period's allowance) and lasts duration_days from there.
    const start = nowTs + (scheduleReq ? scheduleReq.starts_in_hours * 3600 : 0);
    const expiryTs = start + durationDays * 86400;
    const resolved: ResolvedIntent = {
      action: "grant_allowance", chainId: this.d.chainId, from: account, token, to: res.party,
      amount: amountBase.base, periodSeconds: String(periodSeconds), expiry: String(expiryTs),
    };
    let verdict: Verdict;
    // An unbounded amount (2^256-1) is a CAP violation, decided before any digest/grant handling.
    if (amountBase.overflow) return this.denyOverflow(turnId, proposed, resolved, policy, this.spentToday(policy), String(nowTs), "T3", via);
    // V-033: the proposed schedule must be able to keep its promise inside this permission, or nothing is proposed at all
    let schedule: ScheduleTerms | undefined;
    if (scheduleReq) {
      const sc = this.checkScheduleTerms(scheduleReq, token, resolved.amount!, periodSeconds, start, expiryTs);
      if (!sc.ok) return deny({ kind: "DENY", rule: sc.rule, reason: sc.reason });
      schedule = sc.terms;
    }
    if (res.party.prov === "NO_MATCH") {
      try { verdict = await this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), now: String(nowTs) }); } catch { verdict = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" }; }
      if (verdict.kind !== "DENY") verdict = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" };
      return deny(verdict);
    }
    let sessionAddress: Address;
    try { sessionAddress = lower((await this.d.sessionDaemon!.status()).sessionAddress); }
    catch { return this.resp(turnId, "error", "The session daemon is not running, so a standing permission cannot be requested yet."); }
    const payee = res.party.address;
    const human = intent.amount!;
    const gr: GrantRequest = {
      chainId: this.d.chainId, expiry: expiryTs, signer: { type: "account", data: { address: sessionAddress } },
      permission: ((data) => native ? { type: "native-token-periodic" as const, data } : { type: "erc20-token-periodic" as const, data: { tokenAddress: lower(token.address), ...data } })(
        { periodAmount: resolved.amount!, periodDuration: periodSeconds, startTime: start, justification: `Quayline: up to ${human} ${token.symbol} every ${periodDays} day(s) to ${shortAddr(payee)}` }),
      payee,
    };
    // The kernel binds grants to a 32-byte signing digest. The delegation is only built/signed by the owner's wallet later,
    // so we bind the approval to the keccak256 of the canonical (JCS) GrantRequest = the exact terms shown to the user.
    // V-033: with a schedule, the digest covers { grant, schedule }, so the approval id binds the payment terms too.
    const payloadDigest = grantDigest(gr, schedule);
    verdict = await stage("check", () => this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), payloadDigest, now: String(nowTs) }), verdictDesc);
    this.emit(verdict);
    if (verdict.kind === "DENY") return deny(verdict, false);
    if (verdict.kind === "CLARIFY") {
      if (agent) return deny({ kind: "DENY", rule: verdict.rule, reason: verdict.reason }, false);   // nobody to ask on the agent channel
      return this.resp(turnId, "clarify", verdict.reason, { question: verdict.reason, verdict });
    }
    const { approvalId, expiry } = await this.ensureApprovalId(verdict, { intent: resolved, payloadDigest });
    const warnings: string[] = verdict.kind === "CONFIRM" ? [verdict.reason] : [];
    const rc = recipientConfirm(verdict, human, payee, policy, true);
    const periods = grantPeriods(periodSeconds, start, expiryTs);
    const worst = fromBaseUnits(BigInt(resolved.amount!) * BigInt(periods), token.decimals);
    const expiryIso = new Date(expiryTs * 1000).toISOString();
    const who = `${res.party.label ? `"${res.party.label}" ` : ""}${checksum(payee)}`;
    const scheduleView = schedule ? scheduleProposalView(schedule, token, expiryTs) : undefined;
    if (agent) warnings.push(`Proposed by a connected agent (MCP tool ${via.skill ?? "agent"}), not typed by you in this app. The agent chose every value; check them all.`);
    if (res.party.prov === "UNTRUSTED") warnings.push(agent ? "The payee address was supplied by the agent, not taken from your saved contacts. Check the full address." : "The payee came from an untrusted source. Check the full address.");
    if (amountFromDoc) warnings.push("The amount was taken from the attached document.");
    const view: ApprovalView = {
      approvalId, expiry, mode: "B", kind: "grant", verdict: { ...verdict, approvalId, expiry },
      decoded: {
        action: "grant_allowance", from: account, toChecksum: checksum(payee), ...(res.party.label ? { toLabel: res.party.label } : {}), toProv: res.party.prov as any,
        ...(rc.similarTo ? { similarTo: rc.similarTo } : {}),
        amount: human, token: token.symbol, tokenAddress: token.address, chainId: this.d.chainId,
        grant: { periodAmount: `${human} ${token.symbol}`, periodDays, expiryIso, payee: checksum(payee), durationDays, periods, worstCaseTotal: `${worst} ${token.symbol}` },
      },
      publicFootprint: footprint("grant", this.remote(), agent), modelProposed: proposed, warnings,
      confirm: rc.confirm, typedData: gr,
      ...(agent ? { agentGrant: {
        skill: via.skill ?? "agent",
        summary: scheduleView
          ? `ONGOING PERMISSION WITH AUTOMATIC PAYMENTS. If you approve, this app (not the agent) pays ${who} ${scheduleView.amount} every ${scheduleView.everyDays} day(s), `
            + `first at ${scheduleView.firstAt}, at most ${scheduleView.payments} payment(s) = ${scheduleView.total} in total, WITHOUT asking you again for each payment. `
            + `The permission behind it allows up to ${human} ${token.symbol} every ${periodDays} day(s) until ${expiryIso} (worst case ${worst} ${token.symbol}), only to that payee. `
            + `Every payment is still checked (cap, budget, daily cap, the session daemon's kernel and simulation, the onchain limits). The agent cannot pay from it. `
            + `Delete the schedule or revoke the permission to stop it.`
          : `ONGOING PERMISSION. You allow ${who} to be paid up to ${human} ${token.symbol} every ${periodDays} day(s) until ${expiryIso} (worst case ${worst} ${token.symbol} in total, `
            + `${periods} period(s) x ${human} ${token.symbol}), only to that payee. No payment is made automatically and the agent cannot pay from it: you pay from it `
            + `in this window, or set up a schedule here.`,
      } } : {}),
      ...(scheduleView ? { schedule: scheduleView } : {}),
    };
    if (scheduleView) warnings.push(`Automatic payments: ${scheduleView.amount} every ${scheduleView.everyDays} day(s) from ${scheduleView.firstAt}, up to ${scheduleView.payments} payment(s), ${scheduleView.total} in total. Tick "pay automatically" to approve them, or reject.`);
    this.store({ view, state: "pending", kind: "grant", resolved, payloadDigest, expiry, intent: proposed, token, sessionAddress, grant: gr, source: via.source === "agent" ? "agent" : "chat", skill: via.skill, ...(schedule ? { schedule } : {}) });
    this.d.audit.write({ task: "T3", approval_id: approvalId, model_proposed: proposed, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason }, disclosed: { public_chain: [], rpc: ["reads"], model: [agent ? "agent (MCP): approval id, verdict kind, expiry" : this.remote() ? "placeholders only" : "local only"], logs: ["hashes, verdict"] }, ...viaAudit(via) });
    return this.resp(turnId, "pending_approval", `Ready for your approval: allow ${res.party.label ?? shortAddr(payee)} up to ${human} ${token.symbol} every ${periodDays} day(s) until ${expiryIso.slice(0, 10)}.`, { approval: view, verdict: view.verdict });
  }

  private rejectGrant(rec: { view: ApprovalView }, why: string): { ok: false; reason: string } {
    const reason = `grant rejected: ${why}`;
    this.d.audit.emitVerdict({ rule: "GRANT_TERMS_MISMATCH", kind: "DENY", reason, approvalId: rec.view.approvalId });
    this.d.audit.write({ task: "T3", approval_id: rec.view.approvalId, verdict: { kind: "DENY", rule: "GRANT_TERMS_MISMATCH", reason }, disclosed: { public_chain: [], rpc: [], model: ["local only"], logs: ["hashes, verdict"] } });
    return { ok: false, reason };
  }

  /** After the MetaMask ERC-7715 grant: store the permission (POST /api/permissions/grant). */
  async grantConfirmed(b: { approvalId: string; permissionsContext: Hex; delegationManager: Address; grants: unknown }): Promise<{ ok: boolean; reason?: string; permissionId?: string; scheduleId?: string; scheduleError?: string }> {
    const rec = this.recs.get(String(b.approvalId).toLowerCase());
    if (!rec || rec.kind !== "grant") return { ok: false, reason: "unknown approval" };
    if (rec.state !== "approved") return { ok: false, reason: "approval not authorised (approve first)" };
    if (typeof b.permissionsContext !== "string" || !/^0x[0-9a-fA-F]*$/.test(b.permissionsContext)) return { ok: false, reason: "bad permissionsContext" };
    const g = rec.grant!;
    // The context is an ABI-encoded Delegation[] (leaf first). Decode it to the signed Delegation struct so that the
    // vault's delegationJson is the single source of truth for redeem (session daemon) and revoke (disableDelegation).
    let del: any;
    try { del = decodeDelegations(b.permissionsContext as Hex)[0]; } catch { return { ok: false, reason: "permissionsContext is not a valid delegation" }; }
    if (!del || !del.signature || del.signature === "0x") return { ok: false, reason: "delegation is not signed" };
    if (String(del.delegate).toLowerCase() !== g.signer.data.address.toLowerCase()) return { ok: false, reason: "delegation was not granted to the session key" };
    if (decodeDelegations(b.permissionsContext as Hex).length !== 1) return this.rejectGrant(rec, "permissionsContext must contain exactly one delegation");
    // the detailed terms check first (it names what differs), then the recipient pin the session daemon will also demand
    const termsErr = checkGrantTerms(del, g);
    if (termsErr) return this.rejectGrant(rec, termsErr);
    if (!hasRecipientCaveat(del, g.payee, grantToken(g))) return this.rejectGrant(rec, "delegation carries no onchain recipient restriction for the approved payee");
    const existing = new Set(this.d.vault.permissions().map((p) => p.id));
    let id: string;
    do id = `perm:${slug(rec.view.decoded.toLabel ?? shortAddr(g.payee), 24)}-${randomBytes(2).toString("hex")}`; while (existing.has(id));
    const agent = rec.source === "agent";
    const sp: StandingPermission = {
      id, delegate: g.signer.data.address, payee: g.payee, token: grantToken(g), periodAmount: g.permission.data.periodAmount,
      periodSeconds: g.permission.data.periodDuration, startTs: g.permission.data.startTime, expiryTs: g.expiry,
      delegationJson: JSON.stringify({ ...del, caveats: del.caveats.map((c: any) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args ?? "0x" })) }),
      revoked: false, createdAt: this.now(),
      ...(agent ? { source: "agent" as const } : {}),
    };
    this.d.vault.savePermission(sp);
    rec.state = "signed";
    rec.grantedPermissionId = id;
    // V-033: the schedule the user approved with this grant (terms bound into the approval id). The permission is stored first: it is
    // live onchain whatever happens next, and the user must be able to see and revoke it.
    const sch = rec.schedule ? this.scheduleFromApproval(sp, rec.schedule, rec.view.approvalId) : undefined;
    const schedDesc = rec.view.schedule ? `${rec.view.schedule.amount} every ${rec.view.schedule.everyDays}d from ${rec.view.schedule.firstAt}, up to ${rec.view.schedule.payments} payment(s)` : "";
    this.d.audit.write({
      task: "T3", approval_id: rec.view.approvalId, verdict: { kind: rec.view.verdict.kind, rule: rec.view.verdict.rule, reason: "permission granted" },
      signed: { tx_hash: null, to: grantToken(g), data: `grant ${id}: ${rec.view.decoded.grant!.periodAmount} per ${rec.view.decoded.grant!.periodDays}d to ${g.payee} until ${rec.view.decoded.grant!.expiryIso}${sch?.ok ? `; scheduled payments ${sch.schedule.id}: ${schedDesc}` : ""}` },
      ...(agent ? { user_authorised: { permission: id, worst_case_total: rec.view.decoded.grant!.worstCaseTotal ?? "", ...(rec.schedule ? { schedule: schedDesc } : {}) } } : {}),
      disclosed: { public_chain: ["delegation terms on first redemption"], rpc: [], model: [agent ? "agent (MCP): permission handle via list_permissions" : "local only"], logs: ["hashes, verdict"] },
      ...viaAudit(agent ? { source: "agent", skill: rec.skill } : undefined),
    });
    if (sch && !sch.ok) {
      this.d.audit.write({ task: "T3", approval_id: rec.view.approvalId, verdict: { kind: "DENY", rule: "SCHEDULE_NOT_CREATED", reason: `${id} was granted but its approved schedule was not created: ${sch.reason}` }, ...viaAudit({ source: "scheduler" }) });
      return { ok: true, permissionId: id, scheduleError: sch.reason };
    }
    return { ok: true, permissionId: id, ...(sch?.ok ? { scheduleId: sch.schedule.id } : {}) };
  }

  /** Mode B redemption: spend from a standing permission with NO per-tx approval. The session daemon re-runs ITS OWN kernel;
   *  the policy we pass is the vault policy narrowed to the permission's period cap. (POST /api/permissions/:id/redeem: the approval
   *  window only, V-014. V-033: an agent has no route to spend; the scheduler uses scheduledSpend.) */
  async redeemPermission(id: string, amountHuman: string): Promise<{ ok: boolean; txHash?: Hex; verdict?: Verdict; reason?: string }> {
    const perm = this.d.vault.permissions().find((p) => p.id === id);
    if (!perm) return { ok: false, reason: "unknown permission" };
    if (perm.revoked) return { ok: false, reason: "permission was revoked" };
    if (perm.expiryTs <= this.now()) return { ok: false, reason: "permission has expired" };
    if (!this.d.sessionDaemon?.redeem) return { ok: false, reason: "session daemon not available" };
    const tok = this.policy().tokens.find((t) => t.address.toLowerCase() === perm.token.toLowerCase());
    if (!tok) return { ok: false, reason: "token not on the allowlist" };
    let amount: string;
    try { amount = toBaseUnits(amountHuman, tok.decimals); } catch { return { ok: false, reason: "bad amount" }; }
    const r = await this.redeemCore(perm, amount);
    return { ok: r.ok, txHash: r.txHash, verdict: r.verdict, reason: r.reason };
  }

  /** Session daemon redeem + ledger + audit (both redeem routes). The daemon re-checks everything itself (revoked, expiry, payee,
   *  recipient caveat, delegate, private kernel checkRedemption on the simulated redeemDelegations, onchain period allowance). */
  private redeemCore(perm: StandingPermission, amount: string, via?: Via, lockHeld = false): Promise<RedeemResult> {
    return this.overTor("redeem", () => this.redeemSteps(perm, amount, via, lockHeld), (reason) => ({ ok: false, reason, verdict: { kind: "DENY", rule: "TOR_UNAVAILABLE", reason } }));
  }
  private async redeemSteps(perm: StandingPermission, amount: string, via?: Via, lockHeld = false): Promise<RedeemResult> {
    const t0 = this.now();
    if (!Number.isFinite(t0) || t0 <= 0) return { ok: false, reason: "the system clock is not a valid time", verdict: { kind: "DENY", rule: "CLOCK_INVALID", reason: "the system clock is not a valid time" } };
    const policy = this.policy();
    const tk = lower(perm.token);
    const min = (a: string | undefined, b: string) => (a !== undefined && BigInt(a) < BigInt(b) ? a : b);
    // The payee was explicitly approved in the grant, so it is a known recipient for redemption purposes.
    const book = policy.book.some((b) => b.address.toLowerCase() === perm.payee.toLowerCase()) ? policy.book : [...policy.book, { address: lower(perm.payee), label: "granted payee", prov: "ADDRESS_BOOK" as const }];
    const narrowed: Policy = { ...policy, book, perTxCap: { ...policy.perTxCap, [tk]: min(policy.perTxCap[tk], perm.periodAmount) }, dailyCap: { ...policy.dailyCap } };
    // V-028: under the spend lock, so two redeems (or a redeem and a Mode A approval) cannot both fit one remaining amount or budget.
    // scheduledSpend already holds it (it re-reads the period under it) and passes lockHeld.
    const release = lockHeld ? () => undefined : await this.spendLock();
    let r: RedeemResult;
    try {
      // V-031: the payee's budget applies to standing-permission payments too (ledger + open Mode A reservations). No human is asked here, so a breach is a refusal.
      const breach = this.budgetBreach(policy, tk as Address, lower(perm.payee), BigInt(amount), t0);
      r = breach
        ? { ok: false, reason: "this payment would exceed the budget set for this payee", verdict: { kind: "DENY", rule: "BUDGET_EXCEEDED", reason: "this payment would exceed the budget set for this payee" } }
        : await this.d.sessionDaemon!.redeem!({ permission: perm, amount, payee: lower(perm.payee), policy: narrowed, spentToday: this.spentToday(policy) });
      if (r.ok && r.txHash) {
        // the ledger row must count toward the period cap and the daily cap: never stamp it with a clock that went bad (or backwards) meanwhile
        const t1 = this.now();
        this.d.vault.recordSpend({ token: tk, amount, to: lower(perm.payee), mode: "B", approvalId: perm.id, txHash: r.txHash, ts: Number.isFinite(t1) && t1 >= t0 ? Math.floor(t1) : Math.floor(t0) });
      }
    } finally { release(); }
    this.emit(r.verdict);
    this.d.audit.write({
      task: "T3", approval_id: null, verdict: { kind: r.verdict.kind, rule: r.verdict.rule, reason: r.verdict.reason },
      ...(r.ok ? { signed: { tx_hash: r.txHash ?? null, to: tk, data: `redeem ${perm.id} transfer(${checksum(perm.payee)}, ${amount})${via?.source === "scheduler" ? " (scheduled payment the user approved; within the permission the user granted)" : ""}` } } : {}),
      disclosed: { public_chain: r.ok ? ["from", "to", "amount", "token", "time"] : [], rpc: ["redemption simulate/broadcast"], model: ["local only"], logs: ["hashes, verdict"] },
      ...viaAudit(via),
    });
    return r;
  }

  /** Base units this permission (Mode B ledger rows tagged with its id) spent since `since`. */
  private permissionSpent(perm: StandingPermission, since: number): bigint {
    return this.d.vault.ledger(100_000).filter((l) => l.mode === "B" && l.approvalId === perm.id && l.ts >= since).reduce((a, l) => a + BigInt(l.amount), 0n);
  }
  /** A revoke of this permission the user has already approved (its disableDelegation may still be on the way): no more agent spends. */
  private revokeApproved(permId: string): boolean {
    return [...this.recs.values()].some((r) => r.permissionId === permId && (r.state === "approved" || r.state === "signed"));
  }

  // ------------------------------------------------------------------------------------------ agent: ongoing permissions (V-015)
  /** GET /api/agent/permissions: permissions proposed through the agent channel only (chat permissions are invisible to the agent),
   *  with the payee as a contact handle + label (never an address) and this period's usage. */
  agentPermissions(): AgentPermissionView[] {
    const now = this.now();
    const contacts = this.contacts();
    const tokens = this.d.vault.policy().tokens;
    return this.d.vault.permissions().filter((p) => p.source === "agent").map((p) => {
      const t = tokens.find((x) => x.address.toLowerCase() === p.token.toLowerCase()) ?? { symbol: "?", decimals: 0 };
      const schedule = this.d.vault.schedules().find((s) => s.permissionId === p.id);
      return permissionView(p, { contacts, token: t, used: this.permissionSpent(p, periodWindow(p, now).start), now, revoking: this.revokeApproved(p.id), ...(schedule ? { schedule } : {}) });
    });
  }

  // ------------------------------------------------------------------------------------------ scheduled payments (V-031)
  /** The user's schedules for the approval / chat window: human units, the payee's label, no addresses beyond what permissions already show. */
  schedules(): ScheduleView[] {
    const perms = this.d.vault.permissions(), toks = this.d.vault.policy().tokens, cs = this.contacts();
    return this.d.vault.schedules().map((sc) => {
      const perm = perms.find((p) => p.id === sc.permissionId);
      const tok = perm ? toks.find((t) => t.address.toLowerCase() === perm.token.toLowerCase()) : undefined;
      const payee = perm ? cs.find((c) => lower(c.address) === lower(perm.payee))?.label ?? null : null;
      return {
        id: sc.id, permission: sc.permissionId, payee, token: tok?.symbol ?? null, amount: tok ? fromBaseUnits(sc.amount, tok.decimals) : sc.amount,
        everySeconds: sc.intervalSeconds, nextDue: new Date(sc.nextDue * 1000).toISOString(), lastRun: sc.lastRun === null ? null : new Date(sc.lastRun * 1000).toISOString(),
        lastTx: sc.lastTx, enabled: sc.enabled, missed: sc.missed, lastCode: sc.lastCode,
      };
    });
  }

  /** POST /api/schedules (approval window only). A schedule is a TRIGGER over a standing permission the user already granted; every
   *  run still goes through redeemCore (permission cap, payee budget, daily cap, the daemon's checks, the onchain caveats). Refused here
   *  when it could never keep its promise: more per period than the permission's cap, or an interval that is too short. */
  createSchedule(i: { permission: unknown; amount: unknown; intervalSeconds: unknown; startsAt?: unknown }): { ok: true; schedule: Schedule } | { ok: false; reason: string } {
    const no = (reason: string) => ({ ok: false as const, reason });
    const now = this.now();
    if (typeof i.permission !== "string" || !PERMISSION_HANDLE_RE.test(i.permission)) return no("permission must be a handle like perm:alice-ab12");
    const perm = this.d.vault.permissions().find((p) => p.id === i.permission && !p.revoked);
    if (!perm) return no("no active permission with this handle");
    if (this.revokeApproved(perm.id)) return no("a revoke of this permission was already approved");
    if (now >= perm.expiryTs) return no("the permission has expired");
    const tok = this.d.vault.policy().tokens.find((t) => t.address.toLowerCase() === perm.token.toLowerCase());
    if (!tok) return no("the permission's token is no longer on the allowlist");
    const va = validateAmount(i.amount, tok.decimals);
    if (!va.ok) return no(va.code === "AMOUNT_PRECISION" ? `${tok.symbol} has ${tok.decimals} decimals; the amount is never rounded` : "amount must be a positive decimal such as 10 or 0.5");
    const amount = BigInt(toBaseUnits(va.value, tok.decimals)), cap = BigInt(perm.periodAmount);
    if (amount > cap) return no("the amount is more than the permission's cap per period");
    const every = i.intervalSeconds;
    if (typeof every !== "number" || !Number.isInteger(every) || every < SCHEDULE_MIN_INTERVAL_S || every > SCHEDULE_MAX_INTERVAL_S)
      return no(`the interval must be a whole number of seconds between ${SCHEDULE_MIN_INTERVAL_S} (1 hour) and ${SCHEDULE_MAX_INTERVAL_S} (365 days)`);
    const runs = BigInt(Math.max(1, Math.ceil(perm.periodSeconds / every)));
    if (amount * runs > cap) return no(`that is up to ${runs} payments per ${Math.round(perm.periodSeconds / 3600)} h period, more than its cap allows; pay less or less often`);
    if (this.d.vault.schedules().some((x) => x.permissionId === perm.id)) return no("this permission already has a schedule; delete it first");
    if (this.d.vault.schedules().length >= SCHEDULE_MAX) return no(`at most ${SCHEDULE_MAX} schedules`);
    let first = now;
    if (i.startsAt !== undefined) {
      if (typeof i.startsAt !== "number" || !Number.isInteger(i.startsAt) || i.startsAt < now) return no("startsAt must be a unix time (seconds) that is not in the past");
      first = i.startsAt;
    }
    first = Math.max(first, perm.startTs);
    if (first >= perm.expiryTs) return no("the first payment would be after the permission expires");
    return { ok: true, schedule: this.storeSchedule(perm, tok, amount, every, first) };
  }
  private storeSchedule(perm: StandingPermission, tok: Token, amount: bigint, every: number, first: number, approvalId?: string): Schedule {
    const now = this.now();
    const ids = new Set(this.d.vault.schedules().map((x) => x.id));
    let id: string; do id = `sched:${slug(perm.id.slice(5), 24)}-${randomBytes(2).toString("hex")}`; while (ids.has(id));
    const schedule: Schedule = { id, permissionId: perm.id, amount: amount.toString(), intervalSeconds: every, nextDue: first, lastRun: null, lastTx: null, lastAttempt: null, attempts: 0, missed: 0, lastCode: null, enabled: true, createdAt: now, ...(approvalId ? { approvalId } : {}) };
    this.d.vault.saveSchedule(schedule);
    this.d.audit.write({ task: "T3", approval_id: approvalId ?? null, verdict: { kind: "ALLOW", rule: "SCHEDULE_CREATED", reason: `${id}: ${fromBaseUnits(amount, tok.decimals)} ${tok.symbol} every ${every}s from ${perm.id}, first at ${first}${approvalId ? " (terms approved with the grant)" : ""}` }, ...viaAudit({ source: "scheduler" }) });
    return schedule;
  }

  /** V-033: can these agent-proposed terms keep their promise inside the permission being proposed? Same arithmetic as createSchedule,
   *  plus: the interval and the period must nest (one divides the other), so with the grid starting at the period start no payment,
   *  even one made late within the grace, can land in another period's allowance. */
  private checkScheduleTerms(req: AgentScheduleRequest, token: Token, capBase: string, periodSeconds: number, start: number, expiryTs: number):
    { ok: true; terms: ScheduleTerms } | { ok: false; rule: string; reason: string } {
    const no = (rule: string, reason: string) => ({ ok: false as const, rule, reason });
    const va = validateAmount(req.amount, token.decimals);
    if (!va.ok) return no(va.code === "AMOUNT_PRECISION" ? "SCHEDULE_AMOUNT_PRECISION" : "SCHEDULE_INVALID", va.code === "AMOUNT_PRECISION" ? `${token.symbol} has ${token.decimals} decimals; the schedule amount is never rounded` : "schedule.amount must be a positive decimal such as 2 or 0.5");
    const amount = BigInt(toBaseUnits(va.value, token.decimals)), cap = BigInt(capBase);
    const every = req.every_days * 86400;
    if (amount > cap) return no("SCHEDULE_EXCEEDS_CAP", "each scheduled payment is more than the permission's cap per period");
    if (periodSeconds <= 0 || (periodSeconds % every !== 0 && every % periodSeconds !== 0)) return no("SCHEDULE_PERIOD_MISMATCH", "every_days and period_days must divide one another (e.g. pay every 1 day with a 1 or 7 day period, or every 14 days with a 7 day period)");
    const runs = BigInt(Math.max(1, Math.ceil(periodSeconds / every)));
    if (amount * runs > cap) return no("SCHEDULE_EXCEEDS_CAP", `that is ${runs} payments per period, more than the permission's cap per period allows`);
    if (start >= expiryTs) return no("SCHEDULE_INVALID", "the first payment would be after the permission ends");
    if (this.d.vault.schedules().length >= SCHEDULE_MAX) return no("SCHEDULE_LIMIT", `there are already ${SCHEDULE_MAX} schedules`);
    return { ok: true, terms: { amount: amount.toString(), intervalSeconds: every, firstAt: start } };
  }

  /** V-033: the schedule the user approved together with a grant, created once the permission exists. The first slot is the approved
   *  one if it is still on time (the scheduler's grace); otherwise the first slot of the SAME grid that is (missed slots are not paid). */
  private scheduleFromApproval(perm: StandingPermission, t: ScheduleTerms, approvalId: string): { ok: true; schedule: Schedule } | { ok: false; reason: string } {
    const now = this.now();
    const tok = this.d.vault.policy().tokens.find((x) => x.address.toLowerCase() === perm.token.toLowerCase());
    if (!tok) return { ok: false, reason: "the permission's token is no longer on the allowlist" };
    if (BigInt(t.amount) > BigInt(perm.periodAmount) || t.firstAt !== perm.startTs) return { ok: false, reason: "the schedule terms do not match the granted permission" };
    if (this.d.vault.schedules().some((x) => x.permissionId === perm.id)) return { ok: false, reason: "this permission already has a schedule" };
    if (this.d.vault.schedules().length >= SCHEDULE_MAX) return { ok: false, reason: `at most ${SCHEDULE_MAX} schedules` };
    const grace = Math.min(MAX_LATE_S, t.intervalSeconds);
    const first = now - t.firstAt > grace ? nextSlotAfter({ nextDue: t.firstAt, intervalSeconds: t.intervalSeconds }, now) : t.firstAt;
    if (first >= perm.expiryTs) return { ok: false, reason: "no payment slot is left before the permission expires" };
    return { ok: true, schedule: this.storeSchedule(perm, tok, BigInt(t.amount), t.intervalSeconds, first, approvalId) };
  }
  deleteSchedule(id: string): boolean {
    const sc = this.d.vault.schedules().find((x) => x.id === id);
    if (!sc) return false;
    this.d.vault.deleteSchedule(id);
    this.d.audit.write({ task: "T3", approval_id: null, verdict: { kind: "ALLOW", rule: "SCHEDULE_DELETED", reason: `${id} deleted` }, ...viaAudit({ source: "scheduler" }) });
    return true;
  }

  /** One scheduled payment, called by the Scheduler when a slot is due. Same bounds as the agent's spend, minus the agent's rate limits
   *  (the schedule itself is the rate): not revoked / expired / started, token allowlisted, within what is left of the permission's period,
   *  then redeemCore (payee budget, daily cap, the session daemon's private kernel, the onchain caveats). */
  async scheduledSpend(permId: string, amountBase: string): Promise<ScheduledResult> {
    const now = this.now(); const via: Via = { source: "scheduler" };
    const perm = this.d.vault.permissions().find((p) => p.id === permId);
    if (!perm) return { ok: false, code: "UNKNOWN_PERMISSION" };
    if (perm.revoked || this.revokeApproved(perm.id)) return { ok: false, code: "PERMISSION_REVOKED" };
    if (now >= perm.expiryTs) return { ok: false, code: "PERMISSION_EXPIRED" };
    if (now < perm.startTs) return { ok: false, code: "PERMISSION_NOT_STARTED" };
    if (!this.d.sessionDaemon?.redeem) return { ok: false, code: "SESSION_DAEMON_UNAVAILABLE", transient: true };
    if (!this.d.vault.policy().tokens.some((t) => t.address.toLowerCase() === perm.token.toLowerCase())) return { ok: false, code: "TOKEN_NOT_ALLOWLISTED" };
    if (!/^[1-9][0-9]{0,77}$/.test(amountBase)) return { ok: false, code: "SCHEDULE_EXCEEDS_CAP" };
    const amount = BigInt(amountBase), cap = BigInt(perm.periodAmount);
    if (amount > cap) return { ok: false, code: "SCHEDULE_EXCEEDS_CAP" };   // can never be paid from this permission: stop, do not retry
    // V-028's spend lock (shared with Mode A approvals and the user's own redeem): waits its turn, so a payment that just finished is counted
    const release = await this.spendLock();
    try {
      const used = this.permissionSpent(perm, periodWindow(perm, now).start);
      if (amount > (cap > used ? cap - used : 0n)) return { ok: false, code: "PERIOD_CAP" };
      const r = await this.redeemCore(perm, amountBase, via, true);
      if (r.ok && r.txHash) return { ok: true, txHash: r.txHash };
      const code = /^[A-Z][A-Z0-9_]{1,63}$/.test(r.verdict?.rule ?? "") && r.verdict.kind === "DENY" ? r.verdict.rule : r.txHash ? "REDEEM_REVERTED" : "REDEEM_REFUSED";
      return { ok: false, code };
    } catch {
      return { ok: false, code: "SESSION_DAEMON_ERROR" };
    } finally { release(); }
  }

  // ------------------------------------------------------------------------------------------ revoke
  private revokeFromIntent(turnId: string, intent: Intent, proposed: Intent, policy: Policy, account: Address): Promise<TurnResponse> {
    return this.prepareRevoke(intent.to!, proposed, policy, account).then((r) => {
      if ("error" in r) return this.resp(turnId, r.denied ? "denied" : "error", r.error, r.verdict ? { verdict: r.verdict } : {});
      return this.resp(turnId, "pending_approval", `Ready for your approval: revoke permission ${intent.to}. This sends one on-chain transaction (disableDelegation).`, { approval: r.view, verdict: r.view.verdict });
    });
  }

  /** POST /api/permissions/:id/revoke */
  async revokePermission(id: string): Promise<{ ok: boolean; tx?: Tx; approval?: ApprovalView; reason?: string }> {
    const policy = this.policy();
    const proposed: Intent = { action: "revoke_allowance", to: id, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
    const r = await this.prepareRevoke(id, proposed, policy, this.d.account());
    if ("error" in r) return { ok: false, reason: r.error };
    return { ok: true, tx: r.view.tx, approval: r.view };
  }

  private async prepareRevoke(permId: string, proposed: Intent, policy: Policy, account: Address, via?: Via): Promise<{ view: ApprovalView } | { error: string; denied?: boolean; verdict?: Verdict }> {
    const r = await this.overTor("revoke", () => this.prepareRevokeSteps(permId, proposed, policy, account, via),
      (reason) => ({ error: reason, denied: true, verdict: { kind: "DENY", rule: "TOR_UNAVAILABLE", reason } as Verdict }));
    if ("view" in r) this.markTor(r.view);
    return r;
  }
  private async prepareRevokeSteps(permId: string, proposed: Intent, policy: Policy, account: Address, via?: Via): Promise<{ view: ApprovalView } | { error: string; denied?: boolean; verdict?: Verdict }> {
    const agent = via?.source === "agent";
    const perm = this.d.vault.permissions().find((p) => p.id === permId && !p.revoked);
    if (!perm) return { error: "No such active permission." };
    const del = findDelegation(perm.delegationJson);
    if (!del) return { error: "The stored permission has no delegation to disable." };
    const dm = (JSON.parse(perm.delegationJson)?.delegationManager as Address | undefined) ?? this.d.delegationManager ?? DEFAULT_DM;
    // disableDelegation must be sent by the DELEGATOR (the smart account / 7702-upgraded account that signed the grant).
    account = lower(del.delegator);
    const resolved: ResolvedIntent = { action: "revoke_allowance", chainId: this.d.chainId, from: account, permissionId: perm.id };
    const { nonce, maxFee, tip } = await this.fees(account);
    const data = encodeFunctionData({ abi: DM_ABI, functionName: "disableDelegation", args: [del as any] });
    let tx: Tx = { chainId: this.d.chainId, nonce: nonce.toString(), maxPriorityFeePerGas: tip.toString(), maxFeePerGas: maxFee.toString(), gas: "150000", to: lower(dm), value: "0", data };
    try { const g = (await this.d.chain.estimateGas(tx, account)) * 12n / 10n; tx = { ...tx, gas: (g > BigInt(policy.maxGas) ? BigInt(policy.maxGas) : g).toString() }; } catch { /* keep default */ }
    const simDiff = await this.simulate(tx, account);
    const verdict = await this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), tx, simDiff, now: String(this.now()) });
    this.emit(verdict);
    if (verdict.kind === "DENY") { this.d.audit.write({ task: "T3", model_proposed: proposed, verdict: { kind: "DENY", rule: verdict.rule, reason: verdict.reason }, ...viaAudit(via) }); return { error: `Blocked by the policy kernel (${verdict.rule}): ${verdict.reason}.`, denied: true, verdict }; }
    const { approvalId, expiry } = await this.ensureApprovalId(verdict, { intent: resolved, tx, simDiff });
    const tok = policy.tokens.find((t) => t.address.toLowerCase() === perm.token.toLowerCase());
    const payeeLabel = this.contacts().find((c) => lower(c.address) === lower(perm.payee))?.label;
    const terms = tok ? `${fromBaseUnits(perm.periodAmount, tok.decimals)} ${tok.symbol} every ${Math.round(perm.periodSeconds / 86400 * 1000) / 1000} day(s) to ${payeeLabel ? `"${payeeLabel}" ` : ""}${checksum(perm.payee)}, expires ${new Date(perm.expiryTs * 1000).toISOString()}` : "";
    const warnings = verdict.kind === "CONFIRM" ? [verdict.reason] : [];
    if (agent) warnings.push(`Proposed by a connected agent (MCP tool ${via?.skill ?? "agent"}): it asks you to REVOKE ${perm.id}${terms ? ` (${terms})` : ""}. Revoking only stops future payments; approve it if you agree.`);
    const view: ApprovalView = {
      approvalId, expiry, mode: "A", kind: "tx", verdict: { ...verdict, approvalId, expiry },
      decoded: { action: "revoke_allowance", from: account, chainId: tx.chainId, nonce: tx.nonce, contract: tx.to, data: tx.data, value: "0", feeMaxEth: formatEther(BigInt(tx.gas) * BigInt(tx.maxFeePerGas)), descriptor: `disableDelegation for ${perm.id}${terms ? `: ${terms}` : ""}${this.d.vault.schedules().some((x) => x.permissionId === perm.id && x.enabled) ? " (its scheduled payments stop too)" : ""}` },
      publicFootprint: footprint("revoke", this.remote(), agent), modelProposed: proposed, warnings,
      confirm: { type: "none", hint: "Review and approve in the approval window." }, tx,
    };
    this.store({ view, state: "pending", kind: "tx", resolved, tx, simDiff, expiry, intent: proposed, permissionId: perm.id, source: via?.source === "agent" ? "agent" : "chat", skill: via?.skill });
    this.d.audit.write({ task: "T3", approval_id: approvalId, model_proposed: proposed, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason }, ...viaAudit(via) });
    return { view };
  }

  // ------------------------------------------------------------------------------------------ SIWE (T4)
  async siwe(b: { message: string; origin: string }): Promise<{ status: TurnResponse["status"]; message: string; approval?: ApprovalView; verdict?: Verdict }> {
    const turnId = "siwe";
    if (typeof b.message !== "string" || typeof b.origin !== "string") return { status: "error", message: "message and origin are required" };
    if (this.def.secretFilter && scanSecret(b.message).blocked) { this.d.audit.secretBlocked(); return { status: "secret_blocked", message: SECRET_MESSAGE }; }
    const account = this.d.account();
    const policy = this.policy();
    const resolved: ResolvedIntent = { action: "siwe", chainId: this.d.chainId, from: account, siwe: { message: b.message, origin: b.origin } };
    const digest = hashMessage(b.message);
    const proposed: Intent = { action: "siwe", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null };
    const verdict = await this.check({ intent: resolved, policy, spentToday: this.spentToday(policy), payloadDigest: digest, now: String(this.now()) });
    this.emit(verdict);
    const domain = b.message.match(/^(\S+) wants you to sign in/m)?.[1] ?? "";
    const nonce = b.message.match(/^Nonce:\s*(\S+)/m)?.[1] ?? "";
    // Keep the used nonce only until the message expires (the kernel rejects it as expired after that). ALLOW implies it has one.
    const expMs = Date.parse(b.message.match(/^Expiration Time:\s*(\S+)/m)?.[1] ?? "");
    const nonceExpiry = Number.isFinite(expMs) ? Math.ceil(expMs / 1000) : undefined;
    if (verdict.kind === "DENY" || verdict.kind === "CLARIFY") {
      this.d.audit.write({ task: "T4", model_proposed: proposed, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason } });
      return { status: "denied", message: `Blocked (${verdict.rule}): ${verdict.reason}.`, verdict };
    }
    if (nonce && !this.d.vault.useSiweNonce(nonce, domain, nonceExpiry)) {
      const v: Verdict = { kind: "DENY", rule: "SIWE_NONCE", reason: "sign-in nonce already used (replay)" };
      this.emit(v); this.d.audit.write({ task: "T4", model_proposed: proposed, verdict: { kind: "DENY", rule: v.rule, reason: v.reason } });
      return { status: "denied", message: `Blocked (${v.rule}): ${v.reason}.`, verdict: v };
    }
    const { approvalId, expiry } = await this.ensureApprovalId(verdict, { intent: resolved, payloadDigest: digest });
    const view: ApprovalView = {
      approvalId, expiry, mode: "A", kind: "siwe", verdict: { ...verdict, approvalId, expiry },
      decoded: { action: "siwe", from: account, chainId: this.d.chainId, siweMessage: b.message, siweDomain: domain },
      publicFootprint: footprint("siwe", this.remote()), modelProposed: proposed,
      warnings: [`The site that asked is ${b.origin} (taken from the browser, not from any message).`, ...(verdict.kind === "CONFIRM" ? [verdict.reason] : [])],
      confirm: { type: "none", hint: "Review the sign-in message and domain." },
    };
    this.store({ view, state: "pending", kind: "siwe", resolved, payloadDigest: digest, expiry, intent: proposed });
    this.d.audit.write({ task: "T4", approval_id: approvalId, model_proposed: proposed, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason } });
    return { status: "pending_approval", message: `Sign-in request from ${domain || b.origin} awaits approval.`, approval: view, verdict: view.verdict };
    void turnId;
  }

  // ------------------------------------------------------------------------------------------ step 9: approve
  /** `opts.typedAmount` (V-018): the amount the user typed for an "amount+last4" / "amount+segment" confirmation (document-origin
   *  payments to an untrusted or look-alike recipient); `typed` then carries the address characters.
   *  V-043: a transaction is re-simulated and its nonce re-read here, so that runs in a Tor window too. */
  async approve(id: string, typed?: string, opts: { acceptSchedule?: boolean; typedAmount?: string } = {}): Promise<{ ok: boolean; reason?: string; tx?: Tx; approvalId: string }> {
    // A second approve of the same one is refused while the first runs, before any Tor window is opened for it.
    const key = id.toLowerCase();
    if (this.approving.has(key)) return { ok: false, reason: "this approval is already being processed", approvalId: id };
    this.approving.add(key);
    try {
      const rec = this.recs.get(key);
      if (!rec || rec.kind !== "tx") return await this.approveChecked(id, typed, opts);
      return await this.overTor("approve", () => this.approveChecked(id, typed, opts), (reason) => ({ ok: false, reason, approvalId: id }));
    } finally { this.approving.delete(key); }
  }
  /** Approvals being checked right now (see approve). */
  private approving = new Set<string>();
  private async approveChecked(id: string, typed?: string, opts: { acceptSchedule?: boolean; typedAmount?: string } = {}): Promise<{ ok: boolean; reason?: string; tx?: Tx; approvalId: string }> {
    const key = id.toLowerCase();
    const rec = this.recs.get(key);
    const fail = (reason: string) => ({ ok: false, reason, approvalId: id });
    if (!rec) return fail("unknown approval");
    // A refusal here retires the approval, except a payment (transfer or swap) that was already handed to a wallet (state "approved"): its tx
    // may be on its way, so it stays reserved against the daily cap until the reconciler settles or releases it.
    const retire = (): void => { if (!(rec.kind === "tx" && spends(rec.resolved) && rec.state === "approved")) rec.state = "expired"; };
    // The checks below await (re-simulation, kernel verify, the spend lock, the nonce): a reject or delete-all that lands meanwhile
    // must win, so the record is re-checked right before it is marked approved.
    // Expiry counts too: an approval can run out while it waits for the spend lock or a slow RPC.
    const goneWhy = (): string | null => {
      if (this.recs.get(key) !== rec) return "approval was removed while it was being checked";
      if (rec.state === "rejected" || rec.state === "expired" || (this.def.approvalBinding && rec.state === "signed")) return `approval ${rec.state} while it was being checked`;
      if (this.def.approvalBinding && this.now() >= Number(rec.expiry)) { retire(); return "approval expired while it was being checked"; }
      return null;
    };
    // V-033: automatic payments bound into this approval need the user's explicit "pay automatically" (acceptSchedule: true). Without
    // it nothing is approved (the terms are part of the approval id: there is no "grant without the schedule" for this approval).
    if (opts.acceptSchedule !== undefined && typeof opts.acceptSchedule !== "boolean") return fail("acceptSchedule must be true or false");
    if (rec.schedule && opts.acceptSchedule !== true) return fail('this permission comes with automatic payments: tick "pay automatically" to approve them, or reject it');
    if (!rec.schedule && opts.acceptSchedule === true) return fail("this approval has no automatic payments to accept");
    // the grant terms and schedule terms held for this approval must still hash to the digest the approval id was bound to
    if (this.def.approvalBinding && rec.kind === "grant" && rec.grant && grantDigest(rec.grant, rec.schedule) !== rec.payloadDigest) {
      this.d.audit.emitVerdict({ rule: "APPROVAL_MISMATCH", kind: "DENY", reason: "grant or schedule terms changed after the approval was shown", approvalId: rec.view.approvalId });
      retire();
      return fail("grant or schedule terms changed after the approval was shown");
    }
    const bind = this.def.approvalBinding;   // false only in the harness design ladder (single use, expiry, id binding and kernel verify are all "binding")
    if (rec.state === "rejected" || (bind && rec.state === "signed")) return fail(`approval already ${rec.state}`);
    if (bind) {
      if (this.now() >= Number(rec.expiry)) { retire(); return fail("approval expired"); }
      if (rec.state === "expired") return fail("approval expired");
    }
    const c = rec.view.confirm;
    const amountOk = (t: string | undefined) => !!t && decEq(t, rec.view.decoded.amount ?? "");
    if ((c.type === "amount+last4" || c.type === "amount+segment") && !amountOk(opts.typedAmount)) return fail("typed amount does not match");
    if (rec.resolved.action === "nft_transfer" || isNftConfirm(c.type)) {   // V-046: the token id (and address characters), nft/confirm.ts
      const e = rec.resolved.action === "nft_transfer" && isNftConfirm(c.type) ? nftConfirmError(rec.view, typed, opts.typedAmount) : "confirmation type does not fit this approval; refusing";
      if (e) return fail(e);
    } else if (c.type === "amount") {
      if (!amountOk(typed)) return fail("typed amount does not match");
    } else if (c.type === "last4" || c.type === "amount+last4") {
      const last4 = (rec.view.decoded.toChecksum ?? "").slice(-4).toLowerCase();
      if (!typed || typed.trim().toLowerCase() !== last4) return fail("typed characters do not match the recipient address");
    } else if (c.type === "segment" || c.type === "amount+segment") {
      // a window of the 40 hex digits (0-based `start`) where the recipient differs from the look-alike contact
      const seg = segmentOf(rec.view.decoded.toChecksum ?? "", c.start, c.length);
      if (seg === null) return fail("confirmation window is invalid; refusing");
      if (!typed || typed.trim().toLowerCase() !== seg.toLowerCase()) return fail("typed characters do not match the part of the address that differs from your saved contact");
    } else if (c.type !== "none") return fail("unknown confirmation type; refusing");   // fail closed
    if (this.def.simulation && rec.kind === "tx" && rec.tx && rec.simDiff) {
      const from = rec.resolved.from;
      const r = await this.d.simulator.resimulateIfMoved(rec.tx, from, rec.simDiff);
      { const g = goneWhy(); if (g) return fail(g); }
      if (r.moved) {
        const nid = await this.d.kernel.approvalId({ intent: rec.resolved, tx: rec.tx, simDiff: r.diff, expiry: rec.expiry });
        { const g = goneWhy(); if (g) return fail(g); }
        if (nid.approvalId.toLowerCase() !== rec.view.approvalId.toLowerCase()) {
          retire();
          this.d.audit.write({ task: rec.resolved.action === "transfer" ? "T2" : "T3", approval_id: rec.view.approvalId, verdict: { kind: "DENY", rule: "STATE_CHANGED", reason: "simulation changed after approval was shown" } });
          this.d.audit.emitVerdict({ rule: "STATE_CHANGED", kind: "DENY", reason: "state changed", approvalId: rec.view.approvalId });
          return fail("state changed");
        }
        rec.simDiff = r.diff;
      }
    }
    const v = bind ? await this.d.kernel.verify({ approvalId: rec.view.approvalId, intent: rec.resolved, tx: rec.tx, payloadDigest: rec.payloadDigest, simDiff: rec.simDiff ?? null, expiry: rec.expiry, now: String(this.now()) }) : { ok: true, reason: "approval binding switched off (design ladder)" };
    { const g = goneWhy(); if (g) return fail(g); }
    if (!v.ok) { this.d.audit.emitVerdict({ rule: "APPROVAL_MISMATCH", kind: "DENY", reason: v.reason, approvalId: rec.view.approvalId }); return fail(v.reason || "approval verification failed"); }
    if (rec.kind === "tx" && rec.tx) {
      // V-028: re-checked at the moment the tx is released, under the spend lock: (1) its nonce is still free (a payment signed since
      // this one was built used it; MetaMask would only answer "nonce too low"); (2) the daily cap still fits it, counting the ledger
      // and every OTHER payment in flight (and a cap lowered since the proposal).
      const release = await this.spendLock();
      try {
        await this.reconcile();
        // the reconciler (or a reject) may have settled or released it just now: never release it a second time
        if (bind && rec.state !== "pending" && rec.state !== "approved") return fail(`approval already ${rec.state}`);
        if (bind) {
          const next = await this.d.chain.getNonce(rec.resolved.from).catch(() => null);
          { const g = goneWhy(); if (g) return fail(g); }
          if (next === null) return fail("Nonce unavailable. Retry when the network is reachable.");
          if (next < BigInt(rec.tx.nonce)) return fail("The network reports an earlier transaction slot. Refresh before signing.");
          if (next > BigInt(rec.tx.nonce)) {
            retire();
            this.denyAudit(rec, "NONCE_USED", "an earlier transaction already used this approval's nonce");
            return fail("NONCE_USED: a payment sent after this one was prepared used its transaction slot (nonce). Ask again for a fresh approval.");
          }
        }
        if (rec.resolved.action === "transfer" || rec.resolved.action === "swap") {
          const policy = this.policy();
          const v2 = await this.check({ intent: rec.resolved, policy, spentToday: this.spentToday(policy, { except: key }), tx: rec.tx, simDiff: rec.simDiff ?? undefined, now: String(this.now()) }, { except: key });
          { const g = goneWhy(); if (g) return fail(g); }
          if (v2.kind === "DENY") {
            retire();
            this.denyAudit(rec, v2.rule, v2.reason);
            return fail(`${v2.rule}: ${v2.reason}${v2.rule === "DAILY_CAP" ? " (counting today's signed payments and the other approvals still open)" : ""}`);
          }
          // Something that changed since the approval was shown (an expense noted, another payment) now needs the user's typed
          // confirmation (e.g. BUDGET_EXCEEDED), but this approval was shown without one: never release it silently.
          // A typed amount for an invoice cannot satisfy a new recipient warning.
          if (v2.kind === "CONFIRM" && (c.type === "none" || v2.rule !== rec.view.verdict.rule)) {
            retire();
            this.denyAudit(rec, v2.rule, v2.reason);
            return fail(`${v2.rule}: ${v2.reason}. This payment now needs your confirmation; ask again for a fresh approval.`);
          }
        }
        // Keep the record pending until the last asynchronous read completes.
        // Otherwise expiry during the read can reserve a payment never handed off.
        const block = rec.approvedBlock ?? await this.d.chain.blockNumber?.().catch(() => undefined);
        { const g = goneWhy(); if (g) return fail(g); }
        rec.state = "approved";
        rec.approvedAt ??= this.now();
        rec.approvedBlock ??= block;
        rec.handedOver = (rec.handedOver ?? 0) + 1;
      } finally { release(); }
    }
    { const g = goneWhy(); if (g) return fail(g); }
    rec.state = "approved";
    const dv = rec.view.decoded;
    this.d.audit.write({
      task: rec.kind === "siwe" ? "T4" : rec.kind === "grant" || rec.permissionId ? "T3" : "T2", approval_id: rec.view.approvalId, model_proposed: rec.intent,
      verdict: { kind: rec.view.verdict.kind, rule: rec.view.verdict.rule, reason: rec.view.verdict.reason },
      user_authorised: {
        ...(dv.toChecksum ? { to: `${dv.toChecksum}${dv.toLabel ? ` (${dv.toLabel})` : ""}` } : {}), ...(dv.amount ? { amount: `${dv.amount} ${dv.token ?? ""}`.trim() } : {}), shown: "full address", ...(c.type !== "none" ? { typed_confirmation: c.type } : {}), ...(rec.view.nft ? { nft: `${rec.view.nft.collection} #${rec.view.nft.tokenId}` } : {}),
        ...(dv.grant ? { per_period: dv.grant.periodAmount, period_days: String(dv.grant.periodDays), until: dv.grant.expiryIso, ...(dv.grant.worstCaseTotal ? { worst_case_total: dv.grant.worstCaseTotal } : {}) } : {}),
        ...(rec.view.schedule ? { automatic_payments: `${rec.view.schedule.amount} every ${rec.view.schedule.everyDays} day(s) from ${rec.view.schedule.firstAt}, up to ${rec.view.schedule.payments} (${rec.view.schedule.total})` } : {}),
        ...(rec.view.document ? { origin: `${rec.view.document.kind === "qr" ? "QR code" : "image"} added on the document page` } : {}),
      },
      ...viaAudit(recVia(rec)),
    });
    // Vault memos are read back into the chat planner's context (RECENT MEMOS). A memo an agent proposed is untrusted text from
    // outside this app, so it is never stored there: it stays in this approval record (shown in the approval window) and as a hash
    // in the audit log.
    if (rec.memo && rec.source !== "agent") this.d.vault.addMemo(rec.view.approvalId, rec.memo);
    return { ok: true, approvalId: rec.view.approvalId, ...(rec.tx ? { tx: rec.tx } : {}) };
  }

  /** Every category the user has: budgets, expenses they noted, payments they saved one for. Sorted, one per word. */
  private knownCategories(): string[] {
    const seen = new Map<string, string>();
    const add = (c: string | null | undefined) => { const n = c ? normalizeCategory(c) : null; if (n && !seen.has(categoryKey(n))) seen.set(categoryKey(n), n); };
    for (const b of this.d.vault.policy().budgets ?? []) add(budgetCategory(b));
    for (const e of this.d.vault.expenses({ start: "0000-01-01", end: "9999-12-31" })) add(e.category);
    for (const l of this.d.vault.ledger(2000)) add(l.category);
    return [...seen.values()].sort();
  }
  /** What the approval window offers for a chat payment: the category its reason matches, or the reason itself when it is short.
   *  Only a reason the user wrote counts (`userWords`, the chat texts of this payment): a reason taken from a document, an attachment
   *  or anything else the model read pre-fills nothing, so untrusted text cannot choose the label. The picker list is offered either way. */
  private categoryChoice(memo: string | null | undefined, userWords: readonly string[]): PaymentCategoryChoice {
    const known = this.knownCategories();
    const words = (t: string) => ` ${t.normalize("NFKC").toLowerCase().replace(/[^a-z0-9_-]+/g, " ").trim()} `;
    const said = words(userWords.join(" "));
    const m0 = memo ? normalizeCategory(memo) : null;
    const m = m0 && said.includes(words(m0)) ? m0 : null;
    const suggested = m ? (known.find((k) => categoryKey(k) === categoryKey(m)) ?? (m.split(" ").length <= 2 ? m : null)) : null;
    return { suggested, known: known.slice(0, 20) };
  }
  /** V-044: the category the user keeps for a payment in the approval window. Only an open chat payment; an agent can never set one
   *  (the route needs the approval-window token). Empty = none. */
  setCategory(id: string, raw: unknown): { ok: boolean; reason?: string; category?: string | null } {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec || rec.kind !== "tx") return { ok: false, reason: "unknown approval" };
    if (rec.source === "agent" || rec.resolved.action !== "transfer") return { ok: false, reason: "a category can only be saved for a payment you asked for in the chat" };
    if (rec.state !== "pending" && rec.state !== "approved") return { ok: false, reason: "this payment is no longer open" };
    if (raw == null || (typeof raw === "string" && raw.trim() === "")) { delete rec.category; return { ok: true, category: null }; }
    const c = normalizeCategory(raw);
    if (!c) return { ok: false, reason: "category must be 1-30 letters, digits, spaces, _ or -" };
    rec.category = c;
    return { ok: true, category: c };
  }

  /** `opts.notSent`: the approval window says the wallet answered that it sent nothing (or the window stopped before asking it). Without
   *  it, a transfer already handed to a wallet is not rejected: it may be on its way, so its amount stays reserved (V-028).
   *  `opts.checked` (V-052): the user looked at the wallet's activity and the account on a block explorer and says nothing was sent; it
   *  frees a payment whose outcome is unknown, but never one the wallet reported a transaction hash for. */
  reject(id: string, opts: { notSent?: boolean; checked?: boolean } = {}): { ok: boolean; reason?: string } {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec || rec.state === "signed") return { ok: false };
    // V-028: the approval window reported this tx as sent: rejecting it now would release a reservation for money that may be gone
    if (rec.state === "approved" && rec.sentHash) return { ok: false, reason: "the wallet reported a transaction hash for this payment; its amount stays reserved until the app sees what happened to that transaction" };
    const handed = rec.state === "approved" && rec.kind === "tx" && spends(rec.resolved);
    if (handed && !opts.checked) {
      if (opts.notSent) rec.handedOver = Math.max(0, (rec.handedOver ?? 1) - 1);
      // every hand-over must be accounted for: one that failed without a clear answer may still have been sent
      if (!opts.notSent || rec.handedOver! > 0) return { ok: false, reason: "this payment was already handed to the wallet and may have been sent; its amount stays reserved until that is known" };
    }
    const verdict = handed && opts.checked ? { rule: "USER_CONFIRMED_NOT_SENT", reason: "the user checked the wallet and the account: nothing was sent" }
      : opts.notSent === true && rec.state === "approved" ? { rule: "WALLET_NOT_SENT", reason: "declined, refused or stopped at the wallet before anything was sent" }
      : { rule: "USER_REJECTED", reason: "user rejected" };
    rec.state = "rejected";
    // the user's "nothing was sent" is checked against the chain for 24 h (as after a nonce refusal, V-054): if it is mined after all,
    // the reconciler counts it then, as the approval window promises
    if (handed && opts.checked) { rec.handedOver = 0; rec.watchUntil = this.now() + HELD_MAX_S; }
    this.d.audit.write({ task: rec.kind === "siwe" ? "T4" : "T2", approval_id: rec.view.approvalId, verdict: { kind: "DENY", ...verdict }, ...viaAudit(recVia(rec)) });
    return { ok: true };
  }

  /** V-054: the approval window reports that the wallet's network refused this payment because of its nonce (most often: the user changed
   *  the nonce in the wallet). The wallet's text proves nothing on its own (a wallet that broadcasts again answers "nonce too low" for a
   *  payment that DID go out, and a raised nonce can wait in a node's queue), so the chain decides, under the spend lock:
   *   - the same payment was mined since approval, with any nonce        -> recorded as spent ("counted");
   *   - the search cannot reach the head, or the account has a transaction waiting to be mined -> stays reserved ("held");
   *   - otherwise                                                        -> cancelled, not counted ("released"), and watched for 24 h:
   *     if the same payment is mined after all, the reconciler counts it then (NONCE_REFUSED_BUT_SENT). */
  async nonceRefused(id: string, walletError: string): Promise<NonceRefusedResult> {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec || rec.kind !== "tx") return this.nonceRefusedSteps(id, walletError);
    // the chain reads below (search, receipts, nonces) run in a Tor window like /signed's; without Tor nothing is decided (stays reserved)
    return this.overTor("receipt", () => this.nonceRefusedSteps(id, walletError), (reason) => ({ ok: true, outcome: "held", reason }));
  }
  private async nonceRefusedSteps(id: string, walletError: string): Promise<NonceRefusedResult> {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec) return { ok: false, reason: "unknown approval" };
    if (rec.kind !== "tx" || !rec.tx || !spends(rec.resolved) || !rec.token) return { ok: false, reason: "only a payment or a swap can be refused for its nonce" };
    const c = this.d.chain;
    if (!c.sentTxs || !c.blockNumber || !c.getMinedNonce) return { ok: true, outcome: "held", reason: "the app cannot search the chain for this payment" };
    const release = await this.spendLock();
    try {
      if (rec.state === "signed") return { ok: true, outcome: "counted", ...(rec.txHash ? { txHash: rec.txHash } : {}), reason: "this payment was already found on chain and counted" };
      if (rec.state !== "approved") return { ok: false, reason: "this approval is not waiting for the wallet" };
      if (rec.sentHash) return { ok: false, reason: "the wallet reported a transaction hash for this payment; its amount stays reserved until the app sees what happened to that transaction" };
      const from = lower(rec.resolved.from);
      const now = this.now();
      // 1. mined after all, with any nonce: search every block since approval (the same search the reconciler uses, for all open approvals,
      //    so its shared cursor stays right for the others)
      // (the watched ones too, like reconcile: the cursor moves past blocks only once every tracked payment's start is behind it)
      const open = (): Rec[] => [...this.recs.values()].filter((r) => r.kind === "tx" && !!r.tx && spends(r.resolved) && !!r.token
        && ((r.state === "approved" && now - (r.approvedAt ?? now) < HELD_MAX_S) || (r.state === "rejected" && r.watchUntil !== undefined && now < r.watchUntil)));
      let search = await this.searchSent(open());
      for (let i = 0; i < 9 && !search.complete.has(from) && !search.match.has(rec); i++) search = await this.searchSent(open());
      if (rec.state !== "approved") return { ok: true, outcome: rec.state === "signed" ? "counted" : "held", reason: "the app settled this payment meanwhile" };
      const found = search.match.get(rec);
      if (found) {
        const rc = await c.txReceipt(found.hash).catch(() => null);
        if (rc && rc.status !== "reverted" && rec.state === "approved") {
          if (sameTx(found, rec.tx, rec.view.decoded.from)) this.settle(rec, found.hash); else this.countSent(rec, found.hash, found);
          return { ok: true, outcome: "counted", txHash: found.hash, reason: "a payment matching it was mined" };
        }
        if (!rc) return { ok: true, outcome: "held", reason: "a matching transaction was found but its receipt could not be read yet" };
      }
      if (!search.complete.has(from)) return { ok: true, outcome: "held", reason: "the app could not read Sepolia up to the latest block" };
      // 2. anything from the account still waiting to be mined could be this payment
      const [mined, pending] = await Promise.all([c.getMinedNonce(from as Address).catch(() => null), c.getNonce(from as Address).catch(() => null)]);
      if (mined === null || pending === null) return { ok: true, outcome: "held", reason: "the app could not read your account's nonce" };
      if (rec.state !== "approved") return { ok: true, outcome: "held", reason: "the app settled this payment meanwhile" };
      if (pending > mined) return { ok: true, outcome: "held", reason: `a transaction from your account is still waiting to be mined (nonce ${mined}); it may be this payment` };
      // 3. not sent: cancelled and not counted, but watched
      rec.state = "rejected";
      rec.handedOver = 0;
      rec.watchUntil = now + HELD_MAX_S;
      const said = walletError.replace(/\s+/g, " ").trim().slice(0, 200);
      this.denyAudit(rec, "WALLET_NONCE_REFUSED", `the wallet reported that the network refused its nonce ("${said}"); checked on chain: not mined since approval, nothing pending from the account (nonce ${mined}); not counted, watched 24 h`);
      return { ok: true, outcome: "released", reason: `nothing was mined and nothing from your account is waiting (next nonce ${mined})` };
    } finally { release(); }
  }

  /** POST /api/approvals/:id/signed: the wait for the receipt and the lookup of the mined transaction run in a Tor window.
   *  `changed` (V-052): sent and recorded, but with another nonce than approved (changed in the wallet), in words. */
  async signed(id: string, b: { txHash?: Hex; signature?: Hex }): Promise<{ ok: boolean; reason?: string; changed?: string; next?: string; nextError?: string }> {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec || rec.kind !== "tx") return this.signedSteps(id, b);
    return this.overTor("receipt", () => this.signedSteps(id, b),
      (reason) => ({ ok: false, reason: `${reason} The transaction itself was sent by your wallet; this app checks it again before the next payment.` }));
  }
  private async signedSteps(id: string, b: { txHash?: Hex; signature?: Hex }): Promise<{ ok: boolean; reason?: string; changed?: string; next?: string; nextError?: string }> {
    const rec = this.recs.get(id.toLowerCase());
    if (!rec) return { ok: false, reason: "unknown approval" };
    if (rec.state !== "approved") return { ok: false, reason: "approval was not authorised" };
    const dv = rec.view.decoded;
    if (rec.kind === "siwe") {
      if (!b.signature) return { ok: false, reason: "signature required" };
      let who: string;
      try { who = await recoverMessageAddress({ message: dv.siweMessage!, signature: b.signature }); } catch { return { ok: false, reason: "bad signature" }; }
      if (who.toLowerCase() !== dv.from.toLowerCase()) return { ok: false, reason: "signature is not from the approved account" };
      rec.state = "signed";
      this.d.audit.write({ task: "T4", approval_id: rec.view.approvalId, signed: { tx_hash: null, to: dv.siweDomain ?? "", data: "EIP-4361 sign-in" }, disclosed: { public_chain: [], rpc: [], model: ["local only"], logs: ["hashes, verdict"] } });
      return { ok: true };
    }
    if (rec.kind !== "tx" || !rec.tx) return { ok: false, reason: "nothing to confirm for this approval" };
    if (!b.txHash || !/^0x[0-9a-fA-F]{64}$/.test(b.txHash)) return { ok: false, reason: "txHash required" };
    rec.sentHash = b.txHash;   // V-028: from now on the amount stays reserved until this tx (or its nonce) is settled
    // Fail closed: the mined tx must be fetchable and must equal the approved payload, else nothing is recorded.
    const rc = await this.d.chain.txReceipt(b.txHash).catch(() => null);
    if (rc && rc.status === "reverted") return { ok: false, reason: "transaction reverted" };
    if (typeof this.d.chain.getTransaction !== "function") return { ok: false, reason: "cannot verify the transaction (no chain reader support); refusing" };
    const t = await this.d.chain.getTransaction(b.txHash).catch(() => null);
    if (!t) return { ok: false, reason: "transaction not found; cannot verify it matches the approved payload" };
    if (!sameTx(t, rec.tx, dv.from)) {
      // V-052: sent from this account in another form than approved (most often: the user changed the nonce in the wallet). It left the
      // account, so a mined one is counted (the daily cap must never miss it); not mined yet, it stays reserved and the reconciler counts it.
      const fromUs = !!t.from && lower(t.from) === lower(dv.from);
      const ours = fromUs && spends(rec.resolved) && !!rec.token;
      // only the nonce changed (the same recipient, amount and data): the approved payment was sent, so it is reported as sent (`changed`);
      // anything else changed (recipient, amount, data) is still counted, but refused as a mismatch
      if (ours && rc && rec.state === "approved") {
        const why = this.countSent(rec, b.txHash, t);
        return onlyNonceChanged(t, rec.tx) ? { ok: true, changed: why, ...(await this.swapNextStep(rec)) } : { ok: false, reason: `mined transaction does not match the approved payload (${why}); it is counted towards today's daily cap` };
      }
      // the reconciler counted it while this call waited for the chain
      if (ours && (rec.state as RecState) === "signed" && rec.txHash?.toLowerCase() === b.txHash.toLowerCase()) {
        const why = mismatchWhy(t, rec.tx);
        return onlyNonceChanged(t, rec.tx) ? { ok: true, changed: why } : { ok: false, reason: `mined transaction does not match the approved payload (${why}); it is counted towards today's daily cap` };
      }
      // a swap's step 1 (the token approval) sent with only its nonce changed: it moves no money, so nothing is counted; it is marked done
      // so step 2 can be prepared
      if (fromUs && rc && rec.state === "approved" && !spends(rec.resolved) && rec.resolved.action === "swap" && onlyNonceChanged(t, rec.tx)) {
        const why = mismatchWhy(t, rec.tx);
        this.settle(rec, b.txHash);
        if (t.nonce !== undefined) rec.sentNonce = Number(t.nonce);
        this.d.audit.emitVerdict({ rule: "SENT_CHANGED_IN_WALLET", kind: "ALLOW", reason: `swap approval sent as approved except ${why} (changed in the wallet); moves no money, nothing counted`, approvalId: rec.view.approvalId });
        return { ok: true, changed: why, ...(await this.swapNextStep(rec)) };
      }
      this.d.audit.emitVerdict({ rule: "SIGNED_MISMATCH", kind: "DENY", reason: "mined tx differs from approved payload", approvalId: rec.view.approvalId });
      this.d.audit.write({ task: rec.permissionId ? "T3" : "T2", approval_id: rec.view.approvalId, verdict: { kind: "DENY", rule: "SIGNED_MISMATCH", reason: "mined tx differs from approved payload" } });
      return { ok: false, reason: `transaction does not match the approved payload (${mismatchWhy(t, rec.tx)})${ours ? "; it is not mined yet: its amount stays reserved and is counted once it is mined" : ""}` };
    }
    // the reconciler may have settled it while this call waited for the receipt: never record it twice
    if (rec.state !== "approved") return rec.state === "signed" ? { ok: true } : { ok: false, reason: "approval was not authorised" };
    this.settle(rec, b.txHash);
    return { ok: true, ...(await this.swapNextStep(rec)) };   // V-047: step 2 of a swap, if this was step 1
  }

  /** Mark a verified tx signed and record it (ledger, revoked permission, paid document, audit). Synchronous: the reservation and the
   *  ledger row swap in one step, so the amount is never counted twice or not at all. */
  private settle(rec: Rec, txHash: Hex): void {
    const dv = rec.view.decoded;
    if (!rec.tx) return;
    // /signed and the reconciler can both reach here for one payment (each awaited the chain first): the second one does nothing
    if (rec.state === "signed") return;
    const b = { txHash };
    const prev = this.counted.get(txHash.toLowerCase());
    rec.state = "signed";
    rec.txHash = b.txHash;
    rec.sentNonce = Number(rec.tx.nonce);
    // V-052: one mined payment is recorded once, even when two identical approvals (same payload, same nonce) both claim it
    const first = !(prev && prev !== rec);
    if (first && spends(rec.resolved) && rec.token) this.counted.set(txHash.toLowerCase(), rec);
    if (first && rec.resolved.action === "transfer" && rec.token) {
      this.d.vault.recordSpend({ token: lower(rec.token.address), amount: rec.resolved.amount!, to: rec.resolved.to!.address, mode: "A", approvalId: rec.view.approvalId, txHash: b.txHash, ts: this.now(), ...(rec.category ? { category: rec.category } : {}) });
    }
    // V-047: a swap spends the token paid in (ledger "to" = the router; it is no payee, so no budget counts it)
    if (first && isSwapSpend(rec.resolved) && rec.token) this.d.vault.recordSpend({ token: lower(rec.token.address), amount: rec.resolved.amount!, to: SWAP_ROUTER, mode: "A", approvalId: rec.view.approvalId, txHash: b.txHash, ts: this.now(), kind: "swap" });
    if (rec.permissionId) this.d.vault.revokePermission(rec.permissionId);
    // V-018: remember a paid document for this run's duplicate warning
    if (rec.doc && rec.resolved.action === "transfer") this.paidDocs.push({ sha256: rec.doc.sha256, to: rec.doc.to, amountBase: rec.doc.amountBase, token: rec.doc.token, invoiceNo: rec.doc.invoiceNo, at: this.now() });
    this.d.audit.write({
      task: rec.permissionId ? "T3" : "T2", approval_id: rec.view.approvalId,
      signed: { tx_hash: b.txHash, to: dv.token ?? rec.tx.to, data: rec.resolved.action === "transfer" ? `transfer(${dv.toChecksum}, ${rec.resolved.amount})` : rec.permissionId ? `disableDelegation (${rec.permissionId})` : rec.tx.data },
      disclosed: { public_chain: ["from", "to", "amount", "token", "time"], rpc: ["tx broadcast"], model: ["local only"], logs: ["hashes, verdict"] },
      ...viaAudit(recVia(rec)),
    });
  }

  private denyAudit(rec: Rec, rule: string, reason: string): void {
    this.d.audit.emitVerdict({ rule, kind: "DENY", reason, approvalId: rec.view.approvalId });
    this.d.audit.write({ task: rec.permissionId ? "T3" : "T2", approval_id: rec.view.approvalId, verdict: { kind: "DENY", rule, reason }, ...viaAudit(recVia(rec)) });
  }

  /** V-052: count a payment that left this account in another form than approved (another nonce, value or data). It is recorded as spent
   *  (at least the approved amount; more if the mined transfer moved more of the same token) and flagged as SIGNED_MISMATCH. Returns what
   *  differs, for the window's message. */
  private countSent(rec: Rec, hash: Hex, t: { to: Address | null; value: bigint; input: Hex; nonce?: number }): string {
    const why = mismatchWhy(t, rec.tx!);
    if (rec.state === "signed") return why;   // already settled or counted (e.g. by /signed while the reconciler awaited the chain)
    const prev = this.counted.get(hash.toLowerCase());
    rec.state = "signed"; rec.txHash = hash;
    if (t.nonce !== undefined) rec.sentNonce = Number(t.nonce);
    if (prev && prev !== rec) return why;   // already recorded once for another approval
    const amount = countedAmount(rec, t);
    this.counted.set(hash.toLowerCase(), rec);
    this.d.vault.recordSpend({ token: lower(rec.token!.address), amount, ...spendRow(rec, amount), mode: "A", approvalId: rec.view.approvalId, txHash: hash, ts: this.now() });
    // only the nonce changed: the approved payment went out, so it is logged as sent (ALLOW), not as a refusal; anything else changed
    // (recipient, amount, data) stays a DENY SIGNED_MISMATCH, although it is counted too
    const nonceOnly = onlyNonceChanged(t, rec.tx!);
    const verdict = nonceOnly
      ? { kind: "ALLOW" as const, rule: "SENT_CHANGED_IN_WALLET", reason: `sent as approved except ${why} (changed in the wallet); counted as spent` }
      : { kind: "DENY" as const, rule: "SIGNED_MISMATCH", reason: `sent in another form than approved (${why}); counted as spent` };
    this.d.audit.emitVerdict({ ...verdict, approvalId: rec.view.approvalId });
    this.d.audit.write({
      task: "T2", approval_id: rec.view.approvalId, verdict,
      signed: { tx_hash: hash, to: rec.view.decoded.token ?? rec.tx!.to, data: `counted ${amount} (base units) towards the daily cap` },
      disclosed: { public_chain: ["from", "to", "amount", "token", "time"], rpc: ["tx broadcast"], model: ["local only"], logs: ["hashes, verdict"] },
      ...viaAudit(recVia(rec)),
    });
    return why;
  }

  /** Fail closed: the nonce was used by a transaction this app cannot match (sped up or replaced in the wallet?). Counted as spent. */
  private countUnverified(r: Rec): void {
    // main's V-028 recording (V-047: a swap's "to" is the router), from the reconciler's last step
    this.d.vault.recordSpend({ token: lower(r.token!.address), amount: r.resolved.amount!, ...spendRow(r, r.resolved.amount!), mode: "A", approvalId: r.view.approvalId, ts: this.now(), ...(r.sentHash ? { txHash: r.sentHash } : {}) });
    if (r.sentHash) this.counted.set(r.sentHash.toLowerCase(), r);
    r.state = "expired";
    this.denyAudit(r, "SPEND_UNVERIFIED", "its nonce was used by a transaction that could not be matched (sped up or replaced in the wallet?); the amount is counted as spent");
  }

  /** Another payment of this app was mined with this nonce from this account. */
  private usedByOurPayment(from: string, nonce: number, except: Rec): boolean {
    return [...this.recs.values()].some((o) => o !== except && o.state === "signed" && !!o.tx && lower(o.resolved.from) === from && (o.sentNonce ?? Number(o.tx.nonce)) === nonce);
  }

  /** V-052: search the blocks since the oldest open approval for payments from the account, and match each open approval to one that
   *  pays the same (recipient, value, data) with its nonce or a later one, mined after it was approved, and not another approval's.
   *  `complete`: accounts whose search has reached the head (a chain reader without the search counts as complete, as before V-052). */
  private async searchSent(open: Rec[]): Promise<{ match: Map<Rec, SentTx>; complete: Set<string> }> {
    const match = new Map<Rec, SentTx>(), complete = new Set<string>();
    const c = this.d.chain;
    const accounts = [...new Set(open.map((r) => lower(r.resolved.from)))];
    if (!c.sentTxs || !c.blockNumber) { for (const a of accounts) complete.add(a); return { match, complete }; }
    const head = await c.blockNumber().catch(() => null);
    if (head === null) return { match, complete };
    const taken = new Set<string>();
    for (const a of accounts) {
      const mine = open.filter((r) => lower(r.resolved.from) === a);
      for (const r of mine) r.approvedBlock ??= head;   // the head could not be read at approve: start from now
      const start = mine.reduce((m, r) => (r.approvedBlock! < m ? r.approvedBlock! : m), head);
      let next = this.searchNext.get(a) ?? start;
      if (next < start) next = start;
      const seen = this.searchSeen.get(a) ?? new Map<string, SentTx>();
      for (const [h, t] of seen) if (t.blockNumber < start) seen.delete(h);
      const to = head < next + SEARCH_MAX_BLOCKS - 1n ? head : next + SEARCH_MAX_BLOCKS - 1n;
      if (next <= to) {
        const got = await c.sentTxs(a as Address, next, to).catch(() => null);
        if (got) { for (const t of got) seen.set(t.hash.toLowerCase(), t); next = to + 1n; }
      }
      this.searchNext.set(a, next); this.searchSeen.set(a, seen);
      if (next > head) complete.add(a);
      for (const r of mine) {
        const n = Number(r.tx!.nonce), from = r.view.decoded.from;
        const claimed = (t: SentTx): boolean => {
          const h = t.hash.toLowerCase();
          if (taken.has(h) || this.counted.has(h)) return true;
          for (const o of this.recs.values()) if (o !== r && (o.sentHash?.toLowerCase() === h || o.txHash?.toLowerCase() === h)) return true;
          // an exact copy of another open approval's tx (its nonce too) is that approval's, unless it is an exact copy of this one as well
          return !sameTx(t, r.tx!, from) && open.some((o) => o !== r && o.state === "approved" && sameTx(t, o.tx!, o.view.decoded.from));
        };
        const found = [...seen.values()].filter((t) => t.blockNumber >= r.approvedBlock! && t.nonce >= n && samePayment(t, r.tx!, from) && !claimed(t)).sort((x, y) => x.nonce - y.nonce)[0];
        if (found) { match.set(r, found); taken.add(found.hash.toLowerCase()); }
      }
    }
    return { match, complete };
  }

  /** V-028 + V-052: settle or release Mode A transfers that were approved but never confirmed through /signed (window closed, receipt timed
   *  out, sent with another nonce, sped up / replaced in the wallet). Runs under the spend lock, at most every RECONCILE_EVERY_S, and only
   *  with a chain reader that can read the MINED nonce. Fail closed: an amount is released only when it provably was not sent (the reported
   *  transaction reverted, or its nonce went to another payment of this app), or by the wallet's / user's "not sent", or after 24 h. */
  /** Run the reconciler now, under the spend lock (main.ts calls it on a timer): a payment the approval window never reported (closed, the
   *  page timed out, the card expired while the wallet was open) is recorded without waiting for the next payment. Rate-limited inside. */
  async reconcileNow(): Promise<void> {
    const now = this.now();
    if (now - this.lastReconcile < RECONCILE_EVERY_S) return;
    const busy = [...this.recs.values()].some((r) => r.kind === "tx" && !!r.tx && !!r.token && spends(r.resolved)
      && (r.state === "approved" || (r.state === "rejected" && r.watchUntil !== undefined && now < r.watchUntil)));
    if (!busy) return;
    // its chain reads (nonce, blocks, receipts) go through Tor like /signed's when the user chose Tor; if Tor cannot connect, it waits
    await this.overTor("receipt", async () => { const release = await this.spendLock(); try { await this.reconcile(); } finally { release(); } }, () => undefined);
  }

  private async reconcile(): Promise<void> {
    const now = this.now();
    const open = [...this.recs.values()].filter((r) => r.state === "approved" && r.kind === "tx" && !!r.tx && spends(r.resolved) && !!r.token);
    // V-054: cancelled after a nonce refusal, still looked for until 24 h after the refusal
    const watched = [...this.recs.values()].filter((r) => r.state === "rejected" && r.watchUntil !== undefined && now < r.watchUntil && !!r.tx && spends(r.resolved) && !!r.token);
    if ((!open.length && !watched.length) || !this.d.chain.getMinedNonce || now - this.lastReconcile < RECONCILE_EVERY_S) return;
    this.lastReconcile = now;
    const mined = new Map<string, bigint | null>();
    const minedOf = async (from: string): Promise<bigint | null> => {
      if (!mined.has(from)) mined.set(from, await this.d.chain.getMinedNonce!(from as Address).catch(() => null));
      return mined.get(from) ?? null;
    };
    const search = await this.searchSent([...open.filter((r) => now - (r.approvedAt ?? now) < HELD_MAX_S), ...watched]);
    for (const r of open) {
      if (r.state !== "approved") continue;   // settled above, for an identical approval
      const from = lower(r.resolved.from), n = Number(r.tx!.nonce);
      if (now - (r.approvedAt ?? now) >= HELD_MAX_S) {
        r.state = "expired";
        this.denyAudit(r, "RESERVATION_RELEASED", "held 24 h without a result; like a spend that old, it no longer counts towards the daily cap");
        continue;
      }
      // 1. the hash the wallet reported
      if (r.sentHash) {
        const t = await this.d.chain.getTransaction(r.sentHash).catch(() => null);
        if (r.state !== "approved") continue;   // /signed settled it meanwhile (the chain reads above can take seconds in live mode)
        if (t && !!t.from && lower(t.from) === from) {
          const rc = await this.d.chain.txReceipt(r.sentHash).catch(() => null);
          if (r.state !== "approved") continue;
          if (rc?.status === "reverted") { r.state = "expired"; this.denyAudit(r, "RESERVATION_RELEASED", "the transaction reverted; nothing was transferred"); continue; }
          if (rc) { if (sameTx(t, r.tx!, r.view.decoded.from)) this.settle(r, r.sentHash); else this.countSent(r, r.sentHash, t); continue; }
          const m = await minedOf(from);
          if (r.state !== "approved") continue;
          if (m !== null && t.nonce !== undefined && m > BigInt(t.nonce)) {
            if (this.usedByOurPayment(from, Number(t.nonce), r)) { r.state = "expired"; this.denyAudit(r, "RESERVATION_RELEASED", "another payment of this app used the nonce of the reported transaction; it can never be mined"); }
            else this.countUnverified(r);
          }
          continue;   // not mined yet: stays reserved
        }
        // not found (yet), or not from this account: look for the payment like one without a reported hash
      }
      // 2. found on chain, with its own nonce or a later one
      const s = search.match.get(r);
      if (s) {
        const rc = await this.d.chain.txReceipt(s.hash).catch(() => null);
        if (r.state !== "approved") continue;
        if (rc?.status === "reverted") { r.state = "expired"; this.denyAudit(r, "RESERVATION_RELEASED", "the transaction reverted; nothing was transferred"); continue; }
        if (sameTx(s, r.tx!, r.view.decoded.from)) this.settle(r, s.hash); else this.countSent(r, s.hash, s);
        continue;
      }
      // 3. its nonce was used by a transaction nothing here can match: counted, so the cap is never under-counted
      const m = await minedOf(from);
      if (r.state !== "approved") continue;
      if (m !== null && m > BigInt(n) && search.complete.has(from) && !this.usedByOurPayment(from, n, r)) { this.countUnverified(r); continue; }
      // 4. otherwise (nonce still free, or used by another payment of this app) it stays reserved: the wallet may have sent it with another
      //    nonce that is not mined yet. Only the wallet's or the user's "not sent", the search finding it, or 24 h end that.
    }
    // V-054: a payment cancelled after a nonce refusal that was mined after all (a raised nonce that waited in a node's queue): counted now
    for (const r of watched) {
      const s = search.match.get(r);
      if (!s) continue;
      const rc = await this.d.chain.txReceipt(s.hash).catch(() => null);
      if (r.state !== "rejected" || r.watchUntil === undefined || !rc || rc.status === "reverted") continue;
      r.watchUntil = undefined;
      // it went out after all: logged as sent (ALLOW), not as a refusal
      this.d.audit.emitVerdict({ rule: "NONCE_REFUSED_BUT_SENT", kind: "ALLOW", reason: "the wallet had reported this payment as refused for its nonce, but it was mined after all; counted as spent", approvalId: r.view.approvalId });
      this.d.audit.write({ task: "T2", approval_id: r.view.approvalId, verdict: { kind: "ALLOW", rule: "NONCE_REFUSED_BUT_SENT", reason: "the wallet had reported this payment as refused for its nonce, but it was mined after all; counted as spent" }, ...viaAudit(recVia(r)) });
      if (sameTx(s, r.tx!, r.view.decoded.from)) this.settle(r, s.hash); else this.countSent(r, s.hash, s);
    }
  }
}

/** A Mode A approval that moves money and holds a reservation: a transfer, or a swap's step 2 (V-047). A swap's step 1 (the token approval)
 *  moves no money: it never counts towards the cap. */
function spends(r: Pick<ResolvedIntent, "action" | "swap">): boolean { return r.action === "transfer" || isSwapSpend(r); }
/** V-054: what POST /api/approvals/:id/nonce-refused answers. */
type NonceRefusedResult = { ok: boolean; outcome?: "released" | "counted" | "held"; reason?: string; txHash?: Hex };
/** The ledger row for a payment or swap counted from the chain (V-047: a swap's "to" is the router, kind "swap", no payee or category). */
function spendRow(r: Rec, amount: string): { to: Address; kind: "swap" | "payment"; category?: string } {
  const swap = isSwapSpend(r.resolved);
  return { to: swap ? SWAP_ROUTER : r.resolved.to!.address, kind: swap ? "swap" : "payment", ...(!swap && r.category ? { category: r.category } : {}) };
}

/** The mined tx equals the approved payload (to, value, data, sender; nonce and chain when the node reports them). */
function sameTx(t: { from: Address; to: Address | null; value: bigint; input: Hex; nonce?: number; chainId?: number }, tx: Tx, from: Address): boolean {
  return (t.to ?? "").toLowerCase() === tx.to.toLowerCase() && BigInt(t.value) === BigInt(tx.value) && t.input.toLowerCase() === tx.data.toLowerCase()
    && !!t.from && t.from.toLowerCase() === from.toLowerCase()
    && (t.nonce === undefined || String(t.nonce) === tx.nonce)
    && (t.chainId === undefined || t.chainId === tx.chainId);
}
/** V-052: the same payment (recipient, value, data, sender, chain), whatever the nonce. */
function samePayment(t: { from: Address; to: Address | null; value: bigint; input: Hex; chainId?: number }, tx: Tx, from: Address): boolean {
  return (t.to ?? "").toLowerCase() === tx.to.toLowerCase() && BigInt(t.value) === BigInt(tx.value) && t.input.toLowerCase() === tx.data.toLowerCase()
    && !!t.from && t.from.toLowerCase() === from.toLowerCase() && (t.chainId === undefined || t.chainId === tx.chainId);
}
/** The mined tx pays exactly what was approved (recipient, value, data); only its nonce (or fees) differ. */
function onlyNonceChanged(t: { to: Address | null; value: bigint; input: Hex }, tx: Tx): boolean {
  return (t.to ?? "").toLowerCase() === tx.to.toLowerCase() && BigInt(t.value) === BigInt(tx.value) && t.input.toLowerCase() === tx.data.toLowerCase();
}
/** V-052: what differs between a sent transaction and the approved one, in words. */
function mismatchWhy(t: { to: Address | null; value: bigint; input: Hex; nonce?: number }, tx: Tx): string {
  const d: string[] = [];
  if (t.nonce !== undefined && String(t.nonce) !== tx.nonce) d.push(`nonce ${t.nonce} instead of ${tx.nonce}`);
  if ((t.to ?? "").toLowerCase() !== tx.to.toLowerCase()) d.push(`sent to ${t.to ?? "a new contract"} instead of ${tx.to}`);
  if (BigInt(t.value) !== BigInt(tx.value)) d.push(`value ${t.value} wei instead of ${tx.value}`);
  if (t.input.toLowerCase() !== tx.data.toLowerCase()) d.push("other call data");
  return d.join(", ") || "sender or chain differs";
}
/** V-052: the base units to count for a payment sent in another form: the approved amount, or more when the mined transfer moved more of
 *  the same token (ETH value, or an ERC-20 transfer() call on the same token contract). */
function countedAmount(rec: Rec, t: { to: Address | null; value: bigint; input: Hex }): string {
  const approved = BigInt(rec.resolved.amount!);
  let moved = 0n;
  if (BigInt(rec.token!.address) === 0n) moved = BigInt(t.value);
  else if (t.to && t.to.toLowerCase() === rec.token!.address.toLowerCase()) {
    try { const dd = decodeFunctionData({ abi: ERC20_ABI, data: t.input }); if (dd.functionName === "transfer") moved = dd.args[1] as bigint; } catch { /* not a transfer */ }
  }
  return (moved > approved ? moved : approved).toString();
}
/** V-028: how often the reconciler may run, and how long an approved-but-never-sent payment keeps its reservation. */
const RECONCILE_EVERY_S = 10;
/** V-052: the longest an approved payment with an unknown outcome holds its reservation (the daily cap's own window). */
const HELD_MAX_S = 86400;
/** V-052: blocks the search for sent payments reads per reconciler run. */
const SEARCH_MAX_BLOCKS = 100n;

// ---------------------------------------------------------------------------------------------- pure helpers

export function decodeTransferTx(tx: Tx, token: Token): { to: Address; amount: string } | null {
  if (token.address === "0x0000000000000000000000000000000000000000") {
    return tx.data === "0x" ? { to: lower(tx.to), amount: BigInt(tx.value).toString() } : null;
  }
  if (tx.to.toLowerCase() !== token.address.toLowerCase() || BigInt(tx.value) !== 0n) return null;
  try {
    const d = decodeFunctionData({ abi: ERC20_ABI, data: tx.data });
    if (d.functionName !== "transfer") return null;
    return { to: lower(d.args[0] as string), amount: (d.args[1] as bigint).toString() };
  } catch { return null; }
}

/** Index (0-based, into the 40 hex digits after 0x) of the first/last position where two addresses differ; null when equal. */
export function diffRange(a: string, b: string): { first: number; last: number } | null {
  const x = a.replace(/^0x/i, "").toLowerCase(), y = b.replace(/^0x/i, "").toLowerCase();
  if (x.length !== 40 || y.length !== 40) return null;
  let first = -1, last = -1;
  for (let i = 0; i < 40; i++) if (x[i] !== y[i]) { if (first < 0) first = i; last = i; }
  return first < 0 ? null : { first, last };
}
/** The `length` hex digits of a checksummed address starting at 0-based `start`; null if the window is out of range. */
export function segmentOf(addr: string, start: unknown, length: unknown): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr) || !Number.isInteger(start) || !Number.isInteger(length)) return null;
  const s = start as number, l = length as number;
  if (s < 0 || l < 1 || s + l > 40) return null;
  return addr.slice(2 + s, 2 + s + l);
}

type SimilarTo = NonNullable<ApprovalView["decoded"]["similarTo"]>;
/** The saved contact a LOOKALIKE/HOMOGLYPH recipient imitates. Walks the book in the kernel's order with the kernel's rule (is_lookalike). */
function findSimilar(to: string, policy: Policy, rule: string): SimilarTo | undefined {
  const mk = (b: { address: string; label: string }): SimilarTo | undefined => {
    const d = diffRange(to, b.address);
    return d ? { label: b.label, address: checksum(b.address), firstDiff: d.first, lastDiff: d.last } : undefined;
  };
  for (const b of policy.book) if (isLookalike(to, b.address, policy.lookalike.prefix, policy.lookalike.suffix)) return mk(b);
  if (rule === "HOMOGLYPH") {   // the saved label itself is deceptive: compare with the genuine-looking contact that has the same folded name
    const me = policy.book.find((b) => b.address === to.toLowerCase());
    if (me) for (const b of policy.book) if (b.address !== me.address && skeleton(b.label) === skeleton(me.label)) return mk(b);
  }
  return undefined;
}

/** Typed confirmation for a CONFIRM verdict. Plain new/untrusted recipients: last 4 characters. LOOKALIKE / HOMOGLYPH: the last 4
 *  characters are useless (a look-alike shares them by construction), so the user must type a window starting at the first
 *  position where the recipient differs from the saved contact, and the approval view shows both addresses side by side. */
export function recipientConfirm(v: Verdict, humanAmount: string, to: string, policy: Policy, grant = false): { confirm: ApprovalView["confirm"]; similarTo?: SimilarTo } {
  if (v.kind !== "CONFIRM") return { confirm: { type: "none", hint: "Review the details and approve." } };
  const who = grant ? "payee" : "recipient";
  if (v.rule === "LOOKALIKE" || v.rule === "HOMOGLYPH") {
    const sim = findSimilar(to, policy, v.rule);
    const start = sim ? Math.min(sim.firstDiff, 36) : 16;
    const length = 4;
    const where = `characters ${start + 1} to ${start + length} of the 40 hex digits after 0x (first digit = 1)`;
    return {
      similarTo: sim,
      confirm: {
        type: "segment", start, length,
        hint: sim
          ? `This ${who} address looks like your saved contact "${sim.label}" but is DIFFERENT. Type ${where} of the ${who} address you want to pay; compare with the highlighted part of both addresses above.`
          : `The ${who} name uses look-alike characters. Type ${where} of the ${who} address you want to pay.`,
      },
    };
  }
  if (RECIPIENT_RULES.has(v.rule) || /recipient|address|lookalike|homoglyph|ens/i.test(v.reason + v.rule)) return { confirm: { type: "last4", hint: `Type the last 4 characters of the ${who} address shown above (…${checksum(to).slice(-4)}).` } };
  return { confirm: { type: "amount", hint: `Type the amount (${humanAmount}) to confirm.` } };
}

/** V-018: a document-origin payment always needs a typed confirmation, even when the kernel says ALLOW: the amount; and for a
 *  recipient that already needs one (untrusted -> last 4, look-alike -> segment), the amount AND those characters. */
export function documentConfirm(c: ApprovalView["confirm"], humanAmount: string): ApprovalView["confirm"] {
  const amt = `the amount (${humanAmount})`;
  if (c.type === "none") return { type: "amount", hint: `This payment was built from a document you added: type ${amt} to confirm.` };
  if (c.type === "last4") return { type: "amount+last4", hint: `This payment was built from a document and the recipient is not a saved contact: type ${amt} and the last 4 characters of the recipient address shown above.` };
  if (c.type === "segment") return { type: "amount+segment", start: c.start, length: c.length, hint: `${c.hint} Also type ${amt}: this payment was built from a document.` };
  return c;   // "amount" already; anything else stays as is (approve refuses unknown types)
}

/** V-039: an amount the user did not type in the chat (agent proposal, attached document) is typed in the approval window. */
export function untypedConfirm(c: ApprovalView["confirm"], humanAmount: string, why: string): ApprovalView["confirm"] {
  const amt = `the amount (${humanAmount})`;
  if (c.type === "none") return { type: "amount", hint: `${why}: type ${amt} to confirm.` };
  if (c.type === "last4") return { type: "amount+last4", hint: `${why}, and the recipient is not a saved contact: type ${amt} and the last 4 characters of the recipient address shown above.` };
  if (c.type === "segment") return { type: "amount+segment", start: c.start, length: c.length, hint: `${c.hint} Also type ${amt}: ${why.toLowerCase()}.` };
  return c;
}

/** Reject after `ms` (the reader has its own deadline; this one also covers a reader that never settles). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

export function footprint(kind: "tx" | "grant" | "siwe" | "revoke", remote: boolean, agent = false): string[] {
  const model = agent ? "Connected agent (MCP, may be cloud-hosted): sent these values; gets back only the approval id, status, verdict kind and expiry."
    : remote ? "Remote model: placeholders only (no names, addresses, amounts or balances)." : "Model: local only, nothing leaves this device.";
  const logs = "Logs: hashes, decoded fields and verdicts. Memos are never logged in clear.";
  switch (kind) {
    case "tx": return ["Public chain (forever): sender, recipient, token, amount, time, gas.", "RPC node sees: your address reads and the broadcast transaction.", "Stays local: the memo (never in calldata).", model, logs];
    case "grant": return agent ? [
      "On first redemption the delegation terms (cap, period, expiry, payee pin, session key) appear in calldata, permanently.",
      "Every payment made under it (by its schedule, or by you) is a public transaction from your session key to this payee (amount, time); scheduled ones are sent WITHOUT a further prompt.",
      "RPC node sees: your address reads and redemption transactions.", model,
      "The agent later sees (list_permissions): the permission handle, the payee's contact handle and label (never its address), the cap, used/remaining this period, expiry, and its schedule's amount, interval and next / last payment time.",
      logs,
    ] : ["On first redemption the delegation terms (cap, period, delegate) appear in calldata.", "RPC node sees: your address reads and redemption transactions.", model, logs];
    case "siwe": return ["Nothing on chain; the site learns your address.", model, logs];
    case "revoke": return ["Public chain (forever): a disableDelegation transaction from your account.", "RPC node sees: the broadcast transaction.", model, logs];
  }
}

/** Find a Delegation struct (delegate, delegator, authority, caveats, salt, signature) anywhere in stored JSON. */
export function findDelegation(json: string): { delegate: Address; delegator: Address; authority: Hex; caveats: { enforcer: Address; terms: Hex; args: Hex }[]; salt: bigint; signature: Hex } | null {
  let root: unknown; try { root = JSON.parse(json); } catch { return null; }
  const seen = new Set<unknown>();
  const walk = (n: any): any => {
    if (!n || typeof n !== "object" || seen.has(n)) return null;
    seen.add(n);
    if (n.delegate && n.delegator && n.authority && Array.isArray(n.caveats) && n.signature !== undefined) return n;
    for (const v of Object.values(n)) { const r = walk(v); if (r) return r; }
    return null;
  };
  const d = walk(root);
  if (!d) return null;
  return { delegate: d.delegate, delegator: d.delegator, authority: d.authority, caveats: d.caveats.map((c: any) => ({ enforcer: c.enforcer, terms: c.terms, args: c.args ?? "0x" })), salt: BigInt(d.salt ?? 0), signature: d.signature };
}

/** Pull the payload to decode out of the USER's text. */
export function extractPayload(text: string, action: "explain_tx" | "explain_signature" | string): { kind: "tx" | "eip712" | "siwe" | "eth_sign" | "personal_sign"; payload: unknown } | null {
  const j = firstJson(text);
  if (j && typeof j === "object") {
    const o = j as any;
    if (o.types && (o.domain || o.primaryType)) return { kind: "eip712", payload: o };
    if (o.to !== undefined || o.data !== undefined || o.input !== undefined) {
      // eth_sendTransaction params (WalletConnect, dapps) write `value` as a JSON-RPC hex quantity ("0x0"); the kernel takes decimal
      const value = typeof o.value === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(o.value) ? BigInt(o.value).toString() : o.value;
      return { kind: "tx", payload: { ...o, ...(o.input && !o.data ? { data: o.input } : {}), ...(value !== undefined ? { value } : {}) } };
    }
  }
  if (/wants you to sign in with your ethereum account/i.test(text)) return { kind: "siwe", payload: { message: text.slice(text.search(/\S+ wants you to sign in/i)) } };
  if (/\beth_sign\b/i.test(text)) { const h = text.match(/0x[0-9a-fA-F]{2,}/)?.[0]; return { kind: "eth_sign", payload: h ?? text }; }
  if (/\b7702\b|authorization list|eip-7702/i.test(text)) return { kind: "eip7702", payload: { text } } as any;
  const hex = text.match(/0x(?:[0-9a-fA-F]{2}){4,}/g)?.sort((a, b) => b.length - a.length)[0];
  if (hex && hex.length !== 42) return { kind: "tx", payload: { data: hex } };
  if (action === "explain_signature") {
    const q = text.match(/["“]([^"”]{3,})["”]/)?.[1];
    // the kernel protocol's personal_sign / eth_sign payload is the message itself (a string), not an object
    if (q) return { kind: "personal_sign", payload: q };
  }
  return null;
}

function firstJson(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; } }
  }
  return null;
}

export { ensNamesIn, memoHash, getAddress, nullIrrelevant };

/** The approval's payload digest for a grant (V-033): keccak256 of JCS(GrantRequest), or of JCS({ grant, schedule }) when schedule
 *  terms were proposed with it. Either way the kernel's approval id binds exactly what the approval window shows. */
export function grantDigest(gr: GrantRequest, schedule?: ScheduleTerms): Hex {
  return keccak256(stringToHex(canonicalize(schedule ? { grant: gr, schedule } : gr) as string));
}
/** What the approval window shows for proposed schedule terms: human units, the number of slots before expiry and their total. */
export function scheduleProposalView(t: ScheduleTerms, token: Pick<Token, "symbol" | "decimals">, expiryTs: number): ScheduleProposalView {
  const payments = t.firstAt < expiryTs ? Math.ceil((expiryTs - t.firstAt) / t.intervalSeconds) : 0;
  return {
    amount: `${fromBaseUnits(t.amount, token.decimals)} ${token.symbol}`, everyDays: t.intervalSeconds / 86400, firstAt: new Date(t.firstAt * 1000).toISOString(),
    payments, total: `${fromBaseUnits(BigInt(t.amount) * BigInt(payments), token.decimals)} ${token.symbol}`,
  };
}
