// Starts the whole local stack: anvil Sepolia fork, policy kernel, session daemon, orchestrator (+ optional Vite UIs).
// Does NOT start llama-server (it only checks /health and fails with instructions). Stops every child on exit.
// --no-model: skip the llama-server check (MCP path: the agent replaces the planner; or a Cloud planner via QUAYLINE_CLOUD_PROVIDER, V-025;
//             otherwise /api/chat answers "model not reachable").
//   npx tsx scripts/dev-stack.ts [--ui] [--no-model]      env: QUAYLINE_HOME, QUAYLINE_FORK_PORT (8545), QUAYLINE_PORT (5170), QUAYLINE_USER_ADDRESS, SEPOLIA_RPC_URL,
//   QUAYLINE_CHAT_PORT (5173) / QUAYLINE_APPROVAL_PORT (5174) / QUAYLINE_INTAKE_PORT (5176, the document intake page, V-018) for the Vite UIs + the
//   orchestrator's origin allowlist when the defaults are taken; QUAYLINE_WC_PROJECT_ID (32 hex, dashboard.reown.com) turns on "Other phone
//   wallet (WalletConnect)" in the approval window (V-055; live mode; off without it)
// Window links (DECISIONS V-014): the orchestrator writes a fresh per-window secret 0600 to $QUAYLINE_HOME/run at every start. This
// launcher is the human's side: run it in YOUR terminal and it opens the three windows in the browser with the secret in the
// URL fragment (#k=…), without printing it (--no-open prints the links instead). If stdout is not a terminal it shows neither.
// Whoever launches the stack can read the links, so do not let the agent launch it for you.
// --live: LIVE SEPOLIA (real testnet). MetaMask stays on its default Sepolia RPC and broadcasts real transactions. Requires
//   QUAYLINE_USER_ADDRESS (your MetaMask account); no dev key is generated, nothing is funded. Reads (balances, nonce, fees, the
//   post-signature lookup) come from live Sepolia (QUAYLINE_RPC_URL -> Helios :8547 -> SEPOLIA_RPC_URL / chain.json default); the anvil
//   fork only simulates, unfunded, following the Sepolia head. The session daemon is not started (Mode B is off in live mode).
//   npx tsx scripts/dev-stack.ts --ui --no-model --live
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { liveUserAddress, parseLauncherArgs } from "./liveMode.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");   // decoded: works in folders with spaces
export const LLAMA_URL = process.env.QUAYLINE_LLAMA_URL ?? "http://127.0.0.1:8080";
export const LLAMA_HINT = `llama-server is not reachable at ${LLAMA_URL}/health.
Start it yourself in another terminal (this script never launches it), e.g.:
  ./bin/llama-b12202/llama-server -m models/Qwen3.5-4B-Q4_K_M.gguf --host 127.0.0.1 --port 8080 -c 8192 -t 8 --jinja
(or run Ollama with model qwen3.5-4b-al on 127.0.0.1:11434 as the fallback), then retry.`;

export async function checkModel(): Promise<"llama-server" | "ollama"> {
  const ok = async (u: string) => { try { return (await fetch(u, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; } };
  if (await ok(LLAMA_URL + "/health")) return "llama-server";
  if (await ok((process.env.QUAYLINE_OLLAMA_URL ?? "http://127.0.0.1:11434") + "/api/tags")) return "ollama";
  throw new Error(LLAMA_HINT);
}

function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once("error", () => res(false));
    s.listen(port, "127.0.0.1", () => s.close(() => res(true)));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, f: () => Promise<boolean> | boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await f()) return; } catch { /* retry */ } await sleep(150); }
  throw new Error(`timed out waiting for ${what}`);
}

export interface StackOptions { extraEnv?: Record<string, string>; ui?: boolean; forkPort?: number; orchPort?: number; home?: string; log?: (s: string) => void; keepHome?: boolean; chatPort?: number; approvalPort?: number; intakePort?: number;
  /** false: do not require llama-server/Ollama (MCP agent path only). Default true. */
  model?: boolean;
  /** true: LIVE Sepolia (see the header). Needs QUAYLINE_USER_ADDRESS; never generates a key, funds nothing, no session daemon. Default false. */
  live?: boolean;
  /** true: the children's own startup lines are held back (shown only if the start fails); after startup their errors pass through.
   *  The launcher sets it unless --verbose. Default false: everything goes straight to this terminal. */
  quiet?: boolean }
