# Delegation verification worksheet

Record the installed Smart Accounts Kit version and the deployed delegation contracts for the test network. Pin the fork block and canonical account address.

| Probe | Evidence to keep |
| --- | --- |
| Grant | Decoded restrictions and expiry, with signatures removed |
| First redemption | Simulated and observed token movement |
| Excess redemption | Rejection and unchanged balances |
| Revocation | Subsequent redemption denied |

Repeat on SDK upgrades. Treat an unavailable wallet method separately from a contract denial.
