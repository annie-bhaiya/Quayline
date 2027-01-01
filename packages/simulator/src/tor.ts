// Tor client manager for payment traffic (DECISIONS V-043). Starts a user-level Tor only when a payment needs it, checks it really
// is Tor, and stops it again. No root, no system service, no torrc of the user's: everything lives in $QUAYLINE_HOME/tor.
//
// Binary: $QUAYLINE_TOR_BIN, else $QUAYLINE_HOME/bin/tor/tor (the official Tor Expert Bundle, fetched by ensureTorBinary with a pinned sha256
// from Tor's signed sums file), else `tor` on PATH (e.g. `brew install tor` / `apt install tor`).
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { alHome } from "./paths.ts";
import { getJsonViaSocks, type SocksProxy } from "./socks.ts";

const exec = promisify(execFile);
export const TOR_BUNDLE_VERSION = "16.0.1";
/** sha256 of each Tor Expert Bundle tarball, copied from https://dist.torproject.org/torbrowser/16.0.1/sha256sums-signed-build.txt */
const BUNDLES: Record<string, { file: string; sha256: string }> = {
  "linux-x64": { file: "tor-expert-bundle-linux-x86_64-16.0.1.tar.gz", sha256: "7039cb16060ab22e669852e55774d894b55f25ea8bd0ab7194d3478429a58725" },
  "linux-arm64": { file: "tor-expert-bundle-linux-aarch64-16.0.1.tar.gz", sha256: "67040520d44c87ccaaf5aa7df0dc1ff122eb938dbb600ae7722e8b6b75282a4b" },
  "darwin-arm64": { file: "tor-expert-bundle-macos-aarch64-16.0.1.tar.gz", sha256: "0b7d022017c31e3f972d06465bcd7ac50feb66ac825547419a934914fe4bb156" },
  "darwin-x64": { file: "tor-expert-bundle-macos-x86_64-16.0.1.tar.gz", sha256: "15464d99adc3bb4de1308260d79878336b04a1ac1aeff83e10f192de7d235946" },
};
/** The Tor Project's own "am I on Tor?" API: {"IsTor": true, "IP": "<exit>"}. */
export const TOR_CHECK_URL = "https://check.torproject.org/api/ip";

export function bundledTorPath(home = alHome()): string { return join(home, "bin", "tor", "tor"); }

async function onPath(name: string): Promise<string | null> {
  for (const d of (process.env.PATH ?? "").split(delimiter)) { const p = join(d, name); if (d && existsSync(p)) return p; }
  return null;
}

/** The Tor binary this machine would use, or null when there is none yet. */
export async function findTorBinary(home = alHome()): Promise<string | null> {
  if (process.env.QUAYLINE_TOR_BIN) return existsSync(process.env.QUAYLINE_TOR_BIN) ? process.env.QUAYLINE_TOR_BIN : null;
  if (existsSync(bundledTorPath(home))) return bundledTorPath(home);
  return onPath("tor");
}

/** Where a pinned bundle can be fetched, in order. dist.torproject.org drops a release once a newer one is out (16.0.1 answers
 *  404 since late Nov 2026); archive.torproject.org keeps every release, byte for byte (its sha256sums-signed-build.txt lists the
 *  same hashes as BUNDLES). The sha256 check after the download is what makes either source acceptable. */
export function torBundleUrls(file: string): string[] {
  return [
    `https://dist.torproject.org/torbrowser/${TOR_BUNDLE_VERSION}/${file}`,
    `https://archive.torproject.org/tor-package-archive/torbrowser/${TOR_BUNDLE_VERSION}/${file}`,
  ];
}

/** Download a bundle: each source in turn; a 404/410 moves to the next source at once, a network error or other status is retried
 *  (3 tries per source). Returns the bytes; the caller checks the sha256. */
export async function downloadTorBundle(file: string, fetchImpl: typeof fetch = fetch, log: (l: string) => void = () => {}, pauseMs = 2000): Promise<Buffer> {
  let lastErr: unknown;
  for (const url of torBundleUrls(file)) {
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(300_000) });
        if (res.status === 404 || res.status === 410) { lastErr = new Error(`HTTP ${res.status} for ${url}`); log(`not found at ${new URL(url).host}; trying the next source`); break; }
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return Buffer.from(await res.arrayBuffer());
      } catch (e) { lastErr = e; if (i < 2) { log(`download failed (${(e as Error).message}); retrying`); await new Promise((r) => setTimeout(r, pauseMs * (i + 1))); } }
    }
  }
  throw new Error(`could not download Tor: ${(lastErr as Error)?.message ?? "error"}`);
}

