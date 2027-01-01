import type { Address, Hex, Intent, Prov, Token, Tx, Verdict } from "../../shared/src/index.ts";
import type { ModelCall } from "./llm.ts";

export type TurnStatus = "explained" | "clarify" | "pending_approval" | "denied" | "secret_blocked" | "error";

export interface Attachment { kind: "pdf" | "web" | "text"; name: string; content: string }
export interface ChatRequest { text: string; attachments?: Attachment[]; origin?: string }

export interface PeriodicGrantData { periodAmount: string; periodDuration: number; startTime: number; justification: string }
/** ERC-7715 periodic permission: an ERC-20 (`erc20-token-periodic`, with the token) or native ETH (`native-token-periodic`, V-022). */
export type GrantPermission =
  | { type: "erc20-token-periodic"; data: PeriodicGrantData & { tokenAddress: Address } }
  | { type: "native-token-periodic"; data: PeriodicGrantData };
export interface GrantRequest {
  chainId: number; expiry: number;
  signer: { type: "account"; data: { address: Address } };
  permission: GrantPermission;
  payee: Address;
}
/** The token a grant is for, lower case: the ERC-20 address, or the zero address for native ETH. */
export function grantToken(g: Pick<GrantRequest, "permission">): Address {
  return (g.permission.type === "native-token-periodic" ? "0x0000000000000000000000000000000000000000" : g.permission.data.tokenAddress.toLowerCase()) as Address;
}

export interface ApprovalView {
  approvalId: Hex; expiry: string;
  mode: "A" | "B";
  kind: "tx" | "siwe" | "grant";
  verdict: Verdict;
  decoded: {
    action: string;
    from: Address;
    toChecksum?: string; toLabel?: string; toProv?: Prov;
    amount?: string; token?: string; tokenAddress?: string;
    feeMaxEth?: string; chainId: number; nonce?: string;
    contract?: string; data?: Hex; value?: string;
    siweMessage?: string; siweDomain?: string;
    /** durationDays / periods / worstCaseTotal (V-015): periods = ceil(duration / period), worst case = periods x periodAmount. */
    grant?: { periodAmount: string; periodDays: number; expiryIso: string; payee: string; durationDays?: number; periods?: number; worstCaseTotal?: string };
    descriptor?: string;
    /** LOOKALIKE / HOMOGLYPH: the saved contact this recipient imitates. firstDiff/lastDiff = 0-based inclusive indexes into the 40 hex digits after 0x where the two addresses differ. */
    similarTo?: { label: string; address: string; firstDiff: number; lastDiff: number };
  };
  publicFootprint: string[];
  /** V-043: set when this payment was prepared with "Use Tor for payments" on: its chain requests (build, simulation) went through
   *  Tor, so the RPC saw this Tor exit, not the user's IP. The wallet's own broadcast is not covered (MetaMask uses its own RPC). */
  network?: { tor: boolean; exitIp?: string };
  modelProposed: Intent;
  warnings: string[];
  /** "segment": type `length` hex digits starting at 0-based `start` (into the 40 digits after 0x) of the recipient address.
   *  "amount+last4" / "amount+segment" (V-018, document-origin payments to an untrusted / look-alike recipient): the amount
   *  (approve `typedAmount`) AND the address characters (approve `typed`). */
  confirm: { type: ConfirmType; hint: string; start?: number; length?: number };
  tx?: Tx;
  typedData?: GrantRequest;
  /** Grants proposed by a connected agent only (V-015): the approval window shows `summary` (a plain statement of what the grant
   *  allows). V-033: the agent can never spend from it; payments happen only by `schedule` (below) or by the user. */
  agentGrant?: { skill: string; summary: string };
  /** V-033: automatic payments proposed WITH this grant. The terms are bound into the approval id (payload digest = keccak256 of
   *  JCS({ grant, schedule })), so approving the grant approves exactly these terms; the approval window shows them with a
   *  required "pay automatically" tick (approve carries acceptSchedule: true). Once the permission is granted, the orchestrator's
   *  scheduler pays `amount` every `everyDays` from it, first at `firstAt`, through the full Mode B check chain. */
  schedule?: ScheduleProposalView;
  /** V-018: the payment was built from a document the user added on the intake page (a QR code or an invoice image). The approval
   *  window shows where every value came from. Values here are for the user's own approval window only (never sent to the agent). */
  document?: DocumentOriginView;
  /** V-042: every active budget (in this token) the payee is a member of, with what this payment does to it. Empty = budgets exist
   *  in this token but the payee is in none of them (the card says so). Absent = no budgets in this token. */
  budgets?: BudgetImpactView[];
  /** V-044: the user's own category for this payment (chat payments only). The approval window shows it pre-filled with `suggested`
   *  (from the payment's reason) and lets the user change or clear it; what they leave there is saved with the payment. */
  category?: PaymentCategoryChoice;
  /** V-047: a token swap step (Uniswap v3, Sepolia). Built by code from the kernel's template; shown by the approval window's swap section. */
  swap?: SwapView;
  /** V-046: an NFT transfer (nft/transfer.ts). `name` / `symbol` are the contract's own words: untrusted display data. */
  nft?: NftApprovalView;
}

