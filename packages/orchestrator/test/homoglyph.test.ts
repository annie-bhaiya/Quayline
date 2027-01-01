import { fileURLToPath } from "node:url";
// Parity of the TS homoglyph port with the kernel's (kernel/src/unicode.cpp): the same labels must be judged the same by
// homoglyphReason() and by the REAL kernel (`check` -> CONFIRM HOMOGLYPH on to.label), when the kernel binary is built.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelClient } from "../../shared/src/index.ts";
import { describeOdd, homoglyphReason, scanUserText, skeleton } from "../src/homoglyph.ts";
import { defaultPolicy, ME, ALICE, USDC } from "./fakes.ts";

const BIN = fileURLToPath(new URL("../../../kernel/build/policy-kernel", import.meta.url));
const LABELS: [string, boolean][] = [
  ["Alice", false], ["Bob Lee", false], ["Test DEX", false], ["José", false], ["Dr. Mueller-Schmidt", false], ["ASCII only 123", false],
  ["Вob Lee", true], ["Аlice", true], ["аlice", true], ["Ali​ce", true], ["A‮lice", true], ["A⁦lice", true],
  ["Ａlice", true], ["Al­ice", true], ["Alice️", true], ["αlice", true], ["Bob\u0000Lee", true], ["Kate", true],
  ["Алиса", false],   // pure Cyrillic: a different word, not mixed (the kernel only flags mixing / NFKC / invisibles)
];

describe("homoglyphReason (TS port)", () => {
  for (const [l, bad] of LABELS) it(`${JSON.stringify(l)} -> ${bad ? "flagged" : "clean"}`, () => expect(homoglyphReason(l) !== null).toBe(bad));
  it("same reason strings as the kernel", () => {
    expect(homoglyphReason("A‮lice")).toBe("label contains bidirectional control characters");
    expect(homoglyphReason("Ali​ce")).toBe("label contains zero-width or invisible characters");
    expect(homoglyphReason("Вob")).toBe("label mixes Latin, Cyrillic and/or Greek letters");
    expect(homoglyphReason("Ａlice")).toBe("label changes under Unicode NFKC normalisation");
  });
  it("skeleton folds confusables and invisibles", () => {
    expect(skeleton("Вob")).toBe("bob"); expect(skeleton("аlіce")).toBe("alice"); expect(skeleton("Ali​ce")).toBe("alice");
    expect(describeOdd("Вob")).toContain("Cyrillic");
  });
  it("scanUserText: finds the imitated contact; ignores unrelated foreign words", () => {
    const cs = [{ id: "contact:bob-lee", name: "Bob Lee", address: ALICE }, { id: "contact:alice", name: "Alice", address: ALICE }];
    const f = scanUserText("Send 1 ETH to Вob Lee", cs);
    expect(f?.kind).toBe("name"); expect(f && f.kind === "name" && f.candidates[0]!.id).toBe("contact:bob-lee");
    expect(scanUserText("Send 1 ETH to Alice", cs)).toBeNull();
    expect(scanUserText("Отправьте 5 USDC", cs)).toBeNull();
    expect(scanUserText("send to аlice.eth", cs)?.kind).toBe("ens");
    expect(scanUserText("send to alice.eth", cs)).toBeNull();
  });
});

describe.skipIf(!existsSync(BIN))("parity with the real kernel", () => {
  let proc: ChildProcess; let dir = ""; let k: KernelClient;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "quayline-hg-")); const sock = join(dir, "k.sock");
    proc = spawn(BIN, ["--socket", sock], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    k = new KernelClient(sock);
  });
  afterAll(() => { proc?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

  async function kernelFlags(label: string): Promise<boolean> {
    const token = { symbol: "ETH", address: "0x0000000000000000000000000000000000000000" as const, decimals: 18 };
    const to = { address: ALICE, prov: "ADDRESS_BOOK" as const, label };
    const intent = { action: "transfer" as const, chainId: 11155111, from: ME, token, to, amount: "1000" };
    const policy = { ...defaultPolicy(), book: [{ address: ALICE, label: "x", prov: "ADDRESS_BOOK" as const }] };
    const { tx } = await k.build({ intent, nonce: "0", maxFeePerGas: "1000000000", maxPriorityFeePerGas: "1000000000", gas: "21000" });
    const simDiff = { blockNumber: "1", reverted: false, ethTransfers: [{ from: ME, to: ALICE, amount: "1000" }], erc20Transfers: [], approvals: [], codeChanges: [], unknownEvents: [] };
    const v = await k.check({ intent, policy, spentToday: {}, tx, simDiff, now: "1800000000" } as never);
    return v.rule === "HOMOGLYPH";
  }
  for (const [l] of LABELS) it(`kernel and TS agree on ${JSON.stringify(l)}`, async () => {
    if (l.includes("\u0000")) return;   // NUL cannot travel through the NDJSON line protocol intact; covered by the TS-only case above
    expect(await kernelFlags(l)).toBe(homoglyphReason(l) !== null);
  });
  void USDC;
});
