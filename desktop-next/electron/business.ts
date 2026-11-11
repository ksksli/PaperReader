/**
 * Renderer → main business IPC bridge.
 *
 * This is the only path from the sandboxed renderer to the Python host. It is
 * deliberately a closed whitelist:
 *
 *   - one IPC channel per renderer method (`biz:<method>`) plus a generic
 *     `biz:call` channel used only for `translation.*` family handling;
 *   - every method has an explicit parameter validator (type, length, id
 *     format, enum membership) and unknown keys are rejected;
 *   - errors never cross IPC as exceptions, the renderer always receives
 *     `{ok:true,result}` or `{ok:false,error:{code,message}}`;
 *   - `settings.setKey` content is validated but never logged or echoed.
 *
 * Stage 3+4: the full-document translation methods are now real host calls;
 * `library.handle` stays main-process-only (renderer must use `doc.handle`),
 * and document results are redacted so no absolute path reaches the renderer.
 */
import path from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import {
  BUSINESS_GENERIC_CHANNEL,
  DEFAULT_ERROR_MESSAGES,
  DOCUMENT_ID_PATTERN,
  HASH_PATTERN,
  JOB_ID_PATTERN,
  LIBRARY_REF_ID_PATTERN,
  LIMITS,
  METHODS,
  METHOD_NAME_PATTERN,
  RECORD_ID_PATTERN,
  RENDERER_METHODS,
  TRANSLATION_METHOD_PREFIX,
  businessChannelFor,
  isRendererMethod,
  type BusinessCallResult,
  type BusinessError,
  type DocSummary,
  type DocView,
  type HostErrorCode,
  type LibraryImportResult,
  type LibraryListResult,
  type RedactedLibraryImportResult,
  type RedactedLibraryListResult,
  type RendererMethod,
  type TranslationScope,
} from "../shared/protocol";
import { isHostError, redactSecrets, type PythonHost } from "./python-host";

/** Same guarded `ipcMain.handle` wrapper used by main.ts (sender validation). */
export type TrustedHandle = (
  channel: string,
  handler: (event: IpcMainInvokeEvent, payload: unknown) => unknown,
) => void;

export interface BusinessBridgeOptions {
  /** Returns the running host or null while it is starting/stopped. */
  getHost: () => PythonHost | null;
  /** Guarded handler registration from main.ts. */
  handle: TrustedHandle;
}

function failure(code: HostErrorCode, message?: string): BusinessCallResult<never> {
  return { ok: false, error: { code, message: message?.trim() ? message : DEFAULT_ERROR_MESSAGES[code] } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Thrown by validators; converted to a `BAD_PARAMS` reply. */
class ParamError extends Error {}

function reject(message: string): never {
  throw new ParamError(message);
}

function assertOnlyKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) reject(`不支持的参数：${key}`);
  }
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
  options: { min?: number; max?: number; pattern?: RegExp; label?: string } = {},
): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") reject(`${options.label ?? key} 必须是字符串`);
  const min = options.min ?? 0;
  const max = options.max ?? LIMITS.maxPathLength;
  if (value.length < min || value.length > max) reject(`${options.label ?? key} 长度必须在 ${min}..${max} 之间`);
  if (options.pattern && !options.pattern.test(value)) reject(`${options.label ?? key} 格式非法`);
  return value;
}

function requiredString(
  params: Record<string, unknown>,
  key: string,
  options: { min?: number; max?: number; pattern?: RegExp; label?: string } = {},
): string {
  const value = params[key];
  if (value === undefined || value === null) reject(`缺少参数：${options.label ?? key}`);
  return optionalString(params, key, { min: options.min ?? 1, ...options }) as string;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") reject(`${key} 必须是布尔值`);
  return value;
}

function requiredEnum<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const value = params[key];
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    reject(`${key} 必须是 ${allowed.join(" | ")}`);
  }
  return value as T;
}

function optionalEnum<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  return requiredEnum(params, key, allowed);
}

function requiredInteger(
  params: Record<string, unknown>,
  key: string,
  options: { min: number; max: number },
): number {
  const value = params[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < options.min || value > options.max) {
    reject(`${key} 必须是 ${options.min}..${options.max} 的整数`);
  }
  return value;
}

