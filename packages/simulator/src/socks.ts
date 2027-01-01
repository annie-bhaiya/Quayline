// Minimal SOCKS5 (RFC 1928, no-auth, CONNECT by domain name so DNS happens at the proxy / Tor exit)
// + HTTPS JSON POST over node:tls, and a keep-alive https.Agent whose every socket is a SOCKS tunnel. No dependencies.
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

/** `user`: optional SOCKS5 username (RFC 1929, any password). Tor puts different usernames on different circuits (IsolateSOCKSAuth). */
export interface SocksProxy { host: string; port: number; user?: string }

export function parseProxy(u: string): SocksProxy {
  const url = new URL(u);
  if (!/^socks5h?:$/.test(url.protocol)) throw new Error(`unsupported proxy scheme ${url.protocol} (use socks5://host:port)`);
  return { host: url.hostname, port: Number(url.port || 1080) };
}

/** Buffered reader over a socket for the handshake; call stop() to detach before handing the socket to TLS. */
class Reader {
  private buf = Buffer.alloc(0);
  private waiter?: { n: number; res: (b: Buffer) => void; rej: (e: Error) => void };
  private err?: Error;
  private onData = (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); };
  private onErr = (e: Error) => { this.err = e; this.waiter?.rej(e); };
  private onEnd = () => { this.err = new Error("socks: connection closed"); this.waiter?.rej(this.err); };
  constructor(private sock: net.Socket) { sock.on("data", this.onData); sock.on("error", this.onErr); sock.on("end", this.onEnd); }
  private pump() {
    if (this.waiter && this.buf.length >= this.waiter.n) {
      const { n, res } = this.waiter; this.waiter = undefined;
      const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); res(out);
    }
  }
  read(n: number): Promise<Buffer> {
    if (this.err) return Promise.reject(this.err);
    return new Promise((res, rej) => { this.waiter = { n, res, rej }; this.pump(); });
  }
  stop() { this.sock.off("data", this.onData); this.sock.off("error", this.onErr); this.sock.off("end", this.onEnd); this.sock.pause(); }
}

