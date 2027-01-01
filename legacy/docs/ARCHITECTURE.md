# Reference component boundaries

```mermaid
flowchart LR
  Input --> Filter --> Planner --> Validation
  Validation -->|ambiguous| Clarify
  Validation -->|allowed proposal| Review
  Review -->|accepted| Wallet
  Wallet --> Receipt
```

Each transition needs a failure path. An unavailable planner yields no action. An ambiguous contact returns to the user. A disconnected wallet keeps the decision unresolved. A missing receipt requires reconciliation before another attempt. Compare the implementation against these expectations using the test fixtures.
