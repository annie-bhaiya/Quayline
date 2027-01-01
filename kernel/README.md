# Native policy kernel

The kernel accepts structured requests on a Unix socket. The caller supplies the time and chain observations used by a decision. Start at [dispatch](src/dispatch.cpp), then follow [policy](src/policy.cpp), [transaction encoding](src/rlp_tx.cpp) and [approval serialization](src/jcs_approval.cpp).

```sh
cmake -S kernel -B kernel/build
cmake --build kernel/build
ctest --test-dir kernel/build --output-on-failure
```

Run from the repository root on a supported Unix host. Check [the local protocol](../contracts/kernel-protocol.md) for framing. When modifying a call template, test both a valid example and a simulated change to the destination or amount. Compare the resulting identifier with the shared TypeScript implementation.
