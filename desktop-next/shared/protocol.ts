/**
 * Paper Reader stage 2 wire protocol (v1).
 *
 * Single source of truth shared by the Electron main process, the preload
 * bridge and the Python host (`desktop-next/python/app_host.py`).
 * The frozen contract is documented in `docs/refactor-protocol.md`; field and
 * method names here must stay byte-identical to it. Adding new methods is
 * allowed, renaming existing ones is not.
 *
 * This module must stay platform-neutral (no `node:` imports): preload.ts is
 * bundled into a sandboxed renderer bridge and imports the runtime whitelist
 * helpers from here.
 */

/** Wire protocol version carried in the `v` field of every frame. */
export const PROTOCOL_VERSION = 1 as const;

/** Maximum size of one JSONL frame in either direction (1 MiB). */
export const MAX_LINE_BYTES = 1024 * 1024;

/** Request `id` limits: non-empty string, at most 64 characters. */
export const MAX_ID_LENGTH = 64;

/** Default request timeout for ordinary calls. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Timeout for long-running calls (cache hashing, imports, network selection). */
export const LONG_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** How long `host.shutdown` may take before the process is killed. */
export const HOST_SHUTDOWN_TIMEOUT_MS = 2_000;
/** How much stderr is kept for post-mortem diagnostics. */
export const STDERR_TAIL_BYTES = 4_096;
/** How much stderr is mirrored to the Electron console. */
export const STDERR_LOG_BYTES = 8_192;

/** Error codes the Python host is allowed to return (protocol §3). */
export const PROTOCOL_ERROR_CODES = [
  "BAD_FRAME",
  "BAD_REQUEST",
  "UNSUPPORTED_VERSION",
  "UNKNOWN_METHOD",
  "DUPLICATE_ID",
  "NOT_FOUND",
  "INVALID_PATH",
  "STORE_CORRUPT",
  "SCHEMA_UNSUPPORTED",
  "LOCKED",
  "TRANSLATION_UNAVAILABLE",
  "TIMEOUT",
  "INTERNAL",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

/**
 * Error codes produced by the Electron bridge itself. They never come from the
 * host, but renderer code sees the same `{code,message}` shape.
 */
export const BRIDGE_ERROR_CODES = [
  /** Host process is not running (never started, or already exited). */
  "HOST_EXITED",
  /** Spawn failed, e.g. the configured Python interpreter does not exist. */
  "HOST_START_FAILED",
  /** A request was issued before `start()` finished. */
  "HOST_NOT_READY",
  /** Method is not on the renderer-facing whitelist. */
  "METHOD_NOT_ALLOWED",
  /** Renderer-supplied params failed Electron-side validation. */
  "BAD_PARAMS",
] as const;

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number];

/** Every code a `HostError` may carry. */
export type HostErrorCode = ProtocolErrorCode | BridgeErrorCode;

/** Human readable fallbacks used when the host omitted a message. */
export const DEFAULT_ERROR_MESSAGES: Record<HostErrorCode, string> = {
  BAD_FRAME: "协议帧非法",
  BAD_REQUEST: "请求字段缺失或类型错误",
  UNSUPPORTED_VERSION: "协议版本不受支持",
  UNKNOWN_METHOD: "未知方法",
  DUPLICATE_ID: "请求 id 已被占用",
  NOT_FOUND: "对象不存在",
  INVALID_PATH: "路径非法",
  STORE_CORRUPT: "资料库损坏，已进入只读保护",
  SCHEMA_UNSUPPORTED: "资料库 schema 不受支持，已进入只读保护",
  LOCKED: "同一 profile 已有 host 持有写锁",
  TRANSLATION_UNAVAILABLE: "整篇翻译能力本阶段未接入",
  TIMEOUT: "请求超时",
  INTERNAL: "内部错误",
  HOST_EXITED: "Python host 已退出",
  HOST_START_FAILED: "Python host 启动失败",
  HOST_NOT_READY: "Python host 尚未就绪",
  METHOD_NOT_ALLOWED: "方法不在允许列表内",
  BAD_PARAMS: "参数校验失败",
};

