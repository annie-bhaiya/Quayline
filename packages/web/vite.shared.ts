// Same origins, ports and headers as the first UI (packages/ui), so the launcher's #k=<token> links and the orchestrator's
// CORS allowlist work unchanged. Each window is its own Vite app = its own browser origin (DECISIONS V-014).
import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite";

/** Chat and approval: never framed, never leak their URL (the window token lives in the page). */
export const WINDOW_HEADERS = { "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" };

export function app(name: "chat" | "approval" | "intake", port: number, headers: Record<string, string>, extra: Partial<UserConfig> = {}): UserConfig {
  return {
    define: { __QUAYLINE_DEMO__: false },
    root: fileURLToPath(new URL(`./src/${name}`, import.meta.url)),
    // own dep-optimizer cache per app: a shared one lets one server's re-optimisation break the other's module hashes
    cacheDir: fileURLToPath(new URL(`../../node_modules/.vite-web-${name}`, import.meta.url)),
    // fonts live in packages/web/fonts and the protocol layer in packages/ui: both outside this app's root
    server: { host: "127.0.0.1", port, strictPort: true, headers, fs: { allow: [fileURLToPath(new URL("../..", import.meta.url))] } },
    preview: { host: "127.0.0.1", port, strictPort: true, headers },
    build: { outDir: fileURLToPath(new URL(`./dist/${name}`, import.meta.url)), emptyOutDir: true, target: "es2022" },
    ...extra,
  };
}
