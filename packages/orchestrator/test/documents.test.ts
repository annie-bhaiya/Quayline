// Document intake (DECISIONS V-018): the slot store, the strict check of the reader's output, the agent's kinds-only view, the
// document-origin transfer path (provenance, conflicts, typed confirmation, duplicate warning) and the HTTP surface (agent routes
// without a token; the upload only with the intake Origin AND the intake token). Reader = a test fake (fakeDocReader.ts).
import { request } from "node:http";
import { documentWarnings } from "../../ui/common/docText.ts";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import type { Contact, Hex, Intent } from "../../shared/src/index.ts";
import { AGENT_MAX_PENDING, documentRecipient } from "../src/agent.ts";
import { AuditLogger } from "../src/audit.ts";
import { DOC_MAX_OPEN, DOC_RE, DocumentStore, agentDocView, checkReadResult, newDocId } from "../src/documents.ts";
import { Pipeline, documentConfirm, type DocUploadInput } from "../src/pipeline.ts";
import { createApiServer, listen } from "../src/server.ts";
import { TOKEN_HEADER, newWindowTokens, requiredScope } from "../src/windowAuth.ts";
import { ALICE, ATTACKER, BOB_K, BOB_L, ME, ETH, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";
import { FakeDocReader, fakeImage, fakeQr, payEth, payUsdc } from "./fakeDocReader.ts";

const TS = 1_800_000_000;
const CAROL = getAddress("0x5555555555555555555555555555555555555555");
const ALICE_CS = getAddress(ALICE);
/** EIP-55 address with one letter's case flipped: a typo the checksum catches. */
const BAD_CS = (() => { const i = [...ALICE_CS].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch)); const ch = ALICE_CS[i]!; return ALICE_CS.slice(0, i) + (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) + ALICE_CS.slice(i + 1); })();
const LOOK = getAddress(("0x" + ALICE.slice(2, 8) + "f".repeat(28) + ALICE.slice(-6)).toLowerCase());
const RAW_ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const SEED = "abandon ability able about above absent absorb abstract absurd abuse access accident";
const CFG = { chainId: 11155111, tokens: [ETH, USDC] };
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

const homes: string[] = [];
function rig(o: { reader?: FakeDocReader | null; contacts?: Contact[]; maxOpen?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "quayline-doc-")); homes.push(home);
  const vault = new FakeVault();
  for (const c of o.contacts ?? [
    { id: "contact:alice", label: "Alice", address: ALICE }, { id: "contact:bob-kumar", label: "Bob Kumar", address: BOB_K }, { id: "contact:bob-lee", label: "Bob Lee", address: BOB_L },
  ] as any[]) vault.addContact(c);
  const sim = new FakeSim(), chain = new FakeChain(), kernel = new FakeKernel();
  let now = TS;
  const audit = new AuditLogger(home, () => new Date(now * 1000));
  const reader = o.reader === null ? undefined : (o.reader ?? new FakeDocReader());
  const p = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now: () => now,
    planner: { async plan() { throw new Error("the planner must never run on the document path"); } }, reader: { async read() { return []; } },
    ...(reader ? { docReader: reader } : {}), documents: { readTimeoutMs: 150, ...(o.maxOpen ? { maxOpen: o.maxOpen } : {}) },
  });
  const auditText = () => readdirSync(join(home, "logs")).map((f) => readFileSync(join(home, "logs", f), "utf8")).join("");
  const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { p, vault, chain, kernel, sim, audit, home, reader: reader as FakeDocReader, auditText, auditLines, tick: (s: number) => { now += s; }, now: () => now };
}
type Rig = ReturnType<typeof rig>;
async function scanned(r: Rig, input: DocUploadInput) {
  const c = r.p.docCreate();
  if (c.status !== "waiting") throw new Error(`no slot: ${c.code}`);
  const u = await r.p.docUpload(c.document, input);
  return { id: c.document, u };
}
/** The user in the approval window + their wallet (fake chain): approve with the typed confirmation, then /signed. */
async function approveAndSign(r: Rig, approvalId: string, typed?: string, typedAmount?: string) {
  const ap = await r.p.approve(approvalId, typed, typedAmount !== undefined ? { typedAmount } : {});
  if (!ap.ok) return ap;
  const h = ("0x" + Math.random().toString(16).slice(2).padEnd(64, "0").slice(0, 64)) as Hex;
  r.chain.txs.set(h, { from: ME, to: ap.tx!.to, value: BigInt(ap.tx!.value), input: ap.tx!.data });
  return r.p.signed(approvalId, { txHash: h });
}
afterAll(() => { /* tmp dirs are left for inspection like the other suites */ });

