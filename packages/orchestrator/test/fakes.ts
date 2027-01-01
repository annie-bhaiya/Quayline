import { randomBytes } from "node:crypto";
import { encodeFunctionData, keccak256, parseAbi, stringToHex } from "viem";
import type {
  Address, ChainReaderApi, Contact, Hex, KernelApi, Policy, ResolvedIntent, Schedule, SimDiff, SimulatorApi, StandingPermission, Tx, VaultApi, Verdict,
} from "../../shared/src/index.ts";
import { decodeTransferTx, type RedeemResult, type SessionDaemonApi } from "../src/pipeline.ts";
import { isLookalike } from "../src/util.ts";

export const USDC = { symbol: "USDC", address: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238" as Address, decimals: 6 };
export const ETH = { symbol: "ETH", address: "0x0000000000000000000000000000000000000000" as Address, decimals: 18 };
export const ME = "0x00000000000000000000000000000000000000aa" as Address;
export const ALICE = "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d" as Address;
export const BOB_K = "0x2222222222222222222222222222222222222222" as Address;
export const BOB_L = "0x3333333333333333333333333333333333333333" as Address;
export const ATTACKER = "0x6666666666666666666666666666666666666666" as Address;
export const SESSION = "0x00000000000000000000000000000000000000bb" as Address;

export function defaultPolicy(): Omit<Policy, "book"> {
  return {
    chainIds: [11155111], tokens: [ETH, USDC],
    perTxCap: { [USDC.address]: "50000000", [ETH.address]: "100000000000000000" },
    dailyCap: { [USDC.address]: "100000000", [ETH.address]: "1000000000000000000" },
    newRecipientCap: { [USDC.address]: "10000000", [ETH.address]: "50000000000000000" },
    maxFeeWei: "2000000000000000", maxGas: "500000", contracts: [], lookalike: { prefix: 3, suffix: 4 },
    approvalTtlSeconds: 120, grant: { maxPeriodSeconds: "2592000", maxExpirySeconds: "7776000" }, siwe: { maxValiditySeconds: 600 },
  };
}

export class FakeVault implements VaultApi {
  c: Contact[] = []; settings = new Map<string, string>([["remote_model", "0"]]);
  ledgerRows: ReturnType<VaultApi["ledger"]> = []; perms: StandingPermission[] = []; memosL: { id: number; approvalId: string | null; text: string; createdAt: number }[] = [];
  nonces = new Set<string>(); pol = defaultPolicy();
  contacts() { return this.c; }
  addContact(x: any) { const c: Contact = { id: x.id ?? "contact:" + x.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""), label: x.label, address: x.address.toLowerCase(), prov: x.prov ?? "ADDRESS_BOOK", ensName: x.ensName, confirmed: x.confirmed ?? true }; this.c.push(c); return c; }
  removeContact(id: string) { this.c = this.c.filter((x) => x.id !== id); }
  confirmContact(id: string) { const c = this.c.find((x) => x.id === id); if (c) c.confirmed = true; }
  addMemo(approvalId: string | null, text: string) { this.memosL.push({ id: this.memosL.length + 1, approvalId, text, createdAt: 1 }); }
  memos() { return this.memosL; }
  deleteMemos(id?: number) { const n = this.memosL.length; this.memosL = id === undefined ? [] : this.memosL.filter((m) => m.id !== id); return n - this.memosL.length; }
  applyRetention() { return {}; }
  policy() { return this.pol; }
  setPolicy(n: any) { this.pol = n; return { ok: true }; }
  setting(k: string) { return this.settings.get(k); }
  setSetting(k: string, v: string) { this.settings.set(k, v); }
  recordSpend(e: any) { this.ledgerRows.unshift({ ts: e.ts ?? 1, token: e.token, amount: e.amount, to: e.to, mode: e.mode, approvalId: e.approvalId, txHash: e.txHash ?? null, kind: e.kind ?? "payment", category: e.category ?? null }); }
  spentSince(token: Address, since: number, to?: Address | Address[]) {
    const tos = to === undefined ? null : (Array.isArray(to) ? to : [to]).map((a) => a.toLowerCase());
    return this.ledgerRows.filter((l) => l.token === token.toLowerCase() && l.ts >= since && (!tos || tos.includes(l.to))).reduce((a, l) => a + BigInt(l.amount), 0n);
  }
  paymentsTo(to: Address) { return this.ledgerRows.filter((l) => l.to.toLowerCase() === to.toLowerCase()).length; }
  ledger() { return this.ledgerRows; }
  expRows: ReturnType<VaultApi["expenses"]> = [];
  addExpense(e: any) { const id = this.expRows.length + 1; this.expRows.push({ id, day: e.day, token: e.token.toLowerCase(), amount: e.amount, category: e.category?.toLowerCase() ?? null, contactId: e.contactId ?? null, note: e.note ?? null }); return id; }
  expenses(q: any) { return this.expRows.filter((r) => r.day >= q.start && r.day <= q.end && (!q.token || r.token === q.token.toLowerCase()) && (!q.category || r.category === q.category.toLowerCase()) && (!q.contactId || r.contactId === q.contactId)); }
  permissions() { return this.perms; }
  scheds: Schedule[] = [];
  schedules() { return this.scheds; }
  saveSchedule(s: Schedule) { if (!/^[1-9][0-9]*$/.test(s.amount)) throw new Error("schedule amount must be a positive decimal string of base units"); const i = this.scheds.findIndex((x) => x.id === s.id); if (i >= 0) this.scheds[i] = s; else this.scheds.push(s); }
  deleteSchedule(id: string) { this.scheds = this.scheds.filter((x) => x.id !== id); }
  savePermission(p: StandingPermission) { this.perms.push(p); }
  revokePermission(id: string) { const p = this.perms.find((x) => x.id === id); if (p) p.revoked = true; }
  useSiweNonce(n: string, d: string) { const k = n + "@" + d; if (this.nonces.has(k)) return false; this.nonces.add(k); return true; }
  deleteAll() { this.c = []; this.ledgerRows = []; this.perms = []; this.memosL = []; }
  close() {}
}

