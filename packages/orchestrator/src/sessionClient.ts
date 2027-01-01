// Minimal NDJSON client for the session daemon socket ($QUAYLINE_HOME/run/session.sock).
import { createConnection } from "node:net";
import { join } from "node:path";
import { alHome } from "../../shared/src/index.ts";
import type { Address } from "../../shared/src/index.ts";

export function sessionSockPath(): string { return process.env.QUAYLINE_SESSION_SOCK ?? join(alHome(), "run", "session.sock"); }

export function sessionCall<T = any>(method: string, params: unknown = {}, path = sessionSockPath(), timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const s = createConnection(path);
    let buf = "";
    const t = setTimeout(() => { s.destroy(); reject(new Error("session daemon timeout")); }, timeoutMs);
    s.setEncoding("utf8");
    s.on("error", (e) => { clearTimeout(t); reject(e); });
    s.on("connect", () => s.write(JSON.stringify({ id: 1, method, params }) + "\n"));
    s.on("data", (c: string) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(t); s.end();
      try { const m = JSON.parse(buf.slice(0, nl)); m.error ? reject(new Error(m.error.message ?? "session error")) : resolve(m.result); } catch (e) { reject(e as Error); }
    });
  });
}

export const sessionDaemon = {
  async status(): Promise<{ sessionAddress: Address }> {
    let r = await sessionCall("status");
    if (!r?.sessionAddress) r = await sessionCall("createSessionKey");
    return { sessionAddress: r.sessionAddress };
  },
  /** `redeem` carries the whole StandingPermission (delegationJson included) from the encrypted vault; nothing is read from disk by the daemon. */
  async redeem(p: { permission: unknown; amount: string; payee: Address; policy: unknown; spentToday: Record<string, string> }) {
    return sessionCall("redeem", p, sessionSockPath(), 120_000);
  },
  async ping(): Promise<boolean> { try { await sessionCall("ping"); return true; } catch { return false; } },
};
