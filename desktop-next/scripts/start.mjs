/** Launch Electron against the freshly built bundle (dev entry, no packaging). */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Some shells export ELECTRON_RUN_AS_NODE, which turns Electron into plain Node
// and breaks every app-level API. Strip it for the app process only.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.ELECTRON_ENABLE_LOGGING = env.ELECTRON_ENABLE_LOGGING ?? "1";

const child = spawn(electronPath, [root, ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});

child.on("close", (code) => process.exit(code ?? 0));