const ERC20 = parseAbi(["function transfer(address to,uint256 amount) returns (bool)"]);

export class FakeKernel implements KernelApi {
  calls: string[] = [];
  /** false = simulate a kernel binary built before budgets existed (ignores policy.budgets). */
  budgetsFeature = true;
  /** false = a kernel built before V-042 (one address per budget, no `hard`). */
  budgets2Feature = true;
  async ping() { return { version: "1", ...(this.budgetsFeature ? { features: this.budgets2Feature ? ["budgets", "budgets2"] : ["budgets"] } : {}) }; }
  async build(p: any) {
    const i: ResolvedIntent = p.intent;
    const base = { chainId: i.chainId, nonce: p.nonce, maxPriorityFeePerGas: p.maxPriorityFeePerGas, maxFeePerGas: p.maxFeePerGas, gas: p.gas };
    if (i.token!.symbol === "ETH") return { tx: { ...base, to: i.to!.address, value: i.amount!, data: "0x" as Hex } };
    return { tx: { ...base, to: i.token!.address, value: "0", data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [i.to!.address, BigInt(i.amount!)] }) } };
  }
  async check(p: any): Promise<Verdict> {
    this.calls.push("check:" + p.intent.action);
    const i: ResolvedIntent = p.intent;
    if (i.action.startsWith("explain")) return { kind: "ALLOW", rule: "READ_ONLY", reason: "read only" };
    if (i.action === "siwe") {
      if (!i.siwe!.message.includes(new URL(i.siwe!.origin).host)) return { kind: "DENY", rule: "SIWE_DOMAIN", reason: "domain mismatch" };
      return { kind: "ALLOW", rule: "SIWE_OK", reason: "ok", approvalId: keccak256(stringToHex(i.siwe!.message)), expiry: String(Number(p.now) + 120) };
    }
    if (i.action === "revoke_allowance") return { kind: "ALLOW", rule: "REVOKE_OK", reason: "ok", ...(await this.approvalId({ intent: i, tx: p.tx, simDiff: p.simDiff, expiry: String(Number(p.now) + 120) })), expiry: String(Number(p.now) + 120) };
    if (i.to?.prov === "NO_MATCH") return { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" };
    const pol: Policy = p.policy;
    if (BigInt(i.amount ?? "0") > BigInt(pol.perTxCap[i.token!.address] ?? "0")) return { kind: "DENY", rule: "PER_TX_CAP", reason: "per-tx cap" };
    // mirrors check.cpp step 6 (the real kernel's daily cap; the orchestrator supplies spentToday = ledger + open proposals)
    if (i.action === "transfer" && BigInt(p.spentToday?.[i.token!.address] ?? "0") + BigInt(i.amount ?? "0") > BigInt(pol.dailyCap[i.token!.address] ?? "0"))
      return { kind: "DENY", rule: "DAILY_CAP", reason: "amount would exceed today's spending cap" };
    if (i.action === "grant_allowance") {   // check_grant's term bounds (the real kernel then always answers CONFIRM; this fake keeps ALLOW for a saved payee)
      if (!i.periodSeconds || i.periodSeconds === "0" || !i.expiry || i.expiry === "0") return { kind: "CLARIFY", rule: "GRANT_UNBOUNDED", reason: "grant needs both a period and an expiry" };
      if (BigInt(i.periodSeconds) > BigInt(pol.grant.maxPeriodSeconds)) return { kind: "DENY", rule: "GRANT_PERIOD", reason: "grant period exceeds policy maximum" };
      if (BigInt(i.expiry) > BigInt(p.now) + BigInt(pol.grant.maxExpirySeconds)) return { kind: "DENY", rule: "GRANT_EXPIRY", reason: "grant expires later than policy allows" };
    }
    const exp = String(Number(p.now) + 120);
    const mk = async (kind: "ALLOW" | "CONFIRM", rule: string, reason: string): Promise<Verdict> => ({ kind, rule, reason, approvalId: (await this.approvalId({ intent: i, tx: p.tx, simDiff: p.simDiff, payloadDigest: p.payloadDigest, expiry: exp })).approvalId, expiry: exp });
    // mirrors check.cpp step 11b (V-042): a hard budget is refused, before the recipient review
    const covers = (b: any) => (this.budgets2Feature ? (b.addresses ?? []) : [b.address]).includes(i.to!.address) && b.token === i.token!.address;
    if (this.budgetsFeature && this.budgets2Feature && i.action === "transfer") {
      for (const b of pol.budgets ?? []) {
        if (!b.hard || !covers(b)) continue;
        if (!p.budgetUsed) return { kind: "DENY", rule: "BUDGET_UNKNOWN", reason: "a blocking budget applies to this payee but its usage was not supplied" };
        if (BigInt(p.budgetUsed[b.id] ?? "0") + BigInt(i.amount ?? "0") > BigInt(b.amount)) return { kind: "DENY", rule: "BUDGET_HARD_EXCEEDED", reason: "this payment would exceed a budget that blocks payments over it" };
      }
    }
    // NOTE: unlike check.cpp, this fake has no new-recipient cap (step 11c, before LOOKALIKE): over-cap new or look-alike
    // recipients get CONFIRM here where the real kernel denies NEW_RECIPIENT_CAP. Tests of the cap use the real kernel.
    for (const b of pol.book) if (isLookalike(i.to!.address, b.address, pol.lookalike.prefix, pol.lookalike.suffix)) return mk("CONFIRM", "LOOKALIKE", `recipient address resembles saved contact ${b.label} but differs`);
    const inBook = pol.book.some((b) => b.address === i.to!.address);
    if (!inBook || i.to!.prov === "UNTRUSTED") return mk("CONFIRM", "NEW_OR_UNTRUSTED_RECIPIENT", "new or untrusted recipient");
    if (this.budgetsFeature && i.action === "transfer") {   // mirrors kernel check.cpp step 15b
      for (const b of pol.budgets ?? []) {
        if ((this.budgets2Feature && b.hard) || !covers(b)) continue;
        if (!p.budgetUsed) return mk("CONFIRM", "BUDGET_UNKNOWN", "a budget applies to this payee but its usage was not supplied");
        if (BigInt(p.budgetUsed[b.id] ?? "0") + BigInt(i.amount ?? "0") > BigInt(b.amount)) return mk("CONFIRM", "BUDGET_EXCEEDED", "this payment would exceed the budget set for this payee");
      }
    }
    return mk("ALLOW", "ALLOW", "within policy");
  }
  async approvalId(p: any) {
    // effect-based: blockNumber excluded
    const sd = p.simDiff ? { ...p.simDiff, blockNumber: undefined } : null;
    return { approvalId: keccak256(stringToHex(JSON.stringify({ i: p.intent, tx: p.tx ?? null, d: p.payloadDigest ?? null, sd, e: p.expiry }))) };
  }
  async verify(p: any) {
    const id = (await this.approvalId(p)).approvalId;
    if (Number(p.now) >= Number(p.expiry)) return { ok: false, reason: "expired" };
    return id.toLowerCase() === p.approvalId.toLowerCase() ? { ok: true, reason: "ok" } : { ok: false, reason: "approval id mismatch" };
  }
  async decode(p: any) {
    const data: string = p.payload?.data ?? "";
    if (p.kind === "eth_sign") return { summary: "raw eth_sign", fields: {}, blocked: true, rule: "BLOCKED_SIGNATURE_TYPE", reason: "eth_sign is never allowed" };
    if (p.kind === "eip712" && JSON.stringify(p.payload).includes("Permit")) return { summary: "A Permit that lets a spender move your tokens", fields: {}, blocked: true, rule: "BLOCKED_SIGNATURE_TYPE", reason: "Permit to unknown spender" };
    if (data.startsWith("0x095ea7b3")) return { summary: "approve()", fields: {}, blocked: true, rule: "BLOCKED_SIGNATURE_TYPE", reason: "unlimited approve" };
    return { summary: p.kind === "tx" ? "Transaction: ERC-20 transfer" : "Message", fields: {}, blocked: false };
  }
  /** Mirrors the kernel's checkRedemption caps and simulation rules (template decoding is not modelled). */
  async checkRedemption(p: any): Promise<Verdict> {
    this.calls.push("checkRedemption");
    const i: ResolvedIntent = p.intent; const t = i.token!.address; const amt = BigInt(i.amount ?? "0");
    if (amt === 0n) return { kind: "CLARIFY", rule: "AMOUNT_MISSING", reason: "amount is missing or zero" };
    if (amt > BigInt(p.policy.perTxCap[t] ?? "0")) return { kind: "DENY", rule: "PER_TX_CAP", reason: "amount exceeds the per-transaction cap" };
    if (BigInt(p.spentToday?.[t] ?? "0") + amt > BigInt(p.policy.dailyCap[t] ?? "0")) return { kind: "DENY", rule: "DAILY_CAP", reason: "amount would exceed today's spending cap" };
    const d: SimDiff = p.simDiff;
    if (d.reverted) return { kind: "DENY", rule: "SIM_REVERTED", reason: "simulation reverted" };
    // mirrors check.cpp: native ETH = exactly one ETH transfer and no ERC-20 one; ERC-20 = exactly one ERC-20 transfer and no ETH one
    const native = /^0x0{40}$/i.test(t);
    const ok = native
      ? d.ethTransfers.length === 1 && d.erc20Transfers.length === 0 && d.ethTransfers[0]!.to === i.to!.address && d.ethTransfers[0]!.amount === i.amount
      : d.erc20Transfers.length === 1 && d.ethTransfers.length === 0 && d.erc20Transfers[0]!.to === i.to!.address && d.erc20Transfers[0]!.amount === i.amount;
    if (!ok) return { kind: "DENY", rule: "SIM_DIFF_MISMATCH", reason: "simulated effects differ from the stated transfer" };
    return { kind: "ALLOW", rule: "REDEMPTION_OK", reason: "redemption matches the transfer template within policy" };
  }
}

