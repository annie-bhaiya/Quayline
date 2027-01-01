import { describe, expect, it } from "vitest";
import { torText } from "../src/chat/pages/privacy.ts";

const st = (o: object) => ({ tor: "off", exitIp: null, lastConnectMs: null, openPayments: 0, stopsAt: null, binary: null, lastError: null,
  counts: { direct: 0, tor: 0, torFailed: 0 }, upstreamHost: "rpc", idleSeconds: 60, ...o }) as any;

describe("V-043 Tor switch text (Privacy page)", () => {
  it("says payments are refused when Tor is on but unavailable", () => {
    expect(torText({ on: true, available: false, status: null } as any)).toMatch(/payments are refused/);
  });
  it("says the provider sees the IP when off", () => {
    expect(torText({ on: false, available: true, status: st({}) } as any)).toMatch(/sees your IP address/);
  });
  it("names the exit and the Snowflake bridge when connected", () => {
    const t = torText({ on: true, available: true, status: st({ tor: "on", keep: true, exitIp: "1.2.3.4", transport: "snowflake" }) } as any);
    expect(t).toMatch(/Snowflake/); expect(t).toMatch(/1\.2\.3\.4/); expect(t).toMatch(/everything else goes direct/);
  });
  it("fails closed in words when Tor could not connect", () => {
    expect(torText({ on: true, available: true, status: st({ tor: "error", keep: true, lastError: "timeout" }) } as any)).toMatch(/nothing is sent without Tor/);
  });
});
