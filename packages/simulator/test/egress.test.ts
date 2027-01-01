// V-043 egress router: direct when no payment is open; through the SOCKS proxy (hostname CONNECT, kept-alive tunnel) while one is;
// fail closed when the proxy dies; Tor stopped after the idle grace; a lease that is never released ends by itself; the control socket.
// A local TLS "RPC" for localhost and a mock SOCKS5 proxy stand in for the public RPC and Tor (real Tor: scripts/tor-check.ts).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Egress } from "../src/egress.ts";
import type { RunningTor } from "../src/tor.ts";

const dir = mkdtempSync(join(tmpdir(), "alegress-"));
let cert = ""; let rpcPort = 0; let rpcHits = 0;
let rpc: https.Server;
beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  rpc = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      rpcHits++;
      const j = JSON.parse(b);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: j.method === "eth_chainId" ? "0xaa36a7" : `ua=${req.headers["user-agent"]}` }));
    });
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  rpcPort = (rpc.address() as net.AddressInfo).port;
});
afterAll(() => { rpc.close(); });

/** Mock SOCKS5: records each CONNECT (host, port), then tunnels to the local RPC. */
async function mockSocks() {
  const connects: string[] = [];
  const srv = net.createServer((c) => {
    c.once("data", () => {
      c.write(Buffer.from([5, 0]));
      c.once("data", (d: Buffer) => {
        connects.push(`${d[3] === 3 ? "name" : "ip"}:${d.subarray(5, 5 + d[4]!).toString()}:${d.readUInt16BE(5 + d[4]!)}`);
        const up = net.connect(rpcPort, "127.0.0.1", () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
        up.on("error", () => c.destroy()); c.on("error", () => up.destroy());
      });
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, connects, port: (srv.address() as net.AddressInfo).port };
}

function fakeTor(port: number, counter: { starts: number; stops: number }, fail?: string) {
  return async (): Promise<RunningTor> => {
    if (fail) throw new Error(fail);
    counter.starts++;
    let stopped = false;
    return { proxy: { host: "127.0.0.1", port }, exitIp: "203.0.113.7", bootstrapMs: 12, exited: () => stopped, stop: async () => { stopped = true; counter.stops++; } };
  };
}

const call = async (url: string, method = "eth_blockNumber") =>
  (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "anvil/1.9.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }) })).json()) as any;

describe("egress router (V-043)", () => {
  it("no payment open: straight to the RPC; payment open: only through the SOCKS proxy, by hostname, one kept-alive tunnel", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "a.sock"), startTor: fakeTor(s.port, n), ca: cert, idleMs: 60_000 });
    await e.start();
    try {
      const before = rpcHits;
      expect((await call(e.url, "eth_chainId")).result).toBe("0xaa36a7");
      expect(s.connects).toEqual([]);
      expect(rpcHits).toBe(before + 1);
      expect(e.status()).toMatchObject({ tor: "off", counts: { direct: 1, tor: 0 } });

      const l = await e.lease("transfer");
      expect(l).toMatchObject({ exitIp: "203.0.113.7", startedNow: true, connectMs: 12 });
      for (let i = 0; i < 4; i++) expect((await call(e.url)).result).toBe("ua=Mozilla/5.0");   // the caller's user agent is not passed on
      expect(s.connects).toEqual([`name:localhost:${rpcPort}`]);                                // hostname, not a resolved IP; reused
      expect(e.status()).toMatchObject({ tor: "on", exitIp: "203.0.113.7", openPayments: 1, counts: { direct: 1, tor: 4 } });
      e.release(l.id);
      expect((await call(e.url)).result).toBeDefined();
      expect(e.status().counts).toMatchObject({ direct: 2, tor: 4 });   // window closed: direct again (Tor still up for the grace period)
    } finally { await e.close(); s.srv.close(); }
    expect(n).toEqual({ starts: 1, stops: 1 });
  });

  it("fail closed: the proxy dies while a payment is open -> JSON-RPC error, nothing reaches the RPC directly", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "b.sock"), startTor: fakeTor(s.port, n), ca: cert });
    await e.start();
    try {
      await e.lease("transfer");
      expect((await call(e.url)).result).toBeDefined();
      s.srv.close();                                    // the SOCKS port goes away (Tor died)
      (e as any).agent.destroy();                       // drop the kept-alive tunnel; the next request must open a new one
      const before = rpcHits;
      const j = await call(e.url);
      expect(j.error).toMatchObject({ code: -32603 });
      expect(j.error.message).toMatch(/^tor egress failed, request not sent directly/);
      expect(rpcHits).toBe(before);
      expect(e.status().counts.torFailed).toBe(1);
    } finally { await e.close(); }
  });

  it("Tor cannot start: the lease is refused (the payment never starts) and requests outside a payment still go direct", async () => {
    const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "c.sock"), startTor: fakeTor(1, n, "Tor did not connect within 90 s"), ca: cert });
    await e.start();
    try {
      await expect(e.lease("transfer")).rejects.toThrow(/did not connect/);
      expect(e.status()).toMatchObject({ tor: "error", openPayments: 0, lastError: "Tor did not connect within 90 s" });
      expect((await call(e.url, "eth_chainId")).result).toBe("0xaa36a7");
    } finally { await e.close(); }
  });

  it("idle: Tor stops after the grace period once no payment is open, and a new payment starts it again", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "d.sock"), startTor: fakeTor(s.port, n), ca: cert, idleMs: 300 });
    await e.start();
    try {
      const l = await e.lease("transfer"); e.release(l.id);
      expect(e.status().stopsAt).toBeGreaterThan(Date.now());
      const l2 = await e.lease("approve");                         // a second step inside the grace period reuses the running Tor
      expect(l2.startedNow).toBe(false); e.release(l2.id);
      await new Promise((r) => setTimeout(r, 600));
      expect(e.status().tor).toBe("off");
      expect(n).toEqual({ starts: 1, stops: 1 });
      const l3 = await e.lease("receipt");
      expect(l3.startedNow).toBe(true);
      expect(n.starts).toBe(2);
      e.release(l3.id);
    } finally { await e.close(); s.srv.close(); }
  });

  it("a payment step that is never released ends by itself (max lease), so Tor cannot stay on forever", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "e.sock"), startTor: fakeTor(s.port, n), ca: cert, idleMs: 100, maxLeaseMs: 200 });
    await e.start();
    try {
      await e.lease("transfer");
      await new Promise((r) => setTimeout(r, 300));
      expect(e.status().openPayments).toBe(0);
      await new Promise((r) => setTimeout(r, 200));
      expect(e.status().tor).toBe("off");
    } finally { await e.close(); s.srv.close(); }
  });

  it("a Tor that connected but opens no tunnels is restarted after two failures (requests still fail closed meanwhile)", async () => {
    // SOCKS that accepts the handshake but answers every CONNECT with "TTL expired" (what Tor says when no circuit works)
    const dead = net.createServer((c) => { c.once("data", () => { c.write(Buffer.from([5, 0])); c.once("data", () => c.end(Buffer.from([5, 6, 0, 1, 0, 0, 0, 0, 0, 0]))); }); c.on("error", () => {}); });
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const n = { starts: 0, stops: 0 };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "g.sock"), startTor: fakeTor((dead.address() as net.AddressInfo).port, n), ca: cert });
    await e.start();
    try {
      await e.lease("transfer");
      const before = rpcHits;
      for (let i = 0; i < 2; i++) expect((await call(e.url)).error.message).toMatch(/not sent directly.*CONNECT failed \(reply code 6\)/);
      expect(rpcHits).toBe(before);
      await new Promise((r) => setTimeout(r, 100));
      expect(n).toEqual({ starts: 2, stops: 1 });      // stopped and started fresh, still inside the payment window
    } finally { await e.close(); dead.close(); }
  });

  it("kept connected (QUAYLINE_TOR_CONNECT=app): Tor starts with no payment, other requests stay direct, no idle stop, reconnects if Tor dies", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    let dieNow: (() => void) | undefined;
    const start = async (): Promise<RunningTor> => {
      n.starts++; let stopped = false; dieNow = () => { stopped = true; };
      return { proxy: { host: "127.0.0.1", port: s.port }, exitIp: "203.0.113.7", bootstrapMs: 12, exited: () => stopped, stop: async () => { stopped = true; n.stops++; } };
    };
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: join(dir, "h.sock"), startTor: start, ca: cert, idleMs: 100 });
    await e.start();
    try {
      e.setKeep(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(e.status()).toMatchObject({ tor: "on", keep: true, openPayments: 0 });
      expect((await call(e.url)).result).toBeDefined();
      expect(s.connects).toEqual([]);                              // no payment open: still direct
      const l = await e.lease("transfer");
      expect(l.startedNow).toBe(false);                             // the payment did not wait for Tor
      expect((await call(e.url)).result).toBeDefined();
      expect(s.connects.length).toBe(1);                            // the payment's request went through Tor
      e.release(l.id);
      await new Promise((r) => setTimeout(r, 300));
      expect(e.status().tor).toBe("on");                            // no idle stop while kept
      dieNow!();                                                    // the Tor process goes away
      (e as any).sweep();
      await new Promise((r) => setTimeout(r, 50));
      expect(n.starts).toBe(2);
      expect(e.status().tor).toBe("on");
      e.setKeep(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(e.status()).toMatchObject({ tor: "off", keep: false });
    } finally { await e.close(); s.srv.close(); }
  });

  it("control socket: 0600, lease / status / release over HTTP", async () => {
    const s = await mockSocks(); const n = { starts: 0, stops: 0 };
    const sock = join(dir, "f.sock");
    const e = new Egress({ upstream: `https://localhost:${rpcPort}`, home: dir, controlSock: sock, startTor: fakeTor(s.port, n), ca: cert });
    await e.start();
    const ctl = (method: string, path: string, body?: unknown) => new Promise<any>((res, rej) => {
      const d = body ? JSON.stringify(body) : undefined;
      const r = http.request({ socketPath: sock, method, path, headers: d ? { "content-type": "application/json" } : {} }, (x) => { let b = ""; x.on("data", (c) => (b += c)); x.on("end", () => res({ status: x.statusCode, body: JSON.parse(b) })); });
      r.on("error", rej); r.end(d);
    });
    try {
      expect(statSync(sock).mode & 0o777).toBe(0o600);
      const l = await ctl("POST", "/lease", { what: "transfer" });
      expect(l.status).toBe(200);
      expect((await ctl("GET", "/status")).body).toMatchObject({ tor: "on", openPayments: 1 });
      expect((await ctl("POST", "/release", { id: l.body.id })).status).toBe(200);
      expect((await ctl("GET", "/status")).body.openPayments).toBe(0);
    } finally { await e.close(); s.srv.close(); }
  });
});
