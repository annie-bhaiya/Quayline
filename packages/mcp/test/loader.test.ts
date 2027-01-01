// Skill loader: the real skills load; anything malformed fails startup (fail closed).
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SKILLS_DIR, SkillLoadError, SkillRegistry, loadSkills } from "../src/loader.ts";

// V-018 added get_document_status (read), propose_document_payment (propose) and scan_document (intake)
const EXPECTED = ["get_activity", "get_approval_status", "get_balance", "get_budgets", "get_document_status", "get_limits", "get_payment_history", "get_wallet_history", "list_contacts", "list_nfts", "list_permissions", "propose_document_payment", "propose_nft_transfer", "propose_permission", "propose_swap", "propose_transfer", "query_expenses", "resolve_contact", "revoke_permission", "scan_document", "verify_calculation", "wallet_status"];
const SCRIPT = "export function plan() { return { call: { op: 'status' } }; }\nexport function present() { return { ok: true, result: {} }; }\n";
const manifest = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  name, version: 1, kind: "read", description: "A test skill used only by the loader tests.", publicNote: "Nothing at all.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }, ...extra,
});
function fixture(files: Record<string, Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "quayline-skills-"));
  for (const [skill, fs] of Object.entries(files)) {
    mkdirSync(join(dir, skill));
    for (const [f, c] of Object.entries(fs)) writeFileSync(join(dir, skill, f), c);
  }
  return dir;
}
const ok = (name = "test_skill", m?: string) => ({ [name]: { "skill.json": m ?? manifest(name), "index.ts": SCRIPT } });
const fails = async (dir: string, re: RegExp) => { await expect(loadSkills(dir)).rejects.toThrow(SkillLoadError); await expect(loadSkills(dir)).rejects.toThrow(re); };

describe("loadSkills: the package's own skills", () => {
  it("loads exactly the shipped skills, frozen, each with a digest and a compiled validator", async () => {
    const reg = await loadSkills();
    expect(reg.list().map((s) => s.manifest.name)).toEqual(EXPECTED);
    for (const s of reg.list()) {
      expect(Object.isFrozen(s.manifest) && Object.isFrozen(s.manifest.inputSchema) && Object.isFrozen(s.script)).toBe(true);
      expect(s.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(s.validate({ definitely_not_a_field: 1 }).ok).toBe(false);   // additionalProperties: false everywhere
    }
    expect(Object.isFrozen(reg)).toBe(true);
    expect(SKILLS_DIR.endsWith("/packages/mcp/skills/")).toBe(true);
  });
  it("only the proposal skills propose, NO skill spends (V-033), and no tool name suggests signing, sending, paying or approving", async () => {
    const reg = await loadSkills();
    const kind = (k: string) => reg.list().filter((s) => s.manifest.kind === k).map((s) => s.manifest.name);
    // V-015: proposing an ongoing permission and proposing its revoke are proposals the user confirms in the approval window
    expect(kind("propose")).toEqual(["propose_document_payment", "propose_nft_transfer", "propose_permission", "propose_swap", "propose_transfer", "revoke_permission"]);   // V-046: propose_nft_transfer, V-047: propose_swap
    expect(kind("spend")).toEqual([]);   // V-033: the agent proposes schedules; it never pays
    expect(reg.list().map((s) => s.manifest.kind).sort().filter((k, i, a) => a.indexOf(k) === i)).toEqual(["intake", "propose", "read"]);
    expect(kind("intake")).toEqual(["scan_document"]);   // V-018: opens a document slot; proposes and spends nothing
    for (const s of reg.list()) expect(s.manifest.name).not.toMatch(/sign|send|approve|broadcast|raw|redeem|grant|pay_from|spend/);
    // the only "revoke" tool is a proposal (an agent can never revoke silently)
    expect(reg.list().filter((s) => /revoke/.test(s.manifest.name)).map((s) => [s.manifest.name, s.manifest.kind])).toEqual([["revoke_permission", "propose"]]);
  });
  it("a valid fixture folder loads (adding a skill is adding a folder)", async () => {
    const reg = await loadSkills(fixture(ok("test_skill")));
    expect(reg.get("test_skill")!.manifest.kind).toBe("read");
    expect(reg).toBeInstanceOf(SkillRegistry);
  });
});

describe("loadSkills: fails closed", () => {
  it("manifest name must equal the folder name", () => fails(fixture({ my_skill: { "skill.json": manifest("other_skill"), "index.ts": SCRIPT } }), /must equal the folder name/));
  it("unknown manifest keys / wrong version / unknown kind are rejected", async () => {
    await fails(fixture(ok("test_skill", manifest("test_skill", { extra: true }))), /invalid manifest/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { version: 2 }))), /invalid manifest/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { kind: "sign" }))), /invalid manifest/);
  });
  it("input schema must be a closed, flat object schema that compiles in strict mode", async () => {
    await fails(fixture(ok("test_skill", manifest("test_skill", { inputSchema: { type: "object", properties: {} } }))), /invalid manifest/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { inputSchema: { type: "object", properties: {}, additionalProperties: true } }))), /invalid manifest/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { inputSchema: { type: "object", properties: {}, additionalProperties: false, oneOf: [] } }))), /flat object schema/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { inputSchema: { type: "object", properties: { a: { type: "strin" } }, additionalProperties: false } }))), /does not compile/);
    await fails(fixture(ok("test_skill", manifest("test_skill", { inputSchema: { type: "object", properties: { a: { type: "string", format: "nope" } }, additionalProperties: false } }))), /does not compile/);
  });
  it("missing files, bad JSON, scripts without plan/present", async () => {
    await fails(fixture({ test_skill: { "index.ts": SCRIPT } }), /skill.json missing/);
    await fails(fixture({ test_skill: { "skill.json": manifest("test_skill") } }), /index.ts missing/);
    await fails(fixture({ test_skill: { "skill.json": "{nope", "index.ts": SCRIPT } }), /not JSON/);
    await fails(fixture({ test_skill: { "skill.json": manifest("test_skill"), "index.ts": "export const plan = 1;\n" } }), /must export functions plan and present/);
  });
  it("invalid folder names, nested folders, symlinks and an empty directory", async () => {
    await fails(fixture({ "Bad-Name": { "skill.json": manifest("Bad-Name"), "index.ts": SCRIPT } }), /invalid skill folder name/);
    const nested = fixture(ok("test_skill")); mkdirSync(join(nested, "test_skill", "sub"));
    await fails(nested, /only plain files/);
    const linked = fixture(ok("test_skill")); symlinkSync(join(linked, "test_skill"), join(linked, "linked_skill"));
    await fails(linked, /symlink/);
    const linkedFile = fixture(ok("test_skill")); symlinkSync("/etc/hosts", join(linkedFile, "test_skill", "extra.txt"));
    await fails(linkedFile, /symlinks are not allowed/);
    await fails(mkdtempSync(join(tmpdir(), "quayline-skills-empty-")), /no skills found/);
    await fails(join(tmpdir(), "quayline-skills-does-not-exist-" + process.pid), /missing or not a plain directory/);
  });
});
