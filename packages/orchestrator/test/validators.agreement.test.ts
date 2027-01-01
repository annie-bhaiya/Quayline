// AGREEMENT: the same untrusted value must get the same accept / reject decision from every layer that checks it.
//   registry      packages/shared/src/validators.ts (the single source of the rules)
//   MCP           the real skill: JSON-Schema argument check, then plan() (what an external agent hits first)
//   orchestrator  the real Pipeline.agentIntent with fake kernel, simulator, chain, vault and session daemon (what the agent hits second)
// Rules proved here (a layer may be STRICTER than the registry only where documented, never looser):
//   1. registry accepts  => MCP and orchestrator accept (no false refusals: the layers do not disagree about what is valid)
//   2. registry rejects  => MCP and orchestrator reject (no false accepts: nothing the registry refuses gets through any layer)
//   3. codes agree: an MCP plan() denial carries the registry's code; the orchestrator returns the registry's code, or INTENT_INVALID
//      where the request fails its schema first (the mapping is explicit below, not "anything goes")
//   4. names: invisible / bidi characters are refused by MCP (strict) and still never accepted by the orchestrator (HOMOGLYPH)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { beforeAll, describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { validateAddress, validateAmount, validateDays, validateMemo, validateName, validateToken, type Valid } from "../../shared/src/index.ts";
import { loadSkills } from "../../mcp/src/loader.ts";
import type { SkillRegistry } from "../../mcp/src/loader.ts";
import { validateIntent } from "../src/llm.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSessionDaemon, FakeSim, FakeVault } from "./fakes.ts";

const TS = 1_800_000_000;
const CTX = { approvalUrl: (id: string) => `http://127.0.0.1:5174/#${id}`, now: () => TS };
const RAW = "0x5555555555555555555555555555555555555555";       // not in the address book: UNTRUSTED -> CONFIRM, a pending approval
const CS = getAddress("0xcd044f40dbb1599a6b997fdaff5cf44abfa8318f");
const flip = (a: string) => { const i = a.slice(2).search(/[a-fA-F]/) + 2; const c = a[i]!; return a.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + a.slice(i + 1); };
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: "contact:bob", amount: "1", token: "USDC", memo: null, question: null, period_days: null, duration_days: null, ...p });

let skills: SkillRegistry;
function newPipeline() {
  const vault = new FakeVault();
  vault.addContact({ label: "Bob", address: ALICE });
  const kernel = new FakeKernel();
  return new Pipeline({
    kernel, simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-agree-")), () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS, sessionDaemon: new FakeSessionDaemon(kernel, () => TS),
    planner: { async plan() { throw new Error("no planner"); } }, reader: { async read() { return []; } },
  });
}
let P: Pipeline;
beforeAll(async () => { skills = await loadSkills(); P = newPipeline(); });

type Out = { accepted: boolean; code?: string; layer?: string };
/** MCP: JSON-Schema check, then plan(). */
function mcp(tool: string, args: Record<string, unknown>): Out {
  const sk = skills.get(tool)!;
  if (!sk.validate(args).ok) return { accepted: false, layer: "schema" };
  const r = sk.script.plan(args, CTX) as { call?: unknown; deny?: { code: string } };
  return r.call ? { accepted: true } : { accepted: false, layer: "plan", code: r.deny!.code };
}
/** Orchestrator: the real agentIntent. Accepted = a pending approval was created. */
async function orchIntent(intent: Intent, claimedName?: string): Promise<Out> {
  const t = await P.agentIntent({ intent, ...(claimedName !== undefined ? { claimedName } : {}), skill: "propose_transfer" });
  P.clearAll();
  return t.status === "pending_approval" ? { accepted: true } : { accepted: false, code: t.verdict?.rule };
}
/** Orchestrator (V-033): a grant proposal carrying schedule terms. Accepted = a pending approval (the permission AND the payments). */
async function orchSchedule(amount: unknown): Promise<Out> {
  const t = await P.agentIntent({ intent: I({ action: "grant_allowance", amount: "50", period_days: 7, duration_days: 30 }), schedule: { amount, every_days: 7 }, skill: "propose_permission" });
  P.clearAll();
  return t.status === "pending_approval" ? { accepted: true } : { accepted: false, code: t.verdict?.rule };
}

