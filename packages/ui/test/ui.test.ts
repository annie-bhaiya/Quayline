import { describe, expect, it } from "vitest";
import { encodeFunctionData, getAddress, parseAbi, toFunctionSelector } from "viem";
import { renderCalldata, DESCRIPTORS } from "../approval/erc7730.ts";
import { addressDiff, confirmMatches, segmentOf, fmtCountdown, formatBase, normalizeDecimal, parseHuman, parseVerdictEvent, secondsLeft } from "../common/format.ts";
import { normalizePermissionRequests } from "../approval/grant.ts";
import { runApproval, type FlowDeps } from "../approval/flow.ts";
import { submitPolicy } from "../common/policyFlow.ts";
import { getCapHuman, setCapHuman, parseSelectors } from "../common/policyEdit.ts";
import { txToRpc } from "../common/eth.ts";
import type { ApprovalView } from "../common/types.ts";
import chain from "../../../contracts/chain.json";

const USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const DM = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";
const ALICE = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const erc20 = parseAbi(["function transfer(address,uint256)"]);

describe("ERC-7730 renderer", () => {
  it("decodes USDC transfer to 'Send 5 USDC to 0x…'", () => {
    const data = encodeFunctionData({ abi: erc20, args: [ALICE, 5_000_000n] });
    const r = renderCalldata(11155111, USDC, data)!;
    expect(r.summary).toBe(`Send 5 USDC to ${ALICE}`);
    expect(r.intent).toBe("Send");
    expect(r.recipient).toBe(ALICE);
    expect(r.fields.map((f) => f.label)).toEqual(["Amount", "To"]);
  });
  it("returns null for other contract / chain / selector", () => {
    const data = encodeFunctionData({ abi: erc20, args: [ALICE, 1n] });
    expect(renderCalldata(11155111, "0x0000000000000000000000000000000000000001", data)).toBeNull();
    expect(renderCalldata(1, USDC, data)).toBeNull();
    expect(renderCalldata(11155111, USDC, "0xdeadbeef" + "00".repeat(64))).toBeNull();
  });
  it("descriptor signatures hash to the selectors in contracts/chain.json", async () => {
    const { parseAbiItem } = await import("viem");
    const sels = DESCRIPTORS.flatMap((d) => Object.keys(d.display.formats).map((s) => toFunctionSelector(parseAbiItem(`function ${s}`) as never)));
    expect(sels).toContain(chain.selectors.transfer);
    expect(sels).toContain(chain.selectors.redeemDelegations);
    expect(sels).toContain(chain.selectors.disableDelegation);
  });
  it("renders redeemDelegations and disableDelegation", () => {
    const red = encodeFunctionData({
      abi: parseAbi(["function redeemDelegations(bytes[],bytes32[],bytes[])"]),
      args: [["0x1234"], ["0x" + "00".repeat(32) as `0x${string}`], ["0xabcd"]],
    });
    expect(renderCalldata(11155111, DM, red)!.intent).toMatch(/Redeem a standing permission/);
    const dis = encodeFunctionData({
      abi: parseAbi(["function disableDelegation((address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature) _delegation)"]),
      args: [{ delegate: ALICE, delegator: USDC, authority: ("0x" + "ff".repeat(32)) as `0x${string}`, caveats: [], salt: 7n, signature: "0x" }],
    });
    const r = renderCalldata(11155111, DM, dis)!;
    expect(r.intent).toBe("Revoke a standing permission");
    expect(r.fields[0]!.value).toBe(ALICE);
  });
});

