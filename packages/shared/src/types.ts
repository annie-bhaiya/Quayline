// Shared types — mirror contracts/kernel-protocol.md exactly. Do not diverge.
export type Hex = `0x${string}`;
export type Address = Hex; // always lowercase in kernel I/O
export type Prov = "USER_TYPED" | "ADDRESS_BOOK" | "ENS_VERIFIED" | "UNTRUSTED";

export type Action =
  | "explain_balance" | "explain_tx" | "explain_signature"
  | "transfer" | "grant_allowance" | "revoke_allowance" | "siwe" | "log_expense" | "clarify"
  | "nft_transfer" | "nft_import"
  | "swap";

/** Model output (contracts/intent.schema.json). */
export interface Intent {
  action: Action;
  to: string | null;
  amount: string | null;
  /** A symbol from the user's token list (V-047: any token the user added, not only ETH / USDC). For a swap: the token paid in. */
  token: string | null;
  memo: string | null;
  question: string | null;
  period_days: number | null;
  duration_days: number | null;
  /** V-046 nft_transfer / nft_import: the collection contract and the token id (decimal string). Absent = null. */
  collection?: string | null;
  token_id?: string | null;
  /** V-047 swap only: the token received (a symbol from the user's token list). `amount` / `token` are the exact input. */
  token_out?: string | null;
}

export interface Token { symbol: string; address: Address; decimals: number }
export interface Party { address: Address; prov: Prov | "NO_MATCH"; label?: string }

export interface ResolvedIntent {
  action: Action;
  chainId: number;
  from: Address;
  token?: Token;
  to?: Party;
  amount?: string;
  periodSeconds?: string;
  expiry?: string;
  permissionId?: string;
  siwe?: { message: string; origin: string };
  /** V-046 nft_transfer: the ERC-721 token to move. `label` = the contract's own name(): display only, untrusted, not hashed. */
  nft?: NftRef;
  /** V-047 swap only (token / amount = what is paid in). */
  swap?: SwapTerms;
}

/** V-047: the swap terms bound into a swap approval (contracts/kernel-protocol.md "swap"). Two steps, two approvals. */
export interface SwapTerms {
  step: "approve" | "swap";
  tokenOut: Token;
  /** Uniswap v3 fee tier of the pool: 100 | 500 | 3000 | 10000. */
  fee: number;
  /** The quote (untrusted) and the minimum output the swap accepts, both base units of tokenOut. */
  quotedOut: string;
  minOut: string;
  slippageBps: number;
  /** Unix seconds; the router refuses the swap after it. */
  deadline: string;
}
export interface NftRef { collection: Address; tokenId: string; standard: "erc721"; label?: string }

export interface Tx {
  chainId: number; nonce: string; maxPriorityFeePerGas: string; maxFeePerGas: string;
  gas: string; to: Address; value: string; data: Hex;
}

export interface SimDiff {
  blockNumber: string;
  reverted: boolean;
  ethTransfers: { from: Address; to: Address; amount: string }[];
  erc20Transfers: { token: Address; from: Address; to: Address; amount: string }[];
  /** kind "erc721" (V-046): a 4-topic Approval(owner, approved, tokenId); `amount` is then the token id. */
  approvals: { token: Address; owner: Address; spender: Address; amount: string; kind: "erc20" | "all" | "erc721" }[];
  codeChanges: { address: Address; codeHash: Hex }[];
  unknownEvents: { address: Address; topic0: Hex }[];
  /** V-046: ERC-721 Transfer logs (4 topics). Present only when there is at least one, so every other diff hashes as before.
   *  `ownerAfter`: ownerOf(tokenId) read right after the tx in the same simulated block (omitted if that read fails). */
  nftTransfers?: { token: Address; from: Address; to: Address; tokenId: string; ownerAfter?: Address }[];
  /** V-047: allowance(owner, spender) read right after the simulated tx (swaps only; omitted otherwise, so other ids are unchanged). */
  allowancesAfter?: { token: Address; owner: Address; spender: Address; amount: string }[];
}

export interface BookEntry { address: Address; label: string; prov: Prov }

/** A per-recipient, per-token allowance with a refill period (the "budget": e.g. Bob groceries 100 USDC / 30 days).
 *  Vocabulary borrowed from Zodiac Roles v2 allowances and ERC-7579 Smart Sessions spending limits (both SECONDARY sources, see DECISIONS V-029):
 *  a balance that refills every period. A payment that would push the rolling-window total over `amount` becomes CONFIRM, never ALLOW.
 *  It can only tighten: it never turns a CONFIRM or DENY into ALLOW. */
