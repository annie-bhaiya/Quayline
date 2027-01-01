// Session-key daemon (separate OS process, PDF §11). NDJSON over $QUAYLINE_HOME/run/session.sock:
//   ping | status | createSessionKey | redeem { permission, amount, payee, policy?, spentToday? }  (see contracts/http-api.md)
// Permissions: the orchestrator passes the full `permission` (StandingPermission, delegationJson = signed Delegation
// JSON, read from the ENCRYPTED vault) inline in every `redeem`. The daemon keeps no plaintext permission file (PDF §9).
import { createServer, type Server } from "node:net";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Address } from "viem";
import type { StandingPermission } from "../../shared/src/index.ts";
import { optOutOfSdkAnalyticsNode } from "../../shared/src/doNotTrack.ts";
import { alHome, sessionSockPath } from "./config.ts";
import { makeClients, rpcUrl } from "./chain.ts";
import { defaultKeyStore, type KeyStore } from "./keystore.ts";
import { PrivateKernel, type RedemptionChecker } from "./kernel.ts";
import { redeem } from "./redeem.ts";

export interface DaemonOptions {
  home?: string; rpcUrl?: string; keys?: KeyStore; kernel?: RedemptionChecker;
}

export class SessionDaemon {
  private server?: Server;
  private home: string;
  private url: string;
  private keys: KeyStore;
  private kernel?: RedemptionChecker;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private opts: DaemonOptions = {}) {
    this.home = opts.home ?? alHome();
    this.url = opts.rpcUrl ?? rpcUrl();
    this.keys = opts.keys ?? defaultKeyStore(this.home);
    this.kernel = opts.kernel;
  }

  get socketPath() { return sessionSockPath(this.home); }

  async start() {
    if (!this.kernel) {
      const k = new PrivateKernel({ home: this.home });
      await k.start();                      // throws if the binary is missing: fail closed, never skip the check
      this.kernel = k;
    }
    const sock = this.socketPath;
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
    rmSync(sock, { force: true });
    this.server = createServer((c) => {
      c.setEncoding("utf8"); let buf = "";
      c.on("error", () => {});
      c.on("data", (d: string) => {
        buf += d; let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (line.trim()) void this.handle(line).then((r) => c.write(JSON.stringify(r) + "\n"));
        }
      });
    });
    await new Promise<void>((res, rej) => { this.server!.once("error", rej); this.server!.listen(sock, res); });
    chmodSync(sock, 0o600);
  }

  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    rmSync(this.socketPath, { force: true });
    await this.kernel?.close?.();
  }

  private async handle(line: string): Promise<unknown> {
    let id: unknown = null;
    try {
      const msg = JSON.parse(line); id = msg.id; const p = msg.params ?? {};
      switch (msg.method) {
        case "ping": return { id, result: { version: "1", backend: this.keys.backend } };
        case "status": return { id, result: { sessionAddress: (await this.keys.address()) ?? null } };
        case "createSessionKey": return { id, result: { sessionAddress: await this.keys.create({ rotate: p.rotate === true }) } };
        case "redeem": {
          const perm: StandingPermission | undefined = validPermission(p.permission) ? p.permission : undefined;
          if (!perm) return { id, error: { code: "UNKNOWN_PERMISSION", message: `missing or malformed permission (pass the full StandingPermission inline)` } };
          // serialize redemptions: one session-key nonce at a time
          const run = this.queue.then(() => redeem({ publicClient: makeClients(this.url).publicClient, rpcUrl: this.url,
            keys: this.keys, kernel: this.kernel! },
            { permission: perm, amount: String(p.amount), payee: p.payee as Address, policy: p.policy, spentToday: p.spentToday }));
          this.queue = run.catch(() => {});
          return { id, result: await run };
        }
        default: return { id, error: { code: "UNKNOWN_METHOD", message: String(msg.method) } };
      }
    } catch (e) {
      // never echo anything that could contain key material
      return { id, error: { code: "INTERNAL", message: (e as Error).message.slice(0, 300) } };
    }
  }
}

function validPermission(x: any): x is StandingPermission {
  return !!x && typeof x === "object" && typeof x.id === "string" && typeof x.delegationJson === "string" && typeof x.token === "string"
    && typeof x.payee === "string" && typeof x.periodAmount === "string" && Number.isFinite(x.expiryTs) && typeof x.revoked === "boolean";
}

async function main() {
  // grants, redemptions and revokes go through the Smart Accounts Kit: no usage events to MetaMask (shared/src/doNotTrack.ts)
  optOutOfSdkAnalyticsNode();
  const d = new SessionDaemon();
  await d.start();
  console.error(`[session-daemon] listening on ${d.socketPath}`);
  const bye = async () => { await d.stop(); process.exit(0); };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void main().catch((e) => { console.error("[session-daemon] fatal:", e.message); process.exit(1); });
}

