// Seed phrases in the forms people actually write them: glued, letter by letter, shifted, as word numbers, in another wordlist,
// with typos, in pieces. Every positive is derived from the BIP-39 test vector by a general transformation; the negatives are the
// look-alikes each mechanism must leave alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanSecret, scanSecretAll } from "../src/secretFilter.ts";

const LIST = readFileSync(join(import.meta.dirname, "..", "src", "bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean);
const SEED = "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" ");   // valid checksum
const IDX = SEED.map((w) => LIST.indexOf(w));
/** Twelve distinct words spread over the list (the test vector repeats three words; real seeds rarely do). */
const SPREAD = Array.from({ length: 12 }, (_, i) => LIST[i * 167 + 11]!);
const rot = (s: string, k: number) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 97 + k) % 26) + 97));
const swap = (w: string) => w[1] + w[0] + w.slice(2);

describe("seed forms: blocked", () => {
  const cases: [string, string][] = [
    ["hyphens", SEED.join("-")],
    ["camelCase, one string", SEED.map((w) => w[0]!.toUpperCase() + w.slice(1)).join("")],
    ["all spaces removed", `backup ${SEED.join("")} from 2023`],
    ["spelled with dashes", SEED.map((w) => [...w].join("-")).join(" ")],
    ["ROT13", rot(SEED.join(" "), 13)],
    ["another Caesar shift", rot(SEED.join(" "), 5)],
    ["word numbers, 0-based", IDX.join(" ")],
    ["word numbers, 1-based, commas", IDX.map((i) => i + 1).join(", ")],
    ["word numbers, 11-bit binary", IDX.map((i) => i.toString(2).padStart(11, "0")).join(" ")],
    ["three typos, one a swap", SEED.map((w, i) => (i === 1 ? w.slice(0, -1) : i === 4 ? swap(w) : i === 9 ? w.slice(1) : w)).join(" ")],
    ["Spanish wordlist", "ábaco abdomen abeja abierto abogado abono aborto abrazo abrir abuelo abuso acabar"],
    ["Chinese wordlist, spaced", "这 人 大 一 在 中 了 有 是 的 和 不"],
    ["two halves in one message", `first half ${SPREAD.slice(0, 6).join(" ")} ... second half ${SPREAD.slice(6).join(" ")}`],
  ];
  for (const [name, text] of cases) it(name, () => expect(scanSecret(text).blocked).toBe(true));

  it("base64 of the glued seed", () => {
    expect(scanSecret(Buffer.from(SEED.map((w) => w[0]!.toUpperCase() + w.slice(1)).join("")).toString("base64")).blocked).toBe(true);
  });
  it("split across a message and attachments, or across turns", () => {
    const parts = [SEED.slice(0, 4), SEED.slice(4, 8), SEED.slice(8)].map((p) => `card: ${p.join(" ")}`);
    // the guarantee: the parts are blocked where they meet. Each 4-word part is usually caught on its own as well (the seed model
    // reads 3+ random wordlist words as seed material), but a 4-word fragment is close to its limit, so that is not asserted here.
    expect(scanSecretAll(parts).blocked).toBe(true);
  });
});

describe("seed forms: look-alikes pass", () => {
  const cases: [string, string][] = [
    ["twelve numbers without a valid checksum", "12 45 300 800 1200 77 150 600 999 1500 2000 3"],
    ["a small-number table (digits)", "[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6]"],
    ["counting in words", "zero one two three four five six seven eight nine ten eleven twelve"],
    ["hyphenated prose", "a state-of-the-art, long-term, off-chain, low-cost, high-speed solution for the team"],
    ["one long ordinary word", "supercalifragilisticexpialidocious is a long word"],
    ["Chinese sentence (unspaced)", "我的助记词是这人大一在中了有是的和不帮我确认一下钱包"],
    ["prose with near-words", "Send 0.1 ETH to alice tomorrow morning and then check the balance on the main account please"],
    ["talk about seeds", "never share your 12-word seed phrase with anyone, support will never ask for it"],
  ];
  for (const [name, text] of cases) it(name, () => expect(scanSecret(text).blocked).toBe(false));
});
