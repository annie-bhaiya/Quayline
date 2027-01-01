// Portable checks without a wallet, a funded chain or a hosted planner.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
function run(tool, ...args) {
  const result = spawnSync(process.execPath, ["node_modules/" + tool, ...args], {
    cwd, stdio: "inherit", windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const project of ["web", "ui", "orchestrator"]) {
  run("typescript/bin/tsc", "--noEmit", "-p", "packages/" + project);
}
for (const surface of ["chat", "approval", "intake"]) {
  for (const config of [
    "packages/web/vite." + surface + ".config.ts",
    "packages/ui/" + surface + "/vite.config.ts",
  ]) run("vite/bin/vite.js", "build", "--config", config);
}
const tests = "vitest/vitest.mjs";
run(tests, "run", "packages/ui/test", "packages/web/test", "packages/shared/test",
  ...["pipeline", "hardening", "semantic", "slots", "validators"].map(
    name => "packages/orchestrator/test/" + name + ".test.ts"
  ), "scripts/uiFlavour.test.ts", "scripts/liveMode.test.ts");
run(tests, "run", "packages/orchestrator/test/windowAuth.test.ts", "-t", "malformed object");
