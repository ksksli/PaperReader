/**
 * Electron main process.
 *
 * Security posture:
 *  - contextIsolation / sandbox / no nodeIntegration in the renderer
 *  - renderer never sees filesystem paths: it only gets opaque document tokens
 *  - PDF bytes are served through a custom protocol with Range support
 *  - the app bundle itself is served through a privileged custom scheme so that
 *    native ESM (pdf.js) works without weakening webSecurity
 *  - every IPC channel validates the sender frame and its URL
 *  - the only renderer-facing surfaces are the business whitelist, `doc.*`,
 *    `task.*` and the controlled `import.*` entry points
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  screen,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { createReadStream, existsSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import {
  DEFAULT_ERROR_MESSAGES,
  IPC_CHANNELS,
  LIMITS,
  METHODS,
  isBridgeEventName,
  type BridgeEvent,
  type BusinessCallResult,
  type DocHandleInfo,
  type ExportTranslationResult,
  type HostErrorCode,
  type HostEvent,
  type ImportPathsResult,
  type ImportPickResult,
  type LibraryHandleResult,
  type RevealResult,
  type TranslationStatusResult,
} from "../shared/protocol";
import { PythonHost, isHostError, redactSecrets } from "./python-host";
import { registerBusinessIpc } from "./business";

// main.ts is compiled to CommonJS (build/main.cjs), so __dirname is the build dir.
const BUILD_DIR = __dirname;
const RENDERER_DIR = path.join(BUILD_DIR, "renderer");
const APP_ORIGIN = "app://bundle";

/** Methods the file protocols answer; everything else is 405 + Allow. */
const ALLOW_METHODS = "GET, HEAD, OPTIONS";
/**
 * Explicit opt-in `--hidden` (or PAPER_READER_HIDDEN=1): create the real window
 * (renderer/CDP work normally) but never show it, so automation does not steal
 * focus from the user. Normal launches stay visible.
 */
const HIDDEN_MODE = process.argv.includes("--hidden") || process.env.PAPER_READER_HIDDEN === "1";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
  {
    scheme: "pdfdoc",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

/**
 * token -> registered document descriptor. Only the main process can add or
 * remove entries, so a renderer can address a file but never learn its path.
 */
interface DocumentToken {
  path: string;
  /** Stable sha256(realpath) reader identity, used for invalidation. */
  documentId: string;
  side: "original" | "translation";
  issuedAt: number;
}

const documents = new Map<string, DocumentToken>();

let mainWindow: BrowserWindow | null = null;

function issueToken(descriptor: Omit<DocumentToken, "issuedAt">): string {
  const token = crypto.randomBytes(12).toString("hex");
  documents.set(token, { ...descriptor, issuedAt: Date.now() });
  return token;
}

/** Reuse only the token that matches path+documentId+side; new file → new token. */
function tokenForDocument(filePath: string, documentId: string, side: DocumentToken["side"]): string {
  for (const [token, entry] of documents) {
    if (entry.path === filePath && entry.documentId === documentId && entry.side === side) return token;
  }
  return issueToken({ path: filePath, documentId, side });
}

/**
 * Drop stale handles after the host reports that a document changed. A newly
 * published translation must get a fresh token so the renderer can never read
 * the previous PDF through a reused handle.
 */
function invalidateDocumentTokens(documentId: string, side?: DocumentToken["side"]): number {
  let removed = 0;
  for (const [token, entry] of [...documents]) {
    if (entry.documentId !== documentId) continue;
    if (side && entry.side !== side) continue;
    documents.delete(token);
    removed += 1;
  }
  return removed;
}

/** pdfdoc:// handler lookup; returns the resolved path for a live token. */
function pathForToken(token: string): string | undefined {
  return documents.get(token)?.path;
}

/**
 * Stable document identity for renderer-side persistence (last read page, notes,
 * ...). It is derived from the canonical filesystem path, so it survives process
 * restarts, unlike the random process-lifetime `token` that is only used to
 * address documents through the `pdfdoc://` protocol.
 */
function docIdFor(filePath: string): string {
  let canonical: string;
  try {
    canonical = realpathSync.native(filePath);
  } catch {
    canonical = path.resolve(filePath);
  }
  // Windows filesystems are case-insensitive; normalize so different path casing
  // (dialog selection vs. fixture scan) maps to the same id.
  if (process.platform === "win32") canonical = canonical.toLowerCase();
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".pfb": "application/octet-stream",
  ".icc": "application/octet-stream",
  ".pdf": "application/pdf",
};

function mimeFor(filePath: string): string {
  return MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** pdf.js fetches cmaps/fonts across schemes; be explicit instead of relying on Electron defaults. */
function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
  };
}

