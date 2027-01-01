// V-044: a payment can be saved under the user's own category. The approval window suggests one from the payment's reason, the user
// keeps / changes / clears it, it is stored with the ledger row when the payment is recorded, and the semantic layer then counts it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Hex, Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { SemanticTools } from "../src/semantic/tools.ts";
import { requiredScope } from "../src/windowAuth.ts";
import { ALICE, ME, USDC, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;
const send = (amount: string, memo: string | null): Intent => ({ action: "transfer", to: "contact:alice", amount, token: "USDC", memo, question: null, period_days: null, duration_days: null });
const hash = (b: string) => ("0x" + b.repeat(32)) as Hex;

function rig(planned: () => Intent) {
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const chain = new FakeChain(); const clock = { t: TS };
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain, vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-cat-")), () => new Date(clock.t * 1000)),
    account: () => ME, chainId: 11155111, now: () => clock.t,
    planner: { async plan() { return planned(); } }, reader: { async read() { return []; } },
  });
  const ask = async (text: string) => { clock.t += 1; return p.turn({ text }); };
  const sign = async (id: string, h: Hex) => { const ap = await p.approve(id); expect(ap.ok).toBe(true); chain.txs.set(h, { from: ME, to: ap.tx!.to, value: 0n, input: ap.tx!.data, nonce: Number(ap.tx!.nonce) }); return p.signed(id, { txHash: h }); };
  return { p, vault, ask, sign };
}

describe("the approval window offers a category", () => {
  it("from the payment's reason: a short reason is suggested as it is; one that matches an existing category uses that name", async () => {
    const r = rig(() => send("5", "grocery"));
    const a = await r.ask("pay Alice 5 USDC for grocery");
    expect(a.approval!.category).toEqual({ suggested: "grocery", known: [] });
    r.vault.addExpense({ day: "2027-01-03", token: USDC.address, amount: "1000000", category: "groceries" });   // the user already has "groceries"
    const b = await r.ask("pay Alice 5 USDC for grocery");
    expect(b.approval!.category).toEqual({ suggested: "groceries", known: ["groceries"] });
  });
  it("a reason the user did not write (from a document, an attachment, the model) pre-fills nothing; the user's existing categories are still offered", async () => {
    const r = rig(() => send("5", "groceries"));
    r.vault.addExpense({ day: "2027-01-03", token: USDC.address, amount: "1000000", category: "groceries" });
    const a = await r.ask("pay Alice 5 USDC");   // "groceries" is the model's (or an invoice's) word, not the user's
    expect(a.approval!.category).toEqual({ suggested: null, known: ["groceries"] });
    const b = await r.ask("pay Alice 5 USDC, it's for Groceries");
    expect(b.approval!.category!.suggested).toBe("groceries");
  });
  it("no reason, or a long one: nothing suggested, but the field is still offered", async () => {
    const none = rig(() => send("5", null)); expect((await none.ask("pay Alice 5 USDC")).approval!.category).toEqual({ suggested: null, known: [] });
    const long = rig(() => send("5", "dinner with the whole team")); expect((await long.ask("pay Alice 5 USDC for dinner with the whole team")).approval!.category!.suggested).toBeNull();
  });
});

describe("what the user keeps is stored with the payment", () => {
  it("kept as suggested -> saved; changed -> the changed one; cleared -> none", async () => {
    const kept = rig(() => send("5", "grocery"));
    const a = await kept.ask("pay Alice 5 USDC for grocery");
    expect(kept.p.setCategory(a.approval!.approvalId, "Grocery ").category).toBe("grocery");
    await kept.sign(a.approval!.approvalId, hash("a1"));
    expect(kept.vault.ledger()[0]).toMatchObject({ amount: "5000000", category: "grocery" });

    const changed = rig(() => send("5", "grocery"));
    const b = await changed.ask("pay Alice 5 USDC for grocery"); changed.p.setCategory(b.approval!.approvalId, "food");
    await changed.sign(b.approval!.approvalId, hash("b2")); expect(changed.vault.ledger()[0]!.category).toBe("food");

    const cleared = rig(() => send("5", "grocery"));
    const c = await cleared.ask("pay Alice 5 USDC for grocery"); cleared.p.setCategory(c.approval!.approvalId, "food"); cleared.p.setCategory(c.approval!.approvalId, "");
    await cleared.sign(c.approval!.approvalId, hash("c3")); expect(cleared.vault.ledger()[0]!.category ?? null).toBeNull();
  });
  it("a payment the user never touched the field for is saved with no category (the suggestion alone saves nothing)", async () => {
    const r = rig(() => send("5", "grocery"));
    const a = await r.ask("pay Alice 5 USDC for grocery"); await r.sign(a.approval!.approvalId, hash("d4"));
    expect(r.vault.ledger()[0]!.category ?? null).toBeNull();
  });
  it("refused: a bad name, an unknown approval, a payment that is already signed", async () => {
    const r = rig(() => send("5", null));
    const a = await r.ask("pay Alice 5 USDC"); const id = a.approval!.approvalId;
    for (const bad of ["gro;ceries", "x".repeat(31), "<b>"]) expect(r.p.setCategory(id, bad), bad).toMatchObject({ ok: false });
    expect(r.p.setCategory("0x" + "00".repeat(32), "food")).toMatchObject({ ok: false, reason: "unknown approval" });
    await r.sign(id, hash("e5"));
    expect(r.p.setCategory(id, "food")).toMatchObject({ ok: false, reason: "this payment is no longer open" });
  });
  it("the route needs the approval-window token, so an agent can never set a category", () => {
    expect(requiredScope("POST", "/api/approvals/0x" + "ab".repeat(32) + "/category")).toBe("approval");
  });
});

describe("the semantic layer counts what the user saved", () => {
  it("'groceries' includes a payment saved under it, with no budget and no noted expense", async () => {
    const r = rig(() => send("5", "grocery"));
    const a = await r.ask("pay Alice 5 USDC for grocery"); r.p.setCategory(a.approval!.approvalId, "groceries"); await r.sign(a.approval!.approvalId, hash("f6"));
    const t = new SemanticTools({ vault: r.vault as never, now: () => TS + 60 });
    const day = new Date((TS + 60) * 1000).toISOString().slice(0, 10);
    expect(t.run("spend_total", { from: day, to: day, token: "USDC", category: "grocery" })).toMatchObject({ ok: true, payments: { count: 1, total: "5" }, total: "5" });
    expect(t.run("spend_total", { from: day, to: day, token: "USDC", category: "rent" })).toMatchObject({ ok: false, code: "CATEGORY_UNKNOWN" });
  });
});
