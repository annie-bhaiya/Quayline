import { defineConfig } from "vite";
import { app, WINDOW_HEADERS } from "./vite.shared.ts";
export default defineConfig(({ command, mode }) => app("approval", Number(process.env.QUAYLINE_APPROVAL_PORT ?? 5174), WINDOW_HEADERS,
  // the phone wallets (V-053, V-055) are loaded only when picked; listed so the dev server does not re-optimize and reload the page mid-approval
  { define: { __QUAYLINE_DEMO__: command === "serve" && mode === "demo" },
    optimizeDeps: { include: ["viem", "viem/chains", "@metamask/smart-accounts-kit/actions", "@metamask/connect-evm", "qr", "@walletconnect/sign-client"] } }));