function optionsResponse(): Response {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

/**
 * Shared method matrix for both file protocols. Only the methods we actually
 * implement are answered; anything else (POST, PUT, DELETE, ...) is rejected
 * with 405 and an explicit Allow header instead of being treated as a GET.
 */
function methodGuard(request: Request): Response | null {
  if (request.method === "OPTIONS") return optionsResponse();
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...corsHeaders(), Allow: ALLOW_METHODS } });
  }
  return null;
}

type ByteRange = { start: number; end: number } | { unsatisfiable: true };

/**
 * Parse a single `Range: bytes=...` header.
 *
 * Returns `null` when the header must be ignored and the whole representation
 * served as 200: malformed syntax, a non-bytes unit, or multiple ranges. RFC
 * 9110 §14.2 explicitly allows a server to ignore Range; multi-range responses
 * are not implemented here, so falling back to the full response is the
 * standard-permitted behavior instead of inventing a non-standard 206.
 *
 * Returns `{ unsatisfiable: true }` for a syntactically valid but unsatisfiable
 * range: reversed bounds (`bytes=10-2`), a zero suffix (`bytes=-0`), or a start
 * at/after EOF. Those must become 416 + `Content-Range: bytes *` and must never
 * be rewritten into a "close enough" 206.
 */
function parseByteRange(headerValue: string | null, size: number): ByteRange | null {
  if (!headerValue) return null;
  const unit = /^bytes\s*=\s*(.+)$/i.exec(headerValue.trim());
  if (!unit) return null;
  const spec = unit[1].trim();
  if (spec.includes(",")) return null;
  const single = /^(\d*)-(\d*)$/.exec(spec);
  if (!single || (single[1] === "" && single[2] === "")) return null;
  const [, rawStart, rawEnd] = single;

  if (rawStart === "") {
    // suffix form: bytes=-N -> last N bytes (N must be >= 1).
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { unsatisfiable: true };
    if (size === 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return { unsatisfiable: true };
  let end: number;
  if (rawEnd === "") {
    end = size - 1;
  } else {
    end = Number(rawEnd);
    // A huge last-byte-pos is clamped to the end of the file per RFC 9110.
    if (!Number.isSafeInteger(end)) end = Number.MAX_SAFE_INTEGER;
  }
  if (end < start) return { unsatisfiable: true };
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Stream a file without buffering it in the main process, and tie the OS stream
 * lifetime to the request's AbortSignal so a cancelled fetch/range request does
 * not keep reading a large PDF.
 */
function fileStream(
  filePath: string,
  options: { start?: number; end?: number },
  signal: AbortSignal,
): ReadableStream {
  const stream = createReadStream(filePath, options);
  if (signal.aborted) {
    stream.destroy();
  } else {
    const onAbort = () => stream.destroy();
    signal.addEventListener("abort", onAbort, { once: true });
    stream.once("close", () => signal.removeEventListener("abort", onAbort));
  }
  return Readable.toWeb(stream) as ReadableStream;
}

/** Serve a file with byte-range support (pdf.js requests ranges for big files). */
async function serveFile(filePath: string, request: Request): Promise<Response> {
  const stat = await fs.stat(filePath);
  const type = mimeFor(filePath);
  const size = stat.size;
  const common: Record<string, string> = {
    ...corsHeaders(),
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };

  const range = parseByteRange(request.headers.get("range"), size);
  if (range && "unsatisfiable" in range) {
    return new Response(null, {
      status: 416,
      headers: { ...common, "Content-Range": `bytes */${size}`, "Content-Length": "0" },
    });
  }

  if (range) {
    const headers = {
      ...common,
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      "Content-Length": String(range.end - range.start + 1),
    };
    // HEAD carries the same representation headers as GET but never a body.
    if (request.method === "HEAD") return new Response(null, { status: 206, headers });
    return new Response(fileStream(filePath, range, request.signal), { status: 206, headers });
  }

  const headers = { ...common, "Content-Length": String(size) };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  // Non-range GET: streamed (not readFile), so a large PDF is never fully
  // allocated in the main process; aborting the request destroys the stream.
  return new Response(fileStream(filePath, {}, request.signal), { status: 200, headers });
}

function registerProtocols(): void {
  protocol.handle("app", async (request) => {
    const methodError = methodGuard(request);
    if (methodError) return methodError;
    let relative = "";
    try {
      relative = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "");
    } catch {
      return new Response("bad request", { status: 400 });
    }
    const target = path.normalize(path.join(RENDERER_DIR, relative || "index.html"));
    if (!isInside(RENDERER_DIR, target)) {
      return new Response("forbidden", { status: 403 });
    }
    try {
      return await serveFile(target, request);
    } catch {
      return new Response("not found", { status: 404 });
    }
  });

  protocol.handle("pdfdoc", async (request) => {
    const methodError = methodGuard(request);
    if (methodError) return methodError;
    const url = new URL(request.url);
    const token = url.pathname.replace(/^\/+/, "").split("/")[0] || url.hostname;
    const filePath = pathForToken(token);
    if (!filePath) return new Response("unknown document", { status: 404 });
    try {
      return await serveFile(filePath, request);
    } catch {
      return new Response("not found", { status: 404 });
    }
  });
}

/** Only the top frame of our own bundle may talk to the main process. */
function assertTrusted(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame.parent !== null) {
    throw new Error("untrusted sender frame");
  }
  if (frame !== event.sender.mainFrame) {
    throw new Error("untrusted sender");
  }
  if (!frame.url.startsWith(`${APP_ORIGIN}/`)) {
    throw new Error(`untrusted origin: ${frame.url}`);
  }
  if (mainWindow && event.sender !== mainWindow.webContents) {
    throw new Error("untrusted webContents");
  }
}

function handle<Args extends unknown[], Result>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrusted(event);
    return handler(event, ...(args as Args));
  });
}

