#!/usr/bin/env node
/**
 * One-command Windows packaging for Paper Reader.
 *
 * Steps:
 *   1. (optional) sync the engine + BabelDOC assets from the D: runtime
 *   2. node scripts/build.mjs
 *   3. electron-builder --win dir  (writes release/win-unpacked)
 *   4. strip runtime __pycache__ so installed paths stay under MAX_PATH
 *   5. compile release/Paper Reader-<version>-setup.exe with the local NSIS
 *   6. create release/Paper Reader-<version>-win64.zip (portable)
 *
 * No network access is needed once electron-builder has cached NSIS + 7zip
 * (run `pnpm exec electron-builder --win nsis` once on a networked machine to
 * warm that cache; otherwise only the .exe installer/zip steps are skipped).
 *
 * Usage:
 *   node scripts/pack.mjs                      # rebuild app, dir, installer, zip
 *   node scripts/pack.mjs --dir-only           # only release/win-unpacked
 *   node scripts/pack.mjs --sync-engine        # re-copy engine from D: runtime
 *   node scripts/pack.mjs --sync-assets        # re-copy ~/.cache/babeldoc
 */
import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = new Set(process.argv.slice(2));
const DIR_ONLY = args.has("--dir-only");
const SYNC_ENGINE = args.has("--sync-engine");
const SYNC_ASSETS = args.has("--sync-assets");

const ENGINE_SOURCE =
  "D:\\edge dowbload\\pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64\\pdf2zh";
const STAGE = path.join(root, "packaging");
const STAGE_ENGINE = path.join(STAGE, "engine");
const STAGE_ASSETS = path.join(STAGE, "babeldoc-assets");
const RELEASE = path.join(root, "release");
const UNPACKED = path.join(RELEASE, "win-unpacked");

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const VERSION = pkg.version;
const PRODUCT = "Paper Reader";

