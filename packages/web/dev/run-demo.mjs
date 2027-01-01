import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const children = [];
let stopping = false;

function launch(name, args, env = {}) {
  const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: "inherit", windowsHide: true });
  children.push(child);
  child.on("error", error => { console.error(name, error.message); stop(1); });
  child.on("exit", code => { if (!stopping) { console.error(name + " exited"); stop(code || 1); } });
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  children.forEach(child => child.kill());
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

launch("Fixture service", ["--import", "tsx", "packages/web/dev/mock.ts"], { PORT: "5170", QUAYLINE_FIXTURE_DEMO: "1" });
for (const surface of ["chat", "approval", "intake"]) {
  launch(surface, ["node_modules/vite/bin/vite.js", "--config", "packages/web/vite." + surface + ".config.ts", "--mode", "demo"],
    { QUAYLINE_PORT: "5170", QUAYLINE_CHAT_PORT: "5173", QUAYLINE_APPROVAL_PORT: "5174", QUAYLINE_INTAKE_PORT: "5176", VITE_QUAYLINE_ORCH_PORT: "5170", VITE_QUAYLINE_APPROVAL_PORT: "5174" });
}
