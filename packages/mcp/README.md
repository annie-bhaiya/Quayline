# Wallet tools for model clients

Run `npm run mcp` from the root after the local coordinator is available. Tool declarations live under [skills](skills). Inspect each tool's JSON schema, implementation and adjacent tests together.

Use wallet status and read tools to gather context. Resolve an ambiguous contact before preparing a transfer. A proposal can produce a pending approval reference. Poll the status tool and leave the final decision to the dedicated window.

Keep the model process outside the wallet keychain. Do not pass window tokens as tool arguments. Use synthetic responses and the replay script to check client behavior when requests expire.
