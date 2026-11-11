import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PdfPane, type OutlineItem, type OutlineSource, type PaneHandle, type PaneViewState } from "./PdfPane";
import { Button, Input, Menu, type MenuItem } from "../shell/ui";
import { IconSearch, IconMore, IconFileText, IconClose, PanelLeftClose, PanelLeftOpen } from "../shell/icons";
import { SelectionBubble } from "./SelectionBubble";
import type {
  Anchor,
  PendingTask,
  ReaderPageInfo,
  ReaderSide,
  ReaderViewProps,
  ReaderZoomMode,
  ReadingState,
} from "../shell/types";

type ReaderMode = "original" | "translation" | "compare";
type Selection = { text: string; rect: { x: number; y: number; width: number; height: number }; side: ReaderSide } | null;
type OutlineEntry = OutlineItem & { page?: number };

const SIDES: ReaderSide[] = ["left", "right"];
const SIDE_LABEL: Record<ReaderSide, string> = { left: "原文", right: "译文" };
const MODE_LABEL: Record<ReaderMode, string> = { original: "原文", translation: "译文", compare: "对照" };
const ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

type SideInfo = { page: number; pageCount: number; scale: number; zoomMode: ReaderZoomMode; anchor?: Anchor };
type ReadingSnapshot = { page: number; pageCount: number; scale: number; zoomMode: ReaderZoomMode; anchor?: Anchor };
type PendingTaskExt = PendingTask & { published?: boolean; warning?: string; monoPath?: string };

/** The shell may add this callback; keep it optional here until types.ts syncs. */
type ReaderViewPropsWithCallbacks = ReaderViewProps & {
  onStorageError?: (message: string) => void;
};

type DebugReaderApi = {
  mode: ReaderMode;
  activeSide: ReaderSide;
  page: number;
  pageCount: number;
  setMode(mode: ReaderMode): void;
  setPage(page: number): void;
  getSelectionText(): string;
};

type BusinessReply = { ok: true; result: any } | { ok: false; error: { code: string; message: string } };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function emptyInfo(): SideInfo {
  return { page: 0, pageCount: 0, scale: 1, zoomMode: "width" };
}

function taskIsActive(task: PendingTask | null): boolean {
  return !!task && (task.state === "hashing" || task.state === "running" || task.state === "cancelling");
}

function taskStageLabel(task: PendingTask): string {
  const labels: Record<string, string> = {
    idle: "等待开始",
    queued: "排队中",
    hashing: "计算内容指纹",
    preparing: "准备翻译",
    running: "翻译中",
    translating: "翻译中",
    rendering: "生成 PDF",
    publishing: "保存译文中",
    associating: "关联译文中",
    cancelling: "正在取消",
    finished: "已完成",
    saved: "已保存",
  };
  return labels[task.stage] ?? task.stage ?? task.state;
}

/** Never throws: the reader must survive a missing/partial bridge while it lands. */
async function callBusiness(method: string, params: Record<string, unknown>): Promise<BusinessReply> {
  const bridge = typeof window !== "undefined" ? window.paperReader : undefined;
  if (!bridge || !bridge.business || typeof bridge.business.call !== "function") {
    return { ok: false, error: { code: "HOST_NOT_READY", message: "业务层不可用" } };
  }
  try {
    const reply = await bridge.business.call(method, params);
    if (reply && reply.ok) return { ok: true, result: reply.result };
    return {
      ok: false,
      error: {
        code: (reply as any)?.error?.code ?? "INTERNAL",
        message: (reply as any)?.error?.message ?? "请求失败",
      },
    };
  } catch (error: any) {
    return { ok: false, error: { code: "INTERNAL", message: error?.message ?? String(error) } };
  }
}

