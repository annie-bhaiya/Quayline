# Quayline

Quayline is a local Ethereum wallet assistant. Ask for a payment in plain language, inspect the proposed transaction and decide in a separate window whether to sign it. The assistant can propose an action. It has no wallet key.

## Try the interface

Use Node.js 24 and npm. Run these commands at the repository root.

```sh
npm ci
npm run dev:demo
```

Open [Assistant](http://127.0.0.1:5173), [Approval](http://127.0.0.1:5174) and [Document intake](http://127.0.0.1:5176). The demo binds a fixture service to loopback port 5170. Use synthetic data. No real payment is sent. Stop all four processes with Ctrl+C.

Open /dashboard and sign in with your AgentKey or Quayline account. The two apps share Supabase identities. Quayline saves your private note in quayline_notes. Wallet pairing stays local.

1. Choose **Send** and enter a recipient, token and amount.
2. Compare the proposal with the expected address in the approval window. Reject it if the recipient, network or value differs.
3. Try an invoice through **Scan**. Treat extracted fields as untrusted until you have checked the source.

## How a request moves

| Step | Responsible component | What to inspect |
| --- | --- | --- |
| Interpret | [Orchestrator](packages/orchestrator/README.md) | Typed intent, recipient source and ambiguity |
| Construct | [Native kernel](kernel/README.md) | Allowed transaction templates and policy |
| Rehearse | [Simulator](packages/simulator/README.md) | Balance changes and unexpected effects |
| Decide | [Review window](packages/web/README.md) | Account, recipient, amount and expiry |
| Delegate | [Session daemon](packages/session-daemon/README.md) | Explicit grants, spending limits and revocation |

Use [the interface contracts](contracts/README.md) for integration work. See [privacy boundaries](PRIVACY_LAYER.md) before configuring a remote model. The native stack needs a Unix environment, a built kernel, a fork provider and a configured model. Inspect the Makefile and scripts/dev-stack.ts for the selected mode before launching. Keep the default demo isolated from real funds.

## Local state and service pairing

Use a fresh wallet profile. Quayline uses ~/.quayline by default, the quayline keychain service and the QUAYLINE_ environment prefix. The assistant, document and approval clients use x-quayline-token for paired HTTP requests. Launch the clients and coordinator from the same revision. Never reuse a browser token or import a previously signed policy from another deployment.

## Development

Run `npm run verify:local` on Windows or Unix for the two frontend builds, coordinator and UI type checks, and selected offline tests. This command does not require a wallet, model or RPC provider.

Run `npm run typecheck` and `npm test` in a POSIX shell. The complete suite includes native, fork and OCR tests. For a local interface pass run `npm run build -w @quayline/web` and `npx vitest run packages/web/test`.

The [research notebook](docs/research/README.md) lists proposed experiments. Historical test cases and fixture behavior do not establish readiness for real assets. Keep signing keys, recovery phrases, RPC credentials and run traces outside the repository.
