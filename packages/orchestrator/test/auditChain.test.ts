import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUDIT_GENESIS, AuditLogger, verifyAuditChain } from "../src/audit.ts";

const DAY = 86400_000;
const T0 = Date.parse("2026-03-01T10:00:00Z");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const KEY = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";

function setup(key?: Uint8Array) {
  const home = mkdtempSync(join(tmpdir(), "quayline-chain-"));
  const clock = { now: T0 };
  const mk = () => new AuditLogger(home, () => new Date(clock.now), key ? { key } : {});
  const dir = join(home, "logs");
  const files = () => readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  const rawLines = (f: string) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean);
  const put = (f: string, ls: string[]) => writeFileSync(join(dir, f), ls.map((l) => l + "\n").join(""));
  return { home, clock, mk, dir, files, rawLines, put };
}
const kinds = (r: ReturnType<typeof verifyAuditChain>) => r.problems.map((p) => p.kind);

describe("audit hash chain", () => {
  it("first line is seq 0 with prev = 64 zeros; continues across restart and day boundary", () => {
    const s = setup();
    let a = s.mk();
    const l0 = a.write({ task: "T1" });
    expect(l0).toMatchObject({ seq: 0, prev: AUDIT_GENESIS, task: "T1" });
    a.write({ task: "T2" });
    a = s.mk();                                   // restart
    expect(a.write({ task: "T3" }).seq).toBe(2);
    s.clock.now += DAY;                           // next day: new file, same chain
    a.write({ task: "T4" });
    a = s.mk();
    const l4 = a.write({ task: "CLARIFY" });
    expect(s.files()).toEqual(["audit-2026-03-01.jsonl", "audit-2026-03-02.jsonl"]);
    const day1 = s.rawLines("audit-2026-03-01.jsonl");
    expect(JSON.parse(s.rawLines("audit-2026-03-02.jsonl")[0]!).prev).toBe(sha(day1.at(-1)!));
    expect(l4.seq).toBe(4);
    const r = verifyAuditChain(s.dir);
    expect(r).toMatchObject({ ok: true, lines: 5, firstSeq: 0, lastSeq: 4, problems: [] });
    expect(r.head).toBe(sha(s.rawLines("audit-2026-03-02.jsonl").at(-1)!));
    expect(a.head()).toEqual({ seq: 4, hash: r.head });
    expect(a.read(10).map((l) => l.task)).toEqual(["CLARIFY", "T4", "T3", "T2", "T1"]);   // read() unchanged (newest first)
  });

  function five() {
    const s = setup();
    const a = s.mk();
    for (const t of ["T1", "T2", "T3", "T4", "T1"] as const) a.write({ task: t, approval_id: "0x01" });
    const f = s.files()[0]!;
    return { ...s, f, ls: s.rawLines(f) };
  }

  it("editing one field of a middle line -> broken_link on the next line", () => {
    const s = five();
    s.ls[2] = s.ls[2]!.replace('"task":"T3"', '"task":"T4"');
    s.put(s.f, s.ls);
    const r = verifyAuditChain(s.dir);
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([{ file: s.f, line: 4, kind: "broken_link" }]);
  });

  it("deleting a line -> gap (and broken_link)", () => {
    const s = five();
    s.ls.splice(2, 1);
    s.put(s.f, s.ls);
    const r = verifyAuditChain(s.dir);
    expect(kinds(r)).toContain("gap");
    expect(kinds(r)).toContain("broken_link");
    expect(r.problems.every((p) => p.line === 3)).toBe(true);
  });

  it("swapping two lines -> reordered", () => {
    const s = five();
    [s.ls[1], s.ls[2]] = [s.ls[2]!, s.ls[1]!];
    s.put(s.f, s.ls);
    const r = verifyAuditChain(s.dir);
    expect(kinds(r)).toContain("reordered");
    expect(r.problems).toContainEqual({ file: s.f, line: 3, kind: "reordered" });
  });

  it("garbage line -> unparseable; never throws on corrupt input", () => {
    const s = five();
    s.ls.splice(2, 0, "{not json", "", "[1,2]", '{"seq":"x","prev":1}');
    s.put(s.f, s.ls);
    writeFileSync(join(s.dir, "audit-2026-03-02.jsonl"), "\u0000\u0001\ud800 torn");   // no trailing newline
    const r = verifyAuditChain(s.dir);
    expect(kinds(r).filter((k) => k === "unparseable")).toHaveLength(5);
    expect(() => verifyAuditChain(join(s.home, "nope"))).not.toThrow();
    expect(verifyAuditChain(join(s.home, "nope"))).toMatchObject({ ok: true, lines: 0, firstSeq: null, head: AUDIT_GENESIS });
  });

  it("a writer that appends after a corrupt tail still links to its exact bytes", () => {
    const s = five();
    s.put(s.f, [...s.ls, "{torn"]);
    s.mk().write({ task: "T2" });
    const r = verifyAuditChain(s.dir);
    expect(r.problems).toEqual([{ file: s.f, line: 6, kind: "unparseable" }]);
    expect(r.lastSeq).toBe(5);
  });

  it("unkeyed: a forged appended line with the right prev/seq passes; keyed mode catches it (bad_mac)", () => {
    const k = randomBytes(32);
    const s = setup(k);
    const a = s.mk();
    for (let i = 0; i < 3; i++) a.write({ task: "T1" });
    expect(verifyAuditChain(s.dir, k).ok).toBe(true);
    const f = s.files()[0]!, ls = s.rawLines(f);
    const forged = JSON.stringify({ seq: 3, prev: sha(ls.at(-1)!), ts: "2026-03-01T10:00:00Z", task: "T2", approval_id: null, model_proposed: null, verdict: null, user_authorised: { ok: "yes" }, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] } });
    s.put(f, [...ls, forged]);
    expect(verifyAuditChain(s.dir).ok).toBe(true);                 // structure alone cannot see it
    expect(verifyAuditChain(s.dir, k).problems).toEqual([{ file: f, line: 4, kind: "bad_mac" }]);
  });

  it("keyed mode detects a fully recomputed unkeyed chain", () => {
    const k = randomBytes(32);
    const s = setup(k);
    const a = s.mk();
    for (let i = 0; i < 3; i++) a.write({ task: "T1", approval_id: "0x01" });
    const f = s.files()[0]!;
    // attacker edits line 1 and recomputes every prev; it cannot compute the MAC, so it drops it (or keeps the stale one)
    let prev = AUDIT_GENESIS;
    const forged = s.rawLines(f).map((raw, i) => {
      const o = JSON.parse(raw); delete o.mac;
      if (i === 1) o.task = "T4";
      o.prev = prev;
      const text = JSON.stringify(o); prev = sha(text); return text;
    });
    s.put(f, forged);
    expect(verifyAuditChain(s.dir).ok).toBe(true);
    const r = verifyAuditChain(s.dir, k);
    expect(r.problems).toHaveLength(3);
    expect(kinds(r).every((x) => x === "bad_mac")).toBe(true);
    // a wrong key also fails every line
    expect(kinds(verifyAuditChain(s.dir, randomBytes(32)))).toEqual(["bad_mac", "bad_mac", "bad_mac"]);
  });

  it("keyed lines carry mac last and verify with the key; stale mac on an edited line is bad_mac", () => {
    const k = randomBytes(32);
    const s = setup(k);
    const a = s.mk();
    const l = a.write({ task: "T1" });
    a.write({ task: "T2" });
    expect(l.mac).toMatch(/^[0-9a-f]{64}$/);
    const f = s.files()[0]!, ls = s.rawLines(f);
    expect(ls[0]!.endsWith(`,"mac":"${l.mac}"}`)).toBe(true);
    expect(verifyAuditChain(s.dir, k).ok).toBe(true);
    ls[1] = ls[1]!.replace('"task":"T2"', '"task":"T3"');
    s.put(f, ls);
    expect(verifyAuditChain(s.dir, k).problems).toEqual([{ file: f, line: 2, kind: "bad_mac" }]);
    expect(() => new AuditLogger(s.home, undefined, { key: randomBytes(16) })).toThrow(/32 bytes/);
  });

  it("pruning old files still verifies; the report says the chain starts at seq N", () => {
    const s = setup();
    const a = s.mk();
    for (let d = 0; d < 4; d++) { a.write({ task: "T1" }); a.write({ task: "T2" }); s.clock.now += DAY; }
    a.prune(3);                                  // keeps 03-03 and 03-04 (now = 03-05 10:00)
    expect(s.files()).toHaveLength(2);
    const r = verifyAuditChain(s.dir);
    expect(r).toMatchObject({ ok: true, firstSeq: 4, lastSeq: 7, problems: [] });
    expect(a.write({ task: "T3" }).seq).toBe(8);
    expect(verifyAuditChain(s.dir).ok).toBe(true);
    // removing a MIDDLE day is not pruning
    s.clock.now += DAY; a.write({ task: "T4" });
    rmSync(join(s.dir, s.files()[1]!));
    expect(kinds(verifyAuditChain(s.dir))).toEqual(expect.arrayContaining(["gap", "broken_link"]));
  });

  it("deleteAll restarts the chain with an AUDIT_RESET line", () => {
    const s = setup();
    const a = s.mk();
    a.write({ task: "T1" }); a.write({ task: "T2" });
    a.deleteAll();
    const lines = a.read(10);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ task: "AUDIT_RESET", seq: 0, prev: AUDIT_GENESIS, verdict: null, signed: null });
    expect(a.write({ task: "T1" }).seq).toBe(1);
    expect(verifyAuditChain(s.dir)).toMatchObject({ ok: true, firstSeq: 0, lastSeq: 1 });
  });

  it("a secret-looking string is scrubbed before hashing and the chain verifies", () => {
    const k = randomBytes(32);
    const s = setup(k);
    const a = s.mk();
    a.write({ task: "T1" });
    const l = a.write({ task: "T2", user_authorised: { note: `my key ${KEY}` } });
    expect(l.user_authorised).toEqual({ note: "[redacted]" });
    expect(l.prev).toMatch(/^[0-9a-f]{64}$/);     // prev / mac are 64-hex but never scrubbed
    a.write({ task: "T3" });
    const text = readFileSync(join(s.dir, s.files()[0]!), "utf8");
    expect(text).not.toContain(KEY);
    expect(verifyAuditChain(s.dir, k).ok).toBe(true);
    expect(a.secretBlocked()).toMatchObject({ task: "BLOCKED", seq: 3 });
    expect(verifyAuditChain(s.dir, k).ok).toBe(true);
  });

  it("legacy lines (written before the chain) are counted, linked and not reported", () => {
    const s = setup();
    const legacy = JSON.stringify({ ts: "2026-02-28T09:00:00Z", task: "T1", approval_id: null, model_proposed: null, verdict: null, user_authorised: null, signed: null, disclosed: { public_chain: [], rpc: [], model: [], logs: [] } });
    s.mk().write({ task: "T1" });
    rmSync(s.dir, { recursive: true });
    mkdirSync(s.dir);
    s.put("audit-2026-02-28.jsonl", [legacy]);
    const l = s.mk().write({ task: "T2" });
    expect(l).toMatchObject({ seq: 0, prev: sha(legacy) });
    expect(verifyAuditChain(s.dir)).toMatchObject({ ok: true, legacy: 1, firstSeq: 0 });
  });
});