/** V-046. The token the approval moves. `collection` is checksummed and always shown in full. */
export interface NftApprovalView {
  collection: string; tokenId: string; standard: "ERC721";
  name: string | null; symbol: string | null;
  /** Always set: why the name proves nothing. */
  nameNote: string;
  /** How ownership was checked before the proposal (ERC-165 + ownerOf, then ownerOf after the simulated transfer). */
  checked: string;
}

/** V-046: the NFT import card in the chat window ("import my NFT 0x… #42"). Built only from the orchestrator's own chain reads. */
export interface NftImportView {
  standard: "ERC721" | "ERC1155"; collection: string; tokenId: string;
  /** The account that owns it (the wallet's account, checksummed): the chat window refuses to call wallet_watchAsset for another one. */
  owner: string; chainId: number;
  name: string | null; symbol: string | null; nameNote: string;
  balance?: string;
}

/** V-047: what the approval window shows for one step of a swap. Human units; the quote is untrusted pool state on a testnet. */
export interface SwapView {
  /** "approve" = step 1 of 2 (exact allowance to the router); "swap" = the swap itself (step 2 of 2, or 1 of 1 for ETH or an exact allowance already in place). */
  step: "approve" | "swap"; stepNo: number; steps: number;
  tokenIn: { symbol: string; address: string }; tokenOut: { symbol: string; address: string };
  amountIn: string; quotedOut: string; minOut: string;
  /** Pool fee tier, e.g. 500 = 0.05 %. */
  fee: number; slippageBps: number;
  /** "1 ETH = 31,866.2 USDC" from the quote (exact decimal arithmetic on base units, cut to 6 significant digits). */
  rate: string;
  deadline: string; router: string; pool: string;
  /** Always set on Sepolia: "Testnet price — not a real market price." */
  testnet: string;
}

export interface PaymentCategoryChoice {
  /** a category the reason matches (the user's own: a budget, an expense, an earlier payment) or, if none, the reason itself (at most 2 words); null = no suggestion */
  suggested: string | null;
  /** the user's existing categories, for the picker (at most 20) */
  known: string[];
}

export interface BudgetImpactView {
  id: string; label: string | null; category: string; token: string;
  /** Human units: the limit, what is already counted (this payment excluded), and the total after it. */
  limit: string; used: string; after: string;
  hard: boolean; over: boolean;
  window: { kind: "rolling"; periodDays: number } | { kind: "fixed"; start: string; end: string };
}

export interface ScheduleProposalView {
  /** per payment, e.g. "2 USDC" */
  amount: string; everyDays: number;
  /** first payment (ISO); if the grant is confirmed after it, the first slot of the same grid that is still on time */
  firstAt: string;
  /** slots in [firstAt, expiry) and their total: the most this schedule can ever pay */
  payments: number; total: string;
}

export type ConfirmType = "none" | "amount" | "last4" | "segment" | "amount+last4" | "amount+segment"
  /** V-046 NFT transfers: the token id (approve `typed`), or the token id (approve `typedAmount`) AND address characters (`typed`). */
  | "token_id" | "token_id+last4" | "token_id+segment";

export interface DocumentOriginView {
  kind: "qr" | "image";
  /** ISO time the file was read on this device. */
  addedAt: string;
  /** First 8 hex digits of the sha256 of the file (or of the pasted string). */
  sha256Prefix: string;
  sources: { recipient: "document"; chain: "document" | "defaulted"; amount: "document" | "assistant" | "you"; token: "document" | "assistant" | "you" };
  /** The address as printed in the document (the decoded view shows it checksummed). */
  printedTo: string;
  /** The saved contact whose address equals the recipient exactly, or null. */
  contact: { label: string } | null;
  /** Earlier payments to this address recorded in this wallet's ledger (0 = first payment). */
  previousPayments: number;
  /** Text printed in the document: shown as such, never verified. */
  payeeName: string | null;
  invoiceNo: string | null;
  /** QR parameters the reader dropped (gas, gasLimit, gasPrice). */
  ignored: string[];
  /** Reader warning codes (NO_CHECKSUM, CHAIN_DEFAULTED, AMOUNT_AMBIGUOUS, FIAT_AMOUNT, OCR_LOW_CONFIDENCE). */
  warnings: string[];
  /** Set when the same document (or the same payee + amount + token + invoice number) already led to a signed payment in this run. */
  duplicate?: string;
}

