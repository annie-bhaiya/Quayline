// How a window gets its per-start secret (packages/orchestrator/src/windowAuth.ts, DECISIONS V-014). Only from places a
// non-browser local process cannot reach over HTTP:
//   1. the URL fragment the stack launcher showed the human (`#k=<token>`). A browser never sends a fragment to any server
//      (not in the request line, not in a Referer); the page removes it from the address bar at once;
//   2. this tab's sessionStorage (survives a reload of the same tab; per origin);
//   3. another already-paired window of the SAME origin, over BroadcastChannel. That is how the approval pop-up that the chat
//      window (or an agent's approvalUrl) opens with only `#<approvalId>` gets paired. Origins differ by port, so the chat window
//      (:5173) can never obtain the approval window's token (:5174).
// Never from the orchestrator: no endpoint returns a token.

/** 32 random bytes, base64url (same shape the orchestrator generates). */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const APPROVAL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const STORAGE_KEY = "quayline.windowToken";
export const PAIRING_CHANNEL = "quayline-window-token";

export interface Fragment { token?: string; focus?: string }

/** `#k=<token>` (launcher URL), `#<approvalId>` (chat pop-up / agent link), or `#k=<token>&a=<approvalId>`. Anything else is ignored. */
export function parseFragment(hash: string): Fragment {
  const h = hash.replace(/^#/, "");
  if (APPROVAL_ID_RE.test(h)) return { focus: h };
  const out: Fragment = {};
  for (const part of h.split("&")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i), v = part.slice(i + 1);
    if (k === "k" && TOKEN_RE.test(v)) out.token = v;
    if (k === "a" && APPROVAL_ID_RE.test(v)) out.focus = v;
  }
  return out;
}

/** The fragment to leave in the address bar once the token is taken out of it. */
export function fragmentWithoutToken(f: Fragment): string { return f.focus ? `#${f.focus}` : ""; }

type KV = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export interface ChannelLike { postMessage(m: unknown): void; addEventListener(type: "message", f: (e: { data: unknown }) => void): void }
type Msg = { type: "need-token" } | { type: "token"; token: string };

export class WindowToken {
  private value: string | null = null;
  private readonly rejected = new Set<string>();
  private waiters: ((t: string) => void)[] = [];
  constructor(private d: { storage?: KV | null; channel?: ChannelLike | null } = {}) {
    const stored = this.kv((s) => s.getItem(STORAGE_KEY));
    if (typeof stored === "string" && TOKEN_RE.test(stored)) this.value = stored;
    d.channel?.addEventListener("message", (e) => this.onMessage(e.data));
  }

  get(): string | null { return this.value; }

  /** Adopt a token (from the fragment, or from a peer window). A token the orchestrator already refused is never re-adopted. */
  set(t: string): boolean {
    if (!TOKEN_RE.test(t) || this.rejected.has(t)) return false;
    this.value = t;
    this.kv((s) => s.setItem(STORAGE_KEY, t));
    const w = this.waiters; this.waiters = [];
    for (const f of w) f(t);
    return true;
  }

  /** The orchestrator answered 401 (the stack restarted, or this is the wrong window's token): forget it. */
  reject(): void {
    if (this.value) this.rejected.add(this.value);
    this.value = null;
    this.kv((s) => s.removeItem(STORAGE_KEY));
  }

  /** Ask other paired windows of this origin. Resolves with a token, or null after `timeoutMs`. */
  askPeers(timeoutMs = 400): Promise<string | null> {
    if (this.value) return Promise.resolve(this.value);
    if (!this.d.channel) return Promise.resolve(null);
    return new Promise((resolve) => {
      const done = (t: string | null) => { clearTimeout(timer); this.waiters = this.waiters.filter((x) => x !== waiter); resolve(t); };
      const waiter = (t: string) => done(t);
      const timer = setTimeout(() => done(this.value), timeoutMs);
      this.waiters.push(waiter);
      this.post({ type: "need-token" });
    });
  }

  private onMessage(m: unknown) {
    const msg = m as Partial<Msg> | null;
    if (msg?.type === "need-token" && this.value) this.post({ type: "token", token: this.value });
    else if (msg?.type === "token" && !this.value && typeof (msg as { token?: unknown }).token === "string") this.set((msg as { token: string }).token);
  }
  private post(m: Msg) { try { this.d.channel?.postMessage(m); } catch { /* closed channel */ } }
  private kv<T>(f: (s: KV) => T): T | undefined { try { return this.d.storage ? f(this.d.storage) : undefined; } catch { return undefined; } }
}

/** Browser wiring: sessionStorage + BroadcastChannel; takes `#k=` out of the address bar. Returns the token holder and the focus id. */
export function pairWindow(w: Window = window, channelName = PAIRING_CHANNEL): { token: WindowToken; focus?: string } {
  let storage: KV | null = null;
  try { storage = w.sessionStorage; } catch { /* storage blocked: memory only */ }
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(channelName) : null;
  const token = new WindowToken({ storage, channel });
  const f = parseFragment(w.location.hash);
  if (f.token) {
    token.set(f.token);
    try { w.history.replaceState(null, "", w.location.pathname + w.location.search + fragmentWithoutToken(f)); } catch { /* keep going */ }
  }
  return { token, ...(f.focus ? { focus: f.focus } : {}) };
}

export function notPairedHelp(which: "approval" | "chat"): string {
  return `This ${which} window is not paired with the orchestrator, so it cannot ${which === "approval" ? "show or approve anything" : "send or change anything"}. `
    + `Open the ${which} window link that the stack launcher (scripts/dev-stack.ts, make demo) printed in YOUR terminal; it ends in #k=… and is new every time the stack starts. `
    + (which === "approval" ? "Keep that tab open: approval pop-ups opened from the chat or from an agent's link pair through it. " : "")
    + "No API, chat message or agent ever hands out this link.";
}
