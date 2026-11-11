/** Launch Electron against the freshly built bundle (dev entry, no packaging). */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Some shells export ELECTRON_RUN_AS_NODE, which turns Electron into plain Node
// and breaks every app-level API. Strip it for the app process only.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// Dev checkout: pin the Python runtime and the engine worker explicitly instead
// of letting the host scan for them (packaged builds get these from main.ts).
if (!env.PAPER_READER_ENGINE) {
  const engineCandidates = [
    path.join(root, "..", "engine", "pdf2zh"),
    path.join(path.dirname(path.dirname(path.dirname(root))), "pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64", "pdf2zh"),
  ];
  const engine = engineCandidates.find((candidate) => existsSync(path.join(candidate, "runtime", "python.exe")));
  if (engine) {
    env.PAPER_READER_ENGINE = engine;
    env.PAPER_READER_PYTHON = path.join(engine, "runtime", "python.exe");
    env.PAPER_READER_ENGINE_WORKER = path.join(path.dirname(root), "desktop", "engine_worker.py");
  }
}
env.ELECTRON_ENABLE_LOGGING = env.ELECTRON_ENABLE_LOGGING ?? "1";

const child = spawn(electronPath, [root, ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});

child.on("close", (code) => process.exit(code ?? 0));
