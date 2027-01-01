# Failure diagnosis

| Symptom | Inspect first | Safe next step |
| --- | --- | --- |
| No recipient selected | Contact lookup and normalization | Ask the user to disambiguate |
| Different amount shown | Decimal conversion and token precision | Reject and reconstruct the request |
| Provider unavailable | Selected RPC and test network | Pause submission and restore connectivity |
| Hash returned without receipt | Chain, sender and transaction status | Reconcile the existing hash |

Keep a synthetic reproducer with the first failing transition. Avoid retrying a payment merely because the display timed out.
