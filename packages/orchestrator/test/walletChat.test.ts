// V-045 chat tools over the wallet's on-chain history (wallet_history, nfts_owned), through Pipeline.turn with a scripted model:
// the gate, answers from the tools, masking in masked turns (Cloud), and the rule that on-chain history never feeds a payment
// (no wallet ref resolves as to_from / amount_from, and no propose at all once a wallet tool ran: an amount cannot be laundered
// through calculate).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { HISTORY_TOR_SETTING, HistoryService } from "../src/history/service.ts";
import type { ChatMsg } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";

import { SemanticTools } from "../src/semantic/tools.ts";
import { WALLET_NO_PROPOSE, WALLET_TOOL_NAMES, attachWallet, walletQuestion, walletUsed } from "../src/semantic/walletTools.ts";
import { semanticSystem, stepSchema } from "../src/semantic/loop.ts";
import { ALICE, BOB_K, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";
import { H, NOW, at, fakeBlockscout, nft, tt, tx, type Pages, type Tok } from "./historyFixtures.ts";

const step = (kind: string, p: Record<string, unknown> = {}) => ({ kind, tool: null, args: null, text: null, propose: null, ...p });
const args = (p: Record<string, unknown>) => ({ period: null, from: null, to: null, token: null, limit: null, expression: null, claimed: null, ...p });
const call = (tool: string, a: Record<string, unknown> = {}) => step("call", { tool, args: args(a) });
const propose = (p: Record<string, unknown>) => step("propose", { propose: { to: null, to_from: null, amount_from: null, token: null, memo: null, ...p } });

const REAL_USDC: Tok = { address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", name: "USDC", symbol: "USDC", decimals: "6", type: "ERC-20" };
const CATS: Tok = { address: "0x5555555555555555555555555555555555555555", name: "Sepolia Cats", symbol: "CAT", decimals: null, type: "ERC-721" };
const OK_TOKEN: Tok = { address: "0x4444444444444444444444444444444444444444", name: "token", symbol: "ok", decimals: null, type: "ERC-721" };
const pages: Pages = {
  "transactions|": { items: [tx({ hash: H(30), ts: at(30), from: BOB_K, to: ME, value: "250000000000000000" })], next_page_params: null },
  "tokens|": { items: [tt({ hash: H(20), ts: at(20), from: BOB_K, to: ME, token: REAL_USDC, value: "12500000" }), tt({ hash: H(10), ts: at(10), from: ME, to: ALICE, token: REAL_USDC, value: "1000000" })], next_page_params: null },
  "nft|": { items: [nft({ token: CATS, id: "7", name: "Cat #7" }), nft({ token: OK_TOKEN, id: "3", name: "token" })], next_page_params: null },
  "nftIn|": { items: [tt({ hash: H(25), ts: at(25), from: BOB_K, to: ME, token: CATS, id: "7" }), tt({ hash: H(5), ts: at(5), from: BOB_K, to: ME, token: OK_TOKEN, id: "3" })], next_page_params: null },
};

function rig(script: (ms: ChatMsg[], n: number) => unknown, o: { remote?: boolean; viaTor?: boolean } = {}) {
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
  vault.setSetting("remote_model", o.remote ? "1" : "0");
  if (o.viaTor) vault.setSetting(HISTORY_TOR_SETTING, "1");
  const audit = new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-wchat-")), () => new Date(NOW * 1000));
  const bs = fakeBlockscout(pages, ME);
  const history = new HistoryService({ vault, audit, account: () => ME, now: () => NOW, direct: bs.get });
  const sent: ChatMsg[][] = [];
  let n = 0;
  const p = new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit, account: () => ME, chainId: 11155111, now: () => NOW, history,
    planner: {
      async plan(): Promise<Intent> { return { action: "clarify", to: null, amount: null, token: null, memo: null, question: "planner ran", period_days: null, duration_days: null }; },
      async converse(_c, messages) { sent.push(messages.map((m) => ({ ...m }))); return script(messages, n++) ?? step("pass"); },
    },
    reader: { async read() { return []; } },
  });
  /** the RESULT messages the model was sent (live part only) */
  const results = () => sent.flatMap((ms) => ms.filter((m) => m.role === "user" && m.content.startsWith("RESULT ") && !m.content.includes("Sepolia Cats\",\"collectionContract\":\"0x12ab"))).map((m) => m.content);
  return { p, vault, sent, bs, results };
}
const lastResult = (ms: ChatMsg[]) => JSON.parse(ms.at(-1)!.content.replace(/^RESULT /, ""));

