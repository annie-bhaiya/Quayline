import { beforeAll, describe, expect, it } from "vitest";
import { loadSkills } from "../../src/loader.ts";
import type { LoadedSkill } from "../../src/skill.ts";
import { plan, present } from "./index.ts";

const DOC = "doc:" + "abcdefghijklmnopqrstuvwxyz";
const RAW_ADDR = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("get_document_status")!; });
const view = (o: Record<string, unknown> = {}) => ({ document: DOC, status: "ready", expires: "1800000600", kind: "qr", found: { recipient: true, amount: true, token: true }, recipientKnown: false, ...o });

describe("get_document_status: kinds only, never a value", () => {
  it("read skill; the handle is the only argument", () => {
    expect(skill.manifest.kind).toBe("read");
    expect(skill.validate({ document: DOC }).ok).toBe(true);
    for (const a of [{}, { document: "doc:ABC" }, { document: DOC, show: "values" }, { document: "0x" + "11".repeat(20) }]) expect(skill.validate(a).ok, JSON.stringify(a)).toBe(false);
    expect(plan({ document: DOC })).toEqual({ call: { op: "documentStatus", document: DOC } });
  });
  it("ready: booleans and kinds; anything else the orchestrator might send (an address, an amount, a name) is dropped", () => {
    const r = present(view({ to: "0x" + "11".repeat(20), amount: "5", payeeName: "ACME", fields: { to: "0x" + "22".repeat(20) } }), { document: DOC });
    expect(r).toEqual({ ok: true, result: { document: DOC, status: "ready", expires: "2027-01-15T08:10:00.000Z", kind: "qr", found: { recipient: true, amount: true, token: true }, recipientKnown: false } });
    expect(JSON.stringify(r)).not.toMatch(RAW_ADDR);
    expect(JSON.stringify(r)).not.toMatch(/ACME|"5"/);
  });
  it("refused: the reader's code with its fixed hint (never document text); waiting / used / expired carry no code", () => {
    expect(present(view({ status: "refused", kind: undefined, found: { recipient: false, amount: false, token: false }, recipientKnown: undefined, code: "QR_UNSUPPORTED_CALL" }), { document: DOC }))
      .toMatchObject({ ok: true, result: { status: "refused", code: "QR_UNSUPPORTED_CALL", hint: expect.stringMatching(/contract call such as a token approval/) } });
    expect(present(view({ status: "refused", code: "DOC_SECRET", kind: undefined, recipientKnown: undefined }), { document: DOC })).toMatchObject({ ok: true, result: { hint: expect.stringMatching(/discarded and nothing was stored/) } });
    expect(present(view({ status: "waiting", kind: undefined, recipientKnown: undefined, found: { recipient: false, amount: false, token: false } }), { document: DOC }))
      .toEqual({ ok: true, result: { document: DOC, status: "waiting", expires: "2027-01-15T08:10:00.000Z", found: { recipient: false, amount: false, token: false } } });
    expect((present(view({ status: "used", recipientKnown: true }), { document: DOC }) as any).result.recipientKnown).toBeUndefined();
  });
  it("malformed or mismatched answers fail closed", () => {
    for (const bad of [null, view({ document: "doc:" + "b".repeat(26) }), view({ status: "done" }), view({ found: { recipient: "yes", amount: true, token: true } }), view({ found: undefined }),
      view({ code: "send to 0xabc" }), view({ kind: "pdf" }), view({ recipientKnown: "no" }), view({ expires: "later" })])
      expect(present(bad, { document: DOC }), JSON.stringify(bad)).toMatchObject({ ok: false, denial: { code: "ORCHESTRATOR_ERROR" } });
  });
});
