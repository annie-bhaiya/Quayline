// Server-Sent Events over fetch, so the request can carry the window token header (EventSource cannot set headers, and a token
// in the query string would end up in more places than a header does). Same events as EventSource: one MessageEvent per SSE
// message, its type = the `event:` field ("message" when absent).

export interface SseEvent { event: string; data: string }

/** Split complete SSE messages (blank-line terminated) off `buf`; `rest` is the incomplete tail. Comments (`:`) are skipped. */
export function parseSse(buf: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  let rest = buf, i: number;
  while ((i = rest.indexOf("\n\n")) >= 0) {
    const block = rest.slice(0, i); rest = rest.slice(i + 2);
    let event = "message"; const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const c = line.indexOf(":");
      const field = c < 0 ? line : line.slice(0, c);
      let v = c < 0 ? "" : line.slice(c + 1);
      if (v.startsWith(" ")) v = v.slice(1);
      if (field === "event") event = v; else if (field === "data") data.push(v);
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

export interface EventStream extends EventTarget { close(): void }

/** Keeps one streaming GET open, reconnecting with backoff. `on.error(401)` = the window is not paired (or the token went stale). */
export function openEventStream(url: string, headers: () => Record<string, string>, on: { open?(): void; error?(status?: number): void } = {},
  fetchImpl: typeof fetch = (...a) => fetch(...a)): EventStream {
  const target = new EventTarget() as EventStream;
  let closed = false; let ctrl: AbortController | null = null; let delay = 1000;
  const loop = async () => {
    while (!closed) {
      ctrl = new AbortController();
      try {
        const res = await fetchImpl(url, { headers: headers(), signal: ctrl.signal, cache: "no-store" });
        if (!res.ok || !res.body) on.error?.(res.status);
        else {
          on.open?.(); delay = 1000;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const p = parseSse(buf + value); buf = p.rest;
            for (const e of p.events) target.dispatchEvent(new MessageEvent(e.event, { data: e.data }));
          }
          on.error?.();
        }
      } catch { if (closed) return; on.error?.(); }
      await new Promise((r) => setTimeout(r, delay)); delay = Math.min(delay * 2, 15_000);
    }
  };
  void loop();
  target.close = () => { closed = true; ctrl?.abort(); };
  return target;
}