describe("format helpers", () => {
  it("amount formatting", () => {
    expect(formatBase("5000000", 6)).toBe("5");
    expect(formatBase("1500000", 6)).toBe("1.5");
    expect(parseHuman("1.5", 6)).toBe(1_500_000n);
    expect(() => parseHuman("1.1234567", 6)).toThrow();
    expect(() => parseHuman("abc", 6)).toThrow();
    expect(normalizeDecimal("05.50")).toBe("5.5");
    expect(normalizeDecimal("5.")).toBe("5");
    expect(normalizeDecimal("5e3")).toBeNull();
  });
  it("confirm matching", () => {
    const d = { amount: "5", toChecksum: ALICE };
    expect(confirmMatches({ type: "none" }, "", d)).toBe(true);
    expect(confirmMatches({ type: "amount" }, "5.0", d)).toBe(true);
    expect(confirmMatches({ type: "amount" }, "50", d)).toBe(false);
    expect(confirmMatches({ type: "amount" }, "", d)).toBe(false);
    expect(confirmMatches({ type: "last4" }, ALICE.slice(-4).toLowerCase(), d)).toBe(true);
    expect(confirmMatches({ type: "last4" }, ALICE.slice(-3), d)).toBe(false);
    expect(confirmMatches({ type: "last4" }, "dead", d)).toBe(false);
    expect(confirmMatches({ type: "last4" }, "xxxx", { amount: "5" })).toBe(false);
    // segment: type the hex window starting at the first differing digit (0-based `start` into the 40 digits after 0x)
    const seg = { type: "segment" as const, start: 6, length: 4 };
    const win = ALICE.slice(2 + 6, 2 + 10);
    expect(confirmMatches(seg, win, d)).toBe(true);
    expect(confirmMatches(seg, ` ${win.toUpperCase()} `, d)).toBe(true);
    expect(confirmMatches(seg, ALICE.slice(-4), d)).toBe(false);       // last 4 never satisfies a segment
    expect(confirmMatches(seg, win.slice(0, 3), d)).toBe(false);
    expect(confirmMatches({ type: "segment", start: 38, length: 4 }, "abcd", d)).toBe(false);   // out of range window
    expect(confirmMatches({ type: "segment" }, win, d)).toBe(false);   // missing start/length
    expect(confirmMatches({ type: "bogus" as never }, "x", d)).toBe(false);   // unknown type fails closed
  });
  it("countdown", () => {
    expect(secondsLeft("1000", 990_000)).toBe(10);
    expect(fmtCountdown(125)).toBe("2:05");
    expect(fmtCountdown(0)).toBe("expired");
  });
});

describe("SSE verdict event parsing", () => {
  it("parses valid events", () => {
    const e = parseVerdictEvent(JSON.stringify({ ts: "2026-01-01T00:00:00Z", rule: "PER_TX_CAP", kind: "DENY", reason: "too big", approvalId: "0xab" }));
    expect(e).toEqual({ ts: "2026-01-01T00:00:00Z", rule: "PER_TX_CAP", kind: "DENY", reason: "too big", approvalId: "0xab" });
  });
  it("rejects garbage", () => {
    expect(parseVerdictEvent("not json")).toBeNull();
    expect(parseVerdictEvent("null")).toBeNull();
    expect(parseVerdictEvent(JSON.stringify({ kind: "PWNED" }))).toBeNull();
  });
});

const txView = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx",
  verdict: { kind: "CONFIRM", reason: "r", rule: "R" },
  decoded: { action: "transfer", toChecksum: ALICE, amount: "5", token: "USDC", chainId: 11155111, from: "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa" },
  publicFootprint: [], modelProposed: {} as never, warnings: [], confirm: { type: "amount", hint: "" },
  ...over,
});
const goodTx = { chainId: 11155111, nonce: "3", maxPriorityFeePerGas: "1", maxFeePerGas: "2", gas: "60000", to: USDC as `0x${string}`, value: "0", data: "0x" as const };

