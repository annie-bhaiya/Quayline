// V-046: the two NFT flows, run by the Pipeline through a small host object (pipeline.ts nftHost) so this file holds the logic and
// pipeline.ts only the hooks.
//  - nft_transfer: steps 4-8 of a payment with an NFT in place of an amount. Ownership checked on chain (ERC-165 + ownerOf ==
//    account), kernel template (safeTransferFrom on the collection), simulation (the diff carries the ERC-721 Transfer log and
//    ownerOf after the tx), kernel check (never ALLOW), approval view with the collection in full, the untrusted contract name
//    labelled as such, the recipient with its provenance and a typed token id. Steps 9-10 (approve, re-simulate, verify, MetaMask,
//    /signed) are the unchanged Mode A path.
//  - nft_import: an ownership check and a card. Nothing is signed; only the user's click in the chat window calls wallet_watchAsset.
import { formatEther, getAddress } from "viem";
import type { Address, ChainReaderApi, Contact, Hex, Intent, KernelApi, Policy, ResolvedIntent, SimDiff, Tx, Verdict } from "../../../shared/src/index.ts";
import type { AuditLogger } from "../audit.ts";
import type { ProvenanceTable, ResolveResult } from "../provenance.ts";
import type { ApprovalView, NftApprovalView, NftImportView, TurnResponse } from "../types.ts";
import { nftConfirm } from "./confirm.ts";
import { canonicalTokenId, checkNftOwnership, type NftCheck } from "./verify.ts";

export const NAME_NOTE = "Name and symbol are what the contract says about itself. Anyone can deploy a contract with any name: check the collection address, not the name.";
const NFT_GAS_FALLBACK = 150_000n;

type Describe<T> = (r: T) => { summary?: string; detail?: unknown; status?: "start" | "done" | "info" | "warn" | "deny" | "error" };
export interface NftHost {
  kernel: KernelApi; chain: ChainReaderApi; audit: AuditLogger;
  chainId: number; account: Address; remote: boolean; agent: boolean; skill?: string;
  /** audit fields for the channel (source / skill) */
  viaAudit: Record<string, unknown>;
  now(): number;
  stage<T>(name: string, fn: () => Promise<T> | T, describe?: Describe<T>): Promise<T>;
  check(p: Parameters<KernelApi["check"]>[0]): Promise<Verdict>;
  simulate(tx: Tx, from: Address): Promise<SimDiff>;
  fees(): Promise<{ nonce: bigint; maxFee: bigint; tip: bigint }>;
  spentToday(policy: Policy): Record<string, string>;
  resolveRecipient(to: string | null, table: ProvenanceTable, contacts: Contact[], policy: Policy): ResolveResult | { error: string };
  ensureApprovalId(v: Verdict, p: { intent: ResolvedIntent; tx: Tx; simDiff: SimDiff }): Promise<{ approvalId: Hex; expiry: string }>;
  recipientConfirm(v: Verdict, to: string, policy: Policy): { confirm: ApprovalView["confirm"]; similarTo?: ApprovalView["decoded"]["similarTo"] };
  footprint(): string[];
  emit(v: Verdict): void;
  deny(v: Verdict, emit?: boolean): TurnResponse;
  resp(status: TurnResponse["status"], message: string, extra?: Partial<TurnResponse>): TurnResponse;
  store(r: { view: ApprovalView; resolved: ResolvedIntent; tx: Tx; simDiff: SimDiff; expiry: string; memo?: string }): void;
}

const ownerDesc: Describe<NftCheck> = (o) => (o.ok
  ? { summary: `on chain: ${o.standard} (ERC-165), token #${o.tokenId} owned by your account` }
  : { status: "deny", summary: `${o.code}: ${o.reason}` });

/** Fixed template from the kernel, gas estimated on chain (fallback NFT_GAS_FALLBACK), capped by policy.maxGas. */
async function buildNftTx(h: NftHost, resolved: ResolvedIntent, policy: Policy): Promise<Tx> {
  const { nonce, maxFee, tip } = await h.fees();
  const base = { nonce: nonce.toString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString() };
  const first = await h.kernel.build({ intent: resolved, ...base, gas: NFT_GAS_FALLBACK.toString() });
  let gas: bigint;
  try { gas = (await h.chain.estimateGas(first.tx, resolved.from)) * 12n / 10n; } catch { gas = NFT_GAS_FALLBACK; }
  const max = BigInt(policy.maxGas);
  if (gas > max) gas = max;
  if (gas < 21000n) gas = 21000n;
  return (await h.kernel.build({ intent: resolved, ...base, gas: gas.toString() })).tx;
}