export interface Budget {
  /** Stable id, `^[a-z0-9_-]{1,32}$`. */
  id: string;
  /** Legacy (V-029): one saved-contact id. New budgets use `contacts`; `budgetMembers()` reads either. */
  contact?: string;
  /** V-042: member payees (`contact:ram`, ...), 1..50. WHO counts against the budget is the user's data, never the model's. */
  contacts?: string[];
  /** V-042: category name ("groceries", lowercase); manual expenses with this category count too. */
  category?: string;
  /** Token contract address, lowercase (0x000… = ETH). */
  token: Address;
  /** Base units per window. */
  amount: string;
  /** Rolling window in days, 1..366. Exactly one of periodDays or start+end. */
  periodDays?: number;
  /** V-042 fixed window, YYYY-MM-DD (UTC), inclusive, at most 366 days. */
  start?: string;
  end?: string;
  /** V-042: true = a payment over the budget is refused (DENY), not just confirmed. */
  hard?: boolean;
  /** Optional human label ("Groceries"), at most 40 characters. */
  label?: string;
  /** Filled in by the orchestrator for the kernel (lowercase address of a legacy `contact`). Never stored. */
  address?: Address;
  /** Filled in by the orchestrator for the kernel (lowercase member addresses). Never stored. */
  addresses?: Address[];
}

export interface Policy {
  chainIds: number[];
  tokens: Token[];
  perTxCap: Record<string, string>;
  dailyCap: Record<string, string>;
  newRecipientCap: Record<string, string>;
  maxFeeWei: string;
  maxGas: string;
  contracts: { address: Address; selectors: Hex[] }[];
  book: BookEntry[];
  lookalike: { prefix: number; suffix: number };
  approvalTtlSeconds: number;
  grant: { maxPeriodSeconds: string; maxExpirySeconds: string };
  siwe: { maxValiditySeconds: number };
  /** Optional per-recipient allowances (see Budget). Absent = none. */
  budgets?: Budget[];
  /** V-047: the most slippage a swap may accept, in basis points (absent = 50). Raising it is a widening (owner signature). */
  maxSlippageBps?: number;
}

export type VerdictKind = "ALLOW" | "CONFIRM" | "CLARIFY" | "DENY";
export interface Verdict { kind: VerdictKind; reason: string; rule: string; approvalId?: Hex; expiry?: string }

/** One audit line (PDF §13). */
export interface AuditLine {
  ts: string;
  task: "T1" | "T2" | "T3" | "T4" | "BLOCKED" | "CLARIFY" | "AUDIT_RESET";
  approval_id: string | null;
  model_proposed: Intent | null;
  verdict: { kind: VerdictKind | "SECRET_BLOCKED" | "REFUSED"; rule: string; reason: string } | null;
  user_authorised: Record<string, string> | null;
  signed: { tx_hash: string | null; to: string; data: string } | null;
  disclosed: { public_chain: string[]; rpc: string[]; model: string[]; logs: string[] };
  /** Who originated the action this line is about (DECISIONS V-015). "agent" = a connected agent through /api/agent/* (MCP);
   *  absent = the app itself (chat window / approval window). */
  source?: "agent" | "scheduler";
  /** MCP tool (skill) name, only with source "agent". */
  skill?: string;
  /** V-018: the document this line is about (sha256 prefix + kind). Never the file, never any text read from it. */
  document?: { sha256: string; kind: "qr" | "image" };
  /** V-040 tamper evidence: position in the chain, sha256 of the previous line's bytes, and (keyed mode) the line's HMAC. */
  seq?: number; prev?: string; mac?: string;
}

// ---------- Component interfaces (the seams between packages) ----------