function createWindow(): void {
  // Formal layout: 1440×900, clamped to the display work area (minus a small
  // margin) so the window never opens larger than the usable desktop.
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.max(900, Math.min(1440, workArea.width - 48));
  const height = Math.max(600, Math.min(900, workArea.height - 48));
  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 900,
    minHeight: 600,
    // `--hidden`: real window + renderer, but no visible frame focusing the user.
    show: !HIDDEN_MODE,
    // No native menu bar: the app has its own toolbar, and File/Edit/View rows
    // had no working commands.
    autoHideMenuBar: true,
    backgroundColor: "#f6f7f9",
    title: "Paper Reader",
    // App icon = brand mark (same asset as the former sidebar logo).
    icon: existsSync(path.join(BUILD_DIR, "assets", "paper-reader.ico"))
      ? path.join(BUILD_DIR, "assets", "paper-reader.ico")
      : undefined,
    webPreferences: {
      preload: path.join(BUILD_DIR, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  const wc = mainWindow.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event, target) => {
    if (!target.startsWith(`${APP_ORIGIN}/`)) event.preventDefault();
  });
  wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  wc.session.setPermissionCheckHandler(() => false);

  wc.on("console-message", (details) => {
    console.log(`[renderer:${details.level}] ${details.message}  (${details.sourceId}:${details.lineNumber})`);
  });
  wc.on("render-process-gone", (_event, details) => {
    console.error("[renderer gone]", JSON.stringify(details));
  });
  wc.on("did-fail-load", (_event, code, description, url) => {
    console.error("[did-fail-load]", code, description, url);
  });

  void mainWindow.loadURL(`${APP_ORIGIN}/index.html`);
  mainWindow.on("closed", () => {
    mainWindow = null;
    // Tokens are process-lifetime handles; drop them when the window goes away.
    documents.clear();
  });
}

// ---------------------------------------------------------------------------
// Stage 3+4 bridge: document handles, task events, import/export/reveal
// ---------------------------------------------------------------------------

function ok<T>(result: T): BusinessCallResult<T> {
  return { ok: true, result };
}

function fail(code: HostErrorCode, message?: string): BusinessCallResult<never> {
  return { ok: false, error: { code, message: message?.trim() ? message : DEFAULT_ERROR_MESSAGES[code] } };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Library record ids (20 hex) and stable documentIds (24 hex) are both valid. */
function isHandleId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{20,24}$/.test(value);
}

function isHandleSide(value: unknown): value is "original" | "translation" {
  return value === "original" || value === "translation";
}

