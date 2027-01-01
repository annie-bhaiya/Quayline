// Newline-delimited JSON client for the policy kernel Unix socket (contracts/kernel-protocol.md).
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KernelApi } from "./types.ts";

export function alHome(): string { return process.env.QUAYLINE_HOME ?? join(homedir(), ".quayline"); }
export function kernelSocketPath(): string { return process.env.QUAYLINE_KERNEL_SOCK ?? join(alHome(), "run", "kernel.sock"); }

const ADDR_WHOLE = /^0x[0-9a-fA-F]{40}$/;
/** The kernel requires lowercase addresses (BAD_REQUEST otherwise): normalise every whole-string address, incl. object keys. */
export function lowerAddresses<T>(v: T): T {
  if (typeof v === "string") return (ADDR_WHOLE.test(v) ? v.toLowerCase() : v) as T;
  if (Array.isArray(v)) return v.map(lowerAddresses) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [ADDR_WHOLE.test(k) ? k.toLowerCase() : k, lowerAddresses(x)])) as T;
  return v;
}

export class KernelError extends Error { constructor(public code: string, message: string) { super(message); } }

export class KernelClient implements KernelApi {
  private sock?: Socket;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  constructor(private path = kernelSocketPath(), private timeoutMs = 5000) {}

  private connect(): Promise<Socket> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
    return new Promise((resolve, reject) => {
      const s = createConnection(this.path);
      s.setEncoding("utf8");
      s.once("connect", () => { this.sock = s; resolve(s); });
      s.once("error", (e) => { reject(e); for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
      s.on("data", (chunk: string) => {
        this.buf += chunk;
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          const p = this.pending.get(msg.id); if (!p) continue;
          this.pending.delete(msg.id);
          msg.error ? p.reject(new KernelError(msg.error.code, msg.error.message)) : p.resolve(msg.result);
        }
      });
    });
  }

  async call<T = unknown>(method: string, params: unknown): Promise<T> {
    const s = await this.connect();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new KernelError("TIMEOUT", `kernel ${method} timed out`)); }, this.timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      s.write(JSON.stringify({ id, method, params: lowerAddresses(params) }) + "\n");
    });
  }

  close() { this.sock?.end(); }

  ping() { return this.call<{ version: string; features?: string[] }>("ping", {}); }
  build(p: Parameters<KernelApi["build"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["build"]>>>("build", p); }
  check(p: Parameters<KernelApi["check"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["check"]>>>("check", p); }
  approvalId(p: Parameters<KernelApi["approvalId"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["approvalId"]>>>("approvalId", p); }
  verify(p: Parameters<KernelApi["verify"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["verify"]>>>("verify", p); }
  decode(p: Parameters<KernelApi["decode"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["decode"]>>>("decode", p); }
  checkRedemption(p: Parameters<KernelApi["checkRedemption"]>[0]) { return this.call<Awaited<ReturnType<KernelApi["checkRedemption"]>>>("checkRedemption", p); }
}
