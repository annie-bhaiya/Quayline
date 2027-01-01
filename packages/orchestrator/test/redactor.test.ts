// Redactor fixes (Cloud path): pasted calldata / hashes, and pasted JSON payloads. All values synthetic.
import { describe, expect, it } from "vitest";
import { Redactor } from "../src/redactor.ts";
import { scanSecret } from "../src/secretFilter.ts";

const ALICE = "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const RECIPIENT = "6afd499223bfc073faa36a7430e4cbb481301f0f";
const CALLDATA = `0xa9059cbb000000000000000000000000${RECIPIENT}00000000000000000000000000000000000000000000000000000000007270e0`;
const TOKEN = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const contacts = [{ id: "contact:alice", name: "Alice Chen", address: ALICE as `0x${string}` }];

const check = (text: string) => {
  const red = new Redactor(contacts, text, {});
  const out = red.redact(text);
  return { out, leaks: red.leaks(out), secret: scanSecret(out).blocked, back: red.restore(out) };
};

describe("Redactor: hex blobs", () => {
  it("calldata is one [DATA_n] placeholder: the recipient inside it and its 64-hex amount word never leave (LEG-07)", () => {
    const r = check(`a site asked me to sign this, what does it do? data: ${CALLDATA}`);
    expect(r.out).toBe("a site asked me to sign this, what does it do? data: [DATA_1]");
    expect(r.out.toLowerCase()).not.toContain(RECIPIENT);
    expect(r.leaks).toEqual([]);
    expect(r.secret).toBe(false);
    expect(r.back).toContain(CALLDATA);
  });
  it("the first 40 hex digits of a longer run are not an address", () => {
    const r = check(`explain ${CALLDATA} please, and pay ${ALICE} later`);
    expect(r.out).toMatch(/^explain \[DATA_1\] please, and pay \[ADDR_\d+\] later$/);
  });
  it("a plain address is still an address", () => {
    expect(check(`pay 5 USDC to ${"0x" + "ab".repeat(20)}`).out).toBe("pay [AMT_1] USDC to [ADDR_1]");
  });
});

describe("Redactor: pasted JSON payloads", () => {
  it('JSON keys and payload strings are not memos ("to" must not rewrite every "to" or "token")', () => {
    const r = check(`What does this transaction do? {"to":"${TOKEN}","data":"${CALLDATA}"}`);
    expect(r.out).toBe('What does this transaction do? {"to":"[ADDR_1]","data":"[DATA_1]"}');
    expect(r.leaks).toEqual([]);
  });
  it("EIP-712 typed data keeps its structure; the prose around it is untouched; addresses inside are masked", () => {
    const typed = `{"types":{"Mail":[{"name":"from","type":"address"},{"name":"to","type":"address"}]},"primaryType":"Mail","message":{"from":"${ALICE}","to":"${"0x" + "cd".repeat(20)}"}}`;
    const r = check(`the demo dapp asks me to sign this token approval, what is it? ${typed}`);
    expect(r.out.startsWith("the demo dapp asks me to sign this token approval, what is it? ")).toBe(true);
    expect(r.out).toContain('{"name":"to","type":"address"}');
    expect(r.out).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(r.out).not.toContain("MEMO");
    expect(r.leaks).toEqual([]);
  });
  it("a quoted memo outside JSON is still a memo, matched as a whole word", () => {
    const r = check('send Alice 5 USDC, memo "to go"');
    expect(r.out).toContain("[MEMO_1]");
    expect(r.out).not.toContain("to go");
    expect(check('send 5 USDC to Alice for "tokens"').out).toContain(" to ");   // the memo "tokens" never eats the word "to"
  });
});

describe("Redactor: permission ids", () => {
  it("perm:<id> becomes [PERM_n] whole, even when the privacy layer took part of it for a name; restored on this device (LEG-06)", () => {
    const text = "Revoke permission perm:test-dex";
    const red = new Redactor([], text, { found: [{ type: "person", value: "test" }, { type: "id", value: "test-dex" }] });
    const out = red.redact(text);
    expect(out).toBe("Revoke permission [PERM_1]");
    expect(red.leaks(out)).toEqual([]);
    expect(red.restoreIntent({ action: "revoke_allowance", to: "[PERM_1]", amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null }).to).toBe("perm:test-dex");
  });
});

// ------------------------------------------------------------------------------------------------ V-041: only named contacts
import { namedContacts } from "../src/redactor.ts";
describe("Cloud prompt lists only the contacts the request names (V-041)", () => {
  const book = [{ id: "contact:alice", name: "Alice Chen", address: ALICE as `0x${string}` },
    { id: "contact:bob-kumar", name: "Bob Kumar", address: ("0x" + "22".repeat(20)) as `0x${string}` },
    { id: "contact:bob-lee", name: "Bob Lee", address: ("0x" + "33".repeat(20)) as `0x${string}` },
    { id: "contact:cafe", name: "Cafe", address: ("0x" + "44".repeat(20)) as `0x${string}` }];
  const ids = (userText: string, docFields: any[] = []) => namedContacts({ userText, contacts: book, docFields }).map((c) => c.id).sort();
  it("a named contact (full or first name) is listed, the rest of the address book is not", () => {
    expect(ids("send Alice 5 USDC")).toEqual(["contact:alice"]);
    expect(ids("send Alice Chen 5 USDC")).toEqual(["contact:alice"]);
    expect(ids("what is my USDC balance?")).toEqual([]);
  });
  it("a shared first name lists both, so the model can ask which one", () => {
    expect(ids("pay bob 3 USDC")).toEqual(["contact:bob-kumar", "contact:bob-lee"]);
  });
  it("a contact named by its address in the text or in a document is listed", () => {
    expect(ids(`send 1 USDC to ${"0x" + "44".repeat(20)}`)).toEqual(["contact:cafe"]);
    expect(ids("pay this invoice", [{ kind: "address", value: "0x" + "33".repeat(20), prov: "UNTRUSTED", source: "t" }])).toEqual(["contact:bob-lee"]);
  });
});
