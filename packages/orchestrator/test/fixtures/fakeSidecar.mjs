// A stand-in for privacy_layer/sidecar.py (protocol 1), run under node so the bridge tests need no Python. Synthetic rules only:
//   PASS spans: emails, 0x + 40 hex (wallet_address), and with --ner on the names Carol / Dave (person, layer L3)
//   BLOCK (L0): the word SEEDWORDS (seed_phrase) or "PIN is <digits>" (hw_pin); REVIEW: a 64-hex value not in `public`
// Offsets are JavaScript string indices, i.e. UTF-16 code units, as the real sidecar reports them.
// Args: --mode <m> --ner on|off --state <file> (appends one JSON line per request received and "start" per start).
// Modes: ok | nohello | deps | crash-scan | hang-scan-once | badjson-scan | wrongid-scan | badspans-scan | surrogate-scan |
//        lose-ner-on-restart | error-scan | stdout-noise
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const mode = arg("--mode", "ok");
const state = arg("--state", "");
const log = (o) => { if (state) appendFileSync(state, JSON.stringify(o) + "\n"); };
const starts = state && existsSync(state) ? readFileSync(state, "utf8").split("\n").filter((l) => l === '"start"').length : 0;
log("start");
let ner = arg("--ner", "on") === "on";
if (mode === "lose-ner-on-restart" && starts >= 1) ner = false;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let scans = 0;

function scan(text, pub) {
  if (/\bSEEDWORDS\b/.test(text)) return { verdict: "BLOCK", blocked_by: "L0", kinds: ["seed_phrase"], spans: [] };
  if (/\bPIN is \d{4,}/.test(text)) return { verdict: "BLOCK", blocked_by: "L0", kinds: ["hw_pin"], spans: [] };
  for (const m of text.matchAll(/(?<![0-9a-fA-F])0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g)) if (!pub.includes(m[0].toLowerCase())) return { verdict: "REVIEW", blocked_by: null, kinds: ["hex64_unknown"], spans: [] };
  const spans = [];
  for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[a-z]{2,}/g)) spans.push({ type: "email", start: m.index, end: m.index + m[0].length, layer: "L2" });
  for (const m of text.matchAll(/(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) spans.push({ type: "wallet_address", start: m.index, end: m.index + m[0].length, layer: "L2" });
  if (ner) for (const m of text.matchAll(/\b(?:Carol|Dave)\b/g)) spans.push({ type: "person", start: m.index, end: m.index + m[0].length, layer: "L3" });
  spans.sort((a, b) => a.start - b.start);
  return { verdict: "PASS", blocked_by: null, kinds: [...new Set(spans.map((s) => s.type))].sort(), spans };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { out({ id: null, ok: false, error: "E_JSON" }); return; }
  log({ op: req.op, ...(req.text !== undefined ? { text: req.text } : {}), ...(req.public ? { public: req.public } : {}), ...(req.entries ? { entries: req.entries } : {}) });
  const id = req.id;
  if (mode === "deps") { out({ id, ok: false, error: "E_DEPS", missing: "rapidfuzz" }); return; }
  if (req.op === "hello") {
    if (mode === "nohello") return;
    if (mode === "stdout-noise") process.stdout.write("Some library banner on stdout\n");
    out({ id, ok: true, protocol: 1, layers: ner ? ["L0", "L1", "L2", "L3", "L4", "L6"] : ["L0", "L1", "L2", "L4", "L6"], ner, ner_status: ner ? "loaded" : "missing", units: "utf16", max_text: 32768, max_payload: 1000000, max_vault: 5000 });
    return;
  }
  if (req.op === "vault") { out({ id, ok: true, count: req.entries.length }); return; }
  if (req.op === "egress") { out({ id, ok: true, allowed: !/\bBob\b/.test(String(req.payload)), kinds: /\bBob\b/.test(String(req.payload)) ? ["person"] : [], ms: 0.1 }); return; }
  if (req.op === "scan") {
    scans++;
    if (mode === "crash-scan") process.exit(3);
    if (mode === "hang-scan-once" && starts === 0) return;
    if (mode === "badjson-scan") { process.stdout.write("{not json\n"); return; }
    if (mode === "wrongid-scan") { out({ id: id + 100, ok: true, ...scan(req.text, req.public ?? []), ms: 1 }); return; }
    if (mode === "error-scan") { out({ id, ok: false, error: "E_INTERNAL" }); return; }
    const r = scan(req.text, req.public ?? []);
    if (mode === "badspans-scan" && r.spans.length >= 2) r.spans.reverse();
    if (mode === "surrogate-scan" && r.spans.length) r.spans[0].start -= 1;   // lands between the halves of an emoji before it
    out({ id, ok: true, ...r, ms: 1.5 });
    return;
  }
  out({ id, ok: false, error: "E_OP" });
});
