// Verify the audit log hash chain (packages/orchestrator/src/audit.ts). Read-only; exits 1 on any problem.
//   ./node_modules/.bin/tsx scripts/verify-audit.ts [dir] [--keyed]
// dir defaults to $QUAYLINE_HOME/logs. --keyed also checks every line's HMAC with the per-install key from the OS keychain
// (service "quayline", account "audit-key"; with QUAYLINE_KEYCHAIN=file, $QUAYLINE_HOME/keys/audit-key).
// Without --keyed only the unkeyed chain is checked: that catches edits, deletions and reordering by anything that did not
// recompute the chain, but a writer that rewrote every later line consistently passes. Keep the printed head somewhere else
// (paper, another machine) to detect later truncation of the tail.
import { join } from "node:path";
import { alHome } from "../packages/shared/src/index.ts";
import { AUDIT_KEY_ACCOUNT, verifyAuditChain } from "../packages/orchestrator/src/audit.ts";

const args = process.argv.slice(2);
const keyed = args.includes("--keyed");
const dir = args.find((a) => !a.startsWith("--")) ?? join(alHome(), "logs");

let key: Buffer | undefined;
if (keyed) {
  const { getSecret } = await import("../packages/vault/src/index.ts");
  const hex = getSecret(AUDIT_KEY_ACCOUNT);
  if (!hex || !/^[0-9a-f]{64}$/.test(hex)) { console.error(`no audit key in the keychain (account "${AUDIT_KEY_ACCOUNT}")`); process.exit(2); }
  key = Buffer.from(hex, "hex");
}

const r = verifyAuditChain(dir, key);
console.log(`audit log: ${dir}`);
console.log(`lines: ${r.lines}${r.legacy ? ` (${r.legacy} written before the chain existed)` : ""}`);
if (r.firstSeq === null) console.log("chain: no chained lines");
else console.log(`chain: seq ${r.firstSeq}..${r.lastSeq}${r.firstSeq > 0 ? ` (starts at seq ${r.firstSeq}: older lines pruned)` : ""}`);
console.log(`head: ${r.head}`);
console.log(`mode: ${key ? "keyed (HMAC checked)" : "unkeyed (HMAC not checked; use --keyed)"}`);
if (r.ok) { console.log("result: OK"); process.exit(0); }
const MEANING: Record<string, string> = {
  broken_link: "prev does not match the line before it (a line was edited, removed or inserted before this one)",
  gap: "seq skips numbers (lines removed)",
  reordered: "seq goes backwards (lines moved or duplicated)",
  bad_mac: "HMAC missing or wrong (line written or rewritten without the key)",
  unparseable: "not a valid chained JSON line",
};
console.log(`result: ${r.problems.length} problem(s)`);
for (const p of r.problems.slice(0, 50)) console.log(`  ${p.file}:${p.line}  ${p.kind}: ${MEANING[p.kind]}`);
if (r.problems.length > 50) console.log(`  ... ${r.problems.length - 50} more`);
process.exit(1);