function requiredNumber(
  params: Record<string, unknown>,
  key: string,
  options: { min?: number; max?: number; exclusiveMin?: boolean },
): number {
  const value = params[key];
  const min = options.min ?? -Number.MAX_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isFinite(value)) reject(`${key} 必须是有限数值`);
  if (options.exclusiveMin ? value <= min : value < min) reject(`${key} 超出范围`);
  if (value > max) reject(`${key} 超出范围`);
  return value;
}

function serializedBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Absolute Windows/UNC/POSIX path string without NUL, bounded length. */
function requiredPath(params: Record<string, unknown>, key: string): string {
  const value = requiredString(params, key, { max: LIMITS.maxPathLength, label: key });
  if (value.includes("\u0000")) reject(`${key} 不能包含 NUL`);
  if (!path.isAbsolute(value)) reject(`${key} 必须是绝对路径`);
  return value;
}

function requiredPdfPath(params: Record<string, unknown>, key: string): string {
  const value = requiredPath(params, key);
  if (!value.toLowerCase().endsWith(".pdf")) reject(`${key} 必须是 .pdf 路径`);
  return value;
}

function requiredRecordId(params: Record<string, unknown>, key = "id"): string {
  return requiredString(params, key, { min: 20, max: 24, pattern: RECORD_ID_PATTERN, label: key });
}

function requiredDocumentId(params: Record<string, unknown>, key = "id"): string {
  return requiredString(params, key, { min: 24, max: 24, pattern: DOCUMENT_ID_PATTERN, label: key });
}

function requiredHash(params: Record<string, unknown>, key: string): string {
  return requiredString(params, key, { min: 64, max: 64, pattern: HASH_PATTERN, label: key });
}

/** `translation.start` accept the record id or the documentId. */
function requiredRefId(params: Record<string, unknown>, key = "id"): string {
  return requiredString(params, key, { min: 20, max: 24, pattern: LIBRARY_REF_ID_PATTERN, label: key });
}

function requiredJobId(params: Record<string, unknown>, key = "jobId"): string {
  return requiredString(params, key, {
    min: 1,
    max: LIMITS.maxJobIdLength,
    pattern: JOB_ID_PATTERN,
    label: key,
  });
}

// ---------------------------------------------------------------------------
// Path redaction (contract §3: renderer never sees absolute library paths)
// ---------------------------------------------------------------------------

/** Strip every absolute path from a host document view. */
function redactDocView(document: DocView): DocSummary {
  return {
    id: String(document.id ?? ""),
    documentId: String(document.documentId ?? ""),
    title: String(document.title ?? ""),
    opened: String(document.opened ?? ""),
    pageCount: Number(document.pageCount ?? document.pages ?? 0) || 0,
    hasTranslation: Boolean(document.translation),
    translationExists: Boolean(document.translationExists),
    mode: document.mode,
    exists: Boolean(document.exists),
  };
}

function redactDocumentResult(result: { document?: DocView }): { document: DocSummary } {
  return { document: redactDocView(result.document ?? ({} as DocView)) };
}

function redactLibraryListResult(result: LibraryListResult): RedactedLibraryListResult {
  return {
    documents: (result.documents ?? []).map(redactDocView),
    activeId: String(result.activeId ?? ""),
    ui: result.ui ?? {},
  };
}

function redactLibraryImportResult(result: LibraryImportResult): RedactedLibraryImportResult {
  return {
    imported: (result.imported ?? []).map(redactDocView),
    skipped: result.skipped ?? [],
  };
}

/** Apply path redaction to every result shape that carries a DocView. */
function sanitizeResult(method: RendererMethod, result: unknown): unknown {
  switch (method) {
    case METHODS.libraryList:
      return redactLibraryListResult(result as LibraryListResult);
    case METHODS.libraryImport:
      return redactLibraryImportResult(result as LibraryImportResult);
    case METHODS.libraryOpen:
    case METHODS.libraryAssociateTranslation:
    case METHODS.libraryDetachTranslation:
    case METHODS.librarySetMode:
    case METHODS.libraryRecordPages:
      return redactDocumentResult(result as { document?: DocView });
    default:
      return result;
  }
}

