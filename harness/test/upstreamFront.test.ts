// The retrying front between anvil and its upstream RPC: what is retried, what is passed back unchanged, and the counts it keeps.
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { UpstreamFront } from "../upstreamFront.ts";

type Answer = "ok" | "drop" | "429" | "503" | "limit" | "pruned" | "400";
const OK = { jsonrpc: "2.0", id: 1, result: "0x1" };
let servers: Server[] = [];
/** A fake upstream that gives the scripted answers in order (the last one repeats). */
async function upstream(script: Answer[]): Promise<{ url: string; hits: () => number }> {
  let n = 0;
  const srv = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const a = script[Math.min(n++, script.length - 1)]!;
      if (a === "drop") return req.socket.destroy();
      if (a === "429" || a === "503" || a === "400") { res.writeHead(Number(a)); return res.end("no"); }
      res.writeHead(200, { "content-type": "application/json" });
      if (a === "limit") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "limit exceeded" } }));
      if (a === "pruned") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 4444, message: "pruned history unavailable" } }));
      res.end(JSON.stringify(OK));
    });
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, hits: () => n };
}
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getStorageAt", params: [] });
afterEach(() => { servers.forEach((s) => s.close()); servers = []; });

describe("UpstreamFront", () => {
  it("retries a dropped connection, 429, 5xx and JSON-RPC -32005 until the upstream answers", async () => {
    const up = await upstream(["drop", "429", "503", "limit", "ok"]);
    const f = new UpstreamFront(up.url, { baseDelayMs: 1 });
    const r = await f.forward(body);
    expect(JSON.parse(r.text)).toEqual(OK);
    expect(up.hits()).toBe(5);
    expect(f.stats).toMatchObject({ requests: 1, retried: 1, failed: 0, reasons: { network: 1, "http 429": 1, "http 503": 1, "rpc -32005": 1 } });
  });
  it("passes a non-transient answer back at once (a JSON-RPC error such as pruned state, a 4xx)", async () => {
    for (const a of ["pruned", "400"] as const) {
      const up = await upstream([a, "ok"]);
      const f = new UpstreamFront(up.url, { baseDelayMs: 1 });
      const r = await f.forward(body);
      expect(up.hits()).toBe(1);
      expect(r.status).toBe(a === "400" ? 400 : 200);
      expect(f.stats.retried).toBe(0);
    }
  });
  it("gives up after the last attempt and returns that failure, counted as failed", async () => {
    const up = await upstream(["429"]);
    const f = new UpstreamFront(up.url, { baseDelayMs: 1, attempts: 3 });
    const r = await f.forward(body);
    expect(r.status).toBe(429);
    expect(up.hits()).toBe(3);
    expect(f.stats).toMatchObject({ requests: 1, retried: 1, failed: 1 });
  });
  it("relays anvil's requests over HTTP", async () => {
    const up = await upstream(["drop", "ok"]);
    const f = new UpstreamFront(up.url, { baseDelayMs: 1 });
    await f.start();
    try {
      const r = await fetch(f.url, { method: "POST", headers: { "content-type": "application/json" }, body });
      expect(await r.json()).toEqual(OK);
    } finally { f.stop(); }
  });
});