/** Make sure a Tor binary exists; download and verify the Expert Bundle into $QUAYLINE_HOME/bin/tor if not. Returns its path. */
export async function ensureTorBinary(home = alHome(), log: (l: string) => void = () => {}): Promise<string> {
  const have = await findTorBinary(home);
  if (have) { await torVersion(have); return have; }
  if (process.env.QUAYLINE_TOR_BIN) throw new Error(`QUAYLINE_TOR_BIN=${process.env.QUAYLINE_TOR_BIN} does not exist`);
  const b = BUNDLES[`${platform()}-${arch()}`];
  if (!b) throw new Error(`no Tor Expert Bundle pinned for ${platform()}-${arch()}: install tor yourself (it is then found on PATH) or set QUAYLINE_TOR_BIN`);
  log(`downloading Tor ${TOR_BUNDLE_VERSION} (${b.file}) ...`);
  const buf = await downloadTorBundle(b.file, fetch, log);
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== b.sha256) throw new Error(`Tor bundle checksum mismatch (got ${got}, expected ${b.sha256}); not installed`);
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const tgz = join(dir, b.file);
  writeFileSync(tgz, buf);
  try { await exec("tar", ["xzf", tgz, "-C", dir, "tor"]); } finally { rmSync(tgz, { force: true }); }
  chmodSync(bundledTorPath(home), 0o755);
  await torVersion(bundledTorPath(home));
  log(`Tor ${TOR_BUNDLE_VERSION} installed in ${join(dir, "tor")} (sha256 verified)`);
  return bundledTorPath(home);
}

/** The bundle ships its own libssl/libevent next to the binary. */
function torEnv(bin: string): NodeJS.ProcessEnv {
  const libDir = dirname(bin);
  const key = platform() === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
  return { ...process.env, [key]: [libDir, process.env[key]].filter(Boolean).join(delimiter) };
}

export async function torVersion(bin: string): Promise<string> {
  const { stdout } = await exec(bin, ["--version"], { timeout: 15_000, env: torEnv(bin) });
  return stdout.split("\n")[0]!.trim();
}

export interface TorStartOptions {
  bin: string;
  dataDir: string;
  /** How long to wait for "Bootstrapped 100%" (default $QUAYLINE_TOR_BOOTSTRAP_S or 90 s). */
  bootstrapMs?: number;
  /** Default "direct". */
  transport?: TorTransport;
  log?: (l: string) => void;
}
/** How Tor reaches the network: "direct" (normal relays) or "snowflake" (the bridge bundled with the Tor Expert Bundle; looks like
 *  a WebRTC call, so it gets through networks that throttle or block Tor). */
export type TorTransport = "direct" | "snowflake";
export interface RunningTor { proxy: SocksProxy; exitIp: string; bootstrapMs: number; transport?: TorTransport; stop(): Promise<void>; exited(): boolean }

/** torrc lines for the Snowflake bridge from the bundle's pluggable_transports/pt_config.json, or null if this Tor has none
 *  (a system tor from PATH). */
export function snowflakeConfig(bin: string): string[] | null {
  const dir = join(dirname(bin), "pluggable_transports");
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "pt_config.json"), "utf8")) as { pluggableTransports?: Record<string, string>; bridges?: Record<string, string[]> };
    const plugin = cfg.pluggableTransports?.snowflake; const bridges = cfg.bridges?.snowflake;
    if (!plugin || !bridges?.length) return null;
    return [plugin.replace("${pt_path}", dir + "/"), "UseBridges 1", ...bridges.map((b) => `Bridge ${b}`)];
  } catch { return null; }
}

/** Start Tor, wait for it to bootstrap, then ask check.torproject.org through it. Throws (and leaves nothing running) unless it
 *  answers IsTor: true: a SOCKS port that is not Tor is never used. */
