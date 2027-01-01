// Skill loader. Skills are read ONCE at startup from this package's own skills/ directory (no env override, no runtime
// registration, no hot reload): the agent can neither add nor change a skill. Anything unexpected fails startup.
//   skills/<name>/skill.json   manifest (validated against MANIFEST_SCHEMA, name == folder name)
//   skills/<name>/index.ts     script exporting pure `plan` and `present`
// Symlinks anywhere (skills dir, skill folder, files) and nested folders are refused so a skill cannot point outside the package.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import AjvModule from "ajv";
import { SKILL_NAME_RE, type LoadedSkill, type SkillManifest, type SkillScript } from "./skill.ts";

const AjvCtor: any = (AjvModule as any).default ?? AjvModule;

/** The one and only skills directory used by the server (packages/mcp/skills). */
export const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

const MANIFEST_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["name", "version", "kind", "description", "publicNote", "inputSchema"],
  properties: {
    name: { type: "string", pattern: SKILL_NAME_RE.source },
    version: { const: 1 },
    kind: { enum: ["read", "propose", "intake"] },
    description: { type: "string", minLength: 20, maxLength: 2000 },
    publicNote: { type: "string", minLength: 5, maxLength: 600 },
    inputSchema: {
      type: "object", required: ["type", "properties", "additionalProperties"],
      properties: { type: { const: "object" }, additionalProperties: { const: false }, properties: { type: "object" } },
    },
  },
} as const;

/** Top-level keywords many MCP clients / model APIs reject or that would let an object through unchecked. */
const FORBIDDEN_TOP = ["oneOf", "anyOf", "allOf", "not", "if", "then", "else", "$ref", "patternProperties", "dependentSchemas", "unevaluatedProperties"];
const meta = new AjvCtor({ strict: true, allErrors: true });
const validateManifest = meta.compile(MANIFEST_SCHEMA);
const MAX_FILE = 256 * 1024;

export class SkillLoadError extends Error {}

/** Read-only registry. */
export class SkillRegistry {
  readonly #m: Map<string, LoadedSkill>;
  constructor(skills: LoadedSkill[]) { this.#m = new Map(skills.map((s) => [s.manifest.name, s])); Object.freeze(this); }
  get(name: string): LoadedSkill | undefined { return this.#m.get(name); }
  list(): LoadedSkill[] { return [...this.#m.values()]; }
  get size(): number { return this.#m.size; }
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o as object)) deepFreeze(v); }
  return o;
}

function argValidator(schema: Record<string, unknown>, where: string): LoadedSkill["validate"] {
  // strict: unknown keywords / formats are errors; no coercion, no defaults, nothing removed: what the agent sent is what we check
  const ajv = new AjvCtor({ strict: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false });
  let v: any;
  try { v = ajv.compile(schema); } catch (e) { throw new SkillLoadError(`${where}: inputSchema does not compile: ${(e as Error).message}`); }
  return (args: unknown) => {
    if (v(args)) return { ok: true };
    const errors = (v.errors ?? []).slice(0, 6).map((e: any) => `${e.instancePath || "(arguments)"} ${e.message}${e.params?.additionalProperty ? `: ${String(e.params.additionalProperty).slice(0, 40)}` : ""}`);
    return { ok: false, errors };
  };
}

export async function loadSkills(dir: string = SKILLS_DIR): Promise<SkillRegistry> {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new SkillLoadError(`skills directory missing or not a plain directory: ${dir}`);
  const out: LoadedSkill[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isSymbolicLink()) throw new SkillLoadError(`symlink in skills directory: ${e.name}`);
    if (!e.isDirectory()) continue;                                  // e.g. a README next to the skill folders
    if (!SKILL_NAME_RE.test(e.name)) throw new SkillLoadError(`invalid skill folder name: ${e.name}`);
    out.push(await loadOne(join(dir, e.name), e.name));
  }
  if (!out.length) throw new SkillLoadError(`no skills found in ${dir}`);
  return new SkillRegistry(out);
}

async function loadOne(sdir: string, name: string): Promise<LoadedSkill> {
  const hash = createHash("sha256");
  const files = readdirSync(sdir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const f of files) {
    if (f.isSymbolicLink()) throw new SkillLoadError(`${name}: symlinks are not allowed (${f.name})`);
    if (!f.isFile()) throw new SkillLoadError(`${name}: only plain files are allowed in a skill folder (${f.name})`);
    const buf = readFileSync(join(sdir, f.name));
    if (buf.length > MAX_FILE) throw new SkillLoadError(`${name}: file too large (${f.name})`);
    hash.update(f.name).update("\0").update(buf).update("\0");
  }
  const has = (n: string) => files.some((f) => f.name === n);
  if (!has("skill.json")) throw new SkillLoadError(`${name}: skill.json missing`);
  if (!has("index.ts")) throw new SkillLoadError(`${name}: index.ts missing`);

  let manifest: SkillManifest;
  try { manifest = JSON.parse(readFileSync(join(sdir, "skill.json"), "utf8")); } catch (e) { throw new SkillLoadError(`${name}: skill.json is not JSON: ${(e as Error).message}`); }
  if (!validateManifest(manifest)) throw new SkillLoadError(`${name}: invalid manifest: ${meta.errorsText(validateManifest.errors)}`);
  if (manifest.name !== name) throw new SkillLoadError(`${name}: manifest name "${manifest.name}" must equal the folder name`);
  const top = FORBIDDEN_TOP.filter((k) => k in manifest.inputSchema);
  if (top.length) throw new SkillLoadError(`${name}: inputSchema must be a flat object schema (found ${top.join(", ")})`);
  const validate = argValidator(manifest.inputSchema, name);

  const mod = await import(pathToFileURL(join(sdir, "index.ts")).href);
  if (typeof mod.plan !== "function" || typeof mod.present !== "function") throw new SkillLoadError(`${name}: index.ts must export functions plan and present`);
  const script: SkillScript<any> = Object.freeze({ plan: mod.plan, present: mod.present });
  return Object.freeze({ manifest: deepFreeze(manifest), script, validate, digest: hash.digest("hex") });
}
