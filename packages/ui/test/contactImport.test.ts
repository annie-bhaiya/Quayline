import { describe, expect, it } from "vitest";
import { MAX_IMPORT_LINES, parseContactLines } from "../chat/contactImport.ts";

const A = "0x1a2B3c4d5E6f708192a3B4c5D6E7F8091A2b3C4d", B = "0x2222222222222222222222222222222222222222";

describe("contacts import: one name and one address per line, nothing guessed", () => {
  it("accepts comma / tab / semicolon, either order, quotes, a CSV header, ENS names", () => {
    const p = parseContactLines(`name,address\n"Alice", ${A}\n${B}\tBob Kumar\nCarol; carol.eth\n\n`);
    expect(p.errors).toEqual([]);
    expect(p.contacts).toEqual([{ label: "Alice", address: A }, { label: "Bob Kumar", address: B }, { label: "Carol", ensName: "carol.eth" }]);
  });
  it("reports bad lines with their number instead of fixing them", () => {
    const p = parseContactLines(`Alice\n${A}\nAlice, Bob, ${A}\nX, ${A}, ${B}\nDave, 0x1234\nEve, ${A}\nFrank, ${A.toLowerCase()}`);
    expect(p.contacts).toEqual([{ label: "Eve", address: A }]);
    expect(p.errors.map((e) => [e.line, e.reason])).toEqual([
      [1, "no 0x address or ENS name"], [2, "no name"], [3, "more than one name"], [4, "more than one address"],
      [5, "no 0x address or ENS name"], [7, "this address is already on an earlier line"],
    ]);
  });
  it(`at most ${MAX_IMPORT_LINES} lines at once`, () => {
    const p = parseContactLines(Array.from({ length: MAX_IMPORT_LINES + 5 }, (_, i) => `P${i}, 0x${(i + 1).toString(16).padStart(40, "0")}`).join("\n"));
    expect(p.contacts).toHaveLength(MAX_IMPORT_LINES);
    expect(p.errors[0]!.reason).toMatch(/at most/);
  });
});
