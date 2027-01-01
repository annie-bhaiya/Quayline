# Wallet evaluation harness

First run `npx vitest run harness/test` to check the runner. The full command `npx tsx harness/run.ts` requires the native policy kernel, chain services and a configured model for legitimate or ambiguous requests. Review [dependencies](NEEDS.md) before running it.

Use an isolated wallet home and test-only accounts. Capture the exact case family, seed, model, fork block and enabled checks. Report blocked unsafe actions separately from wrongly denied legitimate payments. Keep infrastructure failures visible.

The [adversarial planner study](results/summary.md) uses simulated chain responses. Its metrics cannot substitute for a live integration run.
