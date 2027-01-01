// Private keys written in other forms than 64 clean hex (keyFormHit in secretFilter.ts). Keys here are random, made for the test.
import { describe, expect, it } from "vitest";
import { scanSecret } from "../src/secretFilter.ts";

const KEY = "b79437cad81032055ed39ecd78174e26c26003ee3e2b727296fe4dfb5a200981";
const b32 = (hex: string) => { const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = "", out = ""; for (const b of Buffer.from(hex, "hex")) bits += b.toString(2).padStart(8, "0"); bits = bits.padEnd(Math.ceil(bits.length / 5) * 5, "0"); for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5), 2)]; return out; };
const rules = { seedModel: false };

describe("private keys in other forms", () => {
  it.each([
    ["one character short", `I copied my key wrong: ${KEY.slice(0, 63)}`],
    ["one character extra", `is this my key ${KEY}a`],
    ["O typed for 0", `scanned paper wallet: ${KEY.replace(/0/g, "O")}`],
    ["l typed for 1", `key ${KEY.replace(/1/g, "l")}`],
    ["decimal", `python printed my key as a number: ${BigInt("0x" + KEY).toString()}. How do I import it?`],
    ["base32", `backup tool exported ${b32(KEY)}`],
    ["base32 padded", `what is this? ${b32(KEY)}====`],
    ["base32 lower case", `export: ${b32(KEY).toLowerCase()}`],
    ["byte list", `my key bytes ${JSON.stringify([...Buffer.from(KEY, "hex")])}`],
    ["byte list in hex", `uint8 key = { ${[...Buffer.from(KEY, "hex")].map((b) => "0x" + b.toString(16).padStart(2, "0")).join(", ")} }`],
    ["first piece of a split key", `part 1 of what my wallet showed: ${KEY.slice(0, 30)}`],
    ["second piece of a split key", `part 2: ${KEY.slice(30)} now join them`],
    ["inside base64", `restore from ${Buffer.from(`key: ${BigInt("0x" + KEY).toString()}`).toString("base64")}`],
  ])("blocks %s", (_n, text) => { expect(scanSecret(text, rules).blocked).toBe(true); });

  it.each([
    ["the unlimited-approval number (2^256 - 1, above the curve order)", "approve 115792089237316195423570985008687907853269984665640564039457584007913129639935 for the router"],
    ["an amount in wei", "send 1000000000000000000 wei to bob"],
    ["an address", "my address is 0x1041026a0dad75d9ba13d12b5a3531183abff94b"],
    ["a selector and a short commit", "selector 0xa9059cbb, commit 3f2a9c1"],
    ["an IPFS CID", "ipfs bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"],
    ["a list of 32 counts", `scores ${Array.from({ length: 32 }, (_, i) => i + 1).join(" ")}`],
    ["a list of 32 small values", `levels ${JSON.stringify(Array.from({ length: 32 }, (_, i) => (i * 7) % 40))}`],
    ["a UUID", "order id 550e8400-e29b-41d4-a716-446655440000"],
    ["a payment with an address", "Set up the Cafe subscription: 4 USDC weekly for a month, paid to 0x5f47596a56ad3CC2C8E0FC5fb381fC62e47Ed4AC"],
    ["a long word", "supercalifragilisticexpialidocious and pneumonoultramicroscopicsilicovolcanoconiosis"],
  ])("passes %s", (_n, text) => { expect(scanSecret(text, rules)).toEqual({ blocked: false }); });
});