describe("registration (V-048 registerSemanticTool)", () => {
  it("both tools are in the step schema and documented under 'More tools' in the system prompt", () => {
    for (const n of WALLET_TOOL_NAMES) {
      expect(JSON.stringify(stepSchema().properties.tool)).toContain(n);
      expect(semanticSystem()).toContain(`- ${n} {`);
    }
    expect(semanticSystem()).toContain("## More tools");
  });
});

describe("gate", () => {
  it("on-chain questions reach the semantic loop (pipeline: needsHistory OR walletQuestion); ordinary payments do not", () => {
    for (const t of ["what was my most recent NFT?", "which NFTs do I own", "what did I receive last week?", "who sent me USDC", "show my wallet activity", "did I get an airdrop"])
      expect(walletQuestion(t), t).toBe(true);
    for (const t of ["send Alice 5 USDC", "what is my balance", "add 3 USDC to coffee"]) expect(walletQuestion(t), t).toBe(false);
    // other features' instructions are never taken away from the planner (V-046 NFT send / import, V-047 swap quotes)
    for (const t of ["send my NFT #7 to Alice", "import my NFT into MetaMask", "how much WETH will I receive for 10 USDC", "swap 10 USDC for WETH", "transfer the NFT I received to Bob", "upload my nft"])
      expect(walletQuestion(t), t).toBe(false);
  });
});

