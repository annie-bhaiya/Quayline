import { defineConfig } from "vite";
import { app } from "./vite.shared.ts";
// The document intake page (DECISIONS V-018): its own origin, so attacker-chosen pixels never load in a window that can sign or chat.
// Strict CSP: no third-party anything (fonts are self-hosted, so 'self' covers them), network only to itself and the orchestrator,
// images only from blob: (the local thumbnail).
const port = Number(process.env.QUAYLINE_INTAKE_PORT ?? 5176);
const orch = `http://127.0.0.1:${Number(process.env.QUAYLINE_PORT ?? 5170)}`;
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self'", "img-src 'self' blob: data:",
  `connect-src 'self' ${orch} ws://127.0.0.1:${port} ws://localhost:${port}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");
export default defineConfig(({ command, mode }) => ({ ...app("intake", port, { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" }), define: { __QUAYLINE_DEMO__: command === "serve" && mode === "demo" } }));