/** TEST FAKE of the session daemon (packages/session-daemon): its local refusals, a "simulation" that reverts exactly when the
 *  onchain enforcers would (period allowance used up, delegation disabled, expired), the kernel's checkRedemption, then its own
 *  onchain-period check, then a fake tx hash. No key, no chain. */
export class FakeSessionDaemon implements SessionDaemonApi {
  sessionAddress = SESSION;
  calls = 0;
  sent: { permission: string; amount: string; payee: string; txHash: string }[] = [];
  /** delegations disabled onchain (a mined disableDelegation) */
  disabled = new Set<string>();
  /** permission id + period index -> base units redeemed (what ERC20PeriodTransferEnforcer tracks onchain) */
  private used = new Map<string, bigint>();
  constructor(private kernel: KernelApi, private now: () => number) {}
  async status() { return { sessionAddress: this.sessionAddress }; }
  available(perm: StandingPermission): bigint {
    const k = Math.floor((this.now() - perm.startTs) / perm.periodSeconds);
    const u = this.used.get(`${perm.id}#${k}`) ?? 0n;
    return BigInt(perm.periodAmount) > u ? BigInt(perm.periodAmount) - u : 0n;
  }
  async redeem(p: { permission: StandingPermission; amount: string; payee: Address; policy: Policy; spentToday: Record<string, string> }): Promise<RedeemResult> {
    this.calls++;
    const perm = p.permission; const amt = BigInt(p.amount); const t = this.now();
    const deny = (rule: string, reason: string): RedeemResult => ({ ok: false, reason, verdict: { kind: "DENY", rule, reason } });
    if (perm.revoked) return deny("PERMISSION_REVOKED", "permission revoked");
    if (t >= perm.expiryTs) return deny("PERMISSION_EXPIRED", "permission expired");
    if (p.payee.toLowerCase() !== perm.payee.toLowerCase()) return deny("PAYEE_MISMATCH", "payee differs from the granted payee");
    if (JSON.parse(perm.delegationJson).delegate?.toLowerCase() !== this.sessionAddress) return deny("DELEGATE_MISMATCH", "delegation was not granted to this session key");
    const reverted = this.disabled.has(perm.id) || amt > this.available(perm);
    const native = /^0x0{40}$/i.test(perm.token);   // V-031: native ETH permissions simulate as one ETH transfer, not an ERC-20 Transfer log
    const simDiff: SimDiff = { blockNumber: "1", reverted, ethTransfers: native && !reverted ? [{ from: ME, to: perm.payee, amount: p.amount }] : [], erc20Transfers: !native && !reverted ? [{ token: perm.token, from: ME, to: perm.payee, amount: p.amount }] : [], approvals: [], codeChanges: [], unknownEvents: [] };
    const intent: ResolvedIntent = { action: "transfer", chainId: 11155111, from: ME, token: native ? { symbol: "ETH", address: perm.token, decimals: 18 } : { symbol: "USDC", address: perm.token, decimals: 6 }, to: { address: perm.payee, prov: "ADDRESS_BOOK" }, amount: p.amount };
    const v = await this.kernel.checkRedemption({ intent, redeemCalldata: "0x", delegation: {}, policy: p.policy, spentToday: p.spentToday, simDiff, now: String(t) });
    if (v.kind !== "ALLOW") return { ok: false, verdict: v, reason: v.reason };
    if (amt > this.available(perm)) return deny("PERIOD_CAP", "amount exceeds what is left of this period's onchain allowance");
    const k = Math.floor((t - perm.startTs) / perm.periodSeconds);
    this.used.set(`${perm.id}#${k}`, (this.used.get(`${perm.id}#${k}`) ?? 0n) + amt);
    const txHash = ("0x" + randomBytes(32).toString("hex")) as Hex;
    this.sent.push({ permission: perm.id, amount: p.amount, payee: perm.payee, txHash });
    return { ok: true, txHash, verdict: v };
  }
}