const SUPPORTED_7715 = { "erc20-token-periodic": { chainIds: ["0xaa36a7"], ruleTypes: ["expiry"] }, "native-token-periodic": { chainIds: ["0xaa36a7"], ruleTypes: ["expiry"] } };
function deps(over: { chain?: string; account?: string; approve?: unknown } = {}) {
  const calls: { method: string; params?: unknown }[] = []; const posted: unknown[] = [];
  const deps: FlowDeps = {
    api: {
      approve: async () => (over.approve ?? { ok: true, tx: goodTx, approvalId: "0xab" }) as never,
      signed: async (_id, b) => { posted.push(b); return { ok: true }; },
      grant: async (b) => { posted.push(b); return { ok: true }; },
      policy: async () => ({ owner: "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa" }) as never,
    },
    eth: { request: async (a) => {
      calls.push(a);
      if (a.method === "eth_requestAccounts" || a.method === "eth_accounts") return [over.account ?? "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];
      if (a.method === "eth_chainId") return calls.some((c) => c.method === "wallet_switchEthereumChain") ? "0xaa36a7" : over.chain ?? "0xaa36a7";
      if (a.method === "wallet_getSupportedExecutionPermissions") return SUPPORTED_7715;
      if (a.method === "eth_sendTransaction") return "0x" + "ab".repeat(32);
      if (a.method === "personal_sign") return "0xsig";
      return null;
    } },
    grant: async () => ({ context: "0xctx", raw: [] }),
    walletName: "MetaMask", walletRdns: "io.metamask",
  };
  return { deps, calls, posted };
}

describe("approve flow", () => {
  it("tx: sends exact tx via MetaMask then posts hash", async () => {
    const { deps: d, calls, posted } = deps();
    const r = await runApproval(txView(), "5", d);
    expect(r.ok).toBe(true);
    const send = calls.find((c) => c.method === "eth_sendTransaction")!;
    expect((send.params as Record<string, string>[])[0]).toEqual(txToRpc(goodTx, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
    expect(posted).toEqual([{ txHash: "0x" + "ab".repeat(32) }]);
  });
  it("switches chain when needed", async () => {
    const { deps: d, calls } = deps({ chain: "0x1" });
    await runApproval(txView(), "5", d);
    expect(calls.some((c) => c.method === "wallet_switchEthereumChain")).toBe(true);
  });
  it("refuses a different account, expired approval, no wallet, orchestrator refusal", async () => {
    const a = await runApproval(txView(), "5", deps({ account: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }).deps);
    expect(a).toMatchObject({ ok: false }); expect((a as { reason: string }).reason).toMatch(/differs/);
    expect(await runApproval(txView({ expiry: "1" }), "5", deps().deps)).toEqual({ ok: false, reason: "approval expired" });
    expect(await runApproval(txView(), "5", { ...deps().deps, eth: null })).toMatchObject({ ok: false, reason: expect.stringMatching(/^No wallet selected or detected/) });
    const n = deps({ approve: { ok: false, reason: "state changed", approvalId: "0xab" } });
    expect(await runApproval(txView(), "5", n.deps)).toEqual({ ok: false, reason: "state changed" });
    expect(n.calls.some((c) => c.method === "eth_sendTransaction")).toBe(false);
  });
  it("siwe: personal_sign of the exact message (hex utf8)", async () => {
    const { deps: d, calls, posted } = deps();
    const v = txView({ kind: "siwe", confirm: { type: "none", hint: "" }, decoded: { ...txView().decoded, siweMessage: "hello é" } });
    expect((await runApproval(v, undefined, d)).ok).toBe(true);
    const ps = calls.find((c) => c.method === "personal_sign")!;
    expect((ps.params as string[])[0]).toBe("0x" + Buffer.from("hello é").toString("hex"));
    expect(posted).toEqual([{ signature: "0xsig" }]);
  });
  it("tx: a /signed refusal is surfaced, not reported as success", async () => {
    const d = deps(); (d.deps.api as any).signed = async () => ({ ok: false, reason: "mined tx does not match" });
    const r = await runApproval(txView(), "5", d.deps);
    expect(r.ok).toBe(false); expect((r as { reason: string }).reason).toMatch(/does not match/);
  });
  it("grant with proposed schedule terms (V-033): 'pay automatically' travels with approve; unticked never reaches the orchestrator; never for other approvals", async () => {
    const seen: unknown[][] = [];
    const mk = (grantRes: Record<string, unknown> = { ok: true }) => { const d = deps(); (d.deps.api as any).approve = async (...a: unknown[]) => { seen.push(a); return { ok: true, approvalId: "0xab" }; }; (d.deps.api as any).grant = async () => grantRes; return d.deps; };
    const schedule = { amount: "2 USDC", everyDays: 1, firstAt: "2027-01-15T08:00:00.000Z", payments: 30, total: "60 USDC" };
    const scheduled = txView({ kind: "grant", mode: "B", confirm: { type: "none", hint: "" }, typedData: {}, agentGrant: { skill: "propose_permission", summary: "x" }, schedule } as any);
    const ok = await runApproval(scheduled, undefined, mk(), () => {}, { acceptSchedule: true });
    expect(ok).toMatchObject({ ok: true, detail: expect.stringMatching(/2 USDC will be paid automatically every 1 day\(s\) \(up to 30 payments\)/) });
    expect(await runApproval(scheduled, undefined, mk())).toMatchObject({ ok: false, reason: expect.stringMatching(/pay automatically/) });   // unticked: refused here
    const agentGrant = txView({ kind: "grant", mode: "B", confirm: { type: "none", hint: "" }, typedData: {}, agentGrant: { skill: "propose_permission", summary: "x" } } as any);
    await runApproval(agentGrant, undefined, mk(), () => {}, { acceptSchedule: true });          // ignored: no schedule terms
    await runApproval(txView(), "5", mk(), () => {}, { acceptSchedule: true });
    expect(seen).toEqual([["0xab", undefined, true], ["0xab", undefined], ["0xab", "5"]]);
    // the orchestrator could not set the schedule up: never reported as a success
    const bad = await runApproval(scheduled, undefined, mk({ ok: true, scheduleError: "no payment slot is left before the permission expires" }), () => {}, { acceptSchedule: true });
    expect(bad).toMatchObject({ ok: false, reason: expect.stringMatching(/NOT set up: no payment slot/) });
  });
  it("grant: posts the permissions context", async () => {
    const { deps: d, posted } = deps();
    const v = txView({ kind: "grant", mode: "B", confirm: { type: "none", hint: "" }, typedData: {} });
    expect((await runApproval(v, undefined, d)).ok).toBe(true);
    expect(posted[0]).toMatchObject({ approvalId: "0xab", permissionsContext: "0xctx" });
  });
});

describe("grant request normalisation", () => {
  it("converts the contract GrantRequest (signer/payee) to the SAK shape (to/redeemer/payee[])", () => {
    const sess = "0x00000000000000000000000000000000000000bb", payee = "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
    const [r] = normalizePermissionRequests({ chainId: 11155111, expiry: 9, signer: { type: "account", data: { address: sess } }, payee,
      permission: { type: "erc20-token-periodic", data: { tokenAddress: USDC, periodAmount: "10000000", periodDuration: 604800, startTime: 1, justification: "j" } } }) as any[];
    expect(r.signer).toBeUndefined();
    expect(r.to.toLowerCase()).toBe(sess); expect(r.redeemer.map((a: string) => a.toLowerCase())).toEqual([sess]);
    expect(r.payee.map((a: string) => a.toLowerCase())).toEqual([payee]);
    expect(r.permission.data.periodAmount).toBe(10_000_000n);
  });
  it("converts amount strings to bigint and wraps single objects", () => {
    const [r] = normalizePermissionRequests({ chainId: 11155111, to: "0x01", permission: { type: "erc20-token-periodic", data: { periodAmount: "5000000", periodDuration: 86400, tokenAddress: USDC } } }) as any[];
    expect(r.permission.data.periodAmount).toBe(5_000_000n);
    expect(r.permission.isAdjustmentAllowed).toBe(false);
    expect(normalizePermissionRequests({ requests: [{ permission: { data: {} } }] })).toHaveLength(1);
    expect(() => normalizePermissionRequests(null)).toThrow();
  });
});

describe("policy flow", () => {
  const pol = { tokens: [{ symbol: "USDC", address: USDC, decimals: 6 }], perTxCap: { [USDC.toLowerCase()]: "5000000" } } as never;
  it("cap helpers", () => {
    const t = { symbol: "USDC", address: USDC as `0x${string}`, decimals: 6 };
    expect(getCapHuman(pol, "perTxCap", t)).toBe("5");
    expect((setCapHuman(pol, "perTxCap", t, "7.5") as any).perTxCap[USDC.toLowerCase()]).toBe("7500000");
    expect(parseSelectors("0xA9059CBB, 0x095ea7b3")).toEqual(["0xa9059cbb", "0x095ea7b3"]);
    expect(() => parseSelectors("0x12")).toThrow();
  });
  it("narrowing posts directly; widening signs with owner", async () => {
    const sets: unknown[] = [];
    const api = (widening: boolean) => ({ policyMessage: async () => ({ message: "m", widening }), setPolicy: async (_p: unknown, s?: string) => { sets.push(s); return { ok: true }; } });
    const eth = { request: async (a: { method: string }) => (a.method === "eth_requestAccounts" ? ["0xAbC0000000000000000000000000000000000001"] : "0xsig") };
    expect((await submitPolicy(api(false), null, pol, "0xabc")).ok).toBe(true);
    expect((await submitPolicy(api(true), eth, pol, "0xabc0000000000000000000000000000000000001")).widened).toBe(true);
    expect(sets).toEqual([undefined, "0xsig"]);
    expect((await submitPolicy(api(true), eth, pol, "0xdef")).ok).toBe(false);
    expect((await submitPolicy(api(true), null, pol, "0xabc")).ok).toBe(false);
  });
});

describe("lookalike diff", () => {
  const A = "0x1a2B3c4D5e6F708192a3B4c5D6e7F8091a2b3C4d";
  it("segments the 40 digits into equal / differing runs and reports the first/last differing position", () => {
    const d = addressDiff(A, "0x" + A.slice(2, 8) + "f".repeat(28) + A.slice(-6))!;
    expect(d.first).toBe(6); expect(d.last).toBeLessThanOrEqual(33);
    expect(d.a.map((p) => p.text).join("")).toBe(A.slice(2)); expect(d.b.map((p) => p.text).join("")).toBe(A.slice(2, 8) + "f".repeat(28) + A.slice(-6));
    expect(d.a[0]).toEqual({ text: A.slice(2, 8), diff: false });
    expect(d.a[1]!.diff).toBe(true);
    expect(d.a.at(-1)!.diff).toBe(false);
    expect(addressDiff(A, A)!.differing).toBe(0);
    expect(addressDiff(A, "0x12")).toBeNull();
  });
  it("segmentOf validates the window", () => {
    expect(segmentOf(A, 0, 4)).toBe("1a2B");
    expect(segmentOf(A, 36, 4)).toBe(A.slice(-4));
    expect(segmentOf(A, 37, 4)).toBeNull(); expect(segmentOf(A, -1, 4)).toBeNull(); expect(segmentOf(A, 0, 0)).toBeNull(); expect(segmentOf("0x12", 0, 1)).toBeNull();
  });
});