export async function startTor(o: TorStartOptions): Promise<RunningTor> {
  mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
  chmodSync(o.dataDir, 0o700);   // tor refuses a DataDirectory others can read
  const transport = o.transport ?? "direct";
  let torrc = "";
  if (transport === "snowflake") {
    const sf = snowflakeConfig(o.bin);
    if (!sf) throw new Error("this Tor has no Snowflake bridge (use the Tor Expert Bundle)");
    torrc = sf.join("\n") + "\n";
  }
  const conf = join(o.dataDir, "torrc.al");
  writeFileSync(conf, torrc);
  const args = [
    "-f", conf, "--ignore-missing-torrc",
    "--SocksPort", "127.0.0.1:auto",      // a free port, read back from the log: never collides with a system tor on 9050
    "--DataDirectory", o.dataDir,           // keeps the consensus between payments: a restart takes seconds, not a full bootstrap
    "--SafeSocks", "1",                    // refuse clients that resolved the name themselves (DNS leak)
    "--ClientOnly", "1",
    "--Log", "notice stdout",
    "--__OwningControllerProcess", String(process.pid),   // tor exits by itself if this process dies
  ];
  const t0 = Date.now();
  const p: ChildProcess = spawn(o.bin, args, { stdio: ["ignore", "pipe", "pipe"], env: torEnv(o.bin) });
  let out = "";
  let exited = false;
  p.once("exit", () => { exited = true; });
  const stop = async () => {
    if (exited || p.exitCode !== null) return;
    await new Promise<void>((r) => { const t = setTimeout(() => { p.kill("SIGKILL"); r(); }, 5000); p.once("exit", () => { clearTimeout(t); r(); }); p.kill("SIGTERM"); });
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let socksPort = 0;
      const limit = o.bootstrapMs ?? Number(process.env.QUAYLINE_TOR_BOOTSTRAP_S ?? 90) * 1000;
      const timer = setTimeout(() => reject(new Error(`Tor did not connect within ${Math.round(limit / 1000)} s (${lastBootstrap(out) ?? "no progress"}); the network may block Tor`)), limit);
      const onData = (d: Buffer) => {
        const s = d.toString();
        out = (out + s).slice(-8000);
        for (const line of s.split("\n")) if (/Bootstrapped \d+%|\[warn\]|\[err\]/.test(line)) o.log?.(line.replace(/^.*?\[(notice|warn|err)\] /, "").trim());
        const m = /Socks listener listening on port (\d+)|Opened Socks listener connection \(ready\) on 127\.0\.0\.1:(\d+)/.exec(out);
        if (m) socksPort = Number(m[1] ?? m[2]);
        if (/Bootstrapped 100%/.test(out) && socksPort) { clearTimeout(timer); resolve(socksPort); }
      };
      p.stdout!.on("data", onData); p.stderr!.on("data", onData);
      p.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Tor exited (code ${code}) before it connected: ${tail(out)}`)); });
      p.once("error", (e) => { clearTimeout(timer); reject(e); });
    });
    const proxy = { host: "127.0.0.1", port };
    // the first circuit right after bootstrap is sometimes slow on a filtering network: up to 3 tries (Tor builds a new circuit each time)
    let check: { IsTor?: boolean; IP?: string } | undefined; let lastErr: unknown;
    for (let i = 0; i < 3 && !check; i++) {
      try { check = (await getJsonViaSocks({ ...proxy, user: `check-${i}` }, TOR_CHECK_URL, { timeoutMs: 30_000 })) as { IsTor?: boolean; IP?: string }; }
      catch (e) { lastErr = e; o.log?.(`Tor check ${i + 1}/3 failed (${(e as Error).message}); retrying on a new circuit`); }
    }
    if (!check) throw new Error(`Tor connected but no circuit worked (${(lastErr as Error)?.message ?? "error"})`);
    if (check.IsTor !== true) throw new Error("the SOCKS port did not route through Tor (check.torproject.org: IsTor is not true)");
    // payment traffic uses its own circuit, separate from the check's; a new Tor start (next payment session) means new circuits too
    return { proxy: { ...proxy, user: `pay-${t0}` }, exitIp: String(check.IP ?? "?"), bootstrapMs: Date.now() - t0, transport, stop, exited: () => exited || p.exitCode !== null };
  } catch (e) { await stop(); throw e; }
}

/** Start Tor the way that works on this network. $QUAYLINE_TOR_BRIDGE: "direct", "snowflake", or "auto" (default). Auto tries the way
 *  that worked last time first (remembered in the data directory), giving direct Tor `directMs` (default $QUAYLINE_TOR_DIRECT_S or 25 s)
 *  before falling back to the Snowflake bridge for the rest of the bootstrap limit. Measured on a campus network that throttles
 *  Tor: direct stuck at 69 % after 4 min, Snowflake 19 s cold and 10 s warm. */
export async function startTorAuto(o: TorStartOptions & { directMs?: number }): Promise<RunningTor> {
  const pref = (process.env.QUAYLINE_TOR_BRIDGE ?? "auto").toLowerCase();
  const limit = o.bootstrapMs ?? Number(process.env.QUAYLINE_TOR_BOOTSTRAP_S ?? 90) * 1000;
  if (pref === "direct" || pref === "snowflake") return startTor({ ...o, transport: pref, bootstrapMs: limit });
  const hasSf = !!snowflakeConfig(o.bin);
  if (!hasSf) return startTor({ ...o, transport: "direct", bootstrapMs: limit });
  const memo = join(o.dataDir, "quayline-transport");
  let last: TorTransport = "direct";
  try { if (readFileSync(memo, "utf8").trim() === "snowflake") last = "snowflake"; } catch { /* first start */ }
  const order: TorTransport[] = last === "snowflake" ? ["snowflake", "direct"] : ["direct", "snowflake"];
  const firstMs = order[0] === "direct" ? (o.directMs ?? Number(process.env.QUAYLINE_TOR_DIRECT_S ?? 25) * 1000) : Math.round(limit * 0.6);
  const t0 = Date.now();
  try {
    const t = await startTor({ ...o, transport: order[0], bootstrapMs: firstMs });
    writeFileSync(memo, order[0]);
    return t;
  } catch (e) {
    o.log?.(`${order[0] === "direct" ? "direct Tor" : "the Snowflake bridge"} did not connect (${(e as Error).message.slice(0, 120)}); trying ${order[1] === "snowflake" ? "the Snowflake bridge" : "direct Tor"}`);
    const rest = Math.max(20_000, limit - (Date.now() - t0));
    const t = await startTor({ ...o, transport: order[1], bootstrapMs: rest });
    writeFileSync(memo, order[1]);
    return { ...t, bootstrapMs: Date.now() - t0 };
  }
}

const lastBootstrap = (s: string) => /.*(Bootstrapped \d+%[^\n]*)/s.exec(s)?.[1]?.trim();
const tail = (s: string) => s.trim().split("\n").slice(-3).join(" | ").slice(0, 400);
