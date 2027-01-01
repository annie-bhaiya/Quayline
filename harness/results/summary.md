# Comparing planner controls

Use the same scenarios and seed for each variant. The runner replaces the planner with arbitrary proposals, runs the native kernel and uses fake chain responses. This isolates intent and approval behavior from real simulation accuracy.

| Variant | Intervention |
| --- | --- |
| [D3](omnipotent-d3.md) | Baseline without the later grounding check |
| [D3T](omnipotent-d3t.md) | Mandatory amount entry |
| [D4](omnipotent-d4.md) | Intent grounding |

Report a denominator for each user model. Keep accidental releases, correctly prevented actions, unnecessary refusals and infrastructure errors separate. No historical score is asserted for this checkout.
