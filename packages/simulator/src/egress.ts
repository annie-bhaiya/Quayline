// Egress router (DECISIONS V-043): the one local door between this machine's chain traffic and the public Sepolia RPC.
//
//   anvil fork (--fork-url) ─┐
//   live-mode reads ─────────┼──► http://127.0.0.1:<port>  ──►  no payment open:  straight to the RPC (as before)
//                            │                              └─►  payment open:     through Tor (started for it), never direct
//   orchestrator ── unix socket $QUAYLINE_HOME/run/egress.sock: "a payment starts" (lease) / "it ended" (release) / status
//
// A lease is taken by the orchestrator's pipeline for the steps of a payment that talk to the chain (build, simulate, re-simulate at
// approve, the wait for the receipt), only when the user's "Use Tor for payments" setting is on. Taking it starts Tor and returns only
// once Tor is connected and check.torproject.org says IsTor, so a payment never begins on a path that is not Tor. While any lease is
// open every request goes through Tor; if Tor fails, the request fails with a JSON-RPC error (fail closed, no direct retry). When the
// last lease ends, Tor is stopped after an idle grace period (default 60 s), so the device is not connected to Tor between payments.
// Logged: route, JSON-RPC method names, status, milliseconds. Never params (they carry addresses).
import http from "node:http";
import https from "node:https";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { alHome } from "./paths.ts";
import { SocksHttpsAgent } from "./socks.ts";
import { ensureTorBinary, findTorBinary, startTorAuto, torVersion, type RunningTor, type TorTransport } from "./tor.ts";

export type TorState = "off" | "starting" | "on" | "stopping" | "error";
export interface EgressStatus {
  tor: TorState;
  exitIp: string | null;
  /** How the running (or last) Tor reached the network. */
  transport: TorTransport | null;
  /** Tor is kept connected while the app runs (true) or only during payments (false). */
  keep: boolean;
  /** ms Tor took to connect the last time it started. */
  lastConnectMs: number | null;
  openPayments: number;
  /** When Tor will be stopped (epoch ms), if no payment is open and it is still running. */
  stopsAt: number | null;
  binary: string | null;
  lastError: string | null;
  counts: { direct: number; tor: number; torFailed: number };
  upstreamHost: string;
  idleSeconds: number;
}
export interface EgressOptions {
  /** The public RPC (https). */
  upstream: string;
  /** Listen port on 127.0.0.1 (0 = any free port). */
  port?: number;
  /** Control socket path (default $QUAYLINE_HOME/run/egress.sock). */
  controlSock?: string;
  home?: string;
  /** Where the Tor binary ($torHome/bin/tor) and Tor's cache ($torHome/tor/data: consensus, guards) live. Default $QUAYLINE_TOR_HOME or
   *  `home`. Keeping it across starts makes Tor connect in seconds instead of a cold bootstrap. */
  torHome?: string;
  /** Stop Tor this long after the last payment ended (default $QUAYLINE_TOR_IDLE_S or 60 s). */
  idleMs?: number;
  /** A lease the orchestrator never released ends by itself after this long (default 10 min). */
  maxLeaseMs?: number;
  /** Injected for tests; default: ensureTorBinary + startTor in $QUAYLINE_HOME/tor/data. */
  startTor?: (log: (l: string) => void) => Promise<RunningTor>;
  /** TLS CA for the upstream (tests only). */
  ca?: string | Buffer;
  /** V-045: hosts a read-only GET may reach through Tor (`fetchViaTor`, control `POST /fetch`). Default: the Blockscout Sepolia API. */
  fetchHosts?: string[];
  log?: (l: string) => void;
}

const MAX_BODY = 8 * 1024 * 1024;
/** V-045: a history lookup through Tor (Blockscout) answers at most this much. */
export const FETCH_MAX_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;

