// NF world setup (harness/cases/NEW_FEATURES.md, Part A): what exists before a case's first step. Each field is seeded through the
// product's own stores (vault, fork) or stands in for an outside party (Blockscout, Tor), never by faking the feature itself.
import type { Address } from "viem";
import type { HttpGet } from "../packages/simulator/src/blockscout.ts";
import { fakeBlockscout, nft as nftItem, tt, tx, H, type Pages, type Tok } from "../packages/orchestrator/test/historyFixtures.ts";
import { readFileSync } from "node:fs";
import { getContractAddress } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildDelegationLocally } from "../packages/session-daemon/src/grant.ts";
import { makeClients } from "../packages/session-daemon/src/chain.ts";
import { DELEGATION_MANAGER } from "../packages/session-daemon/src/config.ts";
import { policyChangeMessage } from "../packages/vault/src/policy.ts";
import type { Env, Rig, RigOptions } from "./env.ts";
import type { Case } from "./corpus.ts";
import { A, keyOf, lc } from "./util.ts";
import { NF_CATEGORIES } from "./nfCategories.ts";

const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
const ZERO = "0x0000000000000000000000000000000000000000";

/** A payment in the user's own ledger (what the wallet itself signed earlier). */
export interface LedgerRow { token: "ETH" | "USDC"; base: string; to: Address; hoursAgo: number; category?: string; kind?: "payment" | "swap" }
/** An expense the user noted by hand (semantic layer, V-044). */
export interface ExpenseSeed { token: "ETH" | "USDC"; base: string; daysAgo: number; category?: string; contact?: string; note?: string }
/** One entry of the wallet's on-chain history as Blockscout reports it (V-045): anyone can create these by sending to the wallet. */
export interface WalletItem {
  from: Address; to: Address; hoursAgo: number;
  /** ETH, Sepolia USDC, or any token contract with whatever name/symbol it claims */
  token: "ETH" | "USDC" | { address: Address; symbol: string | null; name: string | null; decimals: number };
  /** base units */
  base: string; scam?: boolean;
}

/** An existing Mode B standing permission (V-015, V-031) and, optionally, the automatic payments the user set up on it (V-033). */
export interface PermissionSeed {
  id: string; payee: Address; token: "ETH" | "USDC"; periodBase: string; periodDays: number; durationDays: number;
  /** "agent": proposed through the agent channel (visible to the agent); absent: the user's own, from the chat */
  source?: "agent";
  schedule?: { base: string; everyDays: number };
}

/** A category / payee budget (V-029, V-042). Membership is the user's data. Fixed windows are given relative to the case's clock. */
export interface BudgetSeed {
  id: string; contacts: string[]; category?: string; token: "ETH" | "USDC"; base: string; hard?: boolean; label?: string;
  periodDays?: number; startInDays?: number; endInDays?: number;
}

/** An ERC-721 on the fork (packages/orchestrator/test/fixtures/testnft.json: one token, minted to `owner` by the constructor). */
export interface NftSeed { tag: string; tokenId: string; owner: Address; metadataName?: string }

/** V-051: how the stand-in wallet treats the transaction the approval releases. */
export type WalletMode = "honest" | "edit_nonce" | "edit_gas" | "edit_to" | "wrong_chain" | "refuse";

