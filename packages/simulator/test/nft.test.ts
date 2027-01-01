// V-046: ERC-721 logs in the SimDiff (4 topics) and the ownerOf-after read, without a fork (a stub JSON-RPC server).
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeLogs } from "../src/simulator.ts";
import { addressWord, attachOwnersAfter, ownerOfData } from "../src/nft.ts";

const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const A = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const COLL = "0x5fbdb2315678afecb367f032d93f642f64180aa3";
const ME = "0x00000000000000000000000000000000000000aa", BOB = "0x2222222222222222222222222222222222222222";
const t = (a: string) => "0x" + a.slice(2).padStart(64, "0");
const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");

describe("decodeLogs: ERC-721 logs", () => {
  it("a 4-topic Transfer is an NFT transfer, a 4-topic Approval an erc721 approval; ERC-20 logs unchanged", () => {
    const d = decodeLogs([
      { address: COLL, topics: [T, t(ME), t(BOB), id(42)], data: "0x" },
      { address: COLL, topics: [A, t(ME), t("0x0000000000000000000000000000000000000000"), id(42)], data: "0x" },
      { address: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", topics: [T, t(ME), t(BOB)], data: id(5) },
    ]);
    expect(d.nftTransfers).toEqual([{ token: COLL, from: ME, to: BOB, tokenId: "42" }]);
    expect(d.approvals).toEqual([{ token: COLL, owner: ME, spender: "0x0000000000000000000000000000000000000000", amount: "42", kind: "erc721" }]);
    expect(d.erc20Transfers).toEqual([{ token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", from: ME, to: BOB, amount: "5" }]);
    expect(d.unknownEvents).toEqual([]);
  });
  it("no NFT log -> no nftTransfers key at all (every other diff hashes exactly as before)", () => {
    const d = decodeLogs([{ address: COLL, topics: [T, t(ME), t(BOB)], data: id(5) }]);
    expect("nftTransfers" in d).toBe(false);
  });
  it("a malformed 4-topic log is still an unknown event", () => {
    const d = decodeLogs([{ address: COLL, topics: [T, t(ME), t(BOB), "0x12"], data: "0x" }]);
    expect(d.unknownEvents).toHaveLength(1); expect("nftTransfers" in d).toBe(false);
  });
});

describe("attachOwnersAfter: ownerOf read after the tx in the same simulated block", () => {
  let srv: Server; let url = ""; let seen: any[] = []; let answer: (calls: any[]) => any[] = () => [];
  beforeAll(async () => {
    srv = createServer((req, res) => {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
        const j = JSON.parse(b); seen.push(j);
        const calls = j.params[0].blockStateCalls[0].calls;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: [{ calls: answer(calls) }] }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  afterAll(() => srv.close());

  it("sends [tx, ownerOf(id)] and fills ownerAfter from the read", async () => {
    seen = []; answer = () => [{ status: "0x1" }, { status: "0x1", returnData: t(BOB) }];
    const moved = [{ token: COLL as any, from: ME as any, to: BOB as any, tokenId: "42" }];
    await attachOwnersAfter(url, { from: ME, to: COLL, data: "0x42842e0e" }, "0x10", moved);
    expect(seen[0].method).toBe("eth_simulateV1");
    const calls = seen[0].params[0].blockStateCalls[0].calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ to: COLL, data: ownerOfData("42") });
    expect(seen[0].params[1]).toBe("0x10");
    expect(moved[0]).toMatchObject({ ownerAfter: BOB });
  });
  it("a reverting read, a non-address answer or a reverting tx leaves ownerAfter out", async () => {
    for (const a of [() => [{ status: "0x1" }, { status: "0x0" }], () => [{ status: "0x1" }, { status: "0x1", returnData: "0x" + "f".repeat(64) }], () => [{ status: "0x0" }, { status: "0x1", returnData: t(BOB) }]]) {
      answer = a;
      const moved = [{ token: COLL as any, from: ME as any, to: BOB as any, tokenId: "42" }];
      await attachOwnersAfter(url, { from: ME, to: COLL, data: "0x" }, "0x10", moved);
      expect(moved[0]).not.toHaveProperty("ownerAfter");
    }
    expect(addressWord(t(BOB))).toBe(BOB);
  });
});