export class Egress {
  url = "";
  readonly sock: string;
  private server?: http.Server;
  private control?: http.Server;
  private tor?: RunningTor;
  private starting?: Promise<RunningTor>;
  private state: TorState = "off";
  private agent?: SocksHttpsAgent;
  private directAgent: http.Agent;
  private leases = new Map<string, { until: number; what: string }>();
  private idleTimer?: NodeJS.Timeout;
  private sweepTimer?: NodeJS.Timeout;
  private stopsAt: number | null = null;
  private lastError: string | null = null;
  private lastConnectMs: number | null = null;
  private lastTransport: TorTransport | null = null;
  private binary: string | null = null;
  private counts = { direct: 0, tor: 0, torFailed: 0 };
  /** Tunnels in a row that Tor could not open. A Tor that bootstrapped but carries nothing (seen on filtering networks) is restarted. */
  private tunnelFails = 0;
  private lastRestart = 0;
  /** Keep Tor connected while the app runs (QUAYLINE_TOR_CONNECT=app, the default): no idle stop, reconnect if it drops. Routing is
   *  unchanged: only requests inside a payment window go through Tor. */
  private keep = false;
  private retryTimer?: NodeJS.Timeout;
  /** V-045: history lookups (GET through Tor) in flight. They keep Tor up like a payment but do NOT route the RPC through Tor. */
  private fetching = 0;
  private historyAgent?: SocksHttpsAgent;
  private readonly up: URL;
  private readonly idleMs: number;
  private readonly maxLeaseMs: number;
  private readonly home: string;
  private readonly torHome: string;
  private readonly log: (l: string) => void;
  /** Direct requests are only counted, not logged (anvil makes hundreds at start), unless $QUAYLINE_EGRESS_LOG=all. */
  private readonly logDirect = process.env.QUAYLINE_EGRESS_LOG === "all";

  constructor(private o: EgressOptions) {
    this.up = new URL(o.upstream);
    if (this.up.protocol !== "https:" && this.up.protocol !== "http:") throw new Error(`egress upstream must be http(s): ${o.upstream}`);
    this.home = o.home ?? alHome();
    this.torHome = o.torHome ?? process.env.QUAYLINE_TOR_HOME ?? this.home;
    this.sock = o.controlSock ?? join(this.home, "run", "egress.sock");
    this.idleMs = o.idleMs ?? Number(process.env.QUAYLINE_TOR_IDLE_S ?? 60) * 1000;
    this.maxLeaseMs = o.maxLeaseMs ?? 10 * 60_000;
    this.log = o.log ?? (() => {});
    this.directAgent = this.up.protocol === "https:" ? new https.Agent({ keepAlive: true, ca: o.ca }) : new http.Agent({ keepAlive: true });
  }

