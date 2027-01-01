// Live Sepolia mode (`scripts/dev-stack.ts --live`) and its guards. Pure helpers, unit-tested in liveMode.test.ts.
// Live: MetaMask stays on its default Sepolia RPC and broadcasts real transactions; nothing here is funded, faked or signed.
import type { Address } from "viem";

/** contacts: save the demo address book at startup (local fork only; never in live mode).
 *  open: open the windows in the browser (default with --ui); --no-open prints the links instead. verbose: the full technical summary. */
export interface LauncherArgs { ui: boolean; model: boolean; live: boolean; contacts: boolean; open: boolean; verbose: boolean }
export function parseLauncherArgs(argv: readonly string[]): LauncherArgs {
  return { ui: argv.includes("--ui"), model: !argv.includes("--no-model"), live: argv.includes("--live"), contacts: argv.includes("--contacts"),
    open: !argv.includes("--no-open"), verbose: argv.includes("--verbose") };
}

/** Live mode generates no key and funds nothing, so the human's own MetaMask account must be named. */
export function liveUserAddress(value: string | undefined): Address {
  const v = (value ?? "").trim();
  if (!v) {
    throw new Error("live mode needs QUAYLINE_USER_ADDRESS=<your MetaMask Sepolia account>. Nothing is generated, funded or signed on live "
      + "Sepolia (no dev key exists in this mode); the stack only proposes, simulates and checks what YOUR wallet signs. Refusing to start.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`QUAYLINE_USER_ADDRESS must be a 0x-prefixed 20-byte address (got ${JSON.stringify(v.slice(0, 50))}). Refusing to start.`);
  return v.toLowerCase() as Address;
}

/** scripts/mcp-replay.ts: --dev-sign signs with the dev stack's throw-away fork key. Never against live Sepolia (no key exists
 *  there by design), and never against an external stack (--orch), whose key this run does not have. --stack / --fake-stack
 *  start their own fork / fake stack, so "live" only makes sense with --orch (against `dev-stack.ts --live`). null = allowed. */
export function replayRefusal(o: { devSign: boolean; live: boolean; target: "fake" | "stack" | "orch" }): string | null {
  if (o.devSign && o.live) return "--dev-sign refuses to run against live Sepolia: it is a TEST-ONLY stand-in for MetaMask on the local fork. On live, sign in MetaMask yourself.";
  if (o.devSign && o.target === "orch") return "--dev-sign needs --stack or --fake-stack (it signs with the throw-away key of a stack this run starts; an external --orch stack's key is not available, and a live stack has none).";
  if (o.live && o.target !== "orch") return "--stack / --fake-stack start a local fork / fake stack, never live Sepolia. For live: start `scripts/dev-stack.ts --live` yourself and replay read-only lines with --orch <url> (no --dev-sign).";
  return null;
}

/** QUAYLINE_LIVE=1 in this process's env (the orchestrator's live switch; a shell that exported it is treated as live). */
export const liveFromEnv = (env: Record<string, string | undefined> = process.env): boolean => env.QUAYLINE_LIVE === "1";