export interface Stack {
  home: string; forkUrl: string; orchUrl: string; forkPort: number; orchPort: number; chatPort: number; approvalPort: number; intakePort: number;
  /** The session key exists only in fork mode; reading it in live mode throws (Mode B is off there). */
  user: { address: Address; key?: Hex }; sessionAddress: Address; model: string;
  live: boolean;
  /** Live mode: where reads go (source + host), as checked at startup. */
  reads?: string;
  fork: import("../packages/simulator/src/fork.ts").AnvilFork;
  urls: Record<string, string>;
  stop(): Promise<void>;
}

/** Which UI the launcher serves: "web" (default, packages/web) or "classic" (packages/ui). Anything else is refused up front. */
export function uiFlavour(v = process.env.QUAYLINE_UI): "web" | "classic" {
  const f = (v ?? "").trim().toLowerCase();
  if (f === "" || f === "web") return "web";
  if (f === "classic") return "classic";
  throw new Error(`QUAYLINE_UI must be "web" (the default) or "classic" (the first UI, packages/ui); got ${JSON.stringify(v)}`);
}

export async function startStack(o: StackOptions = {}): Promise<Stack> {
  const log = o.log ?? ((s: string) => console.log(s));
  const live = o.live === true;
  if (o.ui) uiFlavour();   // a mistyped QUAYLINE_UI fails before anything starts
  const liveUser = live ? liveUserAddress(process.env.QUAYLINE_USER_ADDRESS) : undefined;   // live: refuse before anything starts
  const model = o.model === false ? "none (agent/MCP path only)" : await checkModel();
  let forkPort = o.forkPort ?? Number(process.env.QUAYLINE_FORK_PORT ?? 8545);
  // default 8545; if some other chain already owns it (and no port was requested) take the next free port instead
  if (!o.forkPort && !process.env.QUAYLINE_FORK_PORT && !(await portFree(forkPort))) {
    for (let p = 8645; p < 8700; p++) if (await portFree(p)) { log(`[stack] :8545 is busy, using :${p} for the fork`); forkPort = p; break; }
  }
  const chatPort = o.chatPort ?? Number(process.env.QUAYLINE_CHAT_PORT ?? 5173);
  const approvalPort = o.approvalPort ?? Number(process.env.QUAYLINE_APPROVAL_PORT ?? 5174);
  const intakePort = o.intakePort ?? Number(process.env.QUAYLINE_INTAKE_PORT ?? 5176);
  if (new Set([chatPort, approvalPort, intakePort]).size !== 3) throw new Error("QUAYLINE_CHAT_PORT, QUAYLINE_APPROVAL_PORT and QUAYLINE_INTAKE_PORT must differ: the chat, approval and document intake windows must be separate origins.");
  if (o.ui) {
    for (const [name, port, envName, def] of [["chat UI", chatPort, "QUAYLINE_CHAT_PORT", 5173], ["approval UI", approvalPort, "QUAYLINE_APPROVAL_PORT", 5174], ["document intake page", intakePort, "QUAYLINE_INTAKE_PORT", 5176]] as const)
      if (!(await portFree(port)))
        throw new Error(`port ${port} (${name}) is already in use${port === def ? " (the default)" : ""}.\n  Pick free ports, e.g.:  QUAYLINE_CHAT_PORT=5183 QUAYLINE_APPROVAL_PORT=5184 QUAYLINE_INTAKE_PORT=5186 make demo\n  (${envName} moves the ${name} and the orchestrator's CORS/approval-origin allowlist together; nothing else is started yet.)`);
  }
  const orchPort = o.orchPort ?? Number(process.env.QUAYLINE_PORT ?? 5170);
  for (const [n, p] of [["anvil fork", forkPort], ["orchestrator", orchPort]] as const)
    if (!(await portFree(p))) throw new Error(`port ${p} (${n}) is already in use. Set ${n === "anvil fork" ? "QUAYLINE_FORK_PORT" : "QUAYLINE_PORT"} to a free port.`);

  // only now, after every port check: a refused start leaves nothing behind
  const madeHome = !o.home && !process.env.QUAYLINE_HOME;   // a throw-away home: removed again if the start fails
  const home = o.home ?? process.env.QUAYLINE_HOME ?? mkdtempSync(join(tmpdir(), "quayline-stack-"));
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  // The vault key must not land in the user's real OS keychain for a throw-away QUAYLINE_HOME: default to the 0600 file backend.
  process.env.QUAYLINE_HOME = home;
  process.env.QUAYLINE_KEYCHAIN ??= "file";
  process.env.PATH = `${join(homedir(), ".foundry", "bin")}:${process.env.PATH}`;
  const forkUrl = `http://127.0.0.1:${forkPort}`;
  const env: NodeJS.ProcessEnv = { ...process.env, DO_NOT_TRACK: process.env.DO_NOT_TRACK || "1", ...(o.extraEnv ?? {}), QUAYLINE_HOME: home, QUAYLINE_KEYCHAIN: process.env.QUAYLINE_KEYCHAIN, QUAYLINE_FORK_URL: forkUrl, QUAYLINE_RPC_URL: forkUrl, QUAYLINE_PORT: String(orchPort), QUAYLINE_CHAT_PORT: String(chatPort), QUAYLINE_APPROVAL_PORT: String(approvalPort), QUAYLINE_INTAKE_PORT: String(intakePort), VITE_QUAYLINE_APPROVAL_PORT: String(approvalPort), VITE_QUAYLINE_ORCH_PORT: String(orchPort),
    // V-055: a WalletConnect project id (dashboard.reown.com) turns on "Other phone wallet (WalletConnect)" in the approval window
    ...(/^[0-9a-f]{32}$/i.test(process.env.QUAYLINE_WC_PROJECT_ID ?? "") ? { VITE_QUAYLINE_WC_PROJECT_ID: process.env.QUAYLINE_WC_PROJECT_ID } : {}) };
  // Live: reads must NOT go to the fork. Keep only an QUAYLINE_RPC_URL the user set (ChainReader's "explicit" choice); otherwise its
  // own order applies (Helios, then SEPOLIA_RPC_URL / chain.json default). Fork mode: only --live may switch the orchestrator.
  if (live) { const explicit = o.extraEnv?.QUAYLINE_RPC_URL ?? process.env.QUAYLINE_RPC_URL; if (explicit) env.QUAYLINE_RPC_URL = explicit; else delete env.QUAYLINE_RPC_URL; env.QUAYLINE_LIVE = "1"; }
  else { delete env.QUAYLINE_LIVE; delete env.QUAYLINE_FORK_UPSTREAM; }
  const children: ChildProcess[] = [];
  // quiet: a child's stdout is dropped; its stderr is held until the stack is up (replayed if the start fails), then passed through
  const held: string[] = [];
  let up = false;
  const out = (): "inherit" | "ignore" => (o.quiet ? "ignore" : "inherit");
  const errOut = (): "inherit" | "pipe" => (o.quiet ? "pipe" : "inherit");
  const watch = (c: ChildProcess) => {
    children.push(c);
    c.stderr?.on("data", (b: Buffer) => { if (up) process.stderr.write(b); else held.push(b.toString()); });
    return c;
  };
  let stopped = false;
  let egress: import("../packages/simulator/src/egress.ts").Egress | undefined;
  const stop = async () => {
    if (stopped) return; stopped = true;
    await fork.stop().catch(() => {});
    await egress?.close().catch(() => {});
    for (const c of children.reverse()) if (c.exitCode === null) c.kill("SIGTERM");
    await Promise.all(children.map((c) => new Promise<void>((r) => { if (c.exitCode !== null) return r(); const t = setTimeout(() => { c.kill("SIGKILL"); r(); }, 3000); c.once("exit", () => { clearTimeout(t); r(); }); })));
  };

  const { AnvilFork } = await import("../packages/simulator/src/fork.ts");
  // V-043: the Tor egress router sits between this machine and the public RPC (anvil's --fork-url, live reads). Direct unless a
  // payment is being prepared with "Use Tor for payments" on; then it starts Tor, sends through it only, and stops it afterwards.
  // QUAYLINE_EGRESS=0 leaves it out (anvil talks to the RPC itself, as before; Tor for payments is then unavailable).
  const { chainConfig } = await import("../packages/simulator/src/paths.ts");
  const upstream = process.env.SEPOLIA_RPC_URL ?? chainConfig.forkUrlDefault;
  if (process.env.QUAYLINE_EGRESS !== "0") {
    const { startEgress } = await import("../packages/simulator/src/egress.ts");
    // a throw-away QUAYLINE_HOME (the default here) would download Tor and bootstrap it cold at every start: keep Tor's binary and cache in
    // ~/.quayline (or $QUAYLINE_TOR_HOME) instead. It holds only Tor's own files (relay list, guards), nothing about the user's wallet.
    const torHome = process.env.QUAYLINE_TOR_HOME ?? (!madeHome ? home : join(homedir(), ".quayline"));
    egress = await startEgress({ upstream, home, torHome, port: Number(process.env.QUAYLINE_EGRESS_PORT ?? 0), log });
    env.QUAYLINE_EGRESS_SOCK = egress.sock; env.QUAYLINE_EGRESS_URL = egress.url;
    log(`[stack] egress ${egress.url} -> ${new URL(upstream).host} (direct; a payment's requests go through Tor unless it is turned off in Settings)`);
    // install Tor now if missing (pinned, sha256-checked bundle) so the first payment does not wait for a download; never fatal
    try {
      const t = await egress.prepare(); log(`[stack] Tor binary ready: ${t.version}`);
      // first start on this machine: fetch Tor's relay list once in the background (then Tor disconnects), so payments connect fast
      const eg = egress;
      if (process.env.QUAYLINE_TOR_CONNECT === "payment" && eg.torCacheCold()) void eg.warmUp().catch((e) => log(`[stack] Tor warm-up failed (${(e as Error).message}); the first payment will try again`));
    }
    catch (e) { log(`[stack] WARNING Tor is not installed (${(e as Error).message.split("\n")[0]}): with "Use Tor for payments" on, payments are refused until it is. Install tor or set QUAYLINE_TOR_BIN, or turn Tor off in Settings.`); }
  }
  const fork = new AnvilFork({ port: forkPort, mode: "latest", forkUrl: egress?.url ?? upstream });
  if (live) env.QUAYLINE_FORK_UPSTREAM = fork.upstream;   // the simulator re-forks the head of this RPC before each simulation
  let reads: string | undefined;
  try {
    if (live) {
      log("[stack] LIVE SEPOLIA mode: real testnet, MetaMask broadcasts real transactions; nothing is funded, faked or signed here");
      const [{ ChainReader }, { chainOptions, describeLiveReads }] = await Promise.all([import("../packages/simulator/src/chainReader.ts"), import("../packages/orchestrator/src/network.ts")]);
      reads = await describeLiveReads(new ChainReader(chainOptions({ QUAYLINE_LIVE: "1" }).reads));
      log(`[stack] ${reads}`);
    }
    log(`[stack] QUAYLINE_HOME=${home}  keychain=${process.env.QUAYLINE_KEYCHAIN}  model=${model}`);
    log(`[stack] starting anvil fork of Sepolia on :${forkPort} ...`);
    // the public RPC sometimes answers 'block not found' for the head while anvil builds genesis: retry
    for (let i = 1; ; i++) { try { await fork.start(); break; } catch (e) { if (i >= 5) throw e; log(`[stack] anvil start failed (${(e as Error).message.split("\n")[0]}); retry ${i}`); await sleep(1500); } }
    // live: no local block is mined (the fork must stay a copy of a real Sepolia block; the simulator follows the head)
    if (!live) for (let i = 0; i < 5; i++) { try { await fork.mine(1); break; } catch { await sleep(1000); } } // head block timestamp = wall clock now (the forked head lags by seconds; period/expiry caveats compare against it)
    log(`[stack] fork head ${fork.forkBlock}`);

    // fresh user account (never an anvil dev account: those carry stranger-set EIP-7702 code on Sepolia)
    let user: Stack["user"];
    if (liveUser) user = { address: liveUser };   // live: the human's own account, no key, nothing funded
    else if (process.env.QUAYLINE_USER_ADDRESS) user = { address: process.env.QUAYLINE_USER_ADDRESS.toLowerCase() as Address };
    else {
      const key = generatePrivateKey(); user = { address: privateKeyToAccount(key).address.toLowerCase() as Address, key };
      mkdirSync(join(home, "dev"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, "dev", "user.key"), key, { mode: 0o600 }); chmodSync(join(home, "dev", "user.key"), 0o600);
    }
    if (!live) {
      await fork.fundEth(user.address, 10n ** 18n * 5n);
      await fork.fundUsdc(user.address, 1000n * 10n ** 6n);
    }

    // seed the encrypted vault: owner account
    const { Vault } = await import("../packages/vault/src/index.ts");
    // quiet: the vault's QUAYLINE_KEYCHAIN=file notice is held like the children's (the launcher chose the file backend; --verbose says so)
    const ce = console.error;
    if (o.quiet) console.error = (...a: unknown[]) => { held.push(a.join(" ") + "\n"); };
    // V-049: a generated key is a demo owner nobody holds in a wallet: the chat window may replace it with the user's own MetaMask
    // account (the new account's signature alone). The account the user switched to on a kept QUAYLINE_HOME stays the account.
    try {
      const v = new Vault();
      const chosen = v.setting("account");
      if (chosen) { user = { address: chosen as Address }; if (!live) { await fork.fundEth(user.address, 10n ** 18n * 5n); await fork.fundUsdc(user.address, 1000n * 10n ** 6n); } }
      else if (!chosen) { const fresh = !v.owner(); v.setOwner(user.address); if (fresh && user.key) v.markOwnerGenerated(); }
      v.close();
    } finally { console.error = ce; }

    // policy kernel
    const kbin = join(ROOT, "kernel", "build", "policy-kernel");
    if (!existsSync(kbin)) throw new Error(`kernel binary missing: ${kbin} (run: make build)`);
    const ksock = join(home, "run", "kernel.sock");
    const k = spawn(kbin, ["--socket", ksock], { env: { ...env, QUAYLINE_KERNEL_SOCK: ksock }, stdio: ["ignore", "ignore", errOut()] });
    watch(k);
    await waitFor("policy-kernel socket", () => existsSync(ksock));
    log(`[stack] policy-kernel on ${ksock}`);

    // session daemon (runs its own private kernel). Live: not started. Its one RPC would serve simulation AND broadcast, and its
    // session key would be funded by an anvil cheat on the fork only, i.e. it would hold no gas on live Sepolia (Mode B is off).
    const ssock = join(home, "run", "session.sock");
    let sessionAddress: Address | undefined;
    if (!live) {
      const sd = spawn(process.execPath, ["--import", "tsx", join(ROOT, "packages/session-daemon/src/daemon.ts")], { env, stdio: ["ignore", out(), errOut()], cwd: ROOT });
      watch(sd);
      await waitFor("session daemon", async () => existsSync(ssock) && (await import("../packages/orchestrator/src/sessionClient.ts")).sessionDaemon.ping());
      const { sessionCall } = await import("../packages/orchestrator/src/sessionClient.ts");
      sessionAddress = (await sessionCall("createSessionKey")).sessionAddress as Address;
      await fork.fundEth(sessionAddress, 10n ** 18n);
      log(`[stack] session daemon on ${ssock}; session key ${sessionAddress}`);
    } else log("[stack] LIVE: session daemon not started (Mode B / standing permissions are off in live mode)");

    // orchestrator
    const orch = spawn(process.execPath, ["--import", "tsx", join(ROOT, "packages/orchestrator/src/main.ts")], {
      env: { ...env, QUAYLINE_ACCOUNT: user.address, QUAYLINE_KERNEL_SOCK: ksock, QUAYLINE_SESSION_SOCK: ssock }, stdio: ["ignore", out(), errOut()], cwd: ROOT,
    });
    watch(orch);
    const orchUrl = `http://127.0.0.1:${orchPort}`;
    await waitFor("orchestrator", async () => (await fetch(orchUrl + "/api/health")).ok);
    const { windowTokenPaths } = await import("../packages/orchestrator/src/windowAuth.ts");
    await waitFor("window tokens", () => Object.values(windowTokenPaths(home)).every((p) => existsSync(p)), 5_000);
    log(`[stack] orchestrator on ${orchUrl}  account ${user.address}`);

    const urls: Record<string, string> = { orchestrator: orchUrl, fork: forkUrl };
    if (o.ui) {
      for (const [name, port, cfg] of [["chat", chatPort, "chat"], ["approval", approvalPort, "approval"], ["intake", intakePort, "intake"]] as const) {
        if (!(await portFree(port))) throw new Error(`port ${port} (${name} UI) became busy; set QUAYLINE_CHAT_PORT / QUAYLINE_APPROVAL_PORT / QUAYLINE_INTAKE_PORT to free ports`);
        // The UI is packages/web (the rebuilt one); QUAYLINE_UI=classic serves the first UI (packages/ui) on the same ports and origins
        const viteConfig = uiFlavour() === "classic" ? `packages/ui/${cfg}/vite.config.ts` : `packages/web/vite.${cfg}.config.ts`;
        const vite = spawn(process.execPath, [join(ROOT, "node_modules/vite/bin/vite.js"), "--config", join(ROOT, viteConfig)], { env, stdio: ["ignore", "ignore", errOut()], cwd: ROOT });
        watch(vite);
        urls[name] = `http://127.0.0.1:${port}`;
      }
      await waitFor("vite UIs", async () => (await fetch(urls.chat!)).ok && (await fetch(urls.approval!)).ok && (await fetch(urls.intake!)).ok, 60_000);
    }
    const sa = sessionAddress;
    return { home, forkUrl, orchUrl, forkPort, orchPort, chatPort, approvalPort, intakePort, user, model, fork, urls, stop, live, reads,
      get sessionAddress(): Address { if (!sa) throw new Error("live mode: no session daemon and no session key (Mode B is off)"); return sa; } };
  } catch (e) {
    await stop();
    if (held.length) process.stderr.write(held.join(""));
    if (madeHome && !o.keepHome) { try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } }
    throw e;
  }
  finally { up = true; }
}

