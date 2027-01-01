# Loopback HTTP reference

Start the coordinator on 127.0.0.1:5170. Match the caller to the origin and the window token before interpreting request data. Nonempty JSON bodies must decode to objects.

## Wire format

JSON in/out. CORS allows only `http://127.0.0.1:5173`, `http://localhost:5173`, `http://127.0.0.1:5174`,
`http://localhost:5174`, and (V-018, the document intake page) `http://127.0.0.1:5176`, `http://localhost:5176`. Approval endpoints (`/api/approvals/*` mutations, grant, redeem) accept ONLY Origin :5174 — the
chat origin can never approve (design §2 "Approval UI: separate window / origin"). Binds 127.0.0.1 only.

## Window tokens (DECISIONS V-014)

The Origin check separates browser pages from each other; it does not stop a local process, which can send any Origin.
So every route except `GET /api/health`, CORS preflight and `/api/agent/*` also requires a **window token** in the request
header `x-quayline-token`, compared in constant time. Missing / wrong token → `401 { ok:false, error }` before the body is read.

| Token | Held by | Required for |
|---|---|---|
| approval token | the approval window (:5174) | `GET /api/approvals/pending`, `GET /api/approvals/:id` (the full view: recipient address + typed-confirmation challenge), `POST /api/approvals/:id/{approve,reject,signed}`, `POST /api/permissions/grant`, `POST /api/permissions/:id/redeem` |
| chat token (the approval token is also accepted) | the chat window (:5173) | everything else: `/api/chat`, `/api/siwe/request`, `/api/policy*`, `/api/settings`, `/api/contacts*`, `GET /api/permissions`, `POST /api/permissions/:id/revoke`, `/api/audit`, `/api/events`, `/api/delete-all`, unknown paths |
| intake token (V-018; no other token is accepted) | the document intake page (:5176) | `POST /api/documents/:id/upload`, `GET /api/documents/:id`, and nothing else; both also need Origin :5176 (anything else, a missing Origin included → 403) |
| none | anyone local | `GET /api/health` (booleans), `OPTIONS`, `/api/agent/*` (minimal views and proposals; V-033: no spending, the V-015 spend route is gone; any Origin → 403) |

Approval mutations, grant and redeem need BOTH the approval token and Origin :5174 (a missing Origin → 403).
All three tokens are 32 random bytes (base64url, 43 chars), new at every orchestrator start, written 0600 to
`$QUAYLINE_HOME/run/approval.token`, `$QUAYLINE_HOME/run/chat.token` and `$QUAYLINE_HOME/run/intake.token` (dir 0700) and removed on exit. No endpoint returns them; the
orchestrator never prints them (only their paths); `/api/agent/*` and the MCP server never see them. The stack launcher
(`scripts/dev-stack.ts`) shows the human each window URL with the token in the **fragment**: `http://127.0.0.1:5174/#k=<token>`
(fragments are never sent to a server or put in a Referer). The page keeps the token in memory + sessionStorage, strips it
from the address bar, and hands it to other windows of the SAME origin over BroadcastChannel (e.g. the approval pop-up the
chat opens with `#<approvalId>`). `GET /api/events` is read with a streaming fetch so the header can be sent.
Out of reach of this design: a process of the same OS user that reads `$QUAYLINE_HOME`, the launcher's terminal or the browser profile.

## Types

