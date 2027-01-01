import { describe, expect, it } from "vitest";
import { uiFlavour } from "./dev-stack.ts";

describe("QUAYLINE_UI: which UI the launcher serves", () => {
  it("defaults to the rebuilt UI (packages/web)", () => {
    expect(uiFlavour(undefined)).toBe("web");
    expect(uiFlavour("")).toBe("web");
    expect(uiFlavour("web")).toBe("web");
  });
  it("serves the first UI only when asked for by name", () => {
    expect(uiFlavour("classic")).toBe("classic");
    expect(uiFlavour(" Classic ")).toBe("classic");
  });
  it("refuses anything else instead of guessing", () => {
    expect(() => uiFlavour("ui")).toThrow(/QUAYLINE_UI must be/);
  });
});