export function ReaderView(props: ReaderViewPropsWithCallbacks): React.JSX.Element {
  const {
    sidebarCollapsed,
    onToggleSidebar,
    docId,
    documentId,
    title,
    originalToken,
    translationToken,
    activeSide,
    onActiveSideChange,
    onPageInfo,
    pendingTask,
    onStartTranslate,
    onStorageError,
  } = props;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const leftRef = useRef<PaneHandle>(null);
  const rightRef = useRef<PaneHandle>(null);

  const toggleSidebar = useCallback(() => {
    leftRef.current?.preserveScaleOnNextResize();
    rightRef.current?.preserveScaleOnNextResize();
    onToggleSidebar();
  }, [onToggleSidebar]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.repeat || event.key.toLowerCase() !== "b") return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar]);



  const [mode, setMode] = useState<ReaderMode>("compare");
  const [syncPages, setSyncPages] = useState(true);
  const [syncZoom, setSyncZoom] = useState(false);
  const [split, setSplit] = useState(50);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocSide, setTocSide] = useState<ReaderSide>("left");
  const [outlineLeft, setOutlineLeft] = useState<OutlineEntry[]>([]);
  const [outlineRight, setOutlineRight] = useState<OutlineEntry[]>([]);
  const [outlineSourceLeft, setOutlineSourceLeft] = useState<OutlineSource>("none");
  const [outlineSourceRight, setOutlineSourceRight] = useState<OutlineSource>("none");
  const [tocQuery, setTocQuery] = useState("");
  const [collapsedToc, setCollapsedToc] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [searchCount, setSearchCount] = useState<{ current: number; total: number }>({ current: 0, total: 0 });
  const [searchBusy, setSearchBusy] = useState(false);
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreAnchor, setMoreAnchor] = useState({ x: 0, y: 0 });
  const [selection, setSelection] = useState<Selection>(null);
  const [leftInfo, setLeftInfo] = useState<SideInfo>(emptyInfo);
  const [rightInfo, setRightInfo] = useState<SideInfo>(emptyInfo);
  const [pageInput, setPageInput] = useState("1");
  const [compact, setCompact] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [banner, setBanner] = useState<{ tone: "info" | "warn" | "error"; text: string } | null>(null);
  const [readingVersion, setReadingVersion] = useState(0);
  const [readyEpoch, setReadyEpoch] = useState(0);

  const paneOf = useCallback(
    (side: ReaderSide): PaneHandle | null => (side === "left" ? leftRef.current : rightRef.current),
    [],
  );

  const infoOf = useCallback(
    (side: ReaderSide): SideInfo => (side === "left" ? leftInfo : rightInfo),
    [leftInfo, rightInfo],
  );

  const showLeft = mode !== "translation";
  const showRight = mode !== "original";

  // ------------------------------------------------------------- reading persistence
  const readingRef = useRef<{ left: ReadingState | null; right: ReadingState | null }>({ left: null, right: null });
  const readingLoadVersion = useRef(0);
  const appliedRestoreKeys = useRef<Set<string>>(new Set());
  const saveTimers = useRef<Record<ReaderSide, number | null>>({ left: null, right: null });
  /** Last known per-side pane snapshot; survives unmount and is what a flush saves. */
  const snapshots = useRef<Record<ReaderSide, ReadingSnapshot | null>>({ left: null, right: null });
  const pendingSaves = useRef<Record<ReaderSide, { docId: string; snapshot: ReadingSnapshot } | null>>({
    left: null,
    right: null,
  });
  const dirtySides = useRef<Record<ReaderSide, boolean>>({ left: false, right: false });
  /** `${docId}|${side}` → signature of the last successfully persisted state. */
  const savedSignatures = useRef<Map<string, string>>(new Map());
  const inFlightSaves = useRef<Set<string>>(new Set());
  const retryTimers = useRef<Set<number>>(new Set());
  const storageErrorRef = useRef<((message: string) => void) | undefined>(undefined);
  storageErrorRef.current = onStorageError;
  const lastStorageErrorAt = useRef(0);
  const documentIdRef = useRef(documentId);
  documentIdRef.current = documentId;
  const lastEmitted = useRef<Record<ReaderSide, string>>({ left: "", right: "" });
  const zoomModeRef = useRef<Record<ReaderSide, ReaderZoomMode>>({ left: "width", right: "width" });

  const emitPageInfo = useCallback(
    (side: ReaderSide, info: SideInfo) => {
      const payload: ReaderPageInfo = {
        side,
        page: info.page,
        pageCount: info.pageCount,
        scale: info.scale,
        zoomMode: info.zoomMode,
        ...(info.anchor ? { anchor: info.anchor } : {}),
      };
      const signature = `${payload.page}|${payload.pageCount}|${payload.scale.toFixed(4)}|${payload.zoomMode}|${
        payload.anchor ? `${payload.anchor.page}:${payload.anchor.x.toFixed(2)}:${payload.anchor.y.toFixed(2)}` : ""
      }`;
      if (lastEmitted.current[side] === signature) return;
      lastEmitted.current[side] = signature;
      onPageInfo(payload);
    },
    [onPageInfo],
  );

  const updateInfo = useCallback((side: ReaderSide, info: SideInfo) => {
    (side === "left" ? setLeftInfo : setRightInfo)(info);
  }, []);

  const signatureOf = useCallback((docId: string, side: ReaderSide, snapshot: ReadingSnapshot): string => {
    const anchor = snapshot.anchor;
    return `${docId}|${side}|${snapshot.page}|${snapshot.scale.toFixed(4)}|${snapshot.zoomMode}|${
      anchor
        ? `${anchor.page}:${anchor.x.toFixed(2)}:${anchor.y.toFixed(2)}:${anchor.viewX.toFixed(3)}:${anchor.viewY.toFixed(3)}`
        : ""
    }`;
  }, []);

  const reportStorageError = useCallback((message: string) => {
    const now = Date.now();
    if (now - lastStorageErrorAt.current < 5000) return;
    lastStorageErrorAt.current = now;
    storageErrorRef.current?.(message);
  }, []);

  /** Submit one explicit snapshot (old document id, old pane state). Never marks a failed save as done. */
  const submitSave = useCallback(
    (docId: string, side: ReaderSide, snapshot: ReadingSnapshot, attempt = 0) => {
      const signature = signatureOf(docId, side, snapshot);
      const key = `${docId}|${side}`;
      if (savedSignatures.current.get(key) === signature) {
        const current = snapshots.current[side];
        if (!current || signatureOf(docId, side, current) === signature) dirtySides.current[side] = false;
        return;
      }
      if (inFlightSaves.current.has(signature)) return;
      inFlightSaves.current.add(signature);
      void callBusiness("reading.save", {
        id: docId,
        side,
        page: snapshot.page,
        scale: snapshot.scale,
        zoomMode: snapshot.zoomMode,
        ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
      }).then((reply) => {
        inFlightSaves.current.delete(signature);
        if (reply.ok) {
          savedSignatures.current.set(key, signature);
          const current = snapshots.current[side];
          if (!current || signatureOf(docId, side, current) === signature) dirtySides.current[side] = false;
          return;
        }
        if (reply.error.code === "STORE_CORRUPT" || reply.error.code === "SCHEMA_UNSUPPORTED") {
          reportStorageError(`阅读位置未保存：资料库处于只读保护（${reply.error.code}）`);
          return;
        }
        if (attempt < 1) {
          // At least one retry, then surface the error to the shell.
          const timer = window.setTimeout(() => {
            retryTimers.current.delete(timer);
            submitSave(docId, side, snapshot, attempt + 1);
          }, 450);
          retryTimers.current.add(timer);
          return;
        }
        reportStorageError(`保存阅读位置失败：${reply.error.message}（${reply.error.code}）`);
      });
    },
    [reportStorageError, signatureOf],
  );

  /**
   * Immediately submit the last known snapshot(s) for a document. Used when the
   * document changes, a pane unmounts and the window goes away, so a page jump
   * that happened inside the 600 ms debounce window is never lost.
   */
  const flushSaves = useCallback(
    (docId: string, sides: ReaderSide[] = SIDES) => {
      for (const side of sides) {
        if (saveTimers.current[side] !== null) {
          window.clearTimeout(saveTimers.current[side]!);
          saveTimers.current[side] = null;
        }
        const pending = pendingSaves.current[side];
        if (pending && pending.docId === docId) {
          pendingSaves.current[side] = null;
          submitSave(docId, side, pending.snapshot);
          continue;
        }
        if (!dirtySides.current[side]) continue;
        const snapshot = snapshots.current[side];
        if (snapshot) submitSave(docId, side, snapshot);
      }
    },
    [submitSave],
  );

  const snapshotFromPane = useCallback(
    (side: ReaderSide): ReadingSnapshot | null => {
      const pane = paneOf(side);
      if (!pane || !pane.isReady()) return null;
      const state = pane.getReadingState();
      if (!state.pageCount) return null;
      return {
        page: state.page,
        pageCount: state.pageCount,
        scale: state.scale,
        zoomMode: state.zoomMode,
        ...(state.anchor ? { anchor: state.anchor } : {}),
      };
    },
    [paneOf],
  );

  const scheduleSave = useCallback(
    (side: ReaderSide, provided?: ReadingSnapshot) => {
      const snapshot = provided ?? snapshotFromPane(side);
      if (!snapshot) return;
      snapshots.current[side] = snapshot;
      dirtySides.current[side] = true;
      pendingSaves.current[side] = { docId: documentIdRef.current, snapshot };
      if (saveTimers.current[side] !== null) window.clearTimeout(saveTimers.current[side]!);
      saveTimers.current[side] = window.setTimeout(() => {
        saveTimers.current[side] = null;
        const pending = pendingSaves.current[side];
        pendingSaves.current[side] = null;
        if (pending) submitSave(pending.docId, side, pending.snapshot);
      }, 600);
    },
    [snapshotFromPane, submitSave],
  );

  /** Pane settled view change: shell status, persistence and sync-zoom. */
  const handleViewState = useCallback(
    (side: ReaderSide, state: PaneViewState, reason: "user" | "programmatic" | "restore") => {
      const info: SideInfo = {
        page: state.page,
        pageCount: state.pageCount,
        scale: state.scale,
        zoomMode: state.zoomMode,
        ...(state.anchor ? { anchor: state.anchor } : {}),
      };
      const snapshot: ReadingSnapshot = {
        page: state.page,
        pageCount: state.pageCount,
        scale: state.scale,
        zoomMode: state.zoomMode,
        ...(state.anchor ? { anchor: state.anchor } : {}),
      };
      zoomModeRef.current[side] = state.zoomMode;
      snapshots.current[side] = snapshot;
      updateInfo(side, info);
      emitPageInfo(side, info);
      if (reason !== "restore") scheduleSave(side, snapshot);
      if (reason === "user" && syncZoom) {
        const peer = side === "left" ? rightRef.current : leftRef.current;
        if (peer) peer.applyZoom(state.zoomMode, state.scale);
      }
    },
    [emitPageInfo, scheduleSave, syncZoom, updateInfo],
  );

  // `reading.get` on document change; a stale async result loses to the generation.
  useEffect(() => {
    const generation = ++readingLoadVersion.current;
    readingRef.current = { left: null, right: null };
    appliedRestoreKeys.current = new Set();
    snapshots.current = { left: null, right: null };
    pendingSaves.current = { left: null, right: null };
    dirtySides.current = { left: false, right: false };
    lastEmitted.current = { left: "", right: "" };
    zoomModeRef.current = { left: "width", right: "width" };
    setLeftInfo(emptyInfo());
    setRightInfo(emptyInfo());
    setOutlineLeft([]);
    setOutlineRight([]);
    setOutlineSourceLeft("none");
    setOutlineSourceRight("none");
    setSelection(null);
    setSearchCount({ current: 0, total: 0 });
    setQuery("");
    setSearchBusy(false);
    setPageInput("1");
    setBanner(null);
    setZoomMenuOpen(false);
    setMoreOpen(false);
    setTocOpen(false);
    setReadingVersion(0);
    void callBusiness("reading.get", { id: documentId }).then((reply) => {
      if (generation !== readingLoadVersion.current) return;
      if (!reply.ok) {
        if (reply.error.code !== "HOST_NOT_READY") {
          setBanner({ tone: "warn", text: `读取阅读位置失败：${reply.error.message}` });
        }
        return;
      }
      const result = (reply.result ?? {}) as { left: ReadingState | null; right: ReadingState | null };
      readingRef.current = { left: result.left ?? null, right: result.right ?? null };
      setReadingVersion((value) => value + 1);
    });
    return () => {
      // Before this document goes away: submit the OLD documentId with the last
      // known pane snapshots, then stop the debounce timers. Never sample the new
      // panes here (they may already be mounted).
      flushSaves(documentId);
      for (const side of SIDES) {
        if (saveTimers.current[side] !== null) {
          window.clearTimeout(saveTimers.current[side]!);
          saveTimers.current[side] = null;
        }
        pendingSaves.current[side] = null;
      }
    };
  }, [documentId, flushSaves]);

  // Hidden panes unmount (pdf.js needs a real width); drop their restore keys so
  // a remount re-applies the saved reading position on the current document.
  useEffect(() => {
    const prefix = `${documentId}|`;
    const next = new Set<string>();
    for (const key of appliedRestoreKeys.current) {
      if (key.startsWith(prefix)) {
        if (key.includes("|left|") && !showLeft) continue;
        if (key.includes("|right|") && !showRight) continue;
      }
      next.add(key);
    }
    appliedRestoreKeys.current = next;
  }, [documentId, showLeft, showRight]);

  // A pane that is being hidden (mode switch) must flush its position before it
  // unmounts; the stored snapshot is used, never the freshly rendered pane.
  const previousVisibility = useRef({ left: true, right: true });
  useEffect(() => {
    const previous = previousVisibility.current;
    const hidden: ReaderSide[] = [];
    if (previous.left && !showLeft) hidden.push("left");
    if (previous.right && !showRight) hidden.push("right");
    previousVisibility.current = { left: showLeft, right: showRight };
    if (hidden.length) flushSaves(documentId, hidden);
  }, [showLeft, showRight, documentId, flushSaves]);

  // Window/app shutdown: last best-effort flush (async IPC may be cut short by
  // process exit, so normal switches are covered by the flushes above).
  useEffect(() => {
    const flush = () => flushSaves(documentIdRef.current, SIDES);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [flushSaves]);

  // Apply a host reading state once the matching pane instance is ready.
  useEffect(() => {
    if (!readingVersion) return;
    for (const side of SIDES) {
      const state = readingRef.current[side];
      const pane = paneOf(side);
      if (!pane || !pane.isReady()) continue;
      const token = side === "left" ? originalToken : translationToken;
      if (!token) continue;
      const key = `${documentId}|${side}|${token}`;
      if (appliedRestoreKeys.current.has(key)) continue;
      appliedRestoreKeys.current.add(key);
      if (state) pane.applyReadingState(state);
    }
  }, [readingVersion, readyEpoch, leftInfo.pageCount, rightInfo.pageCount, translationToken, originalToken, documentId, paneOf]);

  // ------------------------------------------------------------- pane callbacks
  const handleReady = useCallback(
    (side: ReaderSide, pages: number) => {
      const pane = paneOf(side);
      updateInfo(side, {
        page: Math.max(0, (pane?.getPage() ?? 1) - 1),
        pageCount: pages,
        scale: pane?.getScale() ?? 1,
        zoomMode: zoomModeRef.current[side],
      });
      if (pages > 0) setReadyEpoch((value) => value + 1);
    },
    [paneOf, updateInfo],
  );

  const handlePageChange = useCallback(
    (side: ReaderSide, page: number, pageCount: number) => {
      const pane = paneOf(side);
      const previous = snapshots.current[side];
      const pageZero = Math.max(0, page - 1);
      const snapshot: ReadingSnapshot = {
        page: pageZero,
        pageCount,
        scale: pane?.getScale() ?? previous?.scale ?? 1,
        zoomMode: zoomModeRef.current[side],
        // A stale anchor points at the previous page; do not restore a wrong page.
        ...(previous?.anchor && previous.anchor.page === pageZero ? { anchor: previous.anchor } : {}),
      };
      snapshots.current[side] = snapshot;
      const info: SideInfo = { ...snapshot };
      updateInfo(side, info);
      emitPageInfo(side, info);
      scheduleSave(side, snapshot);
      if (syncPages) {
        const peer = side === "left" ? rightRef.current : leftRef.current;
        const peerCount = peer?.getPageCount() ?? 0;
        if (peer && peerCount > 0 && peerCount === pageCount) peer.setPage(page, true);
      }
    },
    [paneOf, updateInfo, emitPageInfo, scheduleSave, syncPages],
  );

  const handleSelection = useCallback((payload: Selection) => {
    setSelection(payload);
  }, []);

  // Bubble dismissal: any click outside, wheel or scroll tears it down.
  useEffect(() => {
    if (!selection) return;
    const insideBubble = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest(".rdr-bubble");
    const close = () => {
      setSelection(null);
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        /* ignore */
      }
    };
    const onPointerDown = (event: Event) => {
      if (insideBubble(event.target)) return;
      close();
    };
    const onWheel = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".rdr-bubble__result")) return;
      close();
    };
    const onScroll = (event: Event) => {
      if (insideBubble(event.target)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("wheel", onWheel, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [selection]);

  const handleOutline = useCallback((side: ReaderSide, items: OutlineItem[], source: OutlineSource) => {
    const entries: OutlineEntry[] = items.map((item) => ({ ...item }));
    if (side === "left") {
      setOutlineLeft(entries);
      setOutlineSourceLeft(source);
    } else {
      setOutlineRight(entries);
      setOutlineSourceRight(source);
    }
  }, []);

  // ------------------------------------------------------------- derived state
  const pageCountMismatch =
    leftInfo.pageCount > 0 && rightInfo.pageCount > 0 && leftInfo.pageCount !== rightInfo.pageCount;
  // Only a pane that is actually mounted (has a token) can be the toolbar target.
  const rawPane = paneOf(activeSide);
  const alternateSide: ReaderSide = activeSide === "left" ? "right" : "left";
  const alternatePane = paneOf(alternateSide);
  const effectiveSide: ReaderSide = rawPane ? activeSide : alternatePane ? alternateSide : activeSide;
  const currentInfo = infoOf(effectiveSide);
  const hasTranslation = !!translationToken;
  const task = pendingTask as PendingTaskExt | null;
  const taskActive = taskIsActive(task);
  const taskProduced = !!task && (task.published === true || !!task.monoPath);
  const taskRawProgress = task && typeof task.progress === "number" ? clamp(task.progress, 0, 1) : null;
  // Host contract: progress is 0..1 (already normalised from BabelDOC's 0..100).
  // Only a finished task that was published or produced may render 100 %.
  const preparingEnvironment = task?.stage?.startsWith("准备环境") ?? false;
  const taskDisplayPercent =
    task && task.state === "finished"
      ? taskProduced
        ? 100
        : null
      : taskRawProgress === null
        ? null
        : Math.min(preparingEnvironment ? 100 : 99, Math.round(taskRawProgress * 100));
  const translationWarning =
    task && task.state === "finished" && (task.published === false || !!task.warning)
      ? `已生成，但未能保存到设置目录${task.warning ? `：${task.warning}` : ""}`
      : null;
  const activePane = rawPane ?? alternatePane;
  const hasLeftPane = showLeft && !!originalToken;
  const hasRightPane = showRight && !!translationToken;

  useEffect(() => {
    setPageInput(String(Math.max(1, currentInfo.page + 1)));
  }, [currentInfo.page, effectiveSide]);

  // Keep the active side pointing at a pane that is actually rendered.
  useEffect(() => {
    if (mode === "original" && activeSide === "right") onActiveSideChange("left");
    if (mode === "translation" && activeSide === "left") onActiveSideChange("right");
  }, [mode, activeSide, onActiveSideChange]);

  // The shell may still hold a side whose pane is absent (no translation): fall back.
  useEffect(() => {
    const other: ReaderSide = activeSide === "left" ? "right" : "left";
    if (!paneOf(activeSide) && paneOf(other)) onActiveSideChange(other);
  }, [activeSide, onActiveSideChange, paneOf, originalToken, translationToken, showLeft, showRight, leftInfo.pageCount, rightInfo.pageCount]);

  useEffect(() => {
    setSearchCount({ current: 0, total: 0 });
    setSearchBusy(false);
  }, [effectiveSide, originalToken, translationToken]);

  // ------------------------------------------------------------- toolbar actions
  const setModeSafe = useCallback((next: ReaderMode) => {
    setMode(next);
    setSelection(null);
  }, []);

  const applyZoomToActive = useCallback(
    (kind: "custom" | "width", scale: number) => {
      const pane = activePane;
      if (!pane) return;
      zoomModeRef.current[effectiveSide] = kind;
      pane.applyZoom(kind, scale);
      const info: SideInfo = {
        page: Math.max(0, pane.getPage() - 1),
        pageCount: pane.getPageCount(),
        scale: pane.getScale(),
        zoomMode: kind,
      };
      updateInfo(effectiveSide, info);
      emitPageInfo(effectiveSide, info);
      scheduleSave(effectiveSide);
      if (syncZoom) {
        const peer = effectiveSide === "left" ? rightRef.current : leftRef.current;
        if (peer) peer.applyZoom(kind, scale);
      }
    },
    [activePane, effectiveSide, syncZoom, updateInfo, emitPageInfo, scheduleSave],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      const pane = activePane;
      if (!pane) return;
      zoomModeRef.current[effectiveSide] = "custom";
      pane.zoomBy(factor);
      applyZoomToActive("custom", pane.getScale());
    },
    [activePane, effectiveSide, applyZoomToActive],
  );

  const fitWidth = useCallback(() => {
    const pane = activePane;
    if (!pane) return;
    zoomModeRef.current[effectiveSide] = "width";
    pane.fitWidth();
    applyZoomToActive("width", 1);
  }, [activePane, effectiveSide, applyZoomToActive]);

  const jumpToPage = useCallback(
    (target: number) => {
      const pane = activePane;
      if (!pane) return;
      const count = pane.getPageCount();
      if (!count) return;
      const page = clamp(Math.round(target), 1, count);
      pane.setPage(page);
      if (syncPages && !pageCountMismatch) {
        const peer = effectiveSide === "left" ? rightRef.current : leftRef.current;
        peer?.setPage(page, true);
      }
      const info: SideInfo = {
        page: page - 1,
        pageCount: count,
        scale: pane.getScale(),
        zoomMode: zoomModeRef.current[effectiveSide],
      };
      updateInfo(effectiveSide, info);
      emitPageInfo(effectiveSide, info);
      scheduleSave(effectiveSide);
    },
    [activePane, effectiveSide, syncPages, pageCountMismatch, updateInfo, emitPageInfo, scheduleSave],
  );

  const runSearch = useCallback(
    (again: boolean, previous: boolean) => {
      const pane = activePane;
      const value = query.trim();
      if (!pane || !value) {
        setSearchCount({ current: 0, total: 0 });
        return;
      }
      setSearchBusy(true);
      pane.find(value, again, previous, (result) => {
        setSearchBusy(false);
        setSearchCount({ current: result.current, total: result.total });
      });
    },
    [activePane, query],
  );

  const clearSearch = useCallback(() => {
    setQuery("");
    setSearchCount({ current: 0, total: 0 });
    leftRef.current?.clearFind();
    rightRef.current?.clearFind();
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchCount({ current: 0, total: 0 });
    leftRef.current?.clearFind();
    rightRef.current?.clearFind();
  }, []);

  // Chrome-style live search: count/highlight update as the query changes.
  useEffect(() => {
    if (!searchOpen) return undefined;
    if (!query.trim()) {
      setSearchCount({ current: 0, total: 0 });
      setSearchBusy(false);
      leftRef.current?.clearFind();
      rightRef.current?.clearFind();
      return undefined;
    }
    const timer = window.setTimeout(() => runSearch(false, false), 220);
    return () => window.clearTimeout(timer);
  }, [query, searchOpen, runSearch]);

  useEffect(() => {
    if (query.trim()) return;
    leftRef.current?.clearFind();
    rightRef.current?.clearFind();
    setSearchCount({ current: 0, total: 0 });
  }, [query]);

  // ------------------------------------------------------------- responsive toolbar
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const update = () => {
      const width = element.clientWidth;
      setCompact(width < 1020);
      setNarrow(width < 760);
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // ------------------------------------------------------------- debug hook (E2E)
  const debugStateRef = useRef<{ mode: ReaderMode; activeSide: ReaderSide; page: number; pageCount: number }>({
    mode,
    activeSide: effectiveSide,
    page: currentInfo.page,
    pageCount: currentInfo.pageCount,
  });
  debugStateRef.current = { mode, activeSide: effectiveSide, page: currentInfo.page, pageCount: currentInfo.pageCount };
  const debugActionsRef = useRef<{ setMode: (mode: ReaderMode) => void; setPage: (page: number) => void }>({
    setMode: setModeSafe,
    setPage: jumpToPage,
  });
  debugActionsRef.current = { setMode: setModeSafe, setPage: jumpToPage };
  const debugApiRef = useRef<DebugReaderApi | null>(null);
  if (!debugApiRef.current) {
    debugApiRef.current = {
      get mode() {
        return debugStateRef.current.mode;
      },
      get activeSide() {
        return debugStateRef.current.activeSide;
      },
      get page() {
        return debugStateRef.current.page;
      },
      get pageCount() {
        return debugStateRef.current.pageCount;
      },
      setMode: (next: ReaderMode) => debugActionsRef.current.setMode(next),
      setPage: (page: number) => debugActionsRef.current.setPage(page),
      getSelectionText: () => window.getSelection()?.toString() ?? "",
    };
  }
  useEffect(() => {
    (window as any).__pr = {
      left: () => leftRef.current,
      right: () => rightRef.current,
      reader: () => debugApiRef.current,
    };
    return () => {
      if ((window as any).__pr) delete (window as any).__pr;
    };
  }, []);

  // ------------------------------------------------------------- splitter
  const onSplitterDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const startSplit = split;
      const width = rootRef.current?.querySelector(".rdr-stage")?.clientWidth ?? window.innerWidth;
      const move = (moveEvent: PointerEvent) => {
        const delta = ((moveEvent.clientX - startX) / Math.max(1, width)) * 100;
        setSplit(clamp(startSplit + delta, 20, 80));
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    },
    [split],
  );

  // ------------------------------------------------------------- menu actions
  const runMenuAction = useCallback(
    async (action: string) => {
      setMoreOpen(false);
      if (action === "toc") {
        setTocOpen((open) => !open);
        setSearchOpen(false);
        return;
      }
      if (action === "sync-pages") {
        setSyncPages((value) => !value);
        return;
      }
      if (action === "sync-zoom") {
        setSyncZoom((value) => !value);
        return;
      }
      if (action === "reveal") {
        const reply = await callBusiness("library.reveal", { id: docId });
        if (!reply.ok) setBanner({ tone: "error", text: reply.error.message });
        return;
      }
      if (action === "export-translation") {
        const bridge = window.paperReader;
        const exporter = bridge?.doc?.exportTranslation;
        if (typeof exporter === "function") {
          try {
            const result = await exporter.call(bridge.doc, docId);
            setBanner({ tone: "info", text: result?.saved ? "译文已导出" : "已取消导出" });
          } catch (error: any) {
            setBanner({ tone: "error", text: `导出失败：${error?.message ?? String(error)}` });
          }
        } else {
          setBanner({ tone: "warn", text: "当前版本暂不支持导出译文" });
        }
        return;
      }
    },
    [docId],
  );

  // ------------------------------------------------------------- overflow menu
  const moreMenuItems: MenuItem[] = useMemo(() => {
    const items: MenuItem[] = [];
    // Narrow reader: move the secondary search/fit controls out of the single row.
    if (narrow) {
      items.push(
        { id: "search", label: "搜索", onSelect: () => { setSearchOpen(true); setTocOpen(false); } },
        { id: "fit-width", label: "适宽", onSelect: () => fitWidth() },
      );
    }
    items.push(
      {
        id: "translate-more",
        label: hasTranslation ? "继续翻译…" : "翻译论文…",
        disabled: taskActive,
        onSelect: () => onStartTranslate(),
      },
      {
        id: "sync-pages",
        label: `${syncPages ? "✓ " : ""}同步翻页`,
        separatorBefore: narrow,
        onSelect: () => setSyncPages((value) => !value),
      },
      {
        id: "sync-zoom",
        label: `${syncZoom ? "✓ " : ""}同步缩放`,
        onSelect: () => setSyncZoom((value) => !value),
      },
      {
        id: "export-translation",
        label: "导出译文",
        separatorBefore: true,
        disabled: !hasTranslation,
        onSelect: () => void runMenuAction("export-translation"),
      },
      {
        id: "reveal",
        label: "在文件夹中显示",
        onSelect: () => void runMenuAction("reveal"),
      },
    );
    return items;
  }, [narrow, syncPages, syncZoom, hasTranslation, taskActive, onStartTranslate, runMenuAction, fitWidth]);

  useEffect(() => {
    const onFind = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !document.querySelector('[role="dialog"]')) {
        event.preventDefault(); setSearchOpen(true); setTocOpen(false);
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, []);
  // Reader shortcuts: F4 (TOC), PgUp/PgDn (page), Ctrl+ +/− (zoom).
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.key === "F4") {
        event.preventDefault();
        setTocOpen((open) => !open);
        closeSearch();
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      const target = event.target as HTMLElement | null;
      const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (!typing && (event.key === "PageDown" || event.key === "PageUp")) {
        if (!currentInfo.pageCount) return;
        event.preventDefault();
        if (event.key === "PageDown") jumpToPage(Math.min(currentInfo.pageCount, currentInfo.page + 2));
        else jumpToPage(Math.max(1, currentInfo.page));
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        zoomBy(1.15);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomBy(1 / 1.15);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [currentInfo.page, currentInfo.pageCount, jumpToPage, zoomBy, closeSearch]);
  // Popovers (TOC / more / zoom) close on outside pointerdown, Escape, window
  // blur, scroll, and they never close when the click lands inside themselves.
  useEffect(() => {
    const keepMore = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest("[data-testid=more-menu], [data-testid=more-menu-panel], .rdr-menu--more");
    const keepZoom = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest("[data-testid=zoom-percent], [data-testid=zoom-menu], .rdr-menu--zoom");
    const keepToc = (target: EventTarget | null) =>
      target instanceof Element && !!target.closest("[data-testid=toc-toggle], [data-testid=toc-panel], .rdr-toc");
    const closePopovers = () => {
      setMoreOpen(false);
      setZoomMenuOpen(false);
      setTocOpen(false);
    };
    const onPointerDown = (event: Event) => {
      if (!keepMore(event.target)) setMoreOpen(false);
      if (!keepZoom(event.target)) setZoomMenuOpen(false);
      if (!keepToc(event.target)) setTocOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closePopovers();
        setSearchOpen(false);
        setSearchCount({ current: 0, total: 0 });
        leftRef.current?.clearFind();
        rightRef.current?.clearFind();
      }
    };
    const onBlur = () => closePopovers();
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".rdr-menu, .rdr-toc, .rdr-search-panel")) return;
      closePopovers();
    };
    const onWheel = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".rdr-menu, .rdr-toc, .rdr-search-panel")) return;
      closePopovers();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("wheel", onWheel, true);
    };
  }, []);
  useEffect(() => {
    if (searchOpen) rootRef.current?.querySelector<HTMLInputElement>('.rdr-findbar input')?.focus();
  }, [searchOpen]);

  // ------------------------------------------------------------- outline view
  const outline = tocSide === "left" ? outlineLeft : outlineRight;
  const outlineSource = tocSide === "left" ? outlineSourceLeft : outlineSourceRight;
  const filteredOutline = useMemo(() => {
    const needle = tocQuery.trim().toLowerCase();
    if (!needle) return outline;
    return outline.filter((item) => item.title.toLowerCase().includes(needle));
  }, [outline, tocQuery]);

  const toggleTocGroup = useCallback((key: string) => {
    setCollapsedToc((previous) => ({ ...previous, [key]: !previous[key] }));
  }, []);

  const jumpOutline = useCallback(
    (item: OutlineEntry) => {
      const pane = tocSide === "left" ? leftRef.current : rightRef.current;
      if (!pane) return;
      if (typeof item.page === "number") pane.setPage(item.page + 1);
      else if (item.dest) pane.goToDest(item.dest);
    },
    [tocSide],
  );

  const outlineRows = useMemo(() => {
    return filteredOutline.map((item, index) => {
      const key = `${tocSide}-${index}-${item.title}`;
      const next = filteredOutline[index + 1];
      const hasChildren = !!next && next.depth > item.depth;
      let visible = true;
      for (let parentIndex = index - 1; parentIndex >= 0; parentIndex -= 1) {
        const parent = filteredOutline[parentIndex];
        if (parent.depth >= item.depth) continue;
        const parentKey = `${tocSide}-${parentIndex}-${parent.title}`;
        if (collapsedToc[parentKey]) {
          visible = false;
          break;
        }
      }
      return { item, key, hasChildren, collapsed: !!collapsedToc[key], visible };
    });
  }, [filteredOutline, tocSide, collapsedToc]);

  const percentLabel = `${Math.round(currentInfo.scale * 100)}%`;

  return (
    <div className="rdr-root" data-testid="reader" ref={rootRef}>
      <div className={`rdr-toolbar${compact ? " is-compact" : ""}${narrow ? " is-narrow" : ""}`} data-testid="reader-toolbar">
        <Button variant="quiet" size="icon" className="rdr-btn rdr-sidebar-toggle"
          data-testid="sidebar-toggle" aria-controls="paper-reader-sidebar"
          aria-expanded={!sidebarCollapsed} aria-keyshortcuts="Control+B"
          aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
          title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
          onClick={toggleSidebar}>
          {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </Button>
        <div className="rdr-title" title={title}><IconFileText size={17} />
          <span className="rdr-title__text">{title || "未命名文献"}</span>
        </div>

        <div className="rdr-modes" role="group" aria-label="阅读模式">
          {(["original", "translation", "compare"] as ReaderMode[]).map((value) => (
            <Button variant="quiet"
              key={value}
              type="button"
              className={`rdr-btn rdr-btn--mode${mode === value ? " is-active" : ""}`}
              data-testid={value === "original" ? "mode-original" : value === "translation" ? "mode-translation" : "mode-compare"}
              aria-pressed={mode === value}
              title={`${MODE_LABEL[value]}模式`}
              onClick={() => setModeSafe(value)}
            >
              {MODE_LABEL[value]}
            </Button>
          ))}
        </div>


        <span className="rdr-toolbar__sep" aria-hidden="true" />

        <Button variant="quiet" type="button" className="rdr-btn rdr-btn--icon" data-testid="page-prev" title="上一页" aria-label="上一页" disabled={currentInfo.page <= 0} onClick={() => jumpToPage(currentInfo.page)}>
          ‹
        </Button>
        <div className="rdr-group rdr-page" title={`${SIDE_LABEL[effectiveSide]}页码`}>
          <input
            className="rdr-page-input"
            data-testid="page-input"
            type="number"
            min={1}
            max={Math.max(1, currentInfo.pageCount)}
            value={pageInput}
            aria-label={`${SIDE_LABEL[effectiveSide]}页码`}
            onChange={(event) => setPageInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                const value = Number(pageInput);
                if (Number.isFinite(value)) jumpToPage(value);
              }
            }}
            onBlur={() => {
              const value = Number(pageInput);
              if (Number.isFinite(value)) jumpToPage(value);
              setPageInput(String(Math.max(1, currentInfo.page + 1)));
            }}
          />
          <span className="rdr-page-total" data-testid="page-total">/ {currentInfo.pageCount || "—"}</span>
        </div>
        <Button variant="quiet" type="button" className="rdr-btn rdr-btn--icon" data-testid="page-next" title="下一页" aria-label="下一页" disabled={!currentInfo.pageCount || currentInfo.page >= currentInfo.pageCount - 1} onClick={() => jumpToPage(currentInfo.page + 2)}>
          ›
        </Button>


        <span className="rdr-toolbar__sep" aria-hidden="true" />

        <div className="rdr-group rdr-zoom">
          <Button variant="quiet" type="button" className="rdr-btn rdr-btn--icon" data-testid="zoom-out" title="缩小" aria-label="缩小" onClick={() => zoomBy(1 / 1.15)}>
            −
          </Button>
          <Button
            variant="quiet"
            type="button"
            className="rdr-btn rdr-zoom-percent"
            data-testid="zoom-percent"
            title="缩放比例"
            aria-expanded={zoomMenuOpen}
            onClick={() => setZoomMenuOpen((open) => !open)}
          >
            {percentLabel}
          </Button>
          <Button variant="quiet" type="button" className="rdr-btn rdr-btn--icon" data-testid="zoom-in" title="放大" aria-label="放大" onClick={() => zoomBy(1.15)}>
            +
          </Button>
          {zoomMenuOpen ? (
            <div className="rdr-menu rdr-menu--zoom" role="menu" data-testid="zoom-menu">
              {ZOOM_PRESETS.map((preset) => (
                <Button variant="quiet"
                  key={preset}
                  type="button"
                  role="menuitem"
                  className="rdr-menu-item"
                  onClick={() => {
                    setZoomMenuOpen(false);
                    applyZoomToActive("custom", preset);
                  }}
                >
                  {Math.round(preset * 100)}%
                </Button>
              ))}
              <Button variant="quiet"
                type="button"
                role="menuitem"
                className="rdr-menu-item"
                onClick={() => {
                  setZoomMenuOpen(false);
                  fitWidth();
                }}
              >
                适应宽度
              </Button>
            </div>
          ) : null}
        </div>

        <span className="rdr-toolbar__sep" aria-hidden="true" />

        <Button variant="quiet" type="button" className="rdr-btn" data-testid="fit-width" title="适应宽度" onClick={fitWidth}>
          适宽
        </Button>

        <span className="rdr-toolbar__sep" aria-hidden="true" />

        <Button variant="quiet" size="icon" title="搜索文档（Ctrl+F）" aria-label="搜索文档"
          className={`rdr-btn${searchOpen ? " is-active" : ""}`} data-testid="search-toggle"
          aria-pressed={searchOpen} onClick={() => { if (searchOpen) closeSearch(); else { setSearchOpen(true); setTocOpen(false); } }}>
          <IconSearch size={17} />
        </Button>
        <Button variant="quiet"
          type="button"
          className={`rdr-btn${tocOpen ? " is-active" : ""}`}
          data-testid="toc-toggle"
          title="目录（F4）"
          aria-pressed={tocOpen}
          onClick={() => { const next = !tocOpen; setTocOpen(next); if (next) closeSearch(); }}
        >
          目录
        </Button>

        <div className="rdr-group rdr-more">
          <Button variant="quiet"
            type="button"
            className="rdr-btn"
            data-testid="more-menu"
            title="更多"
            aria-expanded={moreOpen}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMoreAnchor({ x: rect.right - 216, y: rect.bottom + 6 });
              setMoreOpen((open) => !open);
            }}
          >
            <IconMore size={18} />
          </Button>
        </div>

        <Menu
          open={moreOpen}
          x={moreAnchor.x}
          y={moreAnchor.y}
          items={moreMenuItems}
          onClose={() => setMoreOpen(false)}
          testId="more-menu-panel"
        />
      </div>

      {pageCountMismatch || banner ? (
        <div className="rdr-banner" role="status">
          {pageCountMismatch ? <span className="rdr-banner__warn">页数不一致（{leftInfo.pageCount}/{rightInfo.pageCount}），同步已暂停</span> : null}
          {banner ? (
            <span className={`rdr-banner__text is-${banner.tone}`}>
              {banner.text}
              <Button variant="quiet" type="button" className="rdr-banner__close" title="关闭提示" onClick={() => setBanner(null)}>
                ×
              </Button>
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="rdr-body">
        <div className={`rdr-stage${showLeft && showRight ? " rdr-stage--compare" : ""}`}>
          {showLeft ? (
            <div
              className={`rdr-pane${effectiveSide === "left" ? " is-active" : ""}`}
              data-testid="left-pane"
              style={showRight ? { flexBasis: `${split}%` } : { flexBasis: "100%" }}
              onPointerDown={() => hasLeftPane && activeSide !== "left" && onActiveSideChange("left")}
              onMouseEnter={() => hasLeftPane && activeSide !== "left" && onActiveSideChange("left")}
            >
              {originalToken ? (
                <PdfPane
                  ref={leftRef}
                  token={originalToken}
                  docId={docId}
                  name="原文"
                  side="left"
                  onPageChanged={(page, pageCount) => handlePageChange("left", page, pageCount)}
                  onReady={(pages) => handleReady("left", pages)}
                  onSelection={handleSelection}
                  onFindMatches={(matches) => { if (effectiveSide === "left") setSearchCount(matches); }}
                  onOutline={(items, source) => handleOutline("left", items, source)}
                  onViewState={(state, reason) => handleViewState("left", state, reason)}
                  onStatus={(text) => setBanner({ tone: "error", text })}
                />
              ) : (
                <div className="rdr-empty">原文 PDF 不可用</div>
              )}
            </div>
          ) : null}

          {showLeft && showRight ? (
            <div className="rdr-splitter" role="separator" aria-orientation="vertical" title="拖动调整栏宽" onPointerDown={onSplitterDown} />
          ) : null}

          {showRight ? (
            <div
              className={`rdr-pane${effectiveSide === "right" ? " is-active" : ""}`}
              data-testid="right-pane"
              style={showLeft ? { flexBasis: `${100 - split}%` } : { flexBasis: "100%" }}
              onPointerDown={() => hasRightPane && activeSide !== "right" && onActiveSideChange("right")}
              onMouseEnter={() => hasRightPane && activeSide !== "right" && onActiveSideChange("right")}
            >
              {translationToken ? (
                <>
                  {translationWarning ? (
                    <div className="rdr-translate__warning" data-testid="translate-warning" role="status">
                      {translationWarning}
                    </div>
                  ) : null}
                  <PdfPane
                    ref={rightRef}
                    token={translationToken}
                    docId={docId}
                    name="译文"
                    side="right"
                    onPageChanged={(page, pageCount) => handlePageChange("right", page, pageCount)}
                    onReady={(pages) => handleReady("right", pages)}
                    onSelection={handleSelection}
                    onFindMatches={(matches) => { if (effectiveSide === "right") setSearchCount(matches); }}
                    onOutline={(items, source) => handleOutline("right", items, source)}
                    onViewState={(state, reason) => handleViewState("right", state, reason)}
                    onStatus={(text) => setBanner({ tone: "error", text })}
                  />
                </>
              ) : (
                <div className="rdr-translate" data-testid="translate-placeholder">
                  {taskActive ? (
                    <div className="rdr-translate__progress" data-testid="translate-progress">
                      <div className="rdr-translate__stage" data-testid="task-progress">
                        {taskStageLabel(task!)}
                      </div>
                      <div
                        className={`rdr-progress${taskDisplayPercent === null ? " is-indeterminate" : ""}`}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={preparingEnvironment ? "环境准备进度" : "翻译进度"}
                        {...(taskDisplayPercent !== null ? { "aria-valuenow": taskDisplayPercent } : {})}
                      >
                        <div
                          className="rdr-progress__bar"
                          style={{ width: `${taskDisplayPercent === null ? 35 : taskDisplayPercent}%` }}
                        />
                      </div>
                      <div className="rdr-translate__hint">
                        {preparingEnvironment ? "正在准备环境，按实际完成步骤显示进度" : taskDisplayPercent === null
                          ? "翻译在后台进行，可继续阅读原文"
                          : `已处理 ${taskDisplayPercent}%，可继续阅读原文`}
                      </div>
                    </div>
                  ) : task && task.state === "finished" ? (
                    <div className="rdr-translate__cta">
                      <div className="rdr-translate__title">
                        {translationWarning ? "译文已生成" : taskProduced ? "翻译已完成" : "翻译已结束"}
                      </div>
                      <div className={`rdr-translate__hint${translationWarning ? " is-warning" : ""}`}>
                        {translationWarning ?? (taskProduced ? "正在加载译文，请稍候…" : "未得到可用译文，请重试翻译。")}
                      </div>
                      {!taskProduced && !translationWarning ? (
                        <Button variant="quiet" type="button" className="rdr-btn rdr-btn--primary" data-testid="start-translate" onClick={onStartTranslate}>
                          重新翻译
                        </Button>
                      ) : null}
                    </div>
                  ) : task && task.state === "failed" ? (
                    <div className="rdr-translate__error">
                      <div className="rdr-translate__error-title">翻译失败</div>
                      <div className="rdr-translate__error-text">{task.error || "翻译未能完成，请稍后重试。"}</div>
                      <Button variant="quiet" type="button" className="rdr-btn rdr-btn--primary" data-testid="start-translate" onClick={onStartTranslate}>
                        重试翻译
                      </Button>
                    </div>
                  ) : (
                    <div className="rdr-translate__cta">
                      <div className="rdr-translate__title">尚无译文</div>
                      <div className="rdr-translate__hint">译文将在这里显示</div>
                      <Button variant="quiet" type="button" className="rdr-btn rdr-btn--primary" data-testid="start-translate" onClick={onStartTranslate}>
                        开始翻译
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : null}
        </div>

        {searchOpen ? (
          <div className="rdr-findbar" data-testid="search-panel" role="search" aria-label="文档搜索">
            <span className="rdr-findbar__icon" aria-hidden="true"><IconSearch size={15} /></span>
            <Input
              className="rdr-findbar__input"
              data-testid="search-input"
              type="text"
              value={query}
              placeholder={`搜索${SIDE_LABEL[effectiveSide]}`}
              title={`在${SIDE_LABEL[effectiveSide]}中搜索`}
              aria-label={`搜索${SIDE_LABEL[effectiveSide]}`}
              disabled={!activePane}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  runSearch(searchCount.total > 0, event.shiftKey);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  closeSearch();
                }
              }}
            />
            <span className="rdr-findbar__count" data-testid="search-count" aria-live="polite">
              {searchCount.total > 0 ? `${searchCount.current}/${searchCount.total}` : "0/0"}
            </span>
            <span className="rdr-findbar__sep" aria-hidden="true" />
            <Button variant="quiet" type="button" className="rdr-btn" data-testid="search-prev" title="上一处（Shift+Enter）" aria-label="上一处" disabled={!query.trim() || searchBusy} onClick={() => runSearch(true, true)}>
              ↑
            </Button>
            <Button variant="quiet" type="button" className="rdr-btn" data-testid="search-next" title="下一处（Enter）" aria-label="下一处" disabled={!query.trim() || searchBusy} onClick={() => runSearch(true, false)}>
              ↓
            </Button>
            <Button variant="quiet" type="button" className="rdr-btn" data-testid="search-close" title="关闭搜索（Esc）" aria-label="关闭搜索" onClick={closeSearch}>
              <IconClose size={14} />
            </Button>
          </div>
        ) : null}
        {tocOpen ? (
          <aside className="rdr-toc" data-testid="toc-panel" aria-label="目录">
            <div className="rdr-toc__head">
              <div className="rdr-toc__tabs" role="tablist" aria-label="目录面板">
                {SIDES.map((side) => (
                  <Button variant="quiet"
                    key={side}
                    type="button"
                    role="tab"
                    aria-selected={tocSide === side}
                    className={`rdr-toc__tab${tocSide === side ? " is-active" : ""}`}
                    onClick={() => setTocSide(side)}
                  >
                    {SIDE_LABEL[side]}
                  </Button>
                ))}
              </div>
              <Button variant="quiet" type="button" className="rdr-btn rdr-btn--icon" title="关闭目录" onClick={() => setTocOpen(false)}>
                ×
              </Button>
            </div>
            <input
              className="rdr-toc__search"
              type="search"
              value={tocQuery}
              placeholder="过滤目录"
              aria-label="过滤目录"
              onChange={(event) => setTocQuery(event.target.value)}
            />
            <div className="rdr-toc__list" role="tree">
              {outline.length === 0 ? (
                <div className="rdr-toc__empty">
                  {outlineSource === "heuristic" ? "未找到可用目录" : "该文档没有书签，也未识别出章节标题"}
                </div>
              ) : (
                <div className="rdr-toc__source">{outlineSource === "heuristic" ? "根据标题样式推断（保守）" : "PDF 书签"}</div>
              )}
              {filteredOutline.length === 0 && outline.length > 0 ? <div className="rdr-toc__empty">没有匹配的目录项</div> : null}
              {outlineRows.map(({ item, key, hasChildren, collapsed, visible }) => {
                if (!visible) return null;
                return (
                  <div key={key} className="rdr-toc__row" style={{ paddingLeft: 6 + item.depth * 14 }}>
                    {hasChildren ? (
                      <Button variant="quiet"
                        type="button"
                        className="rdr-toc__caret"
                        aria-label={collapsed ? "展开" : "折叠"}
                        aria-expanded={!collapsed}
                        onClick={() => toggleTocGroup(key)}
                      >
                        {collapsed ? "▸" : "▾"}
                      </Button>
                    ) : (
                      <span className="rdr-toc__caret rdr-toc__caret--empty" />
                    )}
                    <Button variant="quiet"
                      type="button"
                      className="rdr-toc__item"
                      data-testid="toc-item"
                      title={item.title}
                      role="treeitem"
                      aria-level={item.depth + 1}
                      onClick={() => jumpOutline(item)}
                    >
                      {item.title}
                    </Button>
                  </div>
                );
              })}
            </div>
          </aside>
        ) : null}
      </div>

      {selection ? (
        <SelectionBubble
          selection={selection}
          onClose={() => {
            setSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}
