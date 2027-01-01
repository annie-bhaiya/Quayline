// The orchestrator's side of the Tor egress router (packages/simulator/src/egress.ts, DECISIONS V-043): open a "payment window"
// (lease) before the payment steps that talk to the chain, close it after. Talks HTTP over the 0600 unix socket $QUAYLINE_EGRESS_SOCK,
// which scripts/dev-stack.ts creates. Without that socket (tests, a bare `main.ts`) there is no egress: Tor cannot be used.
import http from "node:http";
import type { EgressStatus } from "../../simulator/src/egress.ts";

export type { EgressStatus };
export interface TorEgressApi {
  /** Resolves once Tor is connected and verified; rejects (with a reason) when it cannot connect. */
  lease(what: string, ttlMs?: number): Promise<{ id: string; exitIp: string; connectMs: number | null; startedNow: boolean }>;
  release(id: string): Promise<void>;
  status(): Promise<EgressStatus>;
  /** Install the Tor binary if missing (pinned, checksummed download). Does not connect. */
  prepare(): Promise<{ binary: string; version: string }>;
  /** Keep Tor connected while the app runs (on) or disconnect it (off). Returns at once; Tor connects in the background. */
  keep(on: boolean): Promise<void>;
  /** V-045: GET a Blockscout API URL through Tor (never directly; rejects when Tor cannot connect). Optional: a fake without it = no Tor. */
  fetch?(url: string): Promise<{ status: number; body: string }>;
}

/** When Tor is connected (V-043): "app" (default) = from the app's start while "Use Tor for payments" is on, so a payment does not
 *  wait for Tor to connect; "payment" = only while a payment is prepared, then stopped after QUAYLINE_TOR_IDLE_S. Either way only the
 *  requests of a payment go through Tor. */
export function torConnectMode(env: Record<string, string | undefined> = process.env): "app" | "payment" {
  return env.QUAYLINE_TOR_CONNECT === "payment" ? "payment" : "app";
}

function call<T>(sock: string, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = http.request({ socketPath: sock, method, path, headers: data ? { "content-type": "application/json", "content-length": data.length } : {}, timeout: timeoutMs }, (res) => {
      let s = ""; res.setEncoding("utf8");
      res.on("data", (c: string) => (s += c));
      res.on("end", () => {
        let j: any; try { j = JSON.parse(s); } catch { return reject(new Error(`egress: bad answer (${res.statusCode})`)); }
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(j?.error ?? `egress: HTTP ${res.statusCode}`));
        resolve(j as T);
      });
    });
    r.on("timeout", () => r.destroy(new Error("egress: timeout")));
    r.on("error", (e) => reject(new Error(`the Tor egress is not reachable (${(e as Error).message})`)));
    r.end(data);
  });
}

export function torEgressClient(sock: string): TorEgressApi {
  // connecting Tor from cold can take a while (bootstrap limit 90 s + the IsTor check)
  const leaseTimeout = (Number(process.env.QUAYLINE_TOR_BOOTSTRAP_S ?? 90) + 45) * 1000;
  return {
    lease: (what, ttlMs) => call(sock, "POST", "/lease", { what, ttlMs }, leaseTimeout),
    release: async (id) => { await call(sock, "POST", "/release", { id }, 5_000); },
    status: () => call(sock, "GET", "/status", undefined, 5_000),
    prepare: () => call(sock, "POST", "/prepare", {}, 330_000),
    keep: async (on) => { await call(sock, "POST", "/keep", { on }, 5_000); },
    // a cold Tor connect + the lookup itself (Blockscout can take a minute for a large NFT list)
    fetch: (url) => call(sock, "POST", "/fetch", { url }, leaseTimeout + 60_000),
  };
}

export function torEgressFromEnv(env: Record<string, string | undefined> = process.env): TorEgressApi | undefined {
  return env.QUAYLINE_EGRESS_SOCK ? torEgressClient(env.QUAYLINE_EGRESS_SOCK) : undefined;
}