/** `badge`-style checks for runtime input from the wire / renderer. */
export function isProtocolErrorCode(value: unknown): value is ProtocolErrorCode {
  return typeof value === "string" && (PROTOCOL_ERROR_CODES as readonly string[]).includes(value);
}

export function isBridgeErrorCode(value: unknown): value is BridgeErrorCode {
  return typeof value === "string" && (BRIDGE_ERROR_CODES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Methods (protocol §4)
// ---------------------------------------------------------------------------

/**
 * Method name constants. Keys are stable camelCase identifiers; values are the
 * exact wire strings from the protocol document.
 */
export const METHODS = {
  hostHello: "host.hello",
  hostShutdown: "host.shutdown",

  libraryList: "library.list",
  libraryImport: "library.import",
  libraryOpen: "library.open",
  libraryClose: "library.close",
  libraryRemove: "library.remove",
  libraryAssociateTranslation: "library.associateTranslation",
  libraryDetachTranslation: "library.detachTranslation",
  librarySetMode: "library.setMode",
  libraryRecordPages: "library.recordPages",
  libraryReveal: "library.reveal",
  /** Main-process only: resolves the registered path for a document side. */
  libraryHandle: "library.handle",

  translationStart: "translation.start",
  translationCancel: "translation.cancel",
  translationStatus: "translation.status",
  translationAvailable: "translation.available",


  readingGet: "reading.get",
  readingSave: "reading.save",

  settingsGet: "settings.get",
  settingsUpdate: "settings.update",
  settingsSetKey: "settings.setKey",
  settingsClearKey: "settings.clearKey",
  settingsCredentialTarget: "settings.credentialTarget",

  cacheIdentity: "cache.identity",
  cacheLookup: "cache.lookup",
  cacheRecord: "cache.record",

  selectionLatex: "selection.latex",
  selectionRequest: "selection.request",

  migrationInspect: "migration.inspect",
  migrationRun: "migration.run",
} as const;

export type MethodName = (typeof METHODS)[keyof typeof METHODS];

/** Namespace reserved for the not-yet-integrated full-document translation. */
export const TRANSLATION_METHOD_PREFIX = "translation.";

export function isTranslationMethod(method: string): boolean {
  return method.startsWith(TRANSLATION_METHOD_PREFIX);
}

/**
 * Methods a renderer may reach through `window.paperReader.business.call`.
 * `host.shutdown` is deliberately absent: lifecycle is owned by the main
 * process, a renderer must never be able to kill the host.
 */
export const RENDERER_METHODS = [
  METHODS.hostHello,
  METHODS.libraryList,
  METHODS.libraryImport,
  METHODS.libraryOpen,
  METHODS.libraryClose,
  METHODS.libraryRemove,
  METHODS.libraryAssociateTranslation,
  METHODS.libraryDetachTranslation,
  METHODS.librarySetMode,
  METHODS.libraryRecordPages,
  METHODS.libraryReveal,
  METHODS.readingGet,
  METHODS.readingSave,
  METHODS.settingsGet,
  METHODS.settingsUpdate,
  METHODS.settingsSetKey,
  METHODS.settingsClearKey,
  METHODS.settingsCredentialTarget,
  METHODS.cacheIdentity,
  METHODS.cacheLookup,
  METHODS.cacheRecord,
  METHODS.selectionLatex,
  METHODS.selectionRequest,
  METHODS.migrationInspect,
  METHODS.migrationRun,
  // Stage 3+4: translation closure. `library.handle` is deliberately absent —
  // only the main process may resolve registered paths (see doc.handle).
  METHODS.translationStart,
  METHODS.translationCancel,
  METHODS.translationStatus,
  METHODS.translationAvailable,
] as const;

export type RendererMethod = (typeof RENDERER_METHODS)[number];

export function isRendererMethod(value: unknown): value is RendererMethod {
  return typeof value === "string" && (RENDERER_METHODS as readonly string[]).includes(value);
}

/** IPC channel carrying one whitelisted business method. */
export const BUSINESS_CHANNEL_PREFIX = "biz:";
/** Generic channel used for family handling (currently `translation.*`). */
export const BUSINESS_GENERIC_CHANNEL = `${BUSINESS_CHANNEL_PREFIX}call`;

export function businessChannelFor(method: RendererMethod): string {
  return `${BUSINESS_CHANNEL_PREFIX}${method}`;
}

/** Generic payload of the business call channel. */
export interface BusinessCallPayload {
  method: string;
  params?: Record<string, unknown>;
}

/** Uniform renderer-facing envelope; the bridge never throws across IPC. */
export interface BusinessError {
  code: HostErrorCode;
  message: string;
}

export type BusinessCallResult<T = unknown> = { ok: true; result: T } | { ok: false; error: BusinessError };

// ---------------------------------------------------------------------------
// Wire envelopes (protocol §2)
// ---------------------------------------------------------------------------

export interface ProtocolRequest<P = Record<string, unknown>> {
  v: typeof PROTOCOL_VERSION;
  id: string;
  method: string;
  params: P;
}

export interface ProtocolSuccess<R = unknown> {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: true;
  result: R;
}

export interface ProtocolFailure {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: false;
  error: { code: ProtocolErrorCode; message: string };
}

export type ProtocolResponse<R = unknown> = ProtocolSuccess<R> | ProtocolFailure;

export interface ProtocolEvent<T = unknown> {
  v: typeof PROTOCOL_VERSION;
  event: string;
  jobId?: string;
  documentId?: string;
  data?: T;
}

/** Decoded event delivered to `PythonHost.on(...)` handlers. */
export interface HostEvent<T = unknown> {
  event: string;
  jobId?: string;
  documentId?: string;
  data?: T;
}

// ---------------------------------------------------------------------------
// Domain types (protocol §4)
// ---------------------------------------------------------------------------

export type SortOrder = "date" | "name";
export type LibraryMode = "original" | "translation" | "compare";
export type ZoomMode = "custom" | "width" | "page";
export type ReadingSide = "left" | "right";
export type CacheScope = "body" | "all" | "custom";
export type SelectionMode = "translate" | "explain";
export type TranslationSource = "" | "automatic" | "manual";

/** Legacy-compatible `anchor` block; only stored, never interpreted here. */
export interface Anchor {
  page: number;
  x: number;
  y: number;
  viewX: number;
  viewY: number;
}

export interface ReadingState {
  page: number;
  scale: number;
  zoomMode: ZoomMode;
  anchor?: Anchor;
  [key: string]: unknown;
}

export interface DocReading {
  left?: ReadingState | null;
  right?: ReadingState | null;
  [key: string]: unknown;
}

/**
 * Document as seen by the renderer. Field names match the legacy
 * `library.json` entries (which is why `pages` became `pageCount`).
 * Unknown legacy fields are preserved end-to-end and may appear here.
 */
export interface DocView {
  id: string;
  path: string;
  title: string;
  size: number;
  translation: string;
  translationSource: TranslationSource;
  pageCount: number;
  mode: LibraryMode;
  opened: string;
  reading: DocReading;
  exists: boolean;
  translationExists: boolean;
  documentId: string;
  [key: string]: unknown;
}

export interface Settings {
  service: string;
  baseUrl: string;
  model: string;
  langIn: string;
  langOut: string;
  qps: number;
  concurrency: number;
  timeout: number;
  authorized: boolean;
  scrollSpeed: number;
  sortOrder: SortOrder;
  saveDir?: string;
  [key: string]: unknown;
}

export interface SkippedImport {
  path: string;
  reason: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Params & results per method
// ---------------------------------------------------------------------------

export interface NoParams {
  [key: string]: never;
}

/** `host.hello` — full handshake/diagnostics snapshot. */
export interface HostHelloResult {
  protocolVersion: number;
  hostVersion: string;
  dataDir: string;
  storePath: string;
  readOnly: boolean;
  readOnlyReason: string;
  legacyDir: string;
  legacyDetected: boolean;
  [key: string]: unknown;
}

export interface HostShutdownResult {
  bye: true;
  [key: string]: unknown;
}

export interface LibraryListParams {
  sort?: SortOrder;
}

export interface LibraryListResult {
  documents: DocView[];
  activeId: string;
  ui: { sidebarWidth?: number; collapsed?: boolean; [key: string]: unknown };
}

export interface LibraryImportParams {
  paths: string[];
}

export interface LibraryImportResult {
  imported: DocView[];
  skipped: SkippedImport[];
}

export interface LibraryOpenParams {
  id: string;
}

export interface LibraryOpenResult {
  document: DocView;
}

export interface LibraryCloseResult {
  activeId: string;
}

export interface LibraryRemoveParams {
  id: string;
  deleteFiles?: boolean;
}

export interface LibraryRemoveResult {
  removed: boolean;
  filesRecycled?: boolean;
}

export interface LibraryAssociateTranslationParams {
  id: string;
  path: string;
}

export interface LibraryTranslationResult {
  document: DocView;
}

export interface LibraryDetachTranslationParams {
  id: string;
}

export interface LibrarySetModeParams {
  id: string;
  mode: LibraryMode;
}

export interface LibrarySetModeResult {
  document: DocView;
}

export interface LibraryRecordPagesParams {
  id: string;
  pages: number;
}

export interface LibraryRecordPagesResult {
  document: DocView;
}

export interface LibraryRevealParams {
  id: string;
}

export interface LibraryRevealResult {
  ok: true;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Stage 3+4 additions (docs/refactor-phase34-contract.md §2/§3)
// ---------------------------------------------------------------------------

/** Side of a library record that may be resolved to a real file. */
export type HandleSide = "original" | "translation";

/**
 * `library.handle` — MAIN PROCESS ONLY. Returns the registered real path; the
 * bridge must never forward this result to the renderer (use `doc.handle`).
 */
export interface LibraryHandleParams {
  id: string;
  side: HandleSide;
}

export interface LibraryHandleResult {
  path: string;
  name: string;
  size: number;
  [key: string]: unknown;
}

/** Opaque renderer-facing file handle; never contains a filesystem path. */
export interface DocHandleInfo {
  token: string;
  name: string;
  size: number;
}

/** `doc.exportTranslation` result: the destination is user-chosen, never internal. */
export interface ExportTranslationResult {
  saved: boolean;
  path?: string;
  cancelled?: boolean;
}

export interface RevealResult {
  revealed: boolean;
}

export type TranslationScope = "body" | "all" | "custom";

export type TranslationTaskState =
  | "idle"
  | "hashing"
  | "running"
  | "cancelling"
  | "finished"
  | "failed"
  | "cancelled";

export interface TranslationStartParams {
  id: string;
  scope: TranslationScope;
  pages?: string;
  force?: boolean;
}

export interface TranslationStartResult {
  jobId: string;
  documentId: string;
  state: "running";
  [key: string]: unknown;
}

export interface TranslationCancelParams {
  jobId: string;
}

export interface TranslationCancelResult {
  cancelled: boolean;
  [key: string]: unknown;
}

export interface TranslationStatusParams {
  jobId?: string;
}

export interface TranslationStatusResult {
  jobId: string | null;
  documentId: string | null;
  state: TranslationTaskState;
  stage: string;
  /** Only present when the engine produced a computable value. */
  progress?: number;
  error?: string;
  monoPath?: string;
  /** Stage 3+4 acceptance: publish outcome of the last finished task. */
  published?: boolean;
  warning?: string;
  [key: string]: unknown;
}

/** `task.finished.data` — engine + publish flow finished. */
export interface TaskFinishedData {
  monoPath?: string;
  cacheKey?: string;
  /**
   * Whether the mono PDF was published into the configured output directory.
   * `false` means `monoPath` points at the internal artifact (still readable)
   * and `warning` explains why publishing failed. Must be forwarded verbatim.
   */
  published?: boolean;
  warning?: string;
  [key: string]: unknown;
}

/** `task.failed.data` — readable reason plus the last stage. */
export interface TaskFailedData {
  error?: string;
  stage?: string;
  [key: string]: unknown;
}

/** `task.progress.data` — stage plus an optional 0..1 progress value. */
export interface TaskProgressData {
  state?: TranslationTaskState;
  stage?: string;
  progress?: number;
  [key: string]: unknown;
}

/** `library.changed.data` — why the library snapshot changed. */
export interface LibraryChangedData {
  reason?: string;
  [key: string]: unknown;
}

export interface TranslationAvailableResult {
  available: boolean;
  reason: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Renderer-facing redacted shapes (absolute paths never leave the main process)
// ---------------------------------------------------------------------------

/** `library.list`/`library.import` documents as seen by the renderer. */
export interface DocSummary {
  id: string;
  documentId: string;
  title: string;
  opened: string;
  pageCount: number;
  hasTranslation: boolean;
  translationExists: boolean;
  mode: LibraryMode;
  exists: boolean;
}

export interface RedactedLibraryListResult {
  documents: DocSummary[];
  activeId: string;
  ui: { sidebarWidth?: number; collapsed?: boolean; [key: string]: unknown };
}

export interface RedactedLibraryImportResult {
  imported: DocSummary[];
  /** Renderer-supplied paths only; the bridge never adds resolved paths. */
  skipped: SkippedImport[];
}

/** `import.pick()` — paths the user explicitly selected. */
export interface ImportPickResult {
  paths: string[];
  cancelled: boolean;
}

/** `import.paths()` — validated subset of renderer-supplied path strings. */
export interface ImportPathsResult {
  paths: string[];
  rejected: { path: string; reason: string }[];
}

// ---------------------------------------------------------------------------
// Task events (host → main → renderer)
// ---------------------------------------------------------------------------

export const BRIDGE_EVENT_NAMES = [
  "task.progress",
  "task.finished",
  "task.failed",
  "task.cancelled",
  "library.changed",
] as const;

export type BridgeEventName = (typeof BRIDGE_EVENT_NAMES)[number];

/** One forwarded event; mirrors the host frame minus `v`. Data is forwarded
 *  verbatim (including `published`/`warning` on `task.finished`). */
export interface BridgeEvent {
  event: BridgeEventName;
  jobId?: string;
  documentId?: string;
  data: Record<string, unknown>;
}

export function isBridgeEventName(value: unknown): value is BridgeEventName {
  return typeof value === "string" && (BRIDGE_EVENT_NAMES as readonly string[]).includes(value);
}

/** Main-process IPC channels that are not per-method business calls. */
export const IPC_CHANNELS = {
  /** doc.handle(id, side) → envelope(DocHandleInfo) */
  docHandle: "doc:handle",
  /** doc.exportTranslation(id) → envelope(ExportTranslationResult) */
  docExportTranslation: "doc:export-translation",
  /** doc.reveal(id, side) → envelope(RevealResult) */
  docReveal: "doc:reveal",
  /** task.snapshot() → envelope(TranslationStatusResult) */
  taskSnapshot: "task:snapshot",
  /** event push channel (main → renderer) */
  taskEvent: "biz:event",
  /** import.pick() → envelope(ImportPickResult) */
  importPick: "import:pick",
  /** import.paths(paths) → envelope(ImportPathsResult) */
  importPaths: "import:paths",
  /** settings.pickDirectory() → envelope(string | null) */
  settingsPickDirectory: "settings:pick-directory",
} as const;


export interface ReadingGetParams {
  /** `DocView.documentId` — the stable sha256(realpath) reading key. */
  id: string;
}

export interface ReadingGetResult {
  left: ReadingState | null;
  right: ReadingState | null;
}

export interface ReadingSaveParams {
  /** `DocView.documentId` — the stable sha256(realpath) reading key. */
  id: string;
  side: ReadingSide;
  page: number;
  scale: number;
  zoomMode: ZoomMode;
  anchor?: Anchor;
}

export interface ReadingSaveResult {
  state: ReadingState;
}

export interface SettingsSnapshot {
  settings: Settings;
  hasKey: boolean;
}

export interface SettingsUpdateParams {
  patch: Record<string, unknown>;
}

export interface SettingsSetKeyParams {
  /** 1..4096 characters; never logged, never echoed back. */
  key: string;
}

export interface SettingsSetKeyResult {
  hasKey: true;
}

export interface SettingsClearKeyResult {
  hasKey: false;
}

export interface SettingsCredentialTargetResult {
  target: string;
}

export interface CacheIdentityParams {
  path: string;
  scope?: CacheScope;
  pages?: string;
  config?: Record<string, unknown>;
}

export interface CacheIdentityResult {
  sourceHash: string;
  cacheKey: string;
  important: Record<string, unknown>;
}

export interface CacheLookupParams {
  cacheKey: string;
}

export interface CacheLookupResult {
  entry: Record<string, unknown> | null;
  monoPath: string | null;
  exists: boolean;
}

export interface CacheRecordParams {
  cacheKey: string;
  documentId: string;
  monoPath: string;
  scope: string;
}

export interface CacheRecordResult {
  entry: Record<string, unknown>;
}

export interface SelectionLatexParams {
  text: string;
}

export interface SelectionLatexResult {
  latex: string;
}

export interface SelectionRequestParams {
  mode: SelectionMode;
  text: string;
  allowNetwork?: boolean;
}

export interface SelectionRequestResult {
  status: "ready" | "error";
  result?: string;
  error?: string;
}

export interface MigrationInspectResult {
  legacyPath: string;
  exists: boolean;
  documents: number;
  schema: number;
  writable: boolean;
  newStorePath: string;
  newStoreExists: boolean;
}

export interface MigrationRunParams {
  dryRun?: boolean;
}

export interface MigrationRunResult {
  imported: number;
  merged: number;
  skipped: { reason: string; id?: string }[];
  newStorePath: string;
  dryRun: boolean;
}

/** Params accepted by each protocol method. */
export interface MethodParams {
  "host.hello": NoParams;
  "host.shutdown": NoParams;
  "library.list": LibraryListParams;
  "library.import": LibraryImportParams;
  "library.open": LibraryOpenParams;
  "library.close": NoParams;
  "library.remove": LibraryRemoveParams;
  "library.associateTranslation": LibraryAssociateTranslationParams;
  "library.detachTranslation": LibraryDetachTranslationParams;
  "library.setMode": LibrarySetModeParams;
  "library.recordPages": LibraryRecordPagesParams;
  "library.reveal": LibraryRevealParams;
  "library.handle": LibraryHandleParams;
  "translation.start": TranslationStartParams;
  "translation.cancel": TranslationCancelParams;
  "translation.status": TranslationStatusParams;
  "translation.available": NoParams;
  "reading.get": ReadingGetParams;
  "reading.save": ReadingSaveParams;
  "settings.get": NoParams;
  "settings.update": SettingsUpdateParams;
  "settings.setKey": SettingsSetKeyParams;
  "settings.clearKey": NoParams;
  "settings.credentialTarget": NoParams;
  "cache.identity": CacheIdentityParams;
  "cache.lookup": CacheLookupParams;
  "cache.record": CacheRecordParams;
  "selection.latex": SelectionLatexParams;
  "selection.request": SelectionRequestParams;
  "migration.inspect": NoParams;
  "migration.run": MigrationRunParams;
}

/** Result returned by each protocol method. */
export interface MethodResults {
  "host.hello": HostHelloResult;
  "host.shutdown": HostShutdownResult;
  "library.list": LibraryListResult;
  "library.import": LibraryImportResult;
  "library.open": LibraryOpenResult;
  "library.close": LibraryCloseResult;
  "library.remove": LibraryRemoveResult;
  "library.associateTranslation": LibraryTranslationResult;
  "library.detachTranslation": LibraryTranslationResult;
  "library.setMode": LibrarySetModeResult;
  "library.recordPages": LibraryRecordPagesResult;
  "library.reveal": LibraryRevealResult;
  "library.handle": LibraryHandleResult;
  "translation.start": TranslationStartResult;
  "translation.cancel": TranslationCancelResult;
  "translation.status": TranslationStatusResult;
  "translation.available": TranslationAvailableResult;
  "reading.get": ReadingGetResult;
  "reading.save": ReadingSaveResult;
  "settings.get": SettingsSnapshot;
  "settings.update": SettingsSnapshot;
  "settings.setKey": SettingsSetKeyResult;
  "settings.clearKey": SettingsClearKeyResult;
  "settings.credentialTarget": SettingsCredentialTargetResult;
  "cache.identity": CacheIdentityResult;
  "cache.lookup": CacheLookupResult;
  "cache.record": CacheRecordResult;
  "selection.latex": SelectionLatexResult;
  "selection.request": SelectionRequestResult;
  "migration.inspect": MigrationInspectResult;
  "migration.run": MigrationRunResult;
}

// ---------------------------------------------------------------------------
// Electron-side validation limits (see electron/business.ts)
// ---------------------------------------------------------------------------

export const LIMITS = {
  /** Longest accepted filesystem path string. */
  maxPathLength: 4_096,
  /** `settings.setKey` key length bounds. */
  minKeyLength: 1,
  maxKeyLength: 4_096,
  /** Selection text bound from protocol §4.6. */
  maxSelectionTextLength: 20_000,
  /** Defensive bound on one `library.import` call. */
  maxImportPaths: 100,
  /** `library.recordPages` upper bound. */
  maxPageCount: 100_000,
  /** `reading.save` scale upper bound (finite, > 0). */
  maxScale: 100,
  /** Serialized size of a `settings.update` patch. */
  maxSettingsPatchBytes: 65_536,
  /** Legacy anchor `viewX`/`viewY` range is a fraction. */
  minViewFraction: 0,
  maxViewFraction: 1,
  /** `jobId` from the host state machine. */
  maxJobIdLength: 128,
  /** `translation.start.pages` spec string. */
  maxPagesSpecLength: 4_096,
} as const;

/** Host-generated job id (`job-…`/uuid-ish); bounded and safe to log. */
export const JOB_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** A document id accepted by translation: record id or documentId. */
export const LIBRARY_REF_ID_PATTERN = /^[0-9a-f]{20,24}$/;

/** 20 hex chars: legacy document record id (`sha256(normcase(path))[:20]`). */
export const RECORD_ID_PATTERN = /^[0-9a-f]{20}$/;
/** 24 hex chars: stable reader identity (`sha256(realpath.lower())[:24]`). */
export const DOCUMENT_ID_PATTERN = /^[0-9a-f]{24}$/;
/** 64 hex chars: sha256 cache / source hash. */
export const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Method names contain exactly one dot and ASCII letters. */
export const METHOD_NAME_PATTERN = /^[a-z][a-zA-Z]*\.[a-zA-Z][a-zA-Z0-9]*$/;