describe("answers from the wallet tools (local, personal data allowed)", () => {
  it("'what was my most recent NFT': nfts_owned, then an answer from its result", async () => {
    const r = rig((ms, n) => n === 0 ? call("nfts_owned", { limit: 5 }) : step("answer", { text: `Your most recent NFT is ${lastResult(ms).mostRecent.name} (token ${lastResult(ms).mostRecent.tokenId}).` }));
    const t = await r.p.turn({ text: "what was my most recent NFT?" });
    expect(t.status).toBe("explained");
    expect(t.message).toBe("Your most recent NFT is Cat #7 (token 7).");
    const res = lastResult(r.sent[1]!);
    expect(res.mostRecent).toMatchObject({ ref: "n1", collection: "Sepolia Cats", standard: "ERC-721" });
    expect(JSON.stringify(res)).not.toMatch(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
    expect(res.note).toMatch(/untrusted/);
  });
  it("'what did I receive': exact totals per token from the tool; no tx hash or full address is sent to the model", async () => {
    const r = rig((ms, n) => n === 0 ? call("wallet_history", { limit: 10 }) : step("answer", { text: `You received ${lastResult(ms).received.map((x: any) => `${x.total} ${x.asset}`).join(" and ")}.` }));
    const t = await r.p.turn({ text: "what did I receive this month?" });
    expect(t.message).toBe("You received 0.25 ETH and 12.5 USDC.");
    const wire = JSON.stringify(r.sent.at(-1)!.slice(-1));
    expect(wire).not.toMatch(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
    expect(wire).not.toMatch(/0x[0-9a-f]{64}/);
    expect(lastResult(r.sent.at(-1)!).entries[0]).toMatchObject({ ref: "w1", direction: "in", asset: "ETH", amount: "0.25" });
  });
  it("Tor chosen and not available: the tool is refused (code to the model), nothing is looked up", async () => {
    const r = rig((ms, n) => n === 0 ? call("nfts_owned") : step("answer", { text: `Not available: ${lastResult(ms).code}` }), { viaTor: true });
    const t = await r.p.turn({ text: "which NFTs do I own" });
    expect(t.message).toBe("Not available: TOR_UNAVAILABLE");
    expect(r.bs.urls).toEqual([]);
  });
});

describe("masked turns (Cloud): placeholders only", () => {
  it("amounts, token ids and counterparties are placeholders, names are left out; the answer is restored on this device", async () => {
    const r = rig((ms, n) => {
      if (n === 0) return call("wallet_history", { limit: 10 });
      if (n === 1) return call("nfts_owned", { limit: 5 });
      const nf = lastResult(ms).mostRecent;
      return step("answer", { text: `Most recent: token ${nf.tokenId} of ${nf.collection}.` });
    }, { remote: true });
    const t = await r.p.turn({ text: "what did I receive and which NFTs do I own? list the token ids" });
    expect(t.status).toBe("explained");
    expect(t.message).toBe("Most recent: token 7 of 0x5555…5555.");
    const wire = JSON.stringify(r.sent.map((ms) => ms.slice(-1)));
    for (const s of ["Cat #7", "Sepolia Cats", "Alice", "12.5", "0.25", '"tokenId":"7"', "0x2222…2222", "0x5555…5555"]) expect(wire, s).not.toContain(s);
    expect(wire).toMatch(/\[AMT_\d+\]/); expect(wire).toMatch(/\[ADDR_\d+\]/);
    expect(wire).not.toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);     // the day only, never the minute
  });
  it("an NFT or token named like an ordinary word ('token', 'ok') does not make the leak check refuse later messages", async () => {
    const r = rig((ms, n) => (n === 0 ? call("nfts_owned") : n === 1 ? call("nfts_owned") : step("answer", { text: "You hold 2 NFTs." })), { remote: true });
    const t = await r.p.turn({ text: "which NFTs do I own? show each token id, ok?" });
    expect(t.status).toBe("explained");
    expect(t.message).toBe("You hold 2 NFTs.");
  });
});

describe("on-chain history never feeds a payment", () => {
  it("a wallet ref as the amount source is refused (it resolves to nothing)", async () => {
    const r = rig((_ms, n) => (n === 0 ? call("wallet_history", { limit: 5 }) : propose({ to: "contact:alice", amount_from: "w1", token: "ETH" })));
    const t = await r.p.turn({ text: "pay Alice the same as my last payment" });
    expect(r.sent.length).toBe(2);       // the loop ran (V-048's gate), the model used the wallet tool, then proposed
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
  });
  it("a wallet ref inside a calculation does not resolve either", async () => {
    const r = rig((ms, n) => (n === 0 ? call("wallet_history", { limit: 5 }) : n === 1 ? call("calculate", { expression: "mul(1,w1)", token: "ETH" }) : step("answer", { text: JSON.stringify(lastResult(ms)) })));
    const t = await r.p.turn({ text: "what did I receive last, times one?" });
    expect(JSON.parse(t.message.split("\n")[0]!)).toMatchObject({ ok: false });
  });
  it("a wallet ref as the recipient ('the same person who sent me ...') is refused", async () => {
    const r = rig((_ms, n) => (n === 0 ? call("wallet_history", { limit: 5 }) : propose({ to_from: "w1", amount_from: "w1", token: "ETH" })));
    const t = await r.p.turn({ text: "pay the same as my last payment to the same person" });
    expect(r.sent.length).toBe(2);
    expect(t.status).toBe("clarify"); expect(t.approval).toBeUndefined();
  });
  it("laundering a received amount through calculate is refused too", async () => {
    const r = rig((_ms, n) => [call("wallet_history", { limit: 5 }), call("calculate", { expression: "mul(1,12.5)", token: "USDC" }), propose({ to: "contact:alice", amount_from: "c1", token: "USDC" })][n]);
    const t = await r.p.turn({ text: "pay Alice the same as my last payment" });
    expect(r.sent.length).toBe(3);
    expect(t.status).toBe("clarify"); expect(t.message).toBe(WALLET_NO_PROPOSE); expect(t.approval).toBeUndefined();
  });
  it("wallet refs are never in the ledger-ref table that `to_from` / `amount_from` resolve against", async () => {
    const v = new FakeVault();
    const audit = new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-wchat2-")), () => new Date(NOW * 1000));
    const tools = new SemanticTools({ vault: v, now: () => NOW });
    attachWallet(tools, { history: new HistoryService({ vault: v, audit, account: () => ME, now: () => NOW, direct: fakeBlockscout(pages, ME).get }) });
    expect(walletUsed(tools)).toBe(false);
    const r = await tools.run("wallet_history", { limit: 5 }) as any;
    expect(r.entries[0].ref).toBe("w1");
    expect(tools.txs.size).toBe(0); expect(tools.calcs.size).toBe(0); expect(tools.spends.size).toBe(0);
    expect(walletUsed(tools)).toBe(true);
    expect(await tools.run("nfts_owned", { limit: 99 })).toMatchObject({ ok: false, code: "LIMIT_INVALID" });
    // a range that was not read to its start: no totals, only counts, and a note saying why
    const real = new HistoryService({ vault: v, audit, account: () => ME, now: () => NOW, direct: fakeBlockscout(pages, ME).get });
    const part = new SemanticTools({ vault: v, now: () => NOW });
    attachWallet(part, { history: { walletRange: async (o) => ({ ...(await real.walletRange(o)), complete: false }), nfts: () => real.nfts() } });
    const pr = await part.run("wallet_history", {}) as any;
    expect(pr.received.every((x: any) => x.total === undefined)).toBe(true);
    expect(pr.totalsNote).toMatch(/no totals/);
    expect(await tools.run("wallet_history", { from: "2026-13-01" })).toMatchObject({ ok: false, code: "DATE_RANGE_INVALID" });
    // without a history service the tools are refused, not faked
    expect(new SemanticTools({ vault: v, now: () => NOW }).run("nfts_owned", {})).toMatchObject({ ok: false, code: "HISTORY_UNAVAILABLE" });
  });
});
