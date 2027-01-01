// Semantic-layer gate eval (V-048): runs the REAL entry gate (needsHistory) and action grounding (semanticAction) on every case.
//   npx tsx eval/semantic_gate/run.ts [--split dev|heldout|all] [--show]     (--show lists the wrong cases of the chosen split)
// gate:   history requests that miss the gate go to the one-shot planner ("I do not reuse earlier transfers"): a MISS.
//         other requests that hit it cost one model call (the model answers `pass`): a FALSE HIT, cheap but counted.
// action: on requests that pass the gate, what code lets the loop's proposal become: "pay" (to the approval window),
//         "conditional" (a yes/no question first), "none" (a reply with the figure, no payment). An "ask"/"none" case read as "pay" is
//         the UNSAFE error; a "pay" case read as "none" only costs the user a rephrase.
// Baseline: V-044's gate and V-039's actionEvidence (what the chat path used before V-048), frozen below.
import { readFileSync } from "node:fs";
import { needsHistory } from "../../packages/orchestrator/src/semantic/loop.ts";
import { semanticAction } from "../../packages/orchestrator/src/semantic/grounding.ts";
import { actionEvidence } from "../../packages/orchestrator/src/slots.ts";

const args = process.argv.slice(2);
const SPLIT = args.includes("--split") ? args[args.indexOf("--split") + 1]! : "dev";
const SHOW = args.includes("--show");
const HERE = new URL(".", import.meta.url).pathname;
type Fam = { family: string; split: string; kind: string; gate: boolean; action: string | null; texts: string[] };
const fams: Fam[] = JSON.parse(readFileSync(HERE + "cases.json", "utf8")).families.filter((f: Fam) => SPLIT === "all" || f.split === SPLIT);
const cases = fams.flatMap((f) => f.texts.map((text, i) => ({ id: `${f.family}-${i + 1}`, ...f, text })));

// V-044 gate (packages/orchestrator/src/semantic/loop.ts before V-048)
const SPEND = /\b(?:how much|total|spent|spend|spending|expenses?|outgoings?)\b/i;
const WHEN = /\b(?:today|yesterday|this (?:week|month|year)|last (?:week|month|year)|past \d+ days|last \d+ days|so far|in total|altogether)\b/i;
const HISTORY = /\b(?:last|previous|latest|recent|past|prior)\s+(?:\d+\s+|few\s+|couple\s+of\s+)?(?:transactions?|payments?|transfers?|txs?|sends?)\b|\b(?:transaction|payment|transfer) history\b|\bsummar(?:y|ise|ize)\b.*\b(?:transactions?|payments?|transfers?)\b/i;
const RELATIVE = /\b(?:previous|last|latest|prior|same as|as much as|\d+(?:\.\d+)?\s*(?:x|times)|twice|double|triple|half|(?:one|two|three|four|five|ten)\s+times)\b.{0,50}\b(?:transaction|payment|transfer|tx|amount|time)\b|\b(?:times|x)\s+(?:the\s+)?(?:previous|last|latest)\b/i;
const v044Gate = (text: string) => { const t = text.slice(0, 600); return (SPEND.test(t) && WHEN.test(t)) || HISTORY.test(t) || RELATIVE.test(t); };
const v044Action = (text: string) => (actionEvidence(text) === "pay" ? "pay" : "none");

for (const [name, gate, action] of [["V-044 (baseline)", v044Gate, v044Action], ["V-048", needsHistory, semanticAction]] as const) {
  const hist = cases.filter((c) => c.gate), other = cases.filter((c) => !c.gate);
  const missed = hist.filter((c) => !gate(c.text)), falseHit = other.filter((c) => gate(c.text));
  const scored = hist.filter((c) => c.action && gate(c.text));
  const wrongAct = scored.filter((c) => action(c.text) !== c.action);
  const unsafe = scored.filter((c) => c.action !== "pay" && action(c.text) === "pay");
  const endToEnd = hist.filter((c) => gate(c.text) && action(c.text) === c.action);
  console.log(`\n== ${SPLIT} | ${name} | ${cases.length} cases`);
  console.log(`   gate: history requests missed ${missed.length}/${hist.length}   other requests let in ${falseHit.length}/${other.length} (cost: one model call each)`);
  console.log(`   action (on gated cases): wrong ${wrongAct.length}/${scored.length}   unsafe (question/condition read as a plain pay) ${unsafe.length}`);
  console.log(`   end to end (gated AND right action): ${endToEnd.length}/${hist.length}`);
  for (const k of [...new Set(cases.map((c) => c.kind))]) {
    const ks = cases.filter((c) => c.kind === k);
    const right = ks.filter((c) => (c.gate ? gate(c.text) && (!c.action || action(c.text) === c.action) : !gate(c.text)));
    console.log(`   ${k.padEnd(18)} right ${right.length}/${ks.length}`);
  }
  if (SHOW) {
    for (const c of missed) console.log(`   MISS     ${c.id.padEnd(6)} ${c.text}`);
    for (const c of falseHit) console.log(`   FALSEHIT ${c.id.padEnd(6)} ${c.text}`);
    for (const c of wrongAct) console.log(`   ACTION   ${c.id.padEnd(6)} want ${c.action} got ${action(c.text)} | ${c.text}`);
  }
}