export interface KernelApi {
  ping(): Promise<{ version: string; /** optional kernel capabilities, e.g. "budgets" */ features?: string[] }>;
  build(p: { intent: ResolvedIntent; nonce: string; maxFeePerGas: string; maxPriorityFeePerGas: string; gas: string }): Promise<{ tx: Tx }>;
  check(p: { intent: ResolvedIntent; policy: Policy; spentToday: Record<string, string>; /** budget id -> base units already spent in its rolling window */ budgetUsed?: Record<string, string>; tx?: Tx; simDiff?: SimDiff; payloadDigest?: Hex; now: string }): Promise<Verdict>;
  approvalId(p: { intent: ResolvedIntent; tx?: Tx; payloadDigest?: Hex; simDiff?: SimDiff | null; expiry: string }): Promise<{ approvalId: Hex }>;
  verify(p: { approvalId: Hex; intent: ResolvedIntent; tx?: Tx; payloadDigest?: Hex; simDiff?: SimDiff | null; expiry: string; now: string }): Promise<{ ok: boolean; reason: string }>;
  decode(p: { kind: "tx" | "eip712" | "siwe" | "eth_sign" | "personal_sign" | "eip7702"; payload: unknown; policy?: Policy }): Promise<{ summary: string; fields: Record<string, unknown>; blocked: boolean; rule?: string; reason?: string }>;
  checkRedemption(p: { intent: ResolvedIntent; redeemCalldata: Hex; delegation: unknown; policy: Policy; spentToday: Record<string, string>; simDiff: SimDiff; now: string }): Promise<Verdict>;
}

export interface SimulatorApi {
  /** Simulate an unsigned tx from `from` at the fork head; returns the SimDiff. */
  simulate(tx: Tx, from: Address, opts?: SimOptions): Promise<SimDiff>;
  /** Current head block number of the fork (decimal string). */
  headBlock(): Promise<string>;
  /** Re-simulate only if head moved since `diff.blockNumber`; returns the new diff (or the same one). */
  resimulateIfMoved(tx: Tx, from: Address, diff: SimDiff): Promise<{ moved: boolean; diff: SimDiff }>;
}

/** A mined transaction found by ChainReaderApi.sentTxs (V-052). */
export interface SentTx { hash: Hex; from: Address; to: Address | null; value: bigint; input: Hex; nonce: number; chainId?: number; blockNumber: bigint }
/** V-047: also read these allowances right after the simulated tx (SimDiff.allowancesAfter). Re-simulation reads the same ones. */
export interface SimOptions { allowances?: { token: Address; owner: Address; spender: Address }[] }

export interface ChainReaderApi {
  getBalance(address: Address, token: Token): Promise<bigint>;
  getNonce(address: Address): Promise<bigint>;
  /** Nonce counting MINED transactions only (blockTag "latest"); the daily-cap reconciler (V-028) uses it. Optional for fakes. */
  getMinedNonce?(address: Address): Promise<bigint>;
  /** Head block number. Optional (V-052: where the search for a sent payment starts). */
  blockNumber?(): Promise<bigint>;
  /** V-052: the MINED transactions sent from `from` in blocks [fromBlock, toBlock], so a payment the wallet sent with another nonce (or
   *  without telling the approval window its hash) is still found and counted. Optional for fakes. */
  sentTxs?(from: Address, fromBlock: bigint, toBlock: bigint): Promise<SentTx[]>;
  getFees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  estimateGas(tx: Tx, from: Address): Promise<bigint>;
  getCode(address: Address): Promise<Hex>;
  /** ENS forward + reverse via our own RPC. Returns null unless both match. */
  resolveEnsVerified(name: string): Promise<Address | null>;
  broadcast(signedTx: Hex): Promise<Hex>;
  txReceipt(hash: Hex): Promise<{ status: "success" | "reverted"; blockNumber: bigint } | null>;
  /** The mined/pending transaction as the node reports it (used by /signed to verify against the approved payload). */
  getTransaction(hash: Hex): Promise<{ from: Address; to: Address | null; value: bigint; input: Hex; nonce?: number; chainId?: number } | null>;
  /** V-046: a plain eth_call at the latest block (NFT ownership checks). Optional for fakes: without it the NFT paths refuse. */
  call?(to: Address, data: Hex): Promise<Hex>;
}

export interface Contact { id: string; label: string; address: Address; prov: Prov; ensName?: string; confirmed: boolean }

/** V-047: what a spend-ledger row is. Only a "payment" has a payee. */
export type LedgerKind = "payment" | "swap";

