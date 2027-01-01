# Quayline web client

Run `npm run dev:demo` from the repository root. Use a synthetic request and keep the three origins open together.

| Port | Surface | Try this |
| --- | --- | --- |
| 5173 | Assistant | Choose Send, edit the draft, then open Contacts. Filling an example must leave the user in control of submission. |
| 5174 | Approval | Compare the destination with the source and reject a mismatched proposal. |
| 5176 | Intake | Try a synthetic invoice or payment QR. Review extracted fields before moving on. |

The [protocol adapter](src/lib/proto.ts) shares pairing and wallet logic with the classic client. Keep window-specific Vite caches separate. If the orchestrator restarts, reopen its new paired windows instead of copying URL fragments between tabs.

Build all three bundles with `npm run build -w @quayline/web`. Test narrow layouts, keyboard navigation, dark mode, live balance updates and long hexadecimal addresses. The fixture service cannot validate a real wallet signature.
