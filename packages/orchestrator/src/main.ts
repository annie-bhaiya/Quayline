// Wires the real components. Run: npx tsx packages/orchestrator/src/main.ts
// Env: QUAYLINE_HOME, QUAYLINE_FORK_URL (default http://127.0.0.1:8545), QUAYLINE_ACCOUNT (user account), QUAYLINE_PORT (5170),
//      QUAYLINE_KERNEL_SOCK, QUAYLINE_SESSION_SOCK, QUAYLINE_LLAMA_URL, QUAYLINE_OLLAMA_URL.
//      QUAYLINE_LIVE=1 (+ QUAYLINE_FORK_UPSTREAM): live Sepolia, see network.ts. Set by `scripts/dev-stack.ts --live`, never needed by hand.
// Window secrets (windowAuth.ts, V-014): fresh at every start, written 0600 to $QUAYLINE_HOME/run/{approval,chat}.token, removed on exit.
// This process never prints them (only their file paths); the stack launcher shows the human the window URLs.
// Document intake (V-018): the local reader packages/doc-reader (no network) is injected into the pipeline; QUAYLINE_INTAKE_PORT (5176) is the
// intake page's origin. Document slots live in memory only and are wiped on SIGINT / SIGTERM.
import { filterStateText, privacyConfigFromEnv, privacySidecar } from "./privacyLayer.ts";
import { CloudSlot, cloudConfigFromEnv, cloudConfigFromSetup, type CloudConfig, type CloudSetup } from "./cloud.ts";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { KernelClient, alHome, optOutOfSdkAnalyticsNode } from "../../shared/src/index.ts";
import type { Address } from "../../shared/src/index.ts";
import { CLOUD_MODEL_ACCOUNT, Vault, accountClaimMessage, deleteSecret, getSecret, ownerChangeMessage, setSecret } from "../../vault/src/index.ts";
import { readDocument, readPaymentRequest, shutdown as readerShutdown } from "../../doc-reader/src/index.ts";
import { AUDIT_KEY_ACCOUNT, AuditLogger } from "./audit.ts";
import { LlmClient, LlmPlanner, LlmReader } from "./llm.ts";
import { chainDeps, describeLiveReads } from "./network.ts";
import { torConnectMode, torEgressFromEnv } from "./torEgress.ts";
import { Pipeline } from "./pipeline.ts";
import { SwapReader } from "../../simulator/src/swapSim.ts";
import { HistoryService } from "./history/service.ts";
import { Scheduler } from "./scheduler.ts";
import { nowSec } from "./util.ts";
import { createApiServer, listen } from "./server.ts";
import { sessionDaemon } from "./sessionClient.ts";
import { newWindowTokens, removeWindowTokens, windowTokenPaths, writeWindowTokens } from "./windowAuth.ts";