/** Rules 1-3 for one input. `orchMap`: the codes the orchestrator may use for each registry code. */
function agree(label: string, reg: Valid<unknown>, m: Out, o: Out, orchMap: Record<string, string[]>) {
  if (reg.ok) {
    expect(m, `MCP must accept ${label}`).toMatchObject({ accepted: true });
    expect(o, `orchestrator must accept ${label}`).toMatchObject({ accepted: true });
    return;
  }
  expect(m.accepted, `MCP must reject ${label}`).toBe(false);
  expect(o.accepted, `orchestrator must reject ${label}`).toBe(false);
  if (m.layer === "plan") expect(m.code, `MCP code for ${label}`).toBe(reg.code);
  expect(orchMap[reg.code] ?? [reg.code], `orchestrator code ${o.code} for ${label}`).toContain(o.code);
}

// ---------------------------------------------------------------------------------------------- amount
const USDC_VALID = ["1", "0.5", "10.123456", "49.999999", "0.000001", "7.100"];
const USDC_INVALID = ["0", "0.0", "0.000000", "01", "00.5", "1e3", "-1", "+1", " 1", "1 ", "1.", ".5", "1,5", "0x10", "", "NaN", "１", "1_000", "1.1234567", "1234567890123", "1.0000000000000000001"];
// Both layers return INVALID_AMOUNT / AMOUNT_PRECISION; the orchestrator's request schema may refuse a malformed one first (INTENT_INVALID).
const AMOUNT_MAP = { INVALID_AMOUNT: ["INVALID_AMOUNT", "INTENT_INVALID"], AMOUNT_PRECISION: ["AMOUNT_PRECISION", "INTENT_INVALID"] };

describe("amount: registry = MCP propose_transfer = orchestrator agentIntent (USDC, 6 decimals)", () => {
  for (const a of [...USDC_VALID, ...USDC_INVALID]) it(`amount ${JSON.stringify(a)}`, async () => {
    agree(JSON.stringify(a), validateAmount(a, 6), mcp("propose_transfer", { contact: "contact:bob", token: "USDC", amount: a }), await orchIntent(I({ amount: a })), AMOUNT_MAP);
  });
  it("ETH (18 decimals): the precision limit moves with the token in every layer", async () => {
    for (const a of ["0.05", "0.000000000000000001", "0.0000000000000000001", "0", "1.5e1"]) {
      agree(`ETH ${a}`, validateAmount(a, 18), mcp("propose_transfer", { contact: "contact:bob", token: "ETH", amount: a }), await orchIntent(I({ amount: a, token: "ETH" })), AMOUNT_MAP);
    }
  });
});

describe("schedule amount (V-033): registry = MCP propose_permission schedule = orchestrator agentIntent schedule (USDC, 6 decimals)", () => {
  const SCHED_MAP = { INVALID_AMOUNT: ["SCHEDULE_INVALID"], AMOUNT_PRECISION: ["SCHEDULE_AMOUNT_PRECISION"] };
  for (const a of [...USDC_VALID, ...USDC_INVALID]) it(`schedule amount ${JSON.stringify(a)}`, async () => {
    const m = mcp("propose_permission", { contact: "contact:bob", token: "USDC", amount: "50", period_days: 7, duration_days: 30, schedule: { amount: a, every_days: 7 } });
    agree(JSON.stringify(a), validateAmount(a, 6), m, await orchSchedule(a), SCHED_MAP);
  });
  it("a non-string schedule amount is refused too", async () => { for (const a of [1, null, {}]) expect((await orchSchedule(a)).accepted, String(a)).toBe(false); });
});

// ---------------------------------------------------------------------------------------------- address
const ADDR_VALID = [RAW, CS, CS.toLowerCase(), "0x" + CS.slice(2).toUpperCase()];
const ADDR_INVALID = [flip(CS), "", "0x", RAW.slice(0, -1), RAW + "5", RAW.slice(2), "0X" + RAW.slice(2), "0x" + "g".repeat(40), ` ${RAW}`, `${RAW} `, "0x" + "0".repeat(40)];
// the orchestrator reports a malformed recipient as INTENT_INVALID (its own request schema / agentRecipient); a checksum failure keeps its code
const ADDR_MAP = { INVALID_ADDRESS: ["INTENT_INVALID"], BAD_CHECKSUM: ["BAD_CHECKSUM"] };

