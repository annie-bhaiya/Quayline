import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { Pipeline } from "../src/pipeline.ts";
import { ALICE, ATTACKER, FakeChain, FakeKernel, FakeSim, FakeVault, ME } from "./fakes.ts";
import { cv, grantCaveats, nativeGrantCaveats, type Over } from "./grantHelpers.ts";

const TS = 1_800_000_000;
const SESSION = "0x00000000000000000000000000000000000000bb";
const ROOT = "0x" + "ff".repeat(32);
const I = (o: Partial<Intent>): Intent => ({ action: "grant_allowance", to: "contact:alice", amount: "10", token: "USDC", memo: null, question: null, period_days: 7, duration_days: 30, ...o });

async function setup(native = false) {
  const home = mkdtempSync(join(tmpdir(), "quayline-grant-"));
  const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
  const audit = new AuditLogger(home, () => new Date(TS * 1000));
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit, account: () => ME, chainId: 11155111, now: () => TS,
    planner: { async plan() { return native ? I({ token: "ETH", amount: "0.01" }) : I({}); } }, reader: { async read() { return []; } },
    sessionDaemon: { async status() { return { sessionAddress: SESSION } } },
  });
  const t = await p.turn({ text: native ? "let Alice spend 0.01 ETH per week for a month" : "let Alice spend 10 USDC per week for a month" });
  const a = t.approval!;
  expect((await p.approve(a.approvalId)).ok).toBe(true);
  const ctx = (o: Over & { calldata?: string } = {}, extra: Record<string, unknown> = {}) =>
    encodeDelegations([{ delegate: SESSION, delegator: ME, authority: ROOT, salt: "0x1", signature: "0x1234",
      caveats: native ? nativeGrantCaveats(a.typedData!, o) : grantCaveats(a.typedData!, o), ...extra } as any]);
  const grant = (permissionsContext: any) => p.grantConfirmed({ approvalId: a.approvalId, permissionsContext, delegationManager: ALICE, grants: [] });
  const lines = () => readdirSync(join(home, "logs")).flatMap((f) => readFileSync(join(home, "logs", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  return { a, vault, ctx, grant, lines };
}

describe("grantConfirmed: delegation terms must equal the approved GrantRequest", () => {
  const bad: [string, Over, RegExp][] = [
    ["larger period amount", { periodAmount: 10_000_001n }, /period amount mismatch/],
    ["later expiry", { expiry: TS + 31 * 86400 }, /expiry mismatch/],
    ["different payee", { payee: ATTACKER }, /recipient/],
    ["missing period caveat", { omit: ["ERC20PeriodTransferEnforcer"] }, /no ERC20 period-transfer/],
    ["different token", { token: ATTACKER }, /token mismatch/],
    ["different period duration", { periodDuration: 86400 }, /duration mismatch/],
    ["different start", { startDate: TS + 5 }, /start time mismatch/],
    ["missing expiry caveat", { omit: ["TimestampEnforcer"] }, /no expiry/],
    ["missing recipient pin", { omit: ["AllowedCalldataEnforcer"] }, /recipient/],
    ["extra allowed target", { targets: ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", ATTACKER] }, /allowed targets/],
    ["extra allowed method (approve)", { selectors: ["0xa9059cbb", "0x095ea7b3"] }, /allowed methods/],
    ["unknown extra caveat", { extra: [cv("NativeTokenTransferAmountEnforcer", "0x" + "00".repeat(31) + "01")] }, /unrecognised caveat/],
  ];
  for (const [name, over, re] of bad) {
    it(`rejects ${name}, stores nothing, audits`, async () => {
      const s = await setup();
      const r = await s.grant(s.ctx(over));
      expect(r.ok).toBe(false); expect(r.reason).toMatch(re);
      expect(s.vault.permissions()).toHaveLength(0);
      expect(s.lines().some((l) => l.verdict?.rule === "GRANT_TERMS_MISMATCH" && l.verdict.kind === "DENY")).toBe(true);
    });
  }

  it("rejects a redelegation chain and a non-root authority", async () => {
    const s = await setup();
    expect((await s.grant(s.ctx({}, { authority: "0x" + "11".repeat(32) }))).ok).toBe(false);
    expect(s.vault.permissions()).toHaveLength(0);
  });

  it("accepts the matching delegation (with and without the redundant caveats), and a retry after a rejection", async () => {
    const s = await setup();
    expect((await s.grant(s.ctx({ periodAmount: 99n }))).ok).toBe(false);
    const g = await s.grant(s.ctx({ omit: ["AllowedTargetsEnforcer", "AllowedMethodsEnforcer"] }));
    expect(g.ok).toBe(true); expect(s.vault.permissions()).toHaveLength(1);
    expect(s.vault.permissions()[0]).toMatchObject({ payee: ALICE, periodAmount: "10000000", periodSeconds: 604800 });
  });
});

// V-022: a native-ETH grant = NativeTokenPeriodTransfer + ExactCalldata("0x") + AllowedTargets([payee]) + Timestamp, nothing wider.
describe("grantConfirmed, native ETH: the delegation must equal the approved native-token-periodic GrantRequest", () => {
  const bad: [string, Over & { calldata?: string }, RegExp][] = [
    ["larger period amount", { periodAmount: 10n ** 16n + 1n }, /period amount mismatch/],
    ["different period duration", { periodDuration: 86400 }, /duration mismatch/],
    ["different start", { startDate: TS + 5 }, /start time mismatch/],
    ["later expiry", { expiry: TS + 31 * 86400 }, /expiry mismatch/],
    ["missing period caveat", { omit: ["NativeTokenPeriodTransferEnforcer"] }, /no native period-transfer/],
    ["missing recipient pin (AllowedTargets)", { omit: ["AllowedTargetsEnforcer"] }, /recipient/],
    ["different payee", { targets: [ATTACKER] }, /recipient/],
    ["payee plus another target", { targets: [ALICE, ATTACKER] }, /recipient/],
    ["calldata allowed (a contract call)", { calldata: "0xdeadbeef" }, /calldata/],
    ["missing ExactCalldata", { omit: ["ExactCalldataEnforcer"] }, /ExactCalldata/],
    ["an ERC-20 period caveat too", { extra: [grantCaveats({ chainId: 11155111, expiry: TS + 30 * 86400, signer: { type: "account", data: { address: SESSION } },
      permission: { type: "erc20-token-periodic", data: { tokenAddress: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", periodAmount: "1", periodDuration: 604800, startTime: TS, justification: "" } }, payee: ALICE } as any)[1]] }, /ERC-20 period caveat/],
  ];
  for (const [name, over, re] of bad) {
    it(`rejects ${name}, stores nothing`, async () => {
      const s = await setup(true);
      const r = await s.grant(s.ctx(over));
      expect(r.ok, name).toBe(false); expect(r.reason).toMatch(re);
      expect(s.vault.permissions()).toHaveLength(0);
    });
  }
  it("accepts the matching native delegation and stores it with token = the zero address", async () => {
    const s = await setup(true);
    expect(s.a.typedData!.permission.type).toBe("native-token-periodic");
    const g = await s.grant(s.ctx());
    expect(g.ok, g.reason).toBe(true);
    expect(s.vault.permissions()[0]).toMatchObject({ payee: ALICE, token: "0x0000000000000000000000000000000000000000", periodAmount: "10000000000000000", periodSeconds: 604800 });
  });
});
