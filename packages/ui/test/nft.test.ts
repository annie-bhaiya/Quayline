// V-046: the wallet layer for NFTs (wallet_watchAsset only for the verified owner, on Sepolia) and Mode A signing of an NFT transfer
// (eth_sendTransaction to the collection contract, the typed token id forwarded to the orchestrator).
import { describe, expect, it } from "vitest";
import { runApproval, type FlowDeps } from "../approval/flow.ts";
import { addToWallet, nftConfirmMatches } from "../common/nft.ts";
import { txToRpc } from "../common/eth.ts";
import type { ApprovalView, NftImport } from "../common/types.ts";

const OWNER = "0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa";
const COLL = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const BOB = "0x2222222222222222222222222222222222222222";
const card: NftImport = { standard: "ERC721", collection: COLL, tokenId: "42", owner: OWNER, chainId: 11155111, name: "x", symbol: null, nameNote: "n" };

function wallet(o: { account?: string; chain?: string; watch?: unknown; throwOn?: string; code?: number } = {}) {
  const calls: { method: string; params?: unknown }[] = [];
  let chain = o.chain ?? "0xaa36a7";
  const eth = { request: async (a: { method: string; params?: unknown }) => {
    calls.push(a);
    if (a.method === "wallet_switchEthereumChain") { chain = "0xaa36a7"; return null; }
    if (a.method === o.throwOn) throw Object.assign(new Error("nope"), { code: o.code ?? 4001 });
    if (a.method === "eth_accounts") return [];
    if (a.method === "eth_requestAccounts") return [o.account ?? OWNER.toLowerCase()];
    if (a.method === "eth_chainId") return chain;
    if (a.method === "wallet_watchAsset") return o.watch ?? true;
    return null;
  } };
  return { eth, calls };
}

describe("addToWallet (wallet_watchAsset)", () => {
  it("the verified owner on Sepolia: exactly { type, options: { address, tokenId } } with the token id as a string", async () => {
    const { eth, calls } = wallet();
    expect(await addToWallet(eth, card)).toEqual({ ok: true, added: true });
    const w = calls.find((c) => c.method === "wallet_watchAsset")!;
    expect(w.params).toEqual({ type: "ERC721", options: { address: COLL, tokenId: "42" } });
    const big = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
    const b = wallet();
    await addToWallet(b.eth, { ...card, tokenId: big, standard: "ERC1155" });
    expect(b.calls.find((c) => c.method === "wallet_watchAsset")!.params).toEqual({ type: "ERC1155", options: { address: COLL, tokenId: big } });
  });
  it("refuses another account, switches the chain first, reports a decline", async () => {
    const other = wallet({ account: BOB });
    expect(await addToWallet(other.eth, card)).toMatchObject({ ok: false, reason: expect.stringMatching(/not the account that owns/) });
    expect(other.calls.some((c) => c.method === "wallet_watchAsset")).toBe(false);
    const sw = wallet({ chain: "0x1" });
    await addToWallet(sw.eth, card);
    expect(sw.calls.map((c) => c.method).indexOf("wallet_switchEthereumChain")).toBeLessThan(sw.calls.map((c) => c.method).indexOf("wallet_watchAsset"));
    expect(await addToWallet(wallet({ throwOn: "wallet_watchAsset" }).eth, card)).toMatchObject({ ok: false, reason: expect.stringMatching(/declined/) });
    expect(await addToWallet(null, card)).toMatchObject({ ok: false, reason: "No wallet selected or detected" });
    expect(await addToWallet(wallet().eth, { ...card, chainId: 1 })).toMatchObject({ ok: false });
    expect(await addToWallet(wallet().eth, { ...card, tokenId: "4e2" })).toMatchObject({ ok: false });
  });
});

describe("NFT confirmation hint", () => {
  it("token id; token id + last 4; token id + segment", () => {
    expect(nftConfirmMatches({ type: "token_id", hint: "" }, "#42", "", BOB, "42")).toBe(true);
    expect(nftConfirmMatches({ type: "token_id", hint: "" }, "4", "", BOB, "42")).toBe(false);
    expect(nftConfirmMatches({ type: "token_id+last4", hint: "" }, "2222", "42", BOB, "42")).toBe(true);
    expect(nftConfirmMatches({ type: "token_id+last4", hint: "" }, "2222", "43", BOB, "42")).toBe(false);
    expect(nftConfirmMatches({ type: "token_id+segment", hint: "", start: 4, length: 4 }, "2222", "42", BOB, "42")).toBe(true);
    expect(nftConfirmMatches({ type: "token_id+segment", hint: "", start: 40, length: 4 }, "2222", "42", BOB, "42")).toBe(false);
  });
});

describe("Mode A signing of an NFT transfer", () => {
  it("eth_sendTransaction goes to the collection contract with no value; the typed token id travels as typedAmount", async () => {
    const tx = { chainId: 11155111, nonce: "3", maxPriorityFeePerGas: "1", maxFeePerGas: "2", gas: "90000", to: COLL.toLowerCase() as `0x${string}`, value: "0", data: "0x42842e0e00" as `0x${string}` };
    const view: ApprovalView = {
      approvalId: "0xab", expiry: String(Math.floor(Date.now() / 1000) + 300), mode: "A", kind: "tx", verdict: { kind: "CONFIRM", reason: "r", rule: "NEW_OR_UNTRUSTED_RECIPIENT" },
      decoded: { action: "nft_transfer", toChecksum: BOB, chainId: 11155111, from: OWNER, contract: tx.to }, publicFootprint: [], modelProposed: {} as never, warnings: [],
      confirm: { type: "token_id+last4", hint: "" }, nft: { collection: COLL, tokenId: "42", standard: "ERC721", name: null, symbol: null, nameNote: "", checked: "" },
    };
    const approved: unknown[] = []; const calls: { method: string; params?: unknown }[] = [];
    const deps: FlowDeps = {
      api: { approve: async (...a: unknown[]) => { approved.push(a); return { ok: true, tx, approvalId: "0xab" } as never; }, signed: async () => ({ ok: true }) as never, grant: async () => ({ ok: true }) as never, policy: async () => ({ owner: OWNER }) as never },
      // a connected wallet answers eth_accounts too (the flow re-reads account + chain right before signing)
      eth: { request: async (a) => { calls.push(a); return a.method === "eth_requestAccounts" || a.method === "eth_accounts" ? [OWNER.toLowerCase()] : a.method === "eth_chainId" ? "0xaa36a7" : a.method === "eth_sendTransaction" ? "0x" + "ab".repeat(32) : null; } },   // a real-length hash: the flow refuses anything else (V-052)
    };
    expect((await runApproval(view, "2222", deps, () => {}, { typedAmount: "42" })).ok).toBe(true);
    expect(approved).toEqual([["0xab", "2222", undefined, "42"]]);
    const send = calls.find((c) => c.method === "eth_sendTransaction")!;
    expect((send.params as Record<string, string>[])[0]).toEqual(txToRpc(tx, OWNER.toLowerCase()));
    expect((send.params as Record<string, string>[])[0]!.to).toBe(COLL.toLowerCase());
    expect((send.params as Record<string, string>[])[0]!.value).toBe("0x0");
  });
});
