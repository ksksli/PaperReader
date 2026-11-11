/**
 * Shell ↔ Reader contract (frozen v1 for stage 3+4).
 *
 * This file is the single place where the app shell (`src/shell/**`) and the
 * reader (`src/reader/**`) agree on their boundary. The shell owns document
 * identity, tokens, task state and dialogs; the reader owns PDF.js, panes,
 * toolbar, outline, selection bubble and reading-position persistence.
 *
 * Do not change the `ReaderView` props without coordinating both owners: the
 * reader is implemented against exactly this signature.
 */
import type {
  Anchor,
  BusinessCallResult,
  DocView,
  LibraryMode,
  ReadingState,
  Settings,
  SortOrder,
} from "../../shared/protocol";

// Re-export the wire/domain types the shell and reader both need, so consumers
// can import everything from one place without reaching into `shared/`.
export type {
  Anchor,
  BusinessCallResult,
  DocView,
  LibraryMode,
  ReadingState,
  Settings,
  SortOrder,
};

/** Rendering side. `left` = original, `right` = translation. */
export type ReaderSide = "left" | "right";

/** Zoom modes from the legacy profile (`page` is legacy-only and normalised to `width`). */
export type ReaderZoomMode = "custom" | "width" | "page";

/**
 * Latest per-side reading state reported by the reader.
 * The shell only displays it (status bar / task attribution); persistence is
 * the reader's responsibility through `reading.save`.
 */
export interface ReaderPageInfo {
  side: ReaderSide;
  /** 0-based page index of that side. */
  page: number;
  /** Total pages of that side's document (0 while loading). */
  pageCount: number;
  /** Current zoom scale, 1 = 100 %. */
  scale: number;
  zoomMode: ReaderZoomMode;
  /** New-style viewport anchor; absent until the reader has a stable page. */
  anchor?: Anchor;
}

/** Translation task states, aligned with `translation.status` (contract §2). */
export type TaskState =
  | "idle"
  | "hashing"
  | "running"
  | "cancelling"
  | "finished"
  | "failed"
  | "cancelled";

/**
 * A translation task snapshot for one document.
 * `progress` is present (0..1) only when the engine reports a computable value;
 * without it the UI must show an indeterminate bar, never a fake percentage.
 */
export interface PendingTask {
  jobId: string | null;
  documentId: string | null;
  state: TaskState;
  stage: string;
  progress?: number;
  error?: string;
  monoPath?: string;
}

/**
 * Props passed by the shell to the reader component.
 *
 * Frozen contract:
 *  - `docId` is the legacy 20-hex record id (`DocView.id`), used for
 *    `library.*` calls that address a record.
 *  - `documentId` is the stable 24-hex identity (`DocView.documentId`), the key
 *    for `reading.get` / `reading.save`.
 *  - tokens are opaque `pdfdoc://doc/<token>` handles supplied by the main
 *    process through `doc.handle`; renderer never sees file paths.
 *  - `translationToken === null` means "no translation available": the reader
 *    shows the start-translation call to action and must not try to load a PDF.
 *  - `pendingTask` is already filtered to this document by the shell.
 *  - `onPageInfo` is a notification only; the shell never drives panes.
 */
export type ReaderViewProps = {
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  /** Legacy library record id (`DocView.id`, 20 hex). */
  docId: string;
  /** Stable document identity (`DocView.documentId`, 24 hex) for reading state. */
  documentId: string;
  /** Display title (already the record title). */
  title: string;
  /** Opaque token of the original PDF. */
  originalToken: string;
  /** Opaque token of the current mono translation, or `null` when absent. */
  translationToken: string | null;
  /** Currently focused pane; owned by the shell so toolbar state survives. */
  activeSide: ReaderSide;
  /** Reader informs the shell when the user activates the other pane. */
  onActiveSideChange: (side: ReaderSide) => void;
  /** Reader reports page/zoom info after load, scroll, zoom and page changes. */
  onPageInfo: (info: ReaderPageInfo) => void;
  /** Task belonging to `documentId`; `null` when idle/not tracked. */
  pendingTask: PendingTask | null;
  /** Right pane call to action: open the translate-scope dialog in the shell. */
  onStartTranslate: () => void;
  /**
   * Optional supplement from the reader's "more" menu: associate an existing
   * translation PDF. The shell owns the native picker and the host call.
   */
  onAssociateTranslation?: () => void;
  /**
   * Optional non-blocking reading-state persistence failure report. The shell
   * surfaces it as a toast; the reader must not block reading because a
   * `reading.save` failed.
   */
  onStorageError?: (message: string) => void;
};

