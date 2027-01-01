import Database from "better-sqlite3-multiple-ciphers";
import canonicalize from "canonicalize";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Address, Contact, ExpenseRow, Hex, LedgerKind, Prov, Schedule, StandingPermission, VaultApi } from "@quayline/shared";
import { budgetsKeepSince, normalizeCategory } from "@quayline/shared";
import {
  CLOUD_MODEL_ACCOUNT, SESSION_KEY_ACCOUNT, VAULT_KEY_ACCOUNT, alHome, deleteSecret, getOrCreateVaultKey,
} from "./keychain.ts";
import { accountClaimMessage, ownerChangeMessage, policyChangeMessage, recoverSync, validatePolicy, wideningReasons, type PolicyDoc } from "./policy.ts";

const chain = JSON.parse(readFileSync(new URL("../../../contracts/chain.json", import.meta.url), "utf8"));
const SCHEMA_SQL = readFileSync(new URL("../../../contracts/vault.sql", import.meta.url), "utf8");
const LEDGER_WINDOW_S = 30 * 24 * 3600;
const DAY_S = 86400;
/** SIWE nonces stored before the expires_at column existed are kept this long (longer than any sane validity window). */
const LEGACY_NONCE_KEEP_S = DAY_S;

/** What each vault table holds and when its rows go away (README "What we store and why"). Every table in
 *  contracts/vault.sql must be listed; vault.test.ts enforces it. `applyRetention()` implements the rules. */
export const RETENTION: Record<string, string> = {
  meta: "schema version, owner address and whether the launcher generated it; until delete-all",
  contacts: "until the user deletes the contact",
  memos: "memo_retention_days (default 30; 0 = memos are not stored), or until the user deletes them",
  policy: "current version kept; older versions deleted after audit_retention_days",
  settings: "until changed",
  spend_ledger: "rolling 30 days (daily-cap tracking); longer only while a budget window needs it (at most 366 days, V-042)",
  permissions: "active: until expiry; revoked/expired: signed delegation dropped at once, terms row deleted audit_retention_days after expiry",
  siwe_nonces: "until the sign-in message expires (replay window), then deleted",
  schedules: "until the user deletes the schedule; deleted with its permission (an orphaned schedule is removed on open and daily)",
  expenses: "until the user deletes them (expense records the user entered for lookups); removed by delete-all",
};
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const PROVS = ["ADDRESS_BOOK", "ENS_VERIFIED", "UNTRUSTED"];

/** Contact id convention: the STORED id is the full `contact:<slug>` (what the planner emits and the orchestrator matches
 *  verbatim). slug = ASCII [a-z0-9-], at most 32 chars (intent.schema.json grammar `^contact:[a-z0-9_-]{1,32}$`); a clash
 *  gets a 4-hex suffix. */
export function makeContactId(label: string, existing: ReadonlySet<string> = new Set()): string {
  let slug = label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  if (!slug) slug = "x";
  let id = `contact:${slug}`;
  for (let n = 0; existing.has(id); n++) id = `contact:${slug.slice(0, 27)}-${(Date.now() + n).toString(16).slice(-4)}`;
  return id;
}

export function defaultPolicy(): PolicyDoc {
  const tok = (s: string) => chain.tokens.find((t: any) => t.symbol === s);
  const eth = tok("ETH").address.toLowerCase();
  const usdc = tok("USDC").address.toLowerCase();
  const U = (n: number) => String(n * 10 ** 6);
  const E = (wei: string) => wei;
  return {
    chainIds: [chain.chainId],
    tokens: chain.tokens.map((t: any) => ({ symbol: t.symbol, address: t.address.toLowerCase(), decimals: t.decimals })),
    perTxCap: { [usdc]: U(50), [eth]: E("100000000000000000") },
    dailyCap: { [usdc]: U(100), [eth]: E("200000000000000000") },
    newRecipientCap: { [usdc]: U(10), [eth]: E("20000000000000000") },
    maxFeeWei: "2000000000000000",
    maxGas: "500000",
    contracts: [
      { address: usdc as Address, selectors: [chain.selectors.transfer] },
      {
        address: chain.delegation.DelegationManager.toLowerCase() as Address,
        selectors: [chain.selectors.redeemDelegations, chain.selectors.disableDelegation],
      },
    ],
    lookalike: { prefix: 3, suffix: 4 },
    approvalTtlSeconds: 120,
    grant: { maxPeriodSeconds: String(30 * 86400), maxExpirySeconds: String(90 * 86400) },
    siwe: { maxValiditySeconds: 600 },
  };
}