```ts
type TurnStatus = "explained" | "clarify" | "pending_approval" | "denied" | "secret_blocked" | "error";

interface ApprovalView {
  approvalId: Hex; expiry: string;                // unix seconds
  mode: "A" | "B";
  kind: "tx" | "siwe" | "grant";
  verdict: Verdict;                               // ALLOW or CONFIRM
  decoded: {                                      // rendered from the DECODED tx, never from model text
    action: string;
    from: Address;                              // account that must sign (UI refuses if MetaMask account differs)
    toChecksum?: string; toLabel?: string; toProv?: Prov;
    amount?: string; token?: string; tokenAddress?: string;   // human units + symbol
    feeMaxEth?: string; chainId: number; nonce?: string;
    contract?: string; data?: Hex; value?: string;
    siweMessage?: string; siweDomain?: string;
    grant?: { periodAmount: string; periodDays: number; expiryIso: string; payee: string;
              durationDays?: number; periods?: number; worstCaseTotal?: string };   // V-015: periods = ceil(duration / period); worst case = periods x periodAmount ("50 USDC")
    descriptor?: string;                          // ERC-7730 intent text if a descriptor matched
    similarTo?: { label: string; address: string; firstDiff: number; lastDiff: number };
                                                  // LOOKALIKE / HOMOGLYPH only: the saved contact the recipient imitates (address checksummed);
                                                  // firstDiff/lastDiff = 0-based inclusive indexes into the 40 hex digits after 0x where they differ.
                                                  // The approval window renders both addresses side by side with those digits highlighted.
  };
  publicFootprint: string[];                      // what becomes public (design §8 "Made public")
  modelProposed: Intent;                          // what the model originally proposed (design step 8)
  warnings: string[];                             // CONFIRM reasons, lookalike/untrusted banners
  swap?: SwapView;                                // V-047: one step of a token swap (below); confirm.type is then always "amount" (amount paid in)
  confirm: { type: "none" | "amount" | "last4" | "segment" | "amount+last4" | "amount+segment" | "token_id" | "token_id+last4" | "token_id+segment"; hint: string; start?: number; length?: number };
                                                  // CONFIRM ⇒ user types the amount, or characters of the recipient address (see below)
  tx?: Tx;                                        // for eth_sendTransaction (Mode A)
  typedData?: GrantRequest;                       // ERC-7715 request (grant), shape below
  agentGrant?: { skill: string; summary: string };// V-015: only on a grant a connected agent proposed. The approval window shows `summary`
                                                  // (payee + full address, cap per period, until, worst-case total; V-033: the agent cannot pay from it).
  schedule?: { amount: string; everyDays: number; firstAt: string; payments: number; total: string };
                                                  // V-033: automatic payments proposed WITH this grant; bound into the approval id (payload digest =
                                                  // keccak256(JCS({ grant, schedule: { amount (base units), intervalSeconds, firstAt } }))). The window
                                                  // shows them with an UNTICKED "pay automatically" box; approve needs acceptSchedule: true.
  document?: DocumentOrigin;                      // V-018: only on a payment built from a document the user added on the intake page
  budgets?: BudgetImpact[];                       // V-042: active budgets (this token) the payee is in; [] = budgets exist but none covers it; absent = none in this token
  nft?: NftApproval;                              // V-046: an NFT transfer (decoded.action "nft_transfer"; no amount / token; tx.to = the collection)
}

interface NftApproval {                           // V-046
  collection: string; tokenId: string; standard: "ERC721";   // collection checksummed, shown in full
  name: string | null; symbol: string | null;     // the contract's own name() / symbol(): UNTRUSTED display data (cleaned, <= 40 chars), never hashed
  nameNote: string; checked: string;              // fixed sentences: why the name proves nothing; how ownership was checked
}
interface NftImport {                             // V-046 TurnResponse.nftImport (chat turn "import my NFT 0x… #42" or POST /api/nft/import-check)
  standard: "ERC721" | "ERC1155"; collection: string; tokenId: string;
  owner: string; chainId: number;                 // the wallet's account, checksummed: the chat window calls wallet_watchAsset only if MetaMask's account equals it
  name: string | null; symbol: string | null; nameNote: string; balance?: string;   // balance: ERC-1155 only
}

interface BudgetImpact {                          // V-042, human units; used excludes this payment, after includes it
  id: string; label: string | null; category: string; token: string; limit: string; used: string; after: string;
  hard: boolean; over: boolean; window: { kind: "rolling"; periodDays: number } | { kind: "fixed"; start: string; end: string };
}

interface ExpenseProposal {                       // V-042, on a log_expense chat turn (status "explained"); nothing is stored until POST /api/expenses
  amount: string; token: "ETH" | "USDC"; day: string; note: string | null;
  categories: string[];                           // the user's budget categories
  suggested: string | null;                       // the local model's pick among them (never in masked mode); the user confirms it
  budgets: { id: string; label: string | null; category: string; limit: string; used: string; hard: boolean; active: boolean }[];
}

interface DocumentOrigin {                        // V-018. Values for the user's own approval window; never sent to the agent.
  kind: "qr" | "image"; addedAt: string;          // ISO time the file was read on this device
  sha256Prefix: string;                           // first 8 hex of the sha256 of the file (or of the pasted string)
  sources: { recipient: "document"; chain: "document" | "defaulted"; amount: "document" | "assistant"; token: "document" | "assistant" };
  printedTo: string;                              // the address as printed (decoded.toChecksum is the checksummed one)
  contact: { label: string } | null;              // the saved, confirmed contact with exactly this address
  previousPayments: number;                       // ledger rows to this address (0 = first payment)
  payeeName: string | null; invoiceNo: string | null;   // printed in the document: shown as such, NOT verified
  ignored: string[];                              // QR parameters the reader dropped (gas, gasLimit, gasPrice)
  warnings: string[];                             // reader codes: NO_CHECKSUM, CHAIN_DEFAULTED, AMOUNT_AMBIGUOUS, FIAT_AMOUNT, OCR_LOW_CONFIDENCE
  duplicate?: string;                             // the same file, or the same payee + amount + token + invoice number, already led to a
                                                  // signed payment in this run (a warning, not a denial)
}
```