/**
 * Forward one host event to every renderer. Invalid/unknown names are dropped;
 * `library.changed` also invalidates the corresponding document tokens so a
 * newly published translation is only reachable through a fresh handle.
 */
function forwardHostEvent(event: HostEvent): void {
  if (!isBridgeEventName(event.event)) return;
  const data = isPlainRecord(event.data) ? event.data : {};
  const payload: BridgeEvent = { event: event.event, data };
  if (typeof event.jobId === "string" && event.jobId.length > 0) payload.jobId = event.jobId;
  if (typeof event.documentId === "string" && event.documentId.length > 0) payload.documentId = event.documentId;

  if (payload.event === "library.changed" && payload.documentId) {
    const reason = typeof data.reason === "string" ? data.reason : "";
    if (reason === "translation-linked" || reason === "translation-changed") {
      invalidateDocumentTokens(payload.documentId, "translation");
    } else if (reason === "removed") {
      invalidateDocumentTokens(payload.documentId);
    }
  }

  const windows = BrowserWindow.getAllWindows();
  for (const window of windows) {
    try {
      window.webContents.send(IPC_CHANNELS.taskEvent, payload);
    } catch {
      // Window may be closing; never let event forwarding crash main.
    }
  }
  if (windows.length > 0) {
    console.log(
      `[bridge:event] ${payload.event} job=${payload.jobId ?? "-"} doc=${payload.documentId ?? "-"}`,
    );
  }
}

/** Subscribe the main process to every forwarded host event. */
function bindHostEvents(active: PythonHost): void {
  active.on("*", forwardHostEvent);
}

/** Main-process-only call to `library.handle`; the path never leaves main. */
async function resolveLibraryHandle(
  id: string,
  side: "original" | "translation",
  hostOverride?: PythonHost | null,
): Promise<BusinessCallResult<LibraryHandleResult>> {
  const active = hostOverride === undefined ? host : hostOverride;
  if (!active || !active.isRunning) return fail("HOST_NOT_READY");
  try {
    const result = await active.request(METHODS.libraryHandle, { id, side }, { timeoutMs: 15_000 });
    if (!result || typeof result.path !== "string") return fail("INTERNAL", "host 未返回有效路径");
    return ok(result);
  } catch (error) {
    if (isHostError(error)) return fail(error.code, redactSecrets(error.message));
    return fail("INTERNAL", error instanceof Error ? redactSecrets(error.message) : "未知错误");
  }
}

/** Library record documentId (stable reader key) for token invalidation. */
async function libraryDocumentId(active: PythonHost, id: string): Promise<string | null> {
  try {
    const list = await active.request(METHODS.libraryList, {}, { timeoutMs: 15_000 });
    const document = list.documents.find((entry) => entry.id === id);
    return typeof document?.documentId === "string" && document.documentId.length > 0 ? document.documentId : null;
  } catch {
    return null;
  }
}

/**
 * `doc.handle`: resolve a registered file, validate it still exists, issue or
 * reuse a `pdfdoc://` token. The absolute path is intentionally dropped here.
 */
async function handleDocHandle(
  idInput: unknown,
  sideInput: unknown,
  hostOverride?: PythonHost | null,
): Promise<BusinessCallResult<DocHandleInfo>> {
  if (!isHandleId(idInput)) return fail("BAD_PARAMS", "id 必须是 20/24 位 hex 字符串");
  if (!isHandleSide(sideInput)) return fail("BAD_PARAMS", 'side 必须是 "original" | "translation"');
  const resolved = await resolveLibraryHandle(idInput, sideInput, hostOverride);
  if (!resolved.ok) return resolved;

  const filePath = path.resolve(resolved.result.path);
  let stats;
  try {
    stats = await fs.stat(filePath);
  } catch {
    return fail("NOT_FOUND", "文件不存在或不可读");
  }
  if (!stats.isFile()) return fail("NOT_FOUND", "目标不是文件");
  if (!filePath.toLowerCase().endsWith(".pdf")) return fail("INVALID_PATH", "目标不是 PDF");
  // Tokens are invalidated per *library* documentId (original-path hash), not per
  // resolved file hash — after a new translation is published the old translation
  // token must die even though it pointed at a different file.
  const active = hostOverride === undefined ? host : hostOverride;
  const documentId =
    (active && active.isRunning ? await libraryDocumentId(active, idInput) : null) ?? docIdFor(filePath);
  const token = tokenForDocument(filePath, documentId, sideInput);
  return ok({
    token,
    name: typeof resolved.result.name === "string" && resolved.result.name ? resolved.result.name : path.basename(filePath),
    size: stats.size,
  });
}

