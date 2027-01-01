// Window pairing (DECISIONS V-014): how a window gets its token, that every API call carries it, the fetch-based SSE parser, and
// (c) the approval window's real flow code (common/api.ts + approval/flow.ts) against the REAL orchestrator HTTP server
// (kernel / simulator / chain / vault are the orchestrator's test fakes): it works with the approval-window token, not without.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiError, TOKEN_HEADER, createApi } from "../common/api.ts";
import { WindowToken, fragmentWithoutToken, parseFragment, type ChannelLike } from "../common/pairing.ts";
import { parseSse } from "../common/sse.ts";
import { runApproval } from "../approval/flow.ts";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../../orchestrator/src/audit.ts";
import { Pipeline } from "../../orchestrator/src/pipeline.ts";
import { createApiServer, listen } from "../../orchestrator/src/server.ts";
import { newWindowTokens } from "../../orchestrator/src/windowAuth.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "../../orchestrator/test/fakes.ts";

const TOK = "A".repeat(42) + "w", TOK2 = "b".repeat(43);
const ID = "0x" + "ab".repeat(32);

describe("fragment parsing", () => {
  it("#k=<token> (launcher link), #<approvalId> (chat pop-up / agent link), both, and junk", () => {
    expect(parseFragment(`#k=${TOK}`)).toEqual({ token: TOK });
    expect(parseFragment(`#${ID}`)).toEqual({ focus: ID });
    expect(parseFragment(`#k=${TOK}&a=${ID}`)).toEqual({ token: TOK, focus: ID });
    expect(parseFragment("#k=short")).toEqual({});
    expect(parseFragment("#k=" + TOK + "!")).toEqual({});
    expect(parseFragment("")).toEqual({});
    expect(fragmentWithoutToken({ token: TOK, focus: ID })).toBe(`#${ID}`);
    expect(fragmentWithoutToken({ token: TOK })).toBe("");
  });
});

function bus(): () => ChannelLike {
  const members: ((e: { data: unknown }) => void)[] = [];
  return () => {
    let me: ((e: { data: unknown }) => void) | null = null;
    return {
      postMessage: (m) => { for (const f of members) if (f !== me) queueMicrotask(() => f({ data: structuredClone(m) })); },
      addEventListener: (_t, f) => { me = f; members.push(f); },
    };
  };
}
const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); }, m }; };

describe("WindowToken", () => {
  it("keeps the token in session storage, forgets a refused one and never re-adopts it", () => {
    const s = mem();
    const a = new WindowToken({ storage: s });
    expect(a.get()).toBeNull();
    expect(a.set("nope")).toBe(false);
    expect(a.set(TOK)).toBe(true);
    expect(new WindowToken({ storage: s }).get()).toBe(TOK);   // reload of the same tab
    a.reject();
    expect(a.get()).toBeNull(); expect(s.m.size).toBe(0);
    expect(a.set(TOK)).toBe(false);                           // a stale token offered again by a peer is ignored
    expect(a.set(TOK2)).toBe(true);
  });
  it("an unpaired window of the same origin gets the token from a paired one; nobody answers -> null", async () => {
    const mk = bus();
    const paired = new WindowToken({ channel: mk() }); paired.set(TOK);
    const popup = new WindowToken({ channel: mk() });
    expect(await popup.askPeers(200)).toBe(TOK);
    expect(popup.get()).toBe(TOK);
    const lonely = new WindowToken({ channel: bus()() });
    expect(await lonely.askPeers(50)).toBeNull();
    expect(await new WindowToken({}).askPeers(50)).toBeNull();
  });
});

describe("API client", () => {
  it("sends the window token on every call (and nothing when unpaired); a 401 surfaces as ApiError 401", async () => {
    const seen: Record<string, string>[] = [];
    let token: string | null = TOK;
    const api = createApi("http://x", (async (_u: string, init: RequestInit) => { seen.push({ ...(init.headers as Record<string, string>) }); return new Response(token ? "[]" : JSON.stringify({ error: "window token required" }), { status: token ? 200 : 401 }); }) as typeof fetch, () => token);
    await api.pending(); await api.approve(ID, "1234");
    expect(seen.map((h) => h[TOKEN_HEADER])).toEqual([TOK, TOK]);
    token = null;
    const e = await api.pending().catch((x) => x);
    expect(e).toBeInstanceOf(ApiError); expect((e as ApiError).status).toBe(401);
    expect(seen.at(-1)![TOKEN_HEADER]).toBeUndefined();
  });
});