// ---- What the human sees in the terminal --------------------------------------------------------------------------------------
// Default: a short summary, and the three windows open in the browser by themselves. The window secrets (V-014) go straight from
// this process to the browser in the URL fragment; they are not printed, so they are not in the terminal's scrollback either.
// --no-open (or no browser opener): the links are printed instead, as before. --verbose: every technical detail.

const tty = process.stdout.isTTY === true;
const color = tty && !process.env.NO_COLOR;
const paint = (code: string) => (t: string) => (color ? `\x1b[${code}m${t}\x1b[0m` : t);
const bold = paint("1"), dim = paint("2"), green = paint("32"), yellow = paint("33"), red = paint("31");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

interface WindowLink { name: string; what: string; url: string }
async function windowLinks(s: Stack): Promise<WindowLink[]> {
  const { readWindowTokens } = await import("../packages/orchestrator/src/windowAuth.ts");
  const t = readWindowTokens(s.home);
  // the order the tabs open in: the chat window opens last, so it is the one in front
  return [
    { name: "Approvals", what: "the only window that signs; keep it open", url: `http://127.0.0.1:${s.approvalPort}/#k=${t.approval}` },
    { name: "Documents", what: "invoice photos and payment QR codes", url: `http://127.0.0.1:${s.intakePort}/#k=${t.intake}` },
    { name: "Chat", what: "talk to the assistant", url: `http://127.0.0.1:${s.chatPort}/#k=${t.chat}` },
  ];
}