/** `task.snapshot`: current/last translation state straight from the host. */
async function readTranslationSnapshot(
  hostOverride?: PythonHost | null,
): Promise<BusinessCallResult<TranslationStatusResult>> {
  const active = hostOverride === undefined ? host : hostOverride;
  if (!active || !active.isRunning) return fail("HOST_NOT_READY");
  try {
    const status = await active.request(METHODS.translationStatus, {}, { timeoutMs: 15_000 });
    return ok(status);
  } catch (error) {
    if (isHostError(error)) return fail(error.code, redactSecrets(error.message));
    return fail("INTERNAL", error instanceof Error ? redactSecrets(error.message) : "未知错误");
  }
}

/** Bounded validation for renderer/drag-drop supplied import paths. */
async function validateImportPaths(
  input: unknown,
): Promise<{ paths: string[]; rejected: { path: string; reason: string }[] } | { error: string }> {
  if (!Array.isArray(input)) return { error: "paths 必须是数组" };
  if (input.length === 0) return { error: "paths 不能为空" };
  if (input.length > LIMITS.maxImportPaths) return { error: `一次最多导入 ${LIMITS.maxImportPaths} 个文件` };
  const paths: string[] = [];
  const rejected: { path: string; reason: string }[] = [];
  for (const raw of input) {
    const label = typeof raw === "string" ? raw : "";
    if (typeof raw !== "string") {
      rejected.push({ path: label, reason: "不是字符串" });
      continue;
    }
    if (raw.length === 0 || raw.length > LIMITS.maxPathLength) {
      rejected.push({ path: label, reason: "路径长度非法" });
      continue;
    }
    if (raw.includes("\u0000")) {
      rejected.push({ path: label, reason: "路径包含 NUL" });
      continue;
    }
    if (!path.isAbsolute(raw)) {
      rejected.push({ path: label, reason: "必须是绝对路径" });
      continue;
    }
    if (!raw.toLowerCase().endsWith(".pdf")) {
      rejected.push({ path: label, reason: "必须是 PDF 文件" });
      continue;
    }
    try {
      const stats = await fs.stat(raw);
      if (!stats.isFile()) {
        rejected.push({ path: label, reason: "不是普通文件" });
        continue;
      }
    } catch {
      rejected.push({ path: label, reason: "文件不存在" });
      continue;
    }
    paths.push(raw);
  }
  return { paths, rejected };
}

/** Add ` (n)` before the extension so an existing file is never overwritten. */
function suffixedPath(target: string, attempt: number): string {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  return path.join(dir, `${base} (${attempt})${ext}`);
}

/** doc.exportTranslation: native save dialog + copy of the mono translation. */
async function handleExportTranslation(idInput: unknown): Promise<BusinessCallResult<ExportTranslationResult>> {
  if (!isHandleId(idInput)) return fail("BAD_PARAMS", "id 必须是 20/24 位 hex 字符串");
  const resolved = await resolveLibraryHandle(idInput, "translation");
  if (!resolved.ok) {
    // "No translation yet" is a normal state for the UI, not an error dialog.
    if (resolved.error.code === "NOT_FOUND") return ok({ saved: false });
    return resolved;
  }
  const source = path.resolve(resolved.result.path);
  if (!existsSync(source)) return ok({ saved: false });

  const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
  const defaultName = path.basename(source);
  const dialogOptions = {
    title: "导出译文",
    defaultPath: path.join(app.getPath("documents"), defaultName),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  };
  const result = window
    ? await dialog.showSaveDialog(window, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);
  if (result.canceled || !result.filePath) return ok({ saved: false, cancelled: true });

  let target = result.filePath.toLowerCase().endsWith(".pdf") ? result.filePath : `${result.filePath}.pdf`;
  for (let attempt = 1; existsSync(target); attempt += 1) {
    if (attempt > 999) return fail("INTERNAL", "无法找到可用的导出文件名");
    target = suffixedPath(target, attempt);
  }
  try {
    await fs.copyFile(source, target);
  } catch (error) {
    return fail("INTERNAL", error instanceof Error ? redactSecrets(error.message) : "复制译文失败");
  }
  return ok({ saved: true, path: target });
}