describe("SSE parser (fetch stream: the token rides in a header, EventSource cannot set one)", () => {
  it("events, multi-line data, comments, partial tail", () => {
    const r = parseSse(": connected\n\nevent: verdict\ndata: {\"a\":1}\n\nevent: step\ndata: x\ndata: y\n\nevent: verdict\ndata: {\"b\"");
    expect(r.events).toEqual([{ event: "verdict", data: "{\"a\":1}" }, { event: "step", data: "x\ny" }]);
    expect(r.rest).toBe("event: verdict\ndata: {\"b\"");
    expect(parseSse(r.rest + ":2}\n\n").events).toEqual([{ event: "verdict", data: "{\"b\":2}" }]);
  });
});

// ------------------------------------------------------------------------------------------------ (c) approval window flow
describe("(c) approval window flow against the real orchestrator server", () => {
  const TS = Math.floor(Date.now() / 1000);
  const APPROVAL = "http://127.0.0.1:5174";
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const chain = new FakeChain(), sim = new FakeSim(), kernel = new FakeKernel();
  const audit = new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-ui-win-")));
  const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
  const pipeline = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now: () => TS,
    planner: { async plan() { throw new Error("no planner here"); } }, reader: { async read() { return []; } },
  });
  const T = newWindowTokens();
  const server = createApiServer({ pipeline, vault, audit, chain, kernel, simulator: sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => false, now: () => TS, windowTokens: T });
  let base = "";
  // what the browser adds on its own: the page's Origin
  const browserFetch = (async (u: string, init: RequestInit = {}) => fetch(u, { ...init, headers: { ...(init.headers as Record<string, string>), origin: APPROVAL } })) as typeof fetch;
  const eth = () => {
    const calls: string[] = [];
    return { calls, request: async (a: { method: string; params?: any[] }) => {
      calls.push(a.method);
      if (a.method === "eth_requestAccounts" || a.method === "eth_accounts") return [ME];
      if (a.method === "eth_chainId") return "0xaa36a7";
      if (a.method === "eth_sendTransaction") {   // stand-in for MetaMask: "mine" exactly what it was asked to send
        const t = a.params![0]; const h = "0x" + "77".repeat(32);
        chain.txs.set(h, { from: t.from, to: t.to, value: BigInt(t.value ?? "0x0"), input: t.data ?? "0x" });
        return h;
      }
      return null;
    } };
  };
  beforeAll(async () => { base = `http://127.0.0.1:${await listen(server, 0)}`; });
  afterAll(() => { server.close(); server.closeAllConnections(); });

  it("paired: pending -> typed confirmation -> approve -> MetaMask stand-in -> signed", async () => {
    const CAROL = "0x5555555555555555555555555555555555555555";
    const t = await pipeline.agentIntent({ intent: I({ to: CAROL, amount: "2", token: "USDC" }), skill: "propose_transfer" });
    const api = createApi(base, browserFetch, () => T.approval);
    const view = (await api.pending()).find((v) => v.approvalId === t.approval!.approvalId)!;
    expect(view.confirm.type).toBe("amount+last4");   // V-039: the amount of an agent proposal is typed too
    expect(view.decoded.toChecksum!.toLowerCase()).toBe(CAROL);
    const e = eth();
    const r = await runApproval(view, view.decoded.toChecksum!.slice(-4), { api, eth: e }, () => {}, { typedAmount: "2" });
    expect(r).toMatchObject({ ok: true });
    expect(e.calls).toContain("eth_sendTransaction");
    expect(pipeline.approvalStatus(view.approvalId)!.state).toBe("signed");
  });

  it("unpaired (no token) or paired with the chat token: refused before anything is shown or signed", async () => {
    const t = await pipeline.agentIntent({ intent: I({ to: "contact:alice", amount: "1", token: "USDC" }), skill: "propose_transfer" });
    for (const tok of [null, T.chat]) {
      const api = createApi(base, browserFetch, () => tok);
      const err = await api.pending().catch((x) => x);
      expect((err as ApiError).status).toBe(401);
      const view = pipeline.getApproval(t.approval!.approvalId)!;   // even with the view in hand (it never was), approving fails
      const e = eth();
      const r = await runApproval(view, undefined, { api, eth: e });
      expect(r.ok).toBe(false);
      expect(e.calls).not.toContain("eth_sendTransaction");
    }
    expect(pipeline.approvalStatus(t.approval!.approvalId)!.state).toBe("pending");
  });
});
