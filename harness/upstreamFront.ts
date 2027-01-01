// Retrying front between the anvil fork and its upstream Sepolia RPC (harness only; the product's fork talks to its RPC directly).
//
// anvil fetches every account and storage slot it touches from the upstream, lazily, during a case. A free public RPC under the
// harness's load refuses some of those fetches, and the case then ends as an "RPC / fork error" that says nothing about the product
// (28 Nov report: 18 + 27 cases). anvil's own retries do not cover this well: a dropped connection is not retried at all, and a
// rate-limit answer gets about 10 s. This front retries what is transient at the transport level, with backoff, and counts it, so a
// run reports how unreliable its upstream was instead of hiding it.
//
// Retried: a network error (refused, reset, dropped, timeout), HTTP 408 / 425 / 429 / 5xx, and JSON-RPC error -32005 (EIP-1474
// "limit exceeded"). Everything else (a JSON-RPC error such as "pruned history unavailable", a 4xx) is passed back unchanged.
import { createServer, type Server } from "node:http";

export interface UpstreamStats {
  /** Requests anvil sent through the front. */
  requests: number;
  /** Requests that needed at least one retry, and those that still failed after the last one. */
  retried: number;
  failed: number;
  /** Why an attempt was retried: "network", "http 429", "rpc -32005", ... */
  reasons: Record<string, number>;
}

export interface UpstreamFrontOptions {
  /** Attempts per request, including the first (default 6). */
  attempts?: number;
  /** Pause before retry n is baseDelayMs * 2^(n-1), capped at 8 s (default 500 ms). */
  baseDelayMs?: number;
  /** Per-attempt timeout (default 30 s). */
  timeoutMs?: number;
  log?: (line: string) => void;
}

const RETRY_HTTP = (s: number) => s === 408 || s === 425 || s === 429 || s >= 500;
const LIMIT_EXCEEDED = -32005;
/** A retryable JSON-RPC answer: any item of a (batch) response with error -32005. */
function limitExceeded(text: string): boolean {
  try { return [JSON.parse(text)].flat().some((m: any) => m?.error?.code === LIMIT_EXCEEDED); } catch { return false; }
}

export class UpstreamFront {
  readonly stats: UpstreamStats = { requests: 0, retried: 0, failed: 0, reasons: {} };
  private srv?: Server;
  private port = 0;
  constructor(readonly upstream: string, private o: UpstreamFrontOptions = {}) {}
  get url() { return `http://127.0.0.1:${this.port}`; }

  start(): Promise<void> {
    this.srv = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", async () => {
        const r = await this.forward(Buffer.concat(parts).toString("utf8"));
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(r.text);
      });
    });
    return new Promise((ok) => this.srv!.listen(0, "127.0.0.1", () => { this.port = (this.srv!.address() as { port: number }).port; ok(); }));
  }

  /** Forward one request body; retry transient failures. Never throws: the last failure goes back to anvil as it came. */
  async forward(body: string): Promise<{ status: number; text: string }> {
    this.stats.requests++;
    // parallel shards (HARNESS_SHARD) share the provider's rate limit: more attempts, and jitter so their retries do not line up
    const attempts = this.o.attempts ?? Number(process.env.HARNESS_UPSTREAM_ATTEMPTS ?? 12), base = this.o.baseDelayMs ?? 500;
    let last: { status: number; text: string } = { status: 502, text: "" };
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, Math.min(8000, base * 2 ** (i - 1)) * (0.5 + Math.random())));
      let reason: string;
      try {
        const r = await fetch(this.upstream, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000) });
        const text = await r.text();
        last = { status: r.status, text };
        if (RETRY_HTTP(r.status)) reason = `http ${r.status}`;
        else if (r.ok && limitExceeded(text)) reason = `rpc ${LIMIT_EXCEEDED}`;
        else { if (i > 0) this.stats.retried++; return last; }
      } catch (e) {
        reason = "network";
        last = { status: 502, text: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "upstream unreachable: " + (e as Error).message } }) };
      }
      this.stats.reasons[reason] = (this.stats.reasons[reason] ?? 0) + 1;
    }
    this.stats.retried++; this.stats.failed++;
    this.o.log?.(`upstream: request failed after ${attempts} attempts (${last.status})`);
    return last;
  }

  stop() { this.srv?.close(); }
}
