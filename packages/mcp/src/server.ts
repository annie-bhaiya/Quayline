// MCP server: one tool per loaded skill. Holds no keys and no policy rules; it validates arguments, asks the skill for ONE
// orchestrator call, performs it through the closed /api/agent/* client, and returns the skill's minimal result.
// Every failure on the way (bad args, throwing skill, read skill asking to propose, orchestrator down, raw address in the
// output) is a structured denial (isError) — fail closed.
// The low-level SDK Server is used on purpose: tools are defined by static JSON Schema manifests validated with our own
// ajv, not by zod shapes (McpServer.registerTool requires zod).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { OUTPUT_SCAN, scanSecret } from "../../orchestrator/src/secretFilter.ts";
import { denial } from "./denials.ts";
import type { SkillRegistry } from "./loader.ts";
import { OrchestratorUnavailable, type OrchestratorClient } from "./orchestrator.ts";
import { KIND_OPS, isObj, type Denial, type OrchestratorCall, type SkillContext } from "./skill.ts";

export const SERVER_INFO = { name: "quayline-wallet", version: "0.1.0" } as const;

export const INSTRUCTIONS = [
  "Quayline wallet tools (Ethereum Sepolia). They read a few facts and PROPOSE transfers and ongoing permissions. No tool can",
  "approve or pay anything: every proposal (propose_transfer, propose_permission, revoke_permission) waits for the user in the separate",
  "approval window (open the returned approvalUrl), where the policy kernel's verdict, the simulation and the full address are shown and",
  "the user decides.",
  "For a recurring payment (\"pay Alice 2 USDC per day for 30 days\") call propose_permission WITH a `schedule` (amount per payment,",
  "every_days, optional starts_in_hours): the user approves the permission and the payments together, and this app (not you) then pays",
  "on that schedule, each payment checked again by the policy kernel and the onchain limits. You cannot pay from a permission yourself.",
  "Never invent or guess a value: if the user did not state the amount, the token, the recipient, the period or the duration, ask them.",
  "To pay a saved contact by name, call resolve_contact and pass the returned handle as `contact`; if it is ambiguous, ask the user which one.",
  "Pass a raw `address` only if the user gave it; it is treated as untrusted and the user must type a confirmation.",
  "Results contain contact handles, never contact addresses. A denial has a stable `code`; do not retry around it.",
  "This server cannot see chat attachments: to pay from an image or QR code call scan_document and never read payment details from an image yourself.",
].join(" ");

const MAX_ARGS_BYTES = 4096;
const MAX_RESULT_BYTES = 16_384;
/** A standalone 20-byte hex address (not part of a 32-byte approval id / tx hash). Tool results never contain one. */
export const RAW_ADDRESS = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;

export interface McpDeps {
  skills: SkillRegistry;
  orch: OrchestratorClient;
  approvalUrl(approvalId: string): string;
  /** Intake-page URL for a document handle (V-018). Default: http://127.0.0.1:5176/?doc=<handle>. */
  intakeUrl?(document: string): string;
  now?: () => number;
  /** stderr logger (stdout is the MCP channel). Receives tool name + outcome code only, never arguments. */
  log?: (line: string) => void;
}

export type ToolReply = { ok: true; result: Record<string, unknown> } | { ok: false; denial: Denial };
const defaultIntakeUrl = (document: string) => `http://127.0.0.1:5176/?doc=${document}`;

