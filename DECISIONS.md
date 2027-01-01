# Quayline design decisions

The identifiers below connect implementation comments to review criteria. Use [the interface map](contracts/README.md) for wire formats and [the release checklist](TO_FIX.md) for checks that require a native host or a wallet.

## Requests and kernel policy

**V-001** Request explicit wallet execution permissions through wallet_requestExecutionPermissions. Handle unsupported methods separately from user refusal.

**V-002** Pin the payee in the allowed calldata. A periodic token allowance alone does not specify who should receive it.

**V-003** Bind the grant request to its canonical payload when creating an approval. Recheck the approved terms before storing the grant.

**V-004** Select a transaction template by supported action and asset. Keep arbitrary planner-provided calldata outside the construction path.

**V-005** Ask the reviewer to identify the distinguishing address segment when two recipients look similar. A matching suffix alone can be misleading.

**V-006** Preserve decision ordering. A confirmation challenge must never turn a denied request into an allowed request.

**V-007** Record the fork block and provider capabilities. Reproducing a past block may require an archive endpoint.

**V-008** Budget context for the system prompt and tool definitions before accepting user input. Recheck prompt size when adding a tool.

**V-009** Preserve period and duration as separate fields. The amount for one period differs from the total permitted over a grant.

**V-010** Classify ambiguous private material before forwarding it. Ask for a safer description if a hexadecimal string could contain a key.

## Session isolation and user consent

**V-011** Run session signing in a dedicated process. Check filesystem access separately because process separation alone does not isolate the operating-system user.

**V-012** Send only the placeholders needed for remote planning. Resolve opaque contact references locally.

**V-013** Expose proposal tools to MCP clients. Keep approval and wallet interaction in the dedicated browser surface.

**V-014** Pair each window with a fresh token and check the permitted origin. Regenerate credentials when the coordinator restarts.

**V-015** Handle recurring payment proposals and permission discovery as separate operations. Require the owner to review the grant.

**V-016** Make live testnet selection explicit and require an existing user account. Keep generated accounts on disposable networks.

**V-017** Use the current chat planner for model selection. See V-025 for how the local and hosted options fit together.

**V-018** Parse incoming documents in their own origin. Treat extracted addresses and amounts as untrusted proposals.

## Privacy and model configuration

**V-019** Run local privacy processing before a hosted request. Keep raw values and the replacement map on the device.

**V-020** Minimize local retention. Keep payment data, model context and diagnostic records under separate retention decisions.

**V-021** Check recovery material across input forms. Test the first message, later corrections and attachments with synthetic inputs.

**V-022** Distinguish native ETH permissions from ERC-20 allowances. Check units and contract restrictions for the selected asset.

**V-023** Validate structured tool calls from hosted providers against local schemas before dispatch.

**V-024** Apply privacy preferences to local inference as well as remote calls. Do not assume that every model endpoint is isolated.

**V-025** Keep a common chat surface for local and cloud planning. Display the active provider and preserve the review boundary.

**V-026** Block hosted planning when the required Python filter is unavailable. Make the failure visible to the user.

**V-027** Respect the user's local personalization setting when including contact names and memos.

## Budgets and intent validation

**V-028** Count pending payments toward the daily limit. Recheck the remaining amount at the decision point.

**V-029** Track allowance scope, refill period and current use separately from the global ceiling.

**V-030** Use shared validators across planner and wallet inputs. Reject invalid values before calculating amounts.

**V-031** Reevaluate pending proposals when a budget changes. Stale approvals must not bypass a tighter limit.

**V-032** Ask the active wallet to authorize delegation. Verify the account that returns the permission.

**V-033** Check the scope and remaining duration of a standing permission before each scheduled redemption.

**V-034** Resolve recurrence intervals from the user's actual wording. Ask for clarification when several periods are plausible.

**V-035** Require complete address boundaries during recognition. A substring of a longer identifier is insufficient.

**V-036** Evaluate hosted planner behavior with the filter enabled and record whether the filter actually ran.

**V-037** Apply the same sensitive-input checks to attachments and ordinary messages.

**V-038** Keep held material out of external requests until the user clarifies it. Preserve the source of every replacement.

**V-039** Ground the requested action as well as its amount, recipient and asset. A question about a transfer is not a payment instruction.

## Audit, transport and additional assets

**V-040** Check audit sequence continuity across restarts. Protect verification material separately from the records being reviewed.

**V-041** Reduce linkability by exporting only relevant contact references. Avoid attaching an entire address book to each turn.

**V-042** Allow a budget to cover a selected group of payees. Recompute the group total when checking a new request.

**V-043** Keep transport selection explicit. If a required relay fails, surface its state before any alternative connection.

**V-044** Resolve history-dependent questions through bounded tools. Validate calculated amounts against the records the tools returned.

**V-045** Treat history lookup as a separate external data flow. Confirm the selected route and surface unavailable results.

**V-046** Bind collectible actions to the collection and token identifier. Review the actual ownership change.

**V-047** Validate swap input, output asset and acceptable execution limits. Refresh expired quotes.

**V-048** Keep masked references resolvable only in the current session. Reject stale references after context changes.

## Account changes and mobile review

**V-049** Require the policy owner to approve account changes. Refresh displayed limits when the sender changes.

**V-050** Keep cloud credentials on the coordinator. Show only the provider, model, endpoint host and filter status in the browser.

**V-051** Support provider selection while keeping account and chain checks consistent across wallet types.

**V-052** Reserve the intended spend before competing confirmations can consume the same remaining allowance.

**V-053** Separate phone-wallet connection from transaction approval. Recheck the returned network and active account.

**V-054** Keep unsettled mobile wallet submissions visible during reconciliation. A delayed receipt cannot establish failure.

**V-055** Display the selected mobile connector before pairing and explain what the external wallet will receive.

**V-056** Keep provider-specific connection behavior isolated from shared transaction validation.

**V-057** Treat quoted instructions and field values as data when grounding a request. Decode and compare the proposed effect independently.

**V-058** Distinguish requests for a summary from instructions to pay. Require a supported action before preparing any transfer.