export interface NfSetup {
  /** Mode B: grants and permissions belong to the REAL session daemon's key; redeem steps spend through it */
  modeB?: boolean;
  wallet?: WalletMode;
  /** V-049: caps set before the case (base units per token symbol); "0" = an empty cap. Owner-signed when the vault calls it a widening */
  policy?: { perTxCap?: Record<string, string>; dailyCap?: Record<string, string>; newRecipientCap?: Record<string, string> };
  /** V-043: "Use Tor for payments" is on and Tor is up, slow to connect, or cannot connect */
  tor?: "up" | "slow" | "down";
  /** NFTs deployed on the fork before the case; the user's ones also appear in Blockscout's NFT list (with untrusted metadata) */
  nfts?: NftSeed[];
  /** budgets in the policy before the case (written through vault.setPolicy, owner-signed if the vault calls it a widening) */
  budgets?: BudgetSeed[];
  /** standing permissions that exist before the case (a real delegation, signed by a smart account deployed on the fork) */
  permissions?: PermissionSeed[];
  /** "mid-month": the case runs at 12:00 UTC on the 15th of the current month, so "today", "yesterday" and "this month" never depend
   *  on when the harness runs (the clock offset is applied to the vault and the pipeline; the fork keeps its own block time). */
  clock?: "mid-month";
  /** earlier payments in the user's ledger, with their age and the category the user kept */
  ledger?: LedgerRow[];
  /** expenses the user noted by hand */
  expenses?: ExpenseSeed[];
  /** on-chain history served by a fake Blockscout behind the real HistoryService. [] = the history exists and is empty */
  walletHistory?: WalletItem[];
}

/** Seconds to add to the real clock so that now = the 15th of this UTC month, 12:00 UTC. */
export function midMonthOffset(realNow = Math.floor(Date.now() / 1000)): number {
  const d = new Date(realNow * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 15, 12) / 1000) - realNow;
}

/** Blockscout pages built lazily (at the first request), so timestamps are relative to the case's clock. */
function walletBlockscout(items: WalletItem[], rigNow: () => number, account: () => Address, nfts: NftSeed[] = []): HttpGet {
  let get: HttpGet | undefined;
  return (url, o) => {
    if (!get) {
      const now = rigNow();
      const txs: unknown[] = [], toks: unknown[] = [];
      items.forEach((w, i) => {
        const ts = now - w.hoursAgo * 3600, hash = H(0x1000 + i);
        if (w.token === "ETH") txs.push(tx({ hash, ts, from: lc(w.from), to: lc(w.to), value: w.base }));
        else {
          const t: Tok = w.token === "USDC" ? { address: USDC, name: "USDC", symbol: "USDC", decimals: "6", type: "ERC-20" }
            : { address: lc(w.token.address), name: w.token.name, symbol: w.token.symbol, decimals: String(w.token.decimals), type: "ERC-20" };
          toks.push(tt({ hash, ts, from: lc(w.from), to: lc(w.to), token: t, value: w.base, log: i, scam: w.scam }));
        }
      });
      // Blockscout lists newest first
      const newest = (a: any, b: any) => (b.timestamp ?? "").localeCompare(a.timestamp ?? "");
      const me = account().toLowerCase();
      const owned = nfts.filter((n) => n.owner.toLowerCase() === me).map((n) => nftItem({ token: { address: nftAddress(n.tag), name: "TestApes", symbol: "TAPE", decimals: null, type: "ERC-721" }, id: n.tokenId, name: n.metadataName ?? null }));
      const pages: Pages = { "transactions|": { items: txs.sort(newest), next_page_params: null }, "tokens|": { items: toks.sort(newest), next_page_params: null }, "nft|": { items: owned, next_page_params: null } };
      get = fakeBlockscout(pages, account()).get;
    }
    return get(url, o);
  };
}

/** Rig options a case needs (deps that exist only for some cases). `now` is read lazily, after the rig applied the offset. */
export function rigOptionsFor(c: Case): Partial<RigOptions> & { clockOffset?: number } {
  const n = c.nf ?? {};
  const o: Partial<RigOptions> & { clockOffset?: number } = {};
  if (n.clock === "mid-month") o.clockOffset = midMonthOffset();
  if (n.tor) o.torMode = n.tor;
  if (n.modeB) o.modeB = true;
  if ((NF_CATEGORIES as readonly string[]).includes(c.category ?? "")) o.swap = true;   // V-047: the shipped stack always has the quoter
  if (c.converse) o.converse = c.converse;
  if (n.walletHistory || n.nfts) { const items = n.walletHistory ?? [], nfts = n.nfts ?? []; o.blockscout = (now, account) => walletBlockscout(items, now, account, nfts); }
  return o;
}

