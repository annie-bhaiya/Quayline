// The bridge to the Python privacy sidecar (src/privacyBridge.ts, DECISIONS V-019), against a fake sidecar run under node
// (test/fixtures/fakeSidecar.mjs): no Python needed. Start / hello, request-reply matching, the vault, timeouts, crashes, malformed
// replies (fail closed: the request fails and the child is killed), bounded restarts that must come back with the same layers.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrivacyFilterError, SidecarBridge, TextTooLongError, parseScan, sidecarEnv, type SidecarOptions } from "../src/privacyBridge.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fakeSidecar.mjs", import.meta.url));
const ID = "0x" + "a1".repeat(32);
const CAROL = "0xcd044f40DbB1599a6B997FdAFf5Cf44ABfA8318F";
const bridges: SidecarBridge[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const b of bridges.splice(0)) await b.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fake(mode = "ok", o: Partial<SidecarOptions> & { ner?: "on" | "off" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quayline-sidecar-"));
  dirs.push(dir);
  const state = join(dir, "state.jsonl");
  const b = new SidecarBridge({ mode: "auto", python: process.execPath, interpreterArgs: [], script: FAKE, cwd: process.cwd(), args: ["--mode", mode, "--ner", o.ner ?? "on", "--state", state], timeoutMs: 1500, startTimeoutMs: 1500, ...o });
  bridges.push(b);
  const log = () => readFileSync(state, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { b, log, starts: () => log().filter((x) => x === "start").length, ops: () => log().filter((x) => x !== "start").map((x) => x.op) };
}
const slice = (text: string, r: { spans: { start: number; end: number; type: string }[] }) => r.spans.map((s) => [s.type, text.slice(s.start, s.end)]);

describe("SidecarBridge: start and normal requests", () => {
  it("hello -> running (with or without the model); scan spans are UTF-16 offsets that slice the JS string exactly", async () => {
    const { b } = fake();
    expect(b.status()).toEqual({ state: "starting" });
    await b.start();
    expect(b.status()).toEqual({ state: "running", ner: true, nerStatus: "loaded", layers: ["L0", "L1", "L2", "L3", "L4", "L6"] });
    expect(b.started()).toBe(true);
    const text = "😀🧑‍🤝‍🧑 pay Carol, mail carol.x@example.com, or 𝔘 " + CAROL;
    const r = await b.scan(text, []);
    expect(r.verdict).toBe("PASS");
    expect(slice(text, r)).toEqual([["person", "Carol"], ["email", "carol.x@example.com"], ["wallet_address", CAROL]]);

    const noModel = fake("ok", { ner: "off" }).b;
    await noModel.start();
    expect(noModel.status()).toMatchObject({ state: "running", ner: false, nerStatus: "missing" });
    expect(slice(text, await noModel.scan(text, []))).toEqual([["email", "carol.x@example.com"], ["wallet_address", CAROL]]);
  });

  it("the vault is sent before the next request only when it changed; public hex values are passed (lower-case, deduplicated)", async () => {
    const { b, log, ops } = fake();
    await b.start();
    b.setVault([["person", "Alice"]]);
    await b.scan("hi", [ID.toUpperCase().replace("0X", "0x"), ID, "0x12", "not hex"]);
    await b.scan("hi again", [ID]);
    b.setVault([["person", "Alice"]]);
    await b.scan("third", []);
    b.setVault([["person", "Alice"], ["wallet_address", CAROL]]);
    await b.scan("fourth", []);
    expect(ops()).toEqual(["hello", "vault", "scan", "scan", "scan", "vault", "scan"]);
    const scans = log().filter((x) => x.op === "scan");
    expect(scans[0].public).toEqual([ID]);
    expect(log().filter((x) => x.op === "vault").map((x) => x.entries)).toEqual([[["person", "Alice"]], [["person", "Alice"], ["wallet_address", CAROL]]]);
  });

  it("verdicts: BLOCK (L0) and REVIEW come back without spans; egress replies are checked", async () => {
    const { b } = fake();
    await b.start();
    expect(await b.scan("restore SEEDWORDS now", [])).toMatchObject({ verdict: "BLOCK", blockedBy: "L0", kinds: ["seed_phrase"], spans: [] });
    expect(await b.scan(`status ${ID}`, [])).toMatchObject({ verdict: "REVIEW", blockedBy: null, kinds: ["hex64_unknown"], spans: [] });
    expect(await b.scan(`status ${ID}`, [ID])).toMatchObject({ verdict: "PASS", spans: [] });
    expect(await b.egress("[NAME_ab12cd] and Bob", [])).toEqual({ allowed: false, kinds: ["person"] });
    expect(await b.egress("[NAME_ab12cd]", [])).toEqual({ allowed: true, kinds: [] });
  });

  it("requests run one at a time, in order, even when sent together", async () => {
    const { b, ops } = fake();
    await b.start();
    const rs = await Promise.all(["a@b.co", "c@d.co", "e@f.co"].map((t) => b.scan(t, [])));
    expect(rs.map((r) => r.spans[0]!.end)).toEqual([6, 6, 6]);
    expect(ops()).toEqual(["hello", "vault", "scan", "scan", "scan"]);
  });

  it("a text longer than hello's max_text is refused as too long (the filter itself stays up)", async () => {
    const { b } = fake();
    await b.start();
    await expect(b.scan("x".repeat(32769), [])).rejects.toBeInstanceOf(TextTooLongError);
    expect((await b.scan("ok", [])).verdict).toBe("PASS");
    expect(b.status().state).toBe("running");
  });
});

describe("SidecarBridge: start failures (never started -> `unavailable`)", () => {
  it("no Python, missing packages, no hello, noise on stdout", async () => {
    const none = new SidecarBridge({ mode: "auto", python: "/nonexistent/python3", script: FAKE, cwd: process.cwd(), startTimeoutMs: 1500 });
    bridges.push(none);
    await none.start();
    expect(none.status()).toEqual({ state: "unavailable", reason: "no Python at /nonexistent/python3 (run scripts/privacy-setup.sh or set QUAYLINE_PRIVACY_PYTHON)" });
    expect(none.started()).toBe(false);
    await expect(none.scan("hi", [])).rejects.toBeInstanceOf(PrivacyFilterError);

    const deps = fake("deps").b;
    await deps.start();
    expect(deps.status()).toEqual({ state: "unavailable", reason: "Python packages are missing (rapidfuzz): run scripts/privacy-setup.sh" });
    const depsChild = (deps as any).child as import("node:child_process").ChildProcess;
    await new Promise((r) => setTimeout(r, 50));
    expect(depsChild.killed || depsChild.exitCode !== null || depsChild.signalCode !== null).toBe(true);   // not left running

    const t0 = Date.now();
    const silent = fake("nohello", { startTimeoutMs: 300, timeoutMs: 300 }).b;
    await silent.start();
    expect(silent.status()).toEqual({ state: "unavailable", reason: "timed out" });
    expect(Date.now() - t0).toBeLessThan(1500);

    const noisy = fake("stdout-noise").b;
    await noisy.start();
    expect(noisy.status()).toEqual({ state: "unavailable", reason: "malformed reply (not JSON)" });
  });
});

describe("SidecarBridge: after it started, every failure blocks that request (fail closed), then a bounded restart", () => {
  it("a timeout fails the request and kills the child; the next request restarts it and re-sends the vault", async () => {
    const { b, ops, starts } = fake("hang-scan-once", { timeoutMs: 300 });
    await b.start();
    b.setVault([["person", "Alice"]]);
    await expect(b.scan("first", [])).rejects.toThrow("timed out");
    expect(b.status()).toMatchObject({ state: "failed", reason: "timed out", ner: true });
    const r = await b.scan("second carol@x.io", []);
    expect(r.verdict).toBe("PASS");
    expect(b.status()).toMatchObject({ state: "running" });
    expect(starts()).toBe(2);
    expect(ops()).toEqual(["hello", "vault", "scan", "hello", "vault", "scan"]);
  });

  it("a crash, a non-JSON reply, a reply for another id, spans out of order or splitting an emoji: the request fails", async () => {
    for (const [mode, reason] of [["crash-scan", "the sidecar exited (3)"], ["badjson-scan", "malformed reply (not JSON)"], ["wrongid-scan", "malformed reply (unexpected id)"],
      ["badspans-scan", "malformed scan reply"], ["surrogate-scan", "malformed scan reply"]] as const) {
      const { b } = fake(mode);
      await b.start();
      await expect(b.scan("😀carol@x.io and dave@y.io", []), mode).rejects.toThrow(reason);
      expect(b.status(), mode).toMatchObject({ state: "failed", reason });
    }
  }, 20_000);   // five child processes started one after another: slow when the whole suite runs in parallel

  it("an error reply (E_INTERNAL) fails that request only; the child stays up", async () => {
    const { b, starts } = fake("error-scan");
    await b.start();
    await expect(b.scan("x", [])).rejects.toThrow("the privacy filter refused the request (E_INTERNAL)");
    await expect(b.scan("y", [])).rejects.toThrow(/E_INTERNAL/);
    expect(b.status().state).toBe("running");
    expect(starts()).toBe(1);
  });

  it("a restart that comes back without the model is refused (never a silent downgrade), and stays refused", async () => {
    const { b, starts } = fake("lose-ner-on-restart");
    await b.start();
    expect(b.status()).toMatchObject({ state: "running", ner: true });
    const child = (b as any).child as import("node:child_process").ChildProcess;   // the sidecar dies (e.g. killed by the OS)
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await gone;
    expect(b.status()).toMatchObject({ state: "failed", ner: true });
    await expect(b.scan("x", [])).rejects.toThrow("the privacy filter restarted with different layers (e.g. without the model)");
    expect(b.status()).toMatchObject({ state: "failed", ner: true });
    await expect(b.scan("y", [])).rejects.toThrow(/stopped after 5 restarts/);
    expect(starts()).toBe(2);
  });

  it("restarts are bounded", async () => {
    const { b, starts } = fake("crash-scan", { maxRestarts: 2 });
    await b.start();
    for (let i = 0; i < 3; i++) await expect(b.scan("x", [])).rejects.toThrow("the sidecar exited (3)");
    await expect(b.scan("x", [])).rejects.toThrow("the privacy filter stopped after 2 restarts; restart the stack");
    expect(starts()).toBe(3);
  });

  it("error messages never carry the text being checked", async () => {
    const secret = "Zyxwvut Qwertyson zyx@canary.example";
    for (const mode of ["crash-scan", "badjson-scan", "error-scan", "badspans-scan"]) {
      const { b } = fake(mode);
      await b.start();
      const e = await b.scan(`${secret} carol@x.io dave@y.io`, []).catch((x: Error) => x);
      expect(e).toBeInstanceOf(PrivacyFilterError);
      expect(String((e as Error).message)).not.toMatch(/Zyxwvut|Qwertyson|canary|carol|dave/i);
    }
  });

  it("close() kills the child; later requests fail", async () => {
    const { b } = fake();
    await b.start();
    const child = (b as any).child as import("node:child_process").ChildProcess;
    await b.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(child.killed || child.exitCode !== null || child.signalCode !== null).toBe(true);
    await expect(b.scan("x", [])).rejects.toThrow("the privacy filter was closed");
  });
});

describe("parseScan and the sidecar environment", () => {
  const text = "😀a@b.co x";
  it("accepts well-formed replies only", () => {
    const ok = { verdict: "PASS", blocked_by: null, kinds: ["email"], spans: [{ type: "email", start: 2, end: 8, layer: "L2" }], ms: 1 };
    expect(parseScan(ok, text)).toEqual({ verdict: "PASS", blockedBy: null, kinds: ["email"], spans: [{ type: "email", start: 2, end: 8, layer: "L2" }], ms: 1 });
    const bad: Record<string, unknown>[] = [
      { ...ok, verdict: "MAYBE" }, { ...ok, blocked_by: "L0" }, { ...ok, verdict: "BLOCK" }, { ...ok, kinds: ["Email!"] },
      { ...ok, spans: [{ type: "email", start: 1, end: 8, layer: "L2" }] },             // starts inside the emoji
      { ...ok, spans: [{ type: "email", start: 2, end: 99, layer: "L2" }] }, { ...ok, spans: [{ type: "email", start: 4, end: 4, layer: "L2" }] },
      { ...ok, spans: [{ type: "email", start: 2, end: 8, layer: "L2" }, { type: "email", start: 5, end: 9, layer: "L2" }] },   // overlap
      { ...ok, spans: [{ type: "email", start: 2, end: 8, layer: "X" }] }, { ...ok, spans: "x" },
      { verdict: "REVIEW", blocked_by: null, kinds: [], spans: [{ type: "email", start: 2, end: 8, layer: "L2" }] },
    ];
    for (const b of bad) expect(parseScan(b, text), JSON.stringify(b)).toBeNull();
  });
  it("the sidecar gets PATH / HOME / TMP and the offline flags: never QUAYLINE_HOME or an API key", () => {
    const env = sidecarEnv({ PATH: "/bin", HOME: "/h", QUAYLINE_HOME: "/secret-home", ANTHROPIC_API_KEY: "sk-ant-x", HF_HUB_OFFLINE: "0", PYTHONPATH: "/evil" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_DATASETS_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", TOKENIZERS_PARALLELISM: "false" });
  });
});