export interface OpenOptions { now?: () => number }

const nfkc = (s: string) => s.normalize("NFKC");

export class Vault implements VaultApi {
  private db: Database.Database;
  private closed = false;
  private now: () => number;

  constructor(opts: OpenOptions = {}) {
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    const home = alHome();
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const key = getOrCreateVaultKey();
    this.db = new Database(Vault.dbPath());
    try {
      this.db.pragma("cipher='sqlcipher'");
      this.db.pragma(`key="x'${key}'"`);
      this.db.prepare("SELECT count(*) FROM sqlite_master").get(); // fails if key is wrong
    } catch (e) {
      this.db.close();
      throw new Error(`cannot open vault (wrong key or corrupt file): ${(e as Error).message}`);
    }
    this.db.pragma("journal_mode=WAL");
    this.db.exec(SCHEMA_SQL);
    migratePermissions(this.db);
    this.db.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES('schema_version','1')").run();
    for (const [k, v] of [["personal_data_to_local_model", "1"], ["remote_model", "0"], ["audit_retention_days", "30"], ["memo_retention_days", "30"]])
      this.db.prepare("INSERT OR IGNORE INTO settings(k,v) VALUES(?,?)").run(k, v);
    if (!this.db.prepare("SELECT 1 FROM policy").get())
      this.db.prepare("INSERT INTO policy(version,json,owner_sig,created_at) VALUES(1,?,NULL,?)").run(canonicalize(defaultPolicy()), this.now());
    const nonceCols = this.db.prepare("PRAGMA table_info(siwe_nonces)").all() as { name: string }[];
    if (!nonceCols.some((c) => c.name === "expires_at")) this.db.exec("ALTER TABLE siwe_nonces ADD COLUMN expires_at INTEGER");
    this.applyRetention();
  }

  private days(k: string, def: number): number {
    const n = Number(this.setting(k));
    return Number.isInteger(n) && n >= 0 ? n : def;
  }

  /** Delete everything past its retention rule (see RETENTION). Runs on open; the orchestrator also runs it daily.
   *  Also prunes audit-*.jsonl older than audit_retention_days. Returns the number of rows/files removed per item. */
  applyRetention(): Record<string, number> {
    const now = this.now();
    const auditDays = this.days("audit_retention_days", 30) || 30;
    const memoDays = this.days("memo_retention_days", 30);
    const out: Record<string, number> = {};
    const run = (k: string, sql: string, ...args: unknown[]) => { out[k] = (out[k] ?? 0) + this.db.prepare(sql).run(...args).changes; };
    // V-042: a budget with a longer or fixed window keeps the ledger rows it counts (at most BUDGET_MAX_DAYS back).
    const keep = Math.min(now - LEDGER_WINDOW_S, budgetsKeepSince(this.policy().budgets, now) ?? Infinity);
    run("spend_ledger", "DELETE FROM spend_ledger WHERE ts < ?", keep);
    if (memoDays === 0) run("memos", "DELETE FROM memos");
    else run("memos", "DELETE FROM memos WHERE created_at < ?", now - memoDays * DAY_S);
    // Revoked or expired permissions: the signed delegation is no longer needed (nothing can redeem or revoke it), keep terms only.
    run("permissions", "UPDATE permissions SET delegation_json='{}' WHERE (revoked=1 OR expiry_ts <= ?) AND delegation_json <> '{}'", now);
    run("permissions", "DELETE FROM permissions WHERE expiry_ts < ?", now - auditDays * DAY_S);
    run("schedules", "DELETE FROM schedules WHERE permission_id NOT IN (SELECT id FROM permissions)");
    run("siwe_nonces", "DELETE FROM siwe_nonces WHERE COALESCE(expires_at, ts + ?) < ?", LEGACY_NONCE_KEEP_S, now);
    run("policy", "DELETE FROM policy WHERE version < (SELECT MAX(version) FROM policy) AND created_at < ?", now - auditDays * DAY_S);
    out.audit_logs = purgeOldAuditLogs(auditDays, now * 1000);
    return out;
  }

