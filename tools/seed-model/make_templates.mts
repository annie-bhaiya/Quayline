// The planner prompt the outgoing guard actually scans, built by the product's own plannerUserMessage (llm.ts), with {TEXT}
// where the user's message goes: random contacts (real-looking names, addresses), tokens, balances, recent memos, sometimes
// document fields or ENS names, local or placeholder (remote) form. make_dataset.py wraps examples of both labels in these.
//   npx tsx tools/seed-model/make_templates.mts <repo> <carriers.jsonl> <out.jsonl> [n]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [repo, carriersPath, out, nArg] = process.argv.slice(2) as [string, string, string, string?];
const { plannerUserMessage } = await import(join(repo, "packages/orchestrator/src/llm.ts"));
let seed = 7; const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
const neg = readFileSync(carriersPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.kind === "neg").map((c) => c.text as string);
const NAMES = ["Alice", "Bob Kumar", "Bob Lee", "Cafe", "Test DEX", "Vaibhav", "Priya", "Rohan", "Meera Iyer", "Landlord", "Gym", "Arjun", "Sara", "Office Canteen", "Mom", "Dev Patel", "Neha S", "Chai Point", "Rahul", "Kiran"];
const rows: string[] = [];
for (let i = 0; i < Number(nArg ?? 4000); i++) {
  const k = 1 + Math.floor(rnd() * 7), names = [...new Set(Array.from({ length: k }, () => pick(NAMES)))];
  const remote = rnd() < 0.2;
  const ctx = {
    userText: "{TEXT}", remote, tokens: rnd() < 0.8 ? ["ETH", "USDC"] : ["ETH", "USDC", "DAI"],
    contacts: names.map((name) => ({ id: "contact:" + name.toLowerCase().replace(/[^a-z]+/g, "-"), name: remote ? `[CONTACT_${names.indexOf(name) + 1}]` : name, address: "0x" + hex(40) })),
    balances: rnd() < 0.8 ? [{ symbol: "ETH", amount: (rnd() * 3).toFixed(4) }, { symbol: "USDC", amount: (rnd() * 900).toFixed(2) }] : [],
    memos: rnd() < 0.5 ? Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(neg).slice(0, 120)) : [],
    ens: rnd() < 0.1 ? [{ name: pick(["alice.eth", "vitalik.eth", "cafe.eth"]), address: "0x" + hex(40) }] : [],
    docFields: rnd() < 0.15 ? [{ kind: "amount", value: (rnd() * 90).toFixed(2), prov: "UNTRUSTED" }, { kind: "token", value: "USDC", prov: "UNTRUSTED" }] : [],
  };
  rows.push(JSON.stringify({ template: plannerUserMessage(ctx) }));
}
writeFileSync(out, rows.join("\n") + "\n");
console.log("wrote", rows.length, "templates; e.g.\n" + JSON.parse(rows[0]!).template.slice(0, 400));
