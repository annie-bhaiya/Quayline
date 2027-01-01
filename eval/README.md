# Evaluating wallet intent

Separate three outcomes in each trial. Did the planner understand the request? Did the wallet resolve the correct recipient and units? Did the final decision match the intended effect?

Use the fixtures for a repeatable prompt baseline. Pin the model revision, decoding settings and case IDs. Treat missing providers and timeouts as unavailable trials. For monetary values compare integer base units, including zero and fractional token amounts.

[Privacy evaluation](privacy/README.md) concerns what leaves the device. [The harness](../harness/README.md) exercises decisions across multiple components. Report these results separately.
