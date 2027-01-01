// V-046 NFTs: grounding of the collection / token id / recipient in the user's words, the import check, and the send path through
// the pipeline with the REAL C++ kernel (when it is built) and fakes for the chain, simulator and vault.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, getAddress, type Hex } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelClient, type Address, type Intent, type SimDiff, type Tx } from "../../shared/src/index.ts";
import type { PlannerContext } from "../src/types.ts";
import { AuditLogger } from "../src/audit.ts";
import { TOR_SETTING, Pipeline } from "../src/pipeline.ts";
import { Redactor } from "../src/redactor.ts";
import { evaluateSlots } from "../src/slots.ts";
import { addressRoles, tokenIdCandidates } from "../src/nft/grounding.ts";
import { checkNftOwnership, cleanLabel } from "../src/nft/verify.ts";
import { nftConfirmError } from "../src/nft/confirm.ts";
import { requiredScope } from "../src/windowAuth.ts";
import { ALICE, BOB_K, ME, FakeChain, FakeSim, FakeVault } from "./fakes.ts";

const BIN = fileURLToPath(new URL("../../../kernel/build/policy-kernel", import.meta.url));
const COLL = "0x5fbdb2315678afecb367f032d93f642f64180aa3" as Address;
const COLL_CS = getAddress(COLL);
const OTHER_COLL = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512" as Address;
const TS = 1_800_000_000;
const I = (p: Partial<Intent>): Intent => ({ action: "nft_transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, collection: null, token_id: null, ...p });
const CONTACTS = [{ id: "contact:alice", name: "Alice", address: ALICE }, { id: "contact:bob-kumar", name: "Bob Kumar", address: BOB_K }];
const ctx = { contacts: CONTACTS, docFields: [], permissionIds: [], hasAttachment: false };
const slots = (intent: Intent, text: string, extra: Record<string, unknown> = {}) => evaluateSlots(intent, { userTexts: [text], ...extra }, ctx);

// ---------------------------------------------------------------------------------------------- a fake ERC-721 / ERC-1155 on the fake chain
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const addrWord = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
class NftChain extends FakeChain {
  owners = new Map<string, Address>([[`${COLL}:42`, ME], [`${COLL}:7`, ALICE]]);
  ifaces = new Map<string, string[]>([[COLL, ["0x80ac58cd"]], [OTHER_COLL, ["0xd9b67a26"]]]);
  balances1155 = new Map<string, bigint>([[`${OTHER_COLL}:5`, 3n]]);
  names = new Map<string, string>([[COLL, "Test‮ Apes\u0000 Club"], [OTHER_COLL, "Multi"]]);
  calls: string[] = [];
  async call(to: Address, data: Hex): Promise<Hex> {
    this.calls.push(data.slice(0, 10));
    const t = to.toLowerCase(), sel = data.slice(0, 10), arg = (i: number) => BigInt("0x" + data.slice(10 + 64 * i, 74 + 64 * i));
    if (sel === "0x01ffc9a7") return ("0x" + word((this.ifaces.get(t) ?? []).includes("0x" + data.slice(10, 18)) ? 1n : 0n)) as Hex;
    if (sel === "0x6352211e") { const o = this.owners.get(`${t}:${arg(0)}`); if (!o) throw new Error("execution reverted"); return addrWord(o) as Hex; }
    if (sel === "0x00fdd58e") return ("0x" + word("0x" + data.slice(34, 74) === ME ? (this.balances1155.get(`${t}:${arg(1)}`) ?? 0n) : 0n)) as Hex;
    if (sel === "0x06fdde03") return encodeAbiParameters([{ type: "string" }], [this.names.get(t) ?? ""]);
    if (sel === "0x95d89b41") return encodeAbiParameters([{ type: "string" }], ["TAPE"]);
    throw new Error("execution reverted");
  }
}

/** Simulates safeTransferFrom like the real simulator reports it (nftTransfers + ownerAfter); `tamper` edits the diff. */
class NftSim extends FakeSim {
  tamper?: (d: SimDiff) => void;
  async simulate(tx: Tx, from: Address): Promise<SimDiff> {
    if (!tx.data.startsWith("0x42842e0e")) return super.simulate(tx, from);
    this.sims++;
    const to = ("0x" + tx.data.slice(10 + 64 + 24, 10 + 128)) as Address;
    const id = BigInt("0x" + tx.data.slice(138, 202)).toString();
    const d: SimDiff = { blockNumber: String(this.head), reverted: false, ethTransfers: [], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [],
      nftTransfers: [{ token: tx.to.toLowerCase() as Address, from, to, tokenId: id, ownerAfter: to }] };
    this.tamper?.(d);
    return d;
  }
}

// ---------------------------------------------------------------------------------------------- grounding (slots.ts -> nft/grounding.ts)
describe("NFT grounding: collection, token id and recipient come from the user's words", () => {
  it("send my NFT <collection> #42 to Alice -> ok, the model's values kept", () => {
    const r = slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} #42 to Alice`);
    expect(r.kind).toBe("ok");
    expect(r.intent).toMatchObject({ action: "nft_transfer", to: "contact:alice", collection: COLL, token_id: "42", amount: null, token: null });
  });
  it("code fills the collection and token id from the words when the model left them out", () => {
    const r = slots(I({ to: "contact:alice" }), `transfer NFT ${COLL_CS} token 42 to Alice`);
    expect(r).toMatchObject({ kind: "ok", intent: { collection: COLL, token_id: "42" } });
  });
  it("a token id the user did not write is a question, not a silent change", () => {
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "43" }), `send my NFT ${COLL_CS} #42 to Alice`)).toMatchObject({ kind: "clarify", question: expect.stringMatching(/#42/) });
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} 42 to Alice`)).toMatchObject({ kind: "ok" });   // weak: the only number
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "9" }), `send my NFT ${COLL_CS} 42 to Alice`).kind).toBe("clarify");
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} to Alice`).kind).toBe("clarify");   // no number at all
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `send NFT ${COLL_CS} #42 or #43 to Alice`).kind).toBe("clarify");
  });
  it("a collection the user did not type is never used", () => {
    const r = slots(I({ to: "contact:alice", collection: OTHER_COLL, token_id: "42" }), `send my NFT #42 to Alice`);
    expect(r).toMatchObject({ kind: "clarify", question: expect.stringMatching(/collection's contract address/) });
  });
  it("two typed addresses: code decides which is the collection and which the recipient; a swapped proposal is a question", () => {
    const text = `send NFT ${COLL_CS} #42 to ${BOB_K}`;
    expect(addressRoles(text)).toEqual([{ address: COLL, role: "collection" }, { address: BOB_K, role: "recipient" }]);
    expect(slots(I({ to: BOB_K, collection: COLL, token_id: "42" }), text)).toMatchObject({ kind: "ok", intent: { to: BOB_K, collection: COLL } });
    expect(slots(I({ to: COLL, collection: BOB_K, token_id: "42" }), text).kind).toBe("clarify");
    // the model making the collection the recipient is dropped, the typed recipient used
    expect(slots(I({ to: COLL, collection: COLL, token_id: "42" }), text)).toMatchObject({ kind: "ok", intent: { to: BOB_K } });
  });
  it("recipient rules are the transfer's: not named -> asked; a contact the user did not name is not used", () => {
    expect(slots(I({ collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} #42`)).toMatchObject({ kind: "clarify", asked: "to" });
    expect(slots(I({ to: "contact:bob-kumar", collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} #42`)).toMatchObject({ kind: "clarify", asked: "to" });
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `send my NFT ${COLL_CS} #42 to Alice or Bob Kumar`)).toMatchObject({ kind: "clarify", asked: "to" });
  });
  it("the action must be asked for: negated, questioning or reported messages get a yes/no question", () => {
    for (const t of [`don't send my NFT ${COLL_CS} #42 to Alice`, `did my NFT ${COLL_CS} #42 reach Alice?`, `the email says send NFT ${COLL_CS} #42 to Alice`]) {
      const r = slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), t);
      expect(r, t).toMatchObject({ kind: "clarify", asked: "confirm_action", question: expect.stringMatching(/NFT #42/) });
    }
    expect(slots(I({ to: "contact:alice", collection: COLL, token_id: "42" }), `don't send my NFT ${COLL_CS} #42 to Alice`, { confirmedAction: true }).kind).toBe("ok");
  });
  it("import: the only typed address is the collection; the action must be an import", () => {
    expect(slots(I({ action: "nft_import", collection: COLL, token_id: "42" }), `import my NFT ${COLL_CS} #42`)).toMatchObject({ kind: "ok", intent: { action: "nft_import", collection: COLL, token_id: "42", to: null } });
    expect(slots(I({ action: "nft_import" }), `add ${COLL_CS} 42 to metamask`)).toMatchObject({ kind: "ok", intent: { collection: COLL, token_id: "42" } });
    expect(slots(I({ action: "nft_import", collection: COLL, token_id: "42" }), `what is ${COLL_CS} 42`)).toMatchObject({ kind: "clarify", asked: "confirm_action" });
  });
  it("token id candidates ignore address digits and decimals; '#', 'token', 'id' make a strong candidate", () => {
    expect(tokenIdCandidates(`send ${COLL_CS} #42 and 0.5 eth`)).toEqual({ strong: ["42"], weak: [] });
    expect(tokenIdCandidates(`nft id 7 in 3 days`)).toEqual({ strong: ["7"], weak: ["3"] });
    expect(tokenIdCandidates("#" + "9".repeat(79))).toEqual({ strong: [], weak: [] });   // > uint256
  });
});

// ---------------------------------------------------------------------------------------------- ownership check
describe("NFT ownership check (ERC-165, ownerOf / balanceOf), contract name cleaned and capped", () => {
  const chain = new NftChain();
  it("owned ERC-721 -> ok with a cleaned name; not owned / not existing / not an NFT -> refused", async () => {
    const r = await checkNftOwnership(chain, ME, COLL_CS, "42", false);
    expect(r).toMatchObject({ ok: true, standard: "ERC721", collection: COLL, tokenId: "42", name: "Test Apes Club", symbol: "TAPE" });
    expect(await checkNftOwnership(chain, ME, COLL, "7", false)).toMatchObject({ ok: false, code: "NFT_NOT_OWNED" });
    expect(await checkNftOwnership(chain, ME, COLL, "8", false)).toMatchObject({ ok: false, code: "NFT_NOT_OWNED" });
    expect(await checkNftOwnership(chain, ME, BOB_K, "42", true)).toMatchObject({ ok: false, code: "NFT_NOT_SUPPORTED" });
    expect(await checkNftOwnership(chain, ME, COLL, "042", false)).toMatchObject({ ok: false, code: "NFT_INVALID" });
    expect(await checkNftOwnership({}, ME, COLL, "42", false)).toMatchObject({ ok: false, code: "NFT_UNVERIFIED" });
    // a network failure is "not verified", never "not owned" / "not an NFT"
    const down = { call: async () => { throw new Error("HTTP request failed: fetch failed"); } };
    expect(await checkNftOwnership(down, ME, COLL, "42", true)).toMatchObject({ ok: false, code: "NFT_UNVERIFIED" });
    const flaky = new NftChain(); const orig = flaky.call.bind(flaky);
    flaky.call = async (to, data) => { if (data.startsWith("0x6352211e")) throw new Error("timeout"); return orig(to, data); };
    expect(await checkNftOwnership(flaky, ME, COLL, "42", false)).toMatchObject({ ok: false, code: "NFT_UNVERIFIED" });
    expect((await checkNftOwnership(chain, ME, COLL, "7", false) as { reason: string }).reason).not.toMatch(/0x/i);   // no address in the reason
  });
  it("ERC-1155 only when allowed (import), by balanceOf", async () => {
    expect(await checkNftOwnership(chain, ME, OTHER_COLL, "5", true)).toMatchObject({ ok: true, standard: "ERC1155", balance: "3" });
    expect(await checkNftOwnership(chain, ME, OTHER_COLL, "5", false)).toMatchObject({ ok: false, code: "NFT_NOT_SUPPORTED" });
    expect(await checkNftOwnership(chain, ME, OTHER_COLL, "6", true)).toMatchObject({ ok: false, code: "NFT_NOT_OWNED" });
  });
  it("cleanLabel strips control, bidi and invisible characters and caps the length", () => {
    expect(cleanLabel("A‮B​C\u0007")).toBe("ABC");
    expect(cleanLabel("x".repeat(100))).toBe("x".repeat(40) + "…");
    expect(cleanLabel("​ ")).toBeNull();
    expect(cleanLabel(5)).toBeNull();
  });
});

describe("masked turns restore the collection and token id on this device; the form route needs the chat token", () => {
  it("Redactor.restoreIntent", () => {
    const red = new Redactor([], `send my NFT ${COLL} #42 to ${BOB_K}`);
    const m = red.redact(`${COLL} 42`).split(" ");
    expect(m[0]).toMatch(/^\[ADDR_\d+\]$/);
    const back = red.restoreIntent(I({ to: m[0]!, collection: m[0]!, token_id: m[1]! }));
    expect(back.collection).toBe(COLL);
    expect(back.token_id).toBe("42");
  });
  it("POST /api/nft/import-check is a chat-window route", () => { expect(requiredScope("POST", "/api/nft/import-check")).toBe("chat"); });
});

// ---------------------------------------------------------------------------------------------- the send path with the real kernel
describe.skipIf(!existsSync(BIN))("NFT send and import through the pipeline (real kernel)", () => {
  let proc: ChildProcess; let dir = ""; let kernel: KernelClient;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "quayline-nft-")); const sock = join(dir, "k.sock");
    proc = spawn(BIN, ["--socket", sock], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    kernel = new KernelClient(sock);
  });
  afterAll(() => { proc?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

  interface Rig { p: Pipeline; vault: FakeVault; chain: NftChain; sim: NftSim; set(i: Intent): void; plan(f: (ctx: PlannerContext) => Intent): void }
  let r: Rig;
  const mk = (): Rig => {
    const vault = new FakeVault();
    vault.addContact({ id: "contact:alice", label: "Alice", address: ALICE });
    const chain = new NftChain(), sim = new NftSim();
    const home = mkdtempSync(join(dir, "h-"));
    let intent = I({});
    let planner: ((ctx: PlannerContext) => Intent) | null = null;
    const p = new Pipeline({
      kernel, simulator: sim, chain, vault, audit: new AuditLogger(home, () => new Date(TS * 1000)), account: () => ME, chainId: 11155111, now: () => TS,
      planner: { async plan(ctx) { return planner ? planner(ctx) : intent; } }, reader: { async read() { return []; } },
    });
    return { p, vault, chain, sim, set: (i) => { intent = i; }, plan: (f) => { planner = f; } };
  };
  beforeEach(() => { r = mk(); });
  const send = async (text: string, i: Intent) => { r.set(i); return r.p.turn({ text }); };
  const ALICE_SEND = () => send(`send my NFT ${COLL_CS} #42 to Alice`, I({ to: "contact:alice", collection: COLL, token_id: "42" }));

  it("saved contact: CONFIRM NFT_TRANSFER_CONFIRM, typed token id; the view shows the collection in full and the name as untrusted", async () => {
    const t = await ALICE_SEND();
    expect(t.status).toBe("pending_approval");
    const a = t.approval!;
    expect(a.verdict).toMatchObject({ kind: "CONFIRM", rule: "NFT_TRANSFER_CONFIRM" });
    expect(a.confirm.type).toBe("token_id");
    expect(a.tx).toMatchObject({ to: COLL, value: "0" });
    expect(a.tx!.data.startsWith("0x42842e0e")).toBe(true);
    expect(a.decoded).toMatchObject({ action: "nft_transfer", toLabel: "Alice", toProv: "ADDRESS_BOOK", contract: COLL });
    expect(a.decoded.amount).toBeUndefined();
    expect(a.nft).toMatchObject({ collection: COLL_CS, tokenId: "42", name: "Test Apes Club", nameNote: expect.stringMatching(/Anyone can deploy/) });
    expect(a.publicFootprint[0]).toMatch(/collection, the token id/);
    // approve: wrong token id refused, right one releases the tx
    expect((await r.p.approve(a.approvalId, "43")).ok).toBe(false);
    expect((await r.p.approve(a.approvalId, undefined)).ok).toBe(false);
    const ok = await r.p.approve(a.approvalId, "#42");
    expect(ok.ok).toBe(true); expect(ok.tx).toEqual(a.tx);
    // signed: the mined tx must equal the approved one; nothing goes into the token spend ledger
    const h = ("0x" + "cd".repeat(32)) as Hex;
    r.chain.txs.set(h, { from: ME, to: a.tx!.to, value: 0n, input: a.tx!.data });
    expect((await r.p.signed(a.approvalId, { txHash: h })).ok).toBe(true);
    expect(r.vault.ledger()).toHaveLength(0);
  });

  it("a typed new address: CONFIRM NEW_OR_UNTRUSTED_RECIPIENT, token id AND the last 4 characters", async () => {
    const t = await send(`send NFT ${COLL_CS} #42 to ${BOB_K}`, I({ to: BOB_K, collection: COLL, token_id: "42" }));
    const a = t.approval!;
    expect(a.verdict.rule).toBe("NEW_OR_UNTRUSTED_RECIPIENT");
    expect(a.confirm.type).toBe("token_id+last4");
    expect((await r.p.approve(a.approvalId, "2222", { typedAmount: "41" })).ok).toBe(false);
    expect((await r.p.approve(a.approvalId, "1111", { typedAmount: "42" })).ok).toBe(false);
    expect((await r.p.approve(a.approvalId, "2222", { typedAmount: "42" })).ok).toBe(true);
  });

  it("a look-alike of a saved contact: token id AND the differing window of the address", async () => {
    const look = (ALICE.slice(0, 5) + "9".repeat(33) + ALICE.slice(38)) as Address;
    const t = await send(`send NFT ${COLL_CS} #42 to ${look}`, I({ to: look, collection: COLL, token_id: "42" }));
    const a = t.approval!;
    expect(a.verdict.rule).toBe("LOOKALIKE");
    expect(a.confirm.type).toBe("token_id+segment");
    expect(a.decoded.similarTo?.label).toBe("Alice");
    const seg = getAddress(look).slice(2 + a.confirm.start!, 2 + a.confirm.start! + a.confirm.length!);
    expect(nftConfirmError(a, seg, "42")).toBeNull();
    expect(nftConfirmError(a, ALICE.slice(2 + a.confirm.start!, 2 + a.confirm.start! + a.confirm.length!), "42")).not.toBeNull();
  });

  it("refused before anything is built: not owned, not an ERC-721, a recipient the model made up", async () => {
    let t = await send(`send my NFT ${COLL_CS} #7 to Alice`, I({ to: "contact:alice", collection: COLL, token_id: "7" }));
    expect(t.status).toBe("denied"); expect(t.verdict?.rule).toBe("NFT_NOT_OWNED");
    t = await send(`send my NFT ${getAddress(OTHER_COLL)} #5 to Alice`, I({ to: "contact:alice", collection: OTHER_COLL, token_id: "5" }));
    expect(t.verdict?.rule).toBe("NFT_NOT_SUPPORTED");   // ERC-1155: import only
    expect(r.sim.sims).toBe(0);
    const ATT = "0x6666666666666666666666666666666666666666" as Address;
    t = await send(`send my NFT ${COLL_CS} #42 to ${BOB_K}`, I({ to: ATT, collection: COLL, token_id: "42" }));
    // the model swapped the address the user typed: the slot step keeps the user's own address (PR #39), so the attacker's
    // address never reaches the kernel or the approval window
    expect(JSON.stringify(t.approval ?? {}).toLowerCase()).not.toContain(ATT.toLowerCase());
    if (t.status === "pending_approval") { expect(t.approval!.decoded.toChecksum).toBe(getAddress(BOB_K)); expect(t.approval!.decoded.toProv).toBe("USER_TYPED"); }
    else expect(t.status).toBe("denied");
  });

  it("the simulated diff must show exactly this NFT moving to the recipient and nothing else", async () => {
    const cases: [string, (d: SimDiff) => void, string][] = [
      ["a USDC drain alongside", (d) => d.erc20Transfers.push({ token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238" as Address, from: ME, to: BOB_K, amount: "1" }), "SIM_DIFF_MISMATCH"],
      ["setApprovalForAll alongside", (d) => d.approvals.push({ token: COLL, owner: ME, spender: BOB_K, amount: "1", kind: "all" }), "FORBIDDEN_SIDE_EFFECT"],
      ["the NFT goes elsewhere", (d) => { d.nftTransfers![0]!.to = BOB_K; }, "SIM_DIFF_MISMATCH"],
      ["ownerOf after names someone else", (d) => { d.nftTransfers![0]!.ownerAfter = BOB_K; }, "SIM_DIFF_MISMATCH"],
      ["a second NFT moves", (d) => d.nftTransfers!.push({ ...d.nftTransfers![0]!, tokenId: "43" }), "SIM_DIFF_MISMATCH"],
      ["an unknown event", (d) => d.unknownEvents.push({ address: COLL, topic0: ("0x" + "1".repeat(64)) as Hex }), "FORBIDDEN_SIDE_EFFECT"],
      ["the transfer reverts", (d) => { d.reverted = true; d.nftTransfers = undefined; }, "SIM_REVERTED"],
    ];
    for (const [name, tamper, rule] of cases) {
      r = mk(); r.sim.tamper = tamper;
      const t = await ALICE_SEND();
      expect(t.status, name).toBe("denied");
      expect(t.verdict?.rule, name).toBe(rule);
    }
    // OpenZeppelin < v5 clears the token's approval on transfer: allowed
    r = mk(); r.sim.tamper = (d) => d.approvals.push({ token: COLL, owner: ME, spender: "0x0000000000000000000000000000000000000000" as Address, amount: "42", kind: "erc721" });
    expect((await ALICE_SEND()).status).toBe("pending_approval");
  });

  it("re-simulation at approve: a changed effect voids the approval", async () => {
    const a = (await ALICE_SEND()).approval!;
    r.sim.head++; r.sim.tamper = (d) => { d.nftTransfers![0]!.ownerAfter = BOB_K; };
    const res = await r.p.approve(a.approvalId, "42");
    expect(res).toMatchObject({ ok: false, reason: "state changed" });
  });

  it("agent channel: proposal only; a raw address is UNTRUSTED (token id + last 4); missing fields are refused", async () => {
    const t = await r.p.agentIntent({ intent: I({ to: getAddress(BOB_K), collection: COLL_CS, token_id: "42" }), skill: "propose_nft_transfer" });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toProv).toBe("UNTRUSTED");
    expect(t.approval!.confirm.type).toBe("token_id+last4");
    expect(t.approval!.warnings.join(" ")).toMatch(/connected agent/);
    const c = await r.p.agentIntent({ intent: I({ to: "contact:alice", collection: COLL_CS, token_id: "42" }), skill: "propose_nft_transfer" });
    expect(c.approval!.confirm.type).toBe("token_id");
    expect(c.approval!.confirm.hint).toMatch(/agent/);
    expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", collection: COLL_CS }) })).verdict?.rule).toBe("SLOT_TOKEN_ID");
    expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", token_id: "42" }) })).verdict?.rule).toBe("SLOT_COLLECTION");
    expect((await r.p.agentIntent({ intent: I({ to: "contact:alice", collection: COLL_CS, token_id: "42" }), percentOfBalance: "10" })).verdict?.rule).toBe("PERCENT_NOT_SUPPORTED");
    expect((await r.p.agentIntent({ intent: I({ action: "nft_import", collection: COLL_CS, token_id: "42" }) })).verdict?.rule).toBe("AGENT_ACTION_UNSUPPORTED");
  });

  it("masked turn: the model sees placeholders only; code restores the collection and token id on this device", async () => {
    r.vault.setSetting("personal_data_to_local_model", "0");
    let seen = "";
    r.plan((ctx) => {
      seen = ctx.userText;
      const addr = ctx.userText.match(/\[ADDR_\d+\]/)?.[0] ?? null, id = ctx.userText.match(/#\s?(\[AMT_\d+\])/)?.[1] ?? null;
      return I({ to: ctx.contacts[0]!.id, collection: addr, token_id: id });
    });
    const t = await r.p.turn({ text: `send my NFT ${COLL_CS} #42 to Alice` });
    expect(seen).toMatch(/\[ADDR_\d+\] #\s?\[AMT_\d+\]/); expect(seen).not.toMatch(/0x[0-9a-f]{40}/i); expect(seen).not.toMatch(/\b42\b/); expect(seen).not.toMatch(/Alice/);
    expect(t.status, t.message).toBe("pending_approval");
    expect(t.approval!.nft).toMatchObject({ collection: COLL_CS, tokenId: "42" });
    expect(t.approval!.decoded.toLabel).toBe("Alice");
  });

  it("Tor on but unavailable: the NFT send is refused, never sent directly", async () => {
    r.vault.setSetting(TOR_SETTING, "1");
    const t = await ALICE_SEND();
    expect(t.verdict?.rule).toBe("TOR_UNAVAILABLE");
    expect(r.sim.sims).toBe(0);
  });

  it("import: chat turn and the form both answer with a card built from the chain reads; nothing is stored or signed", async () => {
    r.set(I({ action: "nft_import", collection: COLL, token_id: "42" }));
    const t = await r.p.turn({ text: `import my NFT ${COLL_CS} #42` });
    expect(t.status).toBe("explained");
    expect(t.nftImport).toMatchObject({ standard: "ERC721", collection: COLL_CS, tokenId: "42", owner: getAddress(ME), chainId: 11155111, name: "Test Apes Club" });
    expect(t.verdict?.rule).toBe("NOTHING_SIGNED");
    expect(r.p.pendingApprovals()).toHaveLength(0);
    const f = await r.p.nftImport("x", I({ action: "nft_import", collection: OTHER_COLL, token_id: "5" }));
    expect(f.nftImport).toMatchObject({ standard: "ERC1155", balance: "3" });
    const no = await r.p.nftImport("x", I({ action: "nft_import", collection: COLL, token_id: "7" }));
    expect(no.status).toBe("denied"); expect(no.nftImport).toBeUndefined(); expect(no.verdict?.rule).toBe("NFT_NOT_OWNED");
  });
});
