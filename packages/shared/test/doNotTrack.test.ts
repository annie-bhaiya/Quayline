import { describe, expect, it } from "vitest";
import { optOutOfSdkAnalyticsBrowser, optOutOfSdkAnalyticsNode } from "../src/doNotTrack.ts";

describe("Smart Accounts Kit analytics opt-out", () => {
  it("Node: DO_NOT_TRACK becomes 1 unless the user set it", () => {
    expect(optOutOfSdkAnalyticsNode({})).toBe("1");
    expect(optOutOfSdkAnalyticsNode({ DO_NOT_TRACK: "" })).toBe("1");
    expect(optOutOfSdkAnalyticsNode({ DO_NOT_TRACK: "0" })).toBe("0");   // the user's explicit choice is kept
  });
  it("browser: window.doNotTrack reads \"1\" (the property the kit checks); nothing without a window", () => {
    const w: any = {};
    expect(optOutOfSdkAnalyticsBrowser(w)).toBe(true); expect(w.doNotTrack).toBe("1");
    const ro: any = {}; Object.defineProperty(ro, "doNotTrack", { value: null, configurable: false, writable: false });
    expect(optOutOfSdkAnalyticsBrowser(ro)).toBe(false);   // a browser that pins it: its own setting decides
    expect(optOutOfSdkAnalyticsBrowser(undefined)).toBe(false);
  });
  it("the pinned kit still disables its analytics on exactly these switches", async () => {
    const { readFileSync } = await import("node:fs"); const { createRequire } = await import("node:module");
    const dir = createRequire(import.meta.url).resolve("@metamask/smart-accounts-kit").replace(/\\/g, "/").replace(/dist\/.*$/, "dist/");
    const { readdirSync } = await import("node:fs");
    const src = readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => readFileSync(dir + f, "utf8")).find((s) => s.includes("function isAnalyticsDisabled"));
    expect(src, "isAnalyticsDisabled not found: the kit changed, re-check shared/src/doNotTrack.ts").toBeDefined();
    const body = src!.slice(src!.indexOf("function isAnalyticsDisabled"), src!.indexOf("function isAnalyticsDisabled") + 700);
    expect(body).toContain("process.env?.DO_NOT_TRACK"); expect(body).toContain("window.doNotTrack");
  });
});
