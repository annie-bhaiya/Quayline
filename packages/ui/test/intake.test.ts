// Document intake (DECISIONS V-018), browser side: the intake page's pure logic (slot from the link, magic-byte sniff, prechecks, the
// outcome it shows), the approval window's combined confirmation gate, and the page's real API client against the REAL orchestrator
// HTTP server (kernel / simulator / chain / vault fakes + the fake document reader): it works with the intake token from the intake
// Origin and with nothing else.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { confirmMatches } from "../common/format.ts";
import { contactText, documentWarnings, refusalText, REFUSAL_TEXT, sourceText } from "../common/docText.ts";
import { IntakeError, createIntakeApi, errorText, outcome, precheck, slotFromSearch, sniff, type IntakeView } from "../intake/logic.ts";
import { AuditLogger } from "../../orchestrator/src/audit.ts";
import { REFUSE_CODES } from "../../orchestrator/src/documents.ts";
import { Pipeline } from "../../orchestrator/src/pipeline.ts";
import { createApiServer, listen } from "../../orchestrator/src/server.ts";
import { newWindowTokens } from "../../orchestrator/src/windowAuth.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "../../orchestrator/test/fakes.ts";
import { FakeDocReader, fakeQr, payEth } from "../../orchestrator/test/fakeDocReader.ts";

const DOC = "doc:" + "abcdefghijklmnopqrstuvwxyz";
const ALICE_CS = getAddress(ALICE);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

