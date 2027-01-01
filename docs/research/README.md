# Quayline research notebook

These are proposed experiments. No results or claims of novelty are implied. Before starting, look for comparable studies, record search terms and explain which question remains open.

| Candidate | Primary outcome | Minimum equipment |
| --- | --- | --- |
| [How long should a preview stay valid?](preview-freshness.md) | Fraction of changed outcomes accepted | Deterministic local chain and saved snapshots |
| [Which evidence helps people spot a wrong payee?](payee-review.md) | Incorrect approvals per changed request | Mock approval window and synthetic invoices |
| [How much context does a planner need?](private-planning.md) | Correctly grounded intents with zero private fields exported | Local planner, mock provider and synthetic contacts |
| [Can two executors honor one purchase?](route-recovery.md) | Duplicate submissions after interruption | Local SQLite and two fake executors |

Start with the [experiment record](record.md). Keep hypotheses, exploratory observations and measured results separate. Publish aggregate counts and reproduction steps. Do not commit raw wallet activity or identifiers. A negative result is useful if the baseline, intervention and stopping rule are reproducible.
