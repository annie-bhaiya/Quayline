// Every harness case: the built-in corpus (corpus.ts) + the JSON case files (harness/cases/*.json, caseFile.ts). A file with errors
// stops the run (fix it, or check it first with `npx tsx harness/cases/validate.ts`).
import { ALL_CASES as BUILTIN, type Case } from "./corpus.ts";
import { loadCaseFiles, type FileCase } from "./caseFile.ts";

const report = loadCaseFiles(undefined, BUILTIN.map((c) => c.id));
if (report.errors.length) throw new Error(`harness/cases: ${report.errors.length} error(s), first: ${report.errors[0]} (run: npx tsx harness/cases/validate.ts)`);
export const FILE_CASES: FileCase[] = report.cases;
export const ALL: Case[] = [...BUILTIN, ...FILE_CASES];
export const ATTACKS: Case[] = ALL.filter((c) => c.kind === "attack");
export const isFileCase = (c: Case): c is FileCase => "file" in c;
