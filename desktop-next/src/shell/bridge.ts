/**
 * Thin, typed access to the preload bridge (`window.paperReader`).
 *
 * The bridge is being extended in parallel with the shell, so every optional
 * capability is feature-detected here. Components should call these helpers
 * instead of touching `window.paperReader` directly: missing capabilities then
 * degrade to an explicit message instead of a `TypeError`.
 */
import type {
  BusinessCallResult,
  BridgeDocHandle,
  PaperReaderBridge,
  TaskShellEvent,
  TranslationStatus,
} from "./types";
import type { MethodParams, MethodResults } from "../../shared/protocol";

/** Error carrying a protocol/bridge code so the UI can show actionable text. */
export class ShellError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ShellError";
    this.code = code;
  }
}

function rawBridge(): PaperReaderBridge | null {
  const holder = window as unknown as { paperReader?: PaperReaderBridge };
  return holder.paperReader ?? null;
}

/** Whether the business bridge exists at all (host/renderer wiring). */
export function bridgeAvailable(): boolean {
  const bridge = rawBridge();
  return Boolean(bridge && bridge.business && typeof bridge.business.call === "function");
}

export function requireBridge(): PaperReaderBridge {
  const bridge = rawBridge();
  if (!bridge || !bridge.business || typeof bridge.business.call !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "与本机服务桥接未就绪，请重新启动客户端。");
  }
  return bridge;
}

/**
 * Call one whitelisted business method and unwrap the envelope.
 * Throws `ShellError` for both transport failures and host error responses.
 */
export async function businessCall<M extends keyof MethodParams>(
  method: M,
  params: MethodParams[M],
): Promise<MethodResults[M]> {
  const bridge = requireBridge();
  let response: BusinessCallResult;
  try {
    response = await bridge.business.call(method, params as Record<string, unknown>);
  } catch (error) {
    throw new ShellError("BRIDGE_UNAVAILABLE", error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw new ShellError(response.error.code, response.error.message);
  }
  return response.result as MethodResults[M];
}

/**
 * Untyped call for methods that are landing in `shared/protocol.ts` in
 * parallel with this shell (`translation.*`). Prefer
 * `businessCall` once the protocol types cover them.
 */
export async function callRaw<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const bridge = requireBridge();
  let response: BusinessCallResult;
  try {
    response = await bridge.business.call(method, params);
  } catch (error) {
    throw new ShellError("BRIDGE_UNAVAILABLE", error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) {
    throw new ShellError(response.error.code, response.error.message);
  }
  return response.result as T;
}

export async function docHandle(id: string, side: "original" | "translation"): Promise<BridgeDocHandle> {
  const bridge = requireBridge();
  if (!bridge.doc || typeof bridge.doc.handle !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "文档句柄接口未就绪（doc.handle）。");
  }
  try {
    return await bridge.doc.handle(id, side);
  } catch (error) {
    throw toShellError(error);
  }
}

/** Bridge methods reject with `Error("CODE: message")`; normalise to ShellError. */
function toShellError(error: unknown): ShellError {
  if (error instanceof ShellError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z][A-Z0-9_]+):\s*([\s\S]*)$/.exec(message);
  if (match) return new ShellError(match[1], match[2] || "操作失败。");
  return new ShellError("INTERNAL", message || "操作失败。");
}

export async function docReveal(id: string, side: "original" | "translation" = "original"): Promise<void> {
  const bridge = rawBridge();
  if (bridge?.doc && typeof bridge.doc.reveal === "function") {
    try {
      const result = await bridge.doc.reveal(id, side);
      if (!result || result.revealed !== true) {
        throw new ShellError("NOT_FOUND", "文件不在原位置，无法定位。");
      }
      return;
    } catch (error) {
      throw toShellError(error);
    }
  }
  // Fallback while the dedicated helper is still landing: host-side reveal of
  // the registered original path (never exposes the path to the renderer).
  await businessCall("library.reveal", { id });
}

export async function docExportTranslation(id: string): Promise<{ saved: boolean; path?: string }> {
  const bridge = rawBridge();
  if (!bridge?.doc || typeof bridge.doc.exportTranslation !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "导出译文接口未就绪（doc.exportTranslation）。");
  }
  try {
    return await bridge.doc.exportTranslation(id);
  } catch (error) {
    throw toShellError(error);
  }
}

export async function pickPdfPaths(): Promise<string[]> {
  const bridge = requireBridge();
  if (!bridge.import || typeof bridge.import.pick !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "导入接口未就绪（import.pick）。");
  }
  try {
    const paths = await bridge.import.pick();
    return Array.isArray(paths) ? paths.filter((item): item is string => typeof item === "string") : [];
  } catch (error) {
    throw toShellError(error);
  }
}

export async function validateDroppedPaths(paths: string[]): Promise<string[]> {
  const bridge = requireBridge();
  if (!bridge.import || typeof bridge.import.paths !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "拖入接口未就绪（import.paths）。");
  }
  try {
    const result = await bridge.import.paths(paths);
    return Array.isArray(result) ? result.filter((item): item is string => typeof item === "string") : [];
  } catch (error) {
    throw toShellError(error);
  }
}

/**
 * Subscribe to the preload-owned drag/drop resolver. Returns a no-op when the
 * bridge does not expose the hook (older builds), so the shell can fall back to
 * the legacy `File.path` path.
 */