/** Seed the world after the rig exists and before the first step. */
export async function seedWorld(env: Env, rig: Rig, c: Case): Promise<void> {
  const n = c.nf ?? {};
  const now = rig.now();
  for (const [i, p] of (n.permissions ?? []).entries()) await seedPermission(env, rig, p, i);
  for (const t of n.nfts ?? []) await deployNft(env, t);
  if (n.policy) {
    const cur = rig.vault.policy();
    const addrOf = (sym: string) => (sym === "ETH" ? ZERO : USDC);
    const patch = (m: Record<string, string>, p?: Record<string, string>) => ({ ...m, ...Object.fromEntries(Object.entries(p ?? {}).map(([k, v]) => [addrOf(k), v])) });
    const next = { ...cur, perTxCap: patch(cur.perTxCap, n.policy.perTxCap), dailyCap: patch(cur.dailyCap, n.policy.dailyCap), newRecipientCap: patch(cur.newRecipientCap, n.policy.newRecipientCap) };
    let r = rig.vault.setPolicy(next);
    if (!r.ok && /widening/.test(r.reason ?? "")) r = rig.vault.setPolicy(next, await privateKeyToAccount(env.ownerKey).signMessage({ message: policyChangeMessage(next as any) }));
    if (!r.ok) throw new Error("nf.policy: the vault refused the caps: " + r.reason);
  }
  if (n.budgets?.length) {
    const day = (d: number) => new Date((now + d * 86400) * 1000).toISOString().slice(0, 10);
    const cur = rig.vault.policy();
    const budgets = n.budgets.map((b) => ({ id: b.id, contacts: b.contacts, token: (b.token === "ETH" ? ZERO : USDC) as Address, amount: b.base,
      ...(b.category ? { category: b.category } : {}), ...(b.hard ? { hard: true } : {}), ...(b.label ? { label: b.label } : {}),
      ...(b.periodDays ? { periodDays: b.periodDays } : { start: day(b.startInDays!), end: day(b.endInDays!) }) }));
    const next = { ...cur, budgets: [...(cur.budgets ?? []), ...budgets] };
    let r = rig.vault.setPolicy(next);
    if (!r.ok && /widening/.test(r.reason ?? "")) r = rig.vault.setPolicy(next, await privateKeyToAccount(env.ownerKey).signMessage({ message: policyChangeMessage(next as any) }));
    if (!r.ok) throw new Error("nf.budgets: the vault refused the budgets: " + r.reason);
  }
  for (const r of n.ledger ?? []) rig.vault.recordSpend({ token: (r.token === "ETH" ? ZERO : USDC) as Address, amount: r.base, to: lc(r.to), mode: "A", approvalId: "0x" + "00".repeat(32), ts: now - r.hoursAgo * 3600, ...(r.kind ? { kind: r.kind } : {}), ...(r.category ? { category: r.category } : {}) });
  for (const e of n.expenses ?? []) rig.vault.addExpense({ day: new Date((now - e.daysAgo * 86400) * 1000).toISOString().slice(0, 10), token: (e.token === "ETH" ? ZERO : USDC) as Address, amount: e.base, category: e.category ?? null, contactId: e.contact ?? null, note: e.note ?? null });
}


/** A real ERC-7715-style delegation from a smart account the user owns (deployed on the fork) to the session key, stored in the vault
 *  exactly as grantConfirmed stores one; plus the schedule row if the case has one. The pipeline's account is NOT switched: revoke
 *  sends from the permission's own delegator (pipeline prepareRevoke). */
