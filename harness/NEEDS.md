# Preflight for a harness run

1. Check that the kernel executable and local socket are available to the runner.
2. Pin the expected test network and fork state. Confirm the chosen accounts contain only fixture funds.
3. Choose the planner mode explicitly. Run one harmless question to distinguish a model outage from a rejected intent.
4. Select an empty results location outside published source and verify that the run cannot log secrets.
5. Record dependency failures as skipped conditions with a reason.

For a kernel-only experiment inspect omnipotent.ts. Its fake simulator cannot establish RPC reliability.