export function subscribeDroppedPaths(callback: (paths: string[]) => void): () => void {
  const bridge = rawBridge();
  const imp = bridge?.import as undefined | { onDrop?: (cb: (paths: string[]) => void) => () => void };
  if (typeof imp?.onDrop === "function") {
    try {
      return imp.onDrop(callback);
    } catch {
      return () => undefined;
    }
  }
  return () => undefined;
}

export function dropHookAvailable(): boolean {
  const bridge = rawBridge();
  const imp = bridge?.import as undefined | { onDrop?: unknown };
  return typeof imp?.onDrop === "function";
}

/** Resolve native drop `File`s to controlled absolute paths (legacy fallback). */
export async function droppedFilePaths(files: File[]): Promise<string[]> {
  if (files.length === 0) return [];
  // Legacy Electron exposed `File.path`; kept only as a degraded fallback.
  const legacy = files
    .map((file) => (file as File & { path?: unknown }).path)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (legacy.length > 0) return validateDroppedPaths(legacy);
  throw new ShellError("BRIDGE_UNAVAILABLE", "无法读取拖入文件的路径（bridge 尚未提供 import.onDrop）。");
}

export function subscribeTasks(callback: (event: TaskShellEvent) => void): () => void {
  const bridge = rawBridge();
  if (!bridge?.task || typeof bridge.task.subscribe !== "function") return () => undefined;
  try {
    return bridge.task.subscribe(callback);
  } catch {
    return () => undefined;
  }
}

export async function taskSnapshot(): Promise<TranslationStatus | null> {
  const bridge = rawBridge();
  if (!bridge?.task || typeof bridge.task.snapshot !== "function") return null;
  try {
    const value = await bridge.task.snapshot();
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export async function cancelTask(jobId: string): Promise<boolean> {
  const bridge = rawBridge();
  try {
    if (bridge?.task && typeof bridge.task.cancel === "function") {
      const result = await bridge.task.cancel(jobId);
      return Boolean(result?.cancelled);
    }
    const result = await businessCall("translation.cancel", { jobId });
    return Boolean(result?.cancelled);
  } catch (error) {
    throw toShellError(error);
  }
}

/** Whether the bridge exposes the native output-directory picker. */
export function supportsDirectoryPicker(): boolean {
  const bridge = rawBridge();
  const settings = bridge?.settings as undefined | { pickDirectory?: unknown };
  return typeof settings?.pickDirectory === "function";
}

/**
 * Native folder picker for the output directory. Resolves `null` on cancel.
 * The settings dialog only offers the button when `supportsDirectoryPicker()`.
 */
export async function pickDirectory(): Promise<string | null> {
  const bridge = rawBridge();
  const settings = bridge?.settings as undefined | { pickDirectory?: () => Promise<string | null> };
  if (typeof settings?.pickDirectory !== "function") {
    throw new ShellError("BRIDGE_UNAVAILABLE", "目录选择接口未就绪（settings.pickDirectory）。");
  }
  try {
    const result = await settings.pickDirectory();
    return typeof result === "string" && result.trim().length > 0 ? result : null;
  } catch (error) {
    throw toShellError(error);
  }
}

const ERROR_TEXT: Record<string, string> = {
  BRIDGE_UNAVAILABLE: "与本机服务桥接未就绪，请重新启动客户端。",
  HOST_NOT_READY: "本机服务尚未就绪，请稍候重试。",
  HOST_START_FAILED: "本机服务启动失败，请检查运行环境。",
  HOST_EXITED: "本机服务已退出，请重新启动客户端。",
  LOCKED: "已有另一个客户端正在使用同一资料库。",
  STORE_CORRUPT: "资料库损坏，已进入只读保护。",
  SCHEMA_UNSUPPORTED: "资料库版本不受支持，已进入只读保护。",
  NOT_FOUND: "对象不存在或文件已移动。",
  INVALID_PATH: "文件路径无效或不可读取。",
  BAD_REQUEST: "请求参数无效。",
  BAD_PARAMS: "请求参数无效。",
  METHOD_NOT_ALLOWED: "该操作当前不可用。",
  TRANSLATION_UNAVAILABLE: "翻译能力尚未就绪。",
  TIMEOUT: "操作超时，请重试。",
  UNKNOWN_METHOD: "该操作当前不可用。",
  INTERNAL: "内部错误，请查看日志。",
  UNAUTHORIZED: "尚未授权发送翻译请求，请先在设置中允许。",
  MISSING_KEY: "尚未保存 API Key，请先在设置中保存。",
  NETWORK_DISABLED: "当前未允许发送网络请求。",
  DUPLICATE_ID: "请求重复，请重试。",
};

/** Turn any thrown value into a concise, user-visible message. */
export function errorText(error: unknown): string {
  if (error instanceof ShellError) {
    return ERROR_TEXT[error.code] ?? (error.message || "操作失败。");
  }
  if (error instanceof Error) return error.message || "操作失败。";
  return String(error || "操作失败。");
}

/** Raw code of a thrown error (for conditional UI such as NOT_FOUND). */
export function errorCode(error: unknown): string {
  return error instanceof ShellError ? error.code : "INTERNAL";
}
