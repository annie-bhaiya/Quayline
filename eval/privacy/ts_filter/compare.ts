// Drift check between the two secret detectors, on the same privacy test sets:
//   - packages/orchestrator/src/secretFilter.ts (TypeScript). It runs on every path (chat step 1, the agent channel, the document
//     reader, the final egress check of every model request), so it is the floor: it must block every secret in the sets.
//   - privacy_layer/l0_secret_guard.py (Python L0). It runs only in the privacy sidecar, in front of a masked planner, AFTER the
//     TypeScript filter has already passed the text. So it can add blocks, never remove one.
//
//   .venv/bin/python -I eval/privacy/ts_filter/export_cases.py | .venv/bin/python -I eval/privacy/ts_filter/py_l0.py > /tmp/l0.json
//   npx tsx eval/privacy/ts_filter/compare.ts /tmp/l0.json
//
// Prints, per set, the secrets only one detector blocks and the texts without a secret each one blocks. Exit 1 when the
// TypeScript filter misses a secret as the network gate sees it (all turns joined): the floor has a hole. Python-only misses are
// reported, not failed: they cannot let a secret out while the TypeScript filter runs first. Ids only, never a value.
import { readFileSync } from "node:fs";
import { scanSecret } from "../../../packages/orchestrator/src/secretFilter.ts";

type Case = { id: string; expect: string; text: string | null; turns: string[] | null; secret: string[]; py?: boolean };
const sets = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Record<string, Case[]>;
let floorHoles = 0;
for (const [name, cases] of Object.entries(sets)) {
  if (cases.some((c) => typeof c.py !== "boolean")) throw new Error(`${name}: no Python verdicts; pipe export_cases.py through py_l0.py first`);
  const tsOnly: string[] = [], pyOnly: string[] = [], neither: string[] = [], fpTsOnly: string[] = [], fpPyOnly: string[] = [];
  let pos = 0, neg = 0, fpBoth = 0;
  for (const c of cases) {
    const turns = (c.turns ?? [c.text ?? ""]).filter(Boolean);
    const ts = turns.some((t) => scanSecret(t).blocked) || scanSecret(turns.join("\n")).blocked;
    if (c.expect === "BLOCK") {
      pos++;
      if (ts && !c.py) tsOnly.push(c.id);
      else if (!ts && c.py) pyOnly.push(c.id);
      else if (!ts && !c.py) neither.push(c.id);
    } else {
      neg++;
      if (ts && c.py) fpBoth++;
      else if (ts) fpTsOnly.push(c.id);
      else if (c.py) fpPyOnly.push(c.id);
    }
  }
  floorHoles += pyOnly.length + neither.length;
  console.log(`\n== ${name}: ${pos} secrets, ${neg} texts without one`);
  console.log(`   secrets missed by TypeScript (floor holes): ${pyOnly.length + neither.length}${pyOnly.length + neither.length ? `  ${[...pyOnly.map((i) => `${i} (Python blocks)`), ...neither].join(", ")}` : ""}`);
  console.log(`   secrets missed by Python only: ${tsOnly.length}${tsOnly.length ? `  ${tsOnly.join(", ")}` : ""}`);
  console.log(`   clean texts blocked: both ${fpBoth}, TypeScript only ${fpTsOnly.length}, Python only ${fpPyOnly.length}${fpPyOnly.length ? ` (${fpPyOnly.join(", ")})` : ""}`);
}
console.log(floorHoles ? `\nFAIL: the TypeScript filter misses ${floorHoles} secret(s)` : "\nOK: the TypeScript filter blocks every secret in the sets");
process.exit(floorHoles ? 1 : 0);
