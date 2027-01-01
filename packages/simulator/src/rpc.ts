// Minimal JSON-RPC helper (fetch based).
export class RpcError extends Error {
  constructor(public method: string, public code: number, message: string) {
    super(`${method}: ${message} (${code})`);
  }
}

let nextId = 1;
export async function rpcCall<T = unknown>(url: string, method: string, params: unknown[] = [], timeoutMs = 60_000): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const j = (await res.json()) as { result?: T; error?: { code: number; message: string } };
  if (j.error) throw new RpcError(method, j.error.code, j.error.message);
  return j.result as T;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
