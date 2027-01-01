// Helios light-client manager (a16z/helios v0.12.0). Downloads the official release into $QUAYLINE_HOME/bin,
// verifies it runs, and starts it for Sepolia. Helios verifies every execution response against
// the beacon-chain consensus, so the upstream execution RPC is untrusted for reads.
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { alHome, chainConfig } from "./paths.ts";
import { rpcCall, sleep } from "./rpc.ts";

const exec = promisify(execFile);
export const HELIOS_VERSION = "0.12.0";
export const HELIOS_ASSET = "helios_linux_amd64.tar.gz";
export const DEFAULT_HELIOS_PORT = 8547;
/** Public Sepolia consensus (beacon) endpoint that serves light_client/bootstrap (publicnode's does not). */
export const DEFAULT_SEPOLIA_CONSENSUS = "https://lodestar-sepolia.chainsafe.io";

export function heliosBinPath(): string { return join(alHome(), "bin", "helios"); }

async function download(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
  const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Ensure the helios binary exists and runs. Returns the path. Throws (with a clear message) if the download
 * or execution is not possible; callers (chainReader) then fall back to the local fork.
 */
export async function ensureHeliosBinary(): Promise<string> {
  const bin = heliosBinPath();
  if (existsSync(bin)) { try { await heliosVersion(bin); return bin; } catch { /* re-download */ } }
  mkdirSync(join(alHome(), "bin"), { recursive: true });
  const direct = `https://github.com/a16z/helios/releases/download/${HELIOS_VERSION}/${HELIOS_ASSET}`;
  let buf: Buffer | undefined;
  const errs: string[] = [];
  const looksGzip = (b: Buffer) => b.length > 1_000_000 && b[0] === 0x1f && b[1] === 0x8b;
  try { const b = await download(direct); if (looksGzip(b)) buf = b; else errs.push(`direct: not a tarball (${b.length} bytes)`); } catch (e) { errs.push(`direct: ${e}`); }
  if (!buf) {
    // The github.com download redirector can return 504s; the REST asset endpoint is more reliable.
    try {
      const rel = JSON.parse((await download(`https://api.github.com/repos/a16z/helios/releases/tags/${HELIOS_VERSION}`, { accept: "application/json" })).toString()) as { assets: { name: string; url: string }[] };
      const a = rel.assets.find((x) => x.name === HELIOS_ASSET);
      if (!a) throw new Error("asset not listed");
      const b = await download(a.url, { accept: "application/octet-stream" });
      if (looksGzip(b)) buf = b; else errs.push(`api: not a tarball (${b.length} bytes)`);
    } catch (e) { errs.push(`api: ${e}`); }
  }
  if (!buf) throw new Error(`could not download helios ${HELIOS_VERSION}: ${errs.join("; ")}`);
  const tgz = join(alHome(), "bin", HELIOS_ASSET);
  writeFileSync(tgz, buf);
  await exec("tar", ["xzf", tgz, "-C", join(alHome(), "bin"), "helios"]);
  rmSync(tgz, { force: true });
  chmodSync(bin, 0o755);
  await heliosVersion(bin); // verifies it executes
  return bin;
}

export async function heliosVersion(bin: string): Promise<string> {
  const { stdout } = await exec(bin, ["--version"], { timeout: 15_000 });
  await exec(bin, ["--help"], { timeout: 15_000 });
  return stdout.trim();
}

export interface HeliosOptions {
  /** Untrusted execution RPC; Helios verifies its answers. Default $SEPOLIA_RPC_URL or chain.json default. */
  executionRpc?: string;
  consensusRpc?: string;
  port?: number;
  dataDir?: string;
  readyTimeoutMs?: number;
}

export class Helios {
  readonly port: number;
  private proc?: ChildProcess;
  private logBuf = "";
  constructor(private opts: HeliosOptions = {}) { this.port = opts.port ?? DEFAULT_HELIOS_PORT; }
  get url(): string { return `http://127.0.0.1:${this.port}`; }
  get log(): string { return this.logBuf; }

  async start(): Promise<void> {
    const bin = await ensureHeliosBinary();
    const consensus = this.opts.consensusRpc ?? DEFAULT_SEPOLIA_CONSENSUS;
    const exeRpc = this.opts.executionRpc ?? process.env[chainConfig.forkUrlEnv] ?? chainConfig.forkUrlDefault;
    const dataDir = this.opts.dataDir ?? join(alHome(), "helios");
    mkdirSync(dataDir, { recursive: true });
    // Weak-subjectivity checkpoint: latest finalized block root from the consensus endpoint.
    const hdr = JSON.parse((await download(`${consensus}/eth/v1/beacon/headers/finalized`)).toString()) as { data: { root: string } };
    const p = spawn(bin, ["ethereum", "--network", "sepolia", "--execution-rpc", exeRpc, "--consensus-rpc", consensus,
      "--checkpoint", hdr.data.root, "--rpc-bind-ip", "127.0.0.1", "--rpc-port", String(this.port), "--data-dir", dataDir], { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = p;
    let exited = false;
    const onData = (d: Buffer) => { this.logBuf = (this.logBuf + d.toString()).slice(-6000); };
    p.stdout!.on("data", onData); p.stderr!.on("data", onData);
    p.on("exit", () => { exited = true; });
    const deadline = Date.now() + (this.opts.readyTimeoutMs ?? 90_000);
    while (Date.now() < deadline) {
      if (exited) throw new Error(`helios exited: ${this.logBuf.replace(/\x1b\[[0-9;]*m/g, "").slice(-400)}`);
      if (await heliosHealthy(this.url)) return;
      await sleep(1000);
    }
    await this.stop();
    throw new Error("helios did not become synced in time");
  }

  async stop(): Promise<void> {
    const p = this.proc; this.proc = undefined;
    if (!p || p.exitCode !== null) return;
    await new Promise<void>((res) => {
      const t = setTimeout(() => p.kill("SIGKILL"), 3000);
      p.once("exit", () => { clearTimeout(t); res(); });
      p.kill("SIGTERM");
    });
  }
}

/** True if a Helios (or any) JSON-RPC at url answers eth_blockNumber without an "out of sync" error. */
export async function heliosHealthy(url: string): Promise<boolean> {
  try { await rpcCall(url, "eth_blockNumber", [], 2500); return true; } catch { return false; }
}
