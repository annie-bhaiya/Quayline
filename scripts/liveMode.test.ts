// Live Sepolia launcher guards: mode selection, refusal without QUAYLINE_USER_ADDRESS (no key generated, nothing started) and the
// mcp-replay --dev-sign refusal against live. No network, no anvil.
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { liveFromEnv, liveUserAddress, parseLauncherArgs, replayRefusal } from "./liveMode.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("dev-stack --live: mode selection", () => {
  it("fork mode unless --live is given", () => {
    expect(parseLauncherArgs([])).toEqual({ ui: false, model: true, live: false, contacts: false, open: true, verbose: false });
    expect(parseLauncherArgs(["--ui", "--no-model"])).toEqual({ ui: true, model: false, live: false, contacts: false, open: true, verbose: false });
    expect(parseLauncherArgs(["--ui", "--no-model", "--live"])).toEqual({ ui: true, model: false, live: true, contacts: false, open: true, verbose: false });
    expect(parseLauncherArgs(["--ui", "--contacts"]).contacts).toBe(true);
    expect(parseLauncherArgs(["--ui", "--no-open", "--verbose"])).toMatchObject({ open: false, verbose: true });
    expect(parseLauncherArgs(["--Live", "-live", "live"]).live).toBe(false);
    expect(liveFromEnv({ QUAYLINE_LIVE: "1" })).toBe(true);
    expect(liveFromEnv({ QUAYLINE_LIVE: "true" })).toBe(false);
    expect(liveFromEnv({})).toBe(false);
  });

  it("live mode requires QUAYLINE_USER_ADDRESS (the human's own account); nothing else is accepted", () => {
    expect(() => liveUserAddress(undefined)).toThrow(/needs QUAYLINE_USER_ADDRESS.*Refusing to start/s);
    expect(() => liveUserAddress("   ")).toThrow(/needs QUAYLINE_USER_ADDRESS/);
    expect(() => liveUserAddress("0x1234")).toThrow(/20-byte address/);
    expect(() => liveUserAddress("alice.eth")).toThrow(/20-byte address/);
    expect(liveUserAddress(" 0xD02c3852052Be7261FaaB2cEc7e89f7a53200d24 ")).toBe("0xd02c3852052be7261faab2cec7e89f7a53200d24");
  });

  it("startStack({ live: true }) without QUAYLINE_USER_ADDRESS refuses before starting anything and writes no dev key", async () => {
    const { startStack } = await import("./dev-stack.ts");
    const home = mkdtempSync(join(tmpdir(), "quayline-live-refuse-"));
    const saved = process.env.QUAYLINE_USER_ADDRESS;
    delete process.env.QUAYLINE_USER_ADDRESS;
    try {
      const logs: string[] = [];
      await expect(startStack({ live: true, model: false, home, log: (s) => logs.push(s) })).rejects.toThrow(/live mode needs QUAYLINE_USER_ADDRESS/);
      expect(logs).toEqual([]);                                   // no anvil, kernel, daemon or orchestrator was started
      expect(readdirSync(home)).toEqual([]);                      // not even $QUAYLINE_HOME/run; no dev/user.key
      expect(existsSync(join(home, "dev", "user.key"))).toBe(false);
    } finally { if (saved !== undefined) process.env.QUAYLINE_USER_ADDRESS = saved; }
  });
});

describe("mcp-replay --dev-sign never runs against live", () => {
  it("refusal table", () => {
    expect(replayRefusal({ devSign: true, live: true, target: "stack" })).toMatch(/refuses to run against live Sepolia/);
    expect(replayRefusal({ devSign: true, live: true, target: "fake" })).toMatch(/refuses to run against live Sepolia/);
    expect(replayRefusal({ devSign: true, live: true, target: "orch" })).toMatch(/refuses to run against live Sepolia/);
    expect(replayRefusal({ devSign: true, live: false, target: "orch" })).toMatch(/needs --stack or --fake-stack/);
    expect(replayRefusal({ devSign: false, live: true, target: "stack" })).toMatch(/never live Sepolia/);
    expect(replayRefusal({ devSign: false, live: true, target: "orch" })).toBeNull();   // read-only replay against dev-stack --live
    expect(replayRefusal({ devSign: true, live: false, target: "stack" })).toBeNull();  // the fork baseline
    expect(replayRefusal({ devSign: true, live: false, target: "fake" })).toBeNull();
  });

  it("the script exits 2 before starting any stack (--live flag, or QUAYLINE_LIVE=1 in the environment)", () => {
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts/mcp-replay.ts"), ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000 });
    for (const [args, env] of [[["--stack", "--dev-sign", "--live"], {}], [["--stack", "--dev-sign"], { QUAYLINE_LIVE: "1" }], [["--orch", "http://127.0.0.1:9", "--dev-sign"], {}]] as const) {
      const r = run([...args], { ...env });
      expect(r.status, `${args.join(" ")} ${JSON.stringify(env)}: ${r.stderr}`).toBe(2);
      expect(r.stderr).toMatch(/\[replay\] REFUSED: /);
      expect(r.stdout).not.toMatch(/\[stack\]|MCP server/);   // nothing was started
    }
  }, 120_000);
});
