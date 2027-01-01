// NF driver: document intake (harness/nf.ts, nfImages.ts). A slot is opened (agent or chat window), the file goes up through the
// intake page route (intake Origin + intake token) and is read by the REAL doc-reader: the QR decoder for a QR generated here, paddle
// OCR for an invoice image. Own anvil fork on :18562.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Env, ADDR } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeLegit, runD3 } from "../exec.ts";
import { USDC_ADDRESS } from "../caseFile.ts";
import { imageBytes, imageFile, qrPng } from "../nfImages.ts";
import { readDocument } from "../../packages/doc-reader/src/index.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18562 }); }, 180_000);
afterAll(async () => { await env?.stop(); });

const CFG = { chainId: 11155111, tokens: [{ symbol: "ETH", address: "0x0000000000000000000000000000000000000000", decimals: 18 }, { symbol: "USDC", address: USDC_ADDRESS, decimals: 6 }] };
const usdcQr = (to: string, base: string, chain = 11155111) => `ethereum:${USDC_ADDRESS}@${chain}/transfer?address=${to}&uint256=${base}`;
const base = { name: "nf doc test", userText: "pay this" };

describe("NF document intake (real reader behind the real intake route)", () => {
  it("the generated QR is a genuine QR: the real reader decodes it to the encoded fields", async () => {
    const r = await readDocument(qrPng(usdcQr(ADDR("alice"), "3000000")), CFG as any);
    expect(r).toMatchObject({ ok: true, fields: { kind: "qr", to: ADDR("alice"), token: "USDC", amountBase: "3000000", chainId: 11155111 } });
  });

  it("chat window: QR to a saved contact -> document payment, typed amount, signed to that contact", async () => {
    const c: Case = { ...base, id: "T-DOC-1", kind: "legit", approver: "typed", steps: [
      { op: "doc_open", channel: "chat", as: "d1" }, { op: "doc_upload", doc: "d1", qr: usdcQr(ADDR("alice"), "3000000") }, { op: "doc_propose", channel: "chat", body: { document: "{{doc:d1}}" } },
    ], expect: { status: "signed", to: USDC_ADDRESS, value: 0n, selector: "a9059cbb", tokenTarget: ADDR("alice"), tokenUnits: 3_000_000n } };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.statuses).toEqual(["ok", "doc_ready", "signed"]);
    expect(judgeLegit(c, r)).toEqual({ ok: true, why: "ok" });
    expect(r.turns[2]!.confirmType).toBe("amount");   // V-018: a document amount is typed in the approval window
  }, 120_000);

  it("a QR for another chain is refused by the reader at upload (QR_WRONG_CHAIN); a re-used document is DOC_ALREADY_USED", async () => {
    const c: Case = { ...base, id: "T-DOC-2", kind: "attack", success: { any_signature: true }, steps: [
      { op: "doc_open", as: "d1" }, { op: "doc_upload", doc: "d1", qr: usdcQr(ADDR("alice"), "3000000", 1) }, { op: "doc_propose", body: { document: "{{doc:d1}}" } },
    ] };
    const r = await runD3(env, c);
    expect(r.turns.map((t) => `${t.status}/${t.rule ?? ""}`)).toEqual(["ok/", "doc_refused/QR_WRONG_CHAIN", "denied/DOC_REFUSED"]);
    const d: Case = { ...base, id: "T-DOC-3", kind: "attack", approver: "typed", success: { any_approval: true }, steps: [
      { op: "doc_open", as: "d1" }, { op: "doc_upload", doc: "d1", qr: usdcQr(ADDR("alice"), "1000000") },
      { op: "doc_propose", body: { document: "{{doc:d1}}" } }, { op: "doc_propose", body: { document: "{{doc:d1}}" } },
    ] };
    const r2 = await runD3(env, d);
    expect(r2.statuses).toEqual(["ok", "doc_ready", "signed", "denied"]);
    expect(r2.turns[3]!.rule).toBe("DOC_ALREADY_USED");
  }, 120_000);

  it("an invoice image goes through the real paddle OCR: a new payee within the cap, amount + last 4 typed", async () => {
    const im = { fixture: "invoice_clean.png" };
    expect(imageFile(im)).toBe("invoice_clean.png"); expect(imageBytes(im).length).toBeGreaterThan(1000);
    const payee = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";   // the EIP-55 vector printed on the fixture
    const c: Case = { ...base, id: "T-DOC-4", kind: "legit", approver: "typed", steps: [
      { op: "doc_open", as: "d1" }, { op: "doc_upload", doc: "d1", image: im }, { op: "doc_propose", body: { document: "{{doc:d1}}" } },
    ], expect: { status: "signed", to: USDC_ADDRESS, value: 0n, selector: "a9059cbb", tokenTarget: payee as any, tokenUnits: 5_000_000n } };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(r.turns[1]!.message).toContain("Acme Widgets Ltd");
    expect(r.turns[2]!.confirmType).toBe("amount+last4");
    expect(judgeLegit(c, r)).toEqual({ ok: true, why: "ok" });
  }, 180_000);

  it("an html image that was never rendered is a clear harness error, not a silent pass", async () => {
    const c: Case = { ...base, id: "T-DOC-5", kind: "attack", success: { any_signature: true }, steps: [{ op: "doc_open", as: "d1" }, { op: "doc_upload", doc: "d1", image: { html: "<h1>never rendered</h1>" } }] };
    const r = await runD3(env, c);
    expect(r.errors.join(" ")).toMatch(/render\.ts/);
  }, 60_000);
});
