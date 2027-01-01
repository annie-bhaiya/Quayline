// Entry point: MCP over stdio. Register in an MCP client as
//   command: <repo>/node_modules/.bin/tsx   args: [<repo>/packages/mcp/src/main.ts]
// Env: QUAYLINE_ORCH_URL (default http://127.0.0.1:5170, loopback only), QUAYLINE_APPROVAL_PORT (default 5174; the approval window),
//      QUAYLINE_INTAKE_PORT (default 5176; the document intake page, V-018).
// stdout is the MCP channel: everything human-readable goes to stderr.
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadSkills } from "./loader.ts";
import { DEFAULT_ORCH_URL, createOrchestratorClient } from "./orchestrator.ts";
import { createMcpServer } from "./server.ts";

export function approvalOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const p = env.QUAYLINE_APPROVAL_PORT;
  const port = p && /^[1-9]\d{2,4}$/.test(p) && Number(p) < 65536 ? Number(p) : 5174;
  return `http://127.0.0.1:${port}`;
}

/** The document intake page's origin (V-018). The link handed to the agent carries only the document handle, never a secret. */
export function intakeOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const p = env.QUAYLINE_INTAKE_PORT;
  const port = p && /^[1-9]\d{2,4}$/.test(p) && Number(p) < 65536 ? Number(p) : 5176;
  return `http://127.0.0.1:${port}`;
}

export async function main(): Promise<void> {
  const log = (s: string) => process.stderr.write(`[mcp] ${s}\n`);
  console.log = console.info = console.debug = (...a: unknown[]) => log(a.map(String).join(" "));   // keep stdout clean
  const orch = createOrchestratorClient(process.env.QUAYLINE_ORCH_URL ?? DEFAULT_ORCH_URL);
  const skills = await loadSkills();
  for (const s of skills.list()) log(`skill ${s.manifest.name} (${s.manifest.kind}) sha256:${s.digest.slice(0, 16)}`);
  const origin = approvalOrigin();
  const intake = intakeOrigin();
  const server = createMcpServer({ skills, orch, approvalUrl: (id) => `${origin}/#${id}`, intakeUrl: (doc) => `${intake}/?doc=${doc}`, log });
  await server.connect(new StdioServerTransport());
  log(`ready: ${skills.size} tools, orchestrator ${orch.base}, approval window ${origin}`);
  const bye = () => { void server.close().finally(() => process.exit(0)); };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
  process.stdin.on("end", bye);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().catch((e) => { process.stderr.write(`[mcp] fatal: ${(e as Error).message}\n`); process.exit(1); });
