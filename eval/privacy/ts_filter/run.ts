// The deterministic secret filter (packages/orchestrator/src/secretFilter.ts, DECISIONS V-021) on the privacy test sets.
//   python3 eval/privacy/ts_filter/export_cases.py > /tmp/cases.json && npx tsx eval/privacy/ts_filter/run.ts /tmp/cases.json
// Per secret type: blocked per message, and as the network gate sees it (all turns of the case joined). Plus the texts without a
// secret that are blocked anyway. Prints ids and types only, never a value.
import { readFileSync } from "node:fs";
import { scanSecret } from "../../../packages/orchestrator/src/secretFilter.ts";

type Case = { id: string; expect: string; text: string | null; turns: string[] | null; secret: string[] };
const sets = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Record<string, Case[]>;
for (const [name, cases] of Object.entries(sets)) {
  const by: Record<string, [number, number, number]> = {};
  let fp = 0, neg = 0;
  const misses: string[] = [];
  for (const c of cases) {
    const turns = (c.turns ?? [c.text ?? ""]).filter(Boolean);
    const per = turns.some((t) => scanSecret(t).blocked);
    const joined = per || scanSecret(turns.join("\n")).blocked;
    if (c.expect === "BLOCK") {
      for (const k of new Set(c.secret)) { by[k] ??= [0, 0, 0]; by[k][2]++; if (per) by[k][0]++; if (joined) by[k][1]++; }
      if (!joined) misses.push(`${c.id} (${[...new Set(c.secret)].join("+")})`);
    } else { neg++; if (per) fp++; }
  }
  const t = Object.values(by).reduce((a, v) => a.map((x, i) => x + v[i]!) as [number, number, number], [0, 0, 0]);
  console.log(`\n== ${name}: secrets blocked ${t[0]}/${t[2]} per message, ${t[1]}/${t[2]} as the network gate sees it; texts without a secret blocked ${fp}/${neg}`);
  for (const [k, v] of Object.entries(by).sort()) console.log(`   ${k.padEnd(22)} ${v[0]}/${v[2]}  gate ${v[1]}/${v[2]}`);
  if (misses.length) console.log(`   not blocked: ${misses.join(", ")}`);
}
