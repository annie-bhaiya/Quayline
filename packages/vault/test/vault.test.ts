import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress, type Hex } from "viem";
import {
  Vault, openVault, policyChangeMessage, ownerChangeMessage, accountClaimMessage, purgeOldAuditLogs, getSecret, setSecret,
  probeRealKeychain, VAULT_KEY_ACCOUNT, SESSION_KEY_ACCOUNT, CLOUD_MODEL_ACCOUNT, recoverSync, RETENTION, validatePolicy, type PolicyDoc,
} from "../src/index.ts";

const A1 = "0x1111111111111111111111111111111111111111" as const;
const A2 = "0x2222222222222222222222222222222222222222" as const;
const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238" as const;
const ETH = "0x0000000000000000000000000000000000000000" as const;
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

let home: string;
let v: Vault | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "quayline-vault-"));
  process.env.QUAYLINE_HOME = home;
  process.env.QUAYLINE_KEYCHAIN = "file";
});
afterEach(() => {
  try { v?.close(); } catch {}
  v = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("encryption", () => {
  it("file does not contain plaintext label/address; key file is 0600", () => {
    v = openVault();
    v.addContact({ label: "SecretAliceLabel", address: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" });
    v.close();
    const raw = readFileSync(Vault.dbPath()).toString("latin1");
    expect(raw).not.toContain("SecretAliceLabel");
    expect(raw.toLowerCase()).not.toContain("abcdefabcdefabcdefabcdef");
    expect(raw).not.toContain("SQLite format 3");
    expect(statSync(join(home, "keys", VAULT_KEY_ACCOUNT)).mode & 0o777).toBe(0o600);
  });
  it("wrong key fails to open", () => {
    v = openVault();
    v.close();
    setSecret(VAULT_KEY_ACCOUNT, "ab".repeat(32));
    expect(() => openVault()).toThrow(/cannot open vault/);
  });
  it("reopen with the same key preserves data", () => {
    v = openVault();
    v.addContact({ label: "Bob", address: A1 });
    v.close();
    v = openVault();
    expect(v.contacts()).toHaveLength(1);
  });
});

describe("contacts", () => {
  it("CRUD, NFKC, lowercase, unique address", () => {
    v = openVault();
    const c = v.addContact({ label: "Ａlice", address: "0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd" });
    expect(c.label).toBe("Alice");
    expect(c.address).toBe("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
    expect(c.prov).toBe("ADDRESS_BOOK");
    expect(c.confirmed).toBe(true);
    expect(() => v!.addContact({ label: "Other", address: c.address })).toThrow(/already exists/);
    expect(() => v!.addContact({ label: "x", address: "0x12" as any })).toThrow();
    v.removeContact(c.id);
    expect(v.contacts()).toHaveLength(0);
  });
  it("default id is the full contact:<slug> (ASCII, <= 32 chars, schema grammar), unique on clashes", () => {
    v = openVault();
    const grammar = /^contact:[a-z0-9_-]{1,32}$/;
    const a = v.addContact({ label: "Alice Chen", address: A1 });
    expect(a.id).toBe("contact:alice-chen");
    const b = v.addContact({ label: "alice  chen", address: "0x2222222222222222222222222222222222222222" });
    expect(b.id).not.toBe(a.id); expect(b.id).toMatch(grammar);
    const c = v.addContact({ label: "\u0412ob \u041a\u0443\u043c\u0430\u0440 and a very long label that would exceed thirty two characters", address: "0x3333333333333333333333333333333333333333" });
    expect(c.id).toMatch(grammar);
    expect(v.contacts().every((x) => grammar.test(x.id))).toBe(true);
  });
  it("imported contact is UNTRUSTED until confirmed", () => {
    v = openVault();
    const c = v.addContact({ label: "Imported", address: A1, confirmed: false, prov: "ADDRESS_BOOK" });
    expect(c.prov).toBe("UNTRUSTED");
    expect(c.confirmed).toBe(false);
    v.confirmContact(c.id);
    const after = v.contacts()[0]!;
    expect(after.prov).toBe("ADDRESS_BOOK");
    expect(after.confirmed).toBe(true);
  });
});

describe("defaults", () => {
  it("default policy and settings", () => {
    v = openVault();
    const p = v.policy();
    expect(p.chainIds).toEqual([11155111]);
    expect(p.perTxCap[USDC]).toBe("50000000");
    expect(p.perTxCap[ETH]).toBe("100000000000000000");
    expect(p.dailyCap[USDC]).toBe("100000000");
    expect(p.newRecipientCap[ETH]).toBe("20000000000000000");
    expect(p.maxFeeWei).toBe("2000000000000000");
    expect(p.contracts[0]).toEqual({ address: USDC, selectors: ["0xa9059cbb"] });
    expect(p.contracts[1]!.selectors).toEqual(["0xcef6d209", "0x49934047"]);
    expect(v.setting("personal_data_to_local_model")).toBe("1");
    expect(v.setting("remote_model")).toBe("0");
    expect(v.setting("audit_retention_days")).toBe("30");
    expect(v.setting("memo_retention_days")).toBe("30");
    v.setSetting("remote_model", "1");
    expect(v.setting("remote_model")).toBe("1");
  });
});

describe("ledger", () => {
  it("purges >30d on open; spentSince uses BigInt", () => {
    const now = 2_000_000_000;
    v = openVault({ now: () => now });
    const big = "99999999999999999999999";
    v.recordSpend({ token: USDC, amount: "10", to: A1, mode: "A", approvalId: "0xa", ts: now - 31 * 86400 });
    v.recordSpend({ token: USDC, amount: big, to: A1, mode: "A", approvalId: "0xb", ts: now - 100 });
    v.recordSpend({ token: USDC, amount: "5", to: A2, mode: "B", approvalId: "0xc", ts: now - 50, txHash: "0xdead" });
    expect(v.ledger()).toHaveLength(3);
    v.close();
    v = openVault({ now: () => now });
    expect(v.ledger()).toHaveLength(2);
    expect(v.spentSince(USDC, now - 200)).toBe(BigInt(big) + 5n);
    expect(v.spentSince(USDC, now - 60)).toBe(5n);
    expect(v.spentSince(USDC, now - 200, A2)).toBe(5n);
    expect(v.spentSince(ETH, 0)).toBe(0n);
    expect(v.paymentsTo(A1)).toBe(1);   // the >30d row was purged
    expect(v.paymentsTo(A2.toUpperCase().replace("0X", "0x") as typeof A2)).toBe(1);   // any case
    expect(v.paymentsTo(ETH)).toBe(0);
    expect(v.spentSince(USDC, now - 200, [A1, A2])).toBe(BigInt(big) + 5n);   // V-042: a list of payees
    expect(v.spentSince(USDC, now - 200, [])).toBe(0n);
  });
  it("V-042: keeps ledger rows a budget window still needs (fixed window, at most 366 days)", () => {
    const now = 2_000_000_000;
    const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
    v = openVault({ now: () => now });
    v.recordSpend({ token: USDC, amount: "7", to: A1, mode: "A", approvalId: "0xa", ts: now - 40 * 86400 });
    v.recordSpend({ token: USDC, amount: "9", to: A1, mode: "A", approvalId: "0xb", ts: now - 400 * 86400 });
    expect(v.setPolicy({ ...clone(v.policy()), budgets: [{ id: "food", contacts: ["contact:bob"], category: "groceries", token: USDC, amount: "100", start: day(now - 60 * 86400), end: day(now + 5 * 86400) }] }).ok).toBe(true);
    v.applyRetention();
    expect(v.spentSince(USDC, 0)).toBe(7n);   // 40 days old: kept for the window; 400 days old: gone
  });
});

describe("policy changes", () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const sign = (acct: typeof owner, p: PolicyDoc) => acct.signMessage({ message: policyChangeMessage(p) });

  it("narrowing needs no signature, and versions increment", () => {
    v = openVault();
    const p = clone(v.policy());
    p.perTxCap[USDC] = "1000000";
    p.chainIds = [];
    p.contracts = [p.contracts[0]!];
    p.approvalTtlSeconds = 60;
    p.lookalike = { prefix: 2, suffix: 2 };
    expect(v.setPolicy(p)).toEqual({ ok: true });
    expect(v.policy().perTxCap[USDC]).toBe("1000000");
    expect(v.policyVersion().version).toBe(2);
  });

  it("each widening dimension is rejected without signature (even with owner set)", () => {
    v = openVault();
    v.setOwner(owner.address);
    const base = v.policy();
    const muts: ((p: PolicyDoc) => void)[] = [
      (p) => { p.perTxCap[USDC] = "50000001"; },
      (p) => { delete p.dailyCap[USDC]; },
      (p) => { p.newRecipientCap[ETH] = "20000000000000001"; },
      (p) => { p.chainIds.push(1); },
      (p) => { p.tokens.push({ symbol: "X", address: A1, decimals: 18 }); },
      (p) => { p.contracts.push({ address: A1, selectors: [] }); },
      (p) => { p.contracts[0]!.selectors.push("0x095ea7b3"); },
      (p) => { p.lookalike.prefix = 4; },
      (p) => { p.lookalike.suffix = 5; },
      (p) => { p.approvalTtlSeconds = 121; },
      (p) => { p.grant.maxExpirySeconds = "7776001"; },
      (p) => { p.grant.maxPeriodSeconds = "2592001"; },
      (p) => { p.siwe.maxValiditySeconds = 601; },
      (p) => { p.maxGas = "500001"; },
      (p) => { p.maxFeeWei = "2000000000000001"; },
    ];
    for (const m of muts) {
      const p = clone(base);
      m(p);
      const r = v.setPolicy(p);
      expect(r.ok, JSON.stringify(r)).toBe(false);
    }
    expect(v.policyVersion().version).toBe(1);
  });

  it("widening accepted with valid owner signature; sig stored", async () => {
    v = openVault();
    v.setOwner(owner.address);
    const p = clone(v.policy());
    p.perTxCap[USDC] = "75000000";
    const sig = await sign(owner, p);
    expect(recoverSync(policyChangeMessage(p), sig)).toBe(owner.address.toLowerCase());
    expect(await recoverMessageAddress({ message: policyChangeMessage(p), signature: sig })).toBe(owner.address);
    expect(v.setPolicy(p, sig)).toEqual({ ok: true });
    expect(v.policy().perTxCap[USDC]).toBe("75000000");
    expect(v.policyVersion().ownerSig).toBe(sig);
  });

  it("widening rejected with other key's signature or signature over different JSON", async () => {
    v = openVault();
    v.setOwner(owner.address);
    const p = clone(v.policy());
    p.perTxCap[USDC] = "75000000";
    const other = privateKeyToAccount(generatePrivateKey());
    expect(v.setPolicy(p, await sign(other, p)).ok).toBe(false);
    const different = clone(p);
    different.perTxCap[USDC] = "60000000";
    expect(v.setPolicy(p, await sign(owner, different)).ok).toBe(false);
    expect(v.setPolicy(p, "0x1234" as Hex).ok).toBe(false);
    expect(v.policy().perTxCap[USDC]).toBe("50000000");
  });

  it("widening rejected when no owner is set; malformed policy rejected", async () => {
    v = openVault();
    const p = clone(v.policy());
    p.maxGas = "600000";
    expect(v.setPolicy(p, await sign(owner, p)).ok).toBe(false);
    expect(v.setPolicy({ ...p, maxGas: "abc" }).ok).toBe(false);
  });

  it("owner change requires current owner's signature", async () => {
    v = openVault();
    expect(v.setOwner(owner.address)).toEqual({ ok: true });
    const n = privateKeyToAccount(generatePrivateKey());
    expect(v.setOwner(n.address).ok).toBe(false);
    const bad = await n.signMessage({ message: ownerChangeMessage(n.address) });
    expect(v.setOwner(n.address, bad).ok).toBe(false);
    const good = await owner.signMessage({ message: ownerChangeMessage(n.address) });
    expect(v.setOwner(n.address, good)).toEqual({ ok: true });
    expect(v.owner()).toBe(n.address.toLowerCase());
  });

  it("switchAccount: the new account proves it holds the key, and the current owner agrees", async () => {
    v = openVault();
    v.setOwner(owner.address);
    const n = privateKeyToAccount(generatePrivateKey());
    const claim = await n.signMessage({ message: accountClaimMessage(n.address) });
    expect(v.switchAccount(n.address, claim).ok).toBe(false);   // current owner has not agreed
    const ownerSig = await owner.signMessage({ message: ownerChangeMessage(n.address) });
    // the owner-change signature cannot stand in for the claim, nor the other way round
    expect(v.switchAccount(n.address, ownerSig, ownerSig).ok).toBe(false);
    expect(v.switchAccount(n.address, claim, claim).ok).toBe(false);
    expect(v.switchAccount(n.address, claim, ownerSig)).toEqual({ ok: true });
    expect(v.owner()).toBe(n.address.toLowerCase());
    expect(v.setting("account")).toBe(n.address.toLowerCase());
  });

  it("switchAccount: a launcher-generated demo owner can be replaced with the new account's signature alone", async () => {
    v = openVault();
    v.setOwner(owner.address); v.markOwnerGenerated();
    expect(v.ownerGenerated()).toBe(true);
    const n = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    expect(v.switchAccount(n.address, await other.signMessage({ message: accountClaimMessage(n.address) })).ok).toBe(false);
    expect(v.switchAccount(n.address, await n.signMessage({ message: accountClaimMessage(n.address) }))).toEqual({ ok: true });
    expect(v.ownerGenerated()).toBe(false);   // a real account now: the next switch needs its signature
    const m = privateKeyToAccount(generatePrivateKey());
    expect(v.switchAccount(m.address, await m.signMessage({ message: accountClaimMessage(m.address) })).ok).toBe(false);
  });
});

describe("retention (store only what is needed, README 'What we store and why')", () => {
  const D = 86400;
  const now = 2_000_000_000;
  const perm = (id: string, o: Partial<{ expiryTs: number; revoked: boolean }> = {}) => ({
    id, delegate: A1, payee: A2, token: USDC, periodAmount: "5", periodSeconds: D, startTs: now - 10 * D,
    expiryTs: o.expiryTs ?? now + 10 * D, delegationJson: '{"delegate":"0x1","signature":"0xsig"}', revoked: o.revoked ?? false, createdAt: now - 10 * D,
  });

  it("every table in contracts/vault.sql has a documented retention rule", () => {
    v = openVault();
    const tables = ((v as any).db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name).sort();
    expect(tables).toEqual(Object.keys(RETENTION).sort());
  });

  it("memos older than memo_retention_days are deleted on open; 0 = memos are never stored", () => {
    let t = now - 40 * D;
    v = openVault({ now: () => t });
    v.addMemo("0xold", "old dinner");
    t = now - D;
    v.addMemo("0xnew", "new dinner");
    v.close();
    t = now;
    v = openVault({ now: () => t });
    expect(v.memos().map((m) => m.text)).toEqual(["new dinner"]);
    v.setSetting("memo_retention_days", "0");
    v.applyRetention();
    expect(v.memos()).toEqual([]);
    v.addMemo("0xz", "not stored");
    expect(v.memos()).toEqual([]);
  });

  it("deleteMemos removes one memo by id or all of them", () => {
    v = openVault();
    v.addMemo(null, "a"); v.addMemo(null, "b"); v.addMemo(null, "c");
    const [c] = v.memos();
    expect(v.deleteMemos(c!.id)).toBe(1);
    expect(v.memos().map((m) => m.text)).toEqual(["b", "a"]);
    expect(v.deleteMemos()).toBe(2);
    expect(v.memos()).toEqual([]);
  });

  it("revoked/expired permissions lose the signed delegation; terms are deleted audit_retention_days after expiry", () => {
    let t = now;
    v = openVault({ now: () => t });
    v.savePermission(perm("perm:active"));
    v.savePermission(perm("perm:revoked"));
    v.savePermission(perm("perm:expired", { expiryTs: now - D }));
    v.savePermission(perm("perm:ancient", { expiryTs: now - 31 * D }));
    v.revokePermission("perm:revoked");
    v.applyRetention();
    const byId = Object.fromEntries(v.permissions().map((p) => [p.id, p]));
    expect(byId["perm:active"]!.delegationJson).toContain("0xsig");
    expect(byId["perm:revoked"]!.delegationJson).toBe("{}");
    expect(byId["perm:revoked"]!.revoked).toBe(true);
    expect(byId["perm:expired"]!.delegationJson).toBe("{}");
    expect(byId["perm:expired"]!.payee).toBe(A2); // terms kept for the settings list / audit
    expect(byId["perm:ancient"]).toBeUndefined();
  });

  it("SIWE nonces are kept until the message expires, so a replay inside the window is still refused", () => {
    let t = now;
    v = openVault({ now: () => t });
    expect(v.useSiweNonce("nonce0001", "example.com", now + 600)).toBe(true);
    expect(v.useSiweNonce("legacy001", "example.com")).toBe(true); // no expiry known: kept 1 day
    t = now + 599;
    expect(v.useSiweNonce("nonce0001", "example.com", now + 600)).toBe(false);
    t = now + 601;
    v.applyRetention();
    const left = ((v as any).db.prepare("SELECT nonce FROM siwe_nonces").all() as { nonce: string }[]).map((r) => r.nonce);
    expect(left).toEqual(["legacy001"]);
    t = now + D + 1;
    v.applyRetention();
    expect((v as any).db.prepare("SELECT count(*) AS n FROM siwe_nonces").get().n).toBe(0);
  });

  it("V-044: a payment can carry the user's own category; a bad one is refused; an old ledger is migrated", () => {
    v = openVault();
    v.recordSpend({ token: USDC, amount: "5000000", to: A1, mode: "A", approvalId: "0xaa", category: "  Groceries " });
    v.recordSpend({ token: USDC, amount: "2000000", to: A2, mode: "A", approvalId: "0xbb" });
    expect(v.ledger().map((l) => [l.approvalId, l.category])).toEqual([["0xbb", null], ["0xaa", "groceries"]]);    // stored lower case; none = null
    for (const bad of ["", "x".repeat(31), "gro;ceries", "<b>"]) expect(() => v!.recordSpend({ token: USDC, amount: "1", to: A1, mode: "A", approvalId: "0xcc", category: bad }), bad).toThrow(/category/);
    // a ledger from before V-044 (no category column) gets the column on open and keeps its rows
    (v as any).db.exec("DROP TABLE spend_ledger; CREATE TABLE spend_ledger (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, token TEXT NOT NULL, amount TEXT NOT NULL, to_address TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('A','B')), approval_id TEXT NOT NULL, tx_hash TEXT, kind TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','swap')))");
    (v as any).db.prepare("INSERT INTO spend_ledger(ts,token,amount,to_address,mode,approval_id) VALUES(?,?,?,?,?,?)").run(Math.floor(Date.now() / 1000), USDC, "7", A1, "A", "0xdd");
    v.close();
    v = openVault();
    expect(v.ledger().map((l) => [l.approvalId, l.amount, l.category])).toEqual([["0xdd", "7", null]]);
    v.recordSpend({ token: USDC, amount: "9", to: A1, mode: "A", approvalId: "0xee", category: "rent" });
    expect(v.ledger()[0]!.category).toBe("rent");
  });

  it("an existing vault without siwe_nonces.expires_at is migrated on open", () => {
    v = openVault();
    (v as any).db.exec("DROP TABLE siwe_nonces; CREATE TABLE siwe_nonces (nonce TEXT PRIMARY KEY, domain TEXT NOT NULL, ts INTEGER NOT NULL);");
    v.close();
    v = openVault();
    expect(v.useSiweNonce("abcd1234", "example.com", 9_999_999_999)).toBe(true);
  });

  it("old policy versions are deleted after audit_retention_days; the current one always stays", () => {
    let t = now - 40 * D;
    v = openVault({ now: () => t });
    const p = v.policy();
    const tighter = clone(p); tighter.maxGas = "400000";
    expect(v.setPolicy(tighter).ok).toBe(true); // v2 at now-40d
    t = now;
    v.applyRetention();
    expect(((v as any).db.prepare("SELECT version FROM policy").all() as { version: number }[]).map((r) => r.version)).toEqual([2]);
    expect(v.policy().maxGas).toBe("400000");
  });

  it("audit logs older than audit_retention_days are pruned on open", () => {
    mkdirSync(join(home, "logs"), { recursive: true });
    const old = join(home, "logs", "audit-2020-01-01.jsonl");
    writeFileSync(old, "x");
    const tt = new Date(Date.now() - 40 * 86400_000);
    utimesSync(old, tt, tt);
    v = openVault();
    expect(existsSync(old)).toBe(false);
  });
});

describe("misc", () => {
  it("siwe nonce reuse rejected", () => {
    v = openVault();
    expect(v.useSiweNonce("abcd1234", "example.com")).toBe(true);
    expect(v.useSiweNonce("abcd1234", "example.com")).toBe(false);
  });
  it("memos and permissions round-trip", () => {
    v = openVault();
    v.addMemo("0xa", "rent");
    expect(v.memos()[0]).toMatchObject({ approvalId: "0xa", text: "rent" });
    const perm = { id: "perm:p", delegate: A1, payee: A2, token: USDC, periodAmount: "5", periodSeconds: 86400, startTs: 1, expiryTs: 2, delegationJson: "{}", revoked: false, createdAt: 3 } as const;
    v.savePermission(perm);
    expect(v.permissions()[0]).toEqual(perm);
    v.revokePermission("perm:p");
    expect(v.permissions()[0]!.revoked).toBe(true);
  });
  it("V-015/V-033: agent permissions round-trip; the old agent_spend flag is never read back (no permission is agent-spendable); an old vault is migrated", () => {
    v = openVault();
    // active (far-future expiry): an expired row would be deleted by retention on open (V-020)
    const base = { delegate: A1, payee: A2, token: USDC, periodAmount: "5", periodSeconds: 86400, startTs: 1, expiryTs: 4_000_000_000, delegationJson: "{}", revoked: false, createdAt: 3 } as const;
    v.savePermission({ ...base, id: "perm:a", source: "agent", agentSpend: true } as any);   // V-033: ignored on write
    v.savePermission({ ...base, id: "perm:b", source: "agent" });
    v.savePermission({ ...base, id: "perm:c", agentSpend: true } as any);
    // a row a V-015 build left with agent_spend=1: still not agent-spendable
    (v as any).db.prepare("UPDATE permissions SET agent_spend=1 WHERE id='perm:b'").run();
    const ps = v.permissions();
    expect(ps.find((p) => p.id === "perm:a")).toEqual({ ...base, id: "perm:a", source: "agent" });
    expect(ps.find((p) => p.id === "perm:b")).toEqual({ ...base, id: "perm:b", source: "agent" });
    expect(ps.find((p) => p.id === "perm:c")).toEqual({ ...base, id: "perm:c" });
    // simulate a pre-V-015 vault: drop the two columns, keep an old row, reopen
    const db = (v as any).db;
    db.exec("DELETE FROM permissions; ALTER TABLE permissions DROP COLUMN agent_spend; ALTER TABLE permissions DROP COLUMN source");
    db.prepare("INSERT INTO permissions(id,delegate,payee,token,period_amount,period_seconds,start_ts,expiry_ts,delegation_json,revoked,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run("perm:old", A1, A2, USDC, "5", 86400, 1, 4_000_000_000, "{}", 0, 3);
    v.close();
    v = openVault();
    expect(v.permissions()).toEqual([{ ...base, id: "perm:old" }]);
    v.savePermission({ ...base, id: "perm:new", source: "agent" });
    expect(v.permissions().find((p) => p.id === "perm:new")).toEqual({ ...base, id: "perm:new", source: "agent" });
  });
  it("purgeOldAuditLogs", () => {
    mkdirSync(join(home, "logs"));
    const old = join(home, "logs", "audit-2020-01-01.jsonl");
    const fresh = join(home, "logs", "audit-2099-01-01.jsonl");
    writeFileSync(old, "x"); writeFileSync(fresh, "y");
    const t = new Date(Date.now() - 40 * 86400_000);
    utimesSync(old, t, t);
    expect(purgeOldAuditLogs(30)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
  it("deleteAll removes db, wal/shm, logs, keys", () => {
    v = openVault();
    v.addContact({ label: "Z", address: A1 });
    setSecret(SESSION_KEY_ACCOUNT, "sess");
    setSecret(CLOUD_MODEL_ACCOUNT, JSON.stringify({ provider: "anthropic", model: "m", apiKey: "sk-test" }));   // V-050
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "logs", "audit-x.jsonl"), "z");
    mkdirSync(join(home, "helios"), { recursive: true }); writeFileSync(join(home, "helios", "cache"), "c");
    mkdirSync(join(home, "dev"), { recursive: true }); writeFileSync(join(home, "dev", "user.key"), "k");
    v.deleteAll();
    expect(existsSync(join(home, "helios"))).toBe(false);
    expect(existsSync(join(home, "dev"))).toBe(false);
    expect(existsSync(Vault.dbPath())).toBe(false);
    expect(existsSync(Vault.dbPath() + "-wal")).toBe(false);
    expect(existsSync(Vault.dbPath() + "-shm")).toBe(false);
    expect(existsSync(join(home, "logs"))).toBe(false);
    expect(getSecret(VAULT_KEY_ACCOUNT)).toBeNull();
    expect(getSecret(SESSION_KEY_ACCOUNT)).toBeNull();
    expect(getSecret(CLOUD_MODEL_ACCOUNT)).toBeNull();
    expect(readdirSync(join(home, "keys"))).toEqual([]);
  });
  it("real OS keychain probe (informational)", () => {
    const r = probeRealKeychain();
    console.log("REAL KEYCHAIN:", JSON.stringify(r));
    expect(typeof r.ok).toBe("boolean");
  });
});

describe("expenses (semantic layer)", () => {
  it("stores base-unit amounts, filters by range / token / category / contact, never purges old rows, rejects bad input", () => {
    v = openVault({ now: () => 2_000_000_000 });
    v.addExpense({ day: "2020-01-05", token: USDC, amount: "5000000", category: "Groceries" });   // far older than the 30-day ledger window
    v.addExpense({ day: "2026-12-03", token: USDC, amount: "12340000", category: "groceries", contactId: "contact:bob" });
    v.addExpense({ day: "2026-12-04", token: ETH, amount: "1", category: "groceries" });
    v.addExpense({ day: "2027-01-01", token: USDC, amount: "9", category: "rent" });
    v.close(); v = openVault({ now: () => 2_000_000_000 });   // reopen: the ledger purge runs, expenses survive
    expect(v.expenses({ start: "2020-01-01", end: "2020-12-31" })).toHaveLength(1);
    expect(v.expenses({ start: "2026-12-01", end: "2026-12-31", token: USDC, category: "GROCERIES" }).map((r) => r.amount)).toEqual(["12340000"]);
    expect(v.expenses({ start: "2026-12-01", end: "2026-12-31", contactId: "contact:bob" })).toHaveLength(1);
    expect(v.expenses({ start: "2026-12-01", end: "2027-01-31" })).toHaveLength(3);
    for (const bad of [{ day: "2026-12-03", amount: "0" }, { day: "2026-12-03", amount: "1.5" }, { day: "2026-12-03", amount: "-1" }, { day: "yesterday", amount: "1" }])
      expect(() => v!.addExpense({ token: USDC, ...bad }), JSON.stringify(bad)).toThrow();
  });
});

describe("schedules (scheduled payments, V-031)", () => {
  const S = { id: "sched:alice-ab12", permissionId: "perm:alice-ab12", amount: "1000000", intervalSeconds: 86400, nextDue: 2_000_000_100, lastRun: null, lastTx: null, lastAttempt: null, attempts: 0, missed: 0, lastCode: null, enabled: true, createdAt: 2_000_000_000 };
  it("stores, updates, lists in creation order, survives a reopen of the encrypted vault, deletes; refuses a non-base-unit amount and a too-short interval", () => {
    v = openVault({ now: () => 2_000_000_000 });
    // a schedule lives and dies with its permission (retention removes orphans), so give each one a real permission row
    for (const id of ["perm:alice-ab12", "perm:bob-0001"]) v.savePermission({ id, delegate: A1, payee: A2, token: USDC, periodAmount: "5000000", periodSeconds: 86400, startTs: 1_990_000_000, expiryTs: 2_100_000_000, delegationJson: '{"delegate":"0x1","signature":"0xsig"}', revoked: false, createdAt: 1_990_000_000 });
    v.saveSchedule(S); v.saveSchedule({ ...S, id: "sched:bob-0001", permissionId: "perm:bob-0001", createdAt: 2_000_000_001 });
    v.saveSchedule({ ...S, lastRun: 2_000_000_100, lastTx: "0x" + "ab".repeat(32), nextDue: 2_000_086_500, enabled: false, missed: 2, lastCode: "BUDGET_EXCEEDED" });   // update by id
    v.close(); v = openVault({ now: () => 2_000_000_000 });
    expect(v.schedules().map((x) => x.id)).toEqual(["sched:alice-ab12", "sched:bob-0001"]);
    expect(v.schedules()[0]).toMatchObject({ lastRun: 2_000_000_100, nextDue: 2_000_086_500, enabled: false, missed: 2, lastCode: "BUDGET_EXCEEDED", amount: "1000000" });
    v.deleteSchedule("sched:alice-ab12");
    expect(v.schedules().map((x) => x.id)).toEqual(["sched:bob-0001"]);
    // an orphan (its permission is gone) is removed by retention
    v.saveSchedule({ ...S, id: "sched:orphan-0001", permissionId: "perm:gone-0000" });
    v.applyRetention();
    expect(v.schedules().map((x) => x.id)).toEqual(["sched:bob-0001"]);
    for (const bad of [{ amount: "0" }, { amount: "1.5" }, { amount: "-1" }, { intervalSeconds: 60 }])
      expect(() => v!.saveSchedule({ ...S, id: "sched:bad", ...bad }), JSON.stringify(bad)).toThrow();
  });
  it("V-033: the approval whose bound terms created a schedule round-trips; absent stays absent; a pre-V-033 vault gains the column", () => {
    v = openVault({ now: () => 2_000_000_000 });
    v.savePermission({ id: "perm:alice-ab12", delegate: A1, payee: A2, token: USDC, periodAmount: "5000000", periodSeconds: 86400, startTs: 1_990_000_000, expiryTs: 2_100_000_000, delegationJson: "{}", revoked: false, createdAt: 1_990_000_000 });
    const AID = "0x" + "cd".repeat(32);
    v.saveSchedule({ ...S, approvalId: AID });
    v.saveSchedule({ ...S, id: "sched:manual-0001" });
    v.close(); v = openVault({ now: () => 2_000_000_000 });
    expect(v.schedules().find((x) => x.id === S.id)).toEqual({ ...S, approvalId: AID });
    expect(v.schedules().find((x) => x.id === "sched:manual-0001")).toEqual({ ...S, id: "sched:manual-0001" });
    // a vault from before V-033: no approval_id column; reopening adds it and keeps the rows
    const db = (v as any).db;
    db.exec("ALTER TABLE schedules DROP COLUMN approval_id");
    v.close(); v = openVault({ now: () => 2_000_000_000 });
    expect(v.schedules().map((x) => x.id).sort()).toEqual(["sched:alice-ab12", "sched:manual-0001"]);
    expect(v.schedules().every((x) => x.approvalId === undefined)).toBe(true);
    v.saveSchedule({ ...S, approvalId: AID });
    expect(v.schedules().find((x) => x.id === S.id)!.approvalId).toBe(AID);
  });
});

describe("policy.budgets (per-payee allowances)", () => {
  const B = { id: "bob-food", contact: "contact:bob", token: USDC, amount: "100000000", periodDays: 30, label: "groceries" };
  it("validates shape; adding a budget narrows (no signature), loosening one needs the owner", () => {
    v = openVault();
    const base = v.policy();
    expect(v.setPolicy({ ...clone(base), budgets: [B] })).toEqual({ ok: true });   // only adds a CONFIRM: narrowing
    expect(v.policy().budgets).toEqual([B]);
    const cur = v.policy();
    for (const [what, next] of [
      ["raised", { ...B, amount: "100000001" }], ["refills faster", { ...B, periodDays: 29 }], ["retargeted", { ...B, contact: "contact:carol" }], ["retargeted", { ...B, token: ETH }],
    ] as const) {
      const r = v.setPolicy({ ...clone(cur), budgets: [next as any] });
      expect(r.ok, what).toBe(false);
      expect(r.reason).toMatch(/requires/);
    }
    expect(v.setPolicy({ ...clone(cur), budgets: [] }).ok).toBe(false);             // removing one loosens
    expect(v.setPolicy({ ...clone(cur), budgets: [{ ...B, amount: "50000000", periodDays: 30 }] }).ok).toBe(true);   // smaller: fine
    expect(v.setPolicy({ ...clone(v.policy()), budgets: [{ ...B, amount: "50000000", periodDays: 30 }, { ...B, id: "second", contact: "contact:carol" }] }).ok).toBe(true);
  });
  it("V-042: category budgets (members, fixed window, hard): narrowing is free, loosening needs the owner", () => {
    v = openVault();
    const C = { id: "food", category: "groceries", contacts: ["contact:ram", "contact:veg"], token: ETH, amount: "5000000000000000000", start: "2026-12-01", end: "2026-12-31" };
    expect(v.setPolicy({ ...clone(v.policy()), budgets: [C] })).toEqual({ ok: true });
    const cur = v.policy();
    for (const [what, next] of [
      ["member removed", { ...C, contacts: ["contact:ram"] }], ["category", { ...C, category: "food" }], ["soft", { ...C, hard: false }],
      ["start later", { ...C, start: "2026-12-02" }], ["end earlier", { ...C, end: "2026-12-30" }], ["to rolling", (({ start, end, ...r }) => ({ ...r, periodDays: 30 }))(C)],
    ] as const) {
      const r = v.setPolicy({ ...clone(cur), budgets: [next as any] });
      if (what === "soft") { expect(r.ok, what).toBe(true); continue; }   // hard was never set: unchanged
      expect(r.ok, what).toBe(false);
      expect(r.reason).toMatch(/requires/);
    }
    for (const next of [{ contacts: [...C.contacts, "contact:shop"] }, { hard: true }, { end: "2027-01-15" }, { amount: "1" }]) {
      expect(v.setPolicy({ ...clone(v.policy()), budgets: [{ ...(v.policy().budgets![0]), ...next }] }).ok, JSON.stringify(next)).toBe(true);
    }
    expect(v.setPolicy({ ...clone(v.policy()), budgets: [{ ...v.policy().budgets![0], hard: false }] }).ok).toBe(false);   // hard -> soft loosens
    for (const bad of [{ ...C, contacts: [] }, { ...C, contacts: ["contact:ram", "contact:ram"] }, { ...C, contact: "contact:ram" }, { ...C, category: "Groceries!" },
      { ...C, end: "2026-11-30" }, { ...C, start: "2026-02-30" }, { ...C, periodDays: 30 }, { ...C, start: "2026-01-01", end: "2027-01-02" }, { ...C, hard: "yes" }, { ...C, addresses: [] }])
      expect(validatePolicy({ ...clone(cur), budgets: [bad] }), JSON.stringify(bad)).not.toBeNull();
  });
  it("rejects malformed budgets", () => {
    v = openVault();
    const base = v.policy();
    for (const bad of [
      { ...B, id: "Bad Id" }, { ...B, contact: "alice" }, { ...B, token: "0xabc" }, { ...B, token: "0x1111111111111111111111111111111111111111" }, { ...B, amount: "0" }, { ...B, amount: "-1" },
      { ...B, periodDays: 0 }, { ...B, periodDays: 367 }, { ...B, periodDays: 1.5 }, { ...B, label: "" }, { ...B, label: "x\u0007" }, { ...B, address: "0x" + "1".repeat(40) }, { ...B, extra: 1 },
    ]) expect(v.setPolicy({ ...clone(base), budgets: [bad as any] }).ok, JSON.stringify(bad)).toBe(false);
    expect(v.setPolicy({ ...clone(base), budgets: [B, B] }).ok).toBe(false);          // duplicate id
    expect(v.setPolicy({ ...clone(base), budgets: "x" as any }).ok).toBe(false);
  });
});
