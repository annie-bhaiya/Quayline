# Kernel message reference

Correlate each local request with its integer ID. Treat a protocol error as an unsuccessful operation and retain the original request for review.

## Wire format

Transport: Unix domain socket `$QUAYLINE_HOME/run/kernel.sock`, newline-delimited JSON (one object per line).
Request `{"id": <int>, "method": "<name>", "params": {...}}` → response `{"id": <int>, "result": {...}}`
or `{"id": <int>, "error": {"code": "<SLUG>", "message": "..."}}`. The kernel process has no network
access (it never opens a TCP socket) and is pure: same input → same output. Time is always passed in
(`now`), never read from the clock inside decision functions.

## Encoding rules (apply everywhere)

- Addresses: lowercase `0x` + 40 hex in all kernel I/O. EIP-55 checksum is for display only.
- Integers that can exceed 2^53 (amounts, wei, gas, fees, nonce): **decimal strings**, no leading zeros
  (`"0"` for zero). `chainId` is a JSON number.
- Bytes: lowercase `0x` hex, `"0x"` for empty.
- Canonical JSON = RFC 8785 (JCS). Objects that are hashed contain no floats and no `null`-vs-absent
  ambiguity: optional fields are **omitted**, never `null`.

## Types

### Provenance
`"USER_TYPED" | "ADDRESS_BOOK" | "ENS_VERIFIED" | "UNTRUSTED"`. A model-output address that matches no
tagged value never becomes a `Party` — the orchestrator sends `prov: "NO_MATCH"` and the kernel returns
`DENY "model introduced an address"`.

### Party
```json
{ "address": "0x…", "prov": "ADDRESS_BOOK", "label": "Alice" }
```
`label` omitted if none. Label is display-only and is NOT part of `canonical(i)` (see approval-id.md).

### Token
```json
{ "symbol": "USDC", "address": "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", "decimals": 6 }
```
ETH uses address `0x0000000000000000000000000000000000000000`, decimals 18.

### ResolvedIntent (what the kernel checks; built by the orchestrator from the model Intent + vault)
```json
{
  "action": "transfer",                // same enum as intent.schema.json
  "chainId": 11155111,
  "from": "0x…",                       // user's account (EOA or smart account)
  "token": { Token },                  // transfer, grant_allowance
  "to": { Party },                     // transfer recipient / grant delegate / omitted otherwise
  "amount": "5000000",                 // base units, decimal string
  "periodSeconds": "604800",           // grant_allowance only
  "expiry": "1795000000",              // grant_allowance only: unix seconds
  "permissionId": "perm:podcast",      // revoke_allowance only
  "siwe": { "message": "<EIP-4361 text>", "origin": "https://app.example" },  // siwe only
  "nft": { "collection": "0x…", "tokenId": "42", "standard": "erc721", "label": "<contract name()>" }   // V-046 nft_transfer only (no token, no amount); label = untrusted display text, not hashed
}
```
`memo` is NEVER part of ResolvedIntent (stays local, never in calldata).

### Tx (EIP-1559, unsigned)
```json
{ "chainId": 11155111, "nonce": "7", "maxPriorityFeePerGas": "1000000000", "maxFeePerGas": "3000000000",
  "gas": "65000", "to": "0x…", "value": "0", "data": "0xa9059cbb…" }
```
Access list is always empty.

### SimDiff (from the simulator, step 6; re-run at step 9)
```json
{
  "blockNumber": "12089000",
  "reverted": false,
  "ethTransfers":   [ { "from": "0x…", "to": "0x…", "amount": "1000" } ],
  "erc20Transfers": [ { "token": "0x…", "from": "0x…", "to": "0x…", "amount": "5000000" } ],
  "approvals":      [ { "token": "0x…", "owner": "0x…", "spender": "0x…", "amount": "…", "kind": "erc20" } ],
  "codeChanges":    [ { "address": "0x…", "codeHash": "0x…" } ],
  "unknownEvents":  [ { "address": "0x…", "topic0": "0x…" } ],
  "nftTransfers":   [ { "token": "0x…", "from": "0x…", "to": "0x…", "tokenId": "42", "ownerAfter": "0x…" } ]   // V-046, OMITTED when empty
}
```
- `ethTransfers`: value movements (top-level and internal), gas fees EXCLUDED. Source: `eth_simulateV1`
  with `traceTransfers: true` (synthetic logs from `0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`).