// ------------------------------------------------------------------------------------------------ V-040 on today's main
describe("audit chain with main's logger (V-040): invalid clock, scheduler / document fields, a real pipeline turn", () => {
  const home = () => mkdtempSync(join(tmpdir(), "quayline-chain2-"));
  it("an invalid clock keeps the line IN the chain (newest dated file); with no dated file yet it goes to audit-invalid-clock.jsonl as before", () => {
    const h = home(); let now: Date = new Date(T0);
    const a = new AuditLogger(h, () => now, { key: Buffer.from(KEY, "hex") });
    a.write({ task: "T1" });
    now = new Date(NaN);
    const l = a.write({ task: "T2", source: "scheduler" });
    expect(l.ts).toBe("invalid-clock"); expect(l.seq).toBe(1);
    expect(readdirSync(join(h, "logs"))).toEqual(["audit-2026-03-01.jsonl"]);
    expect(verifyAuditChain(join(h, "logs"), Buffer.from(KEY, "hex")).ok).toBe(true);
    const h2 = home(); const b = new AuditLogger(h2, () => new Date(NaN));
    const u = b.write({ task: "T1" });
    expect(u.seq).toBeUndefined();
    expect(readdirSync(join(h2, "logs"))).toEqual(["audit-invalid-clock.jsonl"]);
  });
  it("scheduler and document fields are inside the hashed bytes: editing them breaks the chain", () => {
    const h = home(); const a = new AuditLogger(h, () => new Date(T0));
    a.write({ task: "T2", source: "scheduler" });
    a.write({ task: "T2", document: { sha256: "ab".repeat(8), kind: "qr" } });
    a.write({ task: "T1" });
    const f = join(h, "logs", "audit-2026-03-01.jsonl");
    writeFileSync(f, readFileSync(f, "utf8").replace('"kind":"qr"', '"kind":"image"'));
    expect(verifyAuditChain(join(h, "logs")).problems.map((p) => p.kind)).toContain("broken_link");
  });
});