export interface TurnResponse {
  presentation?:
    | { kind: "balance"; scope: string; assets: { symbol: string; amount: string }[]; recent: string[] }
    | { kind: "capabilities"; prompt: string }
    | { kind: "calculation" | "condition" | "cancelled" | "recipient" | "sign-in" | "payload" };
  turnId: string; status: TurnStatus; message: string;
  question?: string; approval?: ApprovalView; verdict?: Verdict;
  /** Per-stage latency in ms (secret_filter, llm, slots, provenance, build, simulate, check). */
  timingsMs?: Record<string, number>;
  /** Pipeline trace for the UI: every stage start/finish with a short summary and scrubbed detail (also streamed as SSE `step`). */
  trace?: TraceStep[];
  /** Every model call this turn made, exactly as sent and as answered (chat window only; never in the audit log or SSE). */
  modelCalls?: ModelCall[];
  /** V-042 `log_expense`: an expense record for the user to confirm in the chat window (nothing is stored until they save it). */
  expense?: ExpenseProposalView;
  /** V-044: the semantic tools the model called this turn (names and counts only, never values). */
  semantic?: { tool: string; ok: boolean; summary: string }[];
  /** V-046 nft_import: the verified NFT, for the chat window's "Add to MetaMask" card. Nothing is signed. */
  nftImport?: NftImportView;
}

/** What the chat window shows for "add 0.5 ETH to chocolate". The category is the user's choice; `suggested` is the local model's
 *  guess among the user's own categories (null when masked, no model, or no fit). `budgets`: every budget in this token, so the
 *  card can show the effect of the chosen category before saving. */
export interface ExpenseProposalView {
  amount: string; token: TokenSym; day: string; note: string | null;
  categories: string[]; suggested: string | null;
  budgets: { id: string; label: string | null; category: string; limit: string; used: string; hard: boolean; active: boolean }[];
}

export interface TraceStep {
  turnId: string; seq: number;
  /** secret_filter | llm | provenance | slots | build | simulate | check | verdict | approval | turn */
  step: string;
  status: "start" | "done" | "info" | "warn" | "deny" | "error";
  ts: string; ms?: number; summary?: string; detail?: unknown;
}

/** Reader output, validated and tagged by code (never by the model). */
export type FieldKind = "address" | "amount" | "token" | "payee_name" | "due_date" | "memo";
export interface TypedField { kind: FieldKind; value: string; prov: "UNTRUSTED"; source: string }

export interface ContactView { id: string; name: string; address: Address }

export interface PlannerContext {
  userText: string;
  contacts: ContactView[];
  balances: { symbol: string; amount: string }[];
  memos: string[];
  /** ENS names typed by the user and verified (forward + reverse) by our own RPC. */
  ens: { name: string; address: Address }[];
  /** Typed, validated fields from the quarantined reader (no free text except short payee names). */
  docFields: TypedField[];
  /** Placeholders only (the Redactor ran): Cloud mode, or the local model with personal data turned off (V-027). */
  remote: boolean;
  /** Answered by the cloud model (V-025). Implies `remote`. */
  cloud?: boolean;
  /** V-047: the symbols in the user's token list (the planner's token fields may only name these). Absent = ETH, USDC. */
  tokens?: string[];
}
export interface PlannerApi {
  plan(ctx: PlannerContext): Promise<Intent>;
  /** V-042: suggest one of the USER's own categories for an expense note, or null. Local model only; a suggestion the user confirms. */
  suggestCategory?(note: string, categories: string[]): Promise<string | null>;
  /** V-044: one constrained-JSON chat turn for the semantic loop, on the model the turn is set to (`cloud`: the cloud model). */
  converse?(o: { cloud: boolean }, messages: { role: "system" | "user" | "assistant"; content: string }[], schema: Record<string, any>, name: string): Promise<unknown>;
}
/** Document gate: what the reader may see. `mask` turns the document text into placeholder text before it reaches the reader's model
 *  (it may throw to refuse); `restore` maps a value the model returned back to the real value, on this device. */
export interface ReaderMask { mask(text: string): string; restore(value: string): string }
export interface ReaderApi { read(att: Attachment, gate?: ReaderMask): Promise<TypedField[]> }

/** A symbol from the user's token list (V-047: not only ETH / USDC). */
export type TokenSym = string;
export type { Address, Hex, Intent, Prov, Token, Tx, Verdict };