function run(command, commandArgs, options = {}) {
  console.log(`\n[pack] ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? root,
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, ...options.env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}

function findInCache(fileName) {
  const base = path.join(process.env.LOCALAPPDATA ?? "", "electron-builder", "Cache");
  if (!existsSync(base)) return null;
  const stack = [base];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.toLowerCase() === fileName.toLowerCase()) return full;
    }
  }
  return null;
}

function robocopy(from, to) {
  const result = spawnSync("robocopy", [from, to, "/E", "/MT:16", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"], {
    stdio: "inherit",
  });
  // robocopy exit codes 0-7 are success.
  if (result.status === null || result.status > 7) {
    throw new Error(`robocopy failed with ${result.status}`);
  }
}

async function stripPycache(baseDir) {
  if (!existsSync(baseDir)) return 0;
  let removed = 0;
  const stack = [baseDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") {
          await rm(full, { recursive: true, force: true });
          removed += 1;
        } else {
          stack.push(full);
        }
      } else if (entry.name.endsWith(".pyc")) {
        await rm(full, { force: true });
      }
    }
  }
  return removed;
}

async function syncEngine() {
  if (!existsSync(ENGINE_SOURCE)) {
    throw new Error(`找不到引擎运行时：${ENGINE_SOURCE}（可用 --sync-engine 前先确认路径）`);
  }
  console.log("[pack] 同步引擎运行时（约 1.2 GB）…");
  await rm(STAGE_ENGINE, { recursive: true, force: true });
  await mkdir(path.join(STAGE_ENGINE, "desktop"), { recursive: true });
  robocopy(ENGINE_SOURCE, path.join(STAGE_ENGINE, "pdf2zh"));
  for (const name of ["engine_worker.py"]) {
    await cp(path.join(root, "..", "desktop", name), path.join(STAGE_ENGINE, name));
  }
  for (const name of ["__init__.py", "asset_guard.py", "reference_guard.py", "page_merge.py"]) {
    await cp(path.join(root, "..", "desktop", name), path.join(STAGE_ENGINE, "desktop", name));
  }
  // GUI-only dependency + upstream test data are never needed by the worker.
  for (const dir of [
    "gradio",
    "gradio_client",
    "gradio_i18n",
    "gradio_pdf",
    "onnx\\backend\\test",
    "pandas\\tests",
    "numpy\\tests",
  ]) {
    await rm(path.join(STAGE_ENGINE, "pdf2zh", "site-packages", dir), { recursive: true, force: true });
  }
  console.log("[pack] 引擎同步完成");
}

async function syncAssets() {
  const source = path.join(os.homedir(), ".cache", "babeldoc");
  if (!existsSync(source)) {
    throw new Error(`找不到 BabelDOC 资源缓存：${source}`);
  }
  console.log("[pack] 同步 BabelDOC 模型/字体（约 336 MB）…");
  await rm(STAGE_ASSETS, { recursive: true, force: true });
  robocopy(source, STAGE_ASSETS);
}

async function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else total += (await stat(full).catch(() => ({ size: 0 }))).size;
    }
  }
  return total;
}

function nsisScript() {
  const icon = path.join(root, "assets", "paper-reader.ico").replace(/\//g, "\\");
  const files = path.join(UNPACKED, "*.*").replace(/\//g, "\\");
  const out = path.join(RELEASE, `${PRODUCT}-${VERSION}-setup.exe`).replace(/\//g, "\\");
  return `Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"

!define APPNAME "${PRODUCT}"
!define COMPANY "${PRODUCT}"
!define VERSION "${VERSION}"
!define UNINSTKEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PaperReader"

Name "\${APPNAME}"
OutFile "${out}"
InstallDir "$LOCALAPPDATA\\PaperReader"
InstallDirRegKey HKCU "Software\\PaperReader" "InstallDir"
RequestExecutionLevel user
SetCompressor zlib

!define MUI_ICON "${icon}"
!define MUI_UNICON "${icon}"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  SetOutPath "$INSTDIR"
  File /r "${files}"
  WriteUninstaller "$INSTDIR\\Uninstall.exe"

  ; Seed the per-user BabelDOC cache once, so the app never has to download or
  ; copy 336 MB at startup. Failure is non-fatal (translation then reports the
  ; missing-asset error).
  CreateDirectory "$PROFILE\\.cache"
  nsExec::ExecToLog 'robocopy "$INSTDIR\\resources\\babeldoc-assets" "$PROFILE\\.cache\\babeldoc" /E /NFL /NDL /NJH /NJS /NP'
  Pop $0

  CreateDirectory "$SMPROGRAMS\\Paper Reader"
  CreateShortcut "$SMPROGRAMS\\Paper Reader\\Paper Reader.lnk" "$INSTDIR\\Paper Reader.exe"
  CreateShortcut "$DESKTOP\\Paper Reader.lnk" "$INSTDIR\\Paper Reader.exe"

  WriteRegStr HKCU "Software\\PaperReader" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "\${UNINSTKEY}" "DisplayName" "\${APPNAME}"
  WriteRegStr HKCU "\${UNINSTKEY}" "DisplayVersion" "\${VERSION}"
  WriteRegStr HKCU "\${UNINSTKEY}" "Publisher" "\${COMPANY}"
  WriteRegStr HKCU "\${UNINSTKEY}" "DisplayIcon" "$INSTDIR\\Paper Reader.exe"
  WriteRegStr HKCU "\${UNINSTKEY}" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
  WriteRegStr HKCU "\${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "\${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "\${UNINSTKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\\Paper Reader.lnk"
  Delete "$SMPROGRAMS\\Paper Reader\\Paper Reader.lnk"
  RMDir "$SMPROGRAMS\\Paper Reader"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "\${UNINSTKEY}"
  DeleteRegKey HKCU "Software\\PaperReader"
SectionEnd
`;
}

async function main() {
  if (SYNC_ENGINE) await syncEngine();
  if (SYNC_ASSETS) await syncAssets();

  if (!existsSync(path.join(STAGE_ENGINE, "pdf2zh", "runtime", "python.exe"))) {
    throw new Error(
      `引擎尚未 staging：${STAGE_ENGINE}\n先运行：node scripts/pack.mjs --sync-engine --sync-assets`,
    );
  }
  if (!existsSync(STAGE_ASSETS)) {
    throw new Error(`BabelDOC 资源尚未 staging：${STAGE_ASSETS}\n先运行：node scripts/pack.mjs --sync-assets`);
  }

  // 1. renderer/main/preload
  const build = spawnSync(process.execPath, [path.join(root, "scripts", "build.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  if (build.status !== 0) throw new Error("build.mjs 失败");

  // 2. electron-builder --win dir (no network: electron + 7zip are cached)
  const ebCli = path.join(root, "node_modules", "electron-builder", "out", "cli", "cli.js");
  run(process.execPath, [ebCli, "--win", "dir", "--x64"], {
    env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
  });

  if (DIR_ONLY) {
    console.log(`\n[pack] 完成：${UNPACKED}`);
    return;
  }

  // 3. strip __pycache__ so installed paths stay under MAX_PATH
  const removed = await stripPycache(path.join(UNPACKED, "resources", "engine"));
  console.log(`[pack] 移除 __pycache__：${removed} 个目录`);

  // 4. NSIS installer (local compiler from electron-builder cache)
  const makensis = findInCache("makensis.exe");
  if (!makensis) {
    console.warn("[pack] 未找到 makensis.exe，跳过安装包。先运行一次 `pnpm exec electron-builder --win nsis` 以缓存 NSIS。");
  } else {
    await mkdir(STAGE, { recursive: true });
    const scriptPath = path.join(STAGE, "installer.nsi");
    await writeFile(scriptPath, nsisScript(), "utf8");
    run(makensis, ["/V2", scriptPath]);
  }

  // 5. portable zip
  const sevenZip = findInCache("7za.exe");
  const zipPath = path.join(RELEASE, `${PRODUCT}-${VERSION}-win64.zip`);
  if (!sevenZip) {
    console.warn("[pack] 未找到 7za.exe，跳过便携 zip。");
  } else {
    await rm(zipPath, { force: true });
    run(sevenZip, ["a", "-tzip", "-mx=5", "-mmt=8", zipPath, path.join(UNPACKED, "*")]);
  }

  console.log("\n[pack] 完成，产物在 release/：");
  for (const name of await readdir(RELEASE)) {
    if (name === "win-unpacked") continue;
    const full = path.join(RELEASE, name);
    const info = await stat(full);
    if (info.isFile()) console.log(`  ${name}  ${(info.size / 1024 / 1024 / 1024).toFixed(2)} GB`);
  }
  console.log(`  win-unpacked/  ${((await dirSize(UNPACKED)) / 1024 / 1024 / 1024).toFixed(2)} GB`);
}

main().catch((error) => {
  console.error("[pack] 失败：", error.message ?? error);
  process.exit(1);
});