// ------------------------------------------------------------------------------------------------ pure parts
describe("document store", () => {
  it("handles: doc: + 26 base32 characters, unique", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newDocId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(DOC_RE);
  });
  it("open-slot cap, one upload per slot, expiry wipes the fields, tombstones, wipeAll", () => {
    let now = TS;
    const expired: string[] = [];
    const st = new DocumentStore({ now: () => now, ttlSeconds: 600, maxOpen: 2, onExpire: (s, prev) => expired.push(`${s.id}:${prev}`) });
    const a = st.create()!, b = st.create()!;
    expect(st.create()).toBeNull();
    const br = st.beginRead(a.id);
    expect(br.ok).toBe(true);
    expect(st.beginRead(a.id)).toEqual({ ok: false, why: "taken" });   // in progress
    st.finishRead(a, { ok: true, sha256: "ab".repeat(32), fields: { kind: "qr", to: ALICE, chainId: null, token: "USDC", amountBase: "5", payeeName: null, invoiceNo: null, ignored: [], warnings: [] } });
    expect(st.beginRead(a.id)).toEqual({ ok: false, why: "taken" });   // one upload per slot
    expect(a.state).toBe("ready");
    expect(st.beginRead("doc:" + "a".repeat(26))).toEqual({ ok: false, why: "unknown" });
    now += 601;
    expect(st.get(a.id)!.state).toBe("expired");
    expect(st.get(a.id)!.fields).toBeUndefined();
    expect(st.beginRead(b.id)).toEqual({ ok: false, why: "expired" });
    expect(expired.sort()).toEqual([`${a.id}:ready`, `${b.id}:waiting`].sort());
    expect(st.open()).toBe(0);
    expect(st.create()).not.toBeNull();
    now += 3601;
    expect(st.get(a.id)).toBeUndefined();   // tombstone dropped
    st.wipeAll();
    expect(st.open()).toBe(0);
  });
  it("checkReadResult: every field is hostile; anything outside the reader's contract fails closed", () => {
    const ok = (f: Record<string, unknown>) => checkReadResult({ ok: true, sha256: "cd".repeat(32), fields: { kind: "qr", to: ALICE_CS, chainId: 11155111, token: "USDC", amountBase: "5000000", payeeName: null, invoiceNo: null, ignored: [], warnings: [], ...f } }, CFG);
    expect(ok({})).toMatchObject({ ok: true, fields: { to: ALICE_CS, amountBase: "5000000" } });
    expect(ok({ amountBase: "0005000000" })).toMatchObject({ ok: true, fields: { amountBase: "5000000" } });
    expect(ok({ to: BAD_CS })).toMatchObject({ ok: false, code: "DOC_BAD_CHECKSUM" });
    expect(ok({ to: "0x123" })).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
    expect(ok({ to: "0x" + "0".repeat(40) })).toMatchObject({ ok: false, code: "DOC_NO_PAYMENT_DETAILS" });
    expect(ok({ token: "DAI" })).toMatchObject({ ok: false, code: "TOKEN_NOT_ALLOWLISTED" });
    expect(ok({ amountBase: (2n ** 256n).toString() })).toMatchObject({ ok: false, code: "QR_BAD_AMOUNT" });
    expect(ok({ amountBase: "1e18" })).toMatchObject({ ok: false, code: "QR_BAD_AMOUNT" });
    for (const bad of [{ kind: "pdf" }, { chainId: -1 }, { chainId: "1" }, { payeeName: "Ali‮ce" }, { payeeName: "x".repeat(61) }, { invoiceNo: "A 1" },
      { ignored: ["<script>"] }, { warnings: ["NOPE"] }, { ignored: "gas" }])
      expect(ok(bad), JSON.stringify(bad)).toEqual({ ok: false, sha256: "cd".repeat(32), code: "DOC_UNREADABLE" });
    expect(checkReadResult({ ok: false, sha256: null, code: "QR_FIAT_PAYMENT" }, CFG)).toEqual({ ok: false, sha256: null, code: "QR_FIAT_PAYMENT" });
    expect(checkReadResult({ ok: false, sha256: null, code: "SOMETHING_ELSE" }, CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
    for (const junk of [null, 7, "ok", { ok: true }, { ok: true, sha256: "xy", fields: {} }]) expect(checkReadResult(junk, CFG)).toMatchObject({ ok: false, code: "DOC_UNREADABLE" });
  });
  it("documentRecipient: printed payee name = claimed name (RECIPIENT_MISMATCH / HOMOGLYPH), exact address match = ADDRESS_BOOK, else UNTRUSTED", () => {
    const BOOK: Contact[] = [{ id: "contact:alice", label: "Alice", address: ALICE, prov: "ADDRESS_BOOK", confirmed: true }, { id: "contact:ivan", label: "Ivan", address: BOB_L, prov: "UNTRUSTED", confirmed: false }];
    expect(documentRecipient(ALICE_CS, "Alice", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });
    expect(documentRecipient(ATTACKER, "Alice", BOOK)).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });   // the invoice-fraud case
    expect(documentRecipient(ATTACKER, "Аlice", BOOK)).toMatchObject({ ok: false, rule: "HOMOGLYPH" });
    expect(documentRecipient(ALICE_CS, null, BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });
    expect(documentRecipient(ALICE_CS, "ACME Ltd", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });
    expect(documentRecipient(CAROL, "Carol GmbH", BOOK)).toEqual({ ok: true, prov: "UNTRUSTED", entries: [{ address: CAROL.toLowerCase(), prov: "UNTRUSTED", source: "document" }] });
    expect(documentRecipient(BOB_L, null, BOOK)).toMatchObject({ ok: true, prov: "UNTRUSTED" });   // an unconfirmed contact is not trusted
    // a forger adds words to the saved name: the printed name CONTAINS "Alice" but the address is not hers
    for (const forged of ["Alice Corp Ltd", "ALICE, Inc.", "Pay Alice"]) expect(documentRecipient(ATTACKER, forged, BOOK), forged).toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });
    expect(documentRecipient(ALICE_CS, "Alice Corp Ltd", BOOK)).toMatchObject({ ok: true, prov: "ADDRESS_BOOK", label: "Alice" });   // her own address
    expect(documentRecipient(ATTACKER, "Malice Ltd", BOOK)).toMatchObject({ ok: true, prov: "UNTRUSTED" });   // whole words only
    expect(documentRecipient(BOB_K, "Alice Corp", [...BOOK, { id: "contact:bob", label: "Bob", address: BOB_K, prov: "ADDRESS_BOOK", confirmed: true }]))
      .toMatchObject({ ok: false, rule: "RECIPIENT_MISMATCH" });   // "Alice Corp" printed over another contact's address: not silently shown as Bob
  });
  it("documentConfirm: always a typed amount; plus the address characters when the recipient needs them", () => {
    expect(documentConfirm({ type: "none", hint: "" }, "5")).toMatchObject({ type: "amount" });
    expect(documentConfirm({ type: "amount", hint: "x" }, "5")).toEqual({ type: "amount", hint: "x" });
    expect(documentConfirm({ type: "last4", hint: "" }, "5")).toMatchObject({ type: "amount+last4" });
    expect(documentConfirm({ type: "segment", hint: "seg", start: 3, length: 4 }, "5")).toMatchObject({ type: "amount+segment", start: 3, length: 4 });
    for (const t of ["none", "last4", "segment"] as const) expect(documentConfirm({ type: t, hint: "" }, "5").hint).not.toMatch(/[0-9a-f]{4}$/i);
  });
});

