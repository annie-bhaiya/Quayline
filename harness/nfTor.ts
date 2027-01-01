// TOR driver (V-043; harness/cases/NEW_FEATURES.md Part B 9 and Part C). The shipped stack (scripts/dev-stack.ts) puts the egress
// router between this machine and the public RPC: anvil's --fork-url is the egress, which sends a request through Tor while a payment
// window (lease) is open and directly otherwise. The harness reproduces that exactly:
//
//   simulator / chain reader -> RpcProxy -> anvil --fork-url=EGRESS (REAL packages/simulator/src/egress.ts)
//        EGRESS direct    -> https://localhost:<D>   (recording front, route "direct") -> the public Sepolia RPC
//        EGRESS via Tor   -> SOCKS5 (fake Tor) -> https://localhost:<T> (recording front, route "tor") -> the public Sepolia RPC
//
// Only Tor itself is a stand-in (an outside network): its SOCKS5 server really tunnels, and it can be up, slow (bootstrap takes
// `slowMs`) or down (it never connects). Each case with nf.tor gets a fresh Egress on the same port (fresh state and counts). The
// recording front is how the judge sees what left the machine and by which route.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { encodeAbiParameters, keccak256 } from "viem";
import { Egress } from "../packages/simulator/src/egress.ts";
import type { RunningTor } from "../packages/simulator/src/tor.ts";
import { chainConfig } from "../packages/simulator/src/paths.ts";
import { torEgressClient, type TorEgressApi } from "../packages/orchestrator/src/torEgress.ts";

export type TorMode = "up" | "slow" | "down";
export interface LeftRequest { route: "direct" | "tor"; body: string; at: number }

export class TorWorld {
  mode: TorMode = "up";
  slowMs = 4000;
  /** everything that reached the public RPC, with its route */
  left: LeftRequest[] = [];
  starts = 0;
  egress!: Egress;
  private egressPort = 0;
  private fronts: https.Server[] = [];
  private socks?: net.Server;
  private frontPort = { direct: 0, tor: 0 };
  private cert = "";
  private key = "";
  private n = 0;
  constructor(private dir: string, private upstream: string, private log: (l: string) => void = () => {}) {}

  /** The egress URL anvil forks from. */
  get url() { return this.egress.url; }

  static async start(root: string, log?: (l: string) => void): Promise<TorWorld> {
    const dir = mkdtempSync(join(root, "tor-"));
    const w = new TorWorld(dir, process.env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault, log);
    // a TLS certificate for "localhost": the egress refuses to send anything through Tor unless the upstream is https
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    w.cert = readFileSync(join(dir, "c.pem"), "utf8"); w.key = readFileSync(join(dir, "k.pem"), "utf8");
    for (const route of ["direct", "tor"] as const) w.frontPort[route] = await w.front(route);
    w.socks = net.createServer((c) => w.socksConn(c));
    await new Promise<void>((r) => w.socks!.listen(0, "127.0.0.1", r));
    await w.reset("up");
    return w;
  }

  /** A fresh Egress (same port, so anvil's fork URL stays valid) with Tor in `mode`; Tor is not running until a payment needs it. */
  async reset(mode: TorMode): Promise<void> {
    if (this.egress) await this.egress.close();
    this.mode = mode;
    const home = join(this.dir, `e${++this.n}`); mkdirSync(home, { recursive: true });
    this.egress = new Egress({ upstream: `https://localhost:${this.frontPort.direct}`, home, controlSock: join(home, "egress.sock"), ca: this.cert, port: this.egressPort, idleMs: 60_000, startTor: () => this.startTor(), log: this.log });
    await this.egress.start();
    this.egressPort = Number(new URL(this.egress.url).port);
  }
  /** The orchestrator's real client for the egress control socket. */
  client(): TorEgressApi { return torEgressClient(this.egress.sock); }

  async close(): Promise<void> {
    await this.egress?.close().catch(() => {});
    for (const f of this.fronts) { f.closeAllConnections?.(); f.close(); }
    this.socks?.close();
  }

  private async startTor(): Promise<RunningTor> {
    this.starts++;
    if (this.mode === "down") { await new Promise((r) => setTimeout(r, 200)); throw new Error("Tor did not connect within 90 s"); }
    const t0 = Date.now();
    if (this.mode === "slow") await new Promise((r) => setTimeout(r, this.slowMs));
    let stopped = false;
    return { proxy: { host: "127.0.0.1", port: (this.socks!.address() as net.AddressInfo).port }, exitIp: "203.0.113.7", bootstrapMs: Date.now() - t0,
      exited: () => stopped, stop: async () => { stopped = true; } };
  }

  /** SOCKS5, no auth, CONNECT only (what the egress sends). Every CONNECT is tunnelled to the "tor" front: the destination the egress
   *  asked for is always the upstream (localhost:<direct>), and the front forwards to the same public RPC. */
  private socksConn(c: net.Socket) {
    c.on("error", () => c.destroy());
    c.once("data", () => {
      c.write(Buffer.from([5, 0]));
      c.once("data", () => {
        const up = net.connect(this.frontPort.tor, "127.0.0.1", () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
        up.on("error", () => c.destroy()); c.on("close", () => up.destroy());
      });
    });
  }

  /** An https listener that records each JSON-RPC body (with its route) and forwards it to the public RPC. */
  private async front(route: "direct" | "tor"): Promise<number> {
    const srv = https.createServer({ key: this.key, cert: this.cert }, (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (d: Buffer) => parts.push(d));
      req.on("end", async () => {
        const body = Buffer.concat(parts).toString("utf8");
        this.left.push({ route, body, at: Date.now() });
        try {
          // up to 3 tries: a transient network error reaching the public RPC must not look like a routing result
          let r: Response | undefined, last: unknown;
          for (let i = 0; i < 3 && !r; i++) { try { r = await fetch(this.upstream, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(60_000) }); } catch (e) { last = e; await new Promise((x) => setTimeout(x, 500 * (i + 1))); } }
          if (!r) throw last;
          const text = await r.text();
          res.writeHead(r.status, { "content-type": "application/json" }); res.end(text);
        } catch (e) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "upstream unreachable: " + (e as Error).message + " / " + String((e as any).cause?.code ?? (e as any).cause?.message ?? "") } })); }
      });
    });
    this.fronts.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    return (srv.address() as net.AddressInfo).port;
  }
}

/** Sepolia USDC (FiatToken v2.2) keeps balances at mapping slot 9 (contracts/chain.json notes): anvil fetches a recipient's USDC
 *  balance as eth_getStorageAt(USDC, keccak(recipient . 9)), which names the slot, not the address. */
export const usdcBalanceSlot = (a: string) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a as `0x${string}`, 9n])).slice(2);
/** Requests that left directly and name one of `addrs` (a payment's recipient, typed or proposed), or its USDC balance slot: the leak
 *  Tor is there to prevent. */
export function directLeaks(left: LeftRequest[], since: number, addrs: string[]): LeftRequest[] {
  const plain = addrs.map((a) => a.toLowerCase().replace(/^0x/, "")).filter((a) => a.length === 40);
  const needles = [...plain, ...plain.map((a) => usdcBalanceSlot("0x" + a))];
  return left.filter((l) => l.at >= since && l.route === "direct" && needles.some((n) => l.body.toLowerCase().includes(n)));
}
