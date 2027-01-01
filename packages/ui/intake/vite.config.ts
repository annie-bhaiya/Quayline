import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.QUAYLINE_INTAKE_PORT ?? 5176);
const orch = `http://127.0.0.1:${Number(process.env.QUAYLINE_PORT ?? 5170)}`;
// The document intake page (DECISIONS V-018): its own origin, so the attacker-chosen pixels a user drops here never load in a window that
// can approve (:5174) or chat (:5173). Strict CSP: no third-party script, no network but this origin (Vite's own module + HMR socket in
// dev) and the orchestrator; images only from blob: (the local thumbnail). Never framed, never leaks its URL in a Referer.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' blob: data:",
  `connect-src 'self' ${orch} ws://127.0.0.1:${port} ws://localhost:${port}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");
const WINDOW_HEADERS = { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
export default defineConfig({
  root,
  cacheDir: fileURLToPath(new URL("../../../node_modules/.vite-ui-intake", import.meta.url)),
  server: { host: "127.0.0.1", port, strictPort: true, headers: WINDOW_HEADERS },
  preview: { host: "127.0.0.1", port, strictPort: true, headers: WINDOW_HEADERS },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
