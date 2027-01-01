# Payment transport choices

A relay can change the network path to a provider. The provider still receives the RPC method and parameters. A submitted payment remains visible on its chain.

Use a local fixture endpoint to verify the selected route before using an external provider. Compare direct and relayed requests with the same method, block and public test account. Stop the relay during the test and verify that an operation requiring it stays unavailable. Check history lookups separately from payment submission.

The [RPC lab](../research/tor-rpc/README.md) describes measurement controls. Keep provider credentials and per-user transport logs out of reports.
