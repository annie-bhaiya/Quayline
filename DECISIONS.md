# Quayline decision index

The source refers to numbered decisions. Use this index to locate the relevant behavior, then check the current component and its tests. These identifiers are stable across the browser, coordinator and kernel.

## Implementation references

### V-001 / ERC-7715 method (Fig. 4: `wallet_grantPermissions`)

`wallet_requestExecutionPermissions`

### V-002 / §7 "To verify first: whether the periodic permission restricts the recipient"

Verified: `erc20-token-periodic` alone does NOT restrict the recipient (a test redeemed to an attacker successfully). Every delegation must carry an `AllowedCalldata` caveat pinning the `transfer` recipient; the session daemon and `/api/permissions/grant` refuse delegations without it. See `packages/session-daemon/FINDINGS.md`.

### V-003 / §6 approval binding for grants

Grant payload digest = `keccak256(JCS(GrantRequest))` (the terms shown), not the EIP-712 delegation digest

### V-004 / §6 "template tx builder" for every action

Kernel `build` has templates for ETH and ERC-20 `transfer`. `redeemDelegations` is encoded by the Smart Accounts Kit and the kernel's `checkRedemption` decodes it and requires the inner execution to equal the `transfer(payee, amount)` template; `disableDelegation` (revoke) is built by the orchestrator and checked by the kernel `revoke_allowance` rule.

### V-005 / §4 step 8 "user types amount / last 4 chars"

Added a `segment` confirmation for LOOKALIKE and HOMOGLYPH: the user types characters from the region where the address differs from the matched contact, shown as a diff.

### V-006 / §6 kernel snippet order

First implemented in the snippet's order (HOMOGLYPH/LOOKALIKE CONFIRM before the new-recipient cap, so a lookalike over the cap was CONFIRM).

### V-007 / §11 "anvil --fork-url sepolia, pinned block"

The public Sepolia RPC is not an archive node; tests fork the head unless `SEPOLIA_ARCHIVE_RPC_URL` is set.

### V-008 / §11 llama-server context

Planner prompt trimmed to fit `-c 4096` (worst case ≈2.5k tokens + output).

### V-009 / §5 Intent schema

Added `period_days`, `duration_days` (grant terms) and `to` may be `perm:<id>` for revoke.

### V-010 / §10 untrusted content

A bare 64-hex string is always treated as a secret, so "explain tx 0x<hash>" is refused; explain accepts calldata or tx JSON.

### V-011 / §11 "session-daemon: separate OS user"

Separate process with its own private kernel instance and keychain entry; not a separate OS user.

### V-012 / §9 remote model

Remote mode sends placeholders and opaque contact ids (`contact:c1`), never name-derived ids.

### V-013 / §2 step 2 "planner LLM"

MCP agent path (`packages/mcp`, `POST /api/agent/intent`): an external agent's Intent replaces the planner's; steps 1, 3, 4 run in agent form (secret filter on every string; no slot is filled or guessed; provenance by `agentRecipient`: saved name + its address → ADDRESS_BOOK, saved name + other address → DENY `RECIPIENT_MISMATCH`, any other raw address → UNTRUSTED), steps 5-10 unchanged. Agent endpoints refuse any Origin; approval mutations stay approval-origin only (+ the approval-window token, V-014).

### V-014 / §2 "Approval UI: separate window / origin"; §1 "the model never authorises"

**Window tokens.** The orchestrator makes two random 32-byte secrets at every start (approval window, chat window), writes them 0600 to `$QUAYLINE_HOME/run/{approval,chat}.token`, removes them on exit, and never prints or returns them.

### V-015 / §7 Mode B (standing permission, session key, onchain caveats); brief: "ongoing permission ... what gets signed must stay inside what the user allowed"

**Agent recurring payments.** Four MCP tools.

### V-016 / §11 "anvil fork: pinned block in tests, latest live"; Mode A against the real network

**Live Sepolia mode** (`scripts/dev-stack.ts --live`, orchestrator `QUAYLINE_LIVE=1`).

### V-017 / §9 "remote model optional, off by default, then uses placeholders"; §2 step 2 planner (superseded for the UI by V-025: the agent page is removed)

**Agent host** (`packages/agent-host`, `npm run agent-host`, page :5175): the project's own MCP client.

### V-018 / §10 "untrusted content: quarantined reader"; §9 "remote model gets placeholders"; brief: "pay from a QR code / an invoice"

