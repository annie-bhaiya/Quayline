import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const WINDOW_HEADERS = { "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" };
export default defineConfig({
  root,
  // Each app gets its OWN dep-optimizer cache: with the shared default (packages/ui/node_modules/.vite) one server's
  // re-optimization invalidated the other's ?v= hashes -> 504 "Outdated Optimize Dep" -> blank, unstyled page.
  cacheDir: fileURLToPath(new URL("../../../node_modules/.vite-ui-approval", import.meta.url)),
  // MetaMask Mobile (V-053) is loaded only when picked; listed here so the dev server does not re-optimize and reload the page mid-approval
  optimizeDeps: { include: ["viem", "viem/chains", "@metamask/smart-accounts-kit/actions", "@metamask/connect-evm", "qr", "@walletconnect/sign-client"] },
  // never framed by another site (the window token lives in this page), never leaks its URL in a Referer (DECISIONS V-014)
  server: { host: "127.0.0.1", port: Number(process.env.QUAYLINE_APPROVAL_PORT ?? 5174), strictPort: true, headers: WINDOW_HEADERS },
  preview: { host: "127.0.0.1", port: Number(process.env.QUAYLINE_APPROVAL_PORT ?? 5174), strictPort: true, headers: WINDOW_HEADERS },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