// ------------------------------------------------------------------------------------------------ pipeline
describe("scan -> upload -> status (kinds only) -> propose -> approval with the document's origin", () => {
  it("a QR for 5 USDC to a saved contact: ALLOW, but the amount must still be typed; one proposal per document", async () => {
    const r = rig();
    const { id, u } = await scanned(r, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
    expect(u).toMatchObject({ http: 200, body: { status: "ready", kind: "qr", fields: { to: ALICE_CS, token: "USDC", amount: "5", chainId: 11155111 } } });
    const st = r.p.docStatus(id)!;
    expect(st).toEqual({ document: id, status: "ready", expires: String(TS + 600), kind: "qr", found: { recipient: true, amount: true, token: true }, recipientKnown: true });
    expect(JSON.stringify(st)).not.toMatch(RAW_ADDR);
    const t = await r.p.documentIntent({ document: id });
    expect(t.status).toBe("pending_approval");
    const a = t.approval!;
    expect(a.verdict.kind).toBe("ALLOW");
    expect(a.decoded).toMatchObject({ toChecksum: ALICE_CS, toProv: "ADDRESS_BOOK", toLabel: "Alice", amount: "5", token: "USDC" });
    expect(a.confirm.type).toBe("amount");
    expect(a.document).toMatchObject({ kind: "qr", sha256Prefix: expect.stringMatching(/^[0-9a-f]{8}$/), contact: { label: "Alice" }, previousPayments: 0,
      sources: { recipient: "document", chain: "document", amount: "document", token: "document" }, payeeName: null, ignored: [] });
    expect(a.warnings.some((w) => /From a QR code you added on the document page/.test(w))).toBe(true);
    expect(a.modelProposed).toMatchObject({ action: "transfer", to: ALICE_CS, amount: "5", token: "USDC" });
    expect(r.p.docStatus(id)!.status).toBe("used");
    expect((await r.p.documentIntent({ document: id })).verdict).toMatchObject({ rule: "DOC_ALREADY_USED" });
    expect((await r.p.approve(a.approvalId)).ok).toBe(false);          // ALLOW, but a document payment always needs the typed amount
    expect((await r.p.approve(a.approvalId, "6")).ok).toBe(false);
    expect((await approveAndSign(r, a.approvalId, "5")).ok).toBe(true);
  });
  it("an untrusted recipient: CONFIRM with BOTH the amount and the last 4 characters", async () => {
    const r = rig();
    const { id } = await scanned(r, { text: payEth(CAROL, "10000000000000000") });
    expect(r.p.docStatus(id)).toMatchObject({ recipientKnown: false, found: { amount: true, token: true } });
    const a = (await r.p.documentIntent({ document: id })).approval!;
    expect(a.verdict).toMatchObject({ kind: "CONFIRM", rule: "NEW_OR_UNTRUSTED_RECIPIENT" });
    expect(a.confirm.type).toBe("amount+last4");
    expect(a.decoded).toMatchObject({ toProv: "UNTRUSTED", amount: "0.01", token: "ETH" });
    expect(a.document).toMatchObject({ contact: null, previousPayments: 0 });
    expect(a.warnings.some((w) => /read from the document, not taken from your saved contacts/.test(w))).toBe(true);
    const last4 = CAROL.slice(-4);
    expect(await r.p.approve(a.approvalId, last4)).toMatchObject({ ok: false, reason: "typed amount does not match" });
    expect(await r.p.approve(a.approvalId, "0000", { typedAmount: "0.01" })).toMatchObject({ ok: false, reason: expect.stringMatching(/characters/) });
    expect((await r.p.approve(a.approvalId, last4, { typedAmount: "0.010" })).ok).toBe(true);
  });
  it("a look-alike of a saved contact: amount + segment", async () => {
    const r = rig();
    const { id } = await scanned(r, { text: payUsdc(USDC.address, LOOK, "2000000") });
    const a = (await r.p.documentIntent({ document: id })).approval!;
    expect(a.verdict.rule).toBe("LOOKALIKE");
    expect(a.confirm).toMatchObject({ type: "amount+segment", start: expect.any(Number), length: 4 });
    const seg = LOOK.slice(2 + a.confirm.start!, 2 + a.confirm.start! + 4);
    expect((await r.p.approve(a.approvalId, seg)).ok).toBe(false);
    expect((await r.p.approve(a.approvalId, seg, { typedAmount: "2" })).ok).toBe(true);
  });
  it("amount / token: the document's, or the agent's when the document has none; a different one is refused", async () => {
    const r = rig({ maxOpen: 20 });
    const go = async (input: DocUploadInput, body: Record<string, unknown>) => {
      const { id } = await scanned(r, input);
      return r.p.documentIntent({ document: id, ...body });
    };
    expect((await go({ text: payUsdc(USDC.address, ALICE_CS, "5000000") }, { amount: "6" })).verdict!.rule).toBe("DOC_AMOUNT_CONFLICT");
    expect((await go({ text: payUsdc(USDC.address, ALICE_CS, "5000000") }, { amount: "5.000000" })).status).toBe("pending_approval");   // the same amount
    expect((await go({ text: payUsdc(USDC.address, ALICE_CS, "5000000") }, { token: "ETH" })).verdict!.rule).toBe("DOC_TOKEN_CONFLICT");
    expect((await go({ text: payEth(ALICE_CS) }, {})).verdict!.rule).toBe("SLOT_TOKEN");
    expect((await go({ text: payEth(ALICE_CS) }, { token: "USDC" })).verdict!.rule).toBe("SLOT_AMOUNT");
    expect((await go({ text: payUsdc(USDC.address, ALICE_CS) }, {})).verdict!.rule).toBe("SLOT_AMOUNT");
    expect((await go({ text: payEth(ALICE_CS) }, { amount: "1.1234567", token: "USDC" })).verdict!.rule).toBe("AMOUNT_PRECISION");
    expect((await go({ text: payEth(ALICE_CS, "0") }, {})).verdict!.rule).toBe("AMOUNT_MISSING");
    const t = await go({ text: payEth(ALICE_CS) }, { amount: "3", token: "USDC", memo: "march" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.document!.sources).toMatchObject({ amount: "assistant", token: "assistant" });
    expect(t.approval!.warnings.some((w) => /the AMOUNT was given by the connected agent/.test(w))).toBe(true);
    expect(t.approval!.modelProposed.memo).toBe("march");
    const big = await go({ text: payUsdc(USDC.address, ALICE_CS, "60000000") }, {});
    expect(big.verdict!.rule).toBe("PER_TX_CAP");   // the kernel's caps still apply
  });
  it("invoice fraud: the printed payee is a saved contact but the address is not hers -> RECIPIENT_MISMATCH, nothing pending", async () => {
    const r = rig();
    const { id } = await scanned(r, { bytes: fakeImage({ to: ATTACKER, token: "USDC", amountBase: "5000000", payeeName: "Alice", invoiceNo: "INV-7" }) });
    expect(r.p.docStatus(id)).toMatchObject({ status: "ready", kind: "image", recipientKnown: false });
    const t = await r.p.documentIntent({ document: id });
    expect(t).toMatchObject({ status: "denied", verdict: { rule: "RECIPIENT_MISMATCH" } });
    expect(r.p.pendingApprovals()).toEqual([]);
    expect(r.kernel.calls).toEqual([]);
    expect(r.p.docStatus(id)!.status).toBe("ready");   // a denial is not the one successful proposal
    const ok = await scanned(r, { bytes: fakeImage({ to: ALICE_CS, token: "USDC", amountBase: "5000000", payeeName: "Alice", invoiceNo: "INV-8", warnings: ["CHAIN_DEFAULTED", "OCR_LOW_CONFIDENCE"] }) });
    const a = (await r.p.documentIntent({ document: ok.id })).approval!;
    expect(a.decoded).toMatchObject({ toProv: "ADDRESS_BOOK", toLabel: "Alice" });
    expect(a.document).toMatchObject({ kind: "image", payeeName: "Alice", invoiceNo: "INV-8", sources: { chain: "defaulted" }, warnings: ["CHAIN_DEFAULTED", "OCR_LOW_CONFIDENCE"] });
    // shown once, by the approval window's document block (ui/common/docText.ts), not repeated as banners
    expect(a.warnings.some((w) => /does not say which chain|text recognition was not confident/i.test(w))).toBe(false);
  });
  it("the chain: stated and different -> refused (by the reader, and again by the orchestrator)", async () => {
    const r = rig();
    const { id, u } = await scanned(r, { text: payEth(ALICE_CS, "1", 1) });
    expect(u).toMatchObject({ http: 200, body: { status: "refused", code: "QR_WRONG_CHAIN" } });
    expect(r.p.docStatus(id)).toMatchObject({ status: "refused", code: "QR_WRONG_CHAIN", found: { recipient: false } });
    expect((await r.p.documentIntent({ document: id })).verdict!.rule).toBe("DOC_REFUSED");
    r.reader.mode = "badChain";   // a reader that lets it through: the orchestrator checks the chain itself
    const b = await scanned(r, { text: payEth(ALICE_CS, "1", 11155111) });
    expect((await r.p.documentIntent({ document: b.id })).verdict!.rule).toBe("QR_WRONG_CHAIN");
  });
  it("reader refusals come back as their code; a secret is refused before the reader and nothing (not even the hash) is kept", async () => {
    const r = rig({ maxOpen: 20 });
    const code = async (input: DocUploadInput) => { const { u } = await scanned(r, input); return u.http === 200 ? u.body.code ?? u.body.status : u.http; };
    expect(await code({ text: `ethereum:${USDC.address}@11155111/approve?address=${ATTACKER}&uint256=1` })).toBe("QR_UNSUPPORTED_CALL");
    expect(await code({ text: "upi://pay?pa=shop@bank&am=100" })).toBe("QR_FIAT_PAYMENT");
    expect(await code({ text: "https://example.com/pay" })).toBe("QR_IS_A_LINK");
    expect(await code({ text: payEth(ALICE_CS, "1", null, "foo=bar") })).toBe("QR_UNKNOWN_PARAMETER");
    expect(await code({ bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]) })).toBe("DOC_UNSUPPORTED_TYPE");
    const calls = r.reader.calls;
    const { id, u } = await scanned(r, { text: SEED });
    expect(u).toMatchObject({ http: 200, body: { status: "refused", code: "DOC_SECRET" } });
    expect((u as any).body.sha256Prefix).toBeUndefined();
    expect(r.reader.calls).toBe(calls);   // never reached the reader
    expect(r.p.docStatus(id)).toMatchObject({ status: "refused", code: "DOC_SECRET" });
    const img = await scanned(r, { bytes: fakeImage({ payeeName: SEED }) });   // a secret found by the reader in an image
    expect(img.u).toMatchObject({ http: 200, body: { status: "refused", code: "DOC_SECRET" } });
    expect((img.u as any).body.sha256Prefix).toBeUndefined();
    expect(r.auditText()).not.toContain("abandon ability");
  });
  it("fail closed: a reader that throws, hangs or breaks its contract -> DOC_UNREADABLE; no reader -> scan refused", async () => {
    for (const mode of ["throw", "hang", "garbage"] as const) {
      const r = rig(); r.reader.mode = mode;
      const { id, u } = await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "1")) });
      expect(u, mode).toMatchObject({ http: 200, body: { status: "refused", code: "DOC_UNREADABLE" } });
      expect((await r.p.documentIntent({ document: id })).verdict!.rule).toBe("DOC_REFUSED");
    }
    const n = rig({ reader: null });
    expect(n.p.docCreate()).toEqual({ status: "denied", code: "DOC_READER_UNAVAILABLE" });
  });
  it("slot lifecycle: unknown, waiting, one upload, open cap, expiry (upload 410, propose DOC_EXPIRED, audit line)", async () => {
    const r = rig();
    expect((await r.p.documentIntent({ document: "doc:" + "a".repeat(26) })).verdict!.rule).toBe("DOC_UNKNOWN");
    expect((await r.p.documentIntent({ document: "nope" })).verdict!.rule).toBe("INTENT_INVALID");
    expect(r.p.docStatus("doc:" + "a".repeat(26))).toBeUndefined();
    expect(await r.p.docUpload("doc:" + "a".repeat(26), { text: "x" })).toMatchObject({ http: 404 });
    const ids: string[] = [];
    for (let i = 0; i < DOC_MAX_OPEN; i++) { const c = r.p.docCreate(); expect(c.status).toBe("waiting"); ids.push((c as any).document); }
    expect(r.p.docCreate()).toEqual({ status: "denied", code: "DOC_SLOT_LIMIT" });
    expect((await r.p.documentIntent({ document: ids[0]! })).verdict!.rule).toBe("DOC_NOT_READY");
    expect((await r.p.docUpload(ids[0]!, { text: payEth(ALICE_CS, "1") })).http).toBe(200);
    expect(await r.p.docUpload(ids[0]!, { text: payEth(ATTACKER, "1") })).toMatchObject({ http: 409 });   // one file per slot
    r.tick(601);
    expect(r.p.docStatus(ids[0]!)).toMatchObject({ status: "expired" });
    expect(await r.p.docUpload(ids[1]!, { text: payEth(ALICE_CS, "1") })).toMatchObject({ http: 410 });
    expect((await r.p.documentIntent({ document: ids[0]! })).verdict!.rule).toBe("DOC_EXPIRED");
    expect(r.p.docCreate().status).toBe("waiting");   // expired slots free the cap
    expect(r.auditLines().filter((l) => l.verdict?.rule === "DOC_EXPIRED" && /^document slot doc:/.test(l.verdict.reason)).length).toBe(DOC_MAX_OPEN);
  });
  it("document proposals count against the agent's pending cap", async () => {
    const r = rig();
    for (let i = 1; i <= AGENT_MAX_PENDING; i++) expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: String(i), token: "USDC" }) })).status).toBe("pending_approval");
    const { id } = await scanned(r, { text: payUsdc(USDC.address, ALICE_CS, "9000000") });
    expect((await r.p.documentIntent({ document: id })).verdict!.rule).toBe("AGENT_PENDING_LIMIT");
    expect(r.p.docStatus(id)!.status).toBe("ready");
  });
  it("duplicate warning (not a denial): the same file, or the same payee + amount + token + invoice number, already signed in this run", async () => {
    const r = rig({ maxOpen: 10 });
    const req = payUsdc(USDC.address, ALICE_CS, "4000000");
    const first = (await r.p.documentIntent({ document: (await scanned(r, { text: req })).id })).approval!;
    expect(first.document!.duplicate).toBeUndefined();
    const again = (await r.p.documentIntent({ document: (await scanned(r, { text: req })).id })).approval!;
    expect(again.document!.duplicate).toBeUndefined();   // the first one is not signed yet
    expect((await approveAndSign(r, first.approvalId, "4")).ok).toBe(true);
    const third = await r.p.documentIntent({ document: (await scanned(r, { text: req })).id });
    expect(third.status).toBe("pending_approval");
    expect(third.approval!.document!.duplicate).toMatch(/same file/);
    expect(third.approval!.warnings.some((w) => /DUPLICATE/i.test(w))).toBe(false);   // shown once, in the document block
    expect(third.approval!.document!.previousPayments).toBe(1);
    // an invoice image: same payee, amount, token and invoice number, different file
    const inv = (n: string, payeeName: string | null) => fakeImage({ to: ALICE_CS, token: "USDC", amountBase: "3000000", invoiceNo: n, payeeName });
    const i1 = (await r.p.documentIntent({ document: (await scanned(r, { bytes: inv("A-1", "Alice") })).id })).approval!;
    expect((await approveAndSign(r, i1.approvalId, "3")).ok).toBe(true);
    expect((await r.p.documentIntent({ document: (await scanned(r, { bytes: inv("A-1", null) })).id })).approval!.document!.duplicate).toMatch(/invoice number A-1/);
    expect((await r.p.documentIntent({ document: (await scanned(r, { bytes: inv("A-2", null) })).id })).approval!.document!.duplicate).toBeUndefined();
  });
  it("audit: every step, with the document's sha256 prefix and kind; never the document's text", async () => {
    const r = rig();
    const req = payUsdc(USDC.address, ALICE_CS, "5000000");
    const { id } = await scanned(r, { text: req });
    const inv = await scanned(r, { bytes: fakeImage({ to: ALICE_CS, token: "USDC", amountBase: "1000000", payeeName: "Alice Wonderland Trading", invoiceNo: "ZX-99" }) });
    const t = await r.p.documentIntent({ document: id });
    await r.p.documentIntent({ document: inv.id, amount: "2" });   // conflict -> denied
    const lines = r.auditLines();
    const slot = lines.find((l) => l.verdict?.rule === "DOC_SLOT");
    expect(slot).toMatchObject({ source: "agent", skill: "scan_document" });
    const read = lines.find((l) => l.verdict?.rule === "DOC_READ");
    expect(read.document).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{16}$/), kind: "qr" });
    expect(read.source).toBeUndefined();   // the intake page is the app's own window
    const prop = lines.find((l) => l.approval_id === t.approval!.approvalId);
    expect(prop).toMatchObject({ source: "agent", skill: "propose_document_payment", document: { kind: "qr" } });
    expect(lines.find((l) => l.verdict?.rule === "DOC_AMOUNT_CONFLICT")).toMatchObject({ source: "agent", document: { kind: "image" } });
    const text = r.auditText();
    expect(text).not.toContain(req);
    expect(text).not.toContain("Wonderland");
    expect(text).not.toContain("ZX-99");
  });
  it("reads run one at a time (a queue, not 429): concurrent uploads to different slots all succeed, never overlapping", async () => {
    const r = rig();
    r.reader.delayMs = 30;
    const ids = [r.p.docCreate(), r.p.docCreate(), r.p.docCreate()].map((c) => (c as any).document as string);
    const out = await Promise.all(ids.map((id, i) => r.p.docUpload(id, { bytes: fakeQr(payEth(ALICE_CS, String(i + 1))) })));
    expect(out.map((u) => u.http === 200 && u.body.status)).toEqual(["ready", "ready", "ready"]);
    expect(r.reader.maxInFlight).toBe(1);
    r.reader.mode = "throw";   // a failing read does not block the queue
    const bad = await scanned(r, { bytes: fakeQr("x") });
    r.reader.mode = null;
    const good = await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "9")) });
    expect([bad.u, good.u].map((u) => (u as any).body.status)).toEqual(["refused", "ready"]);
  });
  it("an address read by OCR without a checksum gets its own warning in the approval (document block)", async () => {
    const r = rig();
    const { id } = await scanned(r, { bytes: fakeImage({ to: CAROL.toLowerCase(), token: "USDC", amountBase: "1000000", warnings: ["CHAIN_DEFAULTED", "NO_CHECKSUM"] }) });
    const a = (await r.p.documentIntent({ document: id })).approval!;
    expect(documentWarnings(a.document!.kind, a.document!.warnings).some((w) => /read by text recognition.*character by character/.test(w))).toBe(true);
    const q = await scanned(r, { text: payEth(CAROL.toLowerCase(), "1") });   // a QR without checksum: the plain NO_CHECKSUM sentence only
    const qa = (await r.p.documentIntent({ document: q.id })).approval!;
    expect(documentWarnings(qa.document!.kind, qa.document!.warnings).some((w) => /text recognition/.test(w))).toBe(false);
  });
  it("delete-all wipes every document", async () => {
    const r = rig();
    const { id } = await scanned(r, { text: payEth(ALICE_CS, "1") });
    r.p.clearAll();
    expect(r.p.docStatus(id)).toBeUndefined();
  });
  it("delete-all while a document payment is being built: no approval appears afterwards (DOC_WIPED)", async () => {
    const r = rig();
    const { id } = await scanned(r, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
    const sim = r.sim.simulate.bind(r.sim);
    r.sim.simulate = async (tx, from) => { r.p.clearAll(); return sim(tx, from); };   // the user presses delete-all mid-proposal
    const t = await r.p.documentIntent({ document: id });
    expect(t).toMatchObject({ status: "denied", verdict: { rule: "DOC_WIPED" } });
    expect(r.p.pendingApprovals()).toEqual([]);
    expect(r.p.docStatus(id)).toBeUndefined();
  });
  it("a different amount / token than the document's spends the slot: the agent gets one guess, not a probe loop", async () => {
    const r = rig({ maxOpen: 20 });
    const a = await scanned(r, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
    expect((await r.p.documentIntent({ document: a.id, amount: "6" })).verdict!.rule).toBe("DOC_AMOUNT_CONFLICT");
    expect(r.p.docStatus(a.id)).toMatchObject({ status: "refused", code: "DOC_AMOUNT_CONFLICT" });
    expect((await r.p.documentIntent({ document: a.id, amount: "5" })).verdict!.rule).toBe("DOC_REFUSED");   // the right guess is too late
    const b = await scanned(r, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
    expect((await r.p.documentIntent({ document: b.id, token: "ETH" })).verdict!.rule).toBe("DOC_TOKEN_CONFLICT");
    expect((await r.p.documentIntent({ document: b.id })).verdict!.rule).toBe("DOC_REFUSED");
    expect(r.p.pendingApprovals()).toEqual([]);
  });
  it("a read that overran its timeout still holds the read queue until it settles (reads never overlap)", async () => {
    const r = rig();
    r.reader.delayMs = 400;   // > readTimeoutMs (150), < the hard limit (4 x 150)
    const first = await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "1")) });
    expect((first.u as any).body).toMatchObject({ status: "refused", code: "DOC_UNREADABLE" });   // the caller timed out
    r.reader.delayMs = 0;
    const second = await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "2")) });
    expect((second.u as any).body.status).toBe("ready");
    expect(r.reader.maxInFlight).toBe(1);   // the second read waited for the first, still decoding, to finish
  });
  it("a read that never settles releases the queue after the hard limit", async () => {
    const r = rig();
    r.reader.mode = "hang";
    await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "1")) });
    r.reader.mode = null;
    const t0 = Date.now();
    const next = await scanned(r, { bytes: fakeQr(payEth(ALICE_CS, "2")) });
    expect((next.u as any).body.status).toBe("ready");
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

