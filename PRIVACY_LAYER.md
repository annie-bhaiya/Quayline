# Where wallet data goes

Start with the destination. A local model, a hosted planner, a chain RPC and a public blockchain see different parts of a payment.

| Boundary | Required check |
| --- | --- |
| Input | Inspect pasted text, decoded QR fields and corrections for secrets before planning. Never put recovery material into a prompt. |
| Local processing | Keep document bytes in the intake flow. Resolve contact names and private placeholders within the session that created them. |
| Model request | Review the serialized payload after masking. Disable external requests if the configured filter cannot run. |
| RPC | A simulation can reveal sender, recipient, calldata and timing. A relay changes who can see the client address. |
| Broadcast | Assume addresses, asset transfers and transaction data will be public. A local memo does not make the transfer private. |

## Reproduce a privacy check

Run a synthetic request with two similar contact names through the local fixture set. Use [the evaluation guide](eval/privacy/README.md) to compare the input, expected disallowed spans and mock outbound body. Repeat with a correction and an expired session. A placeholder that resolves to the wrong contact is a payment error even if every private span was masked.

See [sidecar integration](docs/PRIVACY_LAYER_INTEGRATION.md) for failure handling. Never share a debug archive containing a wallet home, raw traces or a live provider URL.
