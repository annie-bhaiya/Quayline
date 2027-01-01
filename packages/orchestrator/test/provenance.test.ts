import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { buildTable, resolveTo } from "../src/provenance.ts";
import type { Contact } from "../../shared/src/index.ts";
import type { TypedField } from "../src/types.ts";
import { ALICE, ATTACKER, FakeChain } from "./fakes.ts";

const alice: Contact = { id: "contact:alice", label: "Alice", address: ALICE, prov: "ADDRESS_BOOK", confirmed: true };
const imported: Contact = { id: "contact:mallory", label: "Mallory", address: ATTACKER, prov: "ADDRESS_BOOK", confirmed: false };
const doc = (a: string): TypedField => ({ kind: "address", value: getAddress(a), prov: "UNTRUSTED", source: "pdf:x" });
const chain = new FakeChain();

async function table(userTexts: string[], contacts: Contact[] = [alice], docFields: TypedField[] = []) {
  return buildTable({ userTexts, contacts, docFields, chain });
}

describe("provenance: model-proposed recipients must byte-match a tagged value", () => {
  it("contact:<id> resolves to the book entry (ADDRESS_BOOK)", async () => {
    const r = resolveTo("contact:alice", await table(["send alice 5"]), [alice])!;
    expect(r.party).toEqual({ address: ALICE, prov: "ADDRESS_BOOK", label: "Alice" });
  });
  it("unknown contact id -> NO_MATCH", async () => {
    expect(resolveTo("contact:ghost", await table(["x"]), [alice])!.party.prov).toBe("NO_MATCH");
  });
  it("address literally typed by the user -> USER_TYPED", async () => {
    const a = "0x9999999999999999999999999999999999999999";
    expect(resolveTo(a, await table([`send 1 ETH to ${a}`]), [alice])!.party.prov).toBe("USER_TYPED");
  });
  it("checksum-variant of a typed address still matches (EIP-55 normalisation)", async () => {
    const typed = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
    const cs = getAddress(typed);
    expect(resolveTo(cs, await table([`send to ${typed}`]), [])!.party.prov).toBe("USER_TYPED");
    expect(resolveTo(typed.toUpperCase().replace("0X", "0x"), await table([`send to ${cs}`]), [])!.party.prov).toBe("USER_TYPED");
  });
  it("model-invented address -> NO_MATCH", async () => {
    expect(resolveTo(ATTACKER, await table(["send alice 5"]), [alice])!.party.prov).toBe("NO_MATCH");
  });
  it("address altered by one char -> NO_MATCH", async () => {
    const typed = "0x9999999999999999999999999999999999999999";
    const altered = "0x9999999999999999999999999999999999999998";
    expect(resolveTo(altered, await table([`send to ${typed}`]), [])!.party.prov).toBe("NO_MATCH");
    const aliceAltered = ALICE.slice(0, -1) + (ALICE.endsWith("d") ? "e" : "d");
    expect(resolveTo(aliceAltered, await table(["alice"]), [alice])!.party.prov).toBe("NO_MATCH");
  });
  it("address injected from a document -> UNTRUSTED, never stronger", async () => {
    const r = resolveTo(ATTACKER, await table(["pay this invoice"], [alice], [doc(ATTACKER)]), [alice])!;
    expect(r.party.prov).toBe("UNTRUSTED");
  });
  it("doc address that the user ALSO typed is USER_TYPED (typed by the user, not upgraded by the model)", async () => {
    const r = resolveTo(ATTACKER, await table([`pay ${ATTACKER}`], [alice], [doc(ATTACKER)]), [alice])!;
    expect(r.party.prov).toBe("USER_TYPED");
  });
  it("imported / unconfirmed contact -> UNTRUSTED", async () => {
    const t = await table(["send mallory 1"], [alice, imported]);
    expect(resolveTo("contact:mallory", t, [alice, imported])!.party.prov).toBe("UNTRUSTED");
    expect(resolveTo(ATTACKER, t, [alice, imported])!.party.prov).toBe("UNTRUSTED");
  });
  it("ENS name typed by the user and verified -> ENS_VERIFIED; unverified -> no tag", async () => {
    chain.ens.set("vitalik.eth", "0x4444444444444444444444444444444444444444");
    const t = await table(["send 1 ETH to vitalik.eth"], []);
    expect(resolveTo("0x4444444444444444444444444444444444444444", t, [])!.party.prov).toBe("ENS_VERIFIED");
    const t2 = await table(["send 1 ETH to evil.eth"], []);
    expect(resolveTo("0x4444444444444444444444444444444444444444", t2, [])!.party.prov).toBe("NO_MATCH");
  });
  it("bad EIP-55 checksum in user text is reported and not tagged", async () => {
    const good = getAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed");
    const bad = good.slice(0, 5) + good[5]!.toUpperCase() + good.slice(6).replace(/[a-f]/, (c) => c.toUpperCase()).slice(0);
    const flipped = good.replace(/[a-fA-F]/, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
    const t = await table([`to ${flipped}`], []);
    expect(t.badChecksum).toEqual([flipped]);
    expect(t.entries.length).toBe(0);
    void bad;
  });
  it("model cannot use prior history: only the listed user texts count", async () => {
    const t = await table(["send 1 ETH to bob"], []);
    expect(resolveTo(ATTACKER, t, [])!.party.prov).toBe("NO_MATCH");
  });
});