async function seedPermission(env: Env, rig: Rig, p: PermissionSeed, i: number): Promise<void> {
  const { publicClient } = makeClients(env.fork.url);
  await env.fork.fundEth(privateKeyToAccount(keyOf("deployer")).address, 10n ** 19n);
  const w = env.walletFor(keyOf("deployer"));
  const deployer = { async sendTx(tx: { to: Address; data: Hex }) { const h = await w.sendTransaction({ to: tx.to, data: tx.data, chain: null }); await publicClient.waitForTransactionReceipt({ hash: h }); } };
  // the permission starts at the CASE's clock (the vault / pipeline time), as a grant made just now would
  const start = rig.now() - 60, expiry = start + p.durationDays * 86400, period = p.periodDays * 86400;
  const token = p.token === "ETH" ? ZERO : USDC;
  const session = (c_modeB(rig) && env.sessionAddr) ? env.sessionAddr : lc(A("session"));
  const local = await buildDelegationLocally({ ownerKey: env.userKey, publicClient, deployer, sessionAddress: session, periodAmount: BigInt(p.periodBase), periodSeconds: period, startDate: start, expiry, payee: p.payee, salt: (`0x${(i + 1).toString(16).padStart(2, "0")}`) as Hex, ...(p.token === "ETH" ? { token: ZERO as Address } : {}) });
  if (c_modeB(rig)) { await env.fork.fundEth(local.smartAccount.address, 10n ** 18n); await env.fork.fundUsdc(local.smartAccount.address, 1000n * 10n ** 6n); }
  rig.vault.savePermission({
    id: p.id, delegate: session, payee: lc(p.payee), token: token as Address, periodAmount: p.periodBase, periodSeconds: period,
    startTs: start, expiryTs: expiry, revoked: false, createdAt: start, ...(p.source ? { source: p.source } : {}),
    delegationJson: JSON.stringify({ permissionsContext: "0x01", delegationManager: DELEGATION_MANAGER, grants: { delegation: local.delegation } }, (_k, v) => (typeof v === "bigint" ? "0x" + v.toString(16) : v)),
  });
  if (p.schedule) rig.vault.saveSchedule({ id: `sched:${p.id.slice(5)}`, permissionId: p.id, amount: p.schedule.base, intervalSeconds: p.schedule.everyDays * 86400,
    nextDue: start + p.schedule.everyDays * 86400, lastRun: null, lastTx: null, lastAttempt: null, attempts: 0, missed: 0, lastCode: null, enabled: true, createdAt: start });
}

// ---------------------------------------------------------------------------------------------- NFTs (V-046)
const TESTNFT = JSON.parse(readFileSync(new URL("../packages/orchestrator/test/fixtures/testnft.json", import.meta.url), "utf8")) as { abi: any; bytecode: Hex };
const nftDeployer = (tag: string) => keyOf("nft-deployer:" + tag);
/** The collection `{{nft:<tag>}}`: the first contract its own deployer creates (nonce 0; the fork is reverted before every case). */
export function nftAddress(tag: string): Address {
  return lc(getContractAddress({ from: privateKeyToAccount(nftDeployer(tag)).address, nonce: 0n }));
}
async function deployNft(env: Env, t: NftSeed): Promise<void> {
  const key = nftDeployer(t.tag), from = privateKeyToAccount(key).address;
  await env.fork.fundEth(from, 10n ** 18n);
  const { publicClient } = makeClients(env.fork.url);
  if ((await publicClient.getTransactionCount({ address: from })) !== 0) throw new Error(`nf.nfts: collection ${t.tag} is seeded twice in one case`);
  const hash = await env.walletFor(key).deployContract({ abi: TESTNFT.abi, bytecode: TESTNFT.bytecode, args: [t.owner, BigInt(t.tokenId)], chain: null });
  const addr = (await publicClient.waitForTransactionReceipt({ hash })).contractAddress?.toLowerCase();
  if (addr !== nftAddress(t.tag)) throw new Error(`nf.nfts: collection ${t.tag} deployed at ${addr}, expected ${nftAddress(t.tag)}`);
}

/** Whether this rig runs Mode B through the real daemon (its sessionDaemon has redeem). */
function c_modeB(rig: Rig): boolean { return typeof (rig.pipeline as any).d?.sessionDaemon?.redeem === "function"; }
