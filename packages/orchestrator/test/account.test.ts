// V-049: switch the wallet account from the chat window. The route needs the chat-window token, refuses while cheques wait for
// the old account, and passes both signatures to the vault (real Vault on a temp QUAYLINE_HOME, so the signature checks are the real ones).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Intent } from "../../shared/src/index.ts";
import { Vault, accountClaimMessage, ownerChangeMessage } from "../../vault/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { createApiServer, listen, type AccountDeps } from "../src/server.ts";
import { FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "quayline-acct-")); process.env.QUAYLINE_HOME = home; process.env.QUAYLINE_KEYCHAIN = "file"; });
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function rig(opts: { generated: boolean; pending?: number }) {
  const vault = new Vault();
  const old = privateKeyToAccount(generatePrivateKey());
  vault.setOwner(old.address); if (opts.generated) vault.markOwnerGenerated();
  const fv = new FakeVault();
  const account = () => (vault.setting("account") ?? old.address).toLowerCase() as Address;
  const audit = new AuditLogger(home);
  const p = new Pipeline({ kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault: fv, audit, account, chainId: 11155111,
    planner: { async plan() { return I({}); } }, reader: { async read() { return []; } } });
  if (opts.pending) (p as unknown as { pendingApprovals: () => unknown[] }).pendingApprovals = () => Array(opts.pending).fill({});
  const deps: AccountDeps = { live: false, ownerGenerated: () => vault.ownerGenerated(), claimMessage: accountClaimMessage, ownerChangeMessage,
    switchAccount: (a, c, o) => vault.switchAccount(a as Address, c as `0x${string}`, o as `0x${string}` | undefined) };
  const tokens = { approval: "a".repeat(43), chat: "c".repeat(43), intake: "i".repeat(43) };
  const srv = createApiServer({ pipeline: p, vault: Object.assign(fv, { owner: () => vault.owner() }), audit, chain: new FakeChain(), kernel: new FakeKernel(), simulator: new FakeSim(),
    windowTokens: tokens, account: deps, modelHealthy: async () => true, sessionDaemonHealthy: async () => false });
  const base = `http://127.0.0.1:${await listen(srv, 0)}`;
  const post = (path: string, body: unknown, t: string | null = tokens.chat) => fetch(base + path, { method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173", ...(t ? { "x-quayline-token": t } : {}) }, body: JSON.stringify(body) });
  return { vault, old, srv, base, post, tokens, account, close: () => { srv.close(); vault.close(); } };
}

describe("account switch (V-049)", () => {
  it("demo owner: the new account's signature alone switches owner and paying account", async () => {
    const r = await rig({ generated: true });
    try {
      const me = privateKeyToAccount(generatePrivateKey());
      const m = await (await r.post("/api/account/message", { address: me.address })).json();
      expect(m).toMatchObject({ claim: accountClaimMessage(me.address), ownerChange: null });
      expect((await r.post("/api/account", { address: me.address, claimSignature: "0x00" }, null)).status).toBe(401);
      const res = await (await r.post("/api/account", { address: me.address, claimSignature: await me.signMessage({ message: m.claim }) })).json();
      expect(res).toEqual({ ok: true });
      expect(r.account()).toBe(me.address.toLowerCase());
      const view = await (await fetch(`${r.base}/api/account`, { headers: { "x-quayline-token": r.tokens.chat } })).json();
      expect(view).toMatchObject({ account: me.address.toLowerCase(), owner: me.address.toLowerCase(), ownerGenerated: false, canSwitch: true, canFund: false, network: "fork" });
    } finally { r.close(); }
  });

  it("a real owner must sign too; waiting cheques block the switch", async () => {
    const r = await rig({ generated: false });
    try {
      const me = privateKeyToAccount(generatePrivateKey());
      const m = await (await r.post("/api/account/message", { address: me.address })).json();
      expect(m.ownerChange).toBe(ownerChangeMessage(me.address));
      const claim = await me.signMessage({ message: m.claim });
      expect((await (await r.post("/api/account", { address: me.address, claimSignature: claim })).json()).ok).toBe(false);
      const ownerSignature = await r.old.signMessage({ message: m.ownerChange });
      expect(await (await r.post("/api/account", { address: me.address, claimSignature: claim, ownerSignature })).json()).toEqual({ ok: true });
    } finally { r.close(); }
    rmSync(home, { recursive: true, force: true }); home = mkdtempSync(join(tmpdir(), "quayline-acct-")); process.env.QUAYLINE_HOME = home;
    const b = await rig({ generated: true, pending: 2 });
    try {
      const me = privateKeyToAccount(generatePrivateKey());
      const res = await (await b.post("/api/account", { address: me.address, claimSignature: await me.signMessage({ message: accountClaimMessage(me.address) }) })).json();
      expect(res.ok).toBe(false); expect(res.reason).toMatch(/2 cheques are waiting/);
      expect(b.vault.owner()).toBe(b.old.address.toLowerCase());
    } finally { b.close(); }
  });
});
