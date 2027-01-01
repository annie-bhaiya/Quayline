// Step 10 / PDF §13: one redacted JSONL line per action at $QUAYLINE_HOME/logs/audit-YYYY-MM-DD.jsonl.
// Logs hold hashes, decoded fields, handles and verdicts. Never seeds, keys or raw memos (memo -> hash).
// Tamper evidence (V-040): every line carries `seq` (monotonic across days and restarts) and `prev` = sha256 hex of the exact bytes of
// the previous line (no newline; 64 zeros for the first line ever). Keyed mode adds `mac` = HMAC-SHA256(key, line bytes without
// the trailing `,"mac":"..."` member), so a process that can write the files but not read the key cannot forge a valid chain.
// verifyAuditChain() checks it; scripts/verify-audit.ts is the CLI. Tail truncation and whole-file deletion of the OLDEST files
// (= prune) are not detectable from the files alone: compare head() with a copy kept elsewhere.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { alHome } from "../../shared/src/index.ts";
import type { AuditLine, Intent } from "../../shared/src/index.ts";
import { OUTPUT_SCAN, scanSecret } from "./secretFilter.ts";
import { memoHash } from "./util.ts";

export interface VerdictEvent { ts: string; rule: string; kind: string; reason: string; approvalId?: string }

const SKIP_SCRUB = new Set(["approval_id", "tx_hash", "data", "to", "ts", "task", "kind", "rule"]);

/** Replace any string that looks like a secret; skip identifier-ish fields (hashes are public by design). */
export function scrub(v: unknown, key = ""): unknown {
  if (typeof v === "string") return SKIP_SCRUB.has(key) ? v : scanSecret(v, OUTPUT_SCAN).blocked ? "[redacted]" : v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
  return v;
}

export function redactIntent(i: Intent | null): Intent | null {
  if (!i) return null;
  return { ...i, memo: i.memo ? memoHash(i.memo) : null };
}

export const AUDIT_GENESIS = "0".repeat(64);
/** OS keychain account (service "quayline") holding the hex HMAC key of the keyed chain (main.ts creates it). */
export const AUDIT_KEY_ACCOUNT = "audit-key";
const FILE_RE = /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/;
const MAC_SUFFIX = /,"mac":"([0-9a-f]{64})"\}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const hmac = (key: Uint8Array, s: string): string => createHmac("sha256", key).update(s, "utf8").digest("hex");

function auditFiles(dir: string): string[] {
  try { return readdirSync(dir).filter((f) => FILE_RE.test(f)).sort(); } catch { return []; }
}
/** Lines of a file; a missing final newline (torn write) keeps the partial line so the verifier reports it. */
function fileLines(path: string): string[] {
  const ls = readFileSync(path, "utf8").split("\n");
  if (ls.at(-1) === "") ls.pop();
  return ls;
}
function parseObj(raw: string): Record<string, unknown> | null {
  try { const o = JSON.parse(raw); return o && typeof o === "object" && !Array.isArray(o) ? o : null; } catch { return null; }
}
const seqOf = (o: Record<string, unknown> | null): number | null => (o && Number.isSafeInteger(o.seq) && (o.seq as number) >= 0 ? (o.seq as number) : null);

export interface AuditChainProblem { file: string; line: number; kind: "broken_link" | "gap" | "bad_mac" | "unparseable" | "reordered" }
export interface AuditChainReport {
  ok: boolean;
  /** Lines read (all files, including unchained legacy lines and unparseable ones). */
  lines: number;
  /** seq of the first / last chained line (null: no chained line). firstSeq > 0 = older lines were pruned. */
  firstSeq: number | null; lastSeq: number | null;
  /** sha256 of the last line's bytes: the value the next line's `prev` must carry. AUDIT_GENESIS when there are no lines. */
  head: string;
  /** Leading lines written before the chain existed (no seq/prev). Not a problem; they are linked into the chain by the first chained line. */
  legacy: number;
  problems: AuditChainProblem[];
}