export async function main() {
  // no usage events from MetaMask's Smart Accounts Kit (DECISIONS residual risks; shared/src/doNotTrack.ts); DO_NOT_TRACK=0 keeps them
  optOutOfSdkAnalyticsNode();
  // fork mode: Simulator + reads on the fork at QUAYLINE_FORK_URL. QUAYLINE_LIVE=1 (dev-stack --live): reads from live Sepolia, Mode B off (network.ts).
  const { live, simulator, chain, forkUrl } = chainDeps();
  if (live) console.log(await describeLiveReads(chain));
  const vault = new Vault();
  const kernel = new KernelClient();
  const llm = new LlmClient();
  // optional cloud planner (V-025): only if the user started the stack with QUAYLINE_CLOUD_PROVIDER; a bad config stops the start
  // V-050: or one the user set up in the chat window earlier (kept in the OS keychain with its key). The env one wins.
  const cloud = new CloudSlot({ log: (l) => process.stderr.write(l + "\n") });
  const cloudCfg = cloudConfigFromEnv();
  if (cloudCfg) cloud.set(cloudCfg, "env");
  else {
    const kept = getSecret(CLOUD_SECRET);
    if (kept) { try { cloud.set(cloudConfigFromSetup(JSON.parse(kept) as CloudSetup), "ui"); } catch (e) { console.error(`cloud model kept from an earlier setup is not usable (${(e as Error).message}); set it up again in Privacy and data`); } }
  }
  const ci = cloud.info();
  if (ci) console.log(`cloud model available (off until chosen in Settings): ${ci.provider} ${ci.model} @ ${ci.host} (${cloud.source() === "env" ? "from QUAYLINE_CLOUD_PROVIDER" : "set up in the chat window"})`);
  // the Python privacy layer in front of a planner that gets placeholders (V-026, V-027): the Cloud model, or the local model with
  // "Send personal data to the local model" off. With a cloud model it starts now in the background; otherwise on the first such turn.
  const privacy = privacySidecar(privacyConfigFromEnv(), (l) => process.stderr.write(`[privacy] ${l}\n`));
  if (!privacy) console.log("privacy filter: off (QUAYLINE_PRIVACY_LAYER=off)");
  else if (cloud.available() || vault.setting("personal_data_to_local_model") === "0") void privacy.start().then(() => console.log(`privacy filter: ${filterStateText(privacy.status())}`));
  // V-040 keyed audit chain: a per-install random key in the OS keychain next to the vault key (not derived from it; delete-all keeps it)
  const stored = getSecret(AUDIT_KEY_ACCOUNT);
  const auditKey: string = stored && /^[0-9a-f]{64}$/.test(stored) ? stored : randomBytes(32).toString("hex");
  if (auditKey !== stored) setSecret(AUDIT_KEY_ACCOUNT, auditKey);
  const audit = new AuditLogger(alHome(), undefined, { key: Buffer.from(auditKey, "hex") });
  const chainId = 11155111;
  const account = (): Address => {
    // V-049: an account the user switched to in the chat window wins over the launcher's QUAYLINE_ACCOUNT
    const a = vault.setting("account") ?? process.env.QUAYLINE_ACCOUNT ?? vault.owner();
    if (!a) throw new Error("no account configured: set QUAYLINE_ACCOUNT, the vault 'account' setting or the vault owner");
    return a.toLowerCase() as Address;
  };
  // a vault left on Cloud from an earlier start with a cloud model: back to Local, so a message never fails for a missing config
  if (!cloud.available() && vault.setting("remote_model") === "1") { vault.setSetting("remote_model", "0"); console.log("no cloud model configured this start: model set back to Local"); }
  // V-043: the stack's Tor egress (scripts/dev-stack.ts). Payment steps go through Tor unless the user turned it off in Settings.
  const tor = torEgressFromEnv();
  const torMode = torConnectMode();
  // V-045: wallet history + NFTs from Blockscout (direct, or through the Tor egress when the user chose that; never direct then)
  const history = new HistoryService({ vault, audit, account, ...(tor ? { tor } : {}) });
  const pipeline = new Pipeline({
    kernel, simulator, chain, vault, planner: new LlmPlanner(llm, cloud), reader: new LlmReader(llm), audit, account, chainId, sessionDaemon: live ? undefined : sessionDaemon,
    docReader: { readDocument, readPaymentRequest }, ...(privacy ? { privacy } : {}), ...(tor ? { tor } : {}), history,
    // V-047: quotes, allowances and token metadata on the local fork; in live mode from the live read RPC (the fork would be stale)
    swap: live ? new SwapReader((await chain.source()).url, { liveRead: true }) : new SwapReader(forkUrl),
  });
  // V-043: connect Tor now (in the background) when it is on and QUAYLINE_TOR_CONNECT is "app" (default), so payments do not wait for it
  if (tor) {
    const on = pipeline.torForPayments();
    console.log(`Tor for payments: ${on ? "on" : "off in Settings"}; ${torMode === "app" ? (on ? "connecting now and kept connected while the app runs" : "not connected") : "connects only while a payment is prepared"}; only payment requests go through it`);
    if (torMode === "app" && on) void tor.keep(true).catch((e) => console.error(`Tor: ${(e as Error).message}`));
  } else console.log("Tor for payments: not available in this start (no QUAYLINE_EGRESS_SOCK)");
  const home = alHome();
  const windowTokens = newWindowTokens();
  writeWindowTokens(home, windowTokens);
  const server = createApiServer({
    pipeline, vault, audit, chain, kernel, simulator, windowTokens, ...(tor ? { tor } : {}), history,
    // V-050: set up, test and remove the cloud model from the chat window. Stored in the OS keychain (the key is a secret).
    cloudModel: {
      info: () => cloud.info(), source: () => cloud.source(),
      async set(x: unknown, test: boolean) {
        if (cloud.source() === "env") return { ok: false, reason: "this start uses the cloud model set with QUAYLINE_CLOUD_PROVIDER; restart without it to set one up here" };
        let cfg: CloudConfig;
        try { cfg = cloudConfigFromSetup(x as CloudSetup); } catch (e) { return { ok: false, reason: (e as Error).message }; }
        if (test) {
          try { await cloud.candidate(cfg).chatJson([{ role: "system", content: "Answer with JSON only." }, { role: "user", content: "Reply with ok set to true." }], { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false }, "setup_test"); }
          catch (e) { return { ok: false, reason: `the test request failed: ${(e as Error).message.slice(0, 300)}` }; }
        }
        const s = x as CloudSetup;
        setSecret(CLOUD_SECRET, JSON.stringify({ provider: cfg.provider, model: cfg.model, apiKey: cfg.apiKey, ...(s.baseUrl ? { baseUrl: cfg.baseUrl } : {}), ...(cfg.effort ? { effort: cfg.effort } : {}) }));
        cloud.set(cfg, "ui");
        if (privacy && !privacy.attempted()) void privacy.start().catch(() => {});
        return { ok: true };
      },
      clear() {
        if (cloud.source() !== "ui") return { ok: false, reason: cloud.source() === "env" ? "set with QUAYLINE_CLOUD_PROVIDER at start: restart without it" : "no cloud model is set up" };
        deleteSecret(CLOUD_SECRET); cloud.clear(); vault.setSetting("remote_model", "0");
        return { ok: true };
      },
      // delete-all already removed the keychain entry (vault deleteAllData); a model set with QUAYLINE_CLOUD_PROVIDER stays for this run
      forget() { if (cloud.source() === "ui") cloud.clear(); },
    },
    // V-049: switch the account from the chat window. On the local fork the new account can get the launcher's test funds.
    account: {
      live, ownerGenerated: () => vault.ownerGenerated(), claimMessage: accountClaimMessage, ownerChangeMessage,
      switchAccount: (a, claim, ownerSig) => vault.switchAccount(a as Address, claim as `0x${string}`, ownerSig as `0x${string}` | undefined),
      ...(live ? {} : { fund: (a: string) => fundOnFork(forkUrl, a as Address, vault.policy().tokens), forkRpc: forkUrl }),
    },
    privacyFilter: () => (!privacy ? "off" : privacy.attempted() ? filterStateText(privacy.status()) : "not started yet (it starts the first time a message needs it)"),
    modelHealthy: async () => { const h = await llm.health(); return h.llama || h.ollama; },
    sessionDaemonHealthy: live ? async () => false : () => sessionDaemon.ping(),
  });
  // Retention (README "What we store and why"): the vault already applied it on open; repeat daily while running.
  const retain = () => { try { vault.applyRetention(); audit.prune(Number(vault.setting("audit_retention_days") ?? 30) || 30); } catch (e) { console.error(`retention: ${(e as Error).message}`); } };
  retain();
  const retentionTimer = setInterval(retain, 24 * 3600_000); retentionTimer.unref();
  // V-028 / V-052: settle approved payments the window never reported (and V-054's watched ones) without waiting for the next payment
  const reconcileTimer = setInterval(() => { void pipeline.reconcileNow().catch(() => undefined); }, 15_000); reconcileTimer.unref();
  let port: number;
  try { port = await listen(server, Number(process.env.QUAYLINE_PORT ?? 5170)); }
  catch (e) { clearInterval(retentionTimer); clearInterval(reconcileTimer); removeWindowTokens(home, windowTokens); throw e; }
  const tp = windowTokenPaths(home);
  console.log(`orchestrator listening on http://127.0.0.1:${port}`);
  console.log(`window tokens (new this start, 0600): ${tp.approval}, ${tp.chat} and ${tp.intake}; open each window at its URL + "#k=<file contents>" (scripts/dev-stack.ts shows the URLs)`);
  // Scheduled payments (budgets/scheduler decision, V-028). Off in live mode (no session daemon there) and with QUAYLINE_SCHEDULER=0.
  const scheduler = !live && process.env.QUAYLINE_SCHEDULER !== "0" ? new Scheduler({ vault, pipeline, audit, now: nowSec }) : null;
  scheduler?.start(Math.max(5, Number(process.env.QUAYLINE_SCHEDULER_TICK_S ?? 30)) * 1000);
  process.on("exit", () => { pipeline.wipeDocuments(); removeWindowTokens(home, windowTokens); });
  const bye = () => {
    scheduler?.stop();
    clearInterval(retentionTimer); clearInterval(reconcileTimer);
    pipeline.wipeDocuments();
    server.close(); vault.close(); kernel.close();
    void Promise.allSettled([readerShutdown(), privacy?.close()]).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", bye); process.on("SIGTERM", bye);
}

/** V-050: the OS keychain entry for a cloud model set up in the chat window (provider, model, base URL, key). */
const CLOUD_SECRET = CLOUD_MODEL_ACCOUNT;

/** V-049: the launcher's test funds (5 ETH, 1000 of each listed token) on the LOCAL FORK only, through anvil's cheat calls. */
async function fundOnFork(forkUrl: string, account: Address, tokens: readonly { symbol: string; address: string; decimals: number }[]) {
  const { AnvilFork } = await import("../../simulator/src/fork.ts");
  const fork = new AnvilFork({ port: Number(new URL(forkUrl).port || 8545) });
  await fork.fundEth(account, 5n * 10n ** 18n);
  const funded: string[] = [];
  for (const t of tokens) {
    if (/^0x0{40}$/i.test(t.address)) continue;
    try { await fork.fundUsdc(account, 1000n * 10n ** BigInt(t.decimals), t.address as Address); funded.push(`1000 ${t.symbol}`); } catch { /* a token without a findable balance slot stays unfunded */ }
  }
  return { eth: "5", tokens: funded };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().catch((e) => { console.error(e.message); process.exit(1); });
