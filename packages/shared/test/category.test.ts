import { describe, expect, it } from "vitest";
import { categoryKey, normalizeCategory } from "../src/budgets.ts";

describe("category names (V-044)", () => {
  it("one key for the singular and the plural the user may type", () => {
    for (const [a, b] of [["grocery", "Groceries"], ["coffee", "coffees"], ["pie", "pies"], ["office supply", "office supplies"], ["Rent", " rent "]])
      expect(categoryKey(a!), `${a} / ${b}`).toBe(categoryKey(b!));
  });
  it("a word that only ends in s keeps its own key (never shortened into another word)", () => {
    for (const w of ["gas", "bus", "glass", "tennis", "fitness", "taxis"]) expect(categoryKey(w)).toBe(w);
    expect(categoryKey("gas")).not.toBe(categoryKey("ga"));
  });
  it("normalizeCategory: lower case, single spaces, the budget character set; else null", () => {
    expect(normalizeCategory("  Office   Supplies ")).toBe("office supplies");
    expect(normalizeCategory("")).toBeNull();
    expect(normalizeCategory("a".repeat(31))).toBeNull();
    expect(normalizeCategory("food; drop")).toBeNull();
    expect(normalizeCategory(5)).toBeNull();
  });
});
