# Preview freshness under changing chain state

**Question.** Can a change-aware refresh rule reduce redundant simulations without overlooking a changed outcome?

A wallet can show a correct simulation and then sit idle while the user reads it. A fixed timeout can miss a change within the timeout or repeatedly refresh an unchanged request.

## Paired replay

1. Freeze a local fork at a known block and prepare the same synthetic transfer, allowance and swap in each arm. Save the sender, call, gas assumptions, token units and expected effects.
2. Advance 0, 1, 3 or 12 blocks. In separate trials alter the balance, recipient contract state, allowance, quote or unrelated account. Preserve a no-change control.
3. Compare always simulating again, a fixed 30-second expiry and an experimental rule that refreshes on a changed dependency or unreadable state. Keep the existing policy checks in all three arms.
4. Simulate at the decision block for the reference outcome. Compare decoded asset movements, failure status and recipient. Record the reference separately from the operator-facing preview.

## Decision rule

Report stale approvals, unnecessary refreshes and median and p95 decision latency by mutation type. Count missing reference outcomes separately. Reject any rule that approves a changed recipient or silently treats unavailable RPC state as unchanged. A sampled dependency list cannot prove a contract has no other dependencies. Keep this experiment off the signing path.