export interface VaultApi {
  contacts(): Contact[];
  addContact(c: { id?: string; label: string; address: Address; prov?: Prov; ensName?: string; confirmed?: boolean }): Contact;
  removeContact(id: string): void;
  confirmContact(id: string): void;
  addMemo(approvalId: string | null, text: string): void;
  memos(limit?: number): { id?: number; approvalId: string | null; text: string; createdAt: number }[];
  /** Delete one memo by id, or all memos when id is omitted. */
  deleteMemos(id?: number): number;
  /** Delete rows/logs past their retention rule; returns counts per item. */
  applyRetention(): Record<string, number>;
  /** Policy WITHOUT `book`; the orchestrator fills book from contacts(). */
  policy(): Omit<Policy, "book">;
  /** Narrowing (stricter) changes need no signature; widening requires an owner EIP-191 signature over canonical JSON. */
  setPolicy(next: Omit<Policy, "book">, ownerSignature?: Hex): { ok: boolean; reason?: string };
  setting(k: string): string | undefined;
  setSetting(k: string, v: string): void;
  /** `category`: the user's own label for this payment (V-044), chosen in the approval window; never set by an agent. */
  recordSpend(e: { token: Address; amount: string; to: Address; mode: "A" | "B"; approvalId: string; txHash?: string; ts?: number; kind?: LedgerKind; category?: string | null }): void;
  /** `to`: one address or a list (V-042 category budgets); an empty list matches nothing. */
  spentSince(token: Address, sinceTs: number, to?: Address | Address[]): bigint;
  /** How many ledger rows (rolling ledger window) paid this address. */
  paymentsTo(to: Address): number;
  /** kind: "payment" (to a payee) or "swap" (paid into a swap; `to` is the router). Absent = "payment". */
  ledger(limit?: number): { ts: number; token: Address; amount: string; to: Address; mode: "A" | "B"; approvalId: string; txHash: string | null; kind?: LedgerKind; category?: string | null }[];
  /** User-recorded expenses (semantic layer). `day` = local YYYY-MM-DD; amount in base units. Never written by an agent. */
  addExpense(e: { day: string; token: Address; amount: string; category?: string | null; contactId?: string | null; note?: string | null }): number;
  expenses(q: { start: string; end: string; token?: Address; category?: string; contactId?: string }): ExpenseRow[];
  permissions(): StandingPermission[];
  savePermission(p: StandingPermission): void;
  revokePermission(id: string): void;
  /** Scheduled payments (V-031, renumbered V-028 after the merge with main). Created and deleted only from the approval window; run by the orchestrator's scheduler. */
  schedules(): Schedule[];
  saveSchedule(s: Schedule): void;
  deleteSchedule(id: string): void;
  useSiweNonce(nonce: string, domain: string, expiresAt?: number): boolean; // false if seen before
  deleteAll(): void;
  close(): void;
}

export interface ExpenseRow { id: number; day: string; token: Address; amount: string; category: string | null; contactId: string | null; note: string | null }

/** A recurring payment the USER asked for: every `intervalSeconds`, pay `amount` out of the standing permission `permissionId`.
 *  It is only a TRIGGER: each run goes through the same Mode B path as any redemption (permission cap, payee budget, daily cap,
 *  the session daemon's own checks, the onchain caveats), so a schedule can never pay more or elsewhere than the permission allows. */
export interface Schedule {
  id: string;                 // "sched:alice-ab12"
  permissionId: string;       // "perm:..."
  amount: string;             // base units paid at each run
  intervalSeconds: number;
  nextDue: number;            // unix seconds: the next run slot
  lastRun: number | null;
  lastTx: string | null;
  lastAttempt: number | null;
  /** failed attempts in the current slot (retried every 15 minutes, at most 3 times) */
  attempts: number;
  /** consecutive slots that ended without a payment; the schedule disables itself at 3 */
  missed: number;
  lastCode: string | null;    // why the last attempt did not pay
  enabled: boolean;
  createdAt: number;
  /** V-033: the approval whose bound terms created this schedule (a connected agent proposed it with a grant and the user approved
   *  both together). Absent = the user created it in the approval window's schedules panel. */
  approvalId?: string;
}

export interface StandingPermission {
  id: string; delegate: Address; payee: Address; token: Address; periodAmount: string;
  periodSeconds: number; startTs: number; expiryTs: number; delegationJson: string; revoked: boolean; createdAt: number;
  /** Who proposed it (DECISIONS V-015). "agent" = a connected agent (POST /api/agent/intent). Absent = the chat (and every row
   *  stored before V-015). Only "agent" permissions are visible to the agent at all. */
  source?: "agent";
}