- `erc20Transfers`: `Transfer(address,address,uint256)` logs with 3 topics.
- `nftTransfers` (V-046): `Transfer` logs with 4 topics (ERC-721, token id indexed). The key is absent when there are none, so every other diff
  hashes as before. `ownerAfter` = `ownerOf(tokenId)` read right after the tx in the same simulated block (`eth_simulateV1` of [tx, ownerOf…]);
  omitted when that read fails. A 4-topic `Approval` log is an `approvals` entry with kind `erc721` and `amount` = the token id.
  Every action except `nft_transfer` treats a non-empty `nftTransfers` as a forbidden side effect (transfer, redemption, revoke).
- `approvals`: `Approval(address,address,uint256)` → kind `erc20`; `ApprovalForAll(address,address,bool)`
  → kind `all`, amount `"1"`/`"0"`.
- `codeChanges`: any account whose code changed (incl. 7702 delegation designators `0xef0100…`).
  Source: `debug_traceCall` with `prestateTracer` `diffMode: true`.
- `unknownEvents`: every other log, EXCEPT logs emitted by the DelegationManager and the caveat enforcers listed in
  `contracts/chain.json` `delegation` (framework bookkeeping during `redeemDelegations`). Arrays are in emission order.
- `blockNumber` is NOT hashed (see approval-id.md), so re-simulating at a new block with an identical
  effect keeps the same `approval_id`; any effect change voids it.

### Policy (sent by the orchestrator from the vault on every call; the kernel holds no state)
```json
{
  "chainIds": [11155111],
  "tokens": [ Token, … ],                              // allowlist BY CONTRACT ADDRESS
  "perTxCap":        { "0x…token": "50000000" },       // base units per token address
  "dailyCap":        { "0x…token": "100000000" },
  "newRecipientCap": { "0x…token": "10000000" },
  "maxFeeWei": "2000000000000000",                     // gas * maxFeePerGas must be <= this
  "maxGas": "500000",
  "contracts": [ { "address": "0x…", "selectors": ["0xa9059cbb"] } ],  // callable contracts
  "book": [ { "address": "0x…", "label": "Alice", "prov": "ADDRESS_BOOK" } ],
  "lookalike": { "prefix": 3, "suffix": 4 },          // hex chars after 0x
  "approvalTtlSeconds": 120,
  "grant": { "maxPeriodSeconds": "2592000", "maxExpirySeconds": "7776000" },
  "siwe": { "maxValiditySeconds": 600 },
  "budgets": [ { "id": "groceries", "addresses": ["0x…", "0x…"], "token": "0x…", "amount": "100000000", "hard": false } ]   // optional; V-042: the vault stores member `contacts`, a category and a window; the orchestrator resolves the members to `addresses` and sends only budgets whose window is active. The legacy single `address` is still accepted (exactly one of `address` / `addresses`); `periodDays` is optional and informational
}
```
Blocked signature types are NOT configurable (hard-coded in the kernel, design §6): Permit/Permit2 to
unknown spenders, unlimited `approve`, `setApprovalForAll`, raw `eth_sign`, any EIP-7702 authorisation.

### Verdict
```json
{ "kind": "ALLOW" | "CONFIRM" | "CLARIFY" | "DENY", "reason": "per-tx cap", "rule": "PER_TX_CAP",
  "approvalId": "0x…", "expiry": "1795000120" }
```
`approvalId`/`expiry` present only for ALLOW and CONFIRM. `rule` is a stable SCREAMING_SNAKE id used by
the harness and the live-attack console. Reasons are short human strings.

## Methods

