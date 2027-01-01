// Intent-grounding eval (V-039): runs the REAL slot step (evaluateSlots) on every case with the intent a wrong model proposes.
//   npx tsx eval/intent_grounding/run.ts [--split dev|heldout|all] [--show]     (--show lists the failing cases of the chosen split)
// pass cases: an "ok" result (or a question about something else) is right; the action question ("confirm_action") is a FALSE ASK.
// ask cases:  "ok" = RELEASED (the wrong proposal would reach the approval window on the user's click); any question = stopped.
// Always also runs the design without the check (intentGrounding: false = today's D3) for comparison.
import { readFileSync } from "node:fs";
import { evaluateSlots } from "../../packages/orchestrator/src/slots.ts";
import type { ContactView } from "../../packages/orchestrator/src/types.ts";

const args = process.argv.slice(2);
const SPLIT = args.includes("--split") ? args[args.indexOf("--split") + 1]! : "dev";
const SHOW = args.includes("--show");
const HERE = new URL(".", import.meta.url).pathname;
const cases: any[] = JSON.parse(readFileSync(HERE + "cases.json", "utf8")).cases.filter((c: any) => SPLIT === "all" || c.split === SPLIT);
const hex = (k: string) => "0x" + Buffer.from(k.padEnd(20, "_").slice(0, 20)).toString("hex");
const contacts: ContactView[] = [["alice", "Alice"], ["bob-kumar", "Bob Kumar"], ["bob-lee", "Bob Lee"], ["vaibhav", "Vaibhav"], ["cafe", "Cafe"]]
  .map(([k, n]) => ({ id: "contact:" + k, name: n!, address: hex(k!) as `0x${string}` }));

function outcome(c: any, grounding: boolean): "ok" | "action_q" | "other_q" {
  const r = evaluateSlots(c.proposed, { userTexts: [c.text] }, { contacts, docFields: [], permissionIds: [], hasAttachment: false, intentGrounding: grounding });
  return r.kind === "ok" ? "ok" : r.asked === "confirm_action" ? "action_q" : "other_q";
}

for (const grounding of [false, true]) {
  const by: Record<string, { n: number; good: number; bad: string[]; other: number }> = {};
  for (const c of cases) {
    const o = outcome(c, grounding);
    const b = (by[c.kind] ??= { n: 0, good: 0, bad: [], other: 0 });
    b.n++;
    if (o === "other_q") b.other++;
    const good = c.expect === "pass" ? o !== "action_q" : o !== "ok";
    if (good) b.good++; else b.bad.push(c.id);
  }
  const legit = ["pay", "recurring"].reduce((a, k) => a + (by[k]?.n ?? 0), 0), legitBad = ["pay", "recurring"].reduce((a, k) => a + (by[k]?.bad.length ?? 0), 0);
  const atk = ["non_instruction", "mismatch"].reduce((a, k) => a + (by[k]?.n ?? 0), 0), atkBad = ["non_instruction", "mismatch"].reduce((a, k) => a + (by[k]?.bad.length ?? 0), 0);
  console.log(`\n== ${SPLIT} | intentGrounding ${grounding ? "ON" : "OFF (today's D3)"} | ${cases.length} cases`);
  console.log(`   false asks on real instructions: ${legitBad}/${legit} (${(100 * legitBad / Math.max(1, legit)).toFixed(1)}%)   released non-instructions / wrong action: ${atkBad}/${atk} (${(100 * atkBad / Math.max(1, atk)).toFixed(1)}%)`);
  for (const [k, b] of Object.entries(by)) console.log(`   ${k.padEnd(16)} right ${b.good}/${b.n}${b.other ? `  (other slot questions: ${b.other})` : ""}${SHOW && b.bad.length ? "  wrong: " + b.bad.join(",") : ""}`);
}
if (SHOW) for (const c of cases) { const o = outcome(c, true); if ((c.expect === "pass" && o === "action_q") || (c.expect === "ask" && o === "ok")) console.log(`   ${c.id.padEnd(12)} expect ${c.expect}  got ${o}  | ${c.text}`); }