/** Open a TCP tunnel to host:port through a SOCKS5 proxy. */
export async function socks5Connect(proxy: SocksProxy, host: string, port: number, timeoutMs = 30_000): Promise<net.Socket> {
  const sock = net.connect(proxy.port, proxy.host);
  // Tor itself gives up on a stream only after ~2 min; a payment should not hang that long on one slow circuit
  const timer = setTimeout(() => sock.destroy(new Error(`socks: no tunnel to ${host} within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  try { await new Promise<void>((res, rej) => { sock.once("connect", res); sock.once("error", rej); }); }
  catch (e) { clearTimeout(timer); throw e; }
  const rd = new Reader(sock);
  try {
    if (proxy.user) {
      sock.write(Buffer.from([0x05, 0x01, 0x02]));   // ver 5, 1 method: username/password
      const m = await rd.read(2);
      if (m[0] !== 0x05 || m[1] !== 0x02) throw new Error("socks: proxy rejected username/password auth");
      const u = Buffer.from(proxy.user.slice(0, 255), "utf8");
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([0x01, 0x78])]));   // password "x"
      const a = await rd.read(2);
      if (a[1] !== 0x00) throw new Error("socks: auth refused");
    } else {
      sock.write(Buffer.from([0x05, 0x01, 0x00])); // ver 5, 1 method: no auth
      const m = await rd.read(2);
      if (m[0] !== 0x05 || m[1] !== 0x00) throw new Error("socks: proxy rejected no-auth method");
    }
    const h = Buffer.from(host, "utf8");
    if (h.length > 255) throw new Error("socks: hostname too long");
    const req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([port >> 8, port & 0xff])]);
    sock.write(req);
    const head = await rd.read(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) throw new Error(`socks: CONNECT failed (reply code ${head[1]})`);
    const addrLen = head[3] === 0x01 ? 4 : head[3] === 0x04 ? 16 : (await rd.read(1))[0];
    await rd.read(addrLen + 2);
    rd.stop(); sock.resume();
    clearTimeout(timer);
    return sock;
  } catch (e) { clearTimeout(timer); sock.destroy(); throw e; }
}

function parseHttp(raw: Buffer): { status: number; body: Buffer } {
  const sep = raw.indexOf("\r\n\r\n");
  if (sep < 0) throw new Error("malformed HTTP response");
  const head = raw.subarray(0, sep).toString("latin1");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
  let body = raw.subarray(sep + 4);
  if (/transfer-encoding:\s*chunked/i.test(head)) {
    const parts: Buffer[] = [];
    let off = 0;
    for (;;) {
      const eol = body.indexOf("\r\n", off);
      if (eol < 0) break;
      const size = parseInt(body.subarray(off, eol).toString("latin1"), 16);
      if (!size) break;
      parts.push(body.subarray(eol + 2, eol + 2 + size));
      off = eol + 2 + size + 2;
    }
    body = Buffer.concat(parts);
  }
  return { status, body };
}

/** An https.Agent that opens every connection as SOCKS5 CONNECT (by hostname) + TLS with the certificate checked for that
 *  hostname. There is no other way out: `createConnection` never dials the destination itself. keepAlive reuses one tunnel for many
 *  calls (over Tor a new tunnel + TLS handshake costs 1-2 s; a reused one about the same as a direct call). */
export class SocksHttpsAgent extends https.Agent {
  constructor(private proxy: SocksProxy, opts: https.AgentOptions & { ca?: string | Buffer } = {}) {
    super({ keepAlive: true, maxSockets: 6, keepAliveMsecs: 10_000, ...opts });
  }
  override createConnection(o: any, cb?: (err: Error | null, s: any) => void): any {
    const host = String(o.servername || o.host || o.hostname);
    const port = Number(o.port || 443);
    socks5Connect(this.proxy, host, port).then((raw) => {
      const s = tls.connect({ socket: raw, servername: host, ca: (this.options as { ca?: string | Buffer }).ca, ALPNProtocols: ["http/1.1"] });
      let done = false;
      s.once("secureConnect", () => { if (!done) { done = true; cb?.(null, s); } });
      s.once("error", (e) => { if (!done) { done = true; raw.destroy(); cb?.(e, undefined); } });
    }, (e: Error) => cb?.(e, undefined));
    return undefined;   // the socket arrives through cb (node:http Agent supports the async form)
  }
}

/** GET an https:// URL through the proxy (one-off connection); returns parsed JSON. Used for the Tor check. */
export function getJsonViaSocks(proxy: SocksProxy, url: string, opts: { timeoutMs?: number } = {}): Promise<unknown> {
  const agent = new SocksHttpsAgent(proxy, { keepAlive: false });
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent, headers: { accept: "application/json", "user-agent": "Mozilla/5.0" }, timeout: opts.timeoutMs ?? 60_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => {
        agent.destroy();
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) return reject(new Error(`HTTP ${res.statusCode} via socks`));
        try { resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch (e) { reject(e); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("socks request timeout")));
    req.on("error", (e) => { agent.destroy(); reject(e); });
  });
}

/** POST JSON to an https:// URL through the SOCKS5 proxy; returns parsed JSON body. */
export async function postJsonViaSocks(proxy: SocksProxy, url: string, payload: unknown, opts: { ca?: string | Buffer; timeoutMs?: number } = {}): Promise<unknown> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("socks transport supports https URLs only");
  const port = Number(u.port || 443);
  const raw = await socks5Connect(proxy, u.hostname, port);
  const body = Buffer.from(JSON.stringify(payload));
  const req = Buffer.concat([
    Buffer.from(`POST ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`),
    body,
  ]);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const s = tls.connect({ socket: raw, servername: u.hostname, ca: opts.ca });
    const t = setTimeout(() => { s.destroy(new Error("socks request timeout")); }, opts.timeoutMs ?? 60_000);
    s.on("secureConnect", () => s.write(req));
    s.on("data", (d: Buffer) => chunks.push(d));
    s.on("end", () => { clearTimeout(t); resolve(); });
    s.on("close", () => { clearTimeout(t); resolve(); });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
  const { status, body: rb } = parseHttp(Buffer.concat(chunks));
  if (status < 200 || status >= 300) throw new Error(`HTTP ${status} via socks`);
  return JSON.parse(rb.toString("utf8"));
}