  static dbPath(): string {
    return join(alHome(), "vault.db");
  }

  // ---- contacts ----
  contacts(): Contact[] {
    return (this.db.prepare("SELECT * FROM contacts ORDER BY created_at, id").all() as any[]).map(rowToContact);
  }

  addContact(c: { id?: string; label: string; address: Address; prov?: Prov; ensName?: string; confirmed?: boolean }): Contact {
    if (!ADDR.test(c.address)) throw new Error("invalid address");
    const label = nfkc(c.label).trim();
    if (!label) throw new Error("empty label");
    const address = c.address.toLowerCase() as Address;
    let confirmed = c.confirmed ?? true;
    let prov: Prov = c.prov ?? (c.ensName ? "ENS_VERIFIED" : "ADDRESS_BOOK");
    if (prov === "UNTRUSTED") confirmed = false;
    if (!confirmed) prov = "UNTRUSTED"; // imported contacts are untrusted until confirmContact (PDF §14)
    if (!PROVS.includes(prov)) throw new Error(`invalid prov ${prov}`);
    const id = c.id ?? makeContactId(label, new Set(this.contacts().map((x) => x.id)));
    try {
      this.db
        .prepare("INSERT INTO contacts(id,label,address,prov,ens_name,confirmed,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, label, address, prov, c.ensName ?? null, confirmed ? 1 : 0, this.now());
    } catch (e) {
      if (/UNIQUE|PRIMARY/i.test((e as Error).message)) throw new Error("contact id or address already exists");
      throw e;
    }
    return rowToContact(this.db.prepare("SELECT * FROM contacts WHERE id=?").get(id));
  }

  removeContact(id: string): void {
    this.db.prepare("DELETE FROM contacts WHERE id=?").run(id);
  }

  confirmContact(id: string): void {
    const r = this.db
      .prepare("UPDATE contacts SET confirmed=1, prov=CASE WHEN ens_name IS NOT NULL THEN 'ENS_VERIFIED' ELSE 'ADDRESS_BOOK' END WHERE id=?")
      .run(id);
    if (r.changes === 0) throw new Error("no such contact");
  }

  // ---- memos ----
  /** No-op when memo_retention_days is 0 (the user chose not to keep memos). */
  addMemo(approvalId: string | null, text: string): void {
    if (this.days("memo_retention_days", 30) === 0) return;
    this.db.prepare("INSERT INTO memos(approval_id,text,created_at) VALUES(?,?,?)").run(approvalId, text, this.now());
  }
  memos(limit = 50) {
    return (this.db.prepare("SELECT id,approval_id,text,created_at FROM memos ORDER BY id DESC LIMIT ?").all(limit) as any[]).map((r) => ({
      id: r.id as number, approvalId: r.approval_id as string | null, text: r.text as string, createdAt: r.created_at as number,
    }));
  }
  /** Delete one memo (by id) or all memos (no id). Returns the number deleted. */
  deleteMemos(id?: number): number {
    return (id === undefined ? this.db.prepare("DELETE FROM memos").run() : this.db.prepare("DELETE FROM memos WHERE id=?").run(id)).changes;
  }

  // ---- owner & policy ----
  owner(): Address | undefined {
    return (this.db.prepare("SELECT v FROM meta WHERE k='owner'").get() as any)?.v;
  }

  /** Set once at onboarding; changing it requires a personal_sign over ownerChangeMessage(newOwner) by the current owner. */
  setOwner(address: Address, ownerSignature?: Hex): { ok: boolean; reason?: string } {
    if (!ADDR.test(address)) return { ok: false, reason: "invalid address" };
    const next = address.toLowerCase();
    const cur = this.owner();
    if (cur && cur !== next) {
      if (!ownerSignature) return { ok: false, reason: "changing owner requires a signature from the current owner" };
      if (recoverSync(ownerChangeMessage(next), ownerSignature) !== cur) return { ok: false, reason: "owner signature invalid" };
    }
    this.db.prepare("INSERT INTO meta(k,v) VALUES('owner',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(next);
    return { ok: true };
  }

  /** The launcher made the owner up for a local demo (a fresh key nobody holds in a wallet). Only scripts/dev-stack.ts sets this. */
  markOwnerGenerated(): void {
    this.db.prepare("INSERT INTO meta(k,v) VALUES('owner_generated','1') ON CONFLICT(k) DO UPDATE SET v=excluded.v").run();
  }
  ownerGenerated(): boolean {
    return (this.db.prepare("SELECT v FROM meta WHERE k='owner_generated'").get() as any)?.v === "1";
  }

  /**
   * Switch the wallet account from the UI: it becomes the owner (signs limit changes) and the account that pays.
   * `claimSignature`: the NEW account over accountClaimMessage (proves it is held). `ownerSignature`: the CURRENT owner over
   * ownerChangeMessage, needed unless the current owner is a launcher-generated demo key (nobody can sign with that one).
   */
  switchAccount(address: Address, claimSignature: Hex, ownerSignature?: Hex): { ok: boolean; reason?: string } {
    if (!ADDR.test(address)) return { ok: false, reason: "invalid address" };
    const next = address.toLowerCase();
    if (recoverSync(accountClaimMessage(next), claimSignature) !== next) return { ok: false, reason: "the signature is not from that account" };
    const cur = this.owner();
    if (cur && cur !== next && !this.ownerGenerated()) {
      if (!ownerSignature) return { ok: false, reason: "switching needs a signature from the current account too" };
      if (recoverSync(ownerChangeMessage(next), ownerSignature) !== cur) return { ok: false, reason: "the current account's signature is invalid" };
    }
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO meta(k,v) VALUES('owner',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(next);
      this.db.prepare("DELETE FROM meta WHERE k='owner_generated'").run();
      this.setSetting("account", next);
    })();
    return { ok: true };
  }

  policy(): PolicyDoc {
    return JSON.parse((this.db.prepare("SELECT json FROM policy ORDER BY version DESC LIMIT 1").get() as any).json);
  }
  policyVersion(): { version: number; ownerSig: string | null } {
    const r = this.db.prepare("SELECT version, owner_sig FROM policy ORDER BY version DESC LIMIT 1").get() as any;
    return { version: r.version, ownerSig: r.owner_sig };
  }

  setPolicy(next: PolicyDoc, ownerSignature?: Hex): { ok: boolean; reason?: string } {
    const bad = validatePolicy(next);
    if (bad) return { ok: false, reason: bad };
    const widened = wideningReasons(this.policy(), next);
    let sig: string | null = null;
    if (widened.length) {
      const owner = this.owner();
      if (!owner) return { ok: false, reason: `widening (${widened[0]}) requires an owner but none is set` };
      if (!ownerSignature) return { ok: false, reason: `widening requires owner signature: ${widened.join("; ")}` };
      if (recoverSync(policyChangeMessage(next), ownerSignature) !== owner)
        return { ok: false, reason: "owner signature does not match owner/policy" };
      sig = ownerSignature;
    }
    const v = this.policyVersion().version + 1;
    this.db.prepare("INSERT INTO policy(version,json,owner_sig,created_at) VALUES(?,?,?,?)").run(v, canonicalize(next), sig, this.now());
    return { ok: true };
  }

  // ---- settings ----
  setting(k: string): string | undefined {
    return (this.db.prepare("SELECT v FROM settings WHERE k=?").get(k) as any)?.v;
  }
  setSetting(k: string, v: string): void {
    this.db.prepare("INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
  }

  // ---- ledger ----
  recordSpend(e: { token: Address; amount: string; to: Address; mode: "A" | "B"; approvalId: string; txHash?: string; ts?: number; kind?: LedgerKind; category?: string | null }): void {
    if (!/^(0|[1-9][0-9]*)$/.test(e.amount)) throw new Error("amount must be a decimal string");
    const category = e.category == null ? null : normalizeCategory(e.category);
    if (e.category != null && category === null) throw new Error("category must be 1-30 letters, digits, spaces, _ or -");
    this.db
      .prepare("INSERT INTO spend_ledger(ts,token,amount,to_address,mode,approval_id,tx_hash,kind,category) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(e.ts ?? this.now(), e.token.toLowerCase(), e.amount, e.to.toLowerCase(), e.mode, e.approvalId, e.txHash ?? null, e.kind ?? "payment", category);
  }
  spentSince(token: Address, sinceTs: number, to?: Address | Address[]): bigint {
    const tos = to === undefined ? null : (Array.isArray(to) ? to : [to]).map((a) => a.toLowerCase());
    if (tos && tos.length === 0) return 0n;
    const rows = (tos
      ? this.db.prepare(`SELECT amount FROM spend_ledger WHERE token=? AND ts>=? AND to_address IN (${tos.map(() => "?").join(",")})`).all(token.toLowerCase(), sinceTs, ...tos)
      : this.db.prepare("SELECT amount FROM spend_ledger WHERE token=? AND ts>=?").all(token.toLowerCase(), sinceTs)) as { amount: string }[];
    return rows.reduce((a, r) => a + BigInt(r.amount), 0n);
  }
  paymentsTo(to: Address): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger WHERE to_address=?").get(to.toLowerCase()) as { n: number }).n;
  }
  ledger(limit = 100) {
    return (this.db.prepare("SELECT * FROM spend_ledger ORDER BY ts DESC, id DESC LIMIT ?").all(limit) as any[]).map((r) => ({
      ts: r.ts as number, token: r.token as Address, amount: r.amount as string, to: r.to_address as Address,
      mode: r.mode as "A" | "B", approvalId: r.approval_id as string, txHash: r.tx_hash as string | null, kind: (r.kind ?? "payment") as LedgerKind, category: (r.category ?? null) as string | null,
    }));
  }

  // ---- expenses (semantic layer) ----
  addExpense(e: { day: string; token: Address; amount: string; category?: string | null; contactId?: string | null; note?: string | null }): number {
    if (!/^[1-9][0-9]*$/.test(e.amount)) throw new Error("amount must be a positive decimal string of base units");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.day)) throw new Error("day must be YYYY-MM-DD");
    const r = this.db.prepare("INSERT INTO expenses(day,token,amount,category,contact_id,note,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(e.day, e.token.toLowerCase(), e.amount, e.category?.toLowerCase() ?? null, e.contactId ?? null, e.note ?? null, this.now());
    return Number(r.lastInsertRowid);
  }
  expenses(q: { start: string; end: string; token?: Address; category?: string; contactId?: string }): ExpenseRow[] {
    const w = ["day>=?", "day<=?"]; const a: unknown[] = [q.start, q.end];
    if (q.token) { w.push("token=?"); a.push(q.token.toLowerCase()); }
    if (q.category) { w.push("category=?"); a.push(q.category.toLowerCase()); }
    if (q.contactId) { w.push("contact_id=?"); a.push(q.contactId); }
    return (this.db.prepare(`SELECT * FROM expenses WHERE ${w.join(" AND ")} ORDER BY day, id`).all(...a) as any[]).map((r) => ({
      id: r.id as number, day: r.day as string, token: r.token as Address, amount: r.amount as string,
      category: r.category as string | null, contactId: r.contact_id as string | null, note: r.note as string | null,
    }));
  }

  // ---- permissions ----
  permissions(): StandingPermission[] {
    return (this.db.prepare("SELECT * FROM permissions ORDER BY created_at, id").all() as any[]).map((r) => ({
      id: r.id, delegate: r.delegate, payee: r.payee, token: r.token, periodAmount: r.period_amount,
      periodSeconds: r.period_seconds, startTs: r.start_ts, expiryTs: r.expiry_ts, delegationJson: r.delegation_json,
      revoked: !!r.revoked, createdAt: r.created_at,
      // V-015: only the non-default values are set (a chat permission reads back exactly as before)
      ...(r.source === "agent" ? { source: "agent" as const } : {}),
      // V-033: agent_spend (V-015 "the agent may spend from this") is no longer read: an agent can never spend from a permission.
    }));
  }
  savePermission(p: StandingPermission): void {
    const agent = p.source === "agent";
    this.db
      .prepare(
        `INSERT OR REPLACE INTO permissions(id,delegate,payee,token,period_amount,period_seconds,start_ts,expiry_ts,delegation_json,revoked,created_at,source,agent_spend)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(p.id, p.delegate.toLowerCase(), p.payee.toLowerCase(), p.token.toLowerCase(), p.periodAmount, p.periodSeconds, p.startTs,
        p.expiryTs, p.delegationJson, p.revoked ? 1 : 0, p.createdAt, agent ? "agent" : "chat", 0);
  }
  /** Marks it revoked and drops the signed delegation (only the terms are kept, for the settings list and audit). */
  revokePermission(id: string): void {
    this.db.prepare("UPDATE permissions SET revoked=1, delegation_json='{}' WHERE id=?").run(id);
  }

  // ---- scheduled payments (V-031) ----
  schedules(): Schedule[] {
    return (this.db.prepare("SELECT * FROM schedules ORDER BY created_at, id").all() as any[]).map((r) => ({
      id: r.id as string, permissionId: r.permission_id as string, amount: r.amount as string, intervalSeconds: r.interval_seconds as number,
      nextDue: r.next_due as number, lastRun: r.last_run as number | null, lastTx: r.last_tx as string | null, lastAttempt: r.last_attempt as number | null,
      attempts: r.attempts as number, missed: r.missed as number, lastCode: r.last_code as string | null, enabled: !!r.enabled, createdAt: r.created_at as number,
      ...(typeof r.approval_id === "string" ? { approvalId: r.approval_id } : {}),
    }));
  }
  saveSchedule(s: Schedule): void {
    if (!/^[1-9][0-9]*$/.test(s.amount)) throw new Error("schedule amount must be a positive decimal string of base units");
    this.db.prepare(
      `INSERT OR REPLACE INTO schedules(id,permission_id,amount,interval_seconds,next_due,last_run,last_tx,last_attempt,attempts,missed,last_code,enabled,created_at,approval_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(s.id, s.permissionId, s.amount, s.intervalSeconds, s.nextDue, s.lastRun, s.lastTx, s.lastAttempt, s.attempts, s.missed, s.lastCode, s.enabled ? 1 : 0, s.createdAt, s.approvalId ?? null);
  }
  deleteSchedule(id: string): void { this.db.prepare("DELETE FROM schedules WHERE id=?").run(id); }

  // ---- SIWE ----
  /** `expiresAt` (unix s) = the message's Expiration Time; the nonce is kept until then (after that the kernel rejects the
   *  message as expired anyway, so a replay cannot succeed). */
  useSiweNonce(nonce: string, domain: string, expiresAt?: number): boolean {
    const now = this.now();
    this.db.prepare("DELETE FROM siwe_nonces WHERE COALESCE(expires_at, ts + ?) < ?").run(LEGACY_NONCE_KEEP_S, now);
    const r = this.db.prepare("INSERT OR IGNORE INTO siwe_nonces(nonce,domain,ts,expires_at) VALUES(?,?,?,?)").run(nonce, domain, now, expiresAt ?? null);
    return r.changes === 1;
  }

  // ---- lifecycle ----
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Wipe DB (+wal/shm), logs and keychain entries. The instance is unusable afterwards. */
  deleteAll(): void {
    this.close();
    deleteAllData();
  }
}

export function openVault(opts?: OpenOptions): Vault {
  return new Vault(opts);
}

/** Wipe everything without needing an open vault. */
export function deleteAllData(): void {
  const p = Vault.dbPath();
  for (const f of [p, p + "-wal", p + "-shm", p + "-journal"]) rmSync(f, { force: true });
  rmSync(join(alHome(), "logs"), { recursive: true, force: true });
  rmSync(join(alHome(), "helios"), { recursive: true, force: true }); // public chain data cache, but ours: wipe it too
  rmSync(join(alHome(), "dev"), { recursive: true, force: true });    // dev-stack test key (automated runs only)
  deleteSecret(VAULT_KEY_ACCOUNT);
  deleteSecret(SESSION_KEY_ACCOUNT);
  // V-050: the saved cloud API key goes too, even when this run did not load it (QUAYLINE_CLOUD_PROVIDER won, or it failed to load)
  deleteSecret(CLOUD_MODEL_ACCOUNT);
}

/** Delete $QUAYLINE_HOME/logs/audit-*.jsonl whose mtime is older than `days`. Returns the number deleted. */
export function purgeOldAuditLogs(days: number, nowMs: number = Date.now()): number {
  const dir = join(alHome(), "logs");
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!/^audit-.*\.jsonl$/.test(f)) continue;
    const full = join(dir, f);
    if (nowMs - statSync(full).mtimeMs > days * 86400_000) {
      rmSync(full, { force: true });
      n++;
    }
  }
  return n;
}

/** V-015: vaults created before agent recurring payments lack permissions.source / agent_spend. Add them (defaults = chat, not
 *  agent-spendable), so an old permission can never become agent-spendable by the upgrade. */
export function migratePermissions(db: Database.Database): void {
  const cols = new Set((db.prepare("PRAGMA table_info(permissions)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("source")) db.exec("ALTER TABLE permissions ADD COLUMN source TEXT NOT NULL DEFAULT 'chat' CHECK (source IN ('chat','agent'))");
  if (!cols.has("agent_spend")) db.exec("ALTER TABLE permissions ADD COLUMN agent_spend INTEGER NOT NULL DEFAULT 0 CHECK (agent_spend IN (0,1))");
  // V-033: schedules created from an agent proposal record the approval that bound their terms
  const sc = new Set((db.prepare("PRAGMA table_info(schedules)").all() as { name: string }[]).map((c) => c.name));
  if (sc.size && !sc.has("approval_id")) db.exec("ALTER TABLE schedules ADD COLUMN approval_id TEXT");
  // V-047: ledger rows say whether they paid a payee or a swap (older rows were all payments)
  const lc = new Set((db.prepare("PRAGMA table_info(spend_ledger)").all() as { name: string }[]).map((c) => c.name));
  if (lc.size && !lc.has("kind")) db.exec("ALTER TABLE spend_ledger ADD COLUMN kind TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','swap'))");
  // V-044: the user's own category for a payment, chosen in the approval window (null = none)
  if (lc.size && !lc.has("category")) db.exec("ALTER TABLE spend_ledger ADD COLUMN category TEXT");
}

function rowToContact(r: any): Contact {
  return { id: r.id, label: r.label, address: r.address, prov: r.prov, ...(r.ens_name ? { ensName: r.ens_name } : {}), confirmed: !!r.confirmed };
}