/** doc.reveal: open the containing folder with the file selected. */
async function handleReveal(idInput: unknown, sideInput: unknown): Promise<BusinessCallResult<RevealResult>> {
  if (!isHandleId(idInput)) return fail("BAD_PARAMS", "id 必须是 20/24 位 hex 字符串");
  const side = sideInput === undefined ? "original" : sideInput;
  if (!isHandleSide(side)) return fail("BAD_PARAMS", 'side 必须是 "original" | "translation"');
  const resolved = await resolveLibraryHandle(idInput, side);
  if (!resolved.ok) return resolved;
  const filePath = path.resolve(resolved.result.path);
  if (!existsSync(filePath)) return fail("NOT_FOUND", "文件不存在");
  shell.showItemInFolder(filePath);
  return ok({ revealed: true });
}

handle(IPC_CHANNELS.docHandle, async (_event, payload: unknown) => {
  const record = isPlainRecord(payload) ? payload : {};
  return handleDocHandle(record.id, record.side);
});

handle(IPC_CHANNELS.docExportTranslation, async (_event, payload: unknown) => {
  const record = isPlainRecord(payload) ? payload : {};
  return handleExportTranslation(record.id);
});

handle(IPC_CHANNELS.docReveal, async (_event, payload: unknown) => {
  const record = isPlainRecord(payload) ? payload : {};
  return handleReveal(record.id, record.side);
});

handle(IPC_CHANNELS.taskSnapshot, async () => readTranslationSnapshot());