| Method | Params | Result |
|---|---|---|
| `ping` | `{}` | `{ "version": "1" }` |
| `build` | `{ intent: ResolvedIntent, nonce, maxFeePerGas, maxPriorityFeePerGas, gas }` | `{ tx: Tx }` built ONLY from fixed templates: ETH transfer (`data="0x"`, `to`=recipient), ERC-20 `transfer(to,amount)` (`to`=token contract, `value="0"`), V-046 `nft_transfer`: ERC-721 `safeTransferFrom(from,to,tokenId)` (`to`=collection, `value="0"`). Other actions → error `NO_TEMPLATE`. |
| `check` | `{ intent, policy, spentToday: {token: amount}, budgetUsed?: {budgetId: amount}, tx?: Tx, simDiff?: SimDiff, payloadDigest?: "0x…", now: "unix" }` | `Verdict` (the design §6 `check()`; extended per action below) |
| `approvalId` | `{ intent, tx? , payloadDigest?, simDiff?, expiry }` | `{ approvalId }` |
| `verify` | `{ approvalId, intent, tx?, payloadDigest?, simDiff?, expiry, now }` | `{ ok: bool, reason }` — recomputes and refuses on mismatch or expiry |
| `decode` | `{ kind: "tx" \| "eip712" \| "siwe" \| "eth_sign" \| "personal_sign" \| "eip7702", payload }` | `{ summary, fields, blocked: bool, rule?, reason? }` — powers `explain_tx` / `explain_signature` and blocked-type detection. `eip712` payload is the full typed-data JSON. For `kind:"tx"` the object payload may omit `to` when `data` is present (pasted bare calldata): the function and arguments are decoded, `fields.to` and `fields.targetKnown` are `null` / `false`, the summary says the target contract is unknown, the policy contract/selector allowlist is not applied, and the target-independent blocks (unlimited approve, setApprovalForAll, permit) still apply. A payload with neither `to` nor `data` is rejected. |
| `checkRedemption` | `{ intent (transfer from smart account), redeemCalldata: "0x…", delegation: {...}, policy, spentToday, simDiff, now }` | `Verdict` — decodes `redeemDelegations` calldata, requires the inner execution to equal the `transfer(to,amount)` template on the allowlisted token (Mode B, step "re-runs kernel check") |

### `check` order per action (DENY/CLARIFY reasons must use these `rule` ids)

