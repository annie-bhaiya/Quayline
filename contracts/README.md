# Interface map

Start here when changing a field that crosses a process boundary.

| Artifact | Use |
| --- | --- |
| [Intent schema](intent.schema.json) | Shape of a planner proposal |
| [Network configuration](chain.json) | Chain assumptions used in fixtures |
| [HTTP API](http-api.md) | Browser requests, window scope and response formats |
| [Kernel protocol](kernel-protocol.md) | Local request and response framing |
| [Approval identity](approval-id.md) | Which values must stay identical at review |
| [Vault schema](vault.sql) | Local storage layout |

Change the producer and consumer together. Include one accepted example and a rejection case for every added field. Regenerate and compare vectors when serialization changes. Review defaults separately from required fields, especially for value, network, expiry and recipient.