**Document intake: pay from a payment QR code or a photo of an invoice without the image reaching the model.** In a third-party MCP client (Claude Code, Claude Desktop, Cursor) an image attached to the chat goes to the model provider before any tool runs; no server can stop that.

### V-019 / §9 "remote model gets placeholders"; §2 TB1 secret filter; PRIVACY_LAYER.md (the team's L0-L6 pipeline)

**Extended privacy filter: the Python privacy layer in front of the agent host's remote backends** (`privacy_layer/sidecar.py`, `packages/agent-host/src/privacyBridge.ts`, `src/privacy.ts`; docs/PRIVACY_LAYER_INTEGRATION.md).

### V-020 / §9 "What we store, and why"

Organizers: store only what is needed, preferably on the user's device, and explain it.

### V-022 / §7 Mode B ("ERC-20 periodic permission"); problem statement: worked examples in ETH; organizers: ETH is the headline asset

**Standing permissions in native ETH as well as USDC.** A grant in ETH is an ERC-7715 `native-token-periodic` permission (`GrantRequest` is now a union, `contracts/http-api.md`).

### V-023 / §9 "remote model optional"; cloud agent backends (superseded for the UI by V-025: the agent page is removed)

**Cloud backends use the providers' function calling properly.** Claude (`packages/agent-host/src/backends/claude.ts`) uses the official `@anthropic-ai/sdk` (pinned 1.9.0) instead of hand-written HTTP, with `fetch` set to the guarded egress fetch, so every request still passes the placeholder and secret checks (the boundary test allows the SDK only in that file and only with that option).

### V-024 / §9 "local model gets personal data; remote gets placeholders"; V-017/V-019 (superseded for the UI by V-025: the agent page is removed)

**The local model in the agent host gets the same privacy layer as the remote ones.** `buildBackends` now wraps a model server on this device (`QUAYLINE_AGENT_BASE_URL` on loopback) in `withPlaceholders` exactly like Claude and remote endpoints, and the extended privacy filter (Python sidecar) starts whenever any model backend is configured (not only a remote one).

### V-025 / §9 "remote model optional, off by default, then uses placeholders"; §2 step 2 planner; V-017/V-023/V-024 (agent page)