`SwapView` (V-047), human units, every value from code (the kernel's template, the quote, the simulation), never from model text:
`{ step: "approve" | "swap", stepNo, steps, tokenIn: { symbol, address }, tokenOut: { symbol, address }, amountIn, quotedOut, minOut,
fee (pool fee tier, 500 = 0.05 %), slippageBps, rate ("1 ETH = 31860 USDC", 6 significant digits, cut), deadline (ISO), router, pool,
testnet: "Testnet price — not a real market price." }`. A swap of an ERC-20 whose router allowance is not exactly the amount is two
approvals in sequence: step 1 (`decoded.action` `swap_approve`) is `approve(SwapRouter02, amountIn)` on the token; when its `/signed`
succeeds the orchestrator prepares step 2 (`decoded.action` `swap`) itself from the stored request (fresh quote, simulation, kernel
check) and `/signed` returns its id as `next` (or `nextError`). ETH in, or an exact allowance already in place: one approval.

`confirm.type` (design §4 step 8, "user types amount / last 4 chars"):
- `none` — ALLOW; nothing to type.
- `amount` — type the amount (non-recipient CONFIRM, e.g. grants).
- `last4` — type the last 4 characters of the checksummed recipient address. Used ONLY for plain new / untrusted / unsaved-ENS recipients.
- `segment` — `{type:"segment", hint, start, length}`: type the `length` hex digits at 0-based `start` (into the 40 digits after `0x`, case-insensitive) of the recipient address
  as shown in the approval. Used for `LOOKALIKE` and `HOMOGLYPH` verdicts, where the last 4 characters are useless (a look-alike shares prefix and suffix with the saved contact by
  construction). `start` is the first position where the recipient differs from the matched contact (clamped to 36; `length` is 4); without a matching contact (HOMOGLYPH label only) the
  window is 16..19. `hint` names the positions and the contact but never contains the expected characters.
  `POST /api/approvals/:id/approve` refuses a `segment` whose `typed` does not equal the window of the recipient address, and refuses unknown confirm types (fail closed).
- `amount+last4` / `amount+segment` (V-018) — a payment built from a document: the user types the amount (approve `typedAmount`) AND the address
  characters (approve `typed`, as for `last4` / `segment`). A document payment always needs a typed confirmation: when the kernel says ALLOW it is
  `amount`; when it asks for `last4` or `segment`, it becomes the combined type. Both parts are checked; a missing or wrong one is refused.
- `token_id` / `token_id+last4` / `token_id+segment` (V-046) — an NFT transfer (never ALLOW): the user types the token id (`typed` for `token_id`;
  `typedAmount` for the combined types, a leading `#` is accepted) AND, for a new / untrusted / ENS-unsaved recipient, the last 4 characters, or for a
  look-alike the window, of the recipient address (`typed`). An NFT approval with any other confirm type, or these types on a non-NFT approval, is refused.

```ts
// ERC-7715 request as passed to smart-accounts-kit erc7715ProviderActions().requestExecutionPermissions([req]).
// Amounts/durations are decimal strings; addresses lowercase.
interface GrantRequest {
  chainId: number;
  expiry: number;                                  // unix seconds
  signer: { type: "account"; data: { address: Address } };   // session account
  permission:                                      // V-022: an ERC-20 (USDC) or native ETH
    | { type: "erc20-token-periodic"; data: { tokenAddress: Address; periodAmount: string; periodDuration: number; startTime: number; justification: string } }
    | { type: "native-token-periodic"; data: { periodAmount: string /* wei */; periodDuration: number; startTime: number; justification: string } };
  payee: Address;                                  // recipient restriction (enforced by caveat; see session-daemon FINDINGS.md)
}
```
Permission row (`GET /api/permissions`) = `StandingPermission & { spentThisPeriod: string }`. V-015 adds two optional fields to
`StandingPermission`: `source?: "agent"` (proposed through `/api/agent/intent`; absent = the chat). Stored as `permissions.source` (vault.sql).
V-033: `agentSpend` is gone; the `agent_spend` column is still written as 0 and never read.
Audit lines (`GET /api/audit`) from the agent channel carry `source: "agent"` and `skill` (the MCP tool); absent = the app's own windows.
`POST /api/permissions/grant` body: `{ approvalId, permissionsContext: Hex, delegationManager: Address, grants: unknown }`.
Contact ids are the full string `contact:<slug>` (ASCII `[a-z0-9-]`, slug at most 32 chars, a 4-hex suffix on clashes). The vault stores exactly that id; the planner emits `to: "contact:<slug>"` verbatim and the orchestrator matches it exactly. `DELETE /api/contacts/:id` takes the full id (URL-encode the colon).
`POST /api/contacts` body: `{ label, address?: Address, ensName?: string }` (exactly one of address / ensName).
Settings keys: `personal_data_to_local_model` (`0`/`1`), `remote_model` (`0`/`1`), `audit_retention_days` (1–9999), `memo_retention_days` (0–9999; `0` = memos are not stored). Changing a retention setting applies it immediately.

## Endpoints

| Method | Path | Body → Response |
|---|---|---|
| POST | `/api/chat` | `{ text, attachments?: [{ kind: "pdf"\|"web"\|"text", name, content }], origin?: string }` → `{ turnId, status: TurnStatus, message, question?, approval?: ApprovalView, verdict?: Verdict, expense?: ExpenseProposal, nftImport?: NftImport }` (`expense`: V-042 `log_expense`; `nftImport`: V-046 `nft_import`). `content` is text (pdf already extracted by the UI with pdf text, or base64 with `kind:"pdf"`). Attachments go ONLY to the quarantined reader. |
| GET | `/api/approvals/pending` | `ApprovalView[]` (approval window polls this) |
| GET | `/api/approvals/:id` | `ApprovalView` |
| POST | `/api/nft/import-check` | (chat token) `{ collection: "0x…", tokenId: "42" }` (decimal, no leading zeros; other keys 400) → the same shape as `/api/chat`: `status: "explained"` with `nftImport: NftImport` and verdict ALLOW `NOTHING_SIGNED` when the account owns it (ERC-721 `ownerOf`, or ERC-1155 `balanceOf` > 0, after ERC-165), else `status: "denied"` with verdict DENY `NFT_NOT_OWNED` / `NFT_NOT_SUPPORTED` / `NFT_UNVERIFIED` / `NFT_INVALID` (or `TOR_UNAVAILABLE`). Reads the chain only; nothing is stored or signed. V-046. |
| POST | `/api/approvals/:id/approve` | `{ typed?: string, acceptSchedule?: boolean, typedAmount?: string }` → `{ ok, reason?, tx?: Tx, approvalId }`. `typedAmount` (V-018): the amount part of an `amount+last4` / `amount+segment` confirmation; a non-string is 400. Checks typed confirmation, re-simulates if a new block arrived (different diff ⇒ `ok:false, reason:"state changed"`), kernel `verify`, then (V-028, under the spend lock, for a tx) refuses `reason: "NONCE_USED: …"` when the account's pending nonce has moved past the tx's nonce and `reason: "DAILY_CAP: …"` (or another kernel rule) when the kernel `check` with the ledger plus every OTHER open payment no longer allows it (both expire the approval, except one `/approve` already released once: it stays reserved until the reconciler settles or releases it; the same for an expired approval and `state changed`), then returns the exact tx to hand to MetaMask `eth_sendTransaction`. `acceptSchedule` (V-033): the user's "pay automatically" tick. Required (`true`) on a grant whose view has `schedule`, else `ok:false` and nothing is approved; `true` on any other approval is `ok:false`; a non-boolean is 400. Before the kernel's `verify`, the held grant + schedule terms are re-hashed and must equal the bound payload digest. Recorded in the audit line (`user_authorised.automatic_payments`). `agentSpend` (V-015) is refused with 400. |
| POST | `/api/approvals/:id/reject` | `{ notSent?: boolean, checked?: boolean }` → `{ ok, reason? }`. `ok:false` once signed, or (V-028) once `/signed` reported a tx hash for it: its amount stays reserved until the reconciler settles it. A transfer or swap `/approve` already released is rejected only with `notSent: true` (the window's statement that the wallet sent nothing, or was never asked) and only when every release is accounted for: one that ended without a clear answer keeps it reserved. Audited as `WALLET_NOT_SENT`. V-052: `checked: true` (the card's "It was not sent": the user checked the wallet and the account) frees a released transfer or swap whose outcome is unknown, audited as `USER_CONFIRMED_NOT_SENT`; still refused once a tx hash was reported. Any other reject is `USER_REJECTED`. A non-boolean is 400. |
| POST | `/api/approvals/:id/signed` | `{ txHash?: Hex, signature?: Hex }` → `{ ok, reason?, changed?, next?, nextError? }`. Orchestrator checks the mined tx (or signature) matches the approved payload, records ledger + audit. V-047: after step 1 of a swap, `next` = the approval id of step 2 (waiting in the approval window), or `nextError` = why it could not be prepared (the user asks again; the exact allowance is then already in place). V-052: a mined transfer or swap from the approval's account that differs ONLY in its nonce (same recipient, value and data; changed in the wallet) is `{ ok: true, changed: "nonce N instead of M" }`, recorded as spent (a swap with `to` = the router) and audited as ALLOW `SENT_CHANGED_IN_WALLET`; a swap's step 1 (the token approval) sent with only its nonce changed is also `ok: true` with `changed` (and `next`), but nothing is counted (it moves no money); one that differs in recipient, value or data is `ok:false` with DENY `SIGNED_MISMATCH`, and a transfer or swap is still recorded as spent (the approved amount, or more if it moved more of the same token); not mined yet, it stays reserved. |
| POST | `/api/approvals/:id/nonce-refused` | V-054. `{ error: string }` (the wallet's message, 1..1000 chars; else 400) → `{ ok, outcome?: "released" \| "counted" \| "held", reason?, txHash? }`. The approval window's report that the wallet's network refused a released transfer or swap because of its nonce. Approval-window Origin and token, like `/reject`. The chain decides, under the spend lock and in a Tor window like `/signed` (Tor on but unavailable → `held`): the same payment mined since approval (any nonce) → `counted` (recorded as spent); the search cannot reach the head, or the account's pending nonce is above its mined nonce → `held` (stays reserved); otherwise → `released`: cancelled, not counted, audited `WALLET_NONCE_REFUSED`, and watched 24 h by the reconciler (mined after all → counted, `NONCE_REFUSED_BUT_SENT`). `ok:false` for an unknown approval, a non-payment (a swap's step 1 included), one not waiting for the wallet, or once a tx hash was reported. |
| POST | `/api/siwe/request` | `{ message, origin }` → `{ status, approval? }` (dApp SIWE request enters via here; origin comes from the browser, never from the model) |
| GET | `/api/policy` | `{ policy, owner, settings }` |
| POST | `/api/policy/message` | `{ policy }` → `{ message, widening: boolean }` (text for MetaMask `personal_sign`) |
| POST | `/api/policy` | `{ policy, ownerSignature? }` → `{ ok, reason? }`. V-047: a token the new policy adds is read on the local fork first; no ERC-20 contract there, or other `decimals()` than listed → `{ ok: false, reason }`. The vault refuses token lists with two tokens of one name (case-insensitive), a malformed name (`^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$`), a reserved word as name, or `maxSlippageBps` outside 0..1000. Adding a token, a cap that was not there, or raising `maxSlippageBps` (absent = 50) is a widening (owner signature). |
| POST | `/api/tokens/inspect` | V-047, chat token. `{ address }` → `{ address, decimals, onchainSymbol, suggested, conflict, listed }` or 400 `{ error }`. Reads `decimals()` / `symbol()` on the local fork. `onchainSymbol` is untrusted (NFKC, control / bidi / zero-width characters removed, at most 32 characters; longer raw answers are ignored). `suggested` = that symbol when it is a well-formed name no other listed token uses, else `null` and `conflict` says why: the user then types their own name. Nothing is stored. |
| POST | `/api/settings` | `{ k, v }` → `{ ok }` |
| GET | `/api/memos` | `{ id, approvalId, text, createdAt }[]` newest first (local only) |
| DELETE | `/api/memos` | → `{ ok, deleted }` (all memos) |
| DELETE | `/api/memos/:id` | → `{ ok, deleted }` |
| GET/POST | `/api/contacts` | list / `{ label, address, ensName? }` add (prov ADDRESS_BOOK; ENS only if `resolveEnsVerified` agrees) |
| DELETE | `/api/contacts/:id` | `{ ok }`. V-042: 409 `{ ok: false, reason }` while the contact is a member of a budget (removing it would loosen the budget without the owner's signature; take it out of the budget first). |
| GET | `/api/budgets` | V-042. `{ budgets: BudgetView[] }`, the same view as `/api/agent/budgets` (window token of either window). |
| POST | `/api/expenses` | `{ day: "YYYY-MM-DD", token: "ETH"\|"USDC", amount: "<decimal>", category?: string \| null (1-30 of a-z 0-9 space _ -), contact?: "contact:<id>", note?: string (≤ 140) }` → `{ id }`. A record the user keeps (V-028). V-042: a record with a category and no contact counts against the budget of that category in its token and window. |
| GET | `/api/permissions` | `StandingPermission[]` with spent-this-period |
| POST | `/api/permissions/grant` | `{ approvalId, permissionsContext / signedDelegation }` → `{ ok }` (after MetaMask ERC-7715 grant) |
| POST | `/api/permissions/:id/revoke` | `{}` → `{ ok, tx?: Tx }` (revoke tx for MetaMask: `disableDelegation`) |
| GET | `/api/audit?limit=50` | `AuditLine[]` newest first |
| GET | `/api/events` | Server-Sent Events: `verdict` events `{ ts, rule, kind, reason, approvalId? }` for the live-attack console |
| POST | `/api/delete-all` | `{ confirm: "DELETE" }` → `{ ok }` |
| GET | `/api/health` | `{ kernel, simulator, model, vault, sessionDaemon }` booleans |

Session daemon socket protocol (`$QUAYLINE_HOME/run/session.sock`, NDJSON like the kernel). V-015: after its kernel ALLOWs and before signing,
`redeem` also reads the delegation's `ERC20PeriodTransferEnforcer.getAvailableAmount` and refuses `PERIOD_CAP` (amount above it) or
`PERIOD_STATE_UNAVAILABLE` (unreadable):
`ping`, `status` → `{ sessionAddress }`, `redeem` `{ permission: StandingPermission, amount, payee, policy?, spentToday? }` → `{ ok, txHash?, verdict, reason? }`,
`createSessionKey` → `{ sessionAddress }` (key generated and stored in OS keychain, never returned).
The encrypted vault is the single source of truth for permissions: the orchestrator passes the FULL `StandingPermission`
(incl. `delegationJson` = the signed `Delegation` struct decoded from `permissionsContext`, salt as hex string) inline in every
`redeem`. The daemon reads no plaintext permission file (design §9 "encrypted SQLite on device"); `permissionId`-only requests are refused.
`amount` is base units. The orchestrator supplies `policy` (vault policy, payee added to the book, `perTxCap` narrowed to the period
amount) and `spentToday`; the daemon's private kernel (`checkRedemption`) decides.

`POST /api/chat` responses also carry optional `timingsMs` (`secret_filter`, `llm`, `slots`, `provenance`, `build`, `simulate`, `check`; ms, absent stages = not run).

Additional endpoints (integration):
| Method | Path | Body → Response |
|---|---|---|
| POST | `/api/permissions/:id/redeem` | `{ amount }` (human units) → `{ ok, txHash?, verdict?, reason? }`. Mode B spend: no per-tx approval; the session daemon's kernel decides. Approval window only: Origin :5174 + approval token (V-014; was "any allowed origin"). |

**Scheduled payments (V-031, V-033).** A schedule is a trigger over a standing permission: every `intervalSeconds`, pay `amount` out of `perm:...`. V-033: a schedule
is also created by `POST /api/permissions/grant` for a grant that carried agent-proposed schedule terms the user approved (`acceptSchedule`); its response then has
`scheduleId` (or `scheduleError` if no slot is left: the permission is stored, nothing is paid automatically), and the schedule records `approvalId`. Each run is an
ordinary Mode B redemption (permission cap, payee budget, daily cap, the session daemon's kernel, the onchain caveats), so it can never pay more or elsewhere than
the permission allows. Only the approval window creates or deletes one (approval token + Origin :5174, like redeem); the chat window may list them; there is no
`/api/agent/*` route for schedules (an agent cannot create, change or trigger one).

| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/schedules` | → `ScheduleView[]`: `{ id, permission, payee (label), token, amount (human), everySeconds, nextDue (ISO), lastRun, lastTx, enabled, missed, lastCode }` |
| POST | `/api/schedules` | `{ permission, amount (human decimal), everyDays \| intervalSeconds (3600..365 days), startsAt? (unix s, default now) }` → `{ ok, id }`; 400 with the reason when the terms cannot be kept (amount above the cap, runs per period x amount above the cap, interval too short, a second schedule for the same permission, first run after expiry) |
| POST | `/api/schedules/:id/delete` | `{}` → `{ ok }` |

Run rules (orchestrator `scheduler.ts`): a slot is paid at most once; a slot more than min(6 h, one interval) late is skipped, never caught up; a failed attempt is retried after
15 min, at most 3 times per slot; 3 missed slots in a row, or a revoked / expired / unknown permission, disable the schedule. Off with `QUAYLINE_SCHEDULER=0` and in live mode.
V-033: a clock that is not a positive finite unix time runs nothing (one `SCHEDULER_CLOCK_INVALID` audit line); a malformed stored schedule is disabled
(`SCHEDULE_CORRUPT`); an amount above the permission's cap disables it (`SCHEDULE_EXCEEDS_CAP`); the user's redeem and a scheduled payment never run at once.

Dev-only: `QUAYLINE_CHAT_PORT` / `QUAYLINE_APPROVAL_PORT` (default 5173 / 5174) move the chat/approval origins in the orchestrator's CORS allowlist and the
Vite dev servers (scripts/dev-stack.ts passes them through; the UI learns the approval port from `VITE_QUAYLINE_APPROVAL_PORT`). The two origins stay separate.

**Native ETH grants (V-031)** carry a different caveat set: one `NativeTokenPeriodTransferEnforcer` (periodAmount, periodDuration, startDate), `ExactCalldataEnforcer` with
calldata `0x` (a plain send), `TimestampEnforcer`, and `AllowedTargetsEnforcer` whose targets are EXACTLY the approved payee (the recipient pin: neither native scope
restricts the recipient by itself). A native allowance with an ERC-20 period caveat, an allowed-methods / allowed-calldata / value-limit caveat, a token address, another
target, or calldata other than `0x` is rejected.

`POST /api/permissions/grant` (fail closed): after the delegate and recipient-pin checks, the decoded delegation's caveat `terms` must equal the approved
`GrantRequest` exactly: one `ERC20PeriodTransferEnforcer` (token, periodAmount, periodDuration, startDate), `TimestampEnforcer` (`beforeThreshold` = expiry,
`afterThreshold` <= start), `AllowedCalldataEnforcer` (startIndex 4, value = padded payee); `AllowedTargets` (only the token), `AllowedMethods` (only `transfer`)
and `ValueLte` (0) are optional and may only narrow. A `native-token-periodic` grant (V-022) instead needs exactly one `NativeTokenPeriodTransferEnforcer`
(periodAmount, periodDuration, startDate), `ExactCalldataEnforcer` with empty calldata (`0x`: a plain value transfer only), `TimestampEnforcer` as above and
`AllowedTargetsEnforcer` = `[payee]` (the recipient pin); `ValueLte` may only narrow, and any ERC-20 caveat on it is refused. Its `StandingPermission.token` is
`0x0000000000000000000000000000000000000000` (ETH). Any other enforcer, a redelegation (non-root authority / chain longer than 1), or any mismatch -> `ok:false,
reason:"grant rejected: ..."`, a `GRANT_TERMS_MISMATCH` DENY audit line + SSE verdict, and nothing is stored (the approval stays usable for a corrected context).

`POST /api/permissions/grant`: `permissionsContext` must decode (ABI `Delegation[]`, leaf first) to a signed delegation whose
`delegate` is the session key and which carries the onchain AllowedCalldata recipient pin for the approved payee, else `ok:false`.
`POST /api/approvals/:id/signed` fails closed: the mined tx must be fetchable (`ChainReaderApi.getTransaction`) and equal the approved
`to/value/data/from/nonce/chainId`, otherwise `ok:false` and nothing is recorded.
The orchestrator → kernel client lowercases every whole-string address (kernel requires lowercase) and passes `policy` to `decode`.
The revoke tx is built for the delegation's `delegator` (`ApprovalView.decoded.from` = delegator): `disableDelegation` must be sent by it.

### History and NFTs (V-045) — window token (chat or approval)

Two separate histories: payments made **through this app** (local: vault spend ledger + audit log, nothing fetched) and the wallet's **whole
on-chain activity** (Blockscout Sepolia API, `https://eth-sepolia.blockscout.com/api/v2/`). Blockscout is asked only when one of these routes (or a
chat / agent history tool) runs, never in the background. Transport: direct HTTPS, or through the Tor egress when the vault setting `history_via_tor`
is `"1"` (`POST /api/settings`; turning it on needs the stack's Tor egress, else 400). With Tor chosen and not available the lookup is refused
(`TOR_UNAVAILABLE`), never sent directly. Each lookup that left the device writes one audit line (`HISTORY_LOOKUP`, `disclosed.rpc` says direct or Tor).
Everything from Blockscout is untrusted: strictly parsed (malformed items skipped and counted in `skipped`), names sanitised and kept under
`untrusted`, Blockscout's own address labels dropped, NFT image links returned as text and never fetched by the orchestrator.

| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/history/framework?limit=200` | `{ entries: FrameworkEntry[], coverage: { ledgerDays, auditDays, oldestLedger, oldestAudit, text } }`. `FrameworkEntry` = `{ ts, time, action: "payment"\|"standing order payment", token, amount (human), counterparty: { address (EIP-55) \| null, contact: { id, label } \| null, text \| null }, mode: "A"\|"B"\|null, status: "paid"\|"sent"\|"approved"\|"waiting"\|"expired"\|"rejected"\|"refused"\|"failed", rule, txHash, approvalId, source: "chat"\|"agent"\|"scheduler" }`, newest first. `paid` = in the spend ledger; the others come from the audit log only. Max 500. |
| GET | `/api/history/wallet?cursor=&limit=25` | `{ account, via: "direct"\|"tor", source, entries: WalletEntry[], next: cursor \| null, skipped }`. `WalletEntry` = `{ id, ts, time, status: "ok"\|"failed"\|"pending", kind: "native"\|"internal"\|"token", direction: "in"\|"out"\|"self", counterparty: { address, contact \| null, lookalikeOf: { id, label } \| null, flagged } \| null, asset: { kind: "ETH"\|"token", address, standard, listed: <your symbol> \| null, untrusted: { name, symbol } \| null, impersonates: <your symbol> \| null, flagged }, amount, amountBase, unit, decimals, tokenId, zeroValue, txHash, viaApp: { approvalId, mode } \| null }`. Newest first, merged from Blockscout's transactions, internal transactions and token transfers; `cursor` is opaque (base64url), re-validated key by key (bad → 400 `CURSOR_INVALID`). Max 50 per page. |
| GET | `/api/nfts` | `{ account, via, source, holdings: NftView[], truncated, mostRecent: NftView \| null, mostRecentNote, skipped }`. `NftView` = `{ collection: { address, standard, untrusted: { name, symbol }, flagged, impersonates }, tokenId, amount, untrusted: { name, description, imageUrl, imageHost }, receivedAt, receivedTx }`. At most 200 holdings are read (`truncated`). `mostRecent` = the latest incoming ERC-721 / ERC-1155 transfer whose token is still held (Blockscout's claim, not checked on chain). |

Errors: `{ ok: false, code, error }` with 503 `TOR_UNAVAILABLE` / `HISTORY_UNAVAILABLE`, 502 `HISTORY_BAD_RESPONSE`, 400 `CURSOR_INVALID`. Without a
history service (tests) the three routes answer 404.

## Agent endpoints (MCP adapter, `packages/mcp`)

Local non-browser clients only: any request carrying an `Origin` header (chat and approval windows included) gets 403.
No window token is needed or accepted as authority here, and no response contains one. Nothing here approves, rejects or
marks signed; those need the approval-window token + Origin :5174. Responses carry no raw addresses and no free-text kernel
reasons. The `approvalUrl` the MCP server hands the agent is `http://127.0.0.1:5174/#<approvalId>`: it carries no token, so
it only opens a window that pairs through the human's already-open approval tab.

| Method | Path | Body → Response |
|---|---|---|
| POST | `/api/agent/intent` | `{ intent: Intent, claimedName?: string (1-40, only with a 0x \`to\`), skill?: string, schedule?: { amount: "<decimal>", every_days: 1..365, starts_in_hours?: 0..720 } (V-033, only with grant_allowance) }` → `{ turnId, status: TurnStatus, verdict?: { kind, rule }, approval?: { approvalId, expiry, verdictKind, confirm } }`. The Intent replaces the planner's output (step 2). Then: secret filter over every string; only `AGENT_ACTIONS` (`transfer`, and since V-015 `grant_allowance`, `revoke_allowance`); every field required (`SLOT_TO/AMOUNT/TOKEN`, for `grant_allowance` also `SLOT_PERIOD/SLOT_DURATION`; never filled or defaulted); amount never rounded (`AMOUNT_PRECISION`); at most 5 pending agent approvals (`AGENT_PENDING_LIMIT`); provenance by `agentRecipient` (`contact:<id>` → that contact; 0x + name of a saved contact → must be that contact's address else `RECIPIENT_MISMATCH`; any other 0x → `UNTRUSTED`, no label; the same for a grant's payee); then the unchanged transfer path (kernel build, simulate, kernel check, approval, audit) or the Mode B grant path (kernel `check_grant`, `GrantRequest`, approval with `agentGrant`; a kernel CLARIFY is returned as DENY with its rule). `revoke_allowance` (`to: perm:<id>`): only a permission with `source: "agent"` (else `UNKNOWN_PERMISSION`), not revoked (`PERMISSION_REVOKED`); a pending agent revoke of the same permission is returned again instead of a new one; any other open revoke → `REVOKE_PENDING`; then the 5-pending cap and the unchanged revoke path (disableDelegation for the delegator, kernel revoke rule, approval). The approval view carries an agent warning and footprint line. |
| GET | `/api/agent/status` | `{ account: "0x1234…abcd", chainId, kernel: bool, simulator: bool }` |
| GET | `/api/agent/balances` | `{ balances: [{ token, amount: string \| null }] }` (human units) |
| GET | `/api/agent/limits` | `{ chainIds, approvalTtlSeconds, tokens: [{ symbol, perTx, daily, newRecipient, spentToday, reservedToday, remainingToday }] }` (human units). V-028: `reservedToday` = payments proposed or approved but not yet in the ledger; `remainingToday` = daily − spentToday − reservedToday. |
| GET | `/api/agent/budgets` | V-029/V-042. `{ budgets: BudgetView[] }`: `{ id, label, category, members: [{ contact: "contact:<id>", payee: label \| null }], contact, payee (first member, legacy), token, limit, used, remaining (human units), window: { kind: "rolling", period_days } \| { kind: "fixed", start, end, state: "not_started"\|"active"\|"ended" }, period_days (rolling only, legacy), hard, active }`. No addresses. `used` = ledger payments to any member + open proposals to them + the user's manual expenses in the category, in the window. |
| GET | `/api/agent/contacts` | `{ contacts: [{ handle, label, trusted }] }` |
| POST | `/api/agent/contacts/resolve` | `{ name }` → `{ status: "found", handle, label, trusted, match: "exact"\|"word" }` \| `{ status: "ambiguous", candidates: [{ handle, label, trusted }] }` \| `{ status: "not_found" }` \| `{ status: "refused", code: "HOMOGLYPH" }` |
| GET | `/api/agent/approvals/:id` | `{ approvalId, state: pending\|approved\|signed\|rejected\|expired, expiry, kind: "tx"\|"grant"\|"siwe", txHash?, permission?: "perm:<id>" }` (`permission` once a grant was accepted by `/api/permissions/grant`); 404 unless the approval was created through `/api/agent/intent` |
| GET | `/api/agent/permissions` | V-015. `{ permissions: [{ handle: "perm:<id>", payee: { handle: "contact:<id>", label } \| null, token, perPeriod, periodDays, usedThisPeriod, remainingThisPeriod, periodEnds (ISO), expires (ISO), status: "active"\|"expired"\|"revoked"\|"revoking", schedule: { amount, everyDays, nextPayment (ISO) \| null, lastPayment (ISO) \| null, status: "active"\|"stopped" } \| null }] }` (V-033: `schedule` replaces `agentSpendable`). Only `source: "agent"` permissions; the payee is the saved contact with that address (never the address; `null` if none); used = this permission's Mode B ledger rows in the current period; `revoking` = the user approved a revoke. |
| POST | `/api/agent/permissions/:id/spend` | Removed in V-033 (404 for any body). An agent cannot pay from a permission; recurring payments are schedules proposed with `propose_permission` and approved by the user. |
| GET | `/api/agent/activity?limit=10` | `{ entries: [{ ts, task, event, verdict: { kind, rule } \| null, approvalId, txHash }] }` (max 50) |
| GET | `/api/agent/history/payments?limit=10` | V-045. `{ status: "ok", entries: [{ time, action, token, amount, mode, status, rule, payee: { contact: "contact:<id>" } \| { address: "0x1234…abcd" } \| null, source, txHash }], coverage: { ledgerDays, auditDays, oldestLedger } }` (max 20). No labels, memos or reasons. |
| GET | `/api/agent/history/wallet?limit=10&from=&to=` | V-045. `{ status: "ok", entries: [{ time, status, direction, kind, asset: "ETH" \| <your symbol> \| "unlisted ERC-20 …", assetContract: short \| null, amount (null for an unlisted ERC-20), tokenId?, counterparty: { contact } \| { address: short } \| null, lookalikeOfContact, zeroValue, viaApp: bool, txHash }], more, via }` (max 20; from/to `YYYY-MM-DD`). No token names, no full address. Refusals: `{ status: "refused", code: "HISTORY_TOR_UNAVAILABLE"\|"HISTORY_UNAVAILABLE"\|"HISTORY_BAD_RESPONSE"\|"RATE_LIMITED" }` (at most 12 agent lookups per minute). |
| GET | `/api/agent/nfts` | V-045. `{ status: "ok", holdings: [{ collection: short, standard, tokenId, amount, receivedAt, claimsToBe? }], more, mostRecent, via }` (max 30). No names, descriptions or image links. Refusals as above. |
| POST | `/api/agent/documents` | V-018. Body `{}` (any field → 400). Opens a document slot: `{ status: "waiting", document: "doc:<26 chars a-z2-7>", expires: "<unix s>" }` \| `{ status: "denied", code: "DOC_SLOT_LIMIT" \| "DOC_READER_UNAVAILABLE" }`. At most 5 slots wait for a file or a proposal at once; a slot lives 10 minutes. |
| GET | `/api/agent/documents/:id` | V-018. Kinds only, never a value: `{ document, status: "waiting"\|"ready"\|"refused"\|"used"\|"expired", expires, kind?: "qr"\|"image", found: { recipient, amount, token }: booleans, recipientKnown?: boolean (ready only: the address equals a saved, confirmed contact's), code?: <reader refusal code> (refused only) }`. Unknown (or dropped) handle → 404. |
| POST | `/api/agent/documents/propose` | V-018. Body exactly `{ document, amount?, token?, memo? }` (any other field, e.g. a recipient → 400) → the same view as `/api/agent/intent`. The orchestrator builds the transfer Intent from ITS copy of the document's fields: chain not stated → this wallet's (banner), stated and different → `QR_WRONG_CHAIN`; amount / token: the document's, or the caller's when the document has none, a different one → `DOC_AMOUNT_CONFLICT` / `DOC_TOKEN_CONFLICT`, none at all → `SLOT_AMOUNT` / `SLOT_TOKEN`, never rounded (`AMOUNT_PRECISION`); recipient provenance `documentRecipient` (the printed payee name is the claimed name: saved name + other address → `RECIPIENT_MISMATCH`, look-alike name → `HOMOGLYPH`; else ADDRESS_BOOK only if the address equals a saved contact's exactly, else UNTRUSTED). Slot states: unknown `DOC_UNKNOWN`, `DOC_NOT_READY`, `DOC_REFUSED`, `DOC_ALREADY_USED` (one successful proposal per document), `DOC_EXPIRED`, `DOC_BUSY`; the 5-pending cap applies. Then the unchanged transfer path; the approval carries `document` and a typed confirmation (see `confirm.type`). |

## Document intake page (V-018) — intake Origin :5176 + intake token

| Method | Path | Body → Response |
|---|---|---|
| POST | `/api/documents/:id/upload` | The ONE file of a slot: raw image bytes with `content-type: application/octet-stream` (at most 3 MB; a larger declared `content-length` → 413 before the body is read) or `application/json` `{ text }` (a pasted payment-request string, at most 4096 chars, body at most 16 KB). Any other content type → 415. Origin must be :5176 (else 403) and `x-quayline-token` the intake token (else 401), both checked before the body is read. → `IntakeView`. Unknown slot 404, already has a file 409, expired 410, no reader 503. The bytes / text go to the local reader (packages/doc-reader) and are dropped: never stored, logged or written to disk. Reads run one at a time. A reader that throws, times out (30 s) or breaks its contract → `refused` `DOC_UNREADABLE`. A pasted secret is refused (`DOC_SECRET`) before the reader runs, and for `DOC_SECRET` not even the hash is kept. |
| GET | `/api/documents/:id` | `IntakeView` (the intake page after a reload). |

```ts
interface IntakeView {                            // the user's own values, for the intake page only
  document: string; status: "waiting" | "ready" | "refused" | "used" | "expired"; expires: string;
  kind?: "qr" | "image"; sha256Prefix?: string; code?: string;   // code: the reader's refusal (refused only)
  fields?: { to: string; chainId: number | null; token: string | null; amount: string | null; amountBase: string | null;   // ready only
             payeeName: string | null; invoiceNo: string | null; ignored: string[]; warnings: string[] };
}
```
Audit lines for documents (V-018) carry `document: { sha256: <first 16 hex>, kind }` (never the file or any text read from it): `DOC_SLOT` / `DOC_SLOT_LIMIT` (`source: "agent"`, `skill: "scan_document"`), `DOC_READ` or the reader's refusal code (the intake page: no `source`), `DOC_EXPIRED`, and the proposal's lines (`skill: "propose_document_payment"`).
