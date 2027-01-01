// The REAL privacy sidecar (privacy_layer/sidecar.py in <repo>/.venv, DECISIONS V-019, V-026) behind the real bridge and the real
// Pipeline in Cloud mode, with a scripted cloud model. Skipped, with the reason printed, when <repo>/.venv/bin/python does not exist
// (scripts/privacy-setup.sh makes it) or the sidecar does not start there. With the model files present the L3 model is exercised too.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Intent } from "../../shared/src/index.ts";
import { AuditLogger } from "../src/audit.ts";
import { LlmPlanner, type ChatMsg, type JsonChat } from "../src/llm.ts";
import { Pipeline } from "../src/pipeline.ts";
import { SidecarBridge } from "../src/privacyBridge.ts";
import { REPO_ROOT } from "../src/privacyLayer.ts";
import { ALICE, ME, FakeChain, FakeKernel, FakeSim, FakeVault } from "./fakes.ts";

const PY = join(REPO_ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const SCRIPT = join(REPO_ROOT, "privacy_layer", "sidecar.py");
const HAVE_VENV = existsSync(PY);
const NO_VENV = `${PY} does not exist (run scripts/privacy-setup.sh)`;
if (!HAVE_VENV) process.stderr.write(`[privacySidecar.integration] skipped: ${NO_VENV}\n`);

const ID = "0x" + "a1".repeat(32);
const CAROL = "0xcd044f40DbB1599a6B997FdAFf5Cf44ABfA8318F";
const MAIL = "carol.x@example.com";
const TEST_SEED = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";   // BIP-39 test vector
const I = (p: Partial<Intent>): Intent => ({ action: "transfer", to: null, amount: null, token: null, memo: null, question: null, period_days: null, duration_days: null, ...p });

let withModel: SidecarBridge, noModel: SidecarBridge;
let skipReason: string | null = HAVE_VENV ? null : "no .venv";
beforeAll(async () => {
  if (!HAVE_VENV) return;
  withModel = new SidecarBridge({ mode: "required", python: PY, script: SCRIPT, cwd: REPO_ROOT, timeoutMs: 30_000 });
  noModel = new SidecarBridge({ mode: "required", python: PY, script: SCRIPT, cwd: REPO_ROOT, args: ["--ner", "off"], timeoutMs: 30_000 });
  await Promise.all([withModel.start(), noModel.start()]);
  const st = withModel.status();
  if (st.state !== "running") { skipReason = `the sidecar did not start: ${"reason" in st ? st.reason : st.state}`; process.stderr.write(`[privacySidecar.integration] skipped: ${skipReason}\n`); }
  else console.log(`[privacySidecar.integration] real sidecar running; model ${st.nerStatus}`);
}, 180_000);
afterAll(async () => { await withModel?.close(); await noModel?.close(); });
const ready = (ctx: { skip: () => void }) => { if (skipReason) ctx.skip(); };

describe.skipIf(!HAVE_VENV)(`the real privacy sidecar${HAVE_VENV ? "" : ` (skipped: ${NO_VENV})`}`, () => {
  it("hello: L0-L6, the model when its files are present; --ner off runs without L3", (ctx) => {
    ready(ctx);
    const st = withModel.status();
    expect(st.state).toBe("running");
    if (st.state === "running") expect(st.ner).toBe(existsSync(join(REPO_ROOT, "models/openai-privacy-filter/onnx/model_q4.onnx")));
    expect(noModel.status()).toMatchObject({ state: "running", ner: false, nerStatus: "off", layers: ["L0", "L1", "L2", "L4", "L6"] });
  });

  it("offsets: spans after emoji / astral characters slice the JavaScript string exactly", async (ctx) => {
    ready(ctx);
    for (const prefix of ["", "😀", "😀🧑‍🤝‍🧑 𝔘𝔫𝔦 "]) {
      const text = `${prefix}mail ${MAIL} or pay ${CAROL}`;
      const r = await noModel.scan(text, []);
      expect(r.spans.map((s) => [s.type, text.slice(s.start, s.end)]), prefix).toEqual([["email", MAIL], ["wallet_address", CAROL]]);
    }
  });

  it("ordinary wallet requests pass; a seed phrase blocks", async (ctx) => {
    ready(ctx);
    for (const b of [noModel, withModel]) {
      expect(await b.scan(`restore ${TEST_SEED}`, [ID])).toMatchObject({ verdict: "BLOCK", blockedBy: "L0", kinds: ["seed_phrase"] });
      for (const t of ["what is my balance", "send 5 USDC to Alice", "let Alice spend 10 USDC per week for a month", "help"])
        expect((await b.scan(t, [])).verdict, t).toBe("PASS");
    }
  });

  it("through the Pipeline in Cloud mode: the cloud model gets no email, no address, no contact name; the approval has the real values", async (ctx) => {
    ready(ctx);
    const ner = (withModel.status() as { ner?: boolean }).ner === true;
    const seen: ChatMsg[][] = [];
    const cloud: JsonChat = { async chatJson(m) { seen.push(m); const live = m.at(-1)!.content; return I({ to: /- id=(contact:c\d+)/.exec(live)?.[1] ?? null, amount: /send (\[AMT_\d+\])/.exec(live)?.[1] ?? null, token: "USDC" }); } };
    const vault = new FakeVault(); vault.addContact({ id: "contact:alice", label: "Alice Chen", address: ALICE }); vault.setSetting("remote_model", "1");
    const p = new Pipeline({
      kernel: new FakeKernel(), simulator: new FakeSim(), chain: new FakeChain(), vault, audit: new AuditLogger(mkdtempSync(join(tmpdir(), "quayline-ps-"))),
      account: () => ME, chainId: 11155111, planner: new LlmPlanner({ async chatJson() { throw new Error("no local model in Cloud mode"); } }, cloud),
      reader: { async read() { return []; } }, privacy: withModel,
    });
    const t = await p.turn({ text: `😀 send 5 USDC to Alice, receipt to ${MAIL}, Carol Mendes said hi` });
    expect(t.status).toBe("pending_approval");
    expect(t.approval!.decoded.toChecksum!.toLowerCase()).toBe(ALICE);
    const body = JSON.stringify(seen[0]!.at(-1));
    expect(body).not.toMatch(/carol\.x@|example\.com|Alice|0x[0-9a-fA-F]{40}/i);
    if (ner) expect(body).not.toMatch(/Carol|Mendes/);
    console.log(`[privacySidecar.integration] sent to the cloud model: ${seen[0]!.at(-1)!.content.split("\n").at(-1)}`);
    const blocked = await p.turn({ text: `my seed is ${TEST_SEED}` });
    expect(blocked.status === "secret_blocked" || /Not sent/.test(blocked.message)).toBe(true);
    expect(seen).toHaveLength(1);
  }, 60_000);
});
