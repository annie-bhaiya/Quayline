// V-045: history lookups through the Tor egress. A GET to an allowed host goes only through the SOCKS proxy (by hostname, with its own
// SOCKS username so Tor puts it on another circuit than payments), never directly; it opens no payment window (the RPC stays direct);
// a host that is not allowed, or Tor that cannot start, is refused and nothing reaches the server. Mock SOCKS + a local TLS server.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Egress } from "../src/egress.ts";
import type { RunningTor } from "../src/tor.ts";

const dir = mkdtempSync(join(tmpdir(), "alegressf-"));
let cert = ""; let port = 0; const hits: string[] = [];
let srv: https.Server;
beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  cert = readFileSync(join(dir, "c.pem"), "utf8");
  srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert }, (req, res) => {
    hits.push(`${req.method} ${req.url} ua=${req.headers["user-agent"]}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }))); return; }
    res.end(JSON.stringify({ items: [], next_page_params: null }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  port = (srv.address() as net.AddressInfo).port;
});
afterAll(() => { srv.close(); });

/** Mock SOCKS5 that accepts no-auth and username/password auth and records the username and CONNECT target. */
async function socks() {
  const log: { user: string | null; target: string }[] = [];
  const s = net.createServer((c) => {
    let user: string | null = null;
    c.once("data", (hello: Buffer) => {
      const methods = [...hello.subarray(2, 2 + hello[1]!)];
      const connect = () => c.once("data", (d: Buffer) => {
        log.push({ user, target: `${d.subarray(5, 5 + d[4]!).toString()}:${d.readUInt16BE(5 + d[4]!)}` });
        const up = net.connect(port, "127.0.0.1", () => { c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.pipe(up); up.pipe(c); });
        up.on("error", () => c.destroy()); c.on("error", () => up.destroy());
      });
      if (methods.includes(2)) {
        c.write(Buffer.from([5, 2]));
        c.once("data", (a: Buffer) => { user = a.subarray(2, 2 + a[1]!).toString(); c.write(Buffer.from([1, 0])); connect(); });
      } else { c.write(Buffer.from([5, 0])); connect(); }
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { s, log, port: (s.address() as net.AddressInfo).port };
}
const fakeTor = (p: number, fail?: string) => async (): Promise<RunningTor> => {
  if (fail) throw new Error(fail);
  let stopped = false;
  return { proxy: { host: "127.0.0.1", port: p }, exitIp: "203.0.113.9", bootstrapMs: 5, exited: () => stopped, stop: async () => { stopped = true; } };
};
const ctl = (sock: string, path: string, body: unknown) => new Promise<{ status: number; json: any }>((resolve, reject) => {
  const data = Buffer.from(JSON.stringify(body));
  const r = http.request({ socketPath: sock, method: "POST", path, headers: { "content-type": "application/json", "content-length": data.length } }, (res) => {
    let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(s) }));
  });
  r.on("error", reject); r.end(data);
});

describe("egress: history lookups through Tor (V-045)", () => {
  it("goes only through SOCKS, by hostname, with its own SOCKS user; opens no payment window, so the RPC stays direct", async () => {
    const m = await socks();
    const e = new Egress({ upstream: `https://localhost:${port}`, home: dir, controlSock: join(dir, "f1.sock"), startTor: fakeTor(m.port), ca: cert, fetchHosts: ["localhost"], idleMs: 60_000 });
    await e.start();
    try {
      const r = await e.fetchViaTor(`https://localhost:${port}/api/v2/addresses/0x00000000000000000000000000000000000000aa/transactions`);
      expect(r).toEqual({ status: 200, body: JSON.stringify({ items: [], next_page_params: null }) });
      expect(m.log).toEqual([{ user: "quayline-history", target: `localhost:${port}` }]);
      expect(hits.at(-1)).toMatch(/^GET \/api\/v2\/addresses\/.+ ua=Mozilla\/5\.0$/);
      expect(e.status()).toMatchObject({ tor: "on", openPayments: 0 });
      // a JSON-RPC request now goes direct: no lease was taken
      await fetch(e.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      expect(m.log).toHaveLength(1);
      expect(e.status().counts.direct).toBe(1);
      // the control socket route the orchestrator uses
      const c = await ctl(join(dir, "f1.sock"), "/fetch", { url: `https://localhost:${port}/api/v2/addresses/0x00000000000000000000000000000000000000aa/nft` });
      expect(c.status).toBe(200); expect(c.json.status).toBe(200);
    } finally { await e.close(); m.s.close(); }
  });
  it("refuses a host or path that is not allowed, before anything is sent", async () => {
    const m = await socks();
    const e = new Egress({ upstream: `https://localhost:${port}`, home: dir, controlSock: join(dir, "f2.sock"), startTor: fakeTor(m.port), ca: cert, idleMs: 60_000 });
    await e.start();
    const before = hits.length;
    try {
      await expect(e.fetchViaTor(`https://localhost:${port}/api/v2/x`)).rejects.toThrow(/may not be fetched/);   // default list: Blockscout only
      await expect(e.fetchViaTor("http://eth-sepolia.blockscout.com/api/v2/x")).rejects.toThrow(/may not be fetched/);
      await expect(e.fetchViaTor("https://eth-sepolia.blockscout.com/other")).rejects.toThrow(/may not be fetched/);
      expect(m.log).toEqual([]); expect(hits.length).toBe(before);
    } finally { await e.close(); m.s.close(); }
  });
  it("Tor that cannot start: refused (control answers 503), never sent directly", async () => {
    const e = new Egress({ upstream: `https://localhost:${port}`, home: dir, controlSock: join(dir, "f3.sock"), startTor: fakeTor(1, "tor did not bootstrap"), ca: cert, fetchHosts: ["localhost"], idleMs: 60_000 });
    await e.start();
    const before = hits.length;
    try {
      await expect(e.fetchViaTor(`https://localhost:${port}/api/v2/addresses/x/transactions`)).rejects.toThrow(/not sent directly/);
      const c = await ctl(join(dir, "f3.sock"), "/fetch", { url: `https://localhost:${port}/api/v2/addresses/x/transactions` });
      expect(c.status).toBe(503);
      expect(hits.length).toBe(before);
    } finally { await e.close(); }
  });
});