handle(IPC_CHANNELS.importPick, async () => {
  const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (!window) return ok<ImportPickResult>({ paths: [], cancelled: true });
  const result = await dialog.showOpenDialog(window, {
    title: "导入 PDF",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (result.canceled) return ok<ImportPickResult>({ paths: [], cancelled: true });
  const validated = await validateImportPaths(result.filePaths);
  if ("error" in validated) return fail("BAD_PARAMS", validated.error);
  return ok<ImportPickResult>({ paths: validated.paths, cancelled: false });
});

handle(IPC_CHANNELS.importPaths, async (_event, payload: unknown) => {
  const record = isPlainRecord(payload) ? payload : {};
  const validated = await validateImportPaths(record.paths);
  if ("error" in validated) return fail("BAD_PARAMS", validated.error);
  return ok<ImportPathsResult>({ paths: validated.paths, rejected: validated.rejected });
});

handle(IPC_CHANNELS.settingsPickDirectory, async () => {
  const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (!window) return ok<string | null>(null);
  const result = await dialog.showOpenDialog(window, {
    title: "选择译文保存目录",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return ok<string | null>(null);
  return ok<string | null>(result.filePaths[0]);
});

// ---------------------------------------------------------------------------
// Python host lifecycle (stage 2)
// ---------------------------------------------------------------------------

/** Single host instance owned by the main process. */
let host: PythonHost | null = null;
let hostStopping = false;

/** `--name=value` or `--name value`; null when absent. */
function argValue(name: string): string | null {
  const prefix = `--${name}=`;
  const withEquals = process.argv.find((arg) => arg.startsWith(prefix));
  if (withEquals) return withEquals.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < process.argv.length) {
    const next = process.argv[index + 1];
    if (!next.startsWith("--")) return next;
  }
  return null;
}

function defaultDataDir(): string {
  const localAppData =
    process.env.LOCALAPPDATA?.trim() || path.join(process.env.USERPROFILE?.trim() || "", "AppData", "Local");
  return path.join(localAppData, "PDFMathTranslate", "PaperReaderNext");
}

/** `--data-dir` CLI > `PAPER_READER_DATA_DIR` > `%LOCALAPPDATA%/.../PaperReaderNext`. */
function resolveDataDir(): string {
  const fromCli = argValue("data-dir")?.trim();
  if (fromCli) return path.resolve(fromCli);
  const fromEnv = process.env.PAPER_READER_DATA_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return defaultDataDir();
}

function resolveLegacyDir(): string | undefined {
  const fromCli = argValue("legacy-dir")?.trim();
  if (fromCli) return path.resolve(fromCli);
  const fromEnv = process.env.PAPER_READER_LEGACY_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : undefined;
}

/** Pin the local Python runtime and engine worker for both packaged and dev launches. */
function applyEngineEnv(): void {
  if (app.isPackaged) {
    const engineRoot = path.join(process.resourcesPath, "engine");
    process.env.PAPER_READER_ENGINE = path.join(engineRoot, "pdf2zh");
    process.env.PAPER_READER_ENGINE_WORKER = path.join(engineRoot, "engine_worker.py");
    process.env.PAPER_READER_PYTHON = path.join(engineRoot, "pdf2zh", "runtime", "python.exe");
    return;
  }
  const repoRoot = path.resolve(BUILD_DIR, "..", "..");
  if (!process.env.PAPER_READER_ENGINE) {
    const engineCandidates = [
      path.join(repoRoot, "engine", "pdf2zh"),
      path.resolve(repoRoot, "..", "..", "pdf2zh-v2.10.2-BabelDOC-v0.7.1-with-assets-win64", "pdf2zh"),
    ];
    const engine = engineCandidates.find((candidate) => existsSync(path.join(candidate, "runtime", "python.exe")));
    if (engine) {
      process.env.PAPER_READER_ENGINE = engine;
      if (!process.env.PAPER_READER_PYTHON) {
        process.env.PAPER_READER_PYTHON = path.join(engine, "runtime", "python.exe");
      }
    }
  }
  if (!process.env.PAPER_READER_ENGINE_WORKER) {
    const worker = path.join(repoRoot, "desktop", "engine_worker.py");
    if (existsSync(worker)) process.env.PAPER_READER_ENGINE_WORKER = worker;
  }
}

/**
 * Portable builds have no installer to seed `%USERPROFILE%\\.cache\\babeldoc`;
 * installed builds already contain that cache, so this is a one-time copy that
 * only runs for the portable layout and never blocks the host from starting.
 */
async function seedBabeldocAssets(): Promise<void> {
  if (!app.isPackaged) return;
  const source = path.join(process.resourcesPath, "babeldoc-assets");
  const home = process.env.USERPROFILE?.trim();
  if (!home || !existsSync(source)) return;
  const target = path.join(home, ".cache", "babeldoc");
  if (existsSync(path.join(target, "models"))) return;
  try {
    await fs.cp(source, target, { recursive: true, force: false, errorOnExist: false });
    console.log("[assets] BabelDOC 本地模型与字体已初始化");
  } catch (error) {
    console.error("[assets] 初始化 BabelDOC 资源失败", describeError(error).message);
  }
}

function createPythonHost(): PythonHost {
  return new PythonHost({ dataDir: resolveDataDir(), legacyDir: resolveLegacyDir() });
}

/** Start the host and complete the protocol handshake before any window is shown. */
async function startHost(): Promise<void> {
  const active = createPythonHost();
  host = active;
  bindHostEvents(active);
  await active.start();
  const hello = await active.request(METHODS.hostHello, {});
  console.log(
    `[python-host] 握手成功 hostVersion=${hello.hostVersion} readOnly=${hello.readOnly} store=${hello.storePath}` +
      ` python=${active.pythonExecutable}（来源 ${active.pythonPathSource}）`,
  );
}

function describeError(error: unknown): { code?: string; message: string } {
  if (isHostError(error)) return { code: error.code, message: redactSecrets(error.message) };
  if (error instanceof Error) return { message: redactSecrets(error.message) };
  return { message: String(error) };
}


// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------

app.whenReady().then(async () => {
  // Remove Electron's default File/Edit/View/Window/Help menu.
  Menu.setApplicationMenu(null);
  // Taskbar identity so Windows groups the window under the brand icon.
  app.setAppUserModelId("PaperReader");
  applyEngineEnv();
  registerProtocols();
  registerBusinessIpc({ getHost: () => host, handle: (channel, callback) => handle(channel, callback) });
  try {
    await startHost();
  } catch (error) {
    const message = describeError(error).message;
    console.error("[python-host] 启动失败", message);
    dialog.showErrorBox("Paper Reader 启动失败", `本机服务未能启动：${message}`);
    app.exit(1);
    return;
  }
  await seedBabeldocAssets();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", (event) => {
  const active = host;
  if (!active || hostStopping) return;
  hostStopping = true;
  // Let the host delete its library lock and flush before the process exits.
  event.preventDefault();
  host = null;
  void active
    .stop()
    .catch((error) => console.error("[python-host] 停止失败", describeError(error).message))
    .finally(() => app.quit());
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