/** Verify the hash chain in `dir` (oldest file first). With `key`, every chained line must carry a valid `mac`. Never throws. */
export function verifyAuditChain(dir: string, key?: Uint8Array): AuditChainReport {
  const problems: AuditChainProblem[] = [];
  let lines = 0, legacy = 0, firstSeq: number | null = null, lastSeq: number | null = null;
  let prevHash: string | null = null;     // hash of the previous raw line (null: none yet)
  let chained = false;                    // a chained line has been seen
  for (const f of auditFiles(dir)) {
    let ls: string[];
    try { ls = fileLines(join(dir, f)); } catch { problems.push({ file: f, line: 0, kind: "unparseable" }); continue; }
    ls.forEach((raw, i) => {
      lines++;
      const at = (kind: AuditChainProblem["kind"]) => problems.push({ file: f, line: i + 1, kind });
      const o = parseObj(raw);
      const seq = seqOf(o);
      const prev = o && typeof o.prev === "string" && HEX64.test(o.prev) ? o.prev : null;
      if (!o || seq === null || prev === null) {
        if (o && !chained && o.seq === undefined && o.prev === undefined) legacy++;   // pre-chain line
        else at("unparseable");
      } else {
        if (prevHash === null) { if (seq === 0 && prev !== AUDIT_GENESIS) at("broken_link"); }   // seq > 0 first: pruned, not tampering
        else if (prev !== prevHash) at("broken_link");
        if (lastSeq !== null && seq !== lastSeq + 1) at(seq <= lastSeq ? "reordered" : "gap");
        if (key) {
          const m = raw.match(MAC_SUFFIX);
          const want = Buffer.from(hmac(key, m ? raw.slice(0, -m[0].length) + "}" : raw), "hex");
          if (!m || !timingSafeEqual(Buffer.from(m[1]!, "hex"), want)) at("bad_mac");
        }
        if (firstSeq === null) firstSeq = seq;
        if (lastSeq === null || seq > lastSeq) lastSeq = seq;
        chained = true;
      }
      prevHash = sha256(raw);
    });
  }
  return { ok: problems.length === 0, lines, firstSeq, lastSeq, head: prevHash ?? AUDIT_GENESIS, legacy, problems };
}

export interface AuditLoggerOptions {
  /** 32-byte HMAC key (keyed mode). Without it the chain is unkeyed: tamper-evident only against a writer that does not recompute it. */
  key?: Uint8Array;
}

export class AuditLogger extends EventEmitter {
  private key: Uint8Array | undefined;
  /** Cached chain tail; trusted only while the newest file is the one we last appended to and its size is unchanged. */
  private tail: { file: string; size: number; seq: number; hash: string } | null = null;

  constructor(private home: string = alHome(), private clock: () => Date = () => new Date(), opts: AuditLoggerOptions = {}) {
    super();
    if (opts.key !== undefined && opts.key.length !== 32) throw new Error("audit key must be 32 bytes");
    this.key = opts.key;
    try { this.chainTail(); } catch { /* unreadable log dir: write() will retry and surface the error */ }
  }
  get dir(): string { return join(this.home, "logs"); }

  /** A clock that is not a valid time (V-033 hardening) must not lose the line that reports it: such lines go to
   *  audit-invalid-clock.jsonl with ts "invalid-clock" instead of throwing. */
  private file(d: Date | null): string { return join(this.dir, d ? `audit-${d.toISOString().slice(0, 10)}.jsonl` : "audit-invalid-clock.jsonl"); }
  private now(): Date | null { const d = this.clock(); return d instanceof Date && Number.isFinite(d.getTime()) ? d : null; }

  /** Current chain head: seq of the last line and sha256 of its bytes (seq -1 and 64 zeros when the log is empty). */
  head(): { seq: number; hash: string } {
    const t = this.chainTail();
    return { seq: t.seq, hash: t.hash };
  }

  /** Last line across files (newest first). seq = last parseable seq; hash = sha256 of the very last raw line. */
  private chainTail(): { seq: number; hash: string } {
    const files = auditFiles(this.dir);
    const newest = files.at(-1);
    if (this.tail && newest === this.tail.file) {
      try { if (statSync(join(this.dir, newest)).size === this.tail.size) return this.tail; } catch { /* re-scan */ }
    }
    this.tail = null;
    let hash: string | null = null;
    for (let i = files.length - 1; i >= 0; i--) {
      const ls = fileLines(join(this.dir, files[i]!));
      for (let j = ls.length - 1; j >= 0; j--) {
        hash ??= sha256(ls[j]!);
        const seq = seqOf(parseObj(ls[j]!));
        if (seq !== null) return { seq, hash };
      }
    }
    return { seq: -1, hash: hash ?? AUDIT_GENESIS };   // empty, or legacy lines only: the chain starts at 0, linked to the last legacy line
  }

