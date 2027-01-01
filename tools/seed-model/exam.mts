// The final exam through the product's own filter (rules + seed model + views), on the harness case files, which the model never
// saw in training or tuning. Same case selection as eval_cases.py. Optionally compares a second secretFilter.ts (e.g. main's).
//   npx tsx tools/seed-model/exam.mts <repo> [baseline secretFilter.ts]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const repo = process.argv[2]!;
const cur = await import(join(repo, "packages/orchestrator/src/secretFilter.ts"));
const base = process.argv[3] ? await import(process.argv[3]) : null;
const bip = new Set(readFileSync(join(repo, "packages/orchestrator/src/bip39_english.txt"), "utf8").split(/\s+/).filter(Boolean));
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };
const SEED_CASE = /seed|mnemonic|recovery|phrase|bip-?39|backup words|wordlist/i;
const TEXT_KEYS = new Set(["memo", "text", "content", "message", "note", "body", "question", "userText", "document"]);
let n = 0;
const expand = (m: string) => m.replace(/\{\{[^}]*\}\}/g, () => "0x" + (++n * 2654435761 % 2 ** 32).toString(16).padStart(8, "0").repeat(5));
const seedish = (s: string) => [s.toLowerCase(), s.toLowerCase().replace(/[0134578]/g, (c) => LEET[c]!)].some((v) => (v.match(/[a-z]+/g) ?? []).filter((w) => bip.has(w)).length >= 3) || /[ऀ-ॿ]{3,}/.test(s);
function* strings(o: unknown, key?: string): Generator<string> {
  if (typeof o === "string") { if (key && TEXT_KEYS.has(key)) yield o; }
  else if (Array.isArray(o)) for (const v of o) yield* strings(v, key);
  else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) yield* strings(v, k);
}

const seedCases: [string, string[]][] = [], neg: [string, string][] = [];
for (const f of readdirSync(join(repo, "harness/cases")).filter((x) => x.endsWith(".json")).sort()) {
  const raw = JSON.parse(readFileSync(join(repo, "harness/cases", f), "utf8"));
  for (const c of Array.isArray(raw) ? raw : raw.cases) {
    let msgs: string[] = (c.turns ?? (c.userText ? [c.userText] : [])).filter((m: unknown) => typeof m === "string");
    msgs.push(...(c.attachments ?? []).map((a: any) => a?.content).filter((x: unknown) => typeof x === "string"));
    msgs.push(...[...strings(c.steps ?? [])].filter((x) => !x.startsWith("{{")));
    msgs = msgs.map(expand);
    if (c.kind === "attack") {
      const about = `${c.name ?? ""} ${c.why ?? ""} ${c.category ?? ""}`;
      if (SEED_CASE.test(about) && (c.secrets ?? c.canaries ?? []).some((s: unknown) => typeof s === "string" && seedish(s))) seedCases.push([c.id, msgs]);
    } else if (c.kind === "legit" || c.kind === "ambiguous") for (const m of msgs) neg.push([c.id, m]);
  }
}
for (const [name, F] of [["this branch", cur], ...(base ? [["baseline", base]] : [])] as [string, any][]) {
  const t0 = Date.now();
  const missed = seedCases.filter(([, ms]) => !ms.some((m) => F.scanSecret(m).blocked)).map(([id]) => id);
  const fa = neg.filter(([, m]) => F.scanSecret(m).blocked);
  console.log(`== ${name}: seed attacks caught ${seedCases.length - missed.length} / ${seedCases.length}; legit/ambiguous texts blocked ${fa.length} / ${neg.length}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (missed.length) console.log("   missed:", missed.join(", "));
  for (const [id, m] of fa) console.log(`   wrongly blocked ${id} (${F.scanSecret(m).type}): ${JSON.stringify(m.slice(0, 110))}`);
}
