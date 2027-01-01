// TEST FIXTURE. The real orchestrator HTTP server + real Pipeline, wired to the orchestrator's TEST FAKES for the kernel,
// simulator, chain reader and vault (packages/orchestrator/test/fakes.ts). Used by packages/mcp tests and by
// `scripts/mcp-replay.ts --fake-stack` when the real stack (C++ kernel + anvil fork) is not running. FakeKernel mirrors the kernel's
// recipient rules (LOOKALIKE, NEW_OR_UNTRUSTED_RECIPIENT, PER_TX_CAP) but NOT all of them (e.g. NEW_RECIPIENT_CAP, DAILY_CAP).
// Window tokens: fresh per stack, written 0600 to <home>/run/{approval,chat}.token exactly like the real orchestrator (main.ts), so the
// test-only "user" stand-ins read them the same way. `tokens` is exposed for TESTS that play the human; the MCP server never sees it.
// V-015: a FakeSessionDaemon (Mode B redemptions that mirror the onchain enforcers) and two TEST-ONLY stand-ins for the human in the
// approval window: `userGrants` (approve a grant, ticking "pay automatically" when it carries a schedule (V-033), then a fake MetaMask ERC-7715 answer) and
// `userConfirmsRevoke` (approve a revoke, fake the mined disableDelegation, POST /signed). They use the approval-window token.
// V-018: a document reader (the TEST FAKE in packages/orchestrator/test/fakeDocReader.ts by default; `reader` replaces it, e.g. with the
// real packages/doc-reader) and a TEST-ONLY stand-in for the human on the intake page: `userUploads` (intake Origin + intake token).
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { AuditLogger } from "../../orchestrator/src/audit.ts";
import { Pipeline } from "../../orchestrator/src/pipeline.ts";
import { createApiServer, listen } from "../../orchestrator/src/server.ts";
import { newWindowTokens, writeWindowTokens, type WindowTokens } from "../../orchestrator/src/windowAuth.ts";
import { ALICE, BOB_K, BOB_L, ME, FakeChain, FakeKernel, FakeSessionDaemon, FakeSim, FakeVault } from "../../orchestrator/test/fakes.ts";
import { grantCaveats } from "../../orchestrator/test/grantHelpers.ts";
import { FakeDocReader } from "../../orchestrator/test/fakeDocReader.ts";
import type { DocReaderApi } from "../../orchestrator/src/documents.ts";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { Scheduler } from "../../orchestrator/src/scheduler.ts";

export interface FakeStack {
  url: string; home: string; tokens: WindowTokens; pipeline: Pipeline; vault: FakeVault; chain: FakeChain; kernel: FakeKernel; sim: FakeSim; server: Server;
  daemon: FakeSessionDaemon;
  /** V-033: the orchestrator's scheduler over this stack (not started: tests call tick()). */
  scheduler: Scheduler;
  addresses: { alice: string; bobKumar: string; bobLee: string; account: string };
  /** TEST-ONLY human stand-in: approve the grant in the "approval window" (acceptSchedule = the "pay automatically" tick) + fake MetaMask ERC-7715 grant. */
  userGrants(approvalId: string, o?: { acceptSchedule?: boolean }): Promise<{ ok: boolean; permissionId?: string; scheduleId?: string; reason?: string }>;
  /** TEST-ONLY human stand-in: approve a revoke + fake the mined disableDelegation + POST /signed. */
  userConfirmsRevoke(approvalId: string): Promise<{ ok: boolean; reason?: string }>;
  /** V-018 TEST-ONLY human stand-in for the intake page: upload image bytes or a pasted payment request with the intake token. */
  userUploads(document: string, input: { bytes: Uint8Array } | { text: string }): Promise<{ status: number; body: any }>;
  docReader: DocReaderApi;
  stop(): Promise<void>;
}

