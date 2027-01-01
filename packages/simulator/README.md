# Transaction simulation

A simulation answers what a particular call would do against a particular chain state. Capture the chain, block, account, target, calldata and value before interpreting the result.

Use the recorded fixtures for deterministic decoding tests. For a fork test, pin the upstream block, reset between cases and compare balance changes, approvals and recipient events. Record unavailable providers separately from reverts. If the requested transaction changes after simulation, discard the old result and run again.

Review token decimals and address normalization for every comparison. Keep gas separate from transferred value.