/**
 * Feature-detectable bridge surface. `electron/preload.ts` exposes this as
 * `window.paperReader`; every method below is individually whitelisted by the
 * preload and the main process. Shell code must never assume a method exists
 * while the bridge is being landed — use the guards in `bridge.ts`.
 */
export interface PaperReaderBridge {
  /** Restricted business bridge (`business.call(method, params)`). */
  business: {
    call(method: string, params?: Record<string, unknown>): Promise<BusinessCallResult>;
  };
  /** Opaque handle lookup for a registered document. */
  doc: {
    handle(id: string, side: "original" | "translation"): Promise<BridgeDocHandle>;
    /** Reveal the registered original/translation file in Explorer (validated id). */
    reveal(id: string, side?: "original" | "translation"): Promise<{ revealed: boolean }>;
    /**
     * Native save dialog + copy of the mono translation. Resolves
     * `{saved:false}` when cancelled; never overwrites an existing file
     * (collisions get a ` (1)` suffix).
     */
    exportTranslation(id: string): Promise<{ saved: boolean; path?: string; cancelled?: boolean }>;
  };
  /** Translation task events (filtered by documentId by the shell). */
  task: {
    subscribe(callback: (event: TaskShellEvent) => void): () => void;
    snapshot(): Promise<TranslationStatus>;
    cancel?(jobId: string): Promise<{ cancelled: boolean }>;
  };
  /** Native import entry points. */
  import: {
    /** Native multi-select PDF picker → controlled absolute paths. */
    pick(): Promise<string[]>;
    /** Validate/parse dropped files → controlled absolute paths. */
    paths(paths: string[]): Promise<string[]>;
    /**
     * Preload-owned drag/drop hook: `File.path` no longer exists with
     * contextIsolation, so the preload resolves dropped files via
     * `webUtils.getPathForFile` and streams the validated paths here.
     */
    onDrop(callback: (paths: string[]) => void): () => void;
  };
  /**
   * Native settings helpers. `pickDirectory()` opens the OS folder picker for
   * the output folder and resolves the chosen absolute path, or `null` when the
   * user cancels. Only present once the bridge lands it; the settings dialog
   * renders the "浏览…" button only when this capability is detected.
   */
  settings: {
    pickDirectory(): Promise<string | null>;
  };
}

/** Whether the bridge exposes the preload-owned drag/drop hook. */
export function hasBridgeDropHook(): boolean {
  const holder = window as unknown as { paperReader?: PaperReaderBridge };
  const imp = holder.paperReader?.import as undefined | { onDrop?: unknown };
  return typeof imp?.onDrop === "function";
}

/** Opaque handle returned by `doc.handle`; no filesystem path is exposed. */
export interface BridgeDocHandle {
  token: string;
  name: string;
  size: number;
  /** Present on some bridge builds; not required by the shell. */
  docId?: string;
}

/** Renderer-facing translation status (contract §2 `translation.status`). */
export interface TranslationStatus {
  jobId: string | null;
  documentId: string | null;
  state: TaskState;
  stage: string;
  progress?: number;
  error?: string;
  monoPath?: string;
}

/** Event delivered by `task.subscribe` (task.* / library.changed). */
export interface TaskShellEvent {
  event: string;
  jobId?: string;
  documentId?: string;
  data?: Record<string, unknown>;
}

/** Translation scopes offered before starting one whole-document task. */
export type TranslateScope = "body" | "all" | "custom";

/** Scope chosen in the translate dialog (custom carries a page spec). */
export interface TranslateRequest {
  scope: TranslateScope;
  pages: string;
  force: boolean;
}

export interface ToastMessage {
  id: number;
  tone: "info" | "success" | "error";
  text: string;
}

declare global {
  interface Window {
    /**
     * Populated by the preload bridge. Declared here once so shell and reader
     * share one type; reader code must import `PaperReaderBridge` instead of
     * re-declaring `Window.paperReader` (duplicate declarations break tsc).
     */
    paperReader: PaperReaderBridge;
  }
}