const LIBRARY_MODES = ["original", "translation", "compare"] as const;
const ZOOM_MODES = ["custom", "width", "page"] as const;
const SIDES = ["left", "right"] as const;
const SORT_ORDERS = ["date", "name"] as const;
const CACHE_SCOPES = ["body", "all", "custom"] as const;
const SELECTION_MODES = ["translate", "explain"] as const;
const TRANSLATION_SCOPES: readonly TranslationScope[] = ["body", "all", "custom"] as const;

function validateAnchor(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) reject("anchor 必须是对象");
  assertOnlyKeys(value, ["page", "x", "y", "viewX", "viewY"]);
  const page = requiredInteger(value, "page", { min: 0, max: LIMITS.maxPageCount });
  const x = requiredNumber(value, "x", { min: -1e6, max: 1e6 });
  const y = requiredNumber(value, "y", { min: -1e6, max: 1e6 });
  const viewX = requiredNumber(value, "viewX", { min: LIMITS.minViewFraction, max: LIMITS.maxViewFraction });
  const viewY = requiredNumber(value, "viewY", { min: LIMITS.minViewFraction, max: LIMITS.maxViewFraction });
  return { page, x, y, viewX, viewY };
}

/** Per-method validation. Returns the normalized params forwarded to the host. */
function validateParams(method: RendererMethod, params: Record<string, unknown>): Record<string, unknown> {
  switch (method) {
    case METHODS.hostHello:
    case METHODS.libraryClose:
    case METHODS.settingsGet:
    case METHODS.settingsClearKey:
    case METHODS.settingsCredentialTarget:
    case METHODS.migrationInspect: {
      assertOnlyKeys(params, []);
      return {};
    }

    case METHODS.libraryList: {
      assertOnlyKeys(params, ["sort"]);
      const sort = optionalEnum(params, "sort", SORT_ORDERS);
      return sort === undefined ? {} : { sort };
    }

    case METHODS.libraryImport: {
      assertOnlyKeys(params, ["paths"]);
      const rawPaths = params.paths;
      if (!Array.isArray(rawPaths)) reject("paths 必须是数组");
      if (rawPaths.length === 0) reject("paths 不能为空");
      if (rawPaths.length > LIMITS.maxImportPaths) reject(`paths 最多 ${LIMITS.maxImportPaths} 项`);
      const paths = rawPaths.map((entry, index) => {
        if (typeof entry !== "string") reject(`paths[${index}] 必须是字符串`);
        return requiredPdfPath({ path: entry }, "path");
      });
      return { paths };
    }

    case METHODS.libraryOpen:
    case METHODS.libraryReveal:
    case METHODS.libraryDetachTranslation: {
      assertOnlyKeys(params, ["id"]);
      return { id: requiredRecordId(params) };
    }

    case METHODS.libraryRemove: {
      assertOnlyKeys(params, ["id", "deleteFiles"]);
      const deleteFiles = optionalBoolean(params, "deleteFiles");
      const id = requiredRecordId(params);
      return deleteFiles === undefined ? { id } : { id, deleteFiles };
    }

    case METHODS.libraryAssociateTranslation: {
      assertOnlyKeys(params, ["id", "path"]);
      return { id: requiredRecordId(params), path: requiredPdfPath(params, "path") };
    }

    case METHODS.librarySetMode: {
      assertOnlyKeys(params, ["id", "mode"]);
      return { id: requiredRecordId(params), mode: requiredEnum(params, "mode", LIBRARY_MODES) };
    }

    case METHODS.libraryRecordPages: {
      assertOnlyKeys(params, ["id", "pages"]);
      return {
        id: requiredRecordId(params),
        pages: requiredInteger(params, "pages", { min: 1, max: LIMITS.maxPageCount }),
      };
    }

    case METHODS.readingGet: {
      assertOnlyKeys(params, ["id"]);
      return { id: requiredDocumentId(params) };
    }

    case METHODS.readingSave: {
      assertOnlyKeys(params, ["id", "side", "page", "scale", "zoomMode", "anchor"]);
      const result: Record<string, unknown> = {
        id: requiredDocumentId(params),
        side: requiredEnum(params, "side", SIDES),
        page: requiredInteger(params, "page", { min: 0, max: LIMITS.maxPageCount }),
        scale: requiredNumber(params, "scale", { min: 0, exclusiveMin: true, max: LIMITS.maxScale }),
        zoomMode: requiredEnum(params, "zoomMode", ZOOM_MODES),
      };
      if (params.anchor !== undefined) result.anchor = validateAnchor(params.anchor);
      return result;
    }

    case METHODS.settingsUpdate: {
      assertOnlyKeys(params, ["patch"]);
      const patch = params.patch;
      if (!isPlainObject(patch)) reject("patch 必须是对象");
      if (serializedBytes(patch) > LIMITS.maxSettingsPatchBytes) reject("patch 过大");
      return { patch };
    }

    case METHODS.settingsSetKey: {
      assertOnlyKeys(params, ["key"]);
      // The key value is validated for shape only; it is never logged, copied
      // into a report, or echoed back in errors.
      requiredString(params, "key", {
        min: LIMITS.minKeyLength,
        max: LIMITS.maxKeyLength,
        label: "key",
      });
      return { key: params.key };
    }

    case METHODS.cacheIdentity: {
      assertOnlyKeys(params, ["path", "scope", "pages", "config"]);
      const result: Record<string, unknown> = { path: requiredPdfPath(params, "path") };
      const scope = optionalEnum(params, "scope", CACHE_SCOPES);
      if (scope !== undefined) result.scope = scope;
      const pages = optionalString(params, "pages", { max: LIMITS.maxPathLength, label: "pages" });
      if (pages !== undefined) result.pages = pages;
      if (params.config !== undefined) {
        if (!isPlainObject(params.config)) reject("config 必须是对象");
        if (serializedBytes(params.config) > LIMITS.maxSettingsPatchBytes) reject("config 过大");
        result.config = params.config;
      }
      return result;
    }

    case METHODS.cacheLookup: {
      assertOnlyKeys(params, ["cacheKey"]);
      return { cacheKey: requiredHash(params, "cacheKey") };
    }

    case METHODS.cacheRecord: {
      assertOnlyKeys(params, ["cacheKey", "documentId", "monoPath", "scope"]);
      const monoPath = requiredString(params, "monoPath", { max: LIMITS.maxPathLength, label: "monoPath" });
      if (!path.isAbsolute(monoPath)) reject("monoPath 必须是绝对路径");
      return {
        cacheKey: requiredHash(params, "cacheKey"),
        documentId: requiredDocumentId(params, "documentId"),
        monoPath,
        scope: requiredEnum(params, "scope", CACHE_SCOPES),
      };
    }

    case METHODS.selectionLatex: {
      assertOnlyKeys(params, ["text"]);
      const text = requiredString(params, "text", { min: 0, max: LIMITS.maxSelectionTextLength, label: "text" });
      return { text };
    }

    case METHODS.selectionRequest: {
      assertOnlyKeys(params, ["mode", "text", "allowNetwork"]);
      const result: Record<string, unknown> = {
        mode: requiredEnum(params, "mode", SELECTION_MODES),
        text: requiredString(params, "text", { min: 0, max: LIMITS.maxSelectionTextLength, label: "text" }),
      };
      const allowNetwork = optionalBoolean(params, "allowNetwork");
      if (allowNetwork !== undefined) result.allowNetwork = allowNetwork;
      return result;
    }

    case METHODS.migrationRun: {
      assertOnlyKeys(params, ["dryRun"]);
      const dryRun = optionalBoolean(params, "dryRun");
      return dryRun === undefined ? {} : { dryRun };
    }

    case METHODS.translationAvailable: {
      assertOnlyKeys(params, []);
      return {};
    }

    case METHODS.translationStatus: {
      assertOnlyKeys(params, ["jobId"]);
      const jobId = optionalString(params, "jobId", {
        min: 1,
        max: LIMITS.maxJobIdLength,
        pattern: JOB_ID_PATTERN,
        label: "jobId",
      });
      return jobId === undefined ? {} : { jobId };
    }

    case METHODS.translationStart: {
      assertOnlyKeys(params, ["id", "scope", "pages", "force"]);
      const result: Record<string, unknown> = {
        id: requiredRefId(params),
        scope: requiredEnum(params, "scope", TRANSLATION_SCOPES),
      };
      const pages = optionalString(params, "pages", {
        max: LIMITS.maxPagesSpecLength,
        label: "pages",
      });
      if (pages !== undefined) result.pages = pages;
      const force = optionalBoolean(params, "force");
      if (force !== undefined) result.force = force;
      return result;
    }

    case METHODS.translationCancel: {
      assertOnlyKeys(params, ["jobId"]);
      return { jobId: requiredJobId(params) };
    }

    default: {
      // Exhaustive: every renderer method must be validated above.
      reject(`未实现参数校验：${String(method)}`);
    }
  }
}

