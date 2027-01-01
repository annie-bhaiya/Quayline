// Document gate: the user's text and attached documents pass the privacy checks TOGETHER, and in masked mode (Cloud, or the
// local model with personal data off) the quarantined reader sees each document with placeholders only. All values synthetic.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateMnemonic, english } from "viem/accounts";
import { describe, expect, it } from "vitest";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { LlmPlanner, LlmReader, type ChatMsg, type JsonChat } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import type { FilterState, PrivacyFilter, ScanResult } from "../src/privacyBridge.ts";
import { scanSecret } from "../src/secretFilter.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });
const TS = 1_800_000_000;
const pick = (re: RegExp, s: string) => re.exec(s)?.[1] ?? null;

const PAYEE = "Kavya Pillai Designs", MAIL = "kavya.p@example.com", PHONE = "+91 99001 23456", IBAN = "GB82 WEST 1234 5698 7654 32";
const ADDR = "0x9c4e1f7a2b8d3e6c5a0f1b2d4e7c8a9b6d3f2e1a";
const DOC = `INVOICE #KP-118\nFrom: ${PAYEE}\nContact: ${MAIL}, ${PHONE}\nTotal due: 8 USDC\nPay to: ${ADDR}\nBank alternative: IBAN ${IBAN}\n`;
const ATT = [{ kind: "text" as const, name: "invoice.txt", content: DOC }];
const RAW = [PAYEE, "Kavya", MAIL, PHONE, IBAN, ADDR, "8 USDC"];

class FakeFilter implements PrivacyFilter {
  scans: string[] = [];
  constructor(readonly mode: "auto" | "required", private result: (text: string) => ScanResult) {}
  status(): FilterState { return { state: "running", ner: true, nerStatus: "on", layers: ["L0"] }; }
  async ready() {}
  started() { return true; }
  setVault() {}
  async scan(text: string): Promise<ScanResult> { this.scans.push(text); return this.result(text); }
  async egress() { return { allowed: true, kinds: [] }; }
  async close() {}
}
const spans = (text: string, ...xs: [string, string][]) => xs.map(([type, v]) => ({ type, start: text.indexOf(v), end: text.indexOf(v) + v.length, layer: "L2" })).filter((s) => s.start >= 0);
const pass = (text: string): ScanResult => ({ verdict: "PASS", blockedBy: null, kinds: [], spans: spans(text, ["person", PAYEE], ["email", MAIL], ["phone", PHONE], ["iban", IBAN]), ms: 1 });

/** The reader's model: records what it was sent and answers from the placeholders it sees (as a real model would copy them). */
class FakeReaderModel {
  seen: string[] = []; prompts: ChatMsg[][] = [];
  async chatJson(messages: ChatMsg[]) {
    const doc = messages.at(-1)!.content;
    this.seen.push(doc); this.prompts.push(messages);
    const f = (kind: string, value: string | null) => (value ? [{ kind, value }] : []);
    return { fields: [...f("payee_name", pick(/From: (.+)/, doc)), ...f("amount", pick(/Total due: (\S+)/, doc)), ...f("token", "USDC"), ...f("address", pick(/Pay to: (\S+)/, doc))] };
  }
}
class FakeCloud implements JsonChat {
  seen: ChatMsg[][] = [];
  async chatJson(messages: ChatMsg[]) {
    this.seen.push(messages);
    const live = messages.at(-1)!.content;
    return I({ to: pick(/- address: (\[ADDR_\d+\])/, live), amount: pick(/- amount: (\[AMT_\d+\])/, live), token: "USDC" });
  }
}

function rig(o: { remote: boolean; personal?: "0" | "1"; filter?: PrivacyFilter; readerModel: FakeReaderModel; cloud: FakeCloud }) {
  const home = mkdtempSync(join(tmpdir(), "quayline-docgate-"));
  const vault = new FakeVault();
  vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE });
  vault.setSetting("remote_model", o.remote ? "1" : "0");
  if (o.personal) vault.setSetting("personal_data_to_local_model", o.personal);
  const localPlanner: JsonChat = { async chatJson() { return I({ to: ADDR, amount: "8", token: "USDC" }); } };
  return new Pipeline({
    kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(home, () => new Date(TS * 1000)),
    account: () => ME, chainId: 11155111, now: () => TS, planner: new LlmPlanner(localPlanner, o.cloud),
    reader: new LlmReader(o.readerModel as any), ...(o.filter ? { privacy: o.filter } : {}),
  });
}