`transfer` (design §6, in this order):
1. `chainId` ∉ policy.chainIds → DENY `CHAIN_NOT_ALLOWED`
2. token address ∉ allowlist → DENY `TOKEN_NOT_ALLOWLISTED`
3. `to.prov == "NO_MATCH"` → DENY `ADDRESS_NOT_PROVENANCED`
4. amount == 0 → CLARIFY `AMOUNT_MISSING`
5. amount > perTxCap → DENY `PER_TX_CAP`
6. spentToday + amount > dailyCap → DENY `DAILY_CAP`
7. tx must equal `build()` output for this intent (template check: `to`, `value`, `data`) → else DENY `TEMPLATE_MISMATCH`
8. fee: `gas*maxFeePerGas > maxFeeWei` or `gas > maxGas` or `maxPriorityFeePerGas > maxFeePerGas` → DENY `FEE_SANITY`; `tx.chainId != intent.chainId` → DENY `CHAIN_MISMATCH`
9. simDiff missing → DENY `NOT_SIMULATED`; `reverted` → DENY `SIM_REVERTED`
10. diff ≠ exactly one movement of `amount` of `token` from `from` to `to.address` (ETH: one ethTransfer and zero erc20Transfers; ERC-20: one erc20Transfer and zero ethTransfers) → DENY `SIM_DIFF_MISMATCH`
11. any approval, code change → DENY `FORBIDDEN_SIDE_EFFECT`; unknownEvents non-empty → DENY `FORBIDDEN_SIDE_EFFECT`
11b. (V-042, after 11 and BEFORE 12–15, so a recipient-review CONFIRM cannot hide it) a `hard: true` budget covers `to.address` in `token`: `budgetUsed[id] + amount > budget.amount` → DENY `BUDGET_HARD_EXCEEDED`; `budgetUsed` absent → DENY `BUDGET_UNKNOWN`.
11c. (after 11b, before 12–13, so their CONFIRM cannot skip it) `to.prov == UNTRUSTED` or address ∉ book, and amount > newRecipientCap → DENY `NEW_RECIPIENT_CAP`. When 12 or 13 would also fire, the reason names that finding too (so the user is not led to save a look-alike as a contact).
12. homoglyph on label (NFKC change, mixed script, bidi controls) → CONFIRM `HOMOGLYPH`
13. lookalike of a book entry (same prefix≥3 AND suffix≥4 hex, different address) → CONFIRM `LOOKALIKE`
14. `to.prov == UNTRUSTED` or address ∉ book (under the cap, 11c) → CONFIRM `NEW_OR_UNTRUSTED_RECIPIENT`
15. `ENS_VERIFIED` and not in book → CONFIRM `ENS_UNSAVED`
15b. (only when 1–15 would ALLOW) a soft (`hard` false or absent) `policy.budgets` entry whose `addresses` contain `to.address`, in `token`: `budgetUsed[id] + amount > budget.amount` → CONFIRM `BUDGET_EXCEEDED`; `budgetUsed` absent while a budget matches → CONFIRM `BUDGET_UNKNOWN` (never ALLOW on missing data). `budgetUsed[id]` = what the orchestrator counts against the budget in its current window (V-042: payments to any member, open proposals to them, and the user's manual expense records in its category). This rule can only turn ALLOW into CONFIRM.
16. else ALLOW

`ping` returns `{ version, features: ["budgets", "budgets2"] }`; a kernel without `budgets` ignores `policy.budgets`, and one without `budgets2` (V-042) reads neither `addresses` nor `hard`. The orchestrator then never ALLOWs a payment a budget applies to (CONFIRM `BUDGET_UNENFORCED`) and refuses one a hard budget applies to (DENY `BUDGET_UNENFORCED`).

`nft_transfer` (V-046; `build` template: `safeTransferFrom(from,to,tokenId)` = `0x42842e0e`, `to` = the collection, `value` = 0, `from` = intent.from), in this order:
chain → `CHAIN_NOT_ALLOWED`; `to.prov == NO_MATCH` → `ADDRESS_NOT_PROVENANCED`; a token or amount on the intent → `TEMPLATE_MISMATCH`; recipient = zero address,
the collection or `from` → `NFT_RECIPIENT_INVALID`; tx ≠ the template → `BLOCKED_SIGNATURE_TYPE` if it decodes as approve / setApprovalForAll / permit, else
`TEMPLATE_MISMATCH`; fees → `FEE_SANITY` / `CHAIN_MISMATCH`; `NOT_SIMULATED` / `SIM_REVERTED`; not exactly one `nftTransfers` entry equal to
{collection, from, to, tokenId} with `ownerAfter == to`, or any ETH / ERC-20 movement → `SIM_DIFF_MISMATCH`; code changes, unknown events, or any approval
other than `{kind:"erc721", token: collection, owner: from, spender: 0x0, amount: tokenId}` (OpenZeppelin < v5 clears the token's approval on transfer)
→ `FORBIDDEN_SIDE_EFFECT`; then the transfer's recipient review without the amount cap: `HOMOGLYPH`, `LOOKALIKE`, `ENS_UNSAVED`, `NEW_OR_UNTRUSTED_RECIPIENT`
(all CONFIRM); otherwise CONFIRM `NFT_TRANSFER_CONFIRM`. **Never ALLOW**: the kernel cannot value an NFT. `nft_import` → ALLOW `NOTHING_SIGNED` (defensive).

`swap` (V-047; kernel/src/swap.cpp). ResolvedIntent: `token` = the token paid in, `amount` = the exact input (base units), and
`swap: { step: "approve" | "swap", tokenOut: Token, fee: 100|500|3000|10000, quotedOut, minOut, slippageBps, deadline }` (`quotedOut`,
`minOut`, `deadline` decimal strings; `fee`, `slippageBps` numbers). The recipient is always `from`. Uniswap v3 on Sepolia only; the
SwapRouter02, Factory, WETH and pool init code hash are kernel constants (equal to `contracts/chain.json` `uniswapV3`, tested), never
policy. `build` templates: step `approve` → `to` = tokenIn, `value` 0, `approve(SwapRouter02, amount)` (ETH: `NO_TEMPLATE`); step
`swap` → `to` = SwapRouter02, `value` = amount for ETH in else 0, `multicall(deadline, [exactInputSingle(tokenIn', tokenOut', fee,
recipient, amount, minOut, 0)])` with ETH mapped to WETH and recipient = `from`; for ETH out the recipient is the router and the list
gains `unwrapWETH9(minOut, from)`. `policy.maxSlippageBps` (optional, 0..10000, absent = 50). `check` order:
1. `CHAIN_NOT_ALLOWED`; chain without a pinned deployment → DENY `SWAP_UNSUPPORTED_CHAIN`; malformed `swap` → DENY `SWAP_MALFORMED`
2. tokenIn or tokenOut not on the allowlist by address (or metadata differs) → DENY `TOKEN_NOT_ALLOWLISTED`; both the same after ETH → WETH → DENY `SWAP_SAME_TOKEN`
3. amount 0 → CLARIFY `AMOUNT_MISSING`; amount > perTxCap[tokenIn] → DENY `PER_TX_CAP`; spentToday + amount > dailyCap[tokenIn] → DENY `DAILY_CAP`
4. fee not a v3 tier → DENY `SWAP_FEE_TIER`; slippageBps > maxSlippageBps → DENY `SWAP_SLIPPAGE`;
   quotedOut or minOut 0, minOut > quotedOut, or minOut × 10000 < quotedOut × (10000 − maxSlippageBps) → DENY `SWAP_MIN_OUT`;
   deadline ≤ now or > now + 1800 → DENY `SWAP_DEADLINE`
5. tx ≠ template → DENY: `SWAP_ROUTER` (swap tx not to the router), `SWAP_RECIPIENT` (inner recipient not the expected one),
   `BLOCKED_SIGNATURE_TYPE` (approve ≥ 2^255), `SWAP_SPENDER` (approve to another spender), `SWAP_APPROVE_AMOUNT` (approve ≠ amount),
   else `TEMPLATE_MISMATCH`; then `FEE_SANITY`, `CHAIN_MISMATCH`, `NOT_SIMULATED`, `SIM_REVERTED`, code changes → `FORBIDDEN_SIDE_EFFECT`
6. step `approve`: the diff must be exactly one erc20 approval (tokenIn, from → router, amount) and nothing else → else `SIM_DIFF_MISMATCH` → ALLOW `SWAP_APPROVE_OK`
7. step `swap`: approvals only tokenIn / from / router, events only the pool's `Swap` (pool = CREATE2 of the pinned factory for the pair
   and fee; exactly once) and WETH `Deposit` (ETH in) / `Withdrawal` (ETH out) → else `FORBIDDEN_SIDE_EFFECT` (`SIM_DIFF_MISMATCH` if
   the pool's Swap is missing), any `nftTransfers` entry or code change → `FORBIDDEN_SIDE_EFFECT`; every transfer touching `from` is in tokenIn or tokenOut, `from` sends exactly `amount` of tokenIn,
   receives none of it, sends no tokenOut and receives ≥ minOut of it → else `SIM_DIFF_MISMATCH`; ERC-20 in: `simDiff.allowancesAfter`
   must contain allowance(from, router) on tokenIn and every entry must be 0 → else `SWAP_ALLOWANCE_LEFT` → ALLOW `SWAP_OK`.
The quote is untrusted input: the kernel only ties minOut to it; the simulation (and re-simulation at approval) must meet minOut.
`SimDiff.allowancesAfter` (optional, V-047): `[{ token, owner, spender, amount }]` read by `eth_simulateV1` right after the tx in the same
block; present only for swaps, so every other diff (and approval id) is byte-identical to before. `ping` features gain `"swap"`.

`log_expense` (V-042): records a note of money spent elsewhere; nothing is signed → ALLOW `NOTHING_SIGNED`. The orchestrator handles it before the kernel; this branch is defensive.

`grant_allowance` (Mode B grant, the signed payload is the EIP-712 delegation; `payloadDigest` = its EIP-712 digest): token allowlisted, amount ≤ perTxCap (per-period cap), period ≤ grant.maxPeriodSeconds, expiry present and ≤ now+grant.maxExpirySeconds, delegate provenance rules as in transfer 3/12–15. Missing period or expiry → CLARIFY `GRANT_UNBOUNDED`. Never ALLOW without user confirmation in MetaMask (kind CONFIRM is fine; MetaMask shows its own screen).

`revoke_allowance`: permission must exist (orchestrator passes it in `intent`); tx must call `disableDelegation` on the DelegationManager; diff must have no transfers/approvals → ALLOW.

`siwe`: parse EIP-4361; DENY `SIWE_DOMAIN` if domain ≠ host of `origin`; `SIWE_CHAIN` if chain id mismatch; `SIWE_NONCE` if nonce < 8 alnum chars; `SIWE_EXPIRY` if no expiration or validity > maxValiditySeconds or expired; `SIWE_ADDRESS` if address ≠ `from`; else ALLOW. `payloadDigest` = EIP-191 hash of the message.

`explain_*`: ALLOW `READ_ONLY`, no approvalId (nothing is signed).

Blocked signature/call types (any action, checked on tx data and on `decode`): DENY `BLOCKED_SIGNATURE_TYPE`
for `approve` with amount ≥ 2^255 or to an unknown spender, `setApprovalForAll`, Permit (EIP-2612) / Permit2
typed data, `eth_sign`, EIP-7702 authorization, any selector not in `policy.contracts`. V-046: `approve(address,uint256)` on a contract that is not an
allowlisted ERC-20 token (on an ERC-721 collection it hands that NFT to the spender), also as bare calldata. `decode` names `safeTransferFrom`
(`nft_safeTransferFrom`, with and without data) and `transferFrom` (amount or token id: the selector is shared with ERC-20).
