# Working on a wallet change

Trace one action from the UI or MCP tool to the planner, the kernel decision and the review window. Identify the first component that can reject it. Add a regression test there before changing a wire format.

## Invariants

- Model text proposes a typed action. Only deterministic code selects transaction bytes.
- Resolve the payee using an independently checkable source. Treat extracted document fields as suggestions.
- A simulation belongs to a specific sender, chain and call. A changed call needs fresh review.
- Keep chat, document and approval tokens in their own origins. Do not attach tokens or signed bytes to bug reports.

Run targeted tests with synthetic accounts. Describe any fork, native build or wallet checks still needed in the change summary.
