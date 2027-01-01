// Window secrets (DECISIONS V-014). The HTTP API listens on loopback, so ANY local process can reach it and can forge an
// Origin header; the Origin check only separates browser pages from each other. Two random secrets, new at every start,
// separate the human's two windows from every other local caller:
//   approval token: the approval window. Approval mutations (approve / reject / signed), grant, redeem, and the FULL approval
//                   view (recipient address + typed-confirmation challenge: GET /api/approvals/*).
//   chat token:     the chat window. chat, SIWE request, contacts, policy, settings, permissions list, revoke, audit, events,
//                   delete-all. The approval token also satisfies these (the approval window reads GET /api/policy); never the reverse.
//   intake token:   the document intake page (DECISIONS V-018). Only POST /api/documents/:id/upload and GET /api/documents/:id, and
//                   only with the intake Origin. Neither of the other tokens is accepted there, and the intake token opens nothing else:
//                   the page that holds attacker-chosen pixels holds no power beyond adding one file to one slot.
// Open without a token: GET /api/health (booleans), CORS preflight, and /api/agent/* (the agent's own minimal surface).
//
// Delivery: written 0600 to $QUAYLINE_HOME/run/{approval,chat}.token when the orchestrator starts and removed when it stops. The stack
// launcher (scripts/dev-stack.ts) reads them and shows the human each window URL with the token as a FRAGMENT (#k=...): a browser
// never sends a fragment to a server and never puts it in a Referer. The page keeps it in memory + sessionStorage and sends it in
// the `x-quayline-token` header. No HTTP endpoint returns a token, /api/agent/* never needs one, the orchestrator never prints one, and
// the MCP server (packages/mcp) never reads one.
//
// Limit (stated, not solved): a process running as the SAME OS user that can read $QUAYLINE_HOME, the launcher's terminal output or the
// browser profile can obtain a token. Every loopback design stops there; beyond it only a separate OS user (V-011) for the
// orchestrator + session daemon, or a user-presence signature checked outside the orchestrator, helps.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DOC_HANDLE_SRC } from "../../shared/src/docHandle.ts";
const DOC_UPLOAD_PATH = new RegExp(`^/api/documents/${DOC_HANDLE_SRC}/upload$`);
const DOC_PATH = new RegExp(`^/api/documents/${DOC_HANDLE_SRC}$`);

export type WindowScope = "approval" | "chat" | "intake";
export interface WindowTokens { approval: string; chat: string; intake: string }
const SCOPES = ["approval", "chat", "intake"] as const;
/** Request header that carries a window token. */
export const TOKEN_HEADER = "x-quayline-token";
/** 32 random bytes, base64url (43 chars). */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function newWindowTokens(): WindowTokens {
  const t = () => randomBytes(32).toString("base64url");
  return { approval: t(), chat: t(), intake: t() };
}

export function windowTokenPaths(home: string): Record<WindowScope, string> {
  return { approval: join(home, "run", "approval.token"), chat: join(home, "run", "chat.token"), intake: join(home, "run", "intake.token") };
}

/** Write both tokens 0600 under $QUAYLINE_HOME/run (0700). An existing file or planted symlink is removed first and the new file is
 *  created with O_EXCL, so the write never follows a link. */
export function writeWindowTokens(home: string, t: WindowTokens): void {
  for (const k of SCOPES) if (!TOKEN_RE.test(t[k])) throw new Error("malformed window token");
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  const paths = windowTokenPaths(home);
  for (const k of SCOPES) {
    rmSync(paths[k], { force: true });
    const fd = openSync(paths[k], "wx", 0o600);
    try { writeSync(fd, t[k] + "\n"); } finally { closeSync(fd); }
    chmodSync(paths[k], 0o600);
  }
}

/** Read both tokens. Used ONLY by the stack launcher (to show the human the window URLs) and by test drivers that stand in for
 *  the human (scripts/e2e.ts, scripts/ui-roundtrip.ts, scripts/mcp-replay.ts --dev-sign). Never by the MCP server. */
export function readWindowTokens(home: string): WindowTokens {
  const paths = windowTokenPaths(home);
  const read = (k: WindowScope) => {
    const v = readFileSync(paths[k], "utf8").trim();
    if (!TOKEN_RE.test(v)) throw new Error(`${paths[k]} does not hold a window token`);
    return v;
  };
  return { approval: read("approval"), chat: read("chat"), intake: read("intake") };
}

/** Remove the token files at shutdown, but only if they still hold OUR tokens (another orchestrator may have replaced them). */
export function removeWindowTokens(home: string, t: WindowTokens): void {
  const paths = windowTokenPaths(home);
  for (const k of SCOPES) {
    try { if (readFileSync(paths[k], "utf8").trim() === t[k]) rmSync(paths[k], { force: true }); } catch { /* already gone */ }
  }
}

/** Constant-time comparison against one expected token. Both sides are hashed to 32 bytes first, so neither the content nor the
 *  length of the expected token influences timing. */
export function tokenMatcher(expected: string): (presented: unknown) => boolean {
  const want = createHash("sha256").update(expected, "utf8").digest();
  return (presented) => {
    if (typeof presented !== "string" || presented.length === 0 || presented.length > 256) return false;
    return timingSafeEqual(createHash("sha256").update(presented, "utf8").digest(), want);
  };
}

/** Which window secret a route needs (default deny: anything not listed as open needs at least the chat token).
 *  /api/agent/* is routed before this check and never reaches it. The intake scope (V-018) is exactly two routes; anything else under
 *  /api/documents falls through to "chat" (and then 404). */
export function requiredScope(method: string, path: string): WindowScope | "none" {
  if (method === "GET" && path === "/api/health") return "none";
  if ((method === "POST" && DOC_UPLOAD_PATH.test(path)) || (method === "GET" && DOC_PATH.test(path))) return "intake";
  if (path === "/api/approvals" || path.startsWith("/api/approvals/")) return "approval";
  if (method === "POST" && (path === "/api/permissions/grant" || /^\/api\/permissions\/[^/]+\/redeem$/.test(path))) return "approval";
  // scheduled payments (V-031) spend without a click each time, so creating or deleting one needs the approval window like a redeem
  if (method === "POST" && (path === "/api/schedules" || /^\/api\/schedules\/[^/]+\/delete$/.test(path))) return "approval";
  return "chat";
}