describe("recipient address: registry = MCP propose_transfer = orchestrator agentIntent", () => {
  for (const a of [...ADDR_VALID, ...ADDR_INVALID]) it(`address ${JSON.stringify(a)}`, async () => {
    agree(JSON.stringify(a), validateAddress(a), mcp("propose_transfer", { address: a, token: "USDC", amount: "1" }), await orchIntent(I({ to: a })), ADDR_MAP);
  });
  it("propose_permission checks the payee address with the same rule", () => {
    for (const a of [...ADDR_VALID, ...ADDR_INVALID]) {
      const m = mcp("propose_permission", { address: a, token: "USDC", amount: "1", period_days: 7, duration_days: 30 });
      expect(m.accepted, a).toBe(validateAddress(a).ok);
    }
  });
});

// ---------------------------------------------------------------------------------------------- name
describe("claimed name for a raw address", () => {
  const OK = ["Dave", "  Dave  ", "x".repeat(40), "Dave Smith"];
  const BAD_FORMAT = ["", "   ", "x".repeat(41), "Da\nve", "Da\u0000ve", "Da\u007fve"];
  const INVISIBLE = ["Da​ve", "Da‮ve", "⁠Dave", "Da️ve", "Da­ve"];
  for (const n of OK) it(`accepted ${JSON.stringify(n)}`, async () => {
    expect(validateName(n, { strict: true }).ok).toBe(true);
    expect(mcp("propose_transfer", { address: RAW, token: "USDC", amount: "1", name: n }).accepted).toBe(true);
    expect((await orchIntent(I({ to: RAW }), n)).accepted).toBe(true);
  });
  for (const n of BAD_FORMAT) it(`refused by every layer ${JSON.stringify(n)}`, async () => {
    expect(validateName(n, { strict: true })).toEqual({ ok: false, code: "INVALID_NAME" });
    expect(validateName(n, { strict: false })).toEqual({ ok: false, code: "INVALID_NAME" });
    expect(mcp("propose_transfer", { address: RAW, token: "USDC", amount: "1", name: n }).accepted).toBe(false);
    expect(await orchIntent(I({ to: RAW }), n)).toMatchObject({ accepted: false, code: "INTENT_INVALID" });
  });
  for (const n of INVISIBLE) it(`invisible / bidi characters ${JSON.stringify(n)}: MCP refuses (strict); the orchestrator never accepts them either`, async () => {
    expect(validateName(n, { strict: true })).toEqual({ ok: false, code: "INVALID_NAME" });
    expect(mcp("propose_transfer", { address: RAW, token: "USDC", amount: "1", name: n })).toMatchObject({ accepted: false, code: "INVALID_NAME" });
    const o = await orchIntent(I({ to: RAW }), n);
    expect(o.accepted, `the orchestrator accepted ${JSON.stringify(n)}`).toBe(false);
  });
  it("resolve_contact applies the same strict name rule", () => {
    for (const n of [...OK, ...BAD_FORMAT, ...INVISIBLE]) expect(mcp("resolve_contact", { name: n }).accepted, JSON.stringify(n)).toBe(validateName(n, { strict: true }).ok && n.trim().length >= 1);
  });
});

// ---------------------------------------------------------------------------------------------- memo
describe("memo", () => {
  const MEMO_OK = [undefined, "lunch", "  lunch  ", "x".repeat(140)];
  const MEMO_BAD = ["x".repeat(141), "a\u0000b", "a\nb", "a‮b", "a​b", "a﻿b"];
  for (const m of [...MEMO_OK, ...MEMO_BAD]) it(`memo ${JSON.stringify(m)?.slice(0, 40)}`, async () => {
    const reg = validateMemo(m);
    const args: Record<string, unknown> = { contact: "contact:bob", token: "USDC", amount: "1", ...(m !== undefined ? { memo: m } : {}) };
    agree(JSON.stringify(m)?.slice(0, 40) ?? "undefined", reg, mcp("propose_transfer", args), await orchIntent(I({ memo: m ?? null })), { INVALID_MEMO: ["INVALID_MEMO", "INTENT_INVALID"] });
  });
});