/** Run one tool call end to end (exported for tests). */
export async function runTool(d: McpDeps, name: string, rawArgs: unknown): Promise<ToolReply> {
  const fail = (code: string, details?: string[]): ToolReply => ({ ok: false, denial: { ...denial(code), ...(details?.length ? { details } : {}) } });
  const skill = d.skills.get(name);
  if (!skill) return fail("UNKNOWN_TOOL");
  const args = rawArgs === undefined ? {} : rawArgs;
  let size = Infinity;
  try { size = Buffer.byteLength(JSON.stringify(args)); } catch { /* not serialisable */ }
  if (size > MAX_ARGS_BYTES) return fail("INVALID_ARGUMENTS", [`arguments larger than ${MAX_ARGS_BYTES} bytes`]);
  const v = skill.validate(args);
  if (!v.ok) return fail("INVALID_ARGUMENTS", v.errors);

  const ctx: SkillContext = Object.freeze({ approvalUrl: d.approvalUrl, intakeUrl: d.intakeUrl ?? defaultIntakeUrl, now: d.now ?? (() => Math.floor(Date.now() / 1000)) });
  const frozenArgs = Object.freeze(structuredClone(args));
  let plan: any;   // whatever the script returned: checked shape by shape below (a buggy skill fails closed)
  try { plan = skill.script.plan(frozenArgs, ctx); } catch { return fail("SKILL_ERROR"); }
  if (isObj(plan) && isObj(plan.deny) && typeof plan.deny.code === "string") return fail(plan.deny.code);
  if (!isObj(plan) || !isObj(plan.call) || typeof plan.call.op !== "string") return fail("SKILL_ERROR");
  const c = plan.call as OrchestratorCall;
  const allowed = KIND_OPS[skill.manifest.kind]?.has(c.op) === true;
  if (!allowed) return fail("SKILL_ERROR");                      // a read skill can never propose or spend; a propose skill never spends
  if (c.op === "submitIntent" && c.skill !== skill.manifest.name) return fail("SKILL_ERROR");

  let res;
  try { res = await d.orch.call(c); }
  catch (e) { return fail(e instanceof OrchestratorUnavailable ? "ORCHESTRATOR_UNAVAILABLE" : "SKILL_ERROR"); }
  if (res.status === 404) return fail("NOT_FOUND");
  if (res.status < 200 || res.status >= 300) return fail("ORCHESTRATOR_ERROR");

  let out: any;
  try { out = skill.script.present(res.body, frozenArgs, ctx); } catch { return fail("SKILL_ERROR"); }
  if (isObj(out) && out.ok === false && isObj(out.denial) && typeof out.denial.code === "string") return fail(out.denial.code);
  if (!isObj(out) || out.ok !== true || !isObj(out.result)) return fail("SKILL_ERROR");
  let json: string;
  try { json = JSON.stringify(out.result); } catch { return fail("SKILL_ERROR"); }
  if (json.length > MAX_RESULT_BYTES || RAW_ADDRESS.test(json)) return fail("OUTPUT_GUARD");
  // A seed phrase or a private key never reaches the agent (and its model provider), whatever produced it. Approval ids and tx
  // hashes are 64-hex by design: only those, in their own fields, are allowed.
  if (scanSecret(json, { ...OUTPUT_SCAN, allowHex64: publicHexIn(out.result) }).blocked) return fail("OUTPUT_GUARD");
  return { ok: true, result: JSON.parse(json) };
}

const PUBLIC_HEX_FIELDS = new Set(["approvalId", "txHash"]);
/** 64-hex values in the fields that carry approval ids and tx hashes (anywhere in the result), lower-case. */
function publicHexIn(v: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 8 || !v || typeof v !== "object") return out;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "string" && PUBLIC_HEX_FIELDS.has(k) && /^0x[0-9a-fA-F]{64}$/.test(x)) out.add(x.toLowerCase());
    else if (x && typeof x === "object") publicHexIn(x, out, depth + 1);
  }
  return out;
}

export function toolList(skills: SkillRegistry): Tool[] {
  return skills.list().map(({ manifest: m }) => ({
    name: m.name,
    description: `${m.description}\n\nWhat becomes public: ${m.publicNote}`,
    inputSchema: m.inputSchema as Tool["inputSchema"],
    // no skill moves funds itself (V-033): proposals wait for the user, so none is destructive
    annotations: { readOnlyHint: m.kind === "read", destructiveHint: false, idempotentHint: m.kind === "read", openWorldHint: false },
  }));
}

export function toCallResult(r: ToolReply): CallToolResult {
  if (r.ok) return { content: [{ type: "text", text: JSON.stringify(r.result) }], structuredContent: r.result };
  const body = { denied: true, ...r.denial };
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true };
}

export function createMcpServer(d: McpDeps): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS });
  const tools = toolList(d.skills);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const r = await runTool(d, name, req.params.arguments);
    d.log?.(`tool ${d.skills.get(name) ? name : "(unknown)"} -> ${r.ok ? "ok" : r.denial.code}`);
    return toCallResult(r);
  });
  return server;
}