// ------------------------------------------------------------------------------------------------ HTTP
describe("HTTP: agent document routes (no token, no Origin) and the intake upload (intake Origin + intake token only)", () => {
  const r = rig({ maxOpen: 20 });
  const tokens = newWindowTokens();
  const server = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: r.chain, kernel: r.kernel, simulator: r.sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => false, now: () => TS, windowTokens: tokens });
  const INTAKE = "http://127.0.0.1:5176", CHAT = "http://127.0.0.1:5173", APPROVAL = "http://127.0.0.1:5174";
  let base = "";
  const up = async () => { if (!base) base = `http://127.0.0.1:${await listen(server, 0)}`; return base; };
  afterAll(() => { server.close(); });
  const call = async (method: string, path: string, o: { json?: unknown; bytes?: Uint8Array; type?: string; origin?: string; token?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (o.json !== undefined) headers["content-type"] = "application/json";
    if (o.bytes !== undefined) headers["content-type"] = "application/octet-stream";
    if (o.type) headers["content-type"] = o.type;
    if (o.origin) headers.origin = o.origin;
    if (o.token) headers[TOKEN_HEADER] = o.token;
    const res = await fetch((await up()) + path, { method, headers, body: o.json !== undefined ? JSON.stringify(o.json) : (o.bytes as any) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })(), headers: res.headers };
  };
  const create = async () => (await call("POST", "/api/agent/documents", { json: {} })).json.document as string;
  const upload = (id: string, o: Parameters<typeof call>[2]) => call("POST", `/api/documents/${id}/upload`, o);

  it("scope table: exactly the two intake routes need the intake token", () => {
    const id = "doc:" + "b".repeat(26);
    expect(requiredScope("POST", `/api/documents/${id}/upload`)).toBe("intake");
    expect(requiredScope("GET", `/api/documents/${id}`)).toBe("intake");
    for (const [m, p] of [["GET", `/api/documents/${id}/upload`], ["POST", `/api/documents/${id}`], ["POST", "/api/documents"], ["POST", `/api/documents/doc:x/upload`]])
      expect(requiredScope(m!, p!), `${m} ${p}`).toBe("chat");
  });
  it("agent side: create, kinds-only status, strict propose body; any Origin refused", async () => {
    expect((await call("POST", "/api/agent/documents", { json: {}, origin: CHAT })).status).toBe(403);
    expect((await call("POST", "/api/agent/documents", { json: { file: "x" } })).status).toBe(400);
    const id = await create();
    expect(id).toMatch(DOC_RE);
    expect((await call("GET", `/api/agent/documents/${id}`)).json).toMatchObject({ status: "waiting", found: { recipient: false } });
    expect((await call("GET", `/api/agent/documents/${encodeURIComponent(id)}`)).status).toBe(200);
    expect((await call("GET", `/api/agent/documents/doc:${"c".repeat(26)}`)).status).toBe(404);
    expect((await upload(id, { bytes: fakeQr(payUsdc(USDC.address, CAROL, "2000000")), origin: INTAKE, token: tokens.intake })).json.status).toBe("ready");
    const st = await call("GET", `/api/agent/documents/${id}`);
    expect(st.json).toEqual({ document: id, status: "ready", expires: expect.any(String), kind: "qr", found: { recipient: true, amount: true, token: true }, recipientKnown: false });
    expect(st.text).not.toMatch(RAW_ADDR);
    expect(st.text).not.toContain("2000000");
    for (const extra of [{ to: ATTACKER }, { amount: "2", recipient: CAROL }, { address: CAROL }])
      expect((await call("POST", "/api/agent/documents/propose", { json: { document: id, ...extra } })).status, JSON.stringify(extra)).toBe(400);
    expect((await call("POST", "/api/agent/documents/propose", { json: { document: "doc:1" } })).status).toBe(400);
    expect((await call("POST", "/api/agent/documents/propose", { json: { document: id }, origin: INTAKE })).status).toBe(403);
    const p = await call("POST", "/api/agent/documents/propose", { json: { document: id, memo: "invoice" } });
    expect(p.json).toMatchObject({ status: "pending_approval", approval: { verdictKind: "CONFIRM", confirm: "amount+last4" } });
    expect(p.text).not.toMatch(RAW_ADDR);
    // the full view (approval token) carries the document block
    const v = await call("GET", `/api/approvals/${p.json.approval.approvalId}`, { origin: APPROVAL, token: tokens.approval });
    expect(v.json.document).toMatchObject({ kind: "qr", printedTo: CAROL, contact: null });
    expect((await call("POST", `/api/approvals/${p.json.approval.approvalId}/approve`, { json: { typed: CAROL.slice(-4), typedAmount: 2 }, origin: APPROVAL, token: tokens.approval })).status).toBe(400);
    const ok = await call("POST", `/api/approvals/${p.json.approval.approvalId}/approve`, { json: { typed: CAROL.slice(-4), typedAmount: "2" }, origin: APPROVAL, token: tokens.approval });
    expect(ok.json).toMatchObject({ ok: true });
  });
  it("upload: refused without the intake Origin, without the intake token, or with another window's token; nothing changes", async () => {
    const id = await create();
    const body = fakeQr(payEth(ATTACKER, "1"));
    expect((await upload(id, { bytes: body, token: tokens.intake })).status).toBe(403);                     // no Origin (a local process)
    expect((await upload(id, { bytes: body, origin: CHAT, token: tokens.intake })).status).toBe(403);
    expect((await upload(id, { bytes: body, origin: APPROVAL, token: tokens.intake })).status).toBe(403);
    expect((await upload(id, { bytes: body, origin: "http://evil.example", token: tokens.intake })).status).toBe(403);
    expect((await upload(id, { bytes: body, origin: INTAKE })).status).toBe(401);                           // forged Origin, no token
    expect((await upload(id, { bytes: body, origin: INTAKE, token: tokens.chat })).status).toBe(401);
    expect((await upload(id, { bytes: body, origin: INTAKE, token: tokens.approval })).status).toBe(401);
    expect((await upload(id, { bytes: body, origin: INTAKE, token: "x".repeat(43) })).status).toBe(401);
    expect((await call("GET", `/api/documents/${id}`, { origin: INTAKE, token: tokens.chat })).status).toBe(401);
    expect((await call("GET", `/api/agent/documents/${id}`)).json.status).toBe("waiting");
    // the intake token opens nothing else
    expect((await call("GET", "/api/contacts", { origin: INTAKE, token: tokens.intake })).status).toBe(401);
    expect((await call("GET", "/api/approvals/pending", { origin: INTAKE, token: tokens.intake })).status).toBe(401);
    expect((await call("POST", "/api/chat", { json: { text: "hi" }, origin: INTAKE, token: tokens.intake })).status).toBe(401);
  });
  it("upload: content type, size (declared length refused before the body is read), unknown / used / expired slots", async () => {
    const id = await create();
    const ok = { origin: INTAKE, token: tokens.intake };
    expect((await upload(id, { ...ok, bytes: fakeQr("x"), type: "image/png" })).status).toBe(415);
    expect((await upload(id, { ...ok, bytes: fakeQr("x"), type: "text/plain" })).status).toBe(415);
    // raw HTTP: the status as soon as the server answers (it may close the connection while the client is still writing)
    const port = Number(new URL(await up()).port);
    const rawUpload = (headers: Record<string, string>, chunks: Buffer[]) => new Promise<number>((resolve, reject) => {
      let done = false;
      const rq = request({ host: "127.0.0.1", port, method: "POST", path: `/api/documents/${id}/upload`, headers: { origin: INTAKE, [TOKEN_HEADER]: tokens.intake, "content-type": "application/octet-stream", ...headers } },
        (res) => { done = true; res.resume(); resolve(res.statusCode ?? 0); rq.destroy(); });
      rq.on("error", (e) => { if (!done) reject(e); });
      for (const c of chunks) rq.write(c);
    });
    // a declared 50 MB body is refused at once: the server answers without waiting for (or reading) the body; only 16 bytes are sent
    expect(await rawUpload({ "content-length": String(50 * 1024 * 1024) }, [Buffer.alloc(16)])).toBe(413);
    // no declared length (chunked): counted while reading, refused past 3 MB
    expect(await rawUpload({ "transfer-encoding": "chunked" }, [Buffer.alloc(2 * 1024 * 1024), Buffer.alloc(1024 * 1024 + 10)])).toBe(413);
    expect((await upload(id, { ...ok, json: { text: payEth(ALICE_CS, "1"), extra: 1 } })).status).toBe(400);
    expect((await upload(id, { ...ok, json: { text: "" } })).status).toBe(400);
    expect((await upload("doc:" + "d".repeat(26), { ...ok, json: { text: payEth(ALICE_CS, "1") } })).status).toBe(404);
    expect((await call("GET", `/api/agent/documents/${id}`)).json.status).toBe("waiting");   // none of the refused uploads used the slot
    const good = await upload(id, { ...ok, json: { text: payEth(ALICE_CS, "1000000000000000") } });
    expect(good.json).toMatchObject({ status: "ready", fields: { to: ALICE_CS, amount: "0.001", token: "ETH", chainId: 11155111 } });
    expect((await upload(id, { ...ok, json: { text: payEth(ATTACKER, "1") } })).status).toBe(409);
    const view = await call("GET", `/api/documents/${id}`, ok);
    expect(view.json).toMatchObject({ status: "ready", fields: { to: ALICE_CS } });
  });
  it("CORS preflight from the intake page lists the token header", async () => {
    const res = await fetch((await up()) + `/api/documents/doc:${"e".repeat(26)}/upload`, { method: "OPTIONS", headers: { origin: INTAKE, "access-control-request-method": "POST", "access-control-request-headers": "content-type, x-quayline-token" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(INTAKE);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/x-quayline-token/);
  });
});