/**
 * Validate one business call and forward it to the host. Never throws.
 * Used by the per-method IPC handlers below (and by nothing else).
 */
async function callBusiness(
  host: PythonHost | null,
  methodInput: unknown,
  paramsInput: unknown,
): Promise<BusinessCallResult> {
  if (typeof methodInput !== "string" || methodInput.length === 0) {
    return failure("BAD_PARAMS", "method 必须是非空字符串");
  }
  // Main-process-only method: the renderer must go through doc.handle so that
  // no absolute path ever crosses the IPC boundary.
  if (methodInput === METHODS.libraryHandle) {
    return failure("METHOD_NOT_ALLOWED", "library.handle 仅供主进程调用，请使用 doc.handle");
  }
  if (methodInput.startsWith(TRANSLATION_METHOD_PREFIX) && !isRendererMethod(methodInput)) {
    return failure("METHOD_NOT_ALLOWED", `${DEFAULT_ERROR_MESSAGES.METHOD_NOT_ALLOWED}：${methodInput.slice(0, 80)}`);
  }
  if (!METHOD_NAME_PATTERN.test(methodInput) || !isRendererMethod(methodInput)) {
    return failure("METHOD_NOT_ALLOWED", `${DEFAULT_ERROR_MESSAGES.METHOD_NOT_ALLOWED}：${methodInput.slice(0, 80)}`);
  }

  let params: Record<string, unknown>;
  if (paramsInput === undefined || paramsInput === null) {
    params = {};
  } else if (isPlainObject(paramsInput)) {
    params = paramsInput;
  } else {
    return failure("BAD_PARAMS", "params 必须是对象");
  }

  let validated: Record<string, unknown>;
  try {
    validated = validateParams(methodInput, params);
  } catch (error) {
    if (error instanceof ParamError) return failure("BAD_PARAMS", error.message);
    return failure("BAD_PARAMS", "参数校验失败");
  }

  if (!host || !host.isRunning) {
    return failure("HOST_NOT_READY", DEFAULT_ERROR_MESSAGES.HOST_NOT_READY);
  }

  try {
    const result = await host.request(methodInput, validated as never);
    return { ok: true, result: sanitizeResult(methodInput, result) };
  } catch (error) {
    if (isHostError(error)) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    const message = error instanceof Error ? redactSecrets(error.message) : "未知错误";
    return failure("INTERNAL", message);
  }
}

/** Register the whitelisted IPC surface. Call once, after `app.whenReady`. */
export function registerBusinessIpc(options: BusinessBridgeOptions): void {
  const { getHost, handle } = options;

  for (const method of RENDERER_METHODS) {
    handle(businessChannelFor(method), async (_event, params) => callBusiness(getHost(), method, params));
  }

  // Generic channel: kept for forward-compatible family dispatch. It performs
  // exactly the same validation/redaction as the per-method channels, so it
  // cannot widen the renderer's privileges.
  handle(BUSINESS_GENERIC_CHANNEL, async (_event, payload) => {
    const record = isPlainObject(payload) ? payload : {};
    return callBusiness(getHost(), record.method, record.params);
  });
}

export type { BusinessError };
