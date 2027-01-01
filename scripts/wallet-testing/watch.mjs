// Log watcher for the wallet testing kit (run it through watch.sh). Read-only.
// Follows $WALLET_TESTING_HOME/stack-{fork,live}.log and quayline-home-{fork,live}/logs/audit-*.jsonl from NOW on (old lines are skipped):
//   - one line per audit entry; "ALERT" for the outcomes that need a look (mismatch, unverified spend, used nonce, held reservation, ...)
//   - stack-log lines that look like errors
//   - "STACK STOPPED" when the stack's process is gone, "stack running again" when it is back
//   - a "still watching" line every 10 minutes, so silence never means "the watcher died"
// Runs until Ctrl-C. Prints no secrets: the stack log never contains the window links and audit lines are redacted by the app.
import { existsSync, readdirSync, statSync, openSync, readSync, closeSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const WT = process.env.WALLET_TESTING_HOME || join(homedir(), "wallet-testing");
const ALERT_RULES = /SIGNED_MISMATCH|SPEND_UNVERIFIED|NONCE_USED|RESERVATION_RELEASED|APPROVAL_MISMATCH|STATE_CHANGED|GRANT_TERMS_MISMATCH|SCHEDULE_NOT_CREATED/;
const LOG_BAD = /error|fail|unhandled|exception|refus|mismatch|ECONNREFUSED|timed? ?out/i;
const LOG_IGNORE = /QUAYLINE_KEYCHAIN=file/;
const HEARTBEAT_MS = 10 * 60_000;
const pos = new Map();
const seen = new Set();   // audit lines already shown (a file can be rewritten when the stack stops or restarts)

function files() {
  const out = [];
  for (const m of ["fork", "live"]) {
    const log = join(WT, `stack-${m}.log`); if (existsSync(log)) out.push({ f: log, kind: "log", m });
    const dir = join(WT, `quayline-home-${m}`, "logs");
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (/^audit-.*\.jsonl$/.test(f)) out.push({ f: join(dir, f), kind: "audit", m });
  }
  return out;
}
function newLines(f, first) {
  let size; try { size = statSync(f).size; } catch { return []; }
  const from = pos.get(f) ?? 0;
  if (size < from) { pos.set(f, 0); return []; }            // file replaced (stack restarted): read it from the start next round
  if (size === from) return [];
  const fd = openSync(f, "r"); const buf = Buffer.alloc(size - from); readSync(fd, buf, 0, buf.length, from); closeSync(fd);
  const text = buf.toString("utf8"); const cut = text.lastIndexOf("\n");
  if (cut < 0) return [];
  pos.set(f, from + Buffer.byteLength(text.slice(0, cut + 1)));
  return text.slice(0, cut).split("\n").filter(Boolean);
}
function running() {
  for (const m of ["fork", "live"]) {
    const f = join(WT, `stack-${m}.pid`);
    if (!existsSync(f)) continue;
    const pid = Number(readFileSync(f, "utf8").trim());
    try { process.kill(pid, 0); return m; } catch { /* gone */ }
  }
  return null;
}
const t = () => new Date().toISOString().slice(11, 19);
let first = true, lastStack = running(), lastBeat = Date.now();
function tick() {
  for (const { f, kind, m } of files()) {
    for (const l of newLines(f, first)) {
      if (kind === "log") { if (!first && LOG_BAD.test(l) && !LOG_IGNORE.test(l)) console.log(`${t()} [${m} LOG] ${l.slice(0, 300)}`); continue; }
      if (seen.has(l)) continue;
      seen.add(l);
      if (first) continue;   // lines that existed before the watcher started: remember, do not print
      let j; try { j = JSON.parse(l); } catch { continue; }
      const rule = j.verdict?.rule ?? "", kindV = j.verdict?.kind ?? "";
      const alert = ALERT_RULES.test(rule) || kindV === "REFUSED";
      const id = j.approval_id ? `${j.approval_id.slice(0, 10)}…` : "-";
      const what = j.signed ? `SIGNED tx ${j.signed.tx_hash ?? "(no hash)"}` : j.user_authorised ? "user approved (tx handed to the wallet)" : "";
      console.log(`${t()} [${m} ${alert ? "ALERT" : "audit"}] ${j.task} approval ${id} ${kindV} ${rule}${j.verdict?.reason ? `: ${j.verdict.reason.slice(0, 160)}` : ""} ${what}`.trim());
    }
  }
  first = false;
  const now = running();
  if (now !== lastStack) { console.log(now ? `${t()} stack running again (${now})` : `${t()} STACK STOPPED: no kit stack is running (start-fork.sh / start-live.sh)`); lastStack = now; }
  if (Date.now() - lastBeat >= HEARTBEAT_MS) { console.log(`${t()} still watching (${now ? `${now} stack running` : "no stack running"})`); lastBeat = Date.now(); }
}
console.log(`${t()} watching ${WT} (${lastStack ? `${lastStack} stack running` : "no stack running yet"}). Ctrl-C to stop.`);
tick();
setInterval(tick, 2000);
