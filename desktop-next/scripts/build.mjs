/**
 * Build script: esbuild for main/preload (CJS) and the React renderer (ESM),
 * then copy the renderer HTML/CSS, pdf.js runtime assets and the Python host.
 *
 * pdf.js is intentionally NOT bundled: it is copied verbatim and loaded as
 * native ESM through the app:// protocol, so the loader order required by
 * pdf.js v6 (globalThis.pdfjsLib before the viewer components) is explicit.
 */
import { build } from "esbuild";
import { cp, mkdir, rm, readdir, copyFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import postcss from "postcss";
import tailwindcss from "@tailwindcss/postcss";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, "build");
const rendererDir = path.join(outDir, "renderer");
const pdfjsSrc = path.join(root, "node_modules", "pdfjs-dist");

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: false,
  logLevel: "info",
  external: ["electron"],
};

async function main() {
  // Windows can briefly return EBUSY/EPERM when a just-killed helper process
  // still holds the build directory (e.g. Python host cwd = build/). Retry a
  // few times rather than failing the whole build on a transient lock.
  // Keep verification artefacts (reports/, shots/) across rebuilds: they are the
  // evidence trail for the stage reports, and wiping them made earlier runs look
  // like they never happened.
  for (const name of ["renderer", "python", "main.cjs", "preload.cjs"]) {
    await removeDirWithRetry(path.join(outDir, name));
  }
  await mkdir(rendererDir, { recursive: true });

  await build({
    ...shared,
    entryPoints: [path.join(root, "electron", "main.ts")],
    outfile: path.join(outDir, "main.cjs"),
    format: "cjs",
  });

  await build({
    ...shared,
    entryPoints: [path.join(root, "electron", "preload.ts")],
    outfile: path.join(outDir, "preload.cjs"),
    format: "cjs",
  });

  await build({
    bundle: true,
    platform: "browser",
    target: "chrome130",
    format: "esm",
    jsx: "automatic",
    sourcemap: false,
    logLevel: "info",
    entryPoints: [path.join(root, "src", "app", "main.tsx")],
    outfile: path.join(rendererDir, "app.js"),
    define: { "process.env.NODE_ENV": '"production"' },
  });

  // App icon assets (window/taskbar icon).
  const assetsOut = path.join(outDir, "assets");
  await mkdir(assetsOut, { recursive: true });
  try {
    const assetEntries = await readdir(path.join(root, "assets"));
    for (const name of assetEntries) {
      await copyFile(path.join(root, "assets", name), path.join(assetsOut, name));
    }
  } catch (error) {
    console.warn("assets 复制跳过：", error.message);
  }
  await copyFile(path.join(root, "renderer", "index.html"), path.join(rendererDir, "index.html"));
  await copyFile(path.join(root, "renderer", "bootstrap.js"), path.join(rendererDir, "bootstrap.js"));

  // One ordered stylesheet: Tailwind/HeroUI, existing PDF rules, then app tokens.
  // Process before shipping; no runtime CDN, CSS compiler or network access.
  const themePath = path.join(root, "src", "app", "theme.css");
  const theme = await postcss([tailwindcss({ base: root })]).process(await readFile(themePath, "utf8"), {
    from: themePath, to: path.join(rendererDir, "app.css"), map: false,
  });
  await writeFile(path.join(rendererDir, "app.css"), theme.css);

  // Stylesheets. `src/app/*.css` is imported from `src/app/main.tsx`, so
  // esbuild bundles them into `build/renderer/app.css`; that bundle must win.
  // We still copy each CSS file under its own name for direct <link> users,
  // and only synthesise app.css from styles.css when esbuild produced none
  // (prototype-era compatibility).
  const appCssDir = path.join(root, "src", "app");
  const cssEntries = await readdir(appCssDir).catch(() => []);
  for (const name of cssEntries) {
    if (!name.toLowerCase().endsWith(".css")) continue;
    await copyFile(path.join(appCssDir, name), path.join(rendererDir, name));
  }
  const bundledCss = path.join(rendererDir, "app.css");
  if (!(await pathExists(bundledCss)) && (await pathExists(path.join(appCssDir, "styles.css")))) {
    await copyFile(path.join(appCssDir, "styles.css"), bundledCss);
    console.log("styles.css → app.css（esbuild 未产出 bundle CSS，使用兼容复制）");
  }

  // pdf.js runtime assets (worker, viewer components, CSS, cmaps, fonts, wasm).
  const pdfjsOut = path.join(rendererDir, "pdfjs");
  await mkdir(path.join(pdfjsOut, "build"), { recursive: true });
  await mkdir(path.join(pdfjsOut, "web"), { recursive: true });
  for (const name of ["pdf.mjs", "pdf.worker.mjs"]) {
    await copyFile(path.join(pdfjsSrc, "build", name), path.join(pdfjsOut, "build", name));
  }
  await copyFile(path.join(pdfjsSrc, "web", "pdf_viewer.mjs"), path.join(pdfjsOut, "web", "pdf_viewer.mjs"));
  await copyFile(path.join(pdfjsSrc, "web", "pdf_viewer.css"), path.join(pdfjsOut, "web", "pdf_viewer.css"));
  await cp(path.join(pdfjsSrc, "web", "images"), path.join(pdfjsOut, "web", "images"), { recursive: true });
  for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs", "image_decoders"]) {
    await cp(path.join(pdfjsSrc, dir), path.join(pdfjsOut, dir), { recursive: true });
  }

  // Python host (stage 2): app_host.py plus core/*. Tests and bytecode caches
  // never ship, the host entry is launched as build/python/app_host.py.
  const pythonSrc = path.join(root, "python");
  const pythonOut = path.join(outDir, "python");
  if (!(await pathExists(pythonSrc))) {
    console.warn("python 复制跳过：", pythonSrc, "不存在（阶段 2 host 尚未落盘）");
  } else {
    await cp(pythonSrc, pythonOut, {
      recursive: true,
      filter: (source) => {
        const relative = path.relative(pythonSrc, source);
        if (!relative) return true;
        const segments = relative.split(path.sep);
        if (segments.some((segment) => segment === "__pycache__" || segment === "tests")) return false;
        return !source.endsWith(".pyc");
      },
    });
    const copied = await countFiles(pythonOut);
    if (!(await pathExists(path.join(pythonOut, "app_host.py")))) {
      throw new Error(`python 复制不完整：缺少 ${path.join(pythonOut, "app_host.py")}`);
    }
    console.log(`python 复制完成 → ${pythonOut}（${copied} 个文件）`);
  }

  console.log("build 完成 →", outDir);
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function removeDirWithRetry(target, attempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const retryable = ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error?.code);
      if (!retryable || attempt >= attempts) throw error;
      console.warn(`build 目录暂被占用（${error.code}），重试 ${attempt}/${attempts}…`);
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

async function countFiles(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) total += await countFiles(path.join(dir, entry.name));
    else total += 1;
  }
  return total;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
