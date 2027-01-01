import { describe, expect, it } from "vitest";
import { contractName, selectorName } from "../src/lib/chainNames.ts";

describe("names from contracts/chain.json", () => {
  it("names known contracts and functions, and nothing else", () => {
    expect(contractName("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238")).toBe("USDC token");
    expect(contractName("0xdb9b1e94b5b69df7e401ddbede43491141047db3")).toBe("Delegation Manager (MetaMask delegation)");
    expect(contractName("0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E")).toBe("Swap Router 02 (Uniswap v3)");
    expect(contractName("0x1111111111111111111111111111111111111111")).toBeNull();
    expect(contractName("0x1111111111111111111111111111111111111111", [{ symbol: "DAI", address: "0x1111111111111111111111111111111111111111" }])).toBe("DAI token");
    expect(selectorName("0xA9059CBB")).toBe("transfer");
    expect(selectorName("0x49934047")).toBe("disableDelegation");
    expect(selectorName("0xdeadbeef")).toBeNull();
  });
});
