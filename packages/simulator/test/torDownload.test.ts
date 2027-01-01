// Tor bundle download sources (PR #23 test report §2.3: the pinned 16.0.1 answers 404 on dist.torproject.org).
import { describe, expect, it } from "vitest";
import { TOR_BUNDLE_VERSION, downloadTorBundle, torBundleUrls } from "../src/tor.ts";

const FILE = `tor-expert-bundle-macos-aarch64-${TOR_BUNDLE_VERSION}.tar.gz`;
const ok = (body: string) => new Response(body, { status: 200 });

describe("Tor bundle download", () => {
  it("tries dist.torproject.org first, then the permanent archive, for the same pinned file", () => {
    expect(torBundleUrls(FILE)).toEqual([
      `https://dist.torproject.org/torbrowser/${TOR_BUNDLE_VERSION}/${FILE}`,
      `https://archive.torproject.org/tor-package-archive/torbrowser/${TOR_BUNDLE_VERSION}/${FILE}`,
    ]);
  });
  it("a 404 on dist moves straight to the archive (no retries on a missing file)", async () => {
    const seen: string[] = [];
    const f = (async (url: string) => { seen.push(url); return url.includes("dist.") ? new Response("", { status: 404 }) : ok("bundle"); }) as typeof fetch;
    expect((await downloadTorBundle(FILE, f, () => {}, 0)).toString()).toBe("bundle");
    expect(seen.map((u) => new URL(u).host)).toEqual(["dist.torproject.org", "archive.torproject.org"]);
  });
  it("a network error is retried on the same source before moving on", async () => {
    let n = 0;
    const f = (async () => { if (n++ < 2) throw new TypeError("fetch failed"); return ok("bundle"); }) as typeof fetch;
    expect((await downloadTorBundle(FILE, f, () => {}, 0)).toString()).toBe("bundle");
    expect(n).toBe(3);
  });
  it("fails with the last error when no source has it", async () => {
    const f = (async () => new Response("", { status: 404 })) as typeof fetch;
    await expect(downloadTorBundle(FILE, f, () => {}, 0)).rejects.toThrow(/could not download Tor: HTTP 404 .*archive\.torproject\.org/);
  });
});
