// One user-channel call to the orchestrator with the window token. Errors come back as the server's own reason.
import { ORCH, TOKEN_HEADER } from "./proto.ts";

export async function call<T>(token: () => string | null, method: string, path: string, body?: unknown): Promise<T> {
  const t = token();
  const r = await fetch(ORCH + path, { method, headers: { ...(t ? { [TOKEN_HEADER]: t } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { reason?: string; error?: string }).reason ?? (j as { error?: string }).error ?? `HTTP ${r.status}`);
  return j as T;
}
