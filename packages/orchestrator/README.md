# Local wallet coordinator

[main.ts](src/main.ts) wires the vault, kernel, simulator and privacy services into the [HTTP server](src/server.ts). The [pipeline](src/pipeline.ts) turns a request into a checked proposal. The [window authorization module](src/windowAuth.ts) separates chat from review.

Trace a payment from recipient resolution to the policy decision and simulated changes. Confirm that the approved transaction still matches its original context immediately before signing. For history-dependent requests, inspect the semantic tools and their grounding checks before changing a model prompt.

Use `npx vitest run packages/orchestrator/test/pipeline.test.ts packages/orchestrator/test/hardening.test.ts` from the root for a local pass. Window filesystem permissions and native integration also require a supported host.