describe("intake page logic", () => {
  it("the slot comes from ?doc= and must be a well-formed handle", () => {
    expect(slotFromSearch(`?doc=${DOC}`)).toBe(DOC);
    expect(slotFromSearch(`?doc=${encodeURIComponent(DOC)}`)).toBe(DOC);
    for (const s of ["", "?doc=doc:short", `?doc=${DOC}x`, `?doc=${DOC.toUpperCase()}`, "?doc=0x" + "11".repeat(20), `?k=${DOC}`]) expect(slotFromSearch(s), s).toBeNull();
  });
  it("magic bytes decide the friendly message; an obviously wrong file never uses up the slot's one upload", () => {
    expect(sniff(PNG)).toBe("png"); expect(sniff(JPEG)).toBe("jpeg");
    expect(sniff(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe("pdf");
    expect(sniff(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]))).toBe("heic");
    expect(precheck(PNG)).toBeNull(); expect(precheck(JPEG)).toBeNull();
    expect(precheck(new Uint8Array())).toMatch(/empty/);
    expect(precheck(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toMatch(/PDF.*Nothing was sent/);
    const big = new Uint8Array(3 * 1024 * 1024 + 1); big.set(PNG);
    expect(precheck(big)).toMatch(/at most 3 MB/);
  });
  it("outcome: the user's own values (full address, amount, network, printed name marked unverified), or the refusal sentence", () => {
    const v: IntakeView = { document: DOC, status: "ready", expires: "1", kind: "image", sha256Prefix: "abcd1234",
      fields: { to: ALICE_CS, chainId: null, token: "USDC", amount: "5", amountBase: "5000000", payeeName: "Acme Widgets Ltd", invoiceNo: "INV-1", ignored: ["gas"], warnings: ["CHAIN_DEFAULTED", "NO_CHECKSUM"] } };
    const o = outcome(v);
    expect(o.tone).toBe("ok");
    expect(o.headline).toBe("Read an image: recipient found, amount found, token found.");
    expect(Object.fromEntries(o.rows)).toMatchObject({ "Recipient address (as printed)": ALICE_CS, Amount: "5 USDC", Network: "not stated (Sepolia will be assumed)",
      "Payee name (printed, not verified)": "Acme Widgets Ltd", "Ignored QR parameters": expect.stringMatching(/^gas/), "File hash": "abcd1234" });
    expect(o.notes.some((n) => /text recognition .* character by character/.test(n))).toBe(true);
    expect(o.next).toMatch(/approval window/);
    const none = outcome({ ...v, kind: "qr", fields: { ...v.fields!, token: null, amount: null, amountBase: null, warnings: [] } });
    expect(none.headline).toMatch(/no amount \(your assistant must ask you\), no token/);
    expect(outcome({ document: DOC, status: "refused", expires: "1", code: "QR_FIAT_PAYMENT" })).toMatchObject({ tone: "err", headline: expect.stringMatching(/UPI or bank/), next: expect.stringMatching(/new scan/) });
    expect(outcome({ document: DOC, status: "refused", expires: "1", code: "DOC_SECRET" }).headline).toMatch(/discarded and nothing was stored/);
    expect(outcome({ document: DOC, status: "used", expires: "1" }).headline).toMatch(/already proposed/);
    expect(errorText(401)).toMatch(/#k=/); expect(errorText(409)).toMatch(/one file per scan/); expect(errorText(410)).toMatch(/expired/);
  });
  it("every reader refusal code has its own sentence; source / contact lines", () => {
    for (const c of REFUSE_CODES) expect(REFUSAL_TEXT[c], c).toBeTruthy();
    expect(refusalText("NOPE")).toBe("The document was refused.");
    expect(sourceText("chain", "defaulted")).toMatch(/Sepolia assumed/);
    expect(sourceText("amount", "assistant")).toMatch(/given by the assistant/);
    expect(contactText(null, 0)).toMatch(/first payment to this address/);
    expect(contactText({ label: "Alice" }, 3)).toBe('your saved contact "Alice"');
    expect(documentWarnings("qr", ["NO_CHECKSUM"])).toHaveLength(1);
    expect(documentWarnings("image", ["NO_CHECKSUM"])).toHaveLength(2);
  });
});

describe("approval window: combined confirmation (document-origin payments)", () => {
  const d = { amount: "5", toChecksum: ALICE_CS };
  it("amount+last4 needs BOTH inputs right; amount+segment the window too", () => {
    const l4 = ALICE_CS.slice(-4);
    expect(confirmMatches({ type: "amount+last4" }, l4, d, "5")).toBe(true);
    expect(confirmMatches({ type: "amount+last4" }, l4, d, "5.00")).toBe(true);
    expect(confirmMatches({ type: "amount+last4" }, l4, d)).toBe(false);
    expect(confirmMatches({ type: "amount+last4" }, l4, d, "6")).toBe(false);
    expect(confirmMatches({ type: "amount+last4" }, "dead", d, "5")).toBe(false);
    const seg = ALICE_CS.slice(2 + 10, 2 + 14);
    expect(confirmMatches({ type: "amount+segment", start: 10, length: 4 }, seg, d, "5")).toBe(true);
    expect(confirmMatches({ type: "amount+segment", start: 10, length: 4 }, seg, d, "")).toBe(false);
    expect(confirmMatches({ type: "amount+bogus" as any }, l4, d, "5")).toBe(false);   // unknown: fail closed
  });
});

describe("intake API client against the real orchestrator server", () => {
  const home = mkdtempSync(join(tmpdir(), "quayline-ui-intake-"));
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const sim = new FakeSim(), chain = new FakeChain(), kernel = new FakeKernel();
  const audit = new AuditLogger(home);
  const pipeline = new Pipeline({ kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, docReader: new FakeDocReader(),
    planner: { async plan() { throw new Error("no planner"); } }, reader: { async read() { return []; } } });
  const tokens = newWindowTokens();
  const server = createApiServer({ pipeline, vault, audit, chain, kernel, simulator: sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => false, windowTokens: tokens });
  let base = "";
  beforeAll(async () => { base = `http://127.0.0.1:${await listen(server, 0)}`; });
  afterAll(() => { server.close(); });
  // the browser sends its own Origin; node's fetch does not, so the test adds the intake page's
  const asPage = (origin = "http://127.0.0.1:5176"): typeof fetch => (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), origin } });

  it("paired (intake token): view -> upload -> the values; a second upload is refused (409)", async () => {
    const id = (pipeline.docCreate() as any).document as string;
    const api = createIntakeApi(base, asPage(), () => tokens.intake);
    expect(await api.view(id)).toMatchObject({ status: "waiting" });
    const r = await api.uploadBytes(id, fakeQr(payEth(ALICE_CS, "2000000000000000")));
    expect(r).toMatchObject({ status: "ready", kind: "qr", fields: { to: ALICE_CS, amount: "0.002", token: "ETH" } });
    await expect(api.uploadText(id, payEth(ALICE_CS, "1"))).rejects.toMatchObject({ status: 409 });
  });
  it("not paired, the chat or approval token, or another origin: refused, and the slot stays waiting", async () => {
    const id = (pipeline.docCreate() as any).document as string;
    for (const [tok, origin, status] of [[null, undefined, 401], [tokens.chat, undefined, 401], [tokens.approval, undefined, 401], [tokens.intake, "http://127.0.0.1:5173", 403], [tokens.intake, "http://127.0.0.1:5174", 403]] as const) {
      const api = createIntakeApi(base, asPage(origin), () => tok);
      const e = await api.uploadText(id, payEth(ALICE_CS, "1")).catch((x) => x);
      expect(e, `${String(tok).slice(0, 4)} ${origin}`).toBeInstanceOf(IntakeError);
      expect(e.status).toBe(status);
    }
    expect(pipeline.docStatus(id)!.status).toBe("waiting");
  });
});
