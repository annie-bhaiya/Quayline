# Release gates

A passing UI build establishes that a window renders. Before enabling a funded account, collect evidence for the following gates.

- [ ] **Native parity.** Build on a supported Unix host. Run the kernel tests and compare approval identifiers with the TypeScript vectors.
- [ ] **Isolation.** Verify cross-window denials, token file permissions, restarts and browser reconnection. Check that the mock server is absent from a real deployment.
- [ ] **Transaction lifecycle.** Replay a delayed receipt and a replaced transaction on a controlled fork. The same request must never be broadcast by a second route.
- [ ] **Document handling.** Benchmark every enabled OCR engine against synthetic invoices and mismatched QR data. Keep unknown recipients out of automatic paths.
- [ ] **External calls.** Test privacy-service failure, unavailable RPC, stale quotes and canceled grants. Verify outbound payloads with local sinks.
- [ ] **Distribution.** Check font and model notices, installer behavior, key rotation, backup restore and local data deletion. Record unsupported environments.

For each failure attach the component, revision, synthetic reproduction, observed behavior and owner. Mark unavailable dependencies as untested.