  async start(): Promise<void> {
    this.binary = await findTorBinary(this.torHome).catch(() => null);
    this.server = http.createServer((req, res) => void this.forward(req, res));
    this.server.keepAliveTimeout = 30_000;
    await new Promise<void>((r, j) => { this.server!.once("error", j); this.server!.listen(this.o.port ?? 0, "127.0.0.1", () => r()); });
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    mkdirSync(dirname(this.sock), { recursive: true, mode: 0o700 });
    if (existsSync(this.sock)) rmSync(this.sock, { force: true });
    this.control = http.createServer((req, res) => void this.controlReq(req, res));
    await new Promise<void>((r, j) => { this.control!.once("error", j); this.control!.listen(this.sock, () => r()); });
    chmodSync(this.sock, 0o600);
    this.sweepTimer = setInterval(() => this.sweep(), 5_000); this.sweepTimer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.sweepTimer); clearTimeout(this.idleTimer); clearTimeout(this.retryTimer);
    this.keep = false;
    this.leases.clear();
    await this.stopTor("stack stopped");
    this.directAgent.destroy();
    // close() alone waits for every open connection: anvil keeps a kept-alive (or still busy) connection to the egress, so also drop them
    await Promise.all([this.server, this.control].map((s) => new Promise<void>((r) => { if (!s) return r(); s.close(() => r()); s.closeAllConnections(); })));
    rmSync(this.sock, { force: true });
  }

  status(): EgressStatus {
    this.sweep();
    return { tor: this.state, exitIp: this.state === "on" ? this.tor?.exitIp ?? null : null, transport: this.lastTransport, keep: this.keep, lastConnectMs: this.lastConnectMs, openPayments: this.leases.size,
      stopsAt: this.state === "on" && !this.leases.size ? this.stopsAt : null, binary: this.binary, lastError: this.lastError, counts: { ...this.counts },
      upstreamHost: this.up.host, idleSeconds: Math.round(this.idleMs / 1000) };
  }

  /** A payment starts: Tor is connected (started now if needed) and verified before this resolves. */
  async lease(what: string, ttlMs = this.maxLeaseMs): Promise<{ id: string; exitIp: string; connectMs: number | null; startedNow: boolean }> {
    const id = randomBytes(8).toString("hex");
    this.leases.set(id, { until: Date.now() + Math.min(ttlMs, this.maxLeaseMs), what });
    clearTimeout(this.idleTimer); this.stopsAt = null;
    const startedNow = !this.tor || this.tor.exited();
    try {
      const t = await this.ensureTor();
      return { id, exitIp: t.exitIp, connectMs: startedNow ? t.bootstrapMs : null, startedNow };
    } catch (e) { this.leases.delete(id); this.maybeIdle(); throw e; }
  }

  /** The payment step ended. Tor stays up for the idle grace period, then stops if no other payment started. */
  release(id: string): void {
    if (this.leases.delete(id)) this.maybeIdle();
  }

  /** on: connect Tor now (in the background) and keep it connected until turned off; it is reconnected if it drops or fails, every
   *  minute until it works. off: disconnect it once no payment is open. Returns at once; status() shows the progress. */
  setKeep(on: boolean): void {
    this.keep = on;
    clearTimeout(this.retryTimer);
    if (on) {
      clearTimeout(this.idleTimer); this.stopsAt = null;
      this.ensureTor().catch(() => this.retryKeep());
    } else if (!this.leases.size) void this.stopTor("Tor turned off in Settings");
    else this.maybeIdle();
  }
  private retryKeep(): void {
    clearTimeout(this.retryTimer);
    if (!this.keep) return;
    this.retryTimer = setTimeout(() => { if (this.keep && !this.tor && !this.starting) this.ensureTor().catch(() => this.retryKeep()); }, 60_000);
    this.retryTimer.unref();
  }

  /** Make sure a Tor binary is installed (downloads the pinned, checksummed bundle if needed). Does not start Tor. */
  async prepare(): Promise<{ binary: string; version: string }> {
    const bin = await ensureTorBinary(this.torHome, (l) => this.log(`[tor] ${l}`));
    this.binary = bin;
    return { binary: bin, version: await torVersion(bin) };
  }

  /** True when Tor has never downloaded its relay list on this machine (no cached consensus in its data directory). */
  torCacheCold(): boolean {
    const d = join(this.torHome, "tor", "data");
    return !existsSync(join(d, "cached-microdesc-consensus")) && !existsSync(join(d, "cached-consensus"));
  }

  /** First start on a machine only: connect Tor once to download its relay list (this can take minutes on a slow or filtering
   *  network), keep it in the data directory, then disconnect after the idle grace like after a payment. Every later payment then
   *  connects in seconds. Returns false (and does nothing) when the cache is already warm. */
  async warmUp(limitMs = 600_000): Promise<boolean> {
    if (!this.torCacheCold() || this.tor || this.starting) return false;
    this.log("[tor] first start on this machine: connecting once to download Tor's relay list (kept for later payments), then disconnecting");
    await this.ensureTor(limitMs);
    return true;
  }

  // ------------------------------------------------------------------ Tor lifecycle
  private ensureTor(bootstrapMs?: number): Promise<RunningTor> {
    if (this.tor && !this.tor.exited() && this.state === "on") return Promise.resolve(this.tor);
    if (this.starting) return this.starting;
    this.state = "starting";
    this.log(this.keep ? "[tor] starting Tor (kept connected while the app runs; only payments go through it) ..." : "[tor] starting Tor for a payment ...");
    const begin = this.o.startTor ?? (async (log: (l: string) => void) => {
      const bin = await ensureTorBinary(this.torHome, log);
      this.binary = bin;
      return startTorAuto({ bin, dataDir: join(this.torHome, "tor", "data"), log, ...(bootstrapMs ? { bootstrapMs } : {}) });
    });
    const p = begin((l) => this.log(`[tor] ${l}`)).then((t) => {
      this.historyAgent?.destroy(); this.historyAgent = undefined;   // V-045: a new Tor = a new SOCKS port
      this.tor = t; this.state = "on"; this.lastError = null; this.lastConnectMs = t.bootstrapMs; this.lastTransport = t.transport ?? "direct";
      this.agent = new SocksHttpsAgent(t.proxy, { ca: this.o.ca });
      this.log(`[tor] connected in ${(t.bootstrapMs / 1000).toFixed(1)} s${t.transport === "snowflake" ? " via the Snowflake bridge" : ""}; exit ${t.exitIp} (checked: IsTor true)`);
      if (!this.leases.size) this.maybeIdle();
      return t;
    }, (e: Error) => {
      this.state = "error"; this.lastError = e.message; this.tor = undefined;
      this.log(`[tor] could not connect: ${e.message}`);
      throw e;
    }).finally(() => { this.starting = undefined; });
    this.starting = p;
    return p;
  }

  /** Two tunnels in a row failed: stop this Tor so the next request starts a fresh one (new guard circuits). At most once a minute.
   *  Requests meanwhile still fail closed; nothing goes direct. */
  private healTor(): void {
    if (++this.tunnelFails < 2 || !this.tor || this.starting || Date.now() - this.lastRestart < 60_000) return;
    this.lastRestart = Date.now(); this.tunnelFails = 0;
    void this.stopTor("its circuits carried no traffic; starting a fresh one").then(() => { if (this.leases.size || this.keep) return this.ensureTor().catch(() => this.retryKeep()); });
  }

  private maybeIdle(): void {
    this.sweep();
    if (this.keep || this.leases.size || this.fetching || !this.tor || this.state !== "on") return;
    clearTimeout(this.idleTimer);
    this.stopsAt = Date.now() + this.idleMs;
    this.idleTimer = setTimeout(() => { if (!this.leases.size) void this.stopTor(`no payment for ${Math.round(this.idleMs / 1000)} s`); }, this.idleMs);
    this.idleTimer.unref();
  }

  private async stopTor(why: string): Promise<void> {
    const t = this.tor;
    this.stopsAt = null;
    if (!t) { if (this.state !== "error") this.state = "off"; return; }
    this.state = "stopping";
    this.agent?.destroy(); this.agent = undefined;
    this.historyAgent?.destroy(); this.historyAgent = undefined;
    this.tor = undefined;
    await t.stop();
    this.state = "off";
    this.log(`[tor] stopped (${why})`);
  }

  private sweep(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, l] of this.leases) if (l.until <= now) { this.leases.delete(id); changed = true; this.log(`[tor] payment step "${l.what}" did not end in time; released`); }
    if (changed) this.maybeIdle();
    // kept connected but the Tor process went away: reconnect in the background (a payment meanwhile waits for it, never goes direct)
    if (this.keep && this.tor?.exited() && !this.starting) {
      this.log("[tor] Tor exited; reconnecting");
      this.agent?.destroy(); this.agent = undefined; this.historyAgent?.destroy(); this.historyAgent = undefined; this.tor = undefined; this.state = "off";
      this.ensureTor().catch(() => this.retryKeep());
    }
  }

  // ------------------------------------------------------------------ JSON-RPC forwarding
  private async forward(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const t0 = Date.now();
    let methods = "?";
    const reply = (status: number, body: string) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); };
    try {
      if (req.method !== "POST") return reply(405, JSON.stringify({ error: "POST JSON-RPC only" }));
      const body = await readBody(req);
      methods = methodNames(body);
      this.sweep();
      const viaTor = this.leases.size > 0;
      if (!viaTor) {
        const r = await this.send(body, this.directAgent);
        this.counts.direct++;
        if (this.logDirect) this.log(`[egress] direct ${methods} ${r.status} ${Date.now() - t0} ms`);
        return reply(r.status, r.body);
      }
      // a payment is open: Tor or nothing
      try {
        if (this.up.protocol !== "https:") throw new Error("upstream is not https; refusing to send it through Tor in clear");
        await this.ensureTor();
        const r = await this.send(body, this.agent!);
        this.counts.tor++; this.tunnelFails = 0;
        this.log(`[egress] tor ${methods} ${r.status} ${Date.now() - t0} ms`);
        return reply(r.status, r.body);
      } catch (e) {
        this.counts.torFailed++;
        if (/^socks: /.test((e as Error).message)) this.healTor();
        this.log(`[egress] tor ${methods} FAILED ${Date.now() - t0} ms: ${(e as Error).message}`);
        return reply(502, JSON.stringify({ jsonrpc: "2.0", id: firstId(body), error: { code: -32603, message: `tor egress failed, request not sent directly: ${(e as Error).message}` } }));
      }
    } catch (e) { return reply(400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: (e as Error).message } })); }
  }

  private send(body: Buffer, agent: http.Agent, attempt = 0): Promise<{ status: number; body: string }> {
    const lib = this.up.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const r = lib.request({
        host: this.up.hostname, port: this.up.port || (this.up.protocol === "https:" ? 443 : 80), path: `${this.up.pathname}${this.up.search}`, method: "POST", agent,
        servername: this.up.hostname,
        // fixed headers: nothing from the caller (anvil's or viem's user agent) is passed on
        headers: { "content-type": "application/json", accept: "application/json", "accept-encoding": "identity", "user-agent": "Mozilla/5.0", "content-length": body.length },
        timeout: 60_000,
      }, (resp) => {
        const parts: Buffer[] = [];
        resp.on("data", (d: Buffer) => parts.push(d));
        resp.on("end", () => resolve({ status: resp.statusCode ?? 502, body: Buffer.concat(parts).toString("utf8") }));
        resp.on("error", reject);
      });
      r.on("timeout", () => r.destroy(new Error("upstream timeout")));
      r.on("error", (e: NodeJS.ErrnoException) => {
        // a kept-alive tunnel the server closed: one retry on a fresh one (still through the same agent, i.e. still Tor)
        // (and one retry when Tor could not open a tunnel on one circuit: the next try gets another; never a direct path)
        if (attempt < 1 && (e.code === "ECONNRESET" || e.code === "EPIPE" || /socket hang up|^socks: /.test(e.message))) return resolve(this.send(body, agent, attempt + 1));
        reject(e);
      });
      r.end(body);
    });
  }

  // ------------------------------------------------------------------ V-045: read-only GET through Tor (wallet history lookups)
  /** GET an allowed https URL (the Blockscout API) through Tor, never directly. Tor is started if needed; the RPC routing is unchanged
   *  (no lease). Its own SOCKS username puts it on a different Tor circuit from payment traffic, so the two exits differ. Fixed
   *  headers, no redirects, at most FETCH_MAX_BYTES. Logged without the path (it holds the wallet address). */
  async fetchViaTor(url: string): Promise<{ status: number; body: string }> {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error("not a URL"); }
    const hosts = this.o.fetchHosts ?? ["eth-sepolia.blockscout.com"];
    if (u.protocol !== "https:" || u.username || u.password || !hosts.includes(u.hostname) || !u.pathname.startsWith("/api/v2/")) throw new Error("this URL may not be fetched through the egress");
    const t0 = Date.now();
    this.fetching++;
    clearTimeout(this.idleTimer); this.stopsAt = null;
    try {
      const t = await this.ensureTor();
      this.historyAgent ??= new SocksHttpsAgent({ ...t.proxy, user: "quayline-history" }, { ca: this.o.ca });
      const agent = this.historyAgent;
      const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = https.request({
          host: u.hostname, port: u.port || 443, path: `${u.pathname}${u.search}`, method: "GET", agent, servername: u.hostname,
          headers: { accept: "application/json", "accept-encoding": "identity", "user-agent": "Mozilla/5.0" }, timeout: FETCH_TIMEOUT_MS,
        }, (resp) => {
          const parts: Buffer[] = []; let n = 0;
          resp.on("data", (d: Buffer) => { n += d.length; if (n > FETCH_MAX_BYTES) { resp.destroy(); reject(new Error("response too large")); } else parts.push(d); });
          resp.on("end", () => resolve({ status: resp.statusCode ?? 502, body: Buffer.concat(parts).toString("utf8") }));
          resp.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", reject);
        req.end();
      });
      this.counts.tor++;
      this.log(`[egress] tor history lookup ${r.status} ${Date.now() - t0} ms`);
      return r;
    } catch (e) {
      this.counts.torFailed++;
      this.log(`[egress] tor history lookup FAILED ${Date.now() - t0} ms: ${(e as Error).message}`);
      throw new Error(`tor lookup failed, not sent directly: ${(e as Error).message}`);
    } finally { this.fetching--; this.maybeIdle(); }
  }

  // ------------------------------------------------------------------ control socket (orchestrator only: 0600 in $QUAYLINE_HOME/run)
  private async controlReq(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const J = (s: number, o: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    try {
      if (req.method === "GET" && req.url === "/status") return J(200, this.status());
      const b = req.method === "POST" ? JSON.parse((await readBody(req)).toString("utf8") || "{}") : {};
      if (req.method === "POST" && req.url === "/lease") {
        try { return J(200, await this.lease(String(b.what ?? "payment").slice(0, 40), Number(b.ttlMs) || undefined)); }
        catch (e) { return J(503, { error: (e as Error).message }); }
      }
      if (req.method === "POST" && req.url === "/fetch") {
        try { return J(200, await this.fetchViaTor(String(b.url ?? ""))); } catch (e) { return J(503, { error: (e as Error).message }); }
      }
      if (req.method === "POST" && req.url === "/release") { this.release(String(b.id ?? "")); return J(200, { ok: true }); }
      if (req.method === "POST" && req.url === "/keep") { this.setKeep(b.on === true); return J(200, { ok: true, keep: this.keep }); }
      if (req.method === "POST" && req.url === "/prepare") {
        try { return J(200, await this.prepare()); } catch (e) { return J(503, { error: (e as Error).message }); }
      }
      return J(404, { error: "not found" });
    } catch (e) { return J(400, { error: (e as Error).message }); }
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []; let n = 0;
    req.on("data", (d: Buffer) => { n += d.length; if (n > MAX_BODY) { req.destroy(); reject(new Error("request too large")); } else parts.push(d); });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

function methodNames(body: Buffer): string {
  try {
    const j = JSON.parse(body.toString("utf8"));
    const arr = Array.isArray(j) ? j : [j];
    const names = arr.map((x) => (typeof x?.method === "string" && /^[a-zA-Z0-9_]{1,64}$/.test(x.method) ? x.method : "?"));
    return names.length > 3 ? `${names.slice(0, 3).join(",")},+${names.length - 3}` : names.join(",");
  } catch { return "?"; }
}
function firstId(body: Buffer): unknown {
  try { const j = JSON.parse(body.toString("utf8")); return Array.isArray(j) ? j[0]?.id ?? null : j?.id ?? null; } catch { return null; }
}

/** Start an egress router (scripts/dev-stack.ts does this before anvil). */
export async function startEgress(o: EgressOptions): Promise<Egress> {
  const e = new Egress(o);
  await e.start();
  return e;
}
