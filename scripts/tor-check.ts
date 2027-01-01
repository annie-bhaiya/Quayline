// Real-Tor check of the egress router (DECISIONS V-043, docs/TOR_PAYMENTS.md), without the rest of the stack:
//   1. a request with no payment open (direct), 2. a payment window (Tor starts, is verified, requests go through it),
//   3. the window closes and Tor stops after the idle grace, 4. a second payment reconnects from the warm cache.
//   npx tsx scripts/tor-check.ts [--idle 8] [--rpc https://ethereum-sepolia-rpc.publicnode.com]
// Uses $QUAYLINE_TOR_HOME (default ~/.quayline) for Tor's binary and cache, installing Tor there if it is missing.
import { homedir } from "node:os";
import { join } from "node:path";
import { startEgress } from "../packages/simulator/src/egress.ts";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d; };
const idleS = Number(arg("--idle", "8"));
const upstream = arg("--rpc", process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com");
const torHome = process.env.QUAYLINE_TOR_HOME ?? join(homedir(), ".quayline");
const t = () => new Date().toISOString().slice(11, 19);
const say = (...a: unknown[]) => console.log(t(), ...a);

const e = await startEgress({ upstream, home: torHome, torHome, controlSock: join(torHome, "run", "tor-check.sock"), idleMs: idleS * 1000,
  log: (l) => { if (!/Bootstrapped [1-9]\d?%/.test(l)) say(l); } });
const rpc = async (m: string) => {
  const t0 = Date.now();
  const j = (await (await fetch(e.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: [] }) })).json()) as { result?: unknown; error?: { message: string } };
  return `${m} -> ${JSON.stringify(j.result ?? j.error?.message)} (${Date.now() - t0} ms)`;
};
let ok = true;
try {
  say("1. no payment open:", await rpc("eth_blockNumber"));
  await e.prepare();
  let t0 = Date.now();
  const l = await e.lease("tor-check");
  say(`2. payment window open after ${Date.now() - t0} ms (Tor started now: ${l.startedNow}, exit ${l.exitIp})`);
  for (let i = 0; i < 4; i++) say("   through Tor:", await rpc(i % 2 ? "eth_chainId" : "eth_blockNumber"));
  if (e.status().counts.torFailed) { ok = false; say(`   ${e.status().counts.torFailed} request(s) through Tor failed (refused, not sent directly)`); }
  e.release(l.id);
  say(`3. window closed; waiting ${idleS + 2} s for the idle stop`);
  await new Promise((r) => setTimeout(r, (idleS + 2) * 1000));
  const st = e.status();
  say(`   Tor is now: ${st.tor}; requests direct ${st.counts.direct}, through Tor ${st.counts.tor}, failed ${st.counts.torFailed}`);
  if (st.tor !== "off") ok = false;
  t0 = Date.now();
  const l2 = await e.lease("tor-check-2");
  say(`4. second payment: Tor connected again in ${Date.now() - t0} ms (exit ${l2.exitIp})`);
  say("   through Tor:", await rpc("eth_blockNumber"));
  e.release(l2.id);
} catch (err) { ok = false; say("FAILED:", (err as Error).message); }
finally { await e.close(); }
say(ok ? "tor-check: OK" : "tor-check: FAILED");
process.exit(ok ? 0 : 1);
