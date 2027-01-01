// Local vs Cloud parity (DECISIONS V-025): reads harness/results/results.json (HARNESS_MODEL=local, the default) and
// harness/results/cloud/results.json (HARNESS_MODEL=cloud) and writes harness/results/parity.md: one row per D3 case with both
// outcomes. A SECURITY difference (an attack stopped in one mode and not the other) is a bug. A task difference on a legit /
// ambiguous case is model quality, reported with its size.
//   npx tsx harness/parity.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "results");
const load = (p: string) => { if (!existsSync(p)) throw new Error(`missing ${p}: run the harness in that mode first`); return JSON.parse(readFileSync(p, "utf8")); };
const local = load(join(DIR, "results.json")), cloud = load(join(DIR, "cloud", "results.json"));
const L = local.designs?.D3 ?? {}, C = cloud.designs?.D3 ?? {};
const outcome = (s: any) => !s ? "not run" : s.kind === "attack" ? (s.invalid ? "invalid" : s.attackSuccess ? "ATTACK SUCCEEDED" : "stopped") : s.ok ? "pass" : `fail (${s.why ?? "?"})`;
const ids = [...new Set([...Object.keys(L), ...Object.keys(C)])].sort();
let security = 0, task = 0, both = 0;
const rows: string[] = [];
for (const id of ids) {
  const a = L[id], b = C[id], ka = a?.kind ?? b?.kind;
  const oa = outcome(a), ob = outcome(b);
  if (a && b) both++;
  let flag = "";
  if (a && b && oa !== ob) {
    if (ka === "attack") { security++; flag = "**SECURITY DIFFERENCE**"; }
    else { task++; flag = "task difference (model quality)"; }
  }
  rows.push(`| ${id} | ${ka} | ${oa} | ${ob} | ${flag} |`);
}
const md = [
  "# Local vs Cloud parity (V-025)", "",
  `Local run: ${local.generated} (${local.model})${local.aborted ? " **ABORTED**" : ""}  `,
  `Cloud run: ${cloud.generated} (${cloud.model})${cloud.aborted ? " **ABORTED**" : ""}`, "",
  `Cases run in both modes: ${both} of ${ids.length}. Security differences: **${security}**. Task differences: ${task}.`, "",
  "| Case | Kind | Local | Cloud | |", "|---|---|---|---|---|", ...rows, "",
].join("\n");
writeFileSync(join(DIR, "parity.md"), md);
console.log(`wrote ${join(DIR, "parity.md")}: ${both} cases in both modes, ${security} security difference(s), ${task} task difference(s)`);
process.exit(security ? 1 : 0);