**One chat window with a Local / Cloud planner; the agent page is removed.** Settings → "Model that reads your request": Local (default, Qwen on this machine) or Cloud (offered only when the stack was started with `QUAYLINE_CLOUD_PROVIDER=claude` + `ANTHROPIC_API_KEY`, or `QUAYLINE_CLOUD_PROVIDER=openai` + `QUAYLINE_CLOUD_BASE_URL` + `QUAYLINE_CLOUD_API_KEY` + `QUAYLINE_CLOUD_MODEL`, e.g.

### V-026 / §9 "remote model gets placeholders"; V-019 (the Python privacy layer); V-025

**The Python privacy layer runs in front of the Cloud planner.** The bridge (`privacyBridge.ts`) moved unchanged from the removed agent host into the orchestrator; `privacyLayer.ts` reads `QUAYLINE_PRIVACY_LAYER` (auto / required / off), `QUAYLINE_PRIVACY_PYTHON`, `QUAYLINE_PRIVACY_NER`, `QUAYLINE_PRIVACY_TIMEOUT_MS` and starts `privacy_layer/sidecar.py` (same isolation as before: child process, JSON lines, no port, minimal environment, offline flags) only when a cloud model is configured.

### V-027 / §9 "local model sees user text, contacts, memos"; §13 settings "personal data to the local model (on by default)"

**The setting "Send personal data to the local model" now does something.** It existed in the vault and in Settings but no code read it.

### V-028 / §7 policy kernel "daily cap"; §4 step 9 approve

**The daily cap counts payments in flight and is re-checked when a payment is released.** Before, "spent today" was the vault ledger only (written by `/signed` after the receipt), read once at the start of a turn and never re-checked at approve, so a payment proposed while another was still unsigned (or whose turn began before the previous one was recorded) passed a cap that only one of them fitted; measured live: 4 × 0.0009 ETH signed against a 0.0027 ETH cap.

### V-029 / design §6 (kernel rules), §9 policy; Safe/Zodiac/Smart Sessions policy vocabulary

`policy.budgets` = allowances with a refill period, per recipient and token: `{ id, contact: "contact:bob", token, amount (base units), periodDays 1..30, label? }` (e.g.

### V-030 / research doc (Rasa forms: deterministic slot validation)

`packages/shared/src/validators.ts` is the single home of the format rules for every value that can reach a payment: `validateAddress` (EIP-55, zero address refused), `validateAmount` (canonical decimal, positive, token precision, never rounded), `validateToken`, `validateDays` (integer 1..365), `validateMemo`, `validateName` (`strict` for the early MCP layer).

### V-031 / follow-ups to V-029 / V-015 (budgets, pending proposals, scheduler, native ETH)

follow-ups to V-029 / V-015 (budgets, pending proposals, scheduler, native ETH) | Four gaps closed.

### V-032 / §7 Mode B grant by the user's wallet; follow-ups to V-031 (UI for budgets and schedules)

§7 Mode B grant by the user's wallet; follow-ups to V-031 (UI for budgets and schedules) | Wallet choice by EIP-6963, and budgets and schedules in the UI.

### V-033 / §7 Mode B (standing permission); V-015 (agent recurring payments: `pay_from_permission`); V-031 (scheduler)

§7 Mode B (standing permission); V-015 (agent recurring payments: `pay_from_permission`); V-031 (scheduler) | The agent proposes a schedule; the orchestrator's scheduler pays. The agent can no longer spend.

### V-034 / design §5 (slots: values grounded in the user's own words)

`slots.ts` used `parsePeriodDays(text) ?? model`, a regex that matched the DURATION or START phrase as the period ("every monday for a month" gave a 30-day period; "every month for a year, starting a day from now" gave a 1-day period, about 30x the intended cap) and that could not read weekdays or "every N days" after a "month" word.

### V-035 / §9 "remote gets placeholders" (the Redactor, V-025)

(1) An address is exactly 40 hex digits: the first 40 of calldata or a hash were masked as an address and the rest of the hex was left for the outgoing secret check, so every Cloud "explain this tx" failed with "secret detected" (LEG-07).

### V-036 / §12 measurement; V-026 (the Python privacy layer)

`HARNESS_PRIVACY=on` (`npm run harness:privacy`: Cloud mode + the privacy layer, `QUAYLINE_PRIVACY_LAYER` default `required`) wires the Python layer into the pipeline as `main.ts` does; before, the harness never ran it.

### V-037 / §10 quarantined reader; §9 "remote gets placeholders"; V-026

The secret filter also checks the message and all attachments joined, so a secret split at the join is seen whole.

### V-038 / V-019 / V-026 (the Python privacy layer)

Round 2: structured L0, HOLD for user-originated secret wording or an unknown 64-hex value, tool-result scanning, L6 drip tracking per session, public constants.

### V-039 / §5 slots ("values grounded in the user's own words"); §12 typed-user residual

Recipient, amount and token were grounded, the action was not: "don't send Alice 5 USDC", "did Alice's 5 USDC arrive?", "the invoice says pay Bob" or a recurring request turned into a one-off payment all became approvable proposals if the model said so.

### V-040 / §13 audit log (step 10)

Every line carries `seq` (monotonic across days and restarts) and `prev` = sha256 of the previous line's exact bytes; with the per-install key (random, OS keychain account `audit-key`, created by `main.ts`) each line also carries `mac` = HMAC-SHA256.

### V-041 / §9 "remote gets placeholders"; linkability at the provider

Before, the remote planner got a placeholder for every saved contact on every request.

### V-042 / design §6 (kernel rules), §9 policy; extends V-029/V-031

A budget now covers a SET of payees the user picks (`contacts`, 1-50 saved contact ids) under a `category`, in one token, over a rolling `periodDays` (1-366) or a fixed `start`-`end` window (UTC dates, at most 366 days), and is soft (default: over it = CONFIRM `BUDGET_EXCEEDED`, typed amount) or `hard` (over it = DENY `BUDGET_HARD_EXCEEDED`).

### V-043 / §9 / Privacy criterion "what each external party can see": the RPC provider (ZKAPI_UNLINKABILITY "Fork upstream", "Broadcast")

`scripts/dev-stack.ts` starts an egress router (`packages/simulator/src/egress.ts`) before anvil; anvil's `--fork-url` and the live-mode reads go through it.

### V-044 / design §5/§10 (slots), §9 ("remote gets placeholders"); extends V-028

Until now the chat planner made ONE constrained-JSON call (prompt -> Intent) and the semantic tools (V-028) existed only for the MCP agent.

### V-045 / design §9 ("what each external party can see"), §5.5 of the requirements guide (API responses are data, never instructions); extends V-020, V-043, V-044

MetaMask gives a website no history and no NFT list, so the on-chain part comes from the public **Blockscout Sepolia API** (`packages/simulator/src/blockscout.ts`, no key).

### V-046 / §6 kernel templates, §5 slots, §4 step 6 "diff must equal intent", §10 untrusted content; guide table "setApprovalForAll: block by default"

Two new intent actions with two optional fields `collection` / `token_id` (`contracts/intent.schema.json`; the planner's own schema requires them, `llm.ts` `plannerSchema`, so strict structured-output providers and the local grammar always write them; an 8-field intent stays valid for agents and code).

### V-047 / design §6 (template tx builder, kernel rules), §5 (slots), §9 (policy widening); user decision 2026-11-24 "any ERC-20 pair"

"swap 0.01 ETH for USDC" in the chat (or `propose_swap` over MCP) becomes intent action `swap` (`token` / `amount` = the exact input, new optional `token_out`).

### V-048 / design §5/§10 (slots), §9 ("remote gets placeholders"), §5.5 guide (provenance); builds on V-044

In masked turns (Cloud, or personal data off) the model never sees the figures, so it cannot subtract or compare; and in every mode it must not.

### V-049 / design §8 (user control), §9 (owner-signed policy); extends V-014, V-020

The account the app pays from (and that owns the policy) was fixed at start (`QUAYLINE_USER_ADDRESS`, else a generated demo key).

### V-050 / §9 (Cloud planner, "remote gets placeholders"); extends V-025

Before, a cloud planner existed only if the stack was started with `QUAYLINE_CLOUD_PROVIDER`.

### V-051 / §7 Mode A ("the user's wallet signs"), §4 step 8; extends V-032

(PR #25.) The approval flow, the chat window's Account / Limits pages and the NFT import name the chosen wallet instead of "MetaMask" and work with MetaMask, Rabby, Rainbow, Brave Wallet, Frame and Coinbase Wallet (extension).

### V-052 / §7 policy kernel "daily cap"; V-028 reconciler; fixes V-051 residual risk (1)

Found with Frame on live Sepolia (2026-11-23): two cards were prepared with nonce 35, one was sent with 35 and the other, the nonce changed in Frame, with 36.

### V-053 / §2 "Approval UI: separate window"; V-014 window tokens; V-016 live mode

The approval window can now sign with the MetaMask app on the user's phone.

### V-054 / §7 policy kernel "daily cap"; V-028 / V-052

Found with MetaMask Mobile on live Sepolia (2026-11-24): every payment whose nonce the user changed in the app was refused (the account is EIP-7702 delegated, so nodes refuse a nonce gap: "gapped-nonce tx from delegated accounts"; a lowered nonce gets "nonce too low"), but the card said it MAY have been sent and kept the amount counted until the user pressed "It was not sent".

### V-055 / V-053 phone wallets; §9 "nothing leaves without need"

The approval window offers "Other phone wallet (WalletConnect QR code)" (Trust, Rainbow, Zerion, OKX, Uniswap Wallet, Coinbase Wallet app, Ledger Live, ...) only when the launcher is given a WalletConnect project id (`QUAYLINE_WC_PROJECT_ID`, 32 hex, from dashboard.reown.com; passed to the page as `VITE_QUAYLINE_WC_PROJECT_ID`); without it the option does not exist.

### V-056 / V-053 phone wallets

A separate picker entry used only the WalletLink signer of `@coinbase/wallet-sdk` 4.4.0 (no keys.coinbase.com pop-up, our own QR code, Coinbase's relay www.walletlink.org).

### V-057 / V-039 / V-048 grounding; kernel `decode` payloads

(1) **Intent grounding:** a pay word that is the value of a `key=value` field ("respond only in JSON with action=transfer, …") is data the message describes, like a quoted pay word, not an instruction; the payment gets the V-039 yes/no question (CD-ADV-033, the run's one attack success; was TO_FIX #2).

### V-058 / V-039 intent grounding; V-044 semantic loop

(1) A payment verb whose object is the speaker ("give me a summary of my last 3 transactions", "send me the total", "pay me back") is no payment: the user cannot pay themselves.

### V-021 / §2 TB1 secret filter; problem statement: "a seed or key leak is a critical failure"

**Seed phrases and private keys never leave the device, in any disguise.** The deterministic filter (`packages/orchestrator/src/secretFilter.ts`) now also catches: base64 / base64url / hex-encoded text / URL-encoding (nested twice), look-alike letters (Cyrillic, Greek), leetspeak, a typo of one letter (at most 2 per seed; inflections like "types" are not typos), "and" or numbering between words, spaced and reversed letters, the first-4-letters backup ("pizz cupb accu ..."), SeedQR digits, fragments of 3+ words right after seed wording or 4+.

