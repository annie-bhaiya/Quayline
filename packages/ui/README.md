# Classic wallet windows

Start the assistant, approval and intake servers with the workspace scripts `dev:chat`, `dev:approval` and `dev:intake` under `@quayline/ui`. Each uses its own Vite configuration. Stop the modern client first because the origins are shared.

Use a paired launcher session for actual wallet behavior. Keep the approval token in its own window. The common library supplies formatting, pairing and wallet selection to both clients. Run `npx vitest run packages/ui/test` after changing any of these helpers.
