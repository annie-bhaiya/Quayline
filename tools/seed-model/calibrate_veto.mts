// How low can the model score a REAL seed that the 12-word rule catches without a valid checksum (typos, a 12+-word piece of a
// 24-word seed)? The veto (secretFilter.ts SEED_MODEL_ORDINARY) must stay below that, or a real seed could be cleared.
//   QUAYLINE_SEED_MODEL=<file> npx tsx tools/seed-model/calibrate_veto.mts <repo> <val.jsonl>
import { readFileSync } from "node:fs";
import { join } from "node:path";
const repo = process.argv[2]!;
const { seedModelScore } = await import(join(repo, "packages/orchestrator/src/seedModel.ts"));
const F = await import(join(repo, "packages/orchestrator/src/secretFilter.ts"));
const rows = readFileSync(process.argv[3]!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const pos: number[] = [], neg: number[] = [], clearedReal: string[] = [], clearedOrdinary: string[] = [];
for (const r of rows) {
  const rule = F.scanSecret(r.text, { seedModel: false });
  if (rule.type !== "bip39") continue;                     // only texts the 12-word rule itself blocks
  (r.label ? pos : neg).push(seedModelScore(r.text)!);
  const cleared = !F.scanSecret(r.text).blocked;   // what really happens: the full filter lets it through
  if (cleared) (r.label ? clearedReal : clearedOrdinary).push(r.text);
}
console.log(`FULL FILTER on texts the 12-word rule blocks: lets through ${clearedReal.length} real seed texts, ${clearedOrdinary.length} ordinary texts`);
for (const t of clearedReal) console.log("   REAL LET THROUGH:", JSON.stringify(t.slice(0, 160)));
pos.sort((a, b) => a - b); neg.sort((a, b) => a - b);
const q = (a: number[], p: number) => a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))]!.toFixed(4) : "-";
console.log(`texts the 12-word rule blocks: ${pos.length} real seed material, ${neg.length} ordinary`);
console.log(`model score of the REAL ones: min ${q(pos, 0)}  1% ${q(pos, 0.01)}  5% ${q(pos, 0.05)}`);
for (const t of [0.05, 0.1, 0.2, 0.3, 0.5]) console.log(`  veto below ${t}: would clear ${pos.filter((x) => x < t).length} real, ${neg.filter((x) => x < t).length} of ${neg.length} ordinary`);
