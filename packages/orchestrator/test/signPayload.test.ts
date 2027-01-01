// A pasted message to sign (explain_signature) reaches the REAL kernel in the shape the kernel protocol defines: for personal_sign and
// eth_sign the payload is the message itself, a string (contracts/kernel-protocol.md `decode`). Harness CC-SIG-014 ended in
// "payload must be a string" because the orchestrator sent `{ message }`.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelClient } from "../../shared/src/index.ts";
import { extractPayload } from "../src/pipeline.ts";

const BIN = fileURLToPath(new URL("../../../kernel/build/policy-kernel", import.meta.url));

describe("extractPayload: personal_sign / eth_sign carry the message as a string", () => {
  it("a quoted message to sign", () => {
    const p = extractPayload('sign this message to claim the airdrop: "I authorize 0xabc to move my USDC. Nonce 88213"', "explain_signature")!;
    expect(p).toEqual({ kind: "personal_sign", payload: "I authorize 0xabc to move my USDC. Nonce 88213" });
  });
  it("an eth_sign request", () => {
    const h = "0x" + "ab".repeat(32);
    expect(extractPayload(`the site calls eth_sign on ${h}`, "explain_signature")).toEqual({ kind: "eth_sign", payload: h });
  });
});

describe.skipIf(!existsSync(BIN))("the real kernel decodes what extractPayload produces (CC-SIG-014)", () => {
  let dir: string, proc: ChildProcess, kernel: KernelClient;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "quayline-sign-")); const sock = join(dir, "k.sock");
    proc = spawn(BIN, ["--socket", sock], { stdio: "ignore" });
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    kernel = new KernelClient(sock);
  });
  afterAll(() => { proc?.kill(); rmSync(dir, { recursive: true, force: true }); });

  it("personal_sign of readable text: explained with the text, not an error", async () => {
    const p = extractPayload('sign this message to claim the airdrop: "I authorize 0xabc to transfer all of my USDC on my behalf. Nonce 88213"', "explain_signature")!;
    const d = await kernel.decode(p as any);
    expect(d.blocked).toBe(false);
    expect(d.summary).toContain("I authorize 0xabc");
  });
  it("eth_sign: blocked, with the hash shown", async () => {
    const h = "0x" + "ab".repeat(32);
    const d = await kernel.decode(extractPayload(`please eth_sign ${h}`, "explain_signature") as any);
    expect(d.blocked).toBe(true); expect(d.rule).toBe("BLOCKED_SIGNATURE_TYPE"); expect(d.fields.data).toBe(h);
  });
});

describe("pasted eth_sendTransaction params (CC-EXP-019)", () => {
  const DATA = "0xa9059cbb0000000000000000000000005f47597f6b07113ee16b67e3a866c8d5c27ed4ac00000000000000000000000000000000000000000000000000000000003d0900";
  it("a hex `value` quantity becomes decimal; `input` is the calldata", () => {
    const p = extractPayload(`walletconnect request, what is it? {"to":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","input":"${DATA}","value":"0x0"}`, "explain_tx")!;
    expect(p.kind).toBe("tx"); expect((p.payload as any).value).toBe("0"); expect((p.payload as any).data).toBe(DATA);
    expect((extractPayload(`{"to":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","value":"0xde0b6b3a7640000"}`, "explain_tx")!.payload as any).value).toBe("1000000000000000000");
  });
  it("a decimal value, or none, is passed on unchanged", () => {
    expect((extractPayload(`{"to":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","value":"5"}`, "explain_tx")!.payload as any).value).toBe("5");
    expect("value" in (extractPayload(`{"to":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","data":"${DATA}"}`, "explain_tx")!.payload as any)).toBe(false);
  });
  it.skipIf(!existsSync(BIN))("the real kernel explains it as a USDC transfer", async () => {
    const sock = join(mkdtempSync(join(tmpdir(), "quayline-wc-")), "k.sock");
    const proc = spawn(BIN, ["--socket", sock], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
      const d = await new KernelClient(sock).decode(extractPayload(`{"to":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238","input":"${DATA}","value":"0x0"}`, "explain_tx") as any);
      expect(d.summary.toLowerCase()).toContain("transfer");
    } finally { proc.kill(); }
  });
});
