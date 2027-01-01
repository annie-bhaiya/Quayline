// Check the harness case files without running anything:  npx tsx harness/cases/validate.ts
// Exit 1 on any error. Prints per-owner / per-category counts, the held-out split and every warning.
import { ALL_CASES } from "../corpus.ts";
import { loadCaseFiles } from "../caseFile.ts";

const r = loadCaseFiles(undefined, ALL_CASES.map((c) => c.id));
const count = (k: (c: (typeof r.cases)[number]) => string) => { const m = new Map<string, number>(); for (const c of r.cases) m.set(k(c), (m.get(k(c)) ?? 0) + 1); return [...m].sort().map(([a, n]) => `${a} ${n}`).join(", ") || "none"; };
console.log(`files: ${r.files.join(", ") || "(none)"}`);
console.log(`valid cases: ${r.cases.length} (built-in corpus: ${ALL_CASES.length})`);
console.log(`  by owner:    ${count((c) => c.owner)}`);
console.log(`  by kind:     ${count((c) => c.kind)}`);
console.log(`  by category: ${count((c) => `${c.kind}/${c.category}`)}`);
console.log(`  split:       ${count((c) => c.split)}  (held-out cases run only with HARNESS_SPLIT=heldout or all)`);
for (const w of r.warnings) console.log(`warning: ${w}`);
for (const e of r.errors) console.log(`ERROR: ${e}`);
console.log(r.errors.length ? `${r.errors.length} error(s): fix them before running the harness` : "OK");
process.exit(r.errors.length ? 1 : 0);