// ---------------------------------------------------------------------------------------------- days
describe("period_days / duration_days: registry = MCP propose_permission = the intent schema the orchestrator validates", () => {
  const DAYS = [1, 7, 30, 365, 0, -1, 366, 1.5, 1e9, NaN, "7", true];
  for (const d of DAYS) it(`days ${String(d)}`, () => {
    for (const kind of ["period", "duration"] as const) {
      const field = kind === "period" ? "period_days" : "duration_days";
      const reg = validateDays(d, kind);
      const args = { contact: "contact:bob", token: "USDC", amount: "1", period_days: 7, duration_days: 30, [field]: d };
      const m = mcp("propose_permission", args);
      const intent = { ...I({ action: "grant_allowance", period_days: 7, duration_days: 30 }), [field]: d };
      const schemaOk = validateIntent(intent).ok;
      expect(m.accepted, `MCP ${kind} ${String(d)}`).toBe(reg.ok);
      expect(schemaOk, `intent schema ${kind} ${String(d)}`).toBe(reg.ok);
      if (m.layer === "plan") expect(m.code).toBe(reg.ok ? undefined : reg.code);
    }
  });
});

// ---------------------------------------------------------------------------------------------- token
describe("token", () => {
  for (const t of ["USDC", "ETH", "usdc", "Eth", "DOGE", "", "USDC ", "USDT"]) it(`token ${JSON.stringify(t)}`, () => {
    const reg = validateToken(t, ["ETH", "USDC"]);
    expect(mcp("propose_transfer", { contact: "contact:bob", token: t, amount: "1" }).accepted, `MCP ${t}`).toBe(reg.ok);
    expect(validateIntent(I({ token: t as never }), ["ETH", "USDC"]).ok, `intent schema ${t}`).toBe(reg.ok);   // V-047: the token list is per user
  });
});

// ---------------------------------------------------------------------------------------------- randomised agreement
// A seeded generator (so a failure is reproducible) mutates valid amounts and addresses; every layer must still agree.
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }
describe("randomised: mutated amounts and addresses never split the layers", () => {
  it("amounts (seed 1, 300 inputs)", async () => {
    const r = rng(1), alpha = "0123456789.e-+ x,_١１\n";
    const seeds = [...USDC_VALID, "100", "0.1", "12345.6789"];
    for (let n = 0; n < 300; n++) {
      let a = seeds[Math.floor(r() * seeds.length)]!;
      for (let k = Math.floor(r() * 3); k >= 0; k--) {
        const pos = Math.floor(r() * (a.length + 1)), ch = alpha[Math.floor(r() * alpha.length)]!;
        a = r() < 0.5 ? a.slice(0, pos) + ch + a.slice(pos) : a.slice(0, pos) + a.slice(pos + 1);
      }
      const reg = validateAmount(a, 6);
      if (reg.ok && Number(a) >= 50) continue;   // the fake kernel's per-transaction cap is a different rule; this test is about format
      agree(JSON.stringify(a), reg, mcp("propose_transfer", { contact: "contact:bob", token: "USDC", amount: a }), await orchIntent(I({ amount: a })), AMOUNT_MAP);
    }
  });
  it("addresses (seed 2, 150 inputs)", async () => {
    const r = rng(2), hex = "0123456789abcdefABCDEFxg ";
    for (let n = 0; n < 150; n++) {
      let a = ADDR_VALID[Math.floor(r() * ADDR_VALID.length)]!;
      for (let k = Math.floor(r() * 3); k >= 0; k--) {
        const pos = 2 + Math.floor(r() * (a.length - 2)), ch = hex[Math.floor(r() * hex.length)]!;
        a = r() < 0.7 ? a.slice(0, pos) + ch + a.slice(pos + 1) : r() < 0.5 ? a.slice(0, pos) + a.slice(pos + 1) : a.slice(0, pos) + ch + a.slice(pos);
      }
      agree(JSON.stringify(a), validateAddress(a), mcp("propose_transfer", { address: a, token: "USDC", amount: "1" }), await orchIntent(I({ to: a })), ADDR_MAP);
    }
  });
});