/** Hands a URL to the desktop's browser opener. Resolves false if there is none (no display, SSH) or it fails. */
function openInBrowser(url: string): Promise<boolean> {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return Promise.resolve(false);
  return new Promise((res) => {
    const c = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
    c.once("error", () => res(false));
    c.once("exit", (code) => res(code === 0));
    c.unref();
  });
}

/** Opens the windows, or (--no-open, no opener, not a terminal) says how to reach them. The ONE place the secrets leave this process. */
async function presentWindows(s: Stack, o: { ui: boolean; open: boolean }) {
  const links = await windowLinks(s);
  const port = (u: string) => new URL(u).host;
  if (!o.ui) {
    console.log(`\n  ${bold("Windows")}  ${dim("not served (start with --ui, or run the Vite apps yourself); links with --no-open --ui")}`);
    return;
  }
  let opened = false;
  if (o.open && tty) {
    opened = true;
    for (const l of links) if (!(await openInBrowser(l.url))) { opened = false; break; }
  }
  if (opened) {
    console.log(`\n  ${bold("Opened in your browser")}`);
    for (const l of [...links].reverse()) console.log(`    ${green("●")} ${l.name.padEnd(10)} ${dim(port(l.url).padEnd(16))} ${l.what}`);
    console.log(dim("    Closed a tab? Restart, or run with --no-open to get the links (they change every start)."));
    return;
  }
  if (!tty) {
    const { windowTokenPaths } = await import("../packages/orchestrator/src/windowAuth.ts");
    const p = windowTokenPaths(s.home);
    console.log("\n  Window links not shown: this is not a terminal (an agent or a log may be reading it). Run the launcher in your own terminal.");
    console.log(dim(`  Or build them: <origin>/#k=<contents of ${p.approval} | ${p.intake} | ${p.chat}>`));
    return;
  }
  console.log(`\n  ${bold("Open these in your browser")}${o.open ? dim("  (could not open a browser from here)") : ""}`);
  for (const l of [...links].reverse()) console.log(`    ${l.name.padEnd(10)} ${l.url}\n    ${" ".repeat(10)} ${dim(l.what)}`);
  console.log(dim("    Private to you and new every start: do not paste them into an agent, a chat or a ticket."));
}

