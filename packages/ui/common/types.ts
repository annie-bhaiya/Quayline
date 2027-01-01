// Browser-side mirror of contracts/http-api.md (types only; no runtime import of @quayline/shared).
import type { Hex, Intent, Prov, Tx, Token, Verdict, VerdictKind, Policy, StandingPermission, AuditLine, Budget } from "../../shared/src/types.ts";
export type { Hex, Intent, Prov, Tx, Token, Verdict, VerdictKind, Policy, StandingPermission, AuditLine, Budget };

/** GET /api/schedules (orchestrator ScheduleView, V-031): human units, no addresses. */
export interface ScheduleRow {
  id: string; permission: string; payee: string | null; token: string | null; amount: string; everySeconds: number;
  nextDue: string; lastRun: string | null; lastTx: string | null; enabled: boolean; missed: number; lastCode: string | null;
}

export type TurnStatus = "explained" | "clarify" | "pending_approval" | "denied" | "secret_blocked" | "error";

export interface ApprovalDecoded {
  action: string;
  toChecksum?: string; toLabel?: string; toProv?: Prov;
  amount?: string; token?: string; tokenAddress?: string;
  feeMaxEth?: string; chainId: number; nonce?: string;
  contract?: string; data?: Hex; value?: string;
  siweMessage?: string; siweDomain?: string;
  /** durationDays / periods / worstCaseTotal: V-015 (worst case = periods x periodAmount, periods = ceil(duration / period)). */
  grant?: { periodAmount: string; periodDays: number; expiryIso: string; payee: string; durationDays?: number; periods?: number; worstCaseTotal?: string };
  descriptor?: string;
  /** LOOKALIKE / HOMOGLYPH only: the saved contact this recipient imitates (indexes are 0-based, inclusive, into the 40 hex digits after 0x). */
  similarTo?: { label: string; address: string; firstDiff: number; lastDiff: number };
  /** Not in the frozen contract; used if the orchestrator provides it (see CONTRACT_ISSUES.md). */
  from?: string;
}

/** "segment": type `length` hex digits from 0-based `start` of the 40 digits after 0x of the recipient address.
 *  "amount+last4" / "amount+segment" (V-018, document-origin payments): the amount AND the address characters (two inputs). */
export type ConfirmType = "none" | "amount" | "last4" | "segment" | "amount+last4" | "amount+segment"
  /** V-046 NFT transfers: the token id (`typed`), or the token id (`typedAmount`) AND the address characters (`typed`). */
  | "token_id" | "token_id+last4" | "token_id+segment";
export interface Confirm { type: ConfirmType; hint: string; start?: number; length?: number }

/** V-018: where a document-origin payment's values came from (contracts/http-api.md `ApprovalView.document`). */
export interface DocumentOrigin {
  kind: "qr" | "image"; addedAt: string; sha256Prefix: string;
  sources: { recipient: "document"; chain: "document" | "defaulted"; amount: "document" | "assistant" | "you"; token: "document" | "assistant" | "you" };
  printedTo: string; contact: { label: string } | null; previousPayments: number;
  payeeName: string | null; invoiceNo: string | null; ignored: string[]; warnings: string[]; duplicate?: string;
}

export interface ApprovalView {
  approvalId: Hex; expiry: string;
  mode: "A" | "B";
  kind: "tx" | "siwe" | "grant";
  verdict: Verdict;
  decoded: ApprovalDecoded;
  publicFootprint: string[];
  modelProposed: Intent;
  warnings: string[];
  confirm: Confirm;
  tx?: Tx;
  typedData?: unknown;
  /** Grants a connected agent proposed (V-015): shown as a plain statement of what the grant allows (V-033: the agent cannot pay from it). */
  agentGrant?: { skill: string; summary: string };
  /** V-033: automatic payments proposed with this grant; bound into the approval id. Approving needs the "pay automatically" tick. */
  schedule?: ScheduleProposal;
  /** V-018: built from a document the user added on the intake page. */
  document?: DocumentOrigin;
  /** V-043: prepared with "Use Tor for payments" on (the network provider saw this Tor exit, not the user's IP). */
  network?: { tor: boolean; exitIp?: string };
  /** V-046: an NFT transfer. `name` / `symbol` come from the contract itself: untrusted display data. */
  nft?: NftApproval;
  /** V-047: one step of a token swap (contracts/http-api.md `SwapView`). */
  swap?: SwapView;
}
export interface NftApproval { collection: string; tokenId: string; standard: "ERC721"; name: string | null; symbol: string | null; nameNote: string; checked: string }
/** V-046: the chat window's import card (orchestrator NftImportView). */
export interface NftImport { standard: "ERC721" | "ERC1155"; collection: string; tokenId: string; owner: string; chainId: number; name: string | null; symbol: string | null; nameNote: string; balance?: string }

/** V-047: a swap step as the approval window shows it. Human units; the quote is a testnet pool's (untrusted, not a market price). */
export interface SwapView {
  step: "approve" | "swap"; stepNo: number; steps: number;
  tokenIn: { symbol: string; address: string }; tokenOut: { symbol: string; address: string };
  amountIn: string; quotedOut: string; minOut: string; fee: number; slippageBps: number; rate: string;
  deadline: string; router: string; pool: string; testnet: string;
}
/** V-047: POST /api/tokens/inspect. */
export interface TokenInspect { address: string; decimals: number; onchainSymbol: string; suggested: string | null; conflict: string | null; listed: boolean }

export interface ChatAttachment { kind: "pdf" | "web" | "text"; name: string; content: string }
export interface ChatResponse {
  presentation?:
    | { kind: "balance"; scope: string; assets: { symbol: string; amount: string }[]; recent: string[] }
    | { kind: "capabilities"; prompt: string }
    | { kind: "calculation" | "condition" | "cancelled" | "recipient" | "sign-in" | "payload" };
  turnId: string; status: TurnStatus; message: string; question?: string;
  approval?: ApprovalView; verdict?: Verdict;
}
export interface ScheduleProposal { amount: string; everyDays: number; firstAt: string; payments: number; total: string }
export interface ApproveResponse { ok: boolean; reason?: string; tx?: Tx; approvalId: Hex }
/** The optional cloud planner the stack was started with (V-025); null = Local only. */
export interface CloudInfo { provider: "claude" | "openai"; model: string; host: string; /** the Python privacy layer's state (V-026) */ privacyFilter?: string }
export interface PolicyResponse { policy: Policy; owner: string; settings: Record<string, string>; cloud?: CloudInfo | null; /** V-027 */ privacyFilter?: string; /** V-043 */ tor?: TorView }
/** V-043 "Use Tor for payments": the effective choice, whether this start can use Tor, and the Tor egress state. */
export interface TorView {
  on: boolean; available: boolean; connect?: "app" | "payment";
  status: { tor: "off" | "starting" | "on" | "stopping" | "error"; exitIp: string | null; transport?: "direct" | "snowflake" | null; keep?: boolean; lastConnectMs: number | null; openPayments: number; stopsAt: number | null;
    binary: string | null; lastError: string | null; counts: { direct: number; tor: number; torFailed: number }; upstreamHost: string; idleSeconds: number } | null;
}
export interface ContactRow { id: string; label: string; address: string; prov: Prov; ensName?: string; confirmed: boolean }
export type PermissionRow = StandingPermission & { spentThisPeriod?: string };

export interface VerdictEvent { ts: string; rule: string; kind: VerdictKind; reason: string; approvalId?: string }