/** The calldata is exactly safeTransferFrom(account, to, tokenId) on the collection, value 0 (checked again here, after the kernel). */
export function isNftTemplate(tx: Tx, from: string, to: string, collection: string, tokenId: string): boolean {
  const w = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
  const data = "0x42842e0e" + w(from) + w(to) + BigInt(tokenId).toString(16).padStart(64, "0");
  return tx.to.toLowerCase() === collection.toLowerCase() && BigInt(tx.value) === 0n && tx.data.toLowerCase() === data;
}

export async function nftTransferSteps(h: NftHost, intent: Intent, table: ProvenanceTable, contacts: Contact[], policy: Policy): Promise<TurnResponse> {
  const deny = (rule: string, reason: string) => h.deny({ kind: "DENY", rule, reason });
  const tokenId = canonicalTokenId(intent.token_id ?? "");
  if (typeof intent.collection !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(intent.collection) || tokenId === null) return deny("NFT_INVALID", "an NFT transfer needs the collection address and a whole-number token id");
  const collection = intent.collection.toLowerCase() as Address;
  const rr = h.resolveRecipient(intent.to, table, contacts, policy);
  if ("error" in rr) return h.resp("error", rr.error);
  const party = rr.party;
  const resolvedBase: ResolvedIntent = { action: "nft_transfer", chainId: h.chainId, from: h.account, to: party, nft: { collection, tokenId, standard: "erc721" } };
  const now = String(h.now());
  if (party.prov === "NO_MATCH") {
    // step 4 failure: the kernel denies a recipient the model introduced
    let v: Verdict;
    try { v = await h.check({ intent: resolvedBase, policy, spentToday: h.spentToday(policy), now }); } catch { v = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" }; }
    if (v.kind !== "DENY") v = { kind: "DENY", rule: "ADDRESS_NOT_PROVENANCED", reason: "model introduced an address" };
    return h.deny(v);
  }
  // ---- on chain, before anything is built: an ERC-721 collection (ERC-165) and the token is the user's (ownerOf)
  const own = await h.stage("nft_owner", () => checkNftOwnership(h.chain, h.account, collection, tokenId, false), ownerDesc);
  if (!own.ok) return deny(own.code, own.reason);
  const resolved: ResolvedIntent = { ...resolvedBase, nft: { ...resolvedBase.nft!, ...(own.name ? { label: own.name } : {}) } };
  // ---- steps 5-7
  const tx = await h.stage("build", () => buildNftTx(h, resolved, policy), (t) => ({ summary: `kernel template: safeTransferFrom on ${t.to.slice(0, 10)}…, value ${t.value}, nonce ${t.nonce}, gas ${t.gas}`, detail: t }));
  const simDiff = await h.stage("simulate", () => h.simulate(tx, h.account), (d) => ({ status: d.reverted ? "deny" : "done",
    summary: `fork block ${d.blockNumber}: ${d.reverted ? "REVERTED" : `${d.nftTransfers?.length ?? 0} NFT transfer(s), ${d.ethTransfers.length + d.erc20Transfers.length} token/ETH movement(s), ${d.approvals.length} approval(s)`}`, detail: d }));
  const verdict = await h.stage("check", () => h.check({ intent: resolved, policy, spentToday: h.spentToday(policy), tx, simDiff, now }),
    (v) => ({ status: v.kind === "DENY" ? "deny" : v.kind === "ALLOW" ? "done" : "warn", summary: `${v.kind} [${v.rule}] ${v.reason}`, detail: v }));
  h.emit(verdict);
  if (verdict.kind === "DENY") return h.deny(verdict, false);
  if (verdict.kind === "CLARIFY") return h.resp("clarify", verdict.reason, { question: verdict.reason, verdict });
  // ---- step 8: the view is drawn from the decoded tx. Decoded WITHOUT the policy: an NFT collection is not in policy.contracts
  // (any collection the user owns may be sent); the gate is the kernel's fixed template, checked above and again here.
  const dec = await h.kernel.decode({ kind: "tx", payload: tx });
  if (dec.blocked || !isNftTemplate(tx, h.account, party.address, collection, tokenId)) return deny(dec.rule ?? "TEMPLATE_MISMATCH", dec.reason ?? "built transaction does not match the NFT intent");
  const { approvalId, expiry } = await h.ensureApprovalId(verdict, { intent: resolved, tx, simDiff });
  const rc = h.recipientConfirm(verdict.kind === "CONFIRM" ? verdict : { ...verdict, kind: "CONFIRM" }, party.address, policy);
  const confirm = nftConfirm(rc.confirm, tokenId, h.agent ? "A connected agent proposed this NFT transfer; you did not type it" : undefined);
  const collectionCs = getAddress(collection);
  const nftView: NftApprovalView = {
    collection: collectionCs, tokenId, standard: "ERC721", name: own.name, symbol: own.symbol, nameNote: NAME_NOTE,
    checked: "Before this was prepared: the contract says it is an ERC-721 collection (ERC-165) and ownerOf says your account owns this token. In the simulation the token moved to the recipient and ownerOf then named the recipient.",
  };
  const warnings: string[] = [verdict.reason,
    "An NFT transfer cannot be undone, and this wallet cannot tell what the NFT is worth: no spending limit applies to it, so you confirm it by typing its token id."];
  if (h.agent) warnings.push(`Proposed by a connected agent (MCP tool ${h.skill ?? "agent"}), not typed by you in this app. The agent chose the NFT and the recipient; check both.`);
  if (party.prov === "UNTRUSTED") warnings.push(h.agent ? "The recipient address was supplied by the agent, not taken from your saved contacts. Check the full address."
    : "The recipient came from an untrusted source (attachment or unconfirmed contact). Check the full address.");
  const view: ApprovalView = {
    approvalId, expiry, mode: "A", kind: "tx", verdict: { ...verdict, approvalId, expiry },
    decoded: {
      action: "nft_transfer", from: h.account, toChecksum: getAddress(party.address), ...(party.label ? { toLabel: party.label } : {}), toProv: party.prov as ApprovalView["decoded"]["toProv"],
      ...(rc.similarTo ? { similarTo: rc.similarTo } : {}),
      feeMaxEth: formatEther(BigInt(tx.gas) * BigInt(tx.maxFeePerGas)), chainId: tx.chainId, nonce: tx.nonce, contract: tx.to, data: tx.data, value: tx.value, descriptor: dec.summary,
    },
    publicFootprint: h.footprint(), modelProposed: intent, warnings, confirm, tx, nft: nftView,
  };
  h.store({ view, resolved, tx, simDiff, expiry, ...(intent.memo ? { memo: intent.memo } : {}) });
  h.audit.write({
    task: "T2", approval_id: approvalId, model_proposed: intent, verdict: { kind: verdict.kind, rule: verdict.rule, reason: verdict.reason },
    disclosed: { public_chain: [], rpc: ["ownerOf / supportsInterface reads", "nonce/fee reads", "simulation"], model: [h.agent ? "agent (MCP): approval id, verdict kind, expiry" : h.remote ? "placeholders only" : "local only"], logs: ["hashes, verdict"] },
    ...h.viaAudit,
  });
  const who = party.label ?? `${getAddress(party.address).slice(0, 6)}…${party.address.slice(-4)}`;
  return h.resp("pending_approval", `Ready for your approval: send NFT #${tokenId} of ${collectionCs.slice(0, 6)}…${collectionCs.slice(-4)} to ${who}. Open the approval window to review; you will type the token id there.`, { approval: view, verdict: view.verdict });
}

/** The import check (chat turn "import my NFT 0x… #42", or the chat window's form through POST /api/nft/import-check). */
export async function nftImportSteps(h: Pick<NftHost, "chain" | "account" | "chainId" | "audit" | "stage" | "resp" | "remote">, intent: Intent): Promise<TurnResponse> {
  const own = await h.stage("nft_owner", () => checkNftOwnership(h.chain, h.account, intent.collection ?? "", intent.token_id ?? "", true), ownerDesc);
  if (!own.ok) {
    const v: Verdict = { kind: "DENY", rule: own.code, reason: own.reason };
    h.audit.write({ task: "T1", model_proposed: intent, verdict: { kind: v.kind, rule: v.rule, reason: v.reason }, disclosed: { public_chain: [], rpc: ["supportsInterface / ownerOf reads"], model: [h.remote ? "placeholders only" : "local only"], logs: ["verdict"] } });
    return h.resp("denied", `Not shown in your wallet: ${own.reason}.`, { verdict: v });
  }
  const v: Verdict = { kind: "ALLOW", rule: "NOTHING_SIGNED", reason: "ownership checked on chain; adding it to MetaMask signs nothing" };
  h.audit.write({ task: "T1", model_proposed: intent, verdict: { kind: v.kind, rule: v.rule, reason: v.reason }, disclosed: { public_chain: [], rpc: ["supportsInterface / ownerOf reads"], model: [h.remote ? "placeholders only" : "local only"], logs: ["verdict"] } });
  const view: NftImportView = {
    standard: own.standard, collection: getAddress(own.collection), tokenId: own.tokenId, owner: getAddress(own.owner), chainId: h.chainId,
    name: own.name, symbol: own.symbol, nameNote: NAME_NOTE, ...(own.balance ? { balance: own.balance } : {}),
  };
  const what = own.standard === "ERC721" ? `You own token #${own.tokenId}` : `You hold ${own.balance} of token #${own.tokenId}`;
  return h.resp("explained", `${what} of ${view.collection} (${own.standard}, checked on chain). Press "Add to MetaMask" to show it in your wallet; MetaMask asks you to confirm. Nothing is signed or sent.`, { verdict: v, nftImport: view });
}
