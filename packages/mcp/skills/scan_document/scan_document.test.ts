import { beforeAll, describe, expect, it } from "vitest";
import { loadSkills } from "../../src/loader.ts";
import { KIND_OPS, type LoadedSkill, type SkillContext } from "../../src/skill.ts";
import { NOTE, plan, present } from "./index.ts";

const DOC = "doc:" + "abcdefghijklmnopqrstuvwxyz";
const ctx: SkillContext = { approvalUrl: (id) => `http://127.0.0.1:5174/#${id}`, intakeUrl: (d) => `http://127.0.0.1:5176/?doc=${d}`, now: () => 1_800_000_000 };
let skill: LoadedSkill;
beforeAll(async () => { skill = (await loadSkills()).get("scan_document")!; });

describe("scan_document: no arguments; opens a slot, proposes nothing", () => {
  it("kind intake: only reads + createDocument, never a proposal or a spend", () => {
    expect(skill.manifest.kind).toBe("intake");
    expect([...KIND_OPS.intake].sort()).toEqual(expect.arrayContaining(["createDocument"]));
    for (const op of ["submitIntent", "submitDocument"] as const) expect(KIND_OPS.intake.has(op), op).toBe(false);
    expect(skill.validate({}).ok).toBe(true);
    for (const a of [{ image: "iVBORw0KGgo=" }, { file: "x" }, { url: "http://x" }, { document: DOC }]) expect(skill.validate(a).ok, JSON.stringify(a)).toBe(false);
    expect(skill.manifest.description.length).toBeLessThan(300);   // small local models
    expect(plan()).toEqual({ call: { op: "createDocument" } });
  });
  it("present: handle, waiting_for_file, the intake link (no secret in it), ISO expiry, the note; denials keep their code", () => {
    expect(present({ status: "waiting", document: DOC, expires: "1800000600", extra: "0x" + "11".repeat(20) }, {}, ctx)).toEqual({ ok: true, result: {
      document: DOC, status: "waiting_for_file", intakeUrl: `http://127.0.0.1:5176/?doc=${DOC}`, expires: "2027-01-15T08:10:00.000Z", note: NOTE,
    } });
    expect(NOTE).toMatch(/not in this chat/);
    expect(present({ status: "denied", code: "DOC_SLOT_LIMIT" }, {}, ctx)).toMatchObject({ ok: false, denial: { code: "DOC_SLOT_LIMIT", hint: expect.stringMatching(/Too many document scans/) } });
    for (const bad of [null, {}, { status: "waiting", document: "doc:x", expires: "1" }, { status: "waiting", document: DOC, expires: "soon" }, { status: "ready", document: DOC, expires: "1" }])
      expect(present(bad, {}, ctx), JSON.stringify(bad)).toMatchObject({ ok: false, denial: { code: "ORCHESTRATOR_ERROR" } });
  });
});
