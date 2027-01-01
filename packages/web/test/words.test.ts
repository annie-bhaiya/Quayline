import { describe, expect, it } from "vitest";
import { amountInWords, chequeFigures, integerWords, splitAmount } from "../src/lib/words.ts";

describe("amount in words (cheque line)", () => {
  it("writes whole amounts as exactly", () => {
    expect(amountInWords("5", "USDC")).toBe("Five USDC exactly");
    expect(amountInWords("20.00", "USDC")).toBe("Twenty USDC exactly");
    expect(amountInWords("1203", "USDC")).toBe("One thousand two hundred three USDC exactly");
  });
  it("writes up to 2 decimals as a fraction of 100", () => {
    expect(amountInWords("12.5", "USDC")).toBe("Twelve and 50/100 USDC");
    expect(amountInWords("0.01", "ETH")).toBe("Zero and 01/100 ETH");
    expect(amountInWords("99.99", "USDC")).toBe("Ninety-nine and 99/100 USDC");
  });
  it("refuses what nobody reads at a glance", () => {
    expect(amountInWords("0.000041", "ETH")).toBeNull();
    expect(amountInWords("1e3", "USDC")).toBeNull();
    expect(amountInWords("1000000000000", "USDC")).toBeNull();
    expect(amountInWords("", "USDC")).toBeNull();
  });
  it("names large numbers by scale", () => {
    expect(integerWords(2_000_001n)).toBe("two million one");
    expect(integerWords(915_000_000_042n)).toBe("nine hundred fifteen billion forty-two");
    expect(integerWords(0n)).toBe("zero");
  });
});

describe("cheque figures", () => {
  it("pads to 2 decimals and never rounds", () => {
    expect(chequeFigures("5")).toBe("5.00");
    expect(chequeFigures("12.5")).toBe("12.50");
    expect(chequeFigures("0.000041")).toBe("0.000041");
  });
  it("splits an amount from its unit", () => {
    expect(splitAmount("20 USDC")).toEqual({ figures: "20", unit: "USDC" });
    expect(splitAmount("20", "USDC")).toEqual({ figures: "20", unit: "USDC" });
  });
});
