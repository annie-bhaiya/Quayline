// The daemon's private policy-kernel instance ("links same kernel lib", PDF §11): a second `policy-kernel`
// process on $QUAYLINE_HOME/run/session-kernel.sock, so a compromised orchestrator/main kernel cannot skip this check.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { KernelClient } from "../../shared/src/index.ts";
import type { KernelApi } from "../../shared/src/index.ts";
import { alHome, sessionKernelSockPath } from "./config.ts";

/** The only kernel capability the daemon needs. Injectable so tests can use a fake until the binary exists. */
export type RedemptionChecker = Pick<KernelApi, "checkRedemption"> & { close?(): Promise<void> | void };

export const KERNEL_BINARY = fileURLToPath(new URL("../../../kernel/build/policy-kernel", import.meta.url));
export const kernelBinaryExists = (p = KERNEL_BINARY) => existsSync(p);

/** Spawns `policy-kernel`. Convention (documented in README / CONTRACT_ISSUES.md): socket path is passed via
 *  `--socket <path>` and env QUAYLINE_KERNEL_SOCK; QUAYLINE_HOME is passed through. */
export class PrivateKernel implements RedemptionChecker {
  private proc?: ChildProcess;
  private client?: KernelClient;
  constructor(private opts: { binary?: string; home?: string } = {}) {}

  async start(): Promise<void> {
    const home = this.opts.home ?? alHome();
    const bin = this.opts.binary ?? KERNEL_BINARY;
    if (!existsSync(bin)) throw new Error(`policy-kernel binary not found at ${bin}`);
    const sock = sessionKernelSockPath(home);
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
    rmSync(sock, { force: true });
    this.proc = spawn(bin, ["--socket", sock], {
      env: { ...process.env, QUAYLINE_HOME: home, QUAYLINE_KERNEL_SOCK: sock }, stdio: ["ignore", "ignore", "inherit"],
    });
    this.proc.once("exit", () => { this.proc = undefined; });
    for (let i = 0; i < 100; i++) {
      if (existsSync(sock)) {
        try { const c = new KernelClient(sock, 5000); await c.ping(); this.client = c; return; } catch { /* retry */ }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    await this.close();
    throw new Error("private policy-kernel did not come up");
  }

  checkRedemption(p: Parameters<KernelApi["checkRedemption"]>[0]) {
    if (!this.client) throw new Error("private kernel not started");
    return this.client.checkRedemption(p);
  }

  async close() {
    this.client?.close(); this.client = undefined;
    this.proc?.kill("SIGTERM"); this.proc = undefined;
  }
}
