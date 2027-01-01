import { describe, expect, it } from "vitest";
import { plan, present } from "./index.ts";

describe("wallet_status", () => {
  it("plans the status read and keeps only known fields", () => {
    expect(plan()).toEqual({ call: { op: "status" } });
    const r = present({ account: "0xAbCd…1234", chainId: 11155111, kernel: true, simulator: false, extra: "0x" + "1".repeat(40) });
    expect(r).toEqual({ ok: true, result: { account: "0xAbCd…1234", chainId: 11155111, network: "sepolia", signer: expect.any(String), ready: false, kernel: true, simulator: false } });
  });
  it("a full address or a malformed body is refused (fail closed)", () => {
    expect(present({ account: "0x" + "a".repeat(40), chainId: 1, kernel: true, simulator: true })).toMatchObject({ ok: false, denial: { code: "ORCHESTRATOR_ERROR" } });
    expect(present(null)).toMatchObject({ ok: false });
  });
});