function printSummary(s: Stack, o: { ui: boolean; verbose: boolean; contacts?: string[] | string }) {
  const network = s.live ? red("LIVE Sepolia — real testnet transactions") : "local Sepolia fork";
  console.log(`\n  ${green("✓")} ${bold("Quayline is running")}  ${dim("·")}  ${network}  ${dim("·")}  model: ${s.model}`);
  console.log(`\n  ${bold("Account")}    ${short(s.user.address)}  ${dim(s.live ? "your own Sepolia balances (needs Sepolia ETH for gas)" : "5 ETH + 1000 USDC on the fork")}`);
  if (o.contacts) console.log(`  ${bold("Contacts")}   ${Array.isArray(o.contacts) ? o.contacts.join(", ") : yellow(o.contacts)}`);
  if (o.ui) {
    if (s.live) console.log(`  ${bold("MetaMask")}   keep the built-in Sepolia network and select ${short(s.user.address)}. Do not add the fork.`);
    else console.log(`  ${bold("MetaMask")}   network "Sepolia fork (local)"  ·  RPC ${s.forkUrl}  ·  chain 11155111  ${dim("(first time: --verbose)")}`);
  }
  if (!o.verbose) return;
  console.log(dim("\n  Details"));
  console.log(`    orchestrator API   ${s.orchUrl}`);
  if (s.live) {
    console.log(`    reads              ${(s.reads ?? "live Sepolia").replace(/^LIVE Sepolia: reads /, "").replace(/; simulation on.*$/, "")}`);
    console.log(`    simulation fork    ${s.forkUrl}  (local anvil, unfunded, re-forked at the Sepolia head before each simulation; NOT a wallet network)`);
    console.log("    Mode B             off in live mode (no session daemon / session key; standing permissions are refused)");
    console.log("    after you confirm  the approval window waits for the transaction to be mined (up to 180 s)");
  } else {
    console.log(`    anvil fork         ${s.forkUrl}  (chain id 11155111)`);
    console.log(`    session key        ${s.sessionAddress}`);
    if (o.ui) {
      console.log(`    fork blocks        an empty block every ${DEMO_BLOCK_EVERY_MS / 1000} s, so MetaMask sees each transaction confirm`);
      console.log("    MetaMask setup     add a CUSTOM network (not an extra RPC on the built-in Sepolia, or MetaMask looks transactions up");
      console.log(`                       on real Sepolia and stays on "Sending"): "Sepolia fork (local)", RPC ${s.forkUrl}, chain id 11155111, ETH.`);
      console.log("                       export QUAYLINE_USER_ADDRESS=<your account> before starting to fund your own account. After a restart:");
      console.log("                       MetaMask Settings -> Advanced -> Clear activity tab data (the fork starts with fresh nonces).");
    }
  }
  console.log(`    user account       ${s.user.address}`);
  console.log(`    QUAYLINE_HOME            ${s.home}`);
  if (process.env.QUAYLINE_KEYCHAIN === "file") console.log(`    keys               0600 files under QUAYLINE_HOME, not the OS keychain (development only)`);
}

