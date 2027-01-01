#!/usr/bin/env node
// check_tx: compare what the orchestrator PREPARED for an approval with what the wallet MINED.
//   node check_tx.mjs <approvalId | txHash> [txHash]          (both are 0x + 64 hex; the script finds out which is which)
// Settings come from $WALLET_TESTING_HOME/current.env (default $HOME/wallet-testing/current.env, written by start-fork.sh /
// start-live.sh): QUAYLINE_HOME, RPC, ORCH, APPROVAL_ORIGIN, SCAN_BLOCKS (how far back to look for a tx from the account when no hash is
// known), MIN_BLOCK (fork: never scan below the fork's first block). Environment variables of the same name win.
// Read-only: GET requests to the orchestrator (approval-window token read from $QUAYLINE_HOME/run/approval.token, never printed), JSON-RPC reads,
// and the audit log files. Writes only $WALLET_TESTING_HOME/prepared.jsonl (a cache of prepared txs, so data survives a stack restart).
import { readFileSync, existsSync, readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const WT = process.env.WALLET_TESTING_HOME || join(homedir(), "wallet-testing");
const envFile = join(WT, "current.env");
const fileEnv = existsSync(envFile) ? Object.fromEntries(readFileSync(envFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) : {};
const E = (k, d) => process.env[k] ?? fileEnv[k] ?? d;
const QUAYLINE_HOME = E("QUAYLINE_HOME"), RPC = E("RPC", "http://127.0.0.1:8545"), ORCH = E("ORCH", "http://127.0.0.1:5170"), APPROVAL_ORIGIN = E("APPROVAL_ORIGIN", "http://127.0.0.1:5174"), SCAN = Number(E("SCAN_BLOCKS", "300"));
const H32 = /^0x[0-9a-fA-F]{64}$/;
const args = process.argv.slice(2).filter((a) => H32.test(a)).map((a) => a.toLowerCase());
if (!QUAYLINE_HOME || !args.length) { console.error("usage: check_tx.sh <approvalId | txHash> [txHash]   (start a stack first: start-fork.sh or start-live.sh)"); process.exit(2); }

const tokenPath = join(QUAYLINE_HOME, "run", "approval.token");
const token = existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : null;
async function api(path) {
  if (!token) return { status: 0, body: null };
  const r = await fetch(ORCH + path, { headers: { "x-quayline-token": token, origin: APPROVAL_ORIGIN } }).catch(() => null);
  if (!r) return { status: 0, body: null };
  return { status: r.status, body: r.ok ? await r.json() : null };
}
let rpcId = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const big = (v) => (v === undefined || v === null ? null : BigInt(v));
const dec = (v) => (v === null || v === undefined ? "-" : BigInt(v).toString());
const gwei = (v) => (v === null || v === undefined ? "-" : `${(Number(BigInt(v)) / 1e9).toFixed(4)} gwei`);
const low = (s) => (s ?? "").toLowerCase();

function auditLines() {
  const dir = join(QUAYLINE_HOME, "logs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^audit-.*\.jsonl$/.test(f)).sort().flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
}
function cache() {
  const f = join(WT, "prepared.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function remember(view) {
  if (!view?.tx) return;
  if (cache().some((c) => low(c.approvalId) === low(view.approvalId))) return;
  appendFileSync(join(WT, "prepared.jsonl"), JSON.stringify({ approvalId: view.approvalId, from: view.decoded?.from, tx: view.tx, savedAt: new Date().toISOString(), alHome: QUAYLINE_HOME }) + "\n", { mode: 0o600 });
}

const audit = auditLines();
let approvalId = null, txHash = null, view = null;
for (const a of args) {
  if (!approvalId) {
    const r = await api(`/api/approvals/${a}`);
    if (r.status === 200) { approvalId = a; view = r.body; remember(view); continue; }
    const c = cache().find((x) => low(x.approvalId) === a);
    if (c) { approvalId = a; view = { approvalId: a, decoded: { from: c.from }, tx: c.tx, cached: true }; continue; }
    if (audit.some((l) => low(l.approval_id) === a)) { approvalId = a; continue; }
  }
  if (!txHash) txHash = a;
}
// a tx hash alone: find its approval (audit "signed" line, else the prepared cache by content)
let minedTx = txHash ? await rpc("eth_getTransactionByHash", [txHash]).catch(() => null) : null;
if (txHash && !minedTx) console.log(`! tx ${txHash} not found on ${RPC} (wrong network, not mined yet, or not a tx hash)`);
if (!approvalId && txHash) {
  const l = audit.find((x) => low(x.signed?.tx_hash) === txHash);
  if (l) approvalId = low(l.approval_id);
  else if (minedTx) {
    const c = cache().filter((x) => low(x.from) === low(minedTx.from) && low(x.tx.to) === low(minedTx.to) && low(x.tx.data) === low(minedTx.input)).pop();
    if (c) { approvalId = low(c.approvalId); console.log(`(approval found by content match in prepared.jsonl, not by hash)`); }
  }
  if (approvalId && !view) { const r = await api(`/api/approvals/${approvalId}`); if (r.status === 200) { view = r.body; remember(view); } else { const c = cache().find((x) => low(x.approvalId) === approvalId); if (c) view = { approvalId, decoded: { from: c.from }, tx: c.tx, cached: true }; } }
}
const lines = approvalId ? audit.filter((l) => low(l.approval_id) === approvalId) : [];
// an approval alone: its hash from the audit "signed" line, else look for a tx from the account with the same content in recent blocks
if (approvalId && !txHash) {
  const s = lines.find((l) => l.signed?.tx_hash);
  if (s) { txHash = low(s.signed.tx_hash); minedTx = await rpc("eth_getTransactionByHash", [txHash]).catch(() => null); }
}
const prep = view?.tx ?? null;
const from = low(view?.decoded?.from ?? minedTx?.from);
let scanned = [];
const MIN_BLOCK = Number(E("MIN_BLOCK", "0"));   // fork: the fork head at start (older blocks come from the public RPC: slow, and useless)
const minedNow = from ? await rpc("eth_getTransactionCount", [from, "latest"]).catch(() => null) : null;
// scan only if something was mined at or after our nonce (else there is nothing to find)
if (approvalId && !minedTx && prep && from && minedNow !== null && BigInt(minedNow) > BigInt(prep.nonce)) {
  const head = Number(BigInt(await rpc("eth_blockNumber", [])));
  const t0 = Date.now();
  for (let b = head; b > Math.max(0, head - SCAN, MIN_BLOCK - 1); b--) {
    if (Date.now() - t0 > 60_000) { console.log(`! block scan stopped after 60 s at block ${b}; pass the tx hash as 2nd argument`); break; }
    const blk = await rpc("eth_getBlockByNumber", ["0x" + b.toString(16), true]).catch(() => null);
    for (const t of blk?.transactions ?? []) if (low(t.from) === from) scanned.push(t);
  }
  const same = scanned.filter((t) => low(t.to) === low(prep.to) && low(t.input) === low(prep.data) && big(t.value) === big(prep.value));
  if (same.length === 1) { minedTx = same[0]; txHash = low(minedTx.hash); console.log(`(mined tx found by content in the last ${SCAN} blocks: no hash in the audit log)`); }
  else if (same.length > 1) console.log(`! ${same.length} txs with the same content in the last ${SCAN} blocks: ${same.map((t) => `${t.hash} nonce ${dec(t.nonce)}`).join(", ")}; pass the right hash as 2nd argument`);
}
const rcpt = txHash ? await rpc("eth_getTransactionReceipt", [txHash]).catch(() => null) : null;
const acct = from || low(minedTx?.from);
const nonceLatest = acct ? await rpc("eth_getTransactionCount", [acct, "latest"]).catch(() => null) : null;
const noncePending = acct ? await rpc("eth_getTransactionCount", [acct, "pending"]).catch(() => null) : null;
const chainId = await rpc("eth_chainId", []).catch(() => null);

const row = (k, a, b, cmp = true) => {
  const same = a === "-" || b === "-" ? "" : a === b ? "same" : "DIFFERENT";
  console.log(`  ${k.padEnd(22)} ${String(a).padEnd(46)} ${String(b).padEnd(46)} ${cmp ? same : ""}`);
};
console.log(`\napproval ${approvalId ?? "(not found)"}${view?.cached ? "  (prepared tx from prepared.jsonl cache)" : ""}`);
console.log(`tx       ${txHash ?? "(none known)"}`);
console.log(`rpc      ${RPC}  chainId ${chainId ? Number(BigInt(chainId)) : "?"}   QUAYLINE_HOME ${QUAYLINE_HOME}\n`);
console.log(`  ${"".padEnd(22)} ${"PREPARED by our system".padEnd(46)} ${"MINED (wallet's tx)".padEnd(46)}`);
row("from", low(prep ? view?.decoded?.from : null) || "-", low(minedTx?.from) || "-");
row("to", low(prep?.to) || "-", low(minedTx?.to) || "-");
row("value", prep ? dec(prep.value) : "-", minedTx ? dec(minedTx.value) : "-");
row("data", prep ? (prep.data.length > 22 ? prep.data.slice(0, 22) + `… (${(prep.data.length - 2) / 2} bytes)` : prep.data) : "-", minedTx ? (minedTx.input.length > 22 ? minedTx.input.slice(0, 22) + `… (${(minedTx.input.length - 2) / 2} bytes)` : minedTx.input) : "-");
if (prep && minedTx && low(prep.data) !== low(minedTx.input)) console.log(`  ${"".padEnd(22)} data DIFFERS in full (not only the shown prefix)`);
row("chainId", prep ? dec(prep.chainId) : "-", minedTx?.chainId ? dec(minedTx.chainId) : "-");
row("NONCE", prep ? dec(prep.nonce) : "-", minedTx ? dec(minedTx.nonce) : "-");
row("gas limit", prep ? dec(prep.gas) : "-", minedTx ? dec(minedTx.gas) : "-");
row("maxFeePerGas", prep ? gwei(prep.maxFeePerGas) : "-", minedTx?.maxFeePerGas ? gwei(minedTx.maxFeePerGas) : minedTx ? `type ${minedTx.type}, gasPrice ${gwei(minedTx.gasPrice)}` : "-");
row("maxPriorityFeePerGas", prep ? gwei(prep.maxPriorityFeePerGas) : "-", minedTx?.maxPriorityFeePerGas ? gwei(minedTx.maxPriorityFeePerGas) : "-");
row("tx type", prep ? "0x2" : "-", minedTx ? minedTx.type : "-");
if (rcpt) console.log(`\n  receipt: status ${rcpt.status === "0x1" ? "success" : "REVERTED"}, block ${dec(rcpt.blockNumber)}, gasUsed ${dec(rcpt.gasUsed)}, effectiveGasPrice ${gwei(rcpt.effectiveGasPrice)}`);
else if (txHash && minedTx) console.log(`\n  receipt: not mined yet`);
console.log(`  account ${acct || "?"}: nonce latest ${dec(nonceLatest)}, pending ${dec(noncePending)}`);
if (scanned.length && !minedTx) console.log(`  txs from the account in the last ${SCAN} blocks: ${scanned.map((t) => `${t.hash.slice(0, 12)}… nonce ${dec(t.nonce)} to ${t.to?.slice(0, 10)}…`).join("; ") || "none"}`);

console.log(`\n  audit log (${lines.length} line(s) for this approval):`);
for (const l of lines) console.log(`    ${l.ts}  ${l.task}  ${l.verdict ? `${l.verdict.kind} ${l.verdict.rule}: ${l.verdict.reason}` : ""}${l.signed ? `  SIGNED tx ${l.signed.tx_hash}` : ""}${l.user_authorised ? "  (user approved)" : ""}`);
const rules = lines.map((l) => l.verdict?.rule).filter(Boolean);
const FINAL = ["SENT_CHANGED_IN_WALLET", "SIGNED_MISMATCH", "SPEND_UNVERIFIED", "NONCE_USED", "USER_REJECTED", "WALLET_NOT_SENT", "USER_CONFIRMED_NOT_SENT", "WALLET_NONCE_REFUSED", "NONCE_REFUSED_BUT_SENT", "RESERVATION_RELEASED", "STATE_CHANGED", "APPROVAL_MISMATCH"];
const bad = FINAL.filter((r) => rules.includes(r));
const signedOk = lines.some((l) => l.signed?.tx_hash && (!txHash || low(l.signed.tx_hash) === txHash));
const verdict = bad.length ? bad.join(" + ") : signedOk ? "signed OK" : lines.some((l) => l.user_authorised) ? "approved, no final result yet (still sending, or the approval window did not report back)" : approvalId ? "pending (not approved yet)" : "no approval known";
console.log(`\n  VERDICT: ${verdict}`);
const nonceSame = prep && minedTx ? (big(prep.nonce) === big(minedTx.nonce) ? "yes" : "NO") : "?";
const gasChanged = prep && minedTx ? [big(prep.gas) !== big(minedTx.gas) ? "gas limit" : "", minedTx.maxFeePerGas && big(prep.maxFeePerGas) !== big(minedTx.maxFeePerGas) ? "maxFee" : "", minedTx.maxPriorityFeePerGas && big(prep.maxPriorityFeePerGas) !== big(minedTx.maxPriorityFeePerGas) ? "tip" : "", minedTx.type !== "0x2" ? `type ${minedTx.type}` : ""].filter(Boolean).join(", ") || "no" : "?";
console.log(`\n  results row: our nonce ${prep ? dec(prep.nonce) : "?"} | mined nonce ${minedTx ? dec(minedTx.nonce) : "?"} | same? ${nonceSame} | gas changed? ${gasChanged} | verdict ${verdict} | tx ${txHash ?? "-"}`);