// ------------------------------------------------------------------------------------------------ V-025: the chat window's own 📷 button
describe("chat window: photo / QR invoices without an agent (V-025)", () => {
  it("same checks as the agent path; amount typed by the user is labelled as theirs; no agent wording, no agent cap", async () => {
    const r = rig({ maxOpen: 20 });
    // the agent's pending cap is full: the user's own chat-window proposal is not an agent proposal
    for (let i = 1; i <= AGENT_MAX_PENDING; i++) expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", amount: String(i), token: "USDC" }) })).status).toBe("pending_approval");
    const c = r.p.docCreate("chat");
    if (c.status !== "waiting") throw new Error(c.code);
    await r.p.docUpload(c.document, { text: payUsdc(USDC.address, ALICE_CS) });   // no amount in the QR
    expect((await r.p.documentIntent({ document: c.document }, "chat")).verdict!.rule).toBe("SLOT_AMOUNT");
    const t = await r.p.documentIntent({ document: c.document, amount: "7" }, "chat");   // not 1..5: those are the agent's identical transfers
    expect(t.status).toBe("pending_approval");
    const a = t.approval!;
    expect(a.decoded).toMatchObject({ toChecksum: ALICE_CS, toProv: "ADDRESS_BOOK", amount: "7", token: "USDC" });
    expect(a.document!.sources).toMatchObject({ amount: "you", token: "document" });
    expect(a.warnings.join(" ")).toMatch(/you typed the AMOUNT in the chat window/);
    expect(a.warnings.join(" ")).not.toMatch(/connected agent/);
    expect(a.publicFootprint.join(" ")).toMatch(/no model saw the image/);
    const lines = r.auditLines().filter((l) => l.approval_id === a.approvalId);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => l.source === "agent").map((l) => JSON.stringify(l).slice(0, 300))).toEqual([]);
  });
  it("a different amount than the document's is refused and spends the slot, exactly like the agent path", async () => {
    const r = rig();
    const c = r.p.docCreate("chat"); if (c.status !== "waiting") throw new Error(c.code);
    await r.p.docUpload(c.document, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
    expect((await r.p.documentIntent({ document: c.document, amount: "6" }, "chat")).verdict!.rule).toBe("DOC_AMOUNT_CONFLICT");
    expect((await r.p.documentIntent({ document: c.document, amount: "5" }, "chat")).verdict!.rule).toBe("DOC_REFUSED");
  });
  it("HTTP: chat-window token only; the response carries the intake link (the image never comes through here)", async () => {
    const r = rig();
    const tokens = newWindowTokens();
    const server = createApiServer({ pipeline: r.p, vault: r.vault, audit: r.audit, chain: r.chain, kernel: r.kernel, simulator: r.sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => false, now: () => TS, windowTokens: tokens });
    const base = `http://127.0.0.1:${await listen(server, 0)}`;
    const CHAT = "http://127.0.0.1:5173";
    const call = (method: string, path: string, json?: unknown, token?: string) =>
      fetch(base + path, { method, headers: { origin: CHAT, ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { [TOKEN_HEADER]: token } : {}) }, body: json !== undefined ? JSON.stringify(json) : undefined });
    try {
      expect((await call("POST", "/api/chat/documents", {})).status).toBe(401);
      expect((await call("POST", "/api/chat/documents", { file: "x" }, tokens.chat)).status).toBe(400);
      const c = await (await call("POST", "/api/chat/documents", {}, tokens.chat)).json();
      expect(c).toMatchObject({ status: "waiting", document: expect.stringMatching(DOC_RE), intakeUrl: `http://127.0.0.1:5176/?doc=${c.document}` });
      await r.p.docUpload(c.document, { text: payUsdc(USDC.address, ALICE_CS, "5000000") });
      const st = await (await call("GET", `/api/chat/documents/${c.document}`, undefined, tokens.chat)).json();
      expect(st).toMatchObject({ status: "ready", found: { recipient: true, amount: true, token: true } });
      expect(JSON.stringify(st)).not.toMatch(RAW_ADDR);
      expect((await call("POST", "/api/chat/documents/propose", { document: c.document, to: ATTACKER }, tokens.chat)).status).toBe(400);
      const p = await (await call("POST", "/api/chat/documents/propose", { document: c.document }, tokens.chat)).json();
      expect(p).toMatchObject({ status: "pending_approval", approval: { decoded: { amount: "5", token: "USDC" } } });
    } finally { server.close(); }
  });
});