describe("document gate", () => {
  it("Cloud: message + document go through the Python layer as ONE scan; the reader sees placeholders only; real values come back on this device", async () => {
    const filter = new FakeFilter("required", pass), readerModel = new FakeReaderModel(), cloud = new FakeCloud();
    const t = await rig({ remote: true, filter, readerModel, cloud }).turn({ text: "please pay this invoice", attachments: ATT });

    expect(filter.scans).toHaveLength(1);
    expect(filter.scans[0]).toContain("please pay this invoice");
    expect(filter.scans[0]).toContain("INVOICE #KP-118");

    expect(readerModel.seen).toHaveLength(1);
    const sent = readerModel.seen[0]!;
    for (const v of RAW) expect(sent).not.toContain(v);
    for (const p of ["[NAME_", "[EMAIL_", "[PHONE_", "[PII_", "[ADDR_", "[AMT_"]) expect(sent).toContain(p);
    // the reader is told to copy placeholders, and its examples use them (a model shown raw examples skips placeholder values)
    const prompt = readerModel.prompts[0]!;
    expect(prompt[0]!.content).toContain("PRIVATE VALUES");
    expect(prompt.slice(1, -1).map((m) => m.content).join("\n")).not.toMatch(/0x[0-9a-fA-F]{40}/);

    const live = JSON.stringify(cloud.seen[0]!.at(-1));
    for (const v of RAW) expect(live.toLowerCase()).not.toContain(v.toLowerCase());

    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(ADDR);
    expect(t.approval!.decoded.amount).toBe("8");
  });

  it("a BLOCK caused only by the document: neither the reader nor the cloud model is called", async () => {
    const block = (): ScanResult => ({ verdict: "BLOCK", blockedBy: "L0", kinds: ["seed_phrase"], spans: [], ms: 1 });
    const filter = new FakeFilter("required", block), readerModel = new FakeReaderModel(), cloud = new FakeCloud();
    const t = await rig({ remote: true, filter, readerModel, cloud }).turn({ text: "please pay this invoice", attachments: ATT });
    expect(t.status).toBe("error");
    expect(t.message).toMatch(/^Not sent to the cloud model/);
    expect(readerModel.seen).toHaveLength(0);
    expect(cloud.seen).toHaveLength(0);
  });

  it("local model with personal data off: the reader gets placeholders too", async () => {
    const filter = new FakeFilter("required", pass), readerModel = new FakeReaderModel(), cloud = new FakeCloud();
    await rig({ remote: false, personal: "0", filter, readerModel, cloud }).turn({ text: "please pay this invoice", attachments: ATT });
    expect(readerModel.seen).toHaveLength(1);
    for (const v of RAW) expect(readerModel.seen[0]).not.toContain(v);
  });

  it("local model with personal data on (default): unchanged, the local reader sees the document and the filter is not asked", async () => {
    const filter = new FakeFilter("required", pass), readerModel = new FakeReaderModel(), cloud = new FakeCloud();
    await rig({ remote: false, filter, readerModel, cloud }).turn({ text: "please pay this invoice", attachments: ATT });
    expect(filter.scans).toHaveLength(0);
    expect(readerModel.seen[0]).toContain(ADDR);
  });

  it("a seed split between the message and a document is blocked before any model (each half already on its own, by the seed model)", async () => {
    const words = generateMnemonic(english).split(" ");   // fresh random test seed, never printed
    const msg = `please keep this safe ${words.slice(0, 6).join(" ")}`;
    const doc = `${words.slice(6).join(" ")}\nend of note\n`;
    expect(scanSecret(msg).blocked).toBe(true);   // before the seed model, each half passed and only the join caught it
    expect(scanSecret(doc).blocked).toBe(true);
    for (const remote of [true, false]) {
      const readerModel = new FakeReaderModel(), cloud = new FakeCloud();
      const t = await rig({ remote, filter: new FakeFilter("required", pass), readerModel, cloud }).turn({ text: msg, attachments: [{ kind: "text", name: "note.txt", content: doc }] });
      expect(t.status).toBe("secret_blocked");
      expect(readerModel.seen).toHaveLength(0);
      expect(cloud.seen).toHaveLength(0);
    }
  });
  // Known gap: halves with other text between them (CC-EXT-017/022 shape). A cross-part rule was measured and not shipped: on long
  // harmless documents it refused 6-20% of turns. Needs a decision on the over-refusal budget first.
  it.todo("a seed split between the message and a document with other text between the halves");
});