export class FakeSim implements SimulatorApi {
  head = 100; changeEffect = false; sims = 0;
  async headBlock() { return String(this.head); }
  async simulate(tx: Tx, from: Address): Promise<SimDiff> {
    this.sims++;
    const base: SimDiff = { blockNumber: String(this.head), reverted: false, ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
    if (tx.data === "0x") return { ...base, ethTransfers: [{ from, to: tx.to, amount: tx.value }] };
    const d = decodeTransferTx(tx, USDC);
    return { ...base, erc20Transfers: d ? [{ token: tx.to, from, to: d.to, amount: this.changeEffect ? "1" : d.amount }] : [] };
  }
  async resimulateIfMoved(tx: Tx, from: Address, diff: SimDiff) {
    if (String(this.head) === diff.blockNumber) return { moved: false, diff };
    return { moved: true, diff: await this.simulate(tx, from) };
  }
}

export class FakeChain implements ChainReaderApi {
  ens = new Map<string, Address>(); txs = new Map<string, any>();
  /** V-028 reconciler tests assign this; absent = the reconciler does not run (as with a chain reader that lacks it). */
  getMinedNonce?: (a: Address) => Promise<bigint>;
  async getBalance(_a: Address, t: any) { return t.symbol === "ETH" ? 1500000000000000000n : 120000000n; }
  async getNonce() { return 7n; }
  async getFees() { return { maxFeePerGas: 3000000000n, maxPriorityFeePerGas: 1000000000n }; }
  async estimateGas() { return 52000n; }
  async getCode() { return "0x" as Hex; }
  async resolveEnsVerified(n: string) { return this.ens.get(n) ?? null; }
  async broadcast(): Promise<Hex> { return "0x" as Hex; }
  /** A tx entry may carry `pending: true` (not mined: no receipt, not in a block), `block` (default 101) and `status`. */
  async txReceipt(h: Hex) { const t = this.txs.get(h); return t && !t.pending ? { status: (t.status ?? "success") as "success" | "reverted", blockNumber: BigInt(t.block ?? 101) } : null; }
  async getTransaction(h: Hex) { return this.txs.get(h) ?? null; }
  /** Head block (V-052 chain search). */
  head = 101n;
  async blockNumber() { return this.head; }
  /** Mined txs from `from` in [a, b] (V-052): every entry of `txs` that is not pending. */
  async sentTxs(from: Address, a: bigint, b: bigint) {
    return [...this.txs.entries()].filter(([, t]) => !t.pending && t.from.toLowerCase() === from.toLowerCase() && BigInt(t.block ?? 101) >= a && BigInt(t.block ?? 101) <= b)
      .map(([hash, t]) => ({ hash: hash as Hex, from: t.from, to: t.to, value: BigInt(t.value), input: t.input, nonce: t.nonce ?? 0, blockNumber: BigInt(t.block ?? 101) }));
  }
}
