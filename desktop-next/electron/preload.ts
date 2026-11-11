import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  DEFAULT_ERROR_MESSAGES,
  IPC_CHANNELS,
  METHOD_NAME_PATTERN,
  businessChannelFor,
  isBridgeEventName,
  isRendererMethod,
  type BridgeEvent,
  type BusinessCallResult,
  type DocHandleInfo,
  type ExportTranslationResult,
  type HostErrorCode,
  type ImportPathsResult,
  type ImportPickResult,
  type RevealResult,
  type TranslationStatusResult,
} from "../shared/protocol";

const MAX_METHOD_LENGTH = 128;
/** Enough to cover the first progress events before the renderer subscribes. */
const MAX_BUFFERED_EVENTS = 256;

function businessFailure(code: HostErrorCode, message: string): BusinessCallResult<never> {
  return { ok: false, error: { code, message } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Task event stream
//
// The bridge buffers events from preload start so that the *first* progress
// event is never lost while the renderer is still mounting. `task.subscribe`
// replays the buffer, then streams live events; `library.changed` is forwarded
// on the same channel.
// ---------------------------------------------------------------------------

const bufferedEvents: BridgeEvent[] = [];
const eventListeners = new Set<(event: BridgeEvent) => void>();

function normalizeBridgeEvent(payload: unknown): BridgeEvent | null {
  if (!isPlainObject(payload)) return null;
  if (!isBridgeEventName(payload.event)) return null;
  const event: BridgeEvent = {
    event: payload.event,
    data: isPlainObject(payload.data) ? payload.data : {},
  };
  if (typeof payload.jobId === "string" && payload.jobId.length > 0) event.jobId = payload.jobId;
  if (typeof payload.documentId === "string" && payload.documentId.length > 0) {
    event.documentId = payload.documentId;
  }
  return event;
}

ipcRenderer.on(IPC_CHANNELS.taskEvent, (_event, payload: unknown) => {
  const normalized = normalizeBridgeEvent(payload);
  if (!normalized) return;
  bufferedEvents.push(normalized);
  if (bufferedEvents.length > MAX_BUFFERED_EVENTS) bufferedEvents.shift();
  for (const listener of [...eventListeners]) {
    try {
      listener(normalized);
    } catch {
      // A renderer listener must never break the bridge.
    }
  }
});

// ---------------------------------------------------------------------------
// Envelope helpers: main-process handlers reply `{ok,result}`/`{ok,error}`;
// the preload unwraps them into values/rejections for ergonomic shell code.
// ---------------------------------------------------------------------------

async function invokeEnvelope<T>(channel: string, payload?: unknown): Promise<T> {
  const response = (await ipcRenderer.invoke(channel, payload)) as BusinessCallResult<T> | undefined;
  if (response && response.ok === true) return response.result;
  const error =
    response && response.ok === false
      ? response.error
      : { code: "INTERNAL" as HostErrorCode, message: "IPC 返回格式非法" };
  // Errors crossing contextBridge keep only message/name, so embed the code in
  // the message text for renderer-side `err.message.includes("NOT_FOUND")`.
  throw new Error(`${error.code}: ${error.message || DEFAULT_ERROR_MESSAGES[error.code]}`);
}

/**
 * The single renderer → main business entry point. The whitelist is checked
 * here as well as in the main process (defense in depth).
 *
 * No host object, IPC channel, filesystem path or key material is exposed.
 */
async function callBusiness(method: unknown, params?: unknown): Promise<BusinessCallResult> {
  if (typeof method !== "string" || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
    return businessFailure("BAD_PARAMS", "method 必须是非空字符串（≤128）");
  }
  if (params !== undefined && params !== null && !isPlainObject(params)) {
    return businessFailure("BAD_PARAMS", "params 必须是对象");
  }
  if (!METHOD_NAME_PATTERN.test(method) || !isRendererMethod(method)) {
    return businessFailure("METHOD_NOT_ALLOWED", DEFAULT_ERROR_MESSAGES.METHOD_NOT_ALLOWED);
  }
  return (await ipcRenderer.invoke(businessChannelFor(method), params)) as BusinessCallResult;
}

// ---------------------------------------------------------------------------
// Controlled file drop (renderer receives paths only through this preload hook;
// File objects cannot cross contextBridge, so the listeners live here).
// ---------------------------------------------------------------------------

function subscribeDrop(callback: (paths: string[]) => void): () => void {
  if (typeof callback !== "function" || typeof document === "undefined") return () => undefined;
  const prevent = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const onDrop = (event: DragEvent) => {
    prevent(event);
    const paths: string[] = [];
    const files = Array.from(event.dataTransfer?.files ?? []);
    for (const file of files) {
      try {
        const filePath = webUtils.getPathForFile(file);
        if (filePath && filePath.toLowerCase().endsWith(".pdf")) paths.push(filePath);
      } catch {
        // Unresolvable file: ignore, never guess a path.
      }
    }
    if (paths.length > 0) callback(paths);
  };
  document.addEventListener("dragover", prevent, true);
  document.addEventListener("drop", onDrop, true);
  return () => {
    document.removeEventListener("dragover", prevent, true);
    document.removeEventListener("drop", onDrop, true);
  };
}

const api = {
  /**
   * Restricted Python business bridge. Only whitelisted methods from
   * `shared/protocol.ts` are reachable; results never throw across IPC.
   */
  business: {
    call: (method: string, params?: Record<string, unknown>) => callBusiness(method, params),
  },

  /** Reading handles: the main process resolves, validates and tokenizes files. */
  doc: {
    handle: (id: string, side: "original" | "translation") =>
      invokeEnvelope<DocHandleInfo>(IPC_CHANNELS.docHandle, { id, side }),
    exportTranslation: (id: string) =>
      invokeEnvelope<ExportTranslationResult>(IPC_CHANNELS.docExportTranslation, { id }),
    reveal: (id: string, side: "original" | "translation" = "original") =>
      invokeEnvelope<RevealResult>(IPC_CHANNELS.docReveal, { id, side }),
  },

  /** Translation task events/snapshot. First progress event is buffered. */
  task: {
    subscribe: (callback: (event: BridgeEvent) => void): (() => void) => {
      if (typeof callback !== "function") return () => undefined;
      // Replay buffered events first, then deliver live events.
      for (const event of [...bufferedEvents]) {
        try {
          callback(event);
        } catch {
          // ignore listener errors
        }
      }
      eventListeners.add(callback);
      return () => {
        eventListeners.delete(callback);
      };
    },
    snapshot: () => invokeEnvelope<TranslationStatusResult>(IPC_CHANNELS.taskSnapshot),
    cancel: (jobId: string) =>
      invokeEnvelope<{ cancelled: boolean }>(businessChannelFor("translation.cancel"), { jobId }),
  },

  /** Controlled import: dialog selection and drag-drop path resolution. */
  import: {
    pick: async (): Promise<string[]> => {
      const result = await invokeEnvelope<ImportPickResult>(IPC_CHANNELS.importPick);
      return result.paths;
    },
    paths: async (paths: string[]): Promise<string[]> => {
      const result = await invokeEnvelope<ImportPathsResult>(IPC_CHANNELS.importPaths, { paths });
      return result.paths;
    },
    /**
     * Drag-drop hook. `File` objects cannot cross contextBridge; the preload
     * resolves them with `webUtils.getPathForFile` and hands over paths.
     */
    onDrop: (callback: (paths: string[]) => void) => subscribeDrop(callback),
  },
};

contextBridge.exposeInMainWorld("paperReader", api);

export type PaperReaderApi = typeof api;