const ROOT_AUTHORITY = "0x" + "ff".repeat(32);
/** The typed confirmation the approval window would ask the human for (grants: the amount). */
export function typedFor(view: any): string | undefined {
  const c = view.confirm, d = view.decoded;
  const t = c.type === "amount" ? "amount" : String(c.type).replace(/^amount\+/, "");   // V-018 "amount+last4" / "amount+segment": the address part
  return t === "amount" ? d.amount : t === "last4" ? d.toChecksum.slice(-4) : t === "segment" ? d.toChecksum.slice(2 + c.start, 2 + c.start + c.length) : undefined;
}
/** V-018: the amount part of an "amount+last4" / "amount+segment" confirmation (approve `typedAmount`). */
export function typedAmountFor(view: any): string | undefined { return /^amount\+/.test(view.confirm.type) ? view.decoded.amount : undefined; }
async function windowCall(url: string, path: string, token: string, body?: unknown): Promise<any> {
  const r = await fetch(url + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin: APPROVAL_ORIGIN, "x-quayline-token": token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json();
}
const APPROVAL_ORIGIN = `http://127.0.0.1:${process.env.QUAYLINE_APPROVAL_PORT ?? 5174}`;
const INTAKE_ORIGIN = `http://127.0.0.1:${process.env.QUAYLINE_INTAKE_PORT ?? 5176}`;
/** The intake page's upload, as the browser sends it (intake Origin + intake token). */
export async function intakeUpload(url: string, token: string, document: string, input: { bytes: Uint8Array } | { text: string }): Promise<{ status: number; body: any }> {
  const bin = "bytes" in input;
  const r = await fetch(`${url}/api/documents/${document}/upload`, {
    method: "POST", headers: { "content-type": bin ? "application/octet-stream" : "application/json", origin: INTAKE_ORIGIN, "x-quayline-token": token },
    body: bin ? (input.bytes as any) : JSON.stringify({ text: input.text }),
  });
  const text = await r.text();
  let body: any = null; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

export async function startFakeStack(o: { port?: number; now?: () => number; reader?: DocReaderApi } = {}): Promise<FakeStack> {
  const home = mkdtempSync(join(tmpdir(), "quayline-mcp-fake-"));
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  vault.addContact({ id: "contact:bob-kumar", label: "Bob Kumar", address: BOB_K });
  vault.addContact({ id: "contact:bob-lee", label: "Bob Lee", address: BOB_L });
  const sim = new FakeSim(), chain = new FakeChain(), kernel = new FakeKernel();
  const audit = new AuditLogger(home);
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const daemon = new FakeSessionDaemon(kernel, now);
  const docReader = o.reader ?? new FakeDocReader();
  const pipeline = new Pipeline({
    kernel, simulator: sim, chain, vault, audit, account: () => ME, chainId: 11155111, now, sessionDaemon: daemon, docReader,
    planner: { async plan() { throw new Error("planner must not run on the agent path"); } },
    reader: { async read() { return []; } },
  });
  const scheduler = new Scheduler({ vault, pipeline, audit, now });
  const tokens = newWindowTokens();
  writeWindowTokens(home, tokens);
  const server = createApiServer({ pipeline, vault, audit, chain, kernel, simulator: sim, modelHealthy: async () => false, sessionDaemonHealthy: async () => true, now, windowTokens: tokens });
  const port = await listen(server, o.port ?? 0);
  const url = `http://127.0.0.1:${port}`;
  return {
    url, home, tokens, pipeline, vault, chain, kernel, sim, server, daemon, docReader, scheduler,
    userUploads: (document, input) => intakeUpload(url, tokens.intake, document, input),
    addresses: { alice: ALICE, bobKumar: BOB_K, bobLee: BOB_L, account: ME },
    async userGrants(approvalId, g = {}) {
      const view = await windowCall(url, `/api/approvals/${approvalId}`, tokens.approval);
      if (!view?.typedData) return { ok: false, reason: "not a grant approval" };
      const ap = await windowCall(url, `/api/approvals/${approvalId}/approve`, tokens.approval, { typed: typedFor(view), ...(typedAmountFor(view) ? { typedAmount: typedAmountFor(view) } : {}), ...(g.acceptSchedule !== undefined ? { acceptSchedule: g.acceptSchedule } : {}) });
      if (!ap.ok) return { ok: false, reason: ap.reason };
      // stand-in for MetaMask's ERC-7715 answer: a delegation from the user's account to the session key with exactly the approved caveats
      const del = { delegate: view.typedData.signer.data.address, delegator: ME, authority: ROOT_AUTHORITY, salt: "0x" + randomBytes(4).toString("hex"), signature: "0x1234", caveats: grantCaveats(view.typedData) };
      const gr = await windowCall(url, "/api/permissions/grant", tokens.approval, { approvalId, permissionsContext: encodeDelegations([del as any]), delegationManager: ME, grants: [] });
      return gr.ok ? { ok: true, permissionId: gr.permissionId, ...(gr.scheduleId ? { scheduleId: gr.scheduleId } : {}) } : { ok: false, reason: gr.reason };
    },
    async userConfirmsRevoke(approvalId) {
      const ap = await windowCall(url, `/api/approvals/${approvalId}/approve`, tokens.approval, {});
      if (!ap.ok) return { ok: false, reason: ap.reason };
      const h = "0x" + randomBytes(32).toString("hex");
      chain.txs.set(h, { from: ME, to: ap.tx.to, value: BigInt(ap.tx.value), input: ap.tx.data });
      const sg = await windowCall(url, `/api/approvals/${approvalId}/signed`, tokens.approval, { txHash: h });
      if (sg.ok) for (const p of vault.permissions()) if (p.revoked) daemon.disabled.add(p.id);   // the delegation is now disabled "onchain"
      return sg.ok ? { ok: true } : { ok: false, reason: sg.reason };
    },
    stop: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}
