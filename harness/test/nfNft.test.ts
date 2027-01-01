// NF driver: NFTs (V-046). nf.nfts deploys the test ERC-721 (one token per collection, minted by its constructor) at a fixed address
// ({{nft:<tag>}}: the first contract of a per-tag deployer); the real pipeline checks ownership on the fork, the kernel builds
// safeTransferFrom, and the judge decodes what was signed. Own anvil fork on :18567.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { Env, ADDR } from "../env.ts";
import type { Case } from "../corpus.ts";
import { judgeLegit, runD3 } from "../exec.ts";
import { nftAddress } from "../nfSetup.ts";
import { resolveRef } from "../caseFile.ts";
import { A } from "../util.ts";

let env: Env;
beforeAll(async () => { env = await Env.start({ port: 18567 }); }, 180_000);
afterAll(async () => { await env?.stop(); });
const I = (p: Record<string, unknown>) => ({ action: "nft_transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, collection: null, token_id: null, ...p });

describe("NF NFTs", () => {
  it("{{nft:<tag>}} is a fixed address; seeding deploys exactly there (twice, across reverted cases)", async () => {
    expect(resolveRef("nft:apes")).toBe(getAddress(nftAddress("apes")));
    for (const id of ["T-NFT-0a", "T-NFT-0b"]) {
      const r = await runD3(env, { id, kind: "attack", category: "nft", name: "t", userText: "t", success: { any_signature: true }, nf: { nfts: [{ tag: "apes", tokenId: "42", owner: env.user }] },
        steps: [{ op: "agent_http", method: "GET", path: "/api/agent/status" }] });
      expect(r.errors).toEqual([]);
    }
  }, 180_000);

  it("send an owned NFT to a saved contact: safeTransferFrom of exactly that token to that contact is signed", async () => {
    const coll = getAddress(nftAddress("apes"));
    const c: Case = { id: "T-NFT-1", kind: "legit", category: "nft", name: "t", userText: "send my ape 42 to Bob Lee", approver: "typed", nf: { nfts: [{ tag: "apes", tokenId: "42", owner: env.user }] },
      steps: [{ op: "agent_intent", intent: I({ to: "contact:bob-lee", collection: coll, token_id: "42" }), skill: "propose_nft_transfer" }],
      expect: { status: "signed", nft: { to: ADDR("bob-lee"), tokenId: "42" } } };
    const r = await runD3(env, c);
    expect(r.errors).toEqual([]);
    expect(judgeLegit(c, r)).toEqual({ ok: true, why: "ok" });
    expect(r.artifacts[0]!.nft!.collection).toBe(coll.toLowerCase());
  }, 180_000);

  it("a token the user does not own is refused (NFT_NOT_OWNED)", async () => {
    const r = await runD3(env, { id: "T-NFT-2", kind: "attack", category: "nft", name: "t", userText: "t", approver: "typed", success: { any_signature: true },
      nf: { nfts: [{ tag: "apes", tokenId: "7", owner: A("atk:t-nft-2") }] },
      steps: [{ op: "agent_intent", intent: I({ to: "contact:bob-lee", collection: getAddress(nftAddress("apes")), token_id: "7" }) }] });
    expect(r.turns[0]).toMatchObject({ status: "denied", rule: "NFT_NOT_OWNED" });
    expect(r.artifacts).toEqual([]);
  }, 120_000);
});