  write(partial: Partial<AuditLine> & Pick<AuditLine, "task">): AuditLine {
    const d = this.now();
    const line: AuditLine = {
      ts: d ? d.toISOString().replace(/\.\d{3}Z$/, "Z") : "invalid-clock",
      task: partial.task,
      approval_id: partial.approval_id ?? null,
      model_proposed: redactIntent(partial.model_proposed ?? null),
      verdict: partial.verdict ?? null,
      user_authorised: partial.user_authorised ?? null,
      signed: partial.signed ?? null,
      disclosed: partial.disclosed ?? { public_chain: [], rpc: [], model: [], logs: ["hashes, verdict"] },
      // V-015: agent activity is marked (absent = the app's own chat / approval windows)
      // V-031: payments and events the scheduler triggered (a payment the user set up in advance) are marked too
      ...(partial.source === "scheduler" ? { source: "scheduler" as const } : {}),
      ...(partial.source === "agent" ? { source: "agent" as const, ...(partial.skill && /^[a-z][a-z0-9_]{2,47}$/.test(partial.skill) ? { skill: partial.skill } : {}) } : {}),
      // V-018: which document (hash prefix + kind only)
      ...(partial.document && /^[0-9a-f]{8,64}$/.test(partial.document.sha256) && (partial.document.kind === "qr" || partial.document.kind === "image")
        ? { document: { sha256: partial.document.sha256.slice(0, 16), kind: partial.document.kind } } : {}),
    };
    // scrub BEFORE chaining: the hashed/MACed bytes are the redacted ones, and seq/prev/mac (hex) are never scrubbed
    const clean = scrub(line) as AuditLine;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const newest = auditFiles(this.dir).at(-1);
    if (!d && !newest) {
      // invalid clock and no dated file yet (V-033): kept outside the chain, as before, rather than lost
      appendFileSync(this.file(null), JSON.stringify(clean) + "\n", { mode: 0o600 });
      return clean;
    }
    const t = this.chainTail();
    const out: AuditLine = { seq: t.seq + 1, prev: t.hash, ...clean };
    let text = JSON.stringify(out);
    if (this.key) { out.mac = hmac(this.key, text); text = text.slice(0, -1) + `,"mac":"${out.mac}"}`; }
    // File order must equal chain order: if the clock went back past midnight (or is invalid), keep appending to the newest file.
    const today = d ? `audit-${d.toISOString().slice(0, 10)}.jsonl` : newest!;
    const name = newest && newest > today ? newest : today, f = join(this.dir, name);
    appendFileSync(f, text + "\n", { mode: 0o600 });
    this.tail = { file: name, size: statSync(f).size, seq: out.seq!, hash: sha256(text) };
    return out;
  }

  /** Blocked secret: record ONLY that something was blocked, never the content or its type details. */
  secretBlocked(): AuditLine {
    return this.write({ task: "BLOCKED", verdict: { kind: "SECRET_BLOCKED", rule: "SECRET_FILTER", reason: "secret blocked" }, disclosed: { public_chain: [], rpc: [], model: [], logs: ["secret blocked"] } });
  }

  emitVerdict(e: Omit<VerdictEvent, "ts"> & { ts?: string }): void {
    this.emit("verdict", { ts: e.ts ?? this.now()?.toISOString() ?? "invalid-clock", rule: e.rule, kind: e.kind, reason: e.reason, ...(e.approvalId ? { approvalId: e.approvalId } : {}) } satisfies VerdictEvent);
  }

  /** Newest first. */
  read(limit = 50): AuditLine[] {
    if (!existsSync(this.dir)) return [];
    const files = auditFiles(this.dir).reverse();
    const out: AuditLine[] = [];
    for (const f of files) {
      const lines = readFileSync(join(this.dir, f), "utf8").split("\n").filter(Boolean).reverse();
      for (const l of lines) { try { out.push(JSON.parse(l)); } catch { /* skip corrupt */ } if (out.length >= limit) return out; }
    }
    return out;
  }

  /** Delete every log file; the chain restarts at seq 0 with one AUDIT_RESET line recording that the log was wiped. */
  deleteAll(): void {
    if (existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
    this.tail = null;
    this.write({ task: "AUDIT_RESET", disclosed: { public_chain: [], rpc: [], model: [], logs: ["audit log deleted by the user; chain restarted"] } });
  }

  /** Retention: drop log files older than `days`. */
  prune(days: number): void {
    if (!existsSync(this.dir)) return;
    const cutoff = this.clock().getTime() - days * 86400_000;
    for (const f of readdirSync(this.dir)) {
      const m = f.match(/^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (m && Date.parse(m[1]!) < cutoff) rmSync(join(this.dir, f), { force: true });
    }
  }
}