/** MetaMask tracks a transaction by polling for new blocks; an anvil fork mines only when a transaction arrives, so after the
 *  user's own payment the chain stops and MetaMask can sit on "Sending" although the transaction was mined. In the browser demo
 *  (--ui, local fork) an empty block every few seconds keeps it moving. Transactions still mine at once; tests never use --ui. */
export const DEMO_BLOCK_EVERY_MS = 4000;
function keepForkMoving(forkUrl: string): () => void {
  const t = setInterval(() => {
    void fetch(forkUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_mine", params: [] }) }).catch(() => {});
  }, DEMO_BLOCK_EVERY_MS);
  t.unref();
  return () => clearInterval(t);
}

/** The demo address book (--contacts, local fork only): synthetic people at synthetic addresses, saved through the normal contacts
 *  route with the chat window's token, exactly as the user would add them in Settings. Two Bobs on purpose (clarification demo).
 *  The document-intake fixtures pay an address that is NOT here on purpose ("first payment to this address"). */
export const DEMO_CONTACTS: readonly { label: string; address: Address }[] = [
  { label: "Alice", address: "0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d" },
  { label: "Bob Kumar", address: "0x2222222222222222222222222222222222222222" },
  { label: "Bob Lee", address: "0x3333333333333333333333333333333333333333" },
  { label: "Carol Mendes", address: "0x5555555555555555555555555555555555555555" },
  { label: "Cafe", address: "0x4444444444444444444444444444444444444444" },
];
async function seedDemoContacts(s: Stack): Promise<string[]> {
  const { readWindowTokens } = await import("../packages/orchestrator/src/windowAuth.ts");
  const token = readWindowTokens(s.home).chat;
  const saved: string[] = [];
  for (const c of DEMO_CONTACTS) {
    const r = await fetch(`${s.orchUrl}/api/contacts`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${s.chatPort}`, "x-quayline-token": token }, body: JSON.stringify(c) });
    if (!r.ok) throw new Error(`could not save demo contact ${c.label}: HTTP ${r.status}`);
    saved.push(c.label);
  }
  return saved;
}

async function main() {
  const { ui, model, live, contacts, open, verbose } = parseLauncherArgs(process.argv.slice(2));
  let stopMining = () => {};
  let s: Stack;
  // Progress: one line per step, or every [stack] line with --verbose. Warnings (a busy port, a retry) always show.
  const log = verbose ? (m: string) => console.log(m) : (m: string) => {
    const t = m.replace(/^\[stack\] /, "");
    if (/busy|retry|fail|LIVE SEPOLIA/i.test(t)) console.log(`  ${yellow("!")} ${t}`);
    else {
      const step = /^starting anvil/.test(t) ? "Sepolia fork" : /^policy-kernel/.test(t) ? "policy kernel" : /^session daemon/.test(t) ? "session key" : /^orchestrator/.test(t) ? "orchestrator" : "";
      if (step && tty) console.log(dim(`  · ${step}`));
    }
  };
  const tempHome = !process.env.QUAYLINE_HOME;   // startStack makes a throw-away home under /tmp: remove it again on the way out
  console.log(`\n  ${bold("Starting Quayline")}${live ? red("  (LIVE Sepolia)") : ""} ${dim("…")}`);
  try { s = await startStack({ ui, model, live, log, quiet: !verbose }); } catch (e) { console.error(`\n  ${red("✗")} ${(e as Error).message}`); process.exit(1); }
  let saved: string[] | string | undefined;
  if (contacts && s.live) saved = "not added (the demo address book is for the local fork only; add your own in Contacts)";
  else if (contacts) { try { saved = await seedDemoContacts(s); } catch (e) { saved = (e as Error).message; } }
  if (ui && !s.live) stopMining = keepForkMoving(s.forkUrl);
  printSummary(s, { ui, verbose, contacts: saved });
  await presentWindows(s, { ui, open });
  console.log(dim(`\n  Ctrl-C stops everything.${verbose ? "" : "  More detail: --verbose"}\n`));
  let leaving = false;
  const bye = async () => {
    if (leaving) return; leaving = true;
    stopMining(); await s.stop();
    if (tempHome) { try { rmSync(s.home, { recursive: true, force: true }); } catch { /* best effort */ } }
    process.exit(0);
  };
  process.on("SIGINT", bye); process.on("SIGTERM", bye); process.on("SIGHUP", bye);   // SIGHUP: the terminal was closed
  await new Promise(() => {});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void main();
